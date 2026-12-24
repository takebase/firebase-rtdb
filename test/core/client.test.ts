import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import type { FirebaseClient } from "../../src/core/index.ts";
import {
	AUTH_EMULATOR_URL,
	createClient,
	EMULATOR_URL,
	FirebaseRtdbError,
	isRetryable,
	isValidKey,
	ROOT_PATH,
	SERVER_TIMESTAMP,
} from "../../src/core/index.ts";
import { empty, hang, json, live, NAMESPACE, refreshed, scriptedFetch, signIn } from "./helpers.ts";

const rejectsWith = (promise: Promise<unknown>, code: string) =>
	assert.rejects(promise, (error: unknown) => error instanceof FirebaseRtdbError && error.code === code);

test("rejects database URLs that are not a Firebase origin or the emulator", () => {
	const bad = [
		"",
		"http://demo.firebaseio.com",
		"https://example.com",
		"https://firebaseio.com",
		"https://demo.firebaseio.com/otp",
		"https://demo.firebaseio.com?ns=x",
		"https://demo.firebaseio.com#x",
		"https://demo.firebaseio.com:443",
		"https://user:pw@demo.firebaseio.com",
		" https://demo.firebaseio.com",
		"http://localhost:9000",
		"http://127.0.0.1:9001",
	];
	for (const databaseURL of bad) {
		assert.throws(() => createClient({ ...live, databaseURL }), { code: "invalid_options" }, databaseURL);
	}
	assert.equal(createClient({ ...live, databaseURL: "https://demo.firebaseio.com/" }).mode, "live");
	assert.equal(createClient({ ...live, databaseURL: "https://x.europe-west1.firebasedatabase.app" }).mode, "live");
});

test("requires all three credentials for a live database", () => {
	for (const missing of ["apiKey", "email", "password"] as const) {
		assert.throws(() => createClient({ ...live, [missing]: "" }), { code: "invalid_options" });
	}
	assert.throws(() => createClient({ ...live, password: "a\nb" }), { code: "invalid_options" });
});

test("emulator requests use the namespace and owner bearer, never credentials", async () => {
	const { fetch, callAt } = scriptedFetch(() => json({ a: 1 }));
	const client = createClient({
		databaseURL: `${EMULATOR_URL}/`,
		emulatorNamespace: NAMESPACE,
		apiKey: "ignored",
		fetch,
	});
	assert.equal(client.mode, "emulator");
	assert.deepEqual(await client.get("otp/abc"), { a: 1 });
	const call = callAt(0);
	assert.equal(call.url.origin, EMULATOR_URL);
	assert.equal(call.url.pathname, "/otp/abc.json");
	assert.equal(call.url.searchParams.get("ns"), NAMESPACE);
	assert.equal(call.url.searchParams.has("auth"), false);
	assert.equal((call.init.headers as Record<string, string>).Authorization, "Bearer owner");
});

test("the emulator refuses a missing namespace before any request, and says what to set", () => {
	const { fetch, calls } = scriptedFetch();
	const withSignIn = { authEmulatorURL: AUTH_EMULATOR_URL, email: live.email, password: live.password };
	for (const options of [{}, { emulatorNamespace: "" }, withSignIn, { ...withSignIn, emulatorNamespace: "" }]) {
		assert.throws(() => createClient({ databaseURL: EMULATOR_URL, ...options, fetch }), {
			code: "invalid_options",
			message:
				"emulator namespace is required: set emulatorNamespace to <project>-default-rtdb of the project the emulators run under",
		});
	}
	assert.throws(() => createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: "a/b", fetch }), {
		code: "invalid_options",
		message: "emulator namespace must be a valid Firebase key",
	});
	assert.equal(calls.length, 0);
	// Firebase targets ignore the option, even a missing, empty or invalid one.
	for (const emulatorNamespace of [undefined, "", "a/b"]) {
		assert.equal(createClient({ ...live, emulatorNamespace, fetch }).mode, "live");
	}
});

test("signs in once and reuses the token, including for concurrent requests", async () => {
	const { fetch, calls, callAt } = scriptedFetch(
		signIn(),
		() => json(1),
		() => json(2),
		() => json(3),
	);
	const client = createClient({ ...live, fetch });
	assert.deepEqual(await Promise.all([client.get("a"), client.get("b")]), [1, 2]);
	assert.equal(await client.get("c"), 3);
	const auth = callAt(0);
	const reads = calls.slice(1);
	assert.equal(
		auth.url.origin + auth.url.pathname,
		"https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword",
	);
	assert.equal(auth.url.searchParams.get("key"), live.apiKey);
	assert.deepEqual(JSON.parse(auth.init.body as string), {
		email: live.email,
		password: live.password,
		returnSecureToken: true,
	});
	for (const read of reads) {
		assert.equal(read.url.origin, live.databaseURL);
		assert.equal(read.url.searchParams.get("auth"), "id-token-1");
		assert.equal(read.init.redirect, "manual");
	}
});

test("refreshes with the refresh token once the ID token is near expiry", async () => {
	// expiresIn of 31 seconds is inside the 30-second margin after one second passes.
	const { fetch, callAt } = scriptedFetch(
		signIn("id-token-1", "31"),
		() => json(1),
		refreshed(),
		() => json(2),
	);
	const client = createClient({ ...live, fetch });
	await client.get("a");
	await new Promise((resolve) => setTimeout(resolve, 1100));
	await client.get("b");
	const refresh = callAt(2);
	assert.equal(refresh.url.origin + refresh.url.pathname, "https://securetoken.googleapis.com/v1/token");
	const form = new URLSearchParams(refresh.init.body as string);
	assert.equal(form.get("grant_type"), "refresh_token");
	assert.equal(form.get("refresh_token"), "refresh-1");
	assert.equal(String(refresh.init.body).includes(live.password), false);
	assert.equal(callAt(3).url.searchParams.get("auth"), "id-token-2");
});

test("maps sign-in failures to rejected or unavailable", async () => {
	for (const [status, code] of [
		[400, "auth_rejected"],
		[403, "auth_rejected"],
		[429, "auth_unavailable"],
		[503, "auth_unavailable"],
	] as const) {
		const { fetch } = scriptedFetch(() => json({ error: "x" }, status));
		await rejectsWith(createClient({ ...live, fetch }).get("a"), code);
	}
	const network = scriptedFetch(() => Promise.reject(new TypeError("fetch failed")));
	await rejectsWith(createClient({ ...live, fetch: network.fetch }).get("a"), "auth_unavailable");
	for (const bad of [
		{},
		{ idToken: "t", refreshToken: "r", expiresIn: 3600 },
		{ idToken: "t", refreshToken: "r", expiresIn: "10" },
	]) {
		const { fetch } = scriptedFetch(() => json(bad));
		await rejectsWith(createClient({ ...live, fetch }).get("a"), "auth_unavailable");
	}
});

test("a rejected sign-in is retried on the next request", async () => {
	const { fetch } = scriptedFetch(
		() => json({}, 400),
		signIn(),
		() => json("ok"),
	);
	const client = createClient({ ...live, fetch });
	await rejectsWith(client.get("a"), "auth_rejected");
	assert.equal(await client.get("a"), "ok");
});

test("set, update and delete use print=silent and expect 204", async () => {
	const { fetch, callAt } = scriptedFetch(
		signIn(),
		() => empty(),
		() => empty(),
		() => empty(),
		() => json(null, 200),
	);
	const client = createClient({ ...live, fetch });
	await client.set("a/b", { at: SERVER_TIMESTAMP });
	await client.update("a/b", { "c/d": 1 });
	await client.delete("a/b");
	await rejectsWith(client.set("a/b", 1), "request_failed");
	const put = callAt(1);
	const patch = callAt(2);
	const del = callAt(3);
	assert.equal(put.init.method, "PUT");
	assert.equal(put.init.body, '{"at":{".sv":"timestamp"}}');
	assert.equal((put.init.headers as Record<string, string>)["Content-Type"], "application/json");
	assert.equal(patch.init.method, "PATCH");
	assert.equal(del.init.method, "DELETE");
	assert.equal(del.init.body, undefined);
	for (const call of [put, patch, del]) assert.equal(call.url.searchParams.get("print"), "silent");
});

test("push returns the generated key and validates it", async () => {
	const { fetch, callAt } = scriptedFetch(
		signIn(),
		() => json({ name: "-NabcDEF123" }),
		() => json({ name: "a/b" }),
		() => json({}),
	);
	const client = createClient({ ...live, fetch });
	assert.equal(await client.push("otp/abc", { v: "1" }), "-NabcDEF123");
	assert.equal(callAt(1).init.method, "POST");
	assert.equal(callAt(1).url.searchParams.has("print"), false);
	await rejectsWith(client.push("otp/abc", 1), "invalid_response");
	await rejectsWith(client.push("otp/abc", 1), "invalid_response");
});

test("validates paths and values before any request", async () => {
	const { fetch, calls } = scriptedFetch();
	const client = createClient({ ...live, fetch });
	for (const path of ["", "/", "a//b", "a/.b", "a#b", "a$b", "a[b", "x\u0001", "\uD800", "k".repeat(769)]) {
		await rejectsWith(client.get(path), "invalid_path");
	}
	await rejectsWith(client.set("a", undefined), "invalid_value");
	await rejectsWith(client.set("a", 1n), "invalid_value");
	await rejectsWith(client.update("a", [] as never), "invalid_value");
	assert.equal(calls.length, 0);
	assert.equal(isValidKey("é".repeat(384)), true);
	assert.equal(isValidKey("é".repeat(385)), false);
});

test("trims surrounding slashes and percent-encodes keys", async () => {
	const { fetch, callAt } = scriptedFetch(() => json(null));
	await createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch }).get("/otp/a b%/");
	assert.equal(callAt(0).url.pathname, "/otp/a%20b%25.json");
});

test("denied responses invalidate the token so the next request refreshes", async () => {
	const { fetch, callAt } = scriptedFetch(
		signIn(),
		() => json({ error: "Permission denied" }, 401),
		refreshed(),
		() => json(1),
	);
	const client = createClient({ ...live, fetch });
	await rejectsWith(client.get("a"), "denied");
	assert.equal(await client.get("a"), 1);
	assert.equal(callAt(2).url.hostname, "securetoken.googleapis.com");
});

test("redirects, oversized and malformed bodies fail without following or parsing", async () => {
	const { fetch } = scriptedFetch(
		() => new Response(null, { status: 307, headers: { Location: "https://evil.example/" } }),
		() => json("x".repeat(100)),
		() => new Response("{not json", { status: 200 }),
		() => new Response(new Uint8Array([0x22, 0xff, 0x22]), { status: 200 }),
	);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, maxResponseBytes: 50, fetch });
	await rejectsWith(client.get("a"), "request_failed");
	await rejectsWith(client.get("a"), "response_too_large");
	await rejectsWith(client.get("a"), "invalid_response");
	await rejectsWith(client.get("a"), "invalid_response");
});

const declaredTooLarge = () =>
	new Response("{}", { status: 200, headers: { "Content-Type": "application/json", "Content-Length": "51" } });
const streamedTooLarge = () =>
	new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(`"${"x".repeat(30)}`));
				controller.enqueue(new TextEncoder().encode(`${"x".repeat(30)}"`));
				controller.close();
			},
		}),
		{ status: 200 },
	);

test("over-size bodies are response_too_large for get, getShallow and push", async () => {
	const { fetch, remaining } = scriptedFetch(
		declaredTooLarge,
		streamedTooLarge,
		declaredTooLarge,
		streamedTooLarge,
		declaredTooLarge,
		streamedTooLarge,
		() => new Response("{not json", { status: 200 }),
		() => new Response("{not json", { status: 200 }),
	);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, maxResponseBytes: 50, fetch });
	for (const read of [() => client.get("a"), () => client.getShallow("a"), () => client.push("a", 1)]) {
		for (let i = 0; i < 2; i++) {
			await assert.rejects(read(), (error: unknown) => {
				assert.ok(error instanceof FirebaseRtdbError);
				assert.equal(error.code, "response_too_large");
				assert.equal(error.message, "database response exceeds maxResponseBytes");
				return true;
			});
		}
	}
	await rejectsWith(client.getShallow("a"), "invalid_response");
	await rejectsWith(client.push("a", 1), "invalid_response");
	assert.equal(remaining(), 0);
});

test("a Firebase-style 400 reply is request_failed", async () => {
	const { fetch } = scriptedFetch(
		() => json({ error: "Data requested exceeds the maximum size that can be accessed with a single request." }, 400),
		() => json({ error: "Data requested exceeds the maximum size that can be accessed with a single request." }, 400),
	);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	await rejectsWith(client.get("a"), "request_failed");
	await assert.rejects(client.getShallow("a"), (error: unknown) => {
		assert.ok(error instanceof FirebaseRtdbError);
		assert.equal(error.code, "request_failed");
		assert.doesNotMatch(error.message, /maximum size|127\.0\.0\.1|\/a/);
		return true;
	});
});

test("getShallow returns child keys or the primitive and sends shallow=true", async () => {
	const { fetch, callAt } = scriptedFetch(
		signIn(),
		() => json({ a: true, "b-1": true }),
		() => json("text"),
		() => json(42),
		() => json(false),
		() => json(null),
		() => json({}),
	);
	const client = createClient({ ...live, fetch });
	assert.deepEqual(await client.getShallow("otp/x"), { a: true, "b-1": true });
	assert.equal(await client.getShallow("otp/x"), "text");
	assert.equal(await client.getShallow("otp/x"), 42);
	assert.equal(await client.getShallow("otp/x"), false);
	assert.equal(await client.getShallow("otp/x"), null);
	assert.deepEqual(await client.getShallow("otp/x"), {});
	const read = callAt(1).url;
	assert.equal(callAt(1).init.method, "GET");
	assert.equal(callAt(1).init.redirect, "manual");
	assert.equal(read.pathname, "/otp/x.json");
	assert.deepEqual([...read.searchParams.keys()].sort(), ["auth", "shallow"]);
	assert.equal(read.searchParams.get("shallow"), "true");
	assert.equal(read.searchParams.get("auth"), "id-token-1");
});

test("getShallow on the emulator sends only ns and shallow", async () => {
	const { fetch, callAt } = scriptedFetch(() => json({ a: true }));
	await createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch }).getShallow("a");
	assert.deepEqual([...callAt(0).url.searchParams.keys()].sort(), ["ns", "shallow"]);
});

test("getShallow rejects objects that are not a map of valid keys to true", async () => {
	const bad = [{ a: 1 }, { a: true, b: { c: true } }, { a: "true" }, [true], { "a.b": true }];
	const { fetch } = scriptedFetch(...bad.map((value) => () => json(value)));
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	for (let i = 0; i < bad.length; i++) await rejectsWith(client.getShallow("a"), "invalid_response");
});

test("ROOT_PATH reads the root only through getShallow", async () => {
	assert.equal(ROOT_PATH, "/");
	const { fetch, calls, callAt } = scriptedFetch(() => json({ a: true }));
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	assert.deepEqual(await client.getShallow(ROOT_PATH), { a: true });
	assert.equal(callAt(0).url.pathname, "/.json");
	assert.equal(callAt(0).url.searchParams.get("shallow"), "true");
	for (const path of ["", "//", "a//b"]) await rejectsWith(client.getShallow(path), "invalid_path");
	for (const path of [ROOT_PATH, ""]) {
		await rejectsWith(client.get(path), "invalid_path");
		await rejectsWith(client.set(path, 1), "invalid_path");
		await rejectsWith(client.update(path, { a: 1 }), "invalid_path");
		await rejectsWith(client.push(path, 1), "invalid_path");
		await rejectsWith(client.delete(path), "invalid_path");
	}
	assert.equal(calls.length, 1);
});

test("getShallow keeps denial, timeout, abort and no-redirect behavior", async () => {
	const denied = scriptedFetch(
		signIn(),
		() => json({ error: "Permission denied" }, 403),
		refreshed(),
		() => json({ a: true }),
	);
	const client = createClient({ ...live, fetch: denied.fetch });
	await rejectsWith(client.getShallow("a"), "denied");
	assert.deepEqual(await client.getShallow("a"), { a: true });
	assert.equal(denied.callAt(2).url.hostname, "securetoken.googleapis.com");

	const redirect = scriptedFetch(
		() => new Response(null, { status: 307, headers: { Location: "https://evil.example/" } }),
	);
	await rejectsWith(
		createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch: redirect.fetch }).getShallow("a"),
		"request_failed",
	);
	assert.equal(redirect.calls.length, 1);

	const timeout = scriptedFetch(hang);
	await rejectsWith(
		createClient({
			databaseURL: EMULATOR_URL,
			emulatorNamespace: NAMESPACE,
			timeoutMs: 20,
			fetch: timeout.fetch,
		}).getShallow("a"),
		"timeout",
	);

	const aborted = scriptedFetch(hang);
	const controller = new AbortController();
	const pending = createClient({
		databaseURL: EMULATOR_URL,
		emulatorNamespace: NAMESPACE,
		fetch: aborted.fetch,
	}).getShallow("a", {
		signal: controller.signal,
	});
	controller.abort();
	await rejectsWith(pending, "aborted");
});

test("distinguishes timeout, caller abort and connection failure", async () => {
	const timeout = scriptedFetch(hang);
	await rejectsWith(
		createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, timeoutMs: 20, fetch: timeout.fetch }).get(
			"a",
		),
		"timeout",
	);

	const aborted = scriptedFetch(hang);
	const controller = new AbortController();
	const pending = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch: aborted.fetch }).get(
		"a",
		{
			signal: controller.signal,
		},
	);
	controller.abort();
	await rejectsWith(pending, "aborted");

	const broken = scriptedFetch(() => Promise.reject(new TypeError("fetch failed")));
	await rejectsWith(
		createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch: broken.fetch }).get("a"),
		"connection_failed",
	);
});

test("the deadline also covers a stalled body and a fetch that ignores its signal", async () => {
	const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
	const body = scriptedFetch(() => new Response(stalled, { status: 200 }));
	await rejectsWith(
		createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, timeoutMs: 20, fetch: body.fetch }).get(
			"a",
		),
		"timeout",
	);

	const deaf = scriptedFetch(() => new Promise<Response>(() => {}));
	await rejectsWith(
		createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, timeoutMs: 20, fetch: deaf.fetch }).get(
			"a",
		),
		"timeout",
	);
});

test("a caller abort while waiting for sign-in does not cancel the shared sign-in", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	const { fetch } = scriptedFetch(
		async () => {
			await gate;
			return signIn();
		},
		() => json("second"),
	);
	const client = createClient({ ...live, fetch });
	const controller = new AbortController();
	const first = client.get("a", { signal: controller.signal });
	const second = client.get("b");
	controller.abort();
	await rejectsWith(first, "aborted");
	release();
	assert.equal(await second, "second");
});

test("a failed sign-in started by an already-aborted request is never an unhandled rejection", async () => {
	const unhandled: unknown[] = [];
	const listener = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", listener);
	try {
		const { fetch } = scriptedFetch(json({ error: { message: "INVALID_PASSWORD" } }, 400));
		const controller = new AbortController();
		controller.abort();
		await rejectsWith(createClient({ ...live, fetch }).get("a", { signal: controller.signal }), "aborted");
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", listener);
	}
});

test("errors never include URLs, tokens or credentials", async () => {
	const { fetch } = scriptedFetch(signIn("secret-id-token"), () => json({ error: "detail" }, 500));
	const error = await createClient({ ...live, fetch })
		.get("otp/abc")
		.catch((e: unknown) => e);
	assert.ok(error instanceof FirebaseRtdbError);
	const text = `${error.message} ${error.stack ?? ""} ${JSON.stringify(error)}`;
	for (const secret of ["secret-id-token", live.password, live.apiKey, live.databaseURL, "otp/abc", "detail"]) {
		assert.equal(text.includes(secret), false, secret);
	}
});

test("the client object is frozen and dumps no credentials or tokens", async () => {
	const { fetch } = scriptedFetch(signIn("secret-id-token"), () => json(1));
	const client = createClient({ ...live, fetch });
	await client.get("a");
	const dumps = [
		inspect(client, { depth: 10, showHidden: true }),
		JSON.stringify(client),
		JSON.stringify({ ...client }),
	];
	for (const dump of dumps) {
		for (const secret of ["secret-id-token", "refresh-1", live.password, live.apiKey, live.email]) {
			assert.equal(dump.includes(secret), false, secret);
		}
	}
	assert.equal(Object.isFrozen(client), true);
	assert.throws(() => {
		(client as { get: unknown }).get = () => {};
	}, TypeError);
});

test("close forgets credentials and fails later calls", async () => {
	const { fetch, calls } = scriptedFetch();
	const client = createClient({ ...live, fetch });
	client.close();
	await rejectsWith(client.get("a"), "closed");
	assert.equal(calls.length, 0);
});

const byTs = { orderBy: "ts", limitToFirst: 2 };

test("query encodes its options and returns an unordered record", async () => {
	const { fetch, calls, callAt } = scriptedFetch(
		signIn(),
		() => json({ b: { ts: 2 }, a: { ts: 1 } }),
		() => json({}),
		() => json({}),
		() => json({}),
	);
	const client = createClient({ ...live, fetch });
	assert.deepEqual(await client.query("otp", { orderBy: "meta/ts", startAt: 1.5, endAt: 'é & "+b', limitToFirst: 2 }), {
		a: { ts: 1 },
		b: { ts: 2 },
	});
	const { url, init } = callAt(1);
	assert.equal(init.method, "GET");
	assert.equal(init.redirect, "manual");
	assert.equal(url.pathname, "/otp.json");
	assert.deepEqual(Object.fromEntries(url.searchParams), {
		auth: "id-token-1",
		orderBy: '"meta/ts"',
		startAt: "1.5",
		endAt: '"é & \\"+b"',
		limitToFirst: "2",
	});
	assert.match(url.search, /orderBy=%22meta%2Fts%22/);
	assert.match(url.search, /%26.*%2Bb/);

	await client.query("otp", { orderBy: "$key", equalTo: "abc", limitToLast: 1 });
	assert.deepEqual(Object.fromEntries(callAt(2).url.searchParams), {
		auth: "id-token-1",
		orderBy: '"$key"',
		equalTo: '"abc"',
		limitToLast: "1",
	});
	for (const orderBy of ["$value", "$priority"]) await client.query("otp", { orderBy, equalTo: 0, limitToLast: 1 });
	assert.deepEqual(
		calls.slice(3).map((call) => call.url.searchParams.get("orderBy")),
		['"$value"', '"$priority"'],
	);
	assert.equal(calls.length, 5, "one sign-in is shared");
});

test("query maps null to an empty record and an array to its keys", async () => {
	const { fetch } = scriptedFetch(
		() => json(null),
		() => json([null, { ts: 1 }, null, false]),
		() => json(5),
		() => json("x"),
	);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	assert.deepEqual(await client.query("a", byTs), {});
	assert.deepEqual(await client.query("a", byTs), { 1: { ts: 1 }, 3: false });
	await rejectsWith(client.query("a", byTs), "invalid_response");
	await rejectsWith(client.query("a", byTs), "invalid_response");
});

test("invalid query options fail before any request", async () => {
	const { fetch, calls } = scriptedFetch();
	const client = createClient({ ...live, fetch });
	const bad: unknown[] = [
		undefined,
		null,
		{ limitToFirst: 1 },
		{ orderBy: "", limitToFirst: 1 },
		{ orderBy: "$other", limitToFirst: 1 },
		{ orderBy: "a//b", limitToFirst: 1 },
		{ orderBy: "ts" },
		{ orderBy: "ts", limitToFirst: 1, limitToLast: 1 },
		...[0, -1, 1.5, NaN, Infinity, "1", null].map((limitToFirst) => ({ orderBy: "ts", limitToFirst })),
		{ ...byTs, equalTo: 1, startAt: 1 },
		{ ...byTs, equalTo: 1, endAt: 1 },
		...[NaN, Infinity, true, null, {}].map((startAt) => ({ ...byTs, startAt })),
		...["startAt", "endAt", "equalTo"].map((bound) => ({ ...byTs, [bound]: undefined })),
		...[1, "", "a/b"].map((startAt) => ({ orderBy: "$key", limitToFirst: 1, startAt })),
	];
	for (const options of bad) await rejectsWith(client.query("a", options as never), "invalid_query");
	assert.equal(calls.length, 0);
});

test("a 400 is query_rejected for query only", async () => {
	const missingIndex = () => json({ error: "Index not defined" }, 400);
	const { fetch, remaining } = scriptedFetch(missingIndex, missingIndex, missingIndex);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	await rejectsWith(client.query("a", byTs), "query_rejected");
	await rejectsWith(client.getWithETag("a"), "request_failed");
	await rejectsWith(client.deleteIfMatch("a", "e1"), "request_failed");
	assert.equal(remaining(), 0);
});

const withETag = (value: unknown, etag?: string) =>
	new Response(JSON.stringify(value), { status: 200, headers: etag === undefined ? {} : { ETag: etag } });

test("getWithETag returns the value and the exact ETag", async () => {
	const { fetch, callAt } = scriptedFetch(
		() => withETag({ v: 1 }, "LkoDN24+/8="),
		() => withETag(null, "null_etag"),
		() => withETag(1, 'W/"q"'),
		() => json(1),
	);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	assert.deepEqual(await client.getWithETag("a"), { value: { v: 1 }, etag: "LkoDN24+/8=" });
	assert.deepEqual(await client.getWithETag("a"), { value: null, etag: "null_etag" });
	assert.deepEqual(await client.getWithETag("a"), { value: 1, etag: 'W/"q"' });
	assert.equal(new Headers(callAt(0).init.headers).get("X-Firebase-ETag"), "true");
	await client.get("a");
	assert.equal(new Headers(callAt(3).init.headers).has("X-Firebase-ETag"), false);
});

test("getWithETag rejects a missing or unusable ETag", async () => {
	const etags = [undefined, "", "*", "a b", "\u00e9"];
	const { fetch } = scriptedFetch(...etags.map((etag) => () => withETag(1, etag)));
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	for (const _etag of etags) await rejectsWith(client.getWithETag("a"), "invalid_response");
});

test("deleteIfMatch sends the exact ETag and accepts 200 or 204", async () => {
	const { fetch, callAt } = scriptedFetch(
		() => json(null),
		() => empty(),
	);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	assert.equal(await client.deleteIfMatch("a/b", '"e+/1="'), undefined);
	assert.equal(await client.deleteIfMatch("a/b", "e2"), undefined);
	assert.equal(callAt(0).init.method, "DELETE");
	assert.equal(callAt(0).url.pathname, "/a/b.json");
	assert.equal(new Headers(callAt(0).init.headers).get("If-Match"), '"e+/1="');
	assert.deepEqual([...callAt(0).url.searchParams.keys()], ["ns"]);
});

test("setIfMatch sends the value with the exact ETag and accepts 200 or 204", async () => {
	const { fetch, callAt } = scriptedFetch(
		() => json({ revision: 2 }),
		() => empty(),
	);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	assert.equal(await client.setIfMatch("a/b", { revision: 2, at: SERVER_TIMESTAMP }, '"e+/1="'), undefined);
	assert.equal(await client.setIfMatch("a/b", null, "e2"), undefined);
	const put = callAt(0);
	assert.equal(put.init.method, "PUT");
	assert.equal(put.url.pathname, "/a/b.json");
	assert.equal(put.init.body, '{"revision":2,"at":{".sv":"timestamp"}}');
	const headers = new Headers(put.init.headers);
	assert.equal(headers.get("If-Match"), '"e+/1="');
	assert.equal(headers.get("Content-Type"), "application/json");
	// No print=silent: Firebase refuses it on a conditional write.
	assert.deepEqual([...put.url.searchParams.keys()], ["ns"]);
	assert.equal(callAt(1).init.body, "null");
});

test("setIfMatch rejects unusable ETags and values before any request", async () => {
	const { fetch, calls } = scriptedFetch();
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	for (const etag of ["", "*", " * ", "a\r\nX: 1", "a\0", "\u20ac", undefined, null, 1]) {
		await assert.rejects(client.setIfMatch("a", 1, etag as never), {
			code: "invalid_value",
			message: "ETag must be one returned by getWithETag",
		});
	}
	await rejectsWith(client.setIfMatch("a", undefined, "e1"), "invalid_value");
	await rejectsWith(client.setIfMatch("a", 1n, "e1"), "invalid_value");
	await rejectsWith(client.setIfMatch("a//b", 1, "e1"), "invalid_path");
	assert.equal(calls.length, 0);
});

test("setIfMatch reports a 412 as precondition_failed, sent once and without details", async () => {
	const { fetch, calls } = scriptedFetch(
		signIn("secret-id-token"),
		() => new Response('{"v":"current-value"}', { status: 412, headers: { ETag: "new-etag" } }),
	);
	const error = await createClient({ ...live, fetch })
		.setIfMatch("collections/abc", { v: "secret-value" }, "old-etag")
		.catch((e: unknown) => e);
	assert.ok(error instanceof FirebaseRtdbError);
	assert.equal(error.code, "precondition_failed");
	assert.equal(calls.length, 2);
	const text = `${error.message} ${error.stack ?? ""} ${JSON.stringify(error)}`;
	for (const secret of [
		"secret-id-token",
		"collections/abc",
		"current-value",
		"secret-value",
		"old-etag",
		"new-etag",
	]) {
		assert.equal(text.includes(secret), false, secret);
	}
});

test("deleteIfMatch rejects unusable ETags before any request", async () => {
	const { fetch, calls } = scriptedFetch();
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	for (const etag of ["", "*", " * ", "a\r\nX: 1", "a\0", "\u20ac", undefined, null, 1]) {
		await assert.rejects(client.deleteIfMatch("a", etag as never), {
			code: "invalid_value",
			message: "ETag must be one returned by getWithETag",
		});
	}
	assert.equal(calls.length, 0);
});

test("a 412 is precondition_failed, sent once and without details", async () => {
	const { fetch, calls } = scriptedFetch(
		signIn("secret-id-token"),
		() => new Response('{"v":"current-value"}', { status: 412, headers: { ETag: "new-etag" } }),
	);
	const error = await createClient({ ...live, fetch })
		.deleteIfMatch("otp/abc", "old-etag")
		.catch((e: unknown) => e);
	assert.ok(error instanceof FirebaseRtdbError);
	assert.equal(error.code, "precondition_failed");
	assert.equal(calls.length, 2);
	const text = `${error.message} ${error.stack ?? ""} ${JSON.stringify(error)}`;
	for (const secret of ["secret-id-token", "otp/abc", "current-value", "old-etag", "new-etag", live.databaseURL]) {
		assert.equal(text.includes(secret), false, secret);
	}
});

test("query and the ETag operations fail once closed", async () => {
	const { fetch, calls } = scriptedFetch();
	const client = createClient({ ...live, fetch });
	client.close();
	await rejectsWith(client.query("a", byTs), "closed");
	await rejectsWith(client.getWithETag("a"), "closed");
	await rejectsWith(client.deleteIfMatch("a", "e1"), "closed");
	await rejectsWith(client.setIfMatch("a", 1, "e1"), "closed");
	assert.equal(calls.length, 0);
});

const operations: ((client: FirebaseClient, path: string, signal?: AbortSignal) => Promise<unknown>)[] = [
	(client, path, signal) => client.query(path, byTs, { signal }),
	(client, path, signal) => client.getWithETag(path, { signal }),
	(client, path, signal) => client.deleteIfMatch(path, "e1", { signal }),
	(client, path, signal) => client.setIfMatch(path, { v: 1 }, "e1", { signal }),
];

test("concurrent query and ETag operations share one sign-in and one refresh", async () => {
	const ok = () => withETag({}, "e1");
	const { fetch, calls, callAt } = scriptedFetch(
		signIn(),
		...operations.map(() => ok),
		() => json({}, 403),
		refreshed(),
		...operations.map(() => ok),
	);
	const n = operations.length;
	const first = Array<string>(n).fill("id-token-1");
	const second = Array<string>(n).fill("id-token-2");
	const client = createClient({ ...live, fetch });
	const tokens = (from: number) => calls.slice(from).map((call) => call.url.searchParams.get("auth"));

	await Promise.all(operations.map((run) => run(client, "a")));
	assert.equal(calls.length, 1 + n);
	assert.deepEqual(tokens(1), first);

	await rejectsWith(client.get("a"), "denied");
	await Promise.all(operations.map((run) => run(client, "a")));
	assert.equal(calls.length, 3 + 2 * n);
	assert.equal(callAt(2 + n).url.hostname, "securetoken.googleapis.com");
	assert.deepEqual(tokens(3 + n), second);
});

test("query and the ETag operations share the request rules", async () => {
	for (const run of operations) {
		const untouched = scriptedFetch();
		const local = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch: untouched.fetch });
		for (const path of ["", ROOT_PATH, "a//b"]) await rejectsWith(run(local, path), "invalid_path");
		assert.equal(untouched.calls.length, 0);

		for (const status of [401, 403]) {
			const denied = scriptedFetch(
				signIn(),
				() => json({}, status),
				refreshed(),
				() => withETag({}, "e1"),
			);
			const client = createClient({ ...live, fetch: denied.fetch });
			await rejectsWith(run(client, "a"), "denied");
			await run(client, "a");
			assert.equal(denied.callAt(2).url.hostname, "securetoken.googleapis.com");
			assert.equal(denied.callAt(3).url.searchParams.get("auth"), "id-token-2");
		}

		const redirect = scriptedFetch(
			() => new Response(null, { status: 307, headers: { Location: "https://evil.example/" } }),
		);
		await rejectsWith(
			run(createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch: redirect.fetch }), "a"),
			"request_failed",
		);
		assert.equal(redirect.callAt(0).init.redirect, "manual");

		const slow = scriptedFetch(hang);
		await rejectsWith(
			run(
				createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, timeoutMs: 20, fetch: slow.fetch }),
				"a",
			),
			"timeout",
		);

		const controller = new AbortController();
		const pending = run(
			createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch: scriptedFetch(hang).fetch }),
			"a",
			controller.signal,
		);
		controller.abort();
		await rejectsWith(pending, "aborted");
	}
	const large = scriptedFetch(
		() => withETag("x".repeat(100), "e1"),
		() => withETag("x".repeat(100), "e1"),
	);
	const capped = createClient({
		databaseURL: EMULATOR_URL,
		emulatorNamespace: NAMESPACE,
		maxResponseBytes: 50,
		fetch: large.fetch,
	});
	await rejectsWith(capped.query("a", byTs), "response_too_large");
	await rejectsWith(capped.getWithETag("a"), "response_too_large");
});

// Auth emulator sign-in.

test("the emulator signs in through the Auth emulator, so the database rules apply", async () => {
	const { fetch, calls } = scriptedFetch(
		signIn("user-token", "60"),
		() => json(1),
		refreshed("user-token-2"),
		() => json(2),
	);
	let now = Date.now();
	const realNow = Date.now;
	Date.now = () => now;
	try {
		const client = createClient({
			databaseURL: EMULATOR_URL,
			authEmulatorURL: `${AUTH_EMULATOR_URL}/`,
			emulatorNamespace: "demo-tenant-a",
			email: live.email,
			password: live.password,
			fetch,
		});
		assert.equal(client.mode, "emulator");
		assert.equal(await client.get("a"), 1);
		now += 60_000;
		assert.equal(await client.get("a"), 2);
	} finally {
		Date.now = realNow;
	}
	const [signInCall, read, refresh, reread] = calls;
	assert.ok(signInCall && read && refresh && reread);
	assert.equal(
		signInCall.url.origin + signInCall.url.pathname,
		`${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword`,
	);
	assert.equal(signInCall.url.searchParams.get("key"), "demo-api-key");
	assert.equal(read.url.origin, EMULATOR_URL);
	assert.equal(read.url.searchParams.get("auth"), "user-token");
	assert.equal(read.url.searchParams.get("ns"), "demo-tenant-a");
	// Headers matches names case-insensitively, so no spelling of Authorization is sent.
	assert.equal(new Headers(read.init.headers).has("authorization"), false);
	assert.equal(refresh.url.origin + refresh.url.pathname, `${AUTH_EMULATOR_URL}/securetoken.googleapis.com/v1/token`);
	assert.equal(reread.url.searchParams.get("auth"), "user-token-2");
});

test("the Auth emulator sign-in uses a given apiKey, and a denied read is denied", async () => {
	const { fetch, callAt } = scriptedFetch(signIn("user-token"), () => json({ error: "Permission denied" }, 401));
	const client = createClient({
		databaseURL: EMULATOR_URL,
		emulatorNamespace: NAMESPACE,
		authEmulatorURL: AUTH_EMULATOR_URL,
		apiKey: "local-key",
		email: live.email,
		password: live.password,
		fetch,
	});
	await rejectsWith(client.get("a"), "denied");
	assert.equal(callAt(0).url.searchParams.get("key"), "local-key");
	assert.equal(callAt(1).url.searchParams.get("ns"), NAMESPACE);
});

test("without authEmulatorURL the emulator never reads the credentials", () => {
	const options = { databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE } as Parameters<typeof createClient>[0];
	for (const name of ["apiKey", "email", "password"]) {
		Object.defineProperty(options, name, {
			enumerable: true,
			get: () => {
				throw new Error(`${name} was read`);
			},
		});
	}
	assert.equal(createClient(options).mode, "emulator");
});

test("the Auth emulator is accepted only at its fixed local URL, with credentials and the database emulator", () => {
	const user = { email: live.email, password: live.password };
	for (const authEmulatorURL of [
		"",
		"http://localhost:9099",
		"http://127.0.0.1:9098",
		"https://127.0.0.1:9099",
		"http://127.0.0.1:9099/x",
	]) {
		assert.throws(
			() => createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, authEmulatorURL, ...user }),
			{
				code: "invalid_options",
			},
		);
	}
	assert.throws(
		() => createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, authEmulatorURL: AUTH_EMULATOR_URL }),
		{
			code: "invalid_options",
		},
	);
	assert.throws(
		() =>
			createClient({
				databaseURL: EMULATOR_URL,
				emulatorNamespace: NAMESPACE,
				authEmulatorURL: AUTH_EMULATOR_URL,
				email: live.email,
			}),
		{
			code: "invalid_options",
		},
	);
	assert.throws(
		() =>
			createClient({
				databaseURL: EMULATOR_URL,
				emulatorNamespace: NAMESPACE,
				authEmulatorURL: AUTH_EMULATOR_URL,
				password: live.password,
			}),
		{
			code: "invalid_options",
		},
	);
	assert.throws(() => createClient({ ...live, authEmulatorURL: AUTH_EMULATOR_URL }), { code: "invalid_options" });
});

// Retryable failures.

test("throttling and server errors are unavailable and retryable; other failures are not", async () => {
	const statuses = [408, 429, 500, 503, 599, 400, 404, 307, 600];
	const { fetch } = scriptedFetch(
		// Response refuses statuses above 599, so status 600 is set on the instance.
		...statuses.map(
			(status) => () =>
				status <= 599
					? json({ error: "x" }, status)
					: Object.defineProperty(json({ error: "x" }), "status", { value: status }),
		),
		hang,
		() => Promise.reject(new TypeError("fetch failed")),
	);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, timeoutMs: 20, fetch });
	const codes: string[] = [];
	const retryable: boolean[] = [];
	for (let i = 0; i < statuses.length + 2; i++) {
		const error = await client.get("a").then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof FirebaseRtdbError);
		codes.push(error.code);
		retryable.push(isRetryable(error));
		if (error.code === "unavailable") assert.equal(error.message, "database temporarily unavailable");
	}
	assert.deepEqual(codes, [
		"unavailable",
		"unavailable",
		"unavailable",
		"unavailable",
		"unavailable",
		"request_failed",
		"request_failed",
		"request_failed",
		"request_failed",
		"timeout",
		"connection_failed",
	]);
	assert.deepEqual(retryable, [true, true, true, true, true, false, false, false, false, true, true]);
});

test("operation-specific codes still win over unavailable, and writes report unavailable too", async () => {
	const { fetch } = scriptedFetch(
		() => json({ error: "Index not defined" }, 400),
		() => json({ error: "x" }, 412),
		() => json({ error: "x" }, 503),
		() => json({ error: "x" }, 502),
	);
	const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: NAMESPACE, fetch });
	await rejectsWith(client.query("a", { orderBy: "n", limitToFirst: 1 }), "query_rejected");
	await rejectsWith(client.deleteIfMatch("a", "e1"), "precondition_failed");
	await rejectsWith(client.set("a", 1), "unavailable");
	await rejectsWith(client.deleteIfMatch("a", "e1"), "unavailable");
});

test("isRetryable is true only for the retryable FirebaseRtdbError codes", async () => {
	const { fetch } = scriptedFetch(json({ error: "x" }, 503));
	const live503 = await createClient({ ...live, fetch })
		.get("a")
		.catch((e: unknown) => e);
	assert.ok(live503 instanceof FirebaseRtdbError);
	assert.equal(live503.code, "auth_unavailable");
	assert.equal(isRetryable(live503), true);
	for (const other of [new Error("timeout"), { code: "timeout" }, "unavailable", null, undefined]) {
		assert.equal(isRetryable(other), false);
	}
	assert.throws(
		() => createClient({ databaseURL: "x" }),
		(error: unknown) => !isRetryable(error),
	);
});
