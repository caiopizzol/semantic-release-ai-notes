import { expect, test } from "bun:test";
import { join } from "node:path";

// @semantic-release/npm runs the npm in node_modules/.bin when there is one.
// Trusted publishing needs 11.5.1: https://docs.npmjs.com/trusted-publishers
test("the release publishes with an npm that supports trusted publishing", () => {
	const npm = join(import.meta.dir, "../node_modules/.bin/npm");
	const { stdout } = Bun.spawnSync([npm, "--version"]);
	const version = stdout.toString().trim();

	expect(Bun.semver.satisfies(version, ">=11.5.1")).toBe(true);
});
