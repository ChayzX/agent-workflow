# Morning checklist (overnight run of 2026-11-28)

Everything below needs you: a decision, a login, or hardware I cannot reach. It is in order. Each step says what it
unblocks. Values in `<angle brackets>` are yours (LAN addresses, account names): they never go into the repository.

**State when I stopped** (details in `docs/CHECKPOINT.md`):

| Task | State |
|---|---|
| 1. devvm VM backend on 0.1.1 | Merged (PR #65) after 3 independent review rounds |
| 2. Agent sessions in VMs | Merged (PR #66) after 3 review rounds |
| 3. Notifications/escalation + dashboard fix | Merged (PR #67) after 3 review rounds. The phone channel waits for your agentring answer (A1). |
| 4. Release 0.1.2 | Merged (PR #68). `release/agent-workflow-orchestrator-0.1.2.zip`, sha256 `41c533ab…`, clean-room verified. A GitHub Release waits for your approval (A8). |

Also found and fixed: every dashboard table had crashed at render time since 0.1.0.

Nothing hardware-related is verified until you run part C. Code is tested only against fakes.

---

## A. Answers I need (reply in the chat; about 10 minutes)

1. **agentring** (unblocks: phone messages and calls, Task 3). I need to know what agentring is, how it is installed and
   configured, and how Claude Code and Codex call it today. Pick one way to show me:
   - **Option 1 (least typing):** with the gaming PC awake and the Claude desktop app running, say "attach the PC".
     I will ask to attach the folder that holds agentring's setup through Remote Control. You approve it on the PC.
   - **Option 2:** paste these files into the chat, **with every secret replaced by `REDACTED`**:
     - the `hooks` part of `%USERPROFILE%\.claude\settings.json`
     - the `notify` line(s) of `%USERPROFILE%\.codex\config.toml`
     - agentring's own config file
     - the command or URL it is started with
2. **Quiet hours** (unblocks: final notification settings). Is the time zone `America/Chicago`? I implemented the rule
   this way:
   - no messages or calls between 23:00 and 07:00;
   - held messages go out at 07:00;
   - held calls go out no earlier than 07:15, never sooner than 15 minutes after the message, and only if still
     unanswered.

   Confirm, or tell me what to change.
3. **Egress allowlist** (unblocks: agent VMs reaching the internet). The proxy currently allows:
   - provider APIs and sign-in: `api.anthropic.com`, `statsig.anthropic.com`, `chatgpt.com` (and subdomains),
     `api.openai.com`, `auth.openai.com`;
   - package registries: `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `deb.debian.org`,
     `security.debian.org`.

   `github.com` is **not** allowed. Agents get code as a bundle and never push. Add anything your project needs.
   **Also list every Pantry Bot hostname and IP** (the OCI endpoints and the local cluster host): they go on the deny
   list and into the egress acceptance test.
4. **Shared provider credentials across VMs** (unblocks: agent VMs). The vendors document how to get the credentials,
   but not how they behave when copied to several VMs at once:
   - Claude's `claude setup-token` is documented: a one-year token for Pro/Max, supplied as `CLAUDE_CODE_OAUTH_TOKEN`.
     Using one token in several VMs at the same time is not documented.
   - Copying Codex's `auth.json` to a headless machine is documented, and Codex refreshes its own tokens. Several
     copies used at once, and refresh-token rotation, are not documented.

   As built, every VM gets a copy. If a provider starts rejecting copies, you get a re-authentication approval and a
   notification. Choose:
   - (a) accept that, as built;
   - (b) also keep Codex's refreshed `auth.json` from VMs (`vm.codexAuthWriteBack: true`);
   - (c) limit concurrency until we see how they behave.
5. **Your project plan** (unblocks: Task 5). Paste or attach it. I will turn phase 1 into a goal file with measurable
   acceptance criteria straight away.
6. **`wake_acceptance.py`**: `STATUS.md` named it, but it was never in the repository. I wrote a new one
   (`deploy/devvm/wake_acceptance.py`). If the original exists on Chasebot, tell me where, and I will compare them.
7. **Public history** (decision only). Codex's branch `claude/devvm-vm-gates` contains your LAN IPs, MAC address,
   Chasebot account name and home path in its public history. The current code has none of them. Removing them from
   history needs a force-push rewrite, which is destructive. Say "rewrite it" if you want that; otherwise I leave it.
8. **GitHub Release 0.1.2** (decision only). Say "publish 0.1.2" after part C passes. Publishing is gated on you.
9. **Dashboard over Tailscale** (decision only). `sudo tailscale serve --bg 7420` on Chasebot publishes the
   dashboard to your tailnet only, at `https://chasebot.<tailnet>.ts.net`, with no SSH tunnel. Do not use Funnel.
   If sign-in fails with 403 behind it, the dashboard's same-origin check needs a small `dashboard.allowedOrigins`
   setting; say "add allowedOrigins" and I'll add it as a reviewed PR.

## B. Logins and setup on Chasebot (about 20 minutes; run as the orchestrator's service account)

```bash
# B1. Update the code (unblocks everything below)
cd ~/agent-workflow && git fetch origin && git checkout main && git pull --ff-only
npm ci && npm run build

# B2. devvm CLI and its host config (unblocks: VM gates and agent VMs)
install -m 700 deploy/devvm/devvm ~/.local/bin/devvm
install -m 600 deploy/devvm/config.example.json ~/.local/share/devvm/config.json
nano ~/.local/share/devvm/config.json   # windows_host=<gaming-pc-ip>, mac=<pc-mac>, broadcast=<lan-broadcast>,
                                        # and add: "proxy": "http://<chasebot-ip>:3128"
~/.local/bin/devvm reachable            # prints {"reachable": true|false}; no error = config OK

# B3. Provider credentials for the VMs (unblocks: agent VMs). Documented vendor methods only.
umask 077; mkdir -p ~/.orchestrator/secrets
claude setup-token                      # approve in the browser; it PRINTS a token (not saved anywhere)
install -m 600 /dev/stdin ~/.orchestrator/secrets/claude-oauth-token   # paste the token, Enter, then Ctrl-D
codex login --device-auth               # if this account is not signed in to Codex yet
install -m 600 ~/.codex/auth.json ~/.orchestrator/secrets/codex-auth.json

# B4. Orchestrator config (unblocks: VM backends). Merge into ~/.orchestrator/config.json:
#   "security": { "gateBackend": "devvm", "agentBackend": "devvm" },
#   "supervisor": { "maxConcurrentAgents": 6 },
#   "vm": { "command": "/home/<service-user>/.local/bin/devvm", "egressProxy": "http://<chasebot-ip>:3128" },
#   "egress": { "allowClients": ["<gaming-pc-ip>"], "denyHosts": [<Pantry Bot hosts from A3>] }

# B5. Egress proxy service + Chasebot firewall (unblocks: VM internet access through the allowlist only)
./bin/orchestrator setup --service      # installs/starts orchestrator.service and orchestrator-egress.service
sudo sh deploy/devvm/chasebot-egress-firewall.sh <gaming-pc-ip>
./bin/orchestrator doctor               # expect: gate backend devvm, agent backend devvm, both credential copies,
                                        # egress proxy answers
```

## C. On the gaming PC, then the acceptance runs (about 40 minutes, mostly waiting)

**C1. Update the Windows worker.** Elevated PowerShell, in a copy of the repository's `deploy\devvm`. This unblocks
renew, image capture, the full-PC limits and no-DNS NAT.

```powershell
Copy-Item host.py, main.tf -Destination C:\ProgramData\AIDevVM -Force
# Allow SSH forwarding to all 16 guest ports (the old install allowed 8):
$cfg = 'C:\ProgramData\ssh\sshd_config'
(Get-Content $cfg) -replace '^PermitOpen .*', ('PermitOpen ' + ((22400..22415 | % { "127.0.0.1:$_" }) -join ' ')) | Set-Content $cfg -Encoding ASCII
Restart-Service sshd
Stop-ScheduledTask AIDevVM-Worker; Start-ScheduledTask AIDevVM-Worker
```

**C2. Egress firewall.** Same elevated PowerShell. This unblocks: guests reaching only the proxy.

```powershell
.\Set-EgressFirewall.ps1 -ControllerAddress <chasebot-ip>
```

**C3. Acceptance runs on Chasebot.** Paste me each output.

```bash
cd ~/agent-workflow
sh deploy/devvm/gate-smoke.sh                       # expect 4 PASS (smoke gate 1 fix)
python3 deploy/devvm/acceptance.py                  # VM lifecycle after the update (~4 min)
python3 deploy/devvm/egress_acceptance.py --proxy http://<chasebot-ip>:3128 --chasebot <chasebot-ip> \
    --gateway <router-ip> --pc <gaming-pc-ip> --deny-host <pantry-host> --deny-ip <pantry-ip>   # expect ALL PASS
~/.local/bin/devvm image-build                      # bakes toolchains + both CLIs (~15-30 min)
cp deploy/devvm/devvm-image.service deploy/devvm/devvm-image.timer ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now devvm-image.timer   # weekly rebuild
# Put the PC to sleep (Start > Power > Sleep), wait a minute, then:
python3 deploy/devvm/wake_acceptance.py             # expect PASS asleep / wake / provision / guest / destroy
```

**C4. First real agent run in a VM** (unblocks: Task 5). Uses a little subscription quota.

```bash
./bin/orchestrator start --goal examples/goals/wordfreq-cli.md --repo new
./bin/orchestrator status     # watch: "Agent backend: devvm — N VM(s)"; send me status + logs if anything blocks
```

**C5. HawkScan of the dashboard** (closes the security gap left tonight). Installing the HawkScan CLI was refused in
my environment, so I could only probe the new endpoints by hand (all held: 401/403/404, CSP). Run your HawkScan setup
from the operator verification (#52) against the 0.1.2 dashboard. It now includes `GET /api/notifications` and
`POST /api/waits/<id>/ack`.

## D. After that

- I hook up agentring from your answer to A1. You then confirm that one test message and one short test call reach
  your phone from Chasebot. The call counts about 1 minute against the 10-minute monthly quota.
- I build and verify the 0.1.2 package. It is published as a GitHub Release only after you say so (A8).
- Task 5 starts from your plan (A5), on a new repository. Creating that repository needs your OK.
