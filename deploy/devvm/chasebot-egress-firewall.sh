#!/bin/sh
# Control-plane side of the agent-VM egress path. Guests reach the egress proxy only through the SSH tunnel the
# controller opens to them (ssh -R), so the proxy is used from this host's loopback and nothing else may reach it.
# Run as root on the control-plane host:  sh chasebot-egress-firewall.sh [proxy-port]
# Creates (or replaces) only the nftables table "orch_egress"; other tables (docker, k3s, ...) are not touched.
# Persist it with your distribution's nftables service, or re-run it at boot.
set -eu
port=${1:-3128}
echo "$port" | grep -Eq '^[0-9]{1,5}$' || { echo "not a port: $port" >&2; exit 2; }
nft delete table inet orch_egress 2>/dev/null || true
nft -f - <<NFT
table inet orch_egress {
  chain input {
    type filter hook input priority -10; policy accept;
    tcp dport $port iif != "lo" drop
  }
}
NFT
nft list table inet orch_egress
