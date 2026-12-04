# Build checkpoint (founding Engineering Director log)

This file is the durable hand-off for the session building this platform. Update it at each
milestone boundary. Scheduled auto-resume reads "Next executable actions".

## Current milestone (updated 2026-12-03)
- The orchestrator runs the operator's real project continuously on an always-on Linux host, in GitHub mode. Agents run in
  throwaway VMs on a Wake-on-LAN Windows host (devvm backend); guest egress goes only through the host's egress proxy.
- Fixes surfaced by that run and merged after an independent exact-head review (PRs #98–#112):
  - gate batches: all of a commit's gates in one VM with a one-time setup step (#98); a bounded drop counter per scope
    and commit (#100);
  - false provider limits: Claude stdout `rate_limit_event` and Codex limit text no longer mark a provider exhausted
    without provider confirmation (#102);
  - defect keys `F-…` (no clash with decision `D-…` keys), cascade waits no longer page the operator, bounded
    secret-scan retries (#103);
  - no completion audit while planned items are still blocked; agents never write secret-like literals, even in tests (#104);
  - VM setup: bounded retries, and a guest whose transport fails twice before a run is replaced (#105, #108);
  - model routing: one per-kind tier table (#109), routine fix-ups and fix checks on the medium tier unless security
    work (#106), an optional last-resort `models.escalation` used only for re-implementation after a root-cause
    investigation (#110);
  - "Message the team": `orchestrator say` and a dashboard box; operator messages reach every later prompt in scope,
    audited and bounded (#107, #112);
  - unblocking a work item releases the items blocked only by it (#111).
- Operator configuration (not in the repo): Claude tiers haiku / sonnet / opus; Codex tiers low gpt-6.1-sol, medium
  and high gpt-6.2-sol, escalation gpt-6.2-astra; phone notifications muted (`notify.backend: none`) until the operator
  turns them back on.
- Next:
  1. Gaming-mode toggle for the VM host (WIP branch `feat/gaming-mode`).
  2. Agent cloud sessions for light, ephemeral work (enhancement #101; not workable yet).
  3. Open follow-ups noted on PRs #81, #83, #85, #87 and #97.

## Verified facts (live evidence, 2026-11-27)
- Claude Code CLI 2.1.332, subscription OAuth (`apiKeySource: "none"`). `claude -p --output-format stream-json`
  emits `system/init`, `rate_limit_event` (with `resetsAt` epoch seconds, per-window `utilization` for `five_hour`/`seven_day`),
  and `result` (with `structured_output` when `--json-schema` is used). `--resume <id>` keeps the session id. Fixture:
  `test/fixtures/claude-stream-success.jsonl`.
- Codex CLI 0.172.0 signed in with ChatGPT (Plus). `codex exec --json` emits `thread.started{thread_id}`, `turn.started`,
  `error`, `turn.failed{error.message}`. Usage-limit text: "You’ve hit your usage limit … try again at 7:08 AM." Fixture:
  `test/fixtures/codex-exec-usage-limit.jsonl`.
- `codex app-server` JSON-RPC: `initialize` → `account/read` (account type `chatgpt`, planType) → `account/rateLimits/read`
  returns `ordinaryUsageAllowed`, primary (300 min) / secondary (10080 min) windows with `usedPercent` and `resetsAt`.
  This is a NON-MODEL capacity probe. Fixture: `test/fixtures/codex-app-server-ratelimits.json`.
- At 04:10 UTC the Codex 5-hour window was 100% used, reset 07:08:04 UTC (both the exec message and app-server agree).

## Decisions so far
- TypeScript on Node ≥ 22.13, built-in `node:sqlite` (WAL), zero runtime npm dependencies.
- Drive official CLIs (`claude -p`, `codex exec`) rather than SDKs: subscription auth stays inside unmodified binaries.
- Bare managed clone + git worktrees per task; supervisor alone holds GitHub credentials, commits, pushes and merges.
- Scrubbed agent env (no GitHub/cloud creds; API keys removed unless billing explicitly authorized).

## Files written (src/)
core: types, db (schema v1), clock, ids, redact, log, events (hash-chained audit), config
providers: types, process, classify, claude, codex
engine: schemas, roles, queue, capacity, router
git: git (Workspace)
security: sandbox, policy, secrets
util: validate

## Next executable actions (remaining)
See "Remaining" under Current milestone.

## Original plan (done unless noted)
1. Write: providers/simulated.ts + registry; engine/context.ts (prompt builder), team.ts, messages.ts, debate.ts,
   gates.ts, workflow.ts (lifecycle handlers), supervisor.ts (tick loop, leases, recovery, shutdown), release.ts + util/zip.ts.
2. github/client.ts (REST+GraphQL), github/sync.ts (idempotent issues/sub-issues/dependencies/projects/PRs/releases).
3. web/server.ts + web/ui (dashboard), cli/main.ts (setup, doctor, providers status, start, status, pause, resume, stop, logs,
   release, approvals, backup, restore, uninstall), deploy/install.sh, deploy/systemd unit.
4. `npm run build` until clean; tests in test/ with node:test: unit + simulated E2E scenarios A–F.
5. Live: run a small demo goal end-to-end with real Claude (+ Codex after 07:08 UTC reset): question/answer both ways,
   cross-review, debate. Keep low cost (haiku/sonnet, low effort).
6. Docs: ADRs, architecture, security, operations, troubleshooting, oracle, cloud assessment, acceptance matrix, limitations.
7. Self-package release ZIP + checksums; verify clean install in a container.

## Scheduled continuations
- Hourly auto-resume task "Resume orchestrator build" (delete it when the mission is complete).
- One-off at 07:12 UTC: live Codex verification after its usage reset.

## Repository governance (operator instruction, 2026-11-27)
- The operator delegated ownership of this repo to the agents: open/maintain issues, labels, epics, PRs; merge as needed.
- Every merge requires an independent review subagent first (review the actual diff; approve or list required changes).
  Address findings, then merge. Never merge on the implementer's own assertion.
- Tracking: epic issue per milestone ("[Mx] …") with task sub-issues; update `status:*` labels and close tasks with evidence.
- PR #1 (branch claude/autonomous-engineering-orchestrator-ocqm2i → main) is open; after it merges, restart the branch
  from the latest main for the next PR.
