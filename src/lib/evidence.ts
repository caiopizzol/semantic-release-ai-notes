import type { ReleaseEvidence } from "../types.js";
import { runGit } from "./git.js";

const MAX_FILES_LENGTH = 10_000;
const MAX_PATCH_LENGTH = 40_000;
const MAX_FILE_PATCH_LENGTH = 4_000;

function truncate(text: string, limit: number): string {
	if (text.length <= limit) return text;
	// Half of a surrogate pair at the cut would make the API request invalid.
	const kept = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
	return `${kept}\n[truncated]`;
}

/** Cap each file first, so one large file cannot hide the others. */
export function excerptPatch(patch: string): string {
	const files = patch
		.split(/^(?=diff --git )/m)
		.map((file) => truncate(file.trimEnd(), MAX_FILE_PATCH_LENGTH));
	return truncate(files.join("\n"), MAX_PATCH_LENGTH);
}

/**
 * Collect what the agent needs to know about a release, because it cannot run
 * git itself. Returns undefined when git fails, and the agent then works from
 * the commit list and the files.
 */
export function getReleaseEvidence({
	from,
	to,
	paths = [],
	repoRoot,
}: {
	from: string;
	to: string;
	paths?: ReadonlyArray<string>;
	repoRoot: string;
}): ReleaseEvidence | undefined {
	if (!from) {
		const files = runGit(["ls-files", "--", ...paths], repoRoot);
		return files === null
			? undefined
			: { files: truncate(files, MAX_FILES_LENGTH), patch: "" };
	}

	const diff = (format: string) =>
		runGit(
			[
				"diff",
				"--no-color",
				"--no-ext-diff",
				"--no-textconv",
				format,
				"--end-of-options",
				`${from}...${to}`,
				"--",
				...paths,
			],
			repoRoot,
		);
	const files = diff("--stat=200");
	if (files === null) return undefined;
	return {
		files: truncate(files, MAX_FILES_LENGTH),
		patch: excerptPatch(diff("--patch") ?? ""),
	};
}
