# Hardware verification of 0.1.2 on the new control-plane host (2026-11-28)

Raw output from the controller host and the Windows VM host, redacted for publication. LAN and tailnet
addresses, Pantry Bot host names and IPv4 and IPv6 addresses, and Oracle host names are replaced with placeholders like
`<pantry-ip-3>`. The same value always gets the same placeholder within a file. The pool subnet `10.231.0.0/24` is
the documented design and is not redacted. A secret scan (token prefixes, private-key headers, JWTs, credential
keywords, and long high-entropy strings) found nothing.

| Check (issue #69) | Result | File |
| --- | --- | --- |
| `sh deploy/devvm/gate-smoke.sh` | 4/4 PASS, exit 0 | `gate-smoke.txt` |
| `python3 deploy/devvm/acceptance.py` | PASS, exit 0: Debian 13, vCPU/RAM/disk, cross-guest file and SSH-key isolation, CPU overcommit refused, expiry reaping | `acceptance.txt` |
| `python3 deploy/devvm/egress_acceptance.py` | ALL PASS, 124/124, including the Pantry Bot hosts and addresses | `egress-acceptance.txt` |
| `devvm image-build` | PASS, exit 0: toolchains, Node 22, Claude Code and Codex CLIs, captured as the current image | `image-build.txt` |
| Leases from the new image | 8, 12 and 32 GiB leases provision; root filesystem matches the lease size; Node v22.23.5, Claude Code 2.1.332, codex-cli 0.172.0 | `image-leases.txt` |
| Weekly image timer | `devvm-image.timer` enabled for the runtime account after the first passing build | (systemd) |

## Image build: what failed on the way

1. `apt-get update` was SIGKILLed (exit 137) at "Reading package lists". It did not reproduce. Two diagnostic guests
   of the same size (4 CPU / 8 GB) ran the exact invocation cleanly, with 7.9 GB free, no swap, cgroup
   `memory.max=max`, systemd-oomd inactive, and no OOM or kill events in dmesg or the journal. Later builds
   streamed the builder's kernel log and saw no OOM events. **Root cause unverified.**
2. "Guest did not finish cloud-init before the SSH deadline". It did not reproduce. cloud-init 25.1.4 reported
   status 0 with no errors, reusing a slot immediately after a destroy booted fine, and the host was lightly loaded.
   **Root cause unverified.** This is the same symptom as the earlier gate-smoke timeouts.
3. `n 22` could not download `https://nodejs.org/dist/index.tab`: the host was not on the default egress
   allowlist. Debian 13 ships Node 20, and Claude Code needs Node 22 or later. Fixed in #75.
4. The first passing build was captured from a 32 GiB builder disk. VirtualBox cannot shrink a clone, so every
   smaller lease then failed with "Shrinking is not yet supported". Fixed in #76: builders use the host's smallest
   lease disk and clone the installed image, and smaller leases are refused up front with a clear message. The
   image pointer was rolled back once on Windows before the rebuild.

## Not covered here
`wake_acceptance.py` (skipped by operator instruction), a first real project run with `agentBackend: "devvm"`,
the AgentRing message and call, and the HawkScan of the 0.1.2 dashboard.
