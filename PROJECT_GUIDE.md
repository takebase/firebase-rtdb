# takebase/firebase-rtdb Project Guide

## Project identity

- Multica project: **takebase/firebase-rtdb** (`47a08b2e-5c15-42be-ba42-6e67f27da8f5`).
- Workspace: **takebase** (`32f24547-641f-44e5-bea6-00215020cdf6`).
- Attached local root: `/Volumes/Workspace/dev-drakecall/packages/node/takebase/firebase-rtdb`.
- Product: `@takebase/firebase-rtdb`, a REST-only Firebase Realtime Database client for Cloudflare Workers and Node.js. Its main consumer is the Takebase framework (Multica project Takebase, `bbfd9bdd-64a8-477e-af72-98bda7b71493`, repository `takebase/takebase`).
- Origin: SEGU-240 copied the private company package `@segutrends/segufirebase` 0.0.2 into the Takebase monorepo on 2026-10-24; it was then split into this repository with its history kept. SEGU-264 made it standalone. Since TAKE-43 (2026-12-22) `src/core/` and `test/core/` are a renamed copy written by an export run from the upstream repository.

Verify stored identity against the authenticated Multica CLI and the current folder before work. If the human has not named the project, ask. Never reuse another project's identity.

## Read order and roles

1. `PROJECT_GUIDE.md`, then `JUMBO.md`.
2. The local skill for the requested work (`.agents/skills/`).
3. The human-selected Multica issue, latest comments, accepted plan and decisions.
4. Relevant configuration and code.

OpenCode plans; the human starts Claude Code to implement the selected issue. Multica records plans, state, decisions, progress and evidence. Jumbo holds durable accepted knowledge only; Claude Code reads `JUMBO.md` but never invokes Jumbo commands. No agents, schedules, wakeups or automatic follow-up.

## Repository layout

- `src/index.ts`: the package entry; re-exports the public API from `src/core/index.ts`.
- `src/core/`: `index.ts`, `client.ts`, `auth.ts`, `http.ts`, `paths.ts`, `errors.ts` and `SYNCED_FROM` (the upstream commit).
- `test/core/`: `node:test` unit tests with a scripted `fetch` (`client.test.ts`, `helpers.ts`) and `emulator.test.ts`, skipped unless `FIREBASE_RTDB_EMULATOR_TEST` is set.
- `src/core/` and `test/core/` are generated: every export clears and rewrites both. Never edit them or put this package's own files there; this package's own code goes beside them.
- `firebase.json`, `.firebaserc` (demo alias only), `database.rules.json` (deny all): local emulator configuration only.
- `.gitea/workflows/ci.yml`: Gitea Actions CI.

## Verified commands

Run from the repository root with Node 24.21.0 and pnpm 12.15.0 (verified in SEGU-264):

- `pnpm install --frozen-lockfile`
- `pnpm lint`, `pnpm format`
- `pnpm typecheck`
- `pnpm test` (`node --test --experimental-strip-types test/core/*.test.ts`; the emulator test is skipped)
- `pnpm build` (emits `dist/`)
- `pnpm test:emulator`: `firebase emulators:exec --only auth,database --project demo-takebase` around the emulator test. Needs firebase-tools and Java; local evidence only, not run in CI.

Firebase is local only: demo-* projects and emulators. No remote Firebase, deploys or service-account keys.

## Evidence and review

Before edits: `wavelens status --repo <root>`, then `wavelens begin <issue-key> --repo <root> --wave <label> --workspace-id 32f24547-641f-44e5-bea6-00215020cdf6`, and require the recorded baseline. Run checks through `wavelens record --repo <root> --scope local -- <command>`. At each checkpoint post a Multica comment and run `wavelens preview --no-open --publish --repo <root>`; local copies go to the git-ignored `reviews/`.

## Git, Gitea and GitHub

- Default branch `master`. `origin` is Gitea `ssh://git@gitea.home.lan:2222/takebase/firebase-rtdb.git`, which push-mirrors automatically to GitHub `https://github.com/takebase/firebase-rtdb`.
- Branches `feature/<ISSUE-KEY>-<short-description>` from current `master`; commit subjects `<ISSUE-KEY>: <imperative summary>`. Gitea Actions reports results to the Multica issue through the key.
- Branches land on `master` through a Gitea PR whose title carries the key. Never commit `reviews/` or `AGENTS.md`. No AI attribution lines.
- Push, PR, merge and publishing each require the human's explicit request.

## License and publishing

MIT, copyright Segutrends (SEGU-336, chosen in SEGU-239). Still `"private": true` and not published to npm.

## Durable instruction ownership

`PROJECT_GUIDE.md`, `CLAUDE.md`, `JUMBO.md` and `.agents/skills/` are durable guidance. Root `AGENTS.md` belongs to Multica as temporary runtime context; never create, edit, stage or commit it.
