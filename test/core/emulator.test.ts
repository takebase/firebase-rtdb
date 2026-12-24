import assert from "node:assert/strict";
import test from "node:test";

import {
	AUTH_EMULATOR_URL,
	createClient,
	DEFAULT_EMULATOR_NAMESPACE,
	EMULATOR_URL,
	FirebaseRtdbError,
} from "../../src/core/index.ts";

// Against the real Auth and Realtime Database emulators. Runs only inside
// `pnpm test:emulator`, which sets FIREBASE_RTDB_EMULATOR_TEST=1 inside
// firebase emulators:exec; otherwise skipped, even when emulator hosts are set. database.rules.json denies everything, so a signed-in user
// is denied while the admin owner is not.

const running =
	process.env.FIREBASE_RTDB_EMULATOR_TEST === "1" &&
	Boolean(process.env.FIREBASE_DATABASE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);
const skip = running ? false : "needs the Firebase emulators: run pnpm test:emulator";
const path = `firebase-rtdb-test/${Date.now()}`;
// emulators:exec sets GCLOUD_PROJECT; the rules apply to that project's default database only.
const namespace = process.env.GCLOUD_PROJECT
	? `${process.env.GCLOUD_PROJECT}-default-rtdb`
	: DEFAULT_EMULATOR_NAMESPACE;

const signUp = async (email: string, password: string) => {
	const response = await fetch(
		`${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email, password, returnSecureToken: true }),
		},
	);
	assert.equal(response.status, 200, "the Auth emulator should create the user");
	await response.body?.cancel();
};

const code = async (promise: Promise<unknown>) => {
	const error = await promise.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	return error instanceof FirebaseRtdbError ? error.code : String(error);
};

test("the owner bypasses the rules: write, read with ETag, delete only while it matches", { skip }, async () => {
	const owner = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: namespace });
	await owner.set(path, { revision: 1 });
	const { value, etag } = await owner.getWithETag(path);
	assert.deepEqual(value, { revision: 1 });
	await owner.set(path, { revision: 2 });
	assert.equal(await code(owner.deleteIfMatch(path, etag)), "precondition_failed");
	const current = await owner.getWithETag(path);
	assert.deepEqual(current.value, { revision: 2 });
	await owner.deleteIfMatch(path, current.etag);
	assert.equal(await owner.get(path), null);
});

test("setIfMatch refuses a stale ETag without writing and writes with the current one", { skip }, async () => {
	const owner = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: namespace });
	const at = `${path}/cas`;
	await owner.set(at, { revision: 1 });
	const stale = await owner.getWithETag(at);
	await owner.set(at, { revision: 2 });
	assert.equal(await code(owner.setIfMatch(at, { revision: 99 }, stale.etag)), "precondition_failed");
	assert.deepEqual(await owner.get(at), { revision: 2 });
	const current = await owner.getWithETag(at);
	await owner.setIfMatch(at, { revision: 3 }, current.etag);
	assert.deepEqual(await owner.get(at), { revision: 3 });
	await owner.delete(at);
});

test("a user signed in through the Auth emulator is bound by the database rules", { skip }, async () => {
	const email = `rtdb-${Date.now()}@example.com`;
	const password = "local-test-password";
	await signUp(email, password);
	const user = createClient({
		databaseURL: EMULATOR_URL,
		authEmulatorURL: AUTH_EMULATOR_URL,
		emulatorNamespace: namespace,
		email,
		password,
	});
	assert.equal(await code(user.get(path)), "denied");
	assert.equal(await code(user.set(path, { revision: 1 })), "denied");
});

test("a wrong password is rejected by the Auth emulator", { skip }, async () => {
	const email = `rtdb-wrong-${Date.now()}@example.com`;
	await signUp(email, "local-test-password");
	const user = createClient({
		databaseURL: EMULATOR_URL,
		authEmulatorURL: AUTH_EMULATOR_URL,
		emulatorNamespace: namespace,
		email,
		password: "not-the-password",
	});
	assert.equal(await code(user.get(path)), "auth_rejected");
});
