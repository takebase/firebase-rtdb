# `@takebase/firebase-rtdb`

REST-only Firebase Realtime Database client for Cloudflare Workers and Node.js:
read and write any path with any JSON. It knows nothing about the data it
carries; record contracts belong to the code that uses it. Takebase's Firebase
realtime adapter writes collection revisions and member grants through it.

- Authentication is Firebase Auth email/password with user-scoped ID tokens, so
  Database Security Rules apply to the backend too. There is no SDK,
  service-account, database-secret or Admin authentication.
- `databaseURL` selects the target. Exactly `http://127.0.0.1:9000`
  (`EMULATOR_URL`) is the local emulator; anything else must be an HTTPS
  Firebase origin (`*.firebaseio.com` or `*.firebasedatabase.app`) without path,
  query, fragment, port or user information.
- Redirects are never followed. Errors carry a fixed `code` and message and
  never contain URLs, paths, tokens, credentials or response bodies.
- Runtime code uses only `fetch`, Web Streams, `AbortSignal` and `TextEncoder`;
  there are no runtime dependencies and no Node-only APIs.

## Source

The library in `src/core/` and its tests in `test/core/` are written by an export
from an upstream library and are not edited here: change them upstream, then
export again. Each export replaces both folders and records the upstream commit
in `src/core/SYNCED_FROM`. `src/index.ts` re-exports `src/core/`.

It is still private and unpublished.

## Usage

```ts
import { createClient, SERVER_TIMESTAMP } from "@takebase/firebase-rtdb";

const client = createClient({
	databaseURL: "https://PROJECT-default-rtdb.firebaseio.com",
	apiKey: env.FIREBASE_API_KEY,
	email: env.FIREBASE_DISPATCHER_EMAIL,
	password: env.FIREBASE_DISPATCHER_PASSWORD,
});

const id = await client.push("jobs/0123456789abcdef", { state: "queued", createdAt: SERVER_TIMESTAMP });
const record = await client.get<{ state: string }>(`jobs/0123456789abcdef/${id}`);
await client.update(`jobs/0123456789abcdef/${id}`, { status: "processed", updatedAt: SERVER_TIMESTAMP });
```

| Method | REST call | Success |
| --- | --- | --- |
| `get<T>(path)` | `GET` | parsed JSON (`null` when absent) |
| `getShallow(path)` | `GET ?shallow=true` | child keys mapped to `true`, or the primitive (`null` when absent) |
| `query<T>(path, options)` | `GET ?orderBy=…&limitTo…=…` | matching children as an unordered record (`{}` when none) |
| `getWithETag<T>(path)` | `GET` with `X-Firebase-ETag: true` | `{ value, etag }` |
| `set(path, value)` | `PUT ?print=silent` | `204` |
| `update(path, fields)` | `PATCH ?print=silent` | `204`; field names may be nested `a/b` paths |
| `push(path, value)` | `POST` | the generated key, validated as a Firebase key |
| `delete(path)` | `DELETE ?print=silent` | `204` |
| `setIfMatch(path, value, etag)` | `PUT` with `If-Match` | `200` or `204` |
| `deleteIfMatch(path, etag)` | `DELETE` with `If-Match` | `200` or `204` |

Paths are one or more Firebase keys separated by `/`; surrounding slashes are
trimmed. Each key is non-empty, at most 768 UTF-8 bytes and contains no control
characters or `. # $ [ ] /`. `isValidKey` exposes the same check.

`getShallow` returns a `ShallowValue`: an object whose keys are the children at
the path, each mapped to `true`, or the string, number, boolean or `null`
stored there. Any other reply is `invalid_response`. To list the top level of
the database, pass `ROOT_PATH` (`"/"`); it is the only way to reach the root,
and only `getShallow` accepts it. An empty string stays `invalid_path`, so an
empty variable cannot read the root by accident.

```ts
import { ROOT_PATH } from "@takebase/firebase-rtdb";

const top = await client.getShallow(ROOT_PATH); // e.g. { jobs: true, users: true }
```

Every method accepts `{ signal }`. Each request has its own budget
(`timeoutMs`, default 10 seconds) that covers sign-in and the response body;
`maxResponseBytes` (default 16 MiB) caps response bodies; a larger body fails
with `response_too_large` without being parsed.

### Queries

```ts
const found = await client.query<{ createdAt: number }>("jobs", {
	orderBy: "createdAt",
	startAt: 0, // without it, records that have no createdAt match too
	endAt: Date.now() - 86_400_000,
	limitToFirst: 100,
});
const oldestFirst = Object.entries(found).sort(([a, x], [b, y]) => x.createdAt - y.createdAt || (a < b ? -1 : 1));
```

- `orderBy` is `"$key"`, `"$value"`, `"$priority"` or a child path such as
  `"meta/createdAt"`.
- Exactly one of `limitToFirst` and `limitToLast` is required, so a query is
  always bounded.
- `startAt`, `endAt` and `equalTo` take a string or a finite number. `equalTo`
  is not combined with the other two. With `"$key"` they must be valid keys. A
  bound given as `undefined` is `invalid_query`, so a missing variable cannot
  widen the query.
- Firebase orders absent values first, then booleans, numbers, strings and
  objects. A numeric `endAt` alone therefore also matches children without the
  field, and a numeric `startAt` alone also matches strings. Give both bounds
  when only numbers should match.
- The result has no order: sort it by the ordered field, then by key, as above.
  That example compares keys as strings. With `"$key"`, Firebase puts 32-bit
  integer keys first, in numeric order (`9` before `10`), then the other keys as
  strings, so follow that order to find the last key of a batch.
- Ordering by a child path or `"$value"` needs a matching `.indexOn` rule.
  Without one Firebase answers `400`, reported as `query_rejected`. Every `400`
  to a query gets that code, including one for a limit that is too large or for
  a read over Firebase's own size limit, because the reply is never read. `query`
  never falls back to reading everything.
- Firebase sends children with small integer keys as an array. `query` returns
  them as a record too (`{ "1": …, "2": … }`). `get` returns Firebase's JSON
  unchanged.
- A path that holds a primitive has no children, so an accepted query returns
  `{}`.

To read in batches, go upwards with `limitToFirst`: sort the batch, use its last
value as the next `startAt`, keep the same `endAt`, and skip the keys you have
already seen. The REST API has no tie-breaker cursor, so if a full batch shares
one value and every key was seen, that cursor cannot advance: use a larger limit
or order by `"$key"`. Do not continue this way with `limitToLast`: it returns the
end of the range, so moving `startAt` up silently misses the earlier records.

### Conditional deletes

```ts
const { value, etag } = await client.getWithETag("jobs/0123456789abcdef");
if (value !== null) await client.deleteIfMatch("jobs/0123456789abcdef", etag);
```

When a query chose the record, check the deciding field again on this `value`
before deleting: the ETag only proves that nothing changed since this read.

The ETag is passed through byte for byte. If the value changed in between,
Firebase deletes nothing and the call fails with `precondition_failed`; read it
again before deciding. Nothing is retried. After `timeout`, `aborted` or
`connection_failed` the delete may or may not have been applied. An empty ETag, `*`, or one with
spaces, control or non-ASCII characters is `invalid_value`. An absent value also
has an ETag.

### Conditional writes

```ts
const { value, etag } = await client.getWithETag<{ revision: number }>("collections/users");
await client.setIfMatch("collections/users", { revision: (value?.revision ?? 0) + 1 }, etag);
```

`setIfMatch` replaces the value only if it still has the ETag that
`getWithETag` returned, so two writers cannot overwrite each other unnoticed.
If the value changed in between, Firebase writes nothing and the call fails
with `precondition_failed`: read again, apply the change to the new value and
try again. Nothing is retried. The ETag rules and the uncertainty after
`timeout`, `aborted` or `connection_failed` are the same as for `deleteIfMatch`.
The value is checked like `set`'s (`invalid_value` when it is not JSON).

Queries, ETags, conditional deletes and conditional writes were checked against
the local emulator, not yet against a live database.

### Cloudflare Workers

Create the client in the Worker's composition root (`createContext`), not as a
module-level variable. Sign-in happens on the first request; concurrent requests
on the same client share one sign-in or refresh, and a caller aborting does not
cancel the shared sign-in for the others. Store the password (and preferably the
API key and email) as Worker secrets.

### Tokens

ID tokens are cached and refreshed through `securetoken.googleapis.com` 30
seconds before they expire. A `401`/`403` from the database fails the request
with `denied` and forces the next request to refresh. A refresh token that
Firebase rejects (for example after a password change) is final for that client:
create a new client.

### Errors

All failures are `FirebaseRtdbError` with one of these `code` values:

| Code | Meaning |
| --- | --- |
| `invalid_options` | bad `databaseURL`, credentials, namespace or limits |
| `invalid_path` / `invalid_value` / `invalid_query` | rejected before any request |
| `auth_rejected` | wrong credentials, disabled user, Email/Password provider off |
| `auth_unavailable` | sign-in or refresh failed temporarily (network, 408, 429, 5xx, bad response) |
| `denied` | `401`/`403` from the database; check Security Rules |
| `timeout` / `aborted` | request budget elapsed / caller's signal aborted |
| `connection_failed` | the database could not be reached |
| `unavailable` | `408`, `429` or `5xx` from the database; try again later |
| `request_failed` | any other unexpected status, including redirects |
| `query_rejected` | `400` to a `query`, usually a missing `.indexOn` |
| `precondition_failed` | the value changed since its ETag was read; nothing was written or deleted |
| `response_too_large` | response body larger than `maxResponseBytes` |
| `invalid_response` | body not JSON, a missing ETag, a query reply that is not a set of children, an invalid push key, or a shallow reply that is not keys mapped to `true` |
| `closed` | `close()` was called |

`isRetryable(error)` is `true` for `timeout`, `connection_failed`,
`unavailable` and `auth_unavailable`: the same request may succeed later. It is
`false` for every other code and for errors that are not `FirebaseRtdbError`.
The client never retries on its own.

```ts
import { isRetryable } from "@takebase/firebase-rtdb";

try {
	await client.set("jobs/abc", job);
} catch (error) {
	if (!isRetryable(error)) throw error;
	// queue it for a later attempt
}
```

### Emulator

```ts
const client = createClient({ databaseURL: EMULATOR_URL, emulatorNamespace: "demo-takebase-default-rtdb" });
```

`emulatorNamespace` is required with `EMULATOR_URL`: it must be
`<project>-default-rtdb` of the `--project` the emulators run under, the only
database the rules are loaded into. Without it, or empty, `createClient` throws
`invalid_options`; there is no default, because a guessed name is a database
without the project's rules, where every check passes.

By default credentials are ignored. Requests carry `ns=<namespace>` and
`Authorization: Bearer owner`, which bypasses the database rules (useful for test
setup).

To check the rules locally, sign in as a real user through the Auth emulator:

```ts
import { AUTH_EMULATOR_URL, createClient, EMULATOR_URL } from "@takebase/firebase-rtdb";

const user = createClient({
	databaseURL: EMULATOR_URL,
	emulatorNamespace: "demo-takebase-default-rtdb",
	authEmulatorURL: AUTH_EMULATOR_URL, // http://127.0.0.1:9099
	email: "user@example.com",
	password: "local-test-password",
});
```

The client then signs in and refreshes through the Auth emulator and sends that
user's ID token (`auth=<token>`) with `ns=<namespace>`, so the database rules
apply as in production. `apiKey` is optional here. `authEmulatorURL` must be
`AUTH_EMULATOR_URL` (with or without a trailing `/`) and needs `email`,
`password` and the database emulator; anything else is `invalid_options`.

## Development

From the repository root (Node 24, pnpm 12):

- `pnpm install`, then `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build`.
- `pnpm test`: unit tests with a scripted `fetch`; the emulator test is skipped.
- `pnpm test:emulator`: the same client against the real Auth and Database
  emulators (firebase-tools and Java required; local only, `demo-takebase`).
- Takebase also runs the client inside workerd
  (`examples/workers/tenant/test/firebase-rtdb.test.ts` in `takebase/takebase`).

## License

MIT, copyright Segutrends. See [`LICENSE`](LICENSE). Contributions are accepted under the
[Developer Certificate of Origin](https://developercertificate.org): sign off each commit with
`git commit -s`. There is no CLA.
