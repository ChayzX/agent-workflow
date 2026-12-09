# Operations runbook

## Install (Debian/Ubuntu, modest server: 2 vCPU / 4 GB RAM / 20 GB disk is enough)

```bash
# Recommended: a dedicated unprivileged account
sudo useradd --system --create-home --home-dir /var/lib/orchestrator --shell /usr/sbin/nologin orchestrator
sudo mkdir -p /opt/orchestrator && sudo unzip agent-workflow-orchestrator-<v>.zip -d /opt && sudo mv /opt/agent-workflow-orchestrator-<v>/* /opt/orchestrator/
sudo apt-get install -y git bubblewrap        # Node >= 22.13 also required (installer offers NodeSource)
sudo -u orchestrator -H env ORCH_HOME=/var/lib/orchestrator /opt/orchestrator/bin/orchestrator setup
sudo -u orchestrator -H npm install -g --prefix /var/lib/orchestrator/.npm-global @anthropic-ai/claude-code @openai/codex   # or system-wide
sudo -u orchestrator -H claude login              # or: claude setup-token
sudo -u orchestrator -H codex login --device-auth
sudo install -m 644 /opt/orchestrator/deploy/systemd/orchestrator.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now orchestrator
sudo -u orchestrator -H env ORCH_HOME=/var/lib/orchestrator /opt/orchestrator/bin/orchestrator doctor
```

For a personal user install instead, run `./deploy/install.sh`. It installs a systemd **user** unit; run
`sudo loginctl enable-linger $USER` once so the unit starts at boot.

## Daily operation
- `orchestrator status`: verified-requirement progress, active and waiting tasks with their reset times, approvals.
- `orchestrator logs --follow`: execution events. `journalctl -u orchestrator` shows process logs.
  `$ORCH_HOME/logs/orchestrator.log` holds structured, redacted JSON logs, rotated at 10 MB × 5.
- **Dashboard:** `http://127.0.0.1:7420/`. For remote access use an SSH tunnel (`ssh -L 7420:127.0.0.1:7420 host`), or
  terminate TLS in a reverse proxy and keep the token.
- `orchestrator approvals`: decide on anything the supervisor will not do on its own.
- **Concurrency:** start conservative (default 2 agents overall, 1 per provider). Raise
  `providers.<id>.maxConcurrent` / `supervisor.maxConcurrentAgents` in `config.json` (restart), or use the dashboard
  Providers page (runtime only).

## Health signals and what they mean
| Signal | Meaning | Action |
|---|---|---|
| provider `exhausted` with a reset time | usage window spent | none: work resumes automatically at the reset; other providers continue |
| provider `auth_required` + approval | session expired | re-run `claude login` / `codex login --device-auth` as the service user |
| provider `disabled` (billing_policy) | API-key auth detected | remove the key, or authorize billing explicitly, then `orchestrator providers reset <id>` |
| project `blocked` | genuine blocker (e.g. plan invalid 3×, requirement blocked) | read `status_reason`, act, then `orchestrator resume` |
| work item `blocked` | an investigation judged a blocker external (it may be wrong: tool limits or scope wording are not external) | read `orchestrator logs` for `workitem.blocked`; if it is not genuinely external, `orchestrator unblock D-007 --note "why, and the scope decision"`. The note is audited and shown to the next agent. |
| `task.lease_expired` events | a worker died | none: automatically requeued and resumed |
| repeated `job.error` | environment problem (disk, git) | `orchestrator doctor` |

## Backup and restore
```bash
orchestrator backup                      # consistent online snapshot (VACUUM INTO) → $ORCH_HOME/backups/
systemctl stop orchestrator && orchestrator restore <file.db> && systemctl start orchestrator
```
Also back up `$ORCH_HOME/releases/` and `$ORCH_HOME/config.json`. Workspaces are git clones and are re-created when
missing. Credentials for the GitHub token and the provider CLI config directories are deliberately excluded from
backups; re-authenticate after a restore onto a new host.

## Upgrade
```bash
orchestrator upgrade                     # takes a pre-upgrade backup and prints the steps
systemctl stop orchestrator
unzip -o agent-workflow-orchestrator-<new>.zip … over /opt/orchestrator   # dist/ is prebuilt
systemctl start orchestrator             # forward-only migrations apply automatically; active projects continue
```
Rollback: stop, restore the previous release directory, `orchestrator restore <pre-upgrade backup>`, start.

## Graceful shutdown and restarts
`SIGTERM` (or `systemctl stop`): dispatch stops, and running agents get `supervisor.shutdownGraceMs` (30 s) to finish.
After that they are interrupted, with their session ids kept, and resume natively after restart. A crash or reboot is
handled the same way through lease expiry and orphan reaping.

## Uninstall
`orchestrator uninstall` removes the service unit and CLI link and keeps data. `orchestrator uninstall --purge --yes`
also deletes `$ORCH_HOME`.

## Disk, logs, cleanup
Worktrees are removed after a work item is merged. Gate logs and transcripts accumulate under `$ORCH_HOME`; prune old
projects' `gate-logs/` and `transcripts/` directories as needed. `doctor` fails below `supervisor.minFreeDiskMb`
(1 GB).

## Agent VMs (security.agentBackend = "devvm")

Agents, gates and release verification run in throwaway VMs on the gaming PC; Chasebot runs only the control plane.
Full setup: `deploy/devvm/README.md`. Credentials (documented vendor methods only; run as the service user):

```bash
umask 077; mkdir -p ~/.orchestrator/secrets
claude setup-token                       # browser approval; prints a one-year token (Pro/Max). It is not saved anywhere.
install -m 600 /dev/stdin ~/.orchestrator/secrets/claude-oauth-token    # paste the token, Enter, then Ctrl-D
codex login --device-auth                # ChatGPT sign-in for the service user (writes ~/.codex/auth.json)
install -m 600 ~/.codex/auth.json ~/.orchestrator/secrets/codex-auth.json
# Optional Gemini provider (providers.gemini.enabled, off by default; Google AI Pro plan):
curl -fsSL https://antigravity.google/cli/install.sh | bash   # installs ~/.local/bin/agy
agy                                      # choose Google OAuth, open the printed URL elsewhere, paste the code back
install -m 600 ~/.gemini/antigravity-cli/antigravity-oauth-token ~/.orchestrator/secrets/gemini-oauth-token.json
orchestrator doctor                      # checks the credential copies, the VM backend and the egress proxy
```

- `orchestrator status` lists the agent VMs and says when work is waiting for the VM host.
- Gaming: `devvm pause` closes admission; work queues durably and resumes after `devvm resume`.
- Gemini VMs get `useG1Credits: false` (no paid AI-credit fallback). Gemini has no read-only mode that can
  still run commands, so each Gemini read-only task gets a review VM of its own (destroyed once idle), and
  review copies drop `.gemini` and `.agents`. Every agent VM holds the Google sign-in, like the other providers' credentials.
- A missing or unsafe credential copy raises a `provider_reauthentication` approval naming the file.

## Notifications and escalation (waits on the operator)

Anything that needs you is a **wait**: a pending approval (including `human_review_required` and
`provider_reauthentication`), a blocked work item or project, a project that completed/stopped and needs the next step,
or the sandbox/VM backend being unavailable (including the gaming PC not waking).

| After | What happens (unless the wait is answered or acknowledged first) |
|---|---|
| 5 min | One phone message. Waits due at the same moment are batched into one message. |
| 15 min | One short call, only for **blocking** waits (approvals, blocked items/projects); one call covers every blocking wait due at that moment. Never for informational ones. If the message could not be sent after 3 attempts, the call still goes out and an `escalation_failed` event is logged. |

- **Answered** = the approval is decided, the item/project is unblocked or cancelled, the backend recovers, or you
  acknowledge it with `orchestrator ack <wait-id>` (ids are in each message, in `orchestrator status` and on the
  dashboard's *Waiting on you* page). An ack stops escalation for that wait only; it changes nothing else.
- **Quiet hours** 23:00–07:00 `America/Chicago`: no messages or calls. Held messages go out at 07:00; held calls no
  earlier than 07:15 and never sooner than 15 minutes after the message.
- **Quotas** (configurable, because plans change): 100 messages/day and 10 call-minutes/month. Above 80% of the daily
  cap only blocking waits are messaged; at the cap nothing more is sent that day. When fewer than 2 call-minutes remain
  this month after the next call's maximum cost, calls stop and one message lists the waits and says calls are paused for quota. A wait held back by the daily cap is messaged again the next day. Usage is in SQLite per local
  calendar day/month and shown in `status` and on the dashboard.
- Timers and usage are durable: a restart neither loses nor repeats a notification (a send in flight at a crash is
  counted as sent).
- Agents inside VMs never contact the channel; their questions go to the orchestrator's message bus, which escalates.

Settings (`notify` in `config.json`): `backend`, `timezone`, `quietStart`, `quietEnd`, `callNotBefore`,
`messageAfterMin`, `callAfterMin`, `minCallGapMin`, `messagesPerDay`, `messageSoftCapPct`, `callMinutesPerMonth`,
`callReserveMin`, `maxCallSeconds`, `callRoundSec`.

**Channel: AgentRing.** Set `notify.backend` to `agentring` and place an owner-only (mode 600)
`$ORCH_HOME/secrets/agentring.env` containing `export AGENTRING_API_KEY=...`. The orchestrator talks to the hosted MCP
server at `https://agentring.io/mcp` directly (no extra dependency). The key never goes into a VM.
- **Messages** use AgentRing's `send_message`. A send that may have arrived but was not confirmed is recorded as
  `unknown`: it counts against the daily cap and is never retried, so you never get it twice.
- **Calls** use AgentRing's `call` tool. It has no duration limit, so the orchestrator aborts the request at
  `notify.maxCallSeconds` (default 45). **Aborting may not hang up the phone call itself.** Every call that was sent is
  billed at the full cap (rounded up by `callRoundSec`), whether it was answered, cut off, or ended in an error, and it
  is never retried. The monthly reserve check uses that cost before placing a call.
- **Check the channel:** `orchestrator notify-test` sends one message; `orchestrator notify-test --call` places one
  short call (refused below the reserve). Both are recorded and counted like any other notification.

With `notify.backend` set to `none`, waits, timers and quotas are tracked and shown, but nothing is delivered.
