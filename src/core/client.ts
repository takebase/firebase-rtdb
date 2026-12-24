import { createPasswordTokens, EMULATOR_AUTH, GOOGLE_AUTH, type PasswordTokens } from "./auth.ts";
import { type FirebaseRtdbErrorCode, fail } from "./errors.ts";
import {
	abortable,
	discard,
	type Fetch,
	isParsed,
	parseJson,
	readLimited,
	requestSignal,
	transportError,
} from "./http.ts";
import { AUTH_EMULATOR_URL, cleanPath, EMULATOR_URL, isValidKey, parseLiveOrigin, ROOT_PATH } from "./paths.ts";

type ClientOptions = {
	/** EMULATOR_URL selects the local emulator; anything else must be an HTTPS Firebase origin. */
	databaseURL: string;
	/** Required for Firebase. With the emulator, used only to sign in through authEmulatorURL. */
	apiKey?: string;
	email?: string;
	password?: string;
	/**
	 * Required with the emulator: the database name (its ?ns= value), "<project>-default-rtdb"
	 * of the project the emulators run under, the only database its rules are loaded into.
	 * Ignored for Firebase.
	 */
	emulatorNamespace?: string;
	/**
	 * Emulator only: AUTH_EMULATOR_URL makes the client sign in as email through the
	 * Auth emulator and send that user's ID token, so the database rules apply as in
	 * production. Without it the emulator client uses the admin "owner" token.
	 */
	authEmulatorURL?: string;
	/** Budget for each request, including sign-in and the response body. Default 10 seconds. */
	timeoutMs?: number;
	/** Largest accepted response body. Default 16 MiB. */
	maxResponseBytes?: number;
	/** Injected fetch, for tests. Defaults to the global fetch. */
	fetch?: Fetch;
};

type RequestOptions = {
	/** Aborts this request; reported as code "aborted". */
	signal?: AbortSignal;
};

type Mode = "live" | "emulator";

/** A shallow read: the child keys of an object mapped to true, or the primitive stored at the path. */
type ShallowValue = Readonly<Record<string, true>> | string | number | boolean | null;

/**
 * Numbers must be finite. With orderBy "$key" a bound must be a string holding a valid key.
 * Firebase orders absent values first, then booleans, numbers, strings and objects, so a
 * numeric endAt alone also matches children that lack the ordered field.
 */
type QueryBound = string | number;

/** Exactly one limit is required, so a query is always bounded. */
type QueryOptions = Readonly<{
	/** "$key", "$value", "$priority" or a child path such as "a/b". */
	orderBy: string;
	/** Leave an unused bound out: one given as undefined is "invalid_query". */
	startAt?: QueryBound;
	endAt?: QueryBound;
	/** Not combined with startAt or endAt. */
	equalTo?: QueryBound;
	limitToFirst?: number;
	limitToLast?: number;
}>;

/** A value and the ETag Firebase sent for it, byte for byte. */
type ETagged<T> = Readonly<{ value: T; etag: string }>;

type FirebaseClient = Readonly<{
	mode: Mode;
	/** Reads the JSON value at path; null when nothing is stored there. */
	get: <T = unknown>(path: string, options?: RequestOptions) => Promise<T>;
	/** Reads only the child keys at path (each mapped to true), or the primitive stored there. ROOT_PATH reads the root. */
	getShallow: (path: string, options?: RequestOptions) => Promise<ShallowValue>;
	/** Reads the matching children of path as an unordered record; {} when nothing matches. */
	query: <T = unknown>(
		path: string,
		query: QueryOptions,
		options?: RequestOptions,
	) => Promise<Readonly<Record<string, T>>>;
	/** Reads the value at path with its ETag, for setIfMatch and deleteIfMatch. An absent value is null and also has an ETag. */
	getWithETag: <T = unknown>(path: string, options?: RequestOptions) => Promise<ETagged<T>>;
	/** Replaces the value at path. */
	set: (path: string, value: unknown, options?: RequestOptions) => Promise<void>;
	/** Replaces the value at path only if it still has this ETag; otherwise "precondition_failed". Never retried. */
	setIfMatch: (path: string, value: unknown, etag: string, options?: RequestOptions) => Promise<void>;
	/** Merges fields into the value at path; field names may be nested "a/b" paths. */
	update: (path: string, fields: Record<string, unknown>, options?: RequestOptions) => Promise<void>;
	/** Adds value under a new server-generated key at path and returns the key. */
	push: (path: string, value: unknown, options?: RequestOptions) => Promise<string>;
	/** Removes the value at path. */
	delete: (path: string, options?: RequestOptions) => Promise<void>;
	/** Removes the value at path only if it still has this ETag; otherwise "precondition_failed". Never retried. */
	deleteIfMatch: (path: string, etag: string, options?: RequestOptions) => Promise<void>;
	/** Forgets cached credentials and tokens; later calls fail with code "closed". */
	close: () => void;
}>;

/** "none": 204 after print=silent. "json" and "etagged": a 200 body. "unread": 200 or 204, body unread. */
type Expect = "none" | "json" | "etagged" | "unread";
type Extras = Readonly<{
	/** Accept ROOT_PATH as the database root. */
	root?: boolean;
	params?: Readonly<Record<string, string>>;
	headers?: Readonly<Record<string, string>>;
	/** Statuses that mean something specific for this operation. */
	errors?: Readonly<Record<number, FirebaseRtdbErrorCode>>;
}>;
type Target = { origin: string; namespace: string; tokens: PasswordTokens | null; mode: Mode };

/** Firebase server-side timestamp placeholder, resolved when the write is applied. */
const SERVER_TIMESTAMP: Readonly<{ ".sv": "timestamp" }> = Object.freeze({ ".sv": "timestamp" });

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Statuses that mean "try again later": throttling and server-side failures. */
const isUnavailable = (status: number): boolean => status === 408 || status === 429 || (status >= 500 && status <= 599);

const positiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

const credential = (value: unknown): value is string =>
	typeof value === "string" && value !== "" && !/[\r\n\0]/.test(value);

/** Visible ASCII only, so the value survives a header unchanged; "*" would match any value. */
const isETag = (value: unknown): value is string =>
	typeof value === "string" && value !== "*" && /^[\x21-\x7e]+$/.test(value);

/** Encodes query options as REST parameters, or returns null when they are invalid. */
const queryParams = (query: QueryOptions): Record<string, string> | null => {
	if (typeof query !== "object" || query === null) return null;
	const { orderBy, startAt, endAt, equalTo, limitToFirst, limitToLast } = query;
	const order = ["$key", "$value", "$priority"].includes(orderBy) ? orderBy : cleanPath(orderBy);
	if (order === null) return null;
	if ((limitToFirst === undefined) === (limitToLast === undefined)) return null;
	if (equalTo !== undefined && (startAt !== undefined || endAt !== undefined)) return null;
	const params: Record<string, string> = { orderBy: JSON.stringify(order) };
	for (const [name, bound] of Object.entries({ startAt, endAt, equalTo })) {
		// A bound given as undefined is a caller's missing value: dropping it would widen the query.
		if (!(name in query)) continue;
		const valid = order === "$key" ? isValidKey(bound as string) : typeof bound === "string" || Number.isFinite(bound);
		if (!valid) return null;
		params[name] = JSON.stringify(bound);
	}
	for (const [name, limit] of Object.entries({ limitToFirst, limitToLast })) {
		if (limit === undefined) continue;
		if (!positiveInteger(limit)) return null;
		params[name] = String(limit);
	}
	return params;
};

const resolveTarget = (options: ClientOptions, fetch: Fetch, timeoutMs: number): Target => {
	const { databaseURL } = options;
	if (typeof databaseURL === "string" && databaseURL.replace(/\/$/, "") === EMULATOR_URL) {
		const namespace = options.emulatorNamespace;
		// No default: a guessed name is a database without the project's rules, where every check passes.
		if (namespace === undefined || namespace === "") {
			throw fail(
				"invalid_options",
				"emulator namespace is required: set emulatorNamespace to <project>-default-rtdb of the project the emulators run under",
			);
		}
		if (!isValidKey(namespace)) throw fail("invalid_options", "emulator namespace must be a valid Firebase key");
		const { authEmulatorURL } = options;
		if (authEmulatorURL === undefined) return { origin: EMULATOR_URL, namespace, tokens: null, mode: "emulator" };
		if (typeof authEmulatorURL !== "string" || authEmulatorURL.replace(/\/$/, "") !== AUTH_EMULATOR_URL) {
			throw fail("invalid_options", "auth emulator URL must be the local Auth emulator URL");
		}
		const { apiKey, email, password } = options;
		if (!credential(email) || !credential(password)) {
			throw fail("invalid_options", "email and password are required to sign in through the Auth emulator");
		}
		// The Auth emulator accepts any API key.
		const key = credential(apiKey) ? apiKey : "demo-api-key";
		const tokens = createPasswordTokens(EMULATOR_AUTH, key, email, password, fetch, timeoutMs, () => Date.now());
		return { origin: EMULATOR_URL, namespace, tokens, mode: "emulator" };
	}
	if (options.authEmulatorURL !== undefined) {
		throw fail("invalid_options", "the Auth emulator can only be used with the database emulator");
	}
	const origin = typeof databaseURL === "string" ? parseLiveOrigin(databaseURL) : null;
	if (!origin) {
		throw fail("invalid_options", "database URL must be an HTTPS Firebase origin or the local emulator URL");
	}
	const { apiKey, email, password } = options;
	if (!credential(apiKey) || !credential(email) || !credential(password)) {
		throw fail("invalid_options", "apiKey, email and password are required for a Firebase database");
	}
	const tokens = createPasswordTokens(GOOGLE_AUTH, apiKey, email, password, fetch, timeoutMs, () => Date.now());
	return { origin, namespace: "", tokens, mode: "live" };
};

/**
 * REST-only Firebase Realtime Database client: read and write any path with any
 * JSON. It knows nothing about the data it carries. Redirects are never
 * followed; errors never contain response bodies, URLs or credentials.
 * Sign-in happens on the first request, so a client can be created at module
 * scope in a Worker and reused across requests in the same isolate.
 */
const createClient = (options: ClientOptions): FirebaseClient => {
	const { timeoutMs = DEFAULT_TIMEOUT_MS, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES } = options;
	if (!positiveInteger(timeoutMs) || !positiveInteger(maxResponseBytes)) {
		throw fail("invalid_options", "timeoutMs and maxResponseBytes must be positive integers");
	}
	const fetch: Fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
	const { origin, namespace, tokens, mode } = resolveTarget(options, fetch, timeoutMs);
	let closed = false;

	const rest = async (
		method: string,
		path: string,
		value: unknown,
		expect: Expect,
		request?: RequestOptions,
		extras: Extras = {},
	): Promise<unknown> => {
		if (closed) throw fail("closed");
		const clean = extras.root && path === ROOT_PATH ? "" : cleanPath(path);
		if (clean === null) throw fail("invalid_path");
		let body: string | undefined;
		if (method !== "GET" && method !== "DELETE") {
			try {
				body = JSON.stringify(value);
			} catch {
				body = undefined;
			}
			if (body === undefined) throw fail("invalid_value");
		}
		const caller = request?.signal;
		const signal = requestSignal(timeoutMs, caller);
		try {
			const target = new URL(origin);
			target.pathname = clean === "" ? "/.json" : `/${clean.split("/").map(encodeURIComponent).join("/")}.json`;
			const headers: Record<string, string> = { ...extras.headers };
			if (mode === "emulator") target.searchParams.set("ns", namespace);
			if (tokens) target.searchParams.set("auth", await tokens.token(signal));
			else headers.Authorization = "Bearer owner";
			if (expect === "none") target.searchParams.set("print", "silent");
			for (const [name, param] of Object.entries(extras.params ?? {})) target.searchParams.set(name, param);
			if (body !== undefined) headers["Content-Type"] = "application/json";
			const response = await abortable(
				fetch(target.toString(), { method, headers, body, redirect: "manual", signal }),
				signal,
			);
			if (response.status === 401 || response.status === 403) {
				discard(response);
				tokens?.invalidate();
				throw fail("denied");
			}
			const specific = extras.errors?.[response.status];
			if (specific) {
				discard(response);
				throw fail(specific);
			}
			if (
				(expect === "none" && response.status === 204) ||
				(expect === "unread" && (response.status === 200 || response.status === 204))
			) {
				discard(response);
				return undefined;
			}
			if ((expect === "json" || expect === "etagged") && response.status === 200) {
				const etag = response.headers.get("etag");
				if (expect === "etagged" && !isETag(etag)) {
					discard(response);
					throw fail("invalid_response");
				}
				const bytes = await readLimited(response, maxResponseBytes, signal);
				if (bytes === null) throw fail("response_too_large");
				const parsed = parseJson(bytes);
				if (!isParsed(parsed)) throw fail("invalid_response");
				return expect === "etagged" ? { value: parsed, etag } : parsed;
			}
			discard(response);
			throw fail(isUnavailable(response.status) ? "unavailable" : "request_failed");
		} catch (error) {
			throw transportError(error, signal, caller);
		}
	};

	const get = <T = unknown>(path: string, request?: RequestOptions): Promise<T> =>
		rest("GET", path, undefined, "json", request) as Promise<T>;

	const getShallow = async (path: string, request?: RequestOptions): Promise<ShallowValue> => {
		const value = await rest("GET", path, undefined, "json", request, { root: true, params: { shallow: "true" } });
		if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean")
			return value;
		if (typeof value !== "object" || Array.isArray(value)) throw fail("invalid_response");
		for (const [key, child] of Object.entries(value)) {
			if (child !== true || !isValidKey(key)) throw fail("invalid_response");
		}
		return value as Readonly<Record<string, true>>;
	};

	const query = async <T = unknown>(
		path: string,
		options: QueryOptions,
		request?: RequestOptions,
	): Promise<Readonly<Record<string, T>>> => {
		const params = queryParams(options);
		if (params === null) throw fail("invalid_query");
		const found = await rest("GET", path, undefined, "json", request, { params, errors: { 400: "query_rejected" } });
		if (found === null) return {};
		if (typeof found !== "object") throw fail("invalid_response");
		// Firebase sends small integer keys as an array, with null for each absent key.
		if (Array.isArray(found))
			return Object.fromEntries(Object.entries(found as T[]).filter(([, child]) => child !== null));
		return found as Record<string, T>;
	};

	const getWithETag = <T = unknown>(path: string, request?: RequestOptions): Promise<ETagged<T>> =>
		rest("GET", path, undefined, "etagged", request, { headers: { "X-Firebase-ETag": "true" } }) as Promise<ETagged<T>>;

	const set = async (path: string, value: unknown, request?: RequestOptions): Promise<void> => {
		await rest("PUT", path, value, "none", request);
	};

	const setIfMatch = async (path: string, value: unknown, etag: string, request?: RequestOptions): Promise<void> => {
		if (!isETag(etag)) throw fail("invalid_value", "ETag must be one returned by getWithETag");
		// No print=silent: Firebase rejects it on a conditional write and answers with the stored value.
		await rest("PUT", path, value, "unread", request, {
			headers: { "If-Match": etag },
			errors: { 412: "precondition_failed" },
		});
	};

	const update = async (path: string, fields: Record<string, unknown>, request?: RequestOptions): Promise<void> => {
		if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw fail("invalid_value");
		await rest("PATCH", path, fields, "none", request);
	};

	const push = async (path: string, value: unknown, request?: RequestOptions): Promise<string> => {
		const created = await rest("POST", path, value, "json", request);
		const name = typeof created === "object" && created !== null ? (created as { name?: unknown }).name : undefined;
		if (typeof name !== "string" || !isValidKey(name)) throw fail("invalid_response");
		return name;
	};

	const remove = async (path: string, request?: RequestOptions): Promise<void> => {
		await rest("DELETE", path, undefined, "none", request);
	};

	const deleteIfMatch = async (path: string, etag: string, request?: RequestOptions): Promise<void> => {
		if (!isETag(etag)) throw fail("invalid_value", "ETag must be one returned by getWithETag");
		// No print=silent: Firebase rejects it on a conditional delete.
		await rest("DELETE", path, undefined, "unread", request, {
			headers: { "If-Match": etag },
			errors: { 412: "precondition_failed" },
		});
	};

	const close = (): void => {
		closed = true;
		tokens?.close();
	};

	return Object.freeze({
		mode,
		get,
		getShallow,
		query,
		getWithETag,
		set,
		setIfMatch,
		update,
		push,
		delete: remove,
		deleteIfMatch,
		close,
	});
};

export type { ClientOptions, ETagged, FirebaseClient, Mode, QueryBound, QueryOptions, RequestOptions, ShallowValue };
export { createClient, SERVER_TIMESTAMP };
