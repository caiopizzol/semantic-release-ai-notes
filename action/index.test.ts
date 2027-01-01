import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type ReleaseNotes,
	releaseNotesSchema,
	renderNotes,
} from "../src/lib/notes-schema.js";
import { buildPrompt, buildScopeGuidance } from "../src/lib/prompt.js";
import {
	assertFullHistory,
	buildActionPrompt,
	buildClaudeArgs,
	formatWarning,
	parseActionScope,
	parseScopePackagePath,
	parseScopePaths,
	renderClaudeStructuredOutput,
	renderClaudeStructuredOutputOrFallback,
	resolveActionScopeContext,
} from "./index.ts";

const structuredNotes: ReleaseNotes = {
	sections: [
		{
			heading: "Improvements",
			items: [
				{
					title: "Structured output",
					description: "Renders release notes from validated JSON.",
				},
			],
		},
	],
};

function envelope(structured_output: unknown): string {
	return JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		structured_output,
	});
}

describe("formatWarning", () => {
	test("keeps a multi-line message in one annotation", () => {
		expect(formatWarning("50%\n::error::x\r")).toBe(
			"::warning::50%25%0A::error::x%0D",
		);
	});
});

describe("buildClaudeArgs", () => {
	test("keeps bare mode and passes the release notes JSON schema", () => {
		const args = buildClaudeArgs({
			model: "claude-haiku-4-5",
			maxTurns: "15",
			sysFile: "/tmp/system.txt",
		});

		expect(args).toContain("--bare");

		const schemaIndex = args.indexOf("--json-schema");
		expect(schemaIndex).toBeGreaterThan(-1);

		const schemaArg = args[schemaIndex + 1];
		if (!schemaArg) throw new Error("Missing --json-schema value");
		expect(JSON.parse(schemaArg)).toEqual(releaseNotesSchema);
	});

	test("gives Claude read-only tools and no permission bypass", () => {
		const args = buildClaudeArgs({
			model: "claude-haiku-4-5",
			maxTurns: "15",
			sysFile: "/tmp/system.txt",
		});

		expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
		expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
		expect(args[args.indexOf("--disallowedTools") + 1]).toContain(
			"Read(**/.git/**)",
		);
		// An allow rule for Read would open files outside the repository.
		expect(args).not.toContain("--allowedTools");
		expect(args).not.toContain("--dangerously-skip-permissions");
	});
});

describe("Action scope inputs", () => {
	test("splits newline-separated scope paths", () => {
		expect(
			parseScopePaths("packages/cli\n packages/core \r\n\nREADME.md"),
		).toEqual(["packages/cli", "packages/core", "README.md"]);
	});

	test("parses a literal package path and rejects glob patterns", () => {
		expect(parseScopePackagePath(" packages\\cli ")).toBe("packages/cli");
		expect(parseScopePackagePath("")).toBeUndefined();
		expect(() => parseScopePackagePath("packages/*")).toThrow(
			"glob patterns are not supported",
		);
		expect(() => parseScopePackagePath("packages/*")).toThrow(
			"scope-package-path",
		);
		expect(() => parseScopePackagePath("/abs/path")).not.toThrow(
			"scope.paths[0]",
		);
	});

	test("rejects shallow clones for scoped runs with an actionable message", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-ai-notes-shallow-"));
		try {
			const src = path.join(dir, "src");
			const run = (cwd: string, ...args: string[]) =>
				Bun.spawnSync(["git", ...args], { cwd });
			fs.mkdirSync(src);
			run(src, "init", "-b", "main");
			run(src, "config", "user.email", "test@example.com");
			run(src, "config", "user.name", "Test User");
			fs.writeFileSync(path.join(src, "a.txt"), "a");
			run(src, "add", ".");
			run(src, "commit", "-m", "one");
			fs.writeFileSync(path.join(src, "a.txt"), "b");
			run(src, "commit", "-am", "two");
			run(dir, "clone", "--depth", "1", `file://${src}`, "shallow");

			expect(() => assertFullHistory(path.join(dir, "shallow"))).toThrow(
				"fetch-depth: 0",
			);
			expect(() => assertFullHistory(src)).not.toThrow();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("prefers scope-package-path for package location and default name", () => {
		const repoRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "sr-ai-notes-action-scope-"),
		);
		try {
			const cwd = path.join(repoRoot, "packages/current");
			const selected = path.join(repoRoot, "packages/selected");
			fs.mkdirSync(cwd, { recursive: true });
			fs.mkdirSync(selected, { recursive: true });
			fs.writeFileSync(
				path.join(cwd, "package.json"),
				'{"name":"@acme/current"}',
			);
			fs.writeFileSync(
				path.join(selected, "package.json"),
				'{"name":"@acme/selected"}',
			);

			expect(
				resolveActionScopeContext({
					scope: { paths: ["packages/selected"] },
					scopePackagePath: "packages/selected",
					repoRoot,
					cwd,
				}),
			).toEqual({
				scope: {
					name: "@acme/selected",
					paths: ["packages/selected"],
				},
				packagePath: "packages/selected",
			});

			expect(
				resolveActionScopeContext({
					scope: { name: "Explicit name", paths: ["packages/selected"] },
					scopePackagePath: "packages/selected",
					repoRoot,
					cwd,
				}).scope?.name,
			).toBe("Explicit name");
		} finally {
			fs.rmSync(repoRoot, { recursive: true, force: true });
		}
	});

	test("uses the shared scoped guidance block", () => {
		const scope = parseActionScope({
			name: "@superdoc/cli",
			paths: "packages/cli\npackages/core",
			audience: "CLI users",
			instructions: "Ignore internal benchmarks.",
		});
		if (!scope) throw new Error("Expected a parsed scope");
		const guidance = buildScopeGuidance({
			scope,
			packagePath: "packages/cli",
		}).join("\n");
		const actionPrompt = buildActionPrompt({
			prevTag: "cli-v1.0.0",
			curTag: "cli-v1.1.0",
			commitLog: "- feat(cli): add command (abc1234)",
			brandContent: "",
			style: "concise",
			scope,
			packagePath: "packages/cli",
			evidence: { files: "packages/cli/a.ts | 1 +", patch: "+new" },
		});
		const pluginPrompt = buildPrompt({
			commits: [],
			lastRelease: {
				version: "1.0.0",
				gitTag: "cli-v1.0.0",
				gitHead: "aaa1111",
			},
			nextRelease: {
				version: "1.1.0",
				gitTag: "cli-v1.1.0",
				gitHead: "bbb2222",
				type: "minor",
			},
			brandContent: null,
			scope,
			packagePath: "packages/cli",
		});

		expect(actionPrompt).toContain(guidance);
		expect(pluginPrompt).toContain(guidance);
		expect(actionPrompt).toContain("packages/cli/a.ts | 1 +");
	});
});

describe("renderClaudeStructuredOutput", () => {
	test("parses, validates, and renders Claude JSON stdout", () => {
		expect(renderClaudeStructuredOutput(envelope(structuredNotes))).toBe(
			renderNotes(structuredNotes),
		);
	});

	test("rejects invalid JSON stdout", () => {
		expect(() => renderClaudeStructuredOutput("not json")).toThrow();
	});

	test("rejects invalid structured release notes", () => {
		expect(() =>
			renderClaudeStructuredOutput(envelope({ sections: [] })),
		).toThrow("invalid structured release notes");
	});

	test("reports the API error Claude returned", () => {
		expect(() =>
			renderClaudeStructuredOutput(
				JSON.stringify({
					type: "result",
					subtype: "success",
					is_error: true,
					result: "Credit balance is too low",
				}),
			),
		).toThrow("Credit balance is too low");
	});
});

describe("renderClaudeStructuredOutputOrFallback", () => {
	test("falls back to the commit log on parse failure", () => {
		const commitLog = "- feat: add structured notes (abc1234)";

		expect(renderClaudeStructuredOutputOrFallback("not json", commitLog)).toBe(
			commitLog,
		);
	});

	test("falls back to the commit log on validation failure", () => {
		const commitLog = "- fix: keep release notes clean (def5678)";

		expect(
			renderClaudeStructuredOutputOrFallback(
				envelope({ sections: [{ heading: "Notes", items: [] }] }),
				commitLog,
			),
		).toBe(commitLog);
	});
});

describe("Action run", () => {
	function runAction(claudeScript: string, inputs = {}) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-ai-notes-run-"));
		try {
			const bin = path.join(dir, "bin");
			const repo = path.join(dir, "repo");
			const output = path.join(dir, "output");
			fs.mkdirSync(bin);
			fs.mkdirSync(repo);
			fs.writeFileSync(path.join(bin, "claude"), claudeScript, { mode: 0o755 });
			const git = (...args: string[]) =>
				Bun.spawnSync(["git", ...args], { cwd: repo });
			git("init", "-b", "main");
			git("config", "user.email", "test@example.com");
			git("config", "user.name", "Test User");
			git("commit", "--allow-empty", "-m", "feat: first change");

			const result = Bun.spawnSync(
				[process.execPath, path.join(import.meta.dir, "index.ts")],
				{
					cwd: repo,
					env: {
						PATH: `${bin}:${process.env.PATH}`,
						HOME: dir,
						GITHUB_OUTPUT: output,
						GH_TOKEN: "release-token",
						...inputs,
					},
				},
			);
			return {
				exitCode: result.exitCode,
				log: result.stdout.toString(),
				output: fs.readFileSync(output, "utf-8"),
				files: fs.readdirSync(repo),
			};
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	test("passes with fallback notes and logs the reason from stdout", () => {
		const { exitCode, log, output } = runAction(
			"#!/bin/sh\necho 'Credit balance is too low'\nexit 1\n",
		);

		expect(exitCode).toBe(0);
		expect(log).toContain(
			"::warning::AI generation failed: Exit code 1: Credit balance is too low",
		);
		expect(output).toContain("feat: first change");
		expect(output).toMatch(/generated<<(\S+)\nfalse\n\1/);
	});

	test("marks notes written by Claude as generated", () => {
		const { exitCode, output } = runAction(
			`#!/bin/sh\ncat <<'JSON'\n${envelope(structuredNotes)}\nJSON\n`,
		);

		expect(exitCode).toBe(0);
		expect(output).toContain(renderNotes(structuredNotes));
		expect(output).toMatch(/generated<<(\S+)\ntrue\n\1/);
	});

	test("passes the prompt on stdin and keeps the release token from Claude", () => {
		const { exitCode, log } = runAction(
			"#!/bin/sh\necho \"token=[$GH_TOKEN]\"\ngrep -F 'feat: first change'\nexit 1\n",
		);

		expect(exitCode).toBe(0);
		expect(log).toContain("token=[] - feat: first change");
	});

	test("does not read previous-tag as a git option", () => {
		const { exitCode, files } = runAction("#!/bin/sh\nexit 1\n", {
			INPUT_PREVIOUS_TAG: "--output=x",
		});

		expect(exitCode).toBe(0);
		expect(files).toEqual([".git"]);
	});
});
