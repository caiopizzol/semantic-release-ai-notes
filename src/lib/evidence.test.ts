import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { excerptPatch, getReleaseEvidence } from "./evidence.js";

describe("getReleaseEvidence", () => {
	let root: string;

	function git(...args: string[]) {
		execFileSync("git", args, { cwd: root, stdio: "ignore" });
	}

	function write(file: string, content: string) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), content);
	}

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "sr-ai-notes-evidence-"));
		git("init", "-b", "main");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test User");
		write("cli/a.txt", "old cli\n");
		write("web/b.txt", "old web\n");
		git("add", ".");
		git("commit", "-m", "one");
		git("tag", "v1");
		write("cli/a.txt", "new cli\n");
		write("web/b.txt", "new web\n");
		git("commit", "-am", "two");
		git("tag", "v2");
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	test("returns the stat and patch between two releases", () => {
		const evidence = getReleaseEvidence({
			from: "v1",
			to: "v2",
			repoRoot: root,
		});
		expect(evidence?.files).toContain("cli/a.txt");
		expect(evidence?.files).toContain("2 files changed");
		expect(evidence?.patch).toContain("-old cli\n+new cli");
		expect(evidence?.patch).toContain("-old web\n+new web");
	});

	test("keeps to the scope paths", () => {
		const evidence = getReleaseEvidence({
			from: "v1",
			to: "v2",
			paths: ["cli"],
			repoRoot: root,
		});
		expect(evidence?.files).toContain("cli/a.txt");
		expect(`${evidence?.files}${evidence?.patch}`).not.toContain("web");
	});

	test("lists tracked files for a first release", () => {
		expect(getReleaseEvidence({ from: "", to: "v2", repoRoot: root })).toEqual({
			files: "cli/a.txt\nweb/b.txt",
			patch: "",
		});
	});

	test("returns undefined when git cannot compare the releases", () => {
		expect(
			getReleaseEvidence({ from: "missing", to: "v2", repoRoot: root }),
		).toBeUndefined();
	});

	test("does not read a release name as a git option", () => {
		const before = fs.readdirSync(root);
		expect(
			getReleaseEvidence({ from: "--output=x", to: "v2", repoRoot: root }),
		).toBeUndefined();
		expect(fs.readdirSync(root)).toEqual(before);
	});
});

describe("excerptPatch", () => {
	test("shortens a large file without hiding the next one", () => {
		const excerpt = excerptPatch(
			`diff --git a/lock b/lock\n${"+x\n".repeat(50_000)}diff --git a/src b/src\n+useful\n`,
		);
		expect(excerpt).toContain("[truncated]\ndiff --git a/src b/src\n+useful");
		expect(excerpt.length).toBeLessThan(5_000);
	});

	test("does not cut an emoji in half", () => {
		for (const prefix of ["", "x"]) {
			const excerpt = excerptPatch(`${prefix}${"😀".repeat(5_000)}`);
			expect(excerpt).toContain("[truncated]");
			expect(Buffer.from(excerpt).toString()).toBe(excerpt);
		}
	});

	test("caps the whole excerpt", () => {
		const file = `diff --git a/f b/f\n${"+x\n".repeat(1_000)}`;
		expect(excerptPatch(file.repeat(100)).length).toBeLessThan(41_000);
	});
});
