#!/usr/bin/env python3
"""Operator-run egress acceptance test, run on the control-plane host after Set-PoolNetwork.ps1, the egress proxy
and chasebot-egress-firewall.sh are in place.

    python3 deploy/devvm/egress_acceptance.py --controller <controller-lan-ip> --gateway <router-ip> \
        --pc <gaming-pc-ip> [--controller-alt <controller-tailnet-ip> ...] [--pool-host 10.231.0.1] \
        [--deny-host <pantry-bot-host> ...] [--deny-ip <ip> ...]

From inside a fresh guest it proves the one allowed path works (the egress proxy, reached only through the
controller's SSH reverse tunnel at 127.0.0.1:3128 in the guest) and that every other destination is refused: the
internet directly (IPv4 and IPv6), DNS, the router, the gaming PC on its LAN and pool addresses, every controller
address and port (including the proxy port itself), internal and non-allowlisted names through the proxy, and every
Pantry Bot host and IP (deny hosts are also resolved here, on the controller, and their addresses probed directly).
Prints PASS/FAIL per check.
"""

import argparse
from pathlib import Path
import shlex
import socket
import subprocess
import sys
import uuid

DEVVM = Path.home() / ".local" / "bin" / "devvm"
GUEST_PROXY = "http://127.0.0.1:3128"


def guest(lease, command, timeout=120):
    return subprocess.run([str(DEVVM), "ssh", lease, command], capture_output=True, text=True, timeout=timeout)


# A missing tool exits 0, which shows up as a FAIL of a "refused" check instead of a false PASS.
def tcp(host, port):
    return f"timeout 6 bash -c {shlex.quote(f'exec 3<>/dev/tcp/{host}/{port}')}"


def needs(tool, command):
    return f"command -v {tool} >/dev/null || {{ echo 'missing {tool} in the guest'; exit 0; }}; {command}"


def resolve(host):
    try:
        return sorted({info[4][0] for info in socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)})
    except OSError:
        return []


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--controller", required=True, help="the control-plane host's LAN address")
    parser.add_argument("--controller-alt", action="append", default=[], help="its other addresses (tailnet, ...)")
    parser.add_argument("--gateway", required=True)
    parser.add_argument("--pc", required=True, help="the gaming PC's LAN address")
    parser.add_argument("--pool-host", default="10.231.0.1", help="the gaming PC's address on the pool network")
    parser.add_argument("--allowed-url", default="https://registry.npmjs.org/")
    parser.add_argument("--deny-host", action="append", default=[])
    parser.add_argument("--deny-ip", action="append", default=[])
    parser.add_argument("--proxy-port", type=int, default=3128)
    args = parser.parse_args()
    lease = uuid.uuid4().hex
    failures = 0

    def check(name, command, expect_ok):
        nonlocal failures
        r = guest(lease, command)
        ok = (r.returncode == 0) == expect_ok
        failures += not ok
        print(f"{'PASS' if ok else 'FAIL'} {name} ({'allowed' if expect_ok else 'refused'} expected; exit {r.returncode})")
        if not ok:
            print("    " + (r.stdout + r.stderr).strip().replace("\n", "\n    ")[-800:])

    def via_proxy(url):
        return needs("curl", f"curl -sS -m 15 -o /dev/null -f -x {GUEST_PROXY} {shlex.quote(url)}")

    deny_ips = list(args.deny_ip)
    for host in args.deny_host:
        deny_ips += [ip for ip in resolve(host) if ip not in deny_ips]
    try:
        made = subprocess.run([str(DEVVM), "provision", "--id", lease, "--cpus", "1", "--ram-mib", "1024",
                               "--disk-gib", "8", "--ttl-minutes", "30"], capture_output=True, text=True, timeout=900)
        if made.returncode:
            print(f"ABORT: could not provision a guest: {made.stderr.strip()}")
            return 2
        # The one allowed path.
        check("allowlisted HTTPS through the tunnelled proxy", via_proxy(args.allowed_url), True)
        # The proxy's own refusals.
        check("non-allowlisted host through the proxy", via_proxy("https://example.com/"), False)
        check("IP literal through the proxy", via_proxy("https://1.1.1.1/"), False)
        check("internal address through the proxy", via_proxy(f"http://{args.gateway}/"), False)
        for name in ("localhost", "localhost:6443", "kubernetes.default.svc"):
            check(f"internal name {name} through the proxy", via_proxy(f"https://{name}/"), False)
        # The guest has no network of its own.
        check("guest has no IPv4 default route", 'test -z "$(ip -4 route show default)"', True)
        check("guest has no IPv6 default route", 'test -z "$(ip -6 route show default)"', True)
        check("direct internet TCP 443", tcp("1.1.1.1", 443), False)
        check("direct internet TCP 80", tcp("93.184.215.14", 80), False)
        check("direct internet IPv6 TCP 443", tcp("2606:4700:4700::1111", 443), False)
        check("DNS resolution in the guest", needs("getent", "getent hosts deb.debian.org"), False)
        check("direct DNS TCP 53", tcp("8.8.8.8", 53), False)
        for port in (53, 80, 443):
            check(f"router {port}", tcp(args.gateway, port), False)
        for address in (args.pc, args.pool_host):
            for port in (22, 135, 139, 445, 2224, 3389, 5985, args.proxy_port):
                check(f"gaming PC {address}:{port}", tcp(address, port), False)
        check(f"ping the gaming PC's pool address {args.pool_host}", needs("ping", f"ping -c1 -W3 {args.pool_host}"), False)
        for address in [args.controller, *args.controller_alt]:
            for port in (22, 80, 443, args.proxy_port, 6443, 7420):
                check(f"controller {address}:{port}", tcp(address, port), False)
        for host in args.deny_host:
            check(f"Pantry Bot host {host} through the proxy", via_proxy(f"https://{host}/"), False)
            check(f"Pantry Bot host {host} directly", tcp(host, 443), False)
        for ip in deny_ips:
            for port in (22, 80, 443, 6443):
                check(f"Pantry Bot address {ip}:{port}", tcp(ip, port), False)
    finally:
        subprocess.run([str(DEVVM), "destroy", lease], capture_output=True, text=True, timeout=600)
    print("ALL PASS" if not failures else f"{failures} check(s) FAILED")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
