---
name: project-memory
description: Use Jumbo as OpenCode's accepted project knowledge, with Multica as the task and progress record and Claude Code reading static guidance.
---

# OpenCode project memory
Maintained source: Multica skill `2540b399-c80b-44a4-b734-8b3c70dce8f2`, retrieved 2026-10-19. Provider roles adapted locally: OpenCode plans; Claude Code implements and delivers.

OpenCode may search existing Jumbo memory for accepted architecture decisions, invariants, components, dependencies, and reusable guidelines. Verify historical information against current code and human decisions. Use narrow searches rather than full memory dumps.

Capture accepted durable knowledge only when the human requests it or the agreed planning workflow includes it. Link the relevant Multica issue. Update an existing matching record rather than duplicating it. Do not store full plans, raw conversations, temporary task status, secrets, credentials, or customer-sensitive data.

Multica holds current plans, decisions, progress, and check results. Jumbo is not a roadmap or task scheduler. Do not run its session, goal, work, worker, or delegation lifecycle commands.

If Jumbo is absent or unhealthy, continue from repository evidence and Multica. Do not install, initialize, or repair it without a setup request explicitly authorizing that operation; this project's setup does not authorize Jumbo initialization. Claude Code treats JUMBO.md as static guidance and never runs Jumbo commands.

Read PROJECT_GUIDE.md and reverify the human-named project/workspace/root through the CLI before project recordkeeping. Expected project: takebase/firebase-rtdb `47a08b2e-5c15-42be-ba42-6e67f27da8f5`; workspace `32f24547-641f-44e5-bea6-00215020cdf6`; root `/Volumes/Workspace/dev-drakecall/packages/node/takebase/firebase-rtdb`. Stored identity does not select a wave or authorize work. Direct Multica recordkeeping is permitted within the human's scope, without dispatch: preserve unrelated content and verify saved results. Never treat planned components or commands as verified implementations.
