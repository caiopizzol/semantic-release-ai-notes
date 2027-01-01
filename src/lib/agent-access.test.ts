import { expect, test } from "bun:test";
import { buildAgentEnv } from "./agent-access.js";

test("buildAgentEnv keeps what Claude needs and drops release credentials", () => {
	expect(
		buildAgentEnv({
			PATH: "/bin",
			HOME: "/home/runner",
			ANTHROPIC_API_KEY: "key",
			HTTPS_PROXY: "http://proxy",
			GH_TOKEN: "secret",
			GITHUB_TOKEN: "secret",
			NPM_TOKEN: "secret",
			NODE_AUTH_TOKEN: "secret",
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: "secret",
		}),
	).toEqual({
		PATH: "/bin",
		HOME: "/home/runner",
		ANTHROPIC_API_KEY: "key",
		HTTPS_PROXY: "http://proxy",
	});
});
