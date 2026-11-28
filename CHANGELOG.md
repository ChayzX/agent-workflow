# Changelog

## 0.1.2 (2026-11-28)

Runs development work in throwaway VMs on a separate host, adds operator notifications and escalation, and fixes the
dashboard. Every change was independently reviewed before merge (PRs #65, #66, #67) and has regression tests against a
fake `devvm` and a fake notifier. **Nothing in this release has run on the real VM host or a phone since integration** (the devvm lifecycle passed on the real host before it); the
operator-run acceptance scripts are listed in `docs/acceptance-matrix.md`.

### VM backends (`deploy/devvm/`, `security.gateBackend` / `security.agentBackend`)
- Quality gates and release verification can run in a fresh Debian VM per command (`gateBackend: "devvm"`). The
  backend is chosen explicitly, audited at every start, and reported by `doctor` and `status`. The `devvm` executable
  must be a trusted file (path walked component by component, symlinks included).
- Agent sessions can run in VMs (`agentBackend: "devvm"`): one VM per work item, kept through remediation so sessions
  resume; a separate per-project VM for reviews, audits and planning; a warm spare while work is runnable; TTL renewal,
  and rebuild from checkpoints when a VM is lost.
- Workspace in as a git bundle, result out as a binary patch that the supervisor applies (only after it applies
  cleanly in a private index), commits and pushes. The GitHub token never enters a VM; provider credentials are copied in over stdin from
  0600 files; API-key Codex logins are refused unless billing is authorized.
- An unavailable VM host (asleep, gaming pause, full, SSH lost) makes work wait; it never runs on the control plane and
  never counts as a failure. `devvm pause` holds all new agent work.
- Egress: an allowlist proxy (`orchestrator egress-proxy`) that refuses internal resolutions, IP literals, denied hosts
  and request smuggling, and caches Debian packages; Windows Firewall rules so guests reach only the proxy; NAT DNS off.
- Everything exported is scanned for credentials first, including `dist/`, dependencies, binaries and long lines.
- Windows worker: full-PC capacity with a configurable reserve (default 2 CPUs, 4 GiB, 30 GiB), `renew`, base-image
  capture (`devvm image-build`, weekly timer). Host-specific values moved to config.
- Smoke gate 1 fixed: a fresh network namespace's `/proc/net/route` is empty on current kernels.

### Operator notifications
- Waits (approvals, blocked items/projects, finished projects, backend outages) escalate to one message after 5 minutes
  and one short call after 15 minutes for approvals and blocked items/projects (backend outages are message-only), with quiet hours (23:00–07:00 America/Chicago), daily
  message and monthly call-minute quotas, durable timers, and `orchestrator ack <id>`. The delivery channel (agentring)
  is not connected yet.

### Fixes
- Dashboard: every table crashed at render time since 0.1.0 (rows were never passed). Found by rendering the
  dashboard in a real browser.
- `devvm prune` removes lock-only lease folders; a gate command exiting 75 or 255 is recorded as its own failure.

### Upgrade notes
- Database migrations v2 (VM leases) and v3 (notifications) run automatically.
- `security.devVmGateCommand` from the pre-release branch is rejected; use `security.gateBackend` + `vm.command`.

## 0.1.1 (2026-11-28)

Fixes for defects found by the first operator verification on real infrastructure: a fresh Ubuntu 24.04 VM, systemd
units, live GitHub with branch protection, and HawkScan (`docs/evidence/operator-verification/REPORT.md`). Each fix was
independently reviewed (PRs #63 and #64). Code fixes have regression tests; the installer, dashboard-token and
`doctor` reporting changes are not covered by automated tests. **Upgrade from 0.1.0 is recommended**:
0.1.0 can run agents unconfined when bubblewrap is broken.

### Security
- The sandbox fails closed. With the default `auto`, a missing or broken bubblewrap used to run agents and gates
  unconfined with only a warning. Now agents are not dispatched and gates are recorded as errors. An explicit `"none"`
  is required to run unconfined, and is audited at every start.
- The sandbox self-check uses the same mounts and namespaces as the real sandboxes and runs inside the service.
  `doctor` reports its result.
- Provider CLIs installed under a hidden home are bound read-only as their package or single binary. A hidden root such
  as `$HOME` is never re-exposed.
- Dashboard tokens are printed only to a terminal. Otherwise they are written to `secrets/dashboard-token` (0600).

### GitHub mode
- Git pushes now carry the supervisor's token, injected per call through the environment and never written to disk.
  Before this, pushes had no credentials of their own and failed unless the host already had git credentials set up.
- Reconciliation compares GitHub with both the last synced state and the state the local status implies. Merges, and
  "Closes #N" closing an issue, are no longer misread as human changes. That misreading caused a re-integration loop
  of 4,892 pushes.
- Human reopens of merged or cancelled items return them to the backlog. Reverted external changes are restored
  once. Every GitHub-driven transition is audited.
- Rejected pushes back off (30 s, 1, 2, 4 min), then block. A missing `workflow` scope, or bad credentials, blocks at
  once with the exact fix. An item that is backing off gives up the integration slot.
- Items already finished at their first sync get closed issues.

### Operations
- systemd: `PrivateTmp` removed from the user unit; `ProtectKernelTunables` and `ProtectKernelLogs` removed from the
  system unit. All three break bubblewrap.
- `install.sh` falls back to a `~/.local` npm prefix when the global prefix isn't writable. It checks bubblewrap with
  the real flags and offers the Ubuntu 24.04 AppArmor profile, with consent.
- Capacity: a usage limit without a reset time triggers an immediate usage-free probe to get the provider's real
  reset.
- Per-item limits restart after an operator unblock or a human reopen; post-merge verification runs again in that case.

### Docs
- The PAT needs the `repo`, `project` and `workflow` scopes. Troubleshooting now covers AppArmor and systemd.
- The acceptance matrix records the operator results, including what has not yet been re-verified.

## 0.1.0 (2026-11-27)
First release. See `docs/acceptance-matrix.md` and `docs/evidence/`.
