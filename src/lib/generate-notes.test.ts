import { beforeEach, describe, expect, mock, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GenerateNotesContext } from "../types.js";
import { _resetCache, getRepoRoot } from "./generate-notes.js";
import {
	type ReleaseNotes,
	releaseNotesSchema,
	renderNotes,
} from "./notes-schema.js";

const structuredNotes: ReleaseNotes = {
	sections: [
		{
			heading: "What's New",
			items: [
				{
					title: "Cool feature",
					description: "Adds the cool feature to release notes.",
				},
			],
		},
	],
};

function makeContext(
	overrides: Partial<GenerateNotesContext> = {},
): GenerateNotesContext {
	return {
		cwd: "/tmp/test-repo",
		logger: { log: () => {}, warn: () => {}, error: () => {} },
		commits: [
			{
				hash: "abc1234",
				subject: "feat: add cool feature",
				body: "",
				message: "feat: add cool feature",
			},
		],
		lastRelease: { version: "1.0.0", gitTag: "v1.0.0", gitHead: "aaa1111" },
		nextRelease: {
			version: "1.1.0",
			gitTag: "v1.1.0",
			gitHead: "bbb2222",
			type: "minor",
		},
		...overrides,
	};
}

/** Create a temp git repo and return its root path */
function createTempGitRepo(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "sr-ai-notes-test-"));
	execSync("git init", { cwd: root, stdio: "ignore" });
	fs.writeFileSync(path.join(root, "README.md"), "# test");
	return root;
}

describe("generateNotes", () => {
	beforeEach(() => {
		_resetCache();
	});

	test("renders structured output on success", async () => {
		let capturedOutputFormat: unknown = null;

		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: (opts: { options: { outputFormat?: unknown } }) => {
				capturedOutputFormat = opts.options.outputFormat;
				return (async function* () {
					yield {
						type: "result",
						subtype: "success",
						result:
							"Perfect! Now I have a clear understanding of the changes...",
						structured_output: structuredNotes,
						num_turns: 3,
						total_cost_usd: 0.02,
					};
				})();
			},
		}));

		// Re-import to pick up the mock
		const { generateNotes } = await import("./generate-notes.js");
		const result = await generateNotes({}, makeContext());
		expect(result).toBe(renderNotes(structuredNotes));
		expect(result).not.toContain("Perfect!");
		expect(capturedOutputFormat).toEqual({
			type: "json_schema",
			schema: releaseNotesSchema,
		});
	});

	test("runs the agent without a shell or the job's credentials", async () => {
		let options: Record<string, unknown> = {};
		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: (opts: { options: Record<string, unknown> }) => {
				options = opts.options;
				throw new Error("offline");
			},
		}));

		const originalToken = process.env.NPM_TOKEN;
		process.env.NPM_TOKEN = "release-token";
		try {
			const { generateNotes } = await import("./generate-notes.js");
			await generateNotes({}, makeContext());
		} finally {
			if (originalToken === undefined) delete process.env.NPM_TOKEN;
			else process.env.NPM_TOKEN = originalToken;
		}

		expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
		expect(options.permissionMode).toBe("dontAsk");
		expect(options.disallowedTools).toContain("Read(**/.git/**)");
		// An allow rule for Read would open files outside the repository.
		expect(options).not.toHaveProperty("allowedTools");
		expect(options).not.toHaveProperty("allowDangerouslySkipPermissions");
		expect(options.env).toHaveProperty("PATH");
		expect(options.env).not.toHaveProperty("NPM_TOKEN");
	});

	test("falls back on agent error", async () => {
		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: () => {
				throw new Error("API key invalid");
			},
		}));

		const { generateNotes } = await import("./generate-notes.js");
		const result = await generateNotes({}, makeContext());

		// Should get fallback notes
		expect(result).toContain("add cool feature");
	});

	test("falls back on non-success result", async () => {
		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: () =>
				(async function* () {
					yield {
						type: "result",
						subtype: "error_max_turns",
						result: null,
					};
				})(),
		}));

		const { generateNotes } = await import("./generate-notes.js");
		const result = await generateNotes({}, makeContext());
		expect(result).toContain("add cool feature");
	});

	test("logs the API error behind a fallback", async () => {
		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: () =>
				(async function* () {
					yield {
						type: "result",
						subtype: "success",
						is_error: true,
						result: "Credit balance is too low",
					};
				})(),
		}));
		const warnings: string[] = [];

		const { generateNotes } = await import("./generate-notes.js");
		const result = await generateNotes(
			{},
			makeContext({
				logger: {
					log: () => {},
					warn: (message) => warnings.push(message),
					error: () => {},
				},
			}),
		);

		expect(result).toContain("add cool feature");
		expect(warnings).toEqual(["Agent failed: Credit balance is too low"]);
	});

	test("falls back on invalid structured output", async () => {
		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: () =>
				(async function* () {
					yield {
						type: "result",
						subtype: "success",
						result: "### What's New\n\n- **Ignored** — should not be used",
						structured_output: {
							sections: [{ heading: "Notes", items: [] }],
						},
					};
				})(),
		}));

		const { generateNotes } = await import("./generate-notes.js");
		const result = await generateNotes({}, makeContext());
		expect(result).toContain("add cool feature");
		expect(result).not.toContain("Ignored");
	});

	test("returns cached result on second call", async () => {
		let callCount = 0;

		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: () => {
				callCount++;
				return (async function* () {
					yield {
						type: "result",
						subtype: "success",
						result: "Ignored text result",
						structured_output: structuredNotes,
					};
				})();
			},
		}));

		const { generateNotes } = await import("./generate-notes.js");
		const first = await generateNotes({}, makeContext());
		const second = await generateNotes({}, makeContext());

		expect(first).toBe(renderNotes(structuredNotes));
		expect(second).toBe(renderNotes(structuredNotes));
		expect(callCount).toBe(1); // Agent only called once
	});

	test("validates scope before invoking the agent", async () => {
		let called = false;
		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: () => {
				called = true;
				throw new Error("should not run");
			},
		}));

		const { generateNotes } = await import("./generate-notes.js");
		await expect(
			generateNotes({ scope: { paths: ["../outside"] } }, makeContext()),
		).rejects.toThrow("scope.paths[0]");
		expect(called).toBe(false);
	});

	test("generates a scoped dependency note when the intersection is empty", async () => {
		const root = createTempGitRepo();
		fs.writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({ name: "@superdoc/cli" }),
		);
		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: () => {
				throw new Error("offline");
			},
		}));

		const { generateNotes } = await import("./generate-notes.js");
		const result = await generateNotes(
			{ scope: { paths: ["packages/cli"] } },
			makeContext({ cwd: root }),
		);

		expect(result).toContain("@superdoc/cli receives dependency updates");
		expect(result).not.toContain("add cool feature");
	});
});

describe("getRepoRoot", () => {
	test("returns git root from repo root", () => {
		const root = createTempGitRepo();
		const result = getRepoRoot(root);
		// Resolve symlinks (macOS /tmp -> /private/tmp)
		expect(fs.realpathSync(result)).toBe(fs.realpathSync(root));
	});

	test("returns git root from a subdirectory", () => {
		const root = createTempGitRepo();
		const sub = path.join(root, "packages", "my-lib");
		fs.mkdirSync(sub, { recursive: true });

		const result = getRepoRoot(sub);
		expect(fs.realpathSync(result)).toBe(fs.realpathSync(root));
	});

	test("returns git root from deeply nested subdirectory", () => {
		const root = createTempGitRepo();
		const deep = path.join(root, "packages", "layout-engine", "src", "lib");
		fs.mkdirSync(deep, { recursive: true });

		const result = getRepoRoot(deep);
		expect(fs.realpathSync(result)).toBe(fs.realpathSync(root));
	});

	test("falls back to cwd when not in a git repo", () => {
		const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "no-git-"));
		const result = getRepoRoot(nonGit);
		expect(result).toBe(nonGit);
	});
});

describe("monorepo support", () => {
	beforeEach(() => {
		_resetCache();
	});

	test("reads brand.md from repo root when cwd is a subdirectory", async () => {
		const root = createTempGitRepo();
		const packageDir = path.join(root, "packages", "my-lib");
		fs.mkdirSync(packageDir, { recursive: true });

		// brand.md at repo root only
		fs.writeFileSync(path.join(root, "brand.md"), "Be bold and direct.");

		let capturedPrompt = "";

		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: (opts: { prompt: string }) => {
				capturedPrompt = opts.prompt;
				return (async function* () {
					yield {
						type: "result",
						subtype: "success",
						result: "Ignored text result",
						structured_output: structuredNotes,
					};
				})();
			},
		}));

		const { generateNotes } = await import("./generate-notes.js");
		await generateNotes({}, makeContext({ cwd: packageDir }));

		// The prompt should contain the brand content from repo root
		expect(capturedPrompt).toContain("Be bold and direct.");
	});

	test("does NOT find brand.md when it only exists in the package dir (not repo root)", async () => {
		const root = createTempGitRepo();
		const packageDir = path.join(root, "packages", "my-lib");
		fs.mkdirSync(packageDir, { recursive: true });

		// brand.md in package dir only — should NOT be found
		// (the plugin resolves from repo root, not cwd)
		fs.writeFileSync(path.join(packageDir, "brand.md"), "Package-level brand.");

		let capturedPrompt = "";

		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: (opts: { prompt: string }) => {
				capturedPrompt = opts.prompt;
				return (async function* () {
					yield {
						type: "result",
						subtype: "success",
						result: "Ignored text result",
						structured_output: structuredNotes,
					};
				})();
			},
		}));

		const { generateNotes } = await import("./generate-notes.js");
		await generateNotes({}, makeContext({ cwd: packageDir }));

		// Brand content from package dir should NOT appear
		expect(capturedPrompt).not.toContain("Package-level brand.");
		expect(capturedPrompt).not.toContain("Voice & Tone Guide");
	});

	test("passes repo root (not package dir) as agent cwd", async () => {
		const root = createTempGitRepo();
		const packageDir = path.join(root, "packages", "my-lib");
		fs.mkdirSync(packageDir, { recursive: true });

		let capturedCwd = "";

		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: (opts: { options: { cwd: string } }) => {
				capturedCwd = opts.options.cwd;
				return (async function* () {
					yield {
						type: "result",
						subtype: "success",
						result: "Ignored text result",
						structured_output: structuredNotes,
					};
				})();
			},
		}));

		const { generateNotes } = await import("./generate-notes.js");
		await generateNotes({}, makeContext({ cwd: packageDir }));

		// Agent cwd should be the repo root, not the package directory
		expect(fs.realpathSync(capturedCwd)).toBe(fs.realpathSync(root));
		expect(capturedCwd).not.toBe(packageDir);
	});

	test("works when cwd IS the repo root (non-monorepo)", async () => {
		const root = createTempGitRepo();
		fs.writeFileSync(path.join(root, "brand.md"), "Root brand.");

		let capturedCwd = "";
		let capturedPrompt = "";

		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: (opts: { prompt: string; options: { cwd: string } }) => {
				capturedCwd = opts.options.cwd;
				capturedPrompt = opts.prompt;
				return (async function* () {
					yield {
						type: "result",
						subtype: "success",
						result: "Ignored text result",
						structured_output: structuredNotes,
					};
				})();
			},
		}));

		const { generateNotes } = await import("./generate-notes.js");
		await generateNotes({}, makeContext({ cwd: root }));

		expect(fs.realpathSync(capturedCwd)).toBe(fs.realpathSync(root));
		expect(capturedPrompt).toContain("Root brand.");
	});

	test("custom brandFile resolves from repo root", async () => {
		const root = createTempGitRepo();
		const packageDir = path.join(root, "packages", "my-lib");
		fs.mkdirSync(packageDir, { recursive: true });

		// Custom brand file at repo root
		fs.mkdirSync(path.join(root, "docs"), { recursive: true });
		fs.writeFileSync(path.join(root, "docs", "voice.md"), "Friendly tone.");

		let capturedPrompt = "";

		mock.module("@anthropic-ai/claude-agent-sdk", () => ({
			query: (opts: { prompt: string }) => {
				capturedPrompt = opts.prompt;
				return (async function* () {
					yield {
						type: "result",
						subtype: "success",
						result: "Ignored text result",
						structured_output: structuredNotes,
					};
				})();
			},
		}));

		const { generateNotes } = await import("./generate-notes.js");
		await generateNotes(
			{ brandFile: "docs/voice.md" },
			makeContext({ cwd: packageDir }),
		);

		expect(capturedPrompt).toContain("Friendly tone.");
	});
});
