/**
 * Tools the notes agent gets: none of them can write or run a command. The
 * Action runs the CLI with --bare, which offers only Read out of these.
 */
export const AGENT_TOOLS = ["Read", "Glob", "Grep"];

/**
 * Files inside the repository that often hold credentials in CI. Files outside
 * it are already refused, as long as no broader Read rule is allowed.
 */
export const AGENT_DENIED_READS = [
	"Read(**/.git/**)",
	"Read(**/.env*)",
	"Read(**/.npmrc)",
	// Written to the workspace by google-github-actions/auth
	"Read(**/gha-creds-*.json)",
];

/** Never prompts: anything that is not allowed by default is refused. */
export const AGENT_PERMISSION_MODE = "dontAsk";

const AGENT_ENV_KEYS = [
	"PATH",
	"HOME",
	"TMPDIR",
	"CLAUDE_CONFIG_DIR",
	// Anthropic API access, direct or through a gateway
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_CUSTOM_HEADERS",
	// Network setup of the runner
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	// Windows
	"APPDATA",
	"CLAUDE_CODE_GIT_BASH_PATH",
	"COMSPEC",
	"LOCALAPPDATA",
	"PATHEXT",
	"SYSTEMROOT",
	"TEMP",
	"TMP",
	"USERPROFILE",
];

/** Environment for the agent process, without the job's other secrets. */
export function buildAgentEnv(
	env: Record<string, string | undefined>,
): Record<string, string> {
	const agentEnv: Record<string, string> = {};
	for (const key of AGENT_ENV_KEYS) {
		const value = env[key];
		if (value !== undefined) agentEnv[key] = value;
	}
	return agentEnv;
}
