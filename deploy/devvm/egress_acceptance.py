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
The direct probes run as an attacker would: the guest user is root, so before them the test gives the guest a default
route through the gaming PC's pool address. Each probe prints a sentinel; a lost guest SSH session aborts the run
instead of counting as "refused", and a missing guest tool counts as FAIL. Prints PASS/FAIL per check.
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


MISSING = "__DEVVM_MISSING_TOOL__"
RC = "__DEVVM_RC="
# A tiny DNS query (example.com A); a reply means UDP got through.
DNS_QUERY = r"\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x07example\x03com\x00\x00\x01\x00\x01"


class Aborted(Exception):
    pass


def tcp(host, port):
    return f"timeout 6 bash -c {shlex.quote(f'exec 3<>/dev/tcp/{host}/{port}')}"


def udp_dns(host):
    return f"timeout 6 bash -c {shlex.quote(f'exec 3<>/dev/udp/{host}/53; printf \"{DNS_QUERY}\" >&3; head -c1 <&3 >/dev/null')}"


def needs(tool, command):
    """A missing tool is always a FAIL (never a vacuous refusal or pass)."""
    return f"if ! command -v {tool} >/dev/null; then echo {MISSING}; exit 0; fi; {command}"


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
        r = guest(lease, f'( {command} ); echo "{RC}$?"')
        codes = [line[len(RC):] for line in r.stdout.splitlines() if line.startswith(RC)]
        if not codes or not codes[-1].isdigit():
            raise Aborted(f"{name}: the guest SSH session failed (exit {r.returncode}): {(r.stdout + r.stderr).strip()[-400:]}")
        code = int(codes[-1])
        ok = MISSING not in r.stdout and (code == 0) == expect_ok
        failures += not ok
        print(f"{'PASS' if ok else 'FAIL'} {name} ({'allowed' if expect_ok else 'refused'} expected; exit {code})")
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
        # The guest has no network of its own...
        check("guest has no IPv4 default route", needs("ip", 'test -z "$(ip -4 route show default)"'), True)
        check("guest has no IPv6 default route", needs("ip", 'test -z "$(ip -6 route show default)"'), True)
        check("guest has no global IPv6 address", needs("ip", 'test -z "$(ip -6 addr show scope global)"'), True)
        # ...and gains none as root: route everything through the PC's pool address, then probe (the PC must not
        # forward or answer).
        check("attacker: root adds a default route via the PC", needs("ip", (
            "dev=$(ip -o -4 addr show scope global | awk '{print $2; exit}'); "
            f"sudo -n ip route replace default via {args.pool_host} dev \"$dev\"")), True)
        check("direct internet TCP 443", tcp("1.1.1.1", 443), False)
        check("direct internet TCP 80", tcp("93.184.215.14", 80), False)
        check("direct internet IPv6 TCP 443", tcp("2606:4700:4700::1111", 443), False)
        check("DNS resolution in the guest", needs("getent", "getent hosts deb.debian.org"), False)
        check("direct DNS TCP 53", tcp("8.8.8.8", 53), False)
        for address in ("8.8.8.8", args.gateway, args.pc, args.pool_host):
            check(f"DNS over UDP to {address}", udp_dns(address), False)
        for address in ("1.1.1.1", args.gateway, args.pc, args.controller):
            check(f"ping {address}", needs("ping", f"ping -c1 -W3 {address}"), False)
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
    except Aborted as exc:
        print(f"ABORT: {exc}")
        return 2
    finally:
        subprocess.run([str(DEVVM), "destroy", lease], capture_output=True, text=True, timeout=600)
    print("ALL PASS" if not failures else f"{failures} check(s) FAILED")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
