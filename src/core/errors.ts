/**
 * Every failure is a FirebaseRtdbError with a fixed code and a fixed message.
 * Messages never contain URLs, paths, tokens, credentials or response bodies.
 */
type FirebaseRtdbErrorCode =
	| "invalid_options"
	| "invalid_path"
	| "invalid_value"
	| "invalid_query"
	| "closed"
	| "aborted"
	| "timeout"
	| "auth_rejected"
	| "auth_unavailable"
	| "denied"
	| "connection_failed"
	| "request_failed"
	| "unavailable"
	| "query_rejected"
	| "precondition_failed"
	| "invalid_response"
	| "response_too_large";

const messages: Readonly<Record<FirebaseRtdbErrorCode, string>> = Object.freeze({
	invalid_options: "invalid client options",
	invalid_path: "database path must be one or more valid Firebase keys separated by '/'",
	invalid_value: "database value cannot be encoded as JSON",
	invalid_query: "invalid database query options",
	closed: "firebase client is closed",
	aborted: "database request aborted by caller",
	timeout: "database request timed out",
	auth_rejected: "firebase authentication rejected; check credentials and Email/Password provider",
	auth_unavailable: "firebase authentication temporarily unavailable",
	denied: "database request denied; check the user's database rules",
	connection_failed: "database connection failed",
	request_failed: "database request failed",
	unavailable: "database temporarily unavailable",
	query_rejected: "database query rejected; check .indexOn in the database rules",
	precondition_failed: "database value changed since its ETag was read",
	invalid_response: "invalid database response",
	response_too_large: "database response exceeds maxResponseBytes",
});

// A class is required here: callers rely on `instanceof` and Error stack traces.
class FirebaseRtdbError extends Error {
	readonly code: FirebaseRtdbErrorCode;

	constructor(code: FirebaseRtdbErrorCode, message: string = messages[code]) {
		super(message);
		this.name = "FirebaseRtdbError";
		this.code = code;
	}
}

const fail = (code: FirebaseRtdbErrorCode, message?: string): FirebaseRtdbError => new FirebaseRtdbError(code, message);

// Failures worth retrying later with the same request: the service or network
// was briefly unavailable. Everything else needs a different request or options.
const retryableCodes: ReadonlySet<FirebaseRtdbErrorCode> = new Set([
	"timeout",
	"connection_failed",
	"unavailable",
	"auth_unavailable",
]);

/** True when retrying the same request later may succeed. */
const isRetryable = (error: unknown): boolean => error instanceof FirebaseRtdbError && retryableCodes.has(error.code);

export type { FirebaseRtdbErrorCode };
export { FirebaseRtdbError, fail, isRetryable };
