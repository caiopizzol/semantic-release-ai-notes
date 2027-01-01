const MAX_REASON_LENGTH = 500;

function shorten(value: string): string {
	const text = value.trim().replace(/\s+/g, " ");
	return text.length > MAX_REASON_LENGTH
		? `${text.slice(0, MAX_REASON_LENGTH)}…`
		: text;
}

/**
 * Explain why a Claude result message carries no notes. Returns undefined when
 * the message reports success. API errors such as a rejected key arrive with
 * `subtype: "success"` and `is_error: true`, so both fields matter.
 */
export function describeAgentFailure(message: unknown): string | undefined {
	if (!message || typeof message !== "object") return undefined;
	const { subtype, is_error, result, errors } = message as Record<
		string,
		unknown
	>;
	if (subtype === "success" && is_error !== true) return undefined;

	const details = [
		...(Array.isArray(errors) ? errors : []),
		typeof result === "string" ? result : "",
	].filter((entry) => typeof entry === "string" && entry.trim());
	const kind =
		typeof subtype === "string" && subtype !== "success" ? subtype : "";
	return (
		shorten([kind, details.join("; ")].filter(Boolean).join(": ")) ||
		"unknown error"
	);
}

export interface ProcessResult {
	status: number | null;
	signal?: string | null;
	error?: Error;
	stdout?: string | null;
	stderr?: string | null;
}

/** Explain why the Claude CLI failed. It prints most errors to stdout. */
export function describeProcessFailure(result: ProcessResult): string {
	const stdout = result.stdout?.trim() ?? "";
	let reason: string | undefined;
	try {
		reason = describeAgentFailure(JSON.parse(stdout));
	} catch {
		reason = shorten(stdout);
	}
	const exit =
		result.error?.message ??
		(result.signal
			? `Killed by ${result.signal}`
			: `Exit code ${result.status}`);
	const details = [reason, shorten(result.stderr ?? "")].filter(Boolean);
	return [exit, ...details].join(": ");
}
