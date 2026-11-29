# Build checkpoint (founding Engineering Director log)

This file is the durable hand-off for the session building this platform. Update it at each
milestone boundary.

## HAND-OFF (2026-11-28 20:32 CST): step 3a PASS; image build running
- PR #73 merged as 0cf5b91 after independent APPROVE at
  3ece26f8254a7ee8e5983f95f8f26d58b81e615b. Explicit SSH identities now authenticate
  afresh instead of reusing the lease tunnel. Reviewer: build/typecheck/16 devvm tests pass;
  full Node 22.23.5 suite: 112 pass, 0 fail, 4 environment skips.
- PR #74 merged as 402480e after independent APPROVE at
  29b6df8520ceb82019fdc607103b1cc3a50df154. Acceptance uses the configured CPU pool budget
  instead of a fixed four-CPU request. Reviewer: build/typecheck/18 devvm tests pass;
  full Node suite again 112 pass, 0 fail, 4 environment skips.
  Limitation: this probe requires the total CPU budget to fit the per-lease CPU range;
  current budget 22 and range maximum 32 satisfy it.
- Runtime checkout is clean on origin/main at 402480e15b8afe029779d925f8936a5d2c87f742.
  Controller installed after backups. All GitHub writes used the operator account's credentials.
- Step 3a COMPLETE: gate-smoke 4/4 PASS, exit 0. Acceptance exit 0: both guests' Debian version,
  CPU/RAM/disk, file and SSH-key isolation, CPU overcommit rejection, and Windows expiry reaping
  passed. Confirmed no remaining leases before image build.
- Raw evidence in the runtime account's evidence directory: gate-smoke-raw.txt,
  acceptance-raw.txt, egress-acceptance-raw.txt (124/124 ALL PASS); prior failed runs backed up.
  Raw evidence MUST be redacted and secret-scanned before publication.
- Step 3b RUNNING: devvm image-build; output image-build-raw.txt. Installed the missing
  provision-guest.sh from reviewed main before starting. Image capture retains the previous image.
  Do not enable the image timer until this first build succeeds.
- The operator's Windows task result 267009 means running. Original cloud-init timeouts did
  not recur during the successful smoke and acceptance reruns; original root cause remains unverified.
- Still pending: finish 3b, 3c redacted evidence PR and issue #69, persist ONLY orch_egress nft
  table; step 4 service/doctor/one message + one call/dashboard; step 5 Modmallow; step 6 release.
  The transient egress service remains active. Wake acceptance remains UNVERIFIED by instruction.
- Read the prior hand-off and operator rules below. Keep backup-before-change, independent
  exact-head review before every main merge, public-data redaction, no API-key billing,
  and all protected-resource exclusions. Runtime operations run as the isolated runtime account.

## HAND-OFF (2026-11-28 18:05 CST): Claude paused for usage limits; Codex continues
State at pause:
- Step 2 DONE. PR #72 merged af798eb (3 security-review rounds, APPROVE at e6316df). Operator ran
  Set-PoolNetwork.ps1 on the gaming PC (pool adapter AIDevVM-Pool 10.231.0.1/24, 5 Block rules, controller
  re-pointed; Chasebot's address removed). Controller: proxy on loopback, nft table orch_egress (non-loopback to 3128
  dropped; NOT yet persisted across reboot), orchestrator config vm.egressProxy/egress.listen/allowClients =
  127.0.0.1. `egress_acceptance.py` on hardware: **ALL PASS, 124/124** (raw output, unredacted:
  ~orchestrator/evidence/egress-acceptance-raw.txt). Codex's lab adapter, lab firewall group and temp dir removed by
  the operator (verified: rules=0 adapter=False tempdir=False).
- The egress proxy runs as a TRANSIENT user unit `orch-egress-acceptance` (as `orchestrator`), not as the installed
  service; replace it with `orchestrator setup --service` in step 4.
- Step 3a IN PROGRESS: gate-smoke gate 1 FAILED "Guest did not finish cloud-init before the SSH deadline" (likely
  the lab adapter removal reset host-only adapters mid-boot; the egress run's VM booted fine minutes earlier).
  Final: gate-smoke 2/4 (probe-content and debian-13 exit 75 = cloud-init timeout during the lab removal window;
  gate-user and network-namespace PASS). acceptance.py FAILED at line 61: the wrong-key check expects
  "Permission denied" but the session did not fail. Likely cause (unverified): PR #72 put ControlPath on every
  guest_ssh call, so `devvm ssh --identity <other key>` multiplexes over the lease's tunnel master and never
  authenticates. Fix via reviewed PR: in guest_ssh, use `ControlPath=none` whenever an explicit key is passed
  (and add a unit test), then re-run both. Raw logs: ~orchestrator/evidence/{gate-smoke,acceptance}-raw.txt.
- Not started: 3b image-build, 3c evidence commit + issue #69, 4 services/notify-test/dashboard, 5 Modmallow start,
  6 release. devvm-image.timer still held.

Done by the operator today: DHCP reservation for the new host; transitional re-point (both controller addresses);
GitHub classic PAT for the orchestrator; Chasebot key for the migration.
Operator decisions today: Modmallow repo stays **private without server-side branch protection** (GitHub Free
refuses protection on private repos; option 3). Pool VMs **share one host-only adapter** (guest-to-guest
reachable, documented; option a).

## Control-plane move to the new host (operator authorizations of 2026-11-28; all actions logged)
- 0a. Created Linux user `orchestrator` (no sudo, no extra groups), home on the internal NVMe disk, mode 700.
  Verified: `sudo` needs a password; cannot read the operator's home (holds kube config and Pantry Bot SSH keys),
  other users' homes, or the local k3s kubeconfig. Denied `orchestrator` via ACL on `/etc/rancher` and on the backup
  directory holding an old Oracle cluster kubeconfig (both files world-readable; files themselves left untouched).
- Added a dedicated migration SSH key for the operator's account on Chasebot (operator installed the public key).
- 0c. Copied from Chasebot (tar over SSH, modes preserved, contents never printed): ORCH_HOME config.json, secrets/*,
  data/orchestrator.db; devvm controller state (windows_ed25519/.pub, windows_known_hosts, config.json); Modmallow
  goal files. Staging copies shredded. Chasebot copies left in place.
- 0f. Chasebot's secrets/github-token was empty. Operator created a dedicated classic PAT (scopes repo, workflow,
  project) and installed it as `orchestrator`; verified HTTP 200 and scopes without printing it.
- 0b. As `orchestrator`: Node v22.23.5 (official tarball, SHA256 verified), Claude Code 2.1.332 (official
  installer), codex-cli 0.172.0 (npm). Cloned the repo at origin/main fee706e; `npm ci` and `npm run build` pass.
- 0d (partial). Orchestrator config `vm.command` and `vm.egressProxy`, and devvm `proxy`, re-pointed at the new host
  (backups `*.bak-<timestamp>`). `devvm` from main (16-port fix) installed for `orchestrator`. Windows side pending
  (operator item 2).
- 1. Codex's local work landed through independent review:
  - PR #70 (16-port controller fix + `npm run test:devvm`): APPROVE at 66f1a0c, merged 77ae586.
  - PR #71 (AgentRing notifier, rewritten without the MCP SDK dependency; calls hard-capped client-side at
    `notify.maxCallSeconds`, every sent call billed at the cap; `notify-test`): REQUEST_CHANGES (in-flight sends not
    counted against quotas, plus 7 lower findings), all fixed, APPROVE at b801ae5, merged 377552e.
  - Full suite on the new host (Node 22.23.5): main 110 tests / 106 pass / 0 fail / 4 skipped (78 s); PR #71 head
    116 / 112 / 0 / 4. Skips are environment-only (no bubblewrap; `unshare --net` not permitted for the user). The
    earlier Chasebot timeout did not reproduce on the internal NVMe disk.

- 0d (rest). Operator ran the transitional re-point on the gaming PC; `devvm reachable` and `devvm list` work from
  the `orchestrator` account on the new host.
- 0e. `devvm-prune.timer` enabled for `orchestrator` (linger on) and disabled on Chasebot. `devvm-image.timer` is
  deliberately held until egress acceptance and the first image-build pass (no VM gets proxy access before).
- 5a (prep). Created private `ChayzX/modmallow` with the unmodified canonical goal at `docs/product-goal.md`
  (SHA-256 c6538bee…017a, checked by CI), a README and a required-to-be `ci` workflow. Branch protection: HTTP 403
  "Upgrade to GitHub Pro or make this repository public"; operator chose to proceed without it.

## Egress design (step 2, in progress)
`Set-EgressFirewall.ps1` blocks the VirtualBox binaries for every VM, including the operator's personal VMs, so it
cannot be scoped to the pool. Chosen direction (Codex's host-only option, hardened):
- the pool's VMs get a NEW dedicated host-only adapter (never the original or the lab adapter), static guest IPs,
  Windows forwarding off, and ONE inbound Block rule on that adapter for all protocols: guests cannot open any
  connection to the host, LAN, internet or each other's host;
- guests reach the egress proxy only through an `ssh -R` forward inside the controller's own management SSH
  connection (one ControlMaster per lease); the proxy then listens on the controller's loopback only;
- Windows sshd `PermitOpen` lists the guests' `IP:22`; host.py refuses to start a VM if the adapter, the rule or
  forwarding-off is missing.
- PR #72 implements it. Security review round 1: REQUEST_CHANGES (acceptance false-PASS without an attacker route,
  PS 5.1 native-stderr aborts, host multicast-name poisoning, preflight gaps, ordering); all fixed at c3a475f,
  re-review pending. Not yet applied on Windows.

## Unverified
- `wake_acceptance.py`: skipped by operator instruction (passed before the upgrade).
- Everything hardware-side after the move: gate-smoke, acceptance, egress acceptance, image-build.

---

## Overnight run 2026-11-28 (hand-off: Tasks 1–4; operator asleep)
Auto-resume: hourly scheduled task "Overnight auto-resume (agent-workflow)" (this session's). Delete it when the
overnight work is done. The morning checklist is `docs/MORNING.md` on branch `claude/agent-workflow-overnight-n8eepf`.

| Task | Branch / PR | State |
|---|---|---|
| 1. devvm backend onto 0.1.1 | `claude/devvm-backend`, PR #65 | **Merged** 837fe1e after 3 review rounds (APPROVE at 90bc9e3). Low follow-ups carried into Task 2: re-check `--status-file` support on unblock; allow-marker window only for >4000-char lines; "ssh 0 but no status" = gate error. Hardware checks pending (operator). |
| 2. agent sessions in VMs | PR #66 | **Merged** 080e819 after 3 review rounds (APPROVE at f7be2b1). Real-host checks pending (operator). |
| 3. notifications / agentring | PR #67 | **Merged** a93c54e after 3 review rounds (APPROVE at f35034a). Channel waits for the agentring answer. |
| 4. release 0.1.2 | PR #68 | **Merged** fee706e (APPROVE at 45aaf63). ZIP sha256 41c533ab27931d1748c150c253ae9b5eaf0987db19ac6550688fa64008dc4324. Not published (needs approval). |
| Morning checklist | `docs/MORNING.md` on this branch | Final. Hardware checks tracked in issue #69. Overnight auto-resume task deleted. |

Operator answers (2026-11-28, after the overnight run):
- agentring config is per computer; the operator will have an agent copy it to Chasebot. Build the Notifier adapter
  from that copy (credentials into ORCH_HOME/secrets, mode 600; never into VMs).
- Quiet hours: Central time (America/Chicago, the default) confirmed.
- Shared credentials across VMs: option (a), accept as built (vm.codexAuthWriteBack stays false).
- Public history of claude/devvm-vm-gates: leave it (no rewrite).
- GitHub Release 0.1.2: approved in principle ("sure"); publish once part C of MORNING.md passes unless told "now".
- Still open: egress allowlist additions and Pantry Bot hosts (A3), Tailscale (A9), the project plan (A5).

Key facts found tonight:
- Smoke gate 1: a fresh netns `/proc/net/route` is empty on current kernels (no header), so "1 line" is wrong.
- Claude `setup-token`: documented 1-year token for Pro/Max via CLAUDE_CODE_OAUTH_TOKEN; concurrent multi-machine
  use not documented. Codex: copying auth.json to a headless machine is documented; Codex refreshes tokens itself;
  concurrent use and refresh-token rotation are not documented. Both are operator questions in MORNING.md.

## Current milestone (updated 2026-11-28 06:00 UTC)
- The operator verification ran on real infrastructure (Ubuntu 24.04 VM, systemd, live GitHub `ChayzX/orch-acceptance`,
  HawkScan): `docs/evidence/operator-verification/REPORT.md`. Every major finding was confirmed in the code and fixed in
  PR #63, merged at 9275518 after REQUEST_CHANGES then APPROVE (the review caught a sandbox home-exposure regression).
- This branch: the PR #63 re-review follow-ups, plus the 0.1.1 release and CHANGELOG. `npm test` 69/69.
- The fixes have NOT been re-run on that infrastructure. The operator prefers using the tool on a real project over
  another test cycle.
- Next (operator direction, 2026-11-28):
  1. Run the orchestrator on the operator's real, large project, phase by phase (one milestone per goal), on the VM in
     GitHub mode. Fix what the run surfaces. The operator will share the project plan.
  2. Planned infrastructure integration: chasebot as the always-on control plane; the gaming PC (Windows 11 Home,
     Ryzen 9 7900X, 32 GB, RTX 4070 Ti) as a Wake-on-LAN burst worker; ephemeral VMs (VirtualBox + Terraform, being
     built by Codex; not pushed yet). Design rules:
     - only the supervisor runs Terraform, with a bounded module;
     - VMs are tied to task leases, have a TTL, and are reaped on recovery;
     - no provider credentials inside VMs;
     - VMs are network-isolated from the LAN and Pantry Bot.
  3. Proposed: a per-project session/token budget cap (no such cap exists yet).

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
