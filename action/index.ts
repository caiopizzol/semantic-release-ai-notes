import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	AGENT_DENIED_READS,
	AGENT_PERMISSION_MODE,
	AGENT_TOOLS,
	buildAgentEnv,
} from "../src/lib/agent-access.js";
import {
	describeAgentFailure,
	describeProcessFailure,
} from "../src/lib/agent-failure.js";
import { getReleaseEvidence } from "../src/lib/evidence.js";
import { generateFallbackNotes } from "../src/lib/fallback.js";
import {
	filterCommitsByScope,
	getPackagePath,
	getRepoRoot,
	resolveScopeName,
} from "../src/lib/git.js";
import {
	releaseNotesSchema,
	renderNotes,
	validateReleaseNotes,
} from "../src/lib/notes-schema.js";
import { buildPrompt, SYSTEM_PROMPT } from "../src/lib/prompt.js";
import { validateScope } from "../src/lib/scope.js";
import type {
	Commit,
	Release,
	ReleaseEvidence,
	ReleaseScope,
} from "../src/types.js";

// --- GitHub Actions helpers ---

function getInput(name: string, fallback = ""): string {
	return (
		process.env[`INPUT_${name.toUpperCase().replace(/-/g, "_")}`]?.trim() ||
		fallback
	);
}

function setOutput(name: string, value: string): void {
	const file = process.env.GITHUB_OUTPUT;
	if (file) {
		const delim = `delim_${randomUUID()}`;
		appendFileSync(file, `${name}<<${delim}\n${value}\n${delim}\n`);
	}
}

export function formatWarning(message: string): string {
	// Unescaped newlines would end the annotation and start a new log line.
	const escaped = message
		.replaceAll("%", "%25")
		.replaceAll("\r", "%0D")
		.replaceAll("\n", "%0A");
	return `::warning::${escaped}`;
}

// --- Git helpers ---

function git(args: string[], cwd = process.cwd()): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf-8",
		maxBuffer: 10_000_000,
	}).trim();
}

function detectPreviousTag(): string {
	try {
		return git(["describe", "--tags", "--abbrev=0", "HEAD^"]);
	} catch {
		return "";
	}
}

function detectCurrentTag(): string {
	try {
		return git(["describe", "--tags", "--exact-match", "HEAD"]);
	} catch {
		return git(["rev-parse", "--short", "HEAD"]);
	}
}

function getCommits(from: string, to: string, repoRoot: string): Commit[] {
	const range = from ? `${from}..${to}` : to;
	try {
		const log = git(
			["log", "--format=%H%x1f%s", "--end-of-options", range],
			repoRoot,
		);
		if (!log) return [];
		return log.split("\n").map((line) => {
			const [hash = "", subject = ""] = line.split("\x1f", 2);
			return { hash, subject, body: "", message: subject };
		});
	} catch {
		return [];
	}
}

function formatCommitLog(commits: ReadonlyArray<Commit>): string {
	return commits
		.map((commit) => `- ${commit.subject} (${commit.hash.slice(0, 7)})`)
		.join("\n");
}

export function parseScopePaths(value: string): string[] {
	return value
		.split(/\r?\n/)
		.map((entry) => entry.trim())
		.filter(Boolean);
}

export function parseActionScope({
	name,
	paths,
	audience,
	instructions,
}: {
	name: string;
	paths: string;
	audience: string;
	instructions: string;
}): ReleaseScope | undefined {
	if (!name && !paths && !audience && !instructions) return undefined;
	return validateScope({
		name: name || undefined,
		paths: parseScopePaths(paths),
		audience: audience || undefined,
		instructions: instructions || undefined,
	});
}

export function parseScopePackagePath(value: string): string | undefined {
	if (!value) return undefined;
	try {
		return validateScope({ paths: [value] })?.paths[0];
	} catch (error) {
		// Relabel the shared scope.paths validation error so the message names
		// the Action input the user actually has to fix.
		throw new Error(
			(error as Error).message.replace(
				/scope\.paths\[0\]/g,
				"scope-package-path",
			),
		);
	}
}

export function assertFullHistory(repoRoot: string): void {
	let shallow: string;
	try {
		shallow = git(["rev-parse", "--is-shallow-repository"], repoRoot);
	} catch {
		return;
	}
	// In a shallow clone the parent of the fetch-boundary commit is missing, so
	// scoped filtering would treat it as a root commit and match every path.
	if (shallow === "true") {
		throw new Error(
			"Scoped release notes require full git history, but this repository is a shallow clone. Use actions/checkout with `fetch-depth: 0`.",
		);
	}
}

export function resolveActionScopeContext({
	scope,
	scopePackagePath,
	repoRoot,
	cwd,
}: {
	scope?: ReleaseScope;
	scopePackagePath?: string;
	repoRoot: string;
	cwd: string;
}): { scope?: ReleaseScope; packagePath?: string } {
	if (!scope) return {};

	const packagePath = scopePackagePath ?? getPackagePath(repoRoot, cwd);
	const packageDirectory = scopePackagePath
		? resolve(repoRoot, scopePackagePath)
		: cwd;
	return {
		scope: resolveScopeName(scope, packageDirectory),
		packagePath,
	};
}

export function buildActionPrompt({
	prevTag,
	curTag,
	commitLog,
	brandContent,
	style,
	scope,
	packagePath,
	evidence,
}: {
	prevTag: string;
	curTag: string;
	commitLog: string;
	brandContent: string;
	style: "concise" | "detailed";
	scope?: ReleaseScope;
	packagePath?: string;
	evidence?: ReleaseEvidence;
}): string {
	return buildPrompt({
		commits: commitLog ? commitLog.split("\n") : [],
		lastRelease: {
			version: prevTag,
			gitTag: prevTag,
			gitHead: prevTag,
		},
		nextRelease: {
			version: curTag,
			gitTag: curTag,
			gitHead: curTag,
		},
		brandContent,
		style,
		scope,
		packagePath,
		evidence,
	});
}

export function buildClaudeArgs({
	model,
	maxTurns,
	sysFile,
}: {
	model: string;
	maxTurns: string;
	sysFile: string;
}): string[] {
	return [
		"-p",
		"--bare",
		"--output-format",
		"json",
		"--json-schema",
		JSON.stringify(releaseNotesSchema),
		"--model",
		model,
		"--max-turns",
		maxTurns,
		"--tools",
		AGENT_TOOLS.join(","),
		"--disallowedTools",
		AGENT_DENIED_READS.join(","),
		"--permission-mode",
		AGENT_PERMISSION_MODE,
		"--setting-sources",
		"",
		"--strict-mcp-config",
		"--append-system-prompt-file",
		sysFile,
	];
}

export function renderClaudeStructuredOutput(stdout: string): string {
	const trimmed = stdout.trim();
	if (!trimmed) throw new Error("Empty response from Claude");

	const parsed: unknown = JSON.parse(trimmed);
	const failure = describeAgentFailure(parsed);
	if (failure) throw new Error(failure);

	const notes = (parsed as { structured_output?: unknown } | null)
		?.structured_output;
	if (!validateReleaseNotes(notes)) {
		throw new Error("Claude returned invalid structured release notes");
	}

	return renderNotes(notes);
}

export function renderClaudeStructuredOutputOrFallback(
	stdout: string,
	commitLog: string,
): string {
	try {
		return renderClaudeStructuredOutput(stdout);
	} catch {
		return commitLog;
	}
}

// --- Main ---

async function main(): Promise<void> {
	const model = getInput("model", "claude-haiku-4-5");
	const style = getInput("style", "concise");
	const maxTurns = getInput("max_turns", "15");
	const brandFile = getInput("brand_file", "brand.md");
	const updateRelease = getInput("update_release") === "true";
	const configuredScope = parseActionScope({
		name: getInput("scope_name"),
		paths: getInput("scope_paths"),
		audience: getInput("scope_audience"),
		instructions: getInput("scope_instructions"),
	});
	const scopePackagePath = parseScopePackagePath(
		getInput("scope_package_path"),
	);

	const cwd = process.cwd();
	const repoRoot = getRepoRoot(cwd);
	if (configuredScope) assertFullHistory(repoRoot);
	const { scope, packagePath } = resolveActionScopeContext({
		scope: configuredScope,
		scopePackagePath,
		repoRoot,
		cwd,
	});
	const prevTag = getInput("previous_tag") || detectPreviousTag();
	const curTag = detectCurrentTag();

	console.log(
		`Generating AI release notes for ${curTag}${prevTag ? ` (from ${prevTag})` : ""}`,
	);

	const releaseCommits = getCommits(prevTag, curTag, repoRoot);
	const commits = scope
		? filterCommitsByScope(releaseCommits, scope.paths, repoRoot)
		: releaseCommits;
	const commitLog = formatCommitLog(commits);
	if (!commitLog && !scope) {
		console.log("No commits found.");
		setOutput("notes", "No notable changes.");
		setOutput("generated", "false");
		return;
	}

	// Read brand file
	let brandContent = "";
	try {
		brandContent = readFileSync(resolve(repoRoot, brandFile), "utf-8");
	} catch {
		// No brand file — that's fine
	}

	const nextRelease: Release & { type: string } = {
		version: curTag,
		gitTag: curTag,
		gitHead: curTag,
		type: "",
	};
	const prompt = buildActionPrompt({
		prevTag,
		curTag,
		commitLog,
		brandContent,
		style: style === "detailed" ? "detailed" : "concise",
		scope,
		packagePath,
		evidence: getReleaseEvidence({
			from: prevTag,
			to: curTag,
			paths: scope?.paths,
			repoRoot,
		}),
	});

	// Write system prompt to temp file
	const sysFile = join(tmpdir(), `sr-ai-notes-system-${randomUUID()}.txt`);
	writeFileSync(sysFile, SYSTEM_PROMPT);

	let notes = "";
	let generated = false;

	try {
		const result = spawnSync(
			"claude",
			buildClaudeArgs({ model, maxTurns, sysFile }),
			{
				encoding: "utf-8",
				cwd: repoRoot,
				env: buildAgentEnv(process.env),
				input: prompt,
				timeout: 300_000,
				maxBuffer: 10_000_000,
			},
		);

		if (result.error || result.status !== 0) {
			throw new Error(describeProcessFailure(result));
		}

		notes = renderClaudeStructuredOutput(result.stdout);
		generated = true;

		console.log("AI release notes generated successfully.");
	} catch (err) {
		console.log(
			formatWarning(`AI generation failed: ${(err as Error).message}`),
		);
		console.log("Falling back to commit-list notes.");
		notes = scope
			? generateFallbackNotes(commits, nextRelease, scope)
			: commitLog;
	}

	setOutput("notes", notes);
	setOutput("generated", String(generated));

	// Update GitHub release if requested
	if (updateRelease) {
		const ghToken = process.env.GH_TOKEN;
		if (!ghToken) {
			console.log(
				"::warning::update-release is true but no github-token provided.",
			);
			return;
		}

		try {
			const notesFile = join(tmpdir(), `sr-ai-notes-${randomUUID()}.md`);
			writeFileSync(notesFile, notes);
			execFileSync(
				"gh",
				["release", "edit", curTag, "--notes-file", notesFile],
				{
					encoding: "utf-8",
					env: { ...process.env, GH_TOKEN: ghToken },
				},
			);
			console.log(`Updated GitHub release ${curTag}.`);
		} catch (err) {
			console.log(
				`::warning::Failed to update release: ${(err as Error).message}`,
			);
		}
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main().catch((err) => {
		console.log(`::error::${(err as Error).message}`);
		process.exit(1);
	});
}
