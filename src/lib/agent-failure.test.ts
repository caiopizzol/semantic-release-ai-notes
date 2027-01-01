import { describe, expect, test } from "bun:test";
import {
	describeAgentFailure,
	describeProcessFailure,
} from "./agent-failure.js";

describe("describeAgentFailure", () => {
	test("returns undefined for a successful result", () => {
		expect(
			describeAgentFailure({ subtype: "success", is_error: false }),
		).toBeUndefined();
	});

	test("reports an API error that arrives with a success subtype", () => {
		expect(
			describeAgentFailure({
				subtype: "success",
				is_error: true,
				result: "Credit balance is too low",
			}),
		).toBe("Credit balance is too low");
	});

	test("names the subtype and its errors", () => {
		expect(
			describeAgentFailure({
				subtype: "error_max_turns",
				is_error: true,
				errors: ["Reached maximum number of turns (15)"],
			}),
		).toBe("error_max_turns: Reached maximum number of turns (15)");
	});
});

describe("describeProcessFailure", () => {
	test("reads the reason from JSON stdout", () => {
		expect(
			describeProcessFailure({
				status: 1,
				stdout: JSON.stringify({
					subtype: "success",
					is_error: true,
					result: "Invalid API key",
				}),
				stderr: "",
			}),
		).toBe("Exit code 1: Invalid API key");
	});

	test("keeps plain stdout and stderr when stdout is not JSON", () => {
		expect(
			describeProcessFailure({
				status: 1,
				stdout: "Not logged in\n",
				stderr: "warning\n",
			}),
		).toBe("Exit code 1: Not logged in: warning");
	});

	test("reports a missing CLI and a timeout", () => {
		expect(
			describeProcessFailure({
				status: null,
				error: new Error("spawnSync claude ENOENT"),
			}),
		).toBe("spawnSync claude ENOENT");
		expect(
			describeProcessFailure({
				status: 1,
				error: new Error("spawnSync claude EPIPE"),
				stdout: "Not logged in",
			}),
		).toBe("spawnSync claude EPIPE: Not logged in");
		expect(describeProcessFailure({ status: null, signal: "SIGTERM" })).toBe(
			"Killed by SIGTERM",
		);
	});

	test("trims long output", () => {
		const reason = describeProcessFailure({
			status: 1,
			stdout: "x".repeat(5000),
		});
		expect(reason.length).toBeLessThan(600);
	});
});
