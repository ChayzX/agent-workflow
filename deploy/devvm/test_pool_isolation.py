"""Pool isolation contract (no hardware): guest addressing, the egress tunnel, and fail-closed provisioning."""

import importlib.machinery
import importlib.util
import json
import shlex
from pathlib import Path
import subprocess
import tempfile
import types
import unittest
from unittest import mock

import host

loader = importlib.machinery.SourceFileLoader("devvm_controller_pool", str(Path(__file__).with_name("devvm")))
spec = importlib.util.spec_from_loader(loader.name, loader)
devvm = importlib.util.module_from_spec(spec)
loader.exec_module(devvm)

NET = dict(adapter="VirtualBox Host-Only Ethernet Adapter #9", alias="AIDevVM-Pool", rule="AIDevVM-Pool-Isolation",
           host_ip="10.231.0.1", prefix=24, guest_base="10.231.0.10")
LEASE = {"id": "a" * 32, "port": 22403, "guest_ip": "10.231.0.13", "host_key": "ssh-ed25519 " + "A" * 68}


def shutil_usage(free):
    """A stand-in for shutil.disk_usage so budget checks do not depend on the test machine's disk."""
    return types.SimpleNamespace(total=free, used=0, free=free)


def pairs_ok(argv):
    """Every -o / -R / -i / -p is followed by a value, never by another flag."""
    return all(not argv[i + 1].startswith("-") for i, a in enumerate(argv[:-1]) if a in {"-o", "-R", "-i", "-p", "-F"})


class GuestAddressing(unittest.TestCase):
    def test_slots_map_to_static_pool_addresses(self):
        net = host.pool_network({"pool_net": NET})
        self.assertEqual(host.guest_address(net, 22400), "10.231.0.10")
        self.assertEqual(host.guest_address(net, 22415), "10.231.0.25")

    def test_pool_network_is_required_and_validated(self):
        with self.assertRaisesRegex(ValueError, "not set up"):
            host.pool_network({})
        for bad in (dict(host_ip="8.8.8.1"), dict(guest_base="10.231.1.10"), dict(guest_base="10.231.0.250"),
                    dict(host_ip="10.231.0.12"), dict(rule="")):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                host.pool_network({"pool_net": NET | bad})

    def test_provision_refuses_without_the_pool_network(self):
        with tempfile.TemporaryDirectory() as root:
            config = Path(root) / "host.json"
            config.write_text(json.dumps({"root": root}))
            worker = host.Host(config)
            import base64, struct
            blob = b"".join(struct.pack(">I", len(f)) + f for f in (b"ssh-ed25519", b"k" * 32))
            key = "ssh-ed25519 " + base64.b64encode(blob).decode()
            with self.assertRaisesRegex(ValueError, "not set up"):
                worker.provision(dict(id="b" * 32, cpus=1, ram_mib=1024, disk_gib=8, ttl_minutes=5, public_key=key))
            self.assertEqual(list((Path(root) / "leases").glob("*")) if (Path(root) / "leases").exists() else [], [])

    def test_builder_gets_the_smallest_disk_and_clones_the_installed_image(self):
        with tempfile.TemporaryDirectory() as root:
            config = Path(root) / "host.json"
            config.write_text(json.dumps({"root": root, "image": "installed.vdi"}))
            worker = host.Host(config)
            import base64, struct
            blob = b"".join(struct.pack(">I", len(f)) + f for f in (b"ssh-ed25519", b"k" * 32))
            key = "ssh-ed25519 " + base64.b64encode(blob).decode()
            disks = []
            leases = {}

            def vbox(*args, **kwargs):
                disks.append(args[2])
                return "UUID: x\nCapacity:       3072 MBytes\n"
            with mock.patch.object(host, "pool_network", lambda cfg: NET), \
                    mock.patch.object(host, "free_memory_mib", lambda: 1 << 20), \
                    mock.patch.object(host, "total_memory_mib", lambda: 1 << 20), \
                    mock.patch.object(host.shutil, "disk_usage", lambda path: shutil_usage(1 << 50)), \
                    mock.patch.object(worker, "image", lambda: "captured-32gib.vdi"), \
                    mock.patch.object(worker, "vbox", vbox), \
                    mock.patch.object(worker, "terraform", lambda *a: None), \
                    mock.patch.object(worker, "describe", lambda lease: lease), \
                    mock.patch.object(worker, "write_lease", lambda lease: leases.update({lease["id"]: dict(lease)})), \
                    mock.patch.object(worker, "read_lease", lambda value: dict(leases[value])):
                worker.provision(dict(id="c" * 32, cpus=1, ram_mib=1024, disk_gib=32, ttl_minutes=5, public_key=key,
                                      purpose="image"))
            self.assertEqual(leases["c" * 32]["disk_gib"], host.RANGES["disk_gib"][0])
            self.assertEqual(disks, ["installed.vdi"])

    def test_preflight_checks_every_condition(self):
        for needle in ("host_ip", "InterfaceDescription", "ms_tcpip6", "Forwarding", "WeakHostSend", "WeakHostReceive",
                       "TcpipNetbiosOptions", "MpsSvc", "PolicyStore ActiveStore", "DisabledInterfaceAliases",
                       "Get-NetFirewallInterfaceTypeFilter", "LocalAddress", "$app.Program", "$svc.Service",
                       "1-21,23-65535", "OverrideBlockRules", "-All", "LocalPort", "IcmpType", "Package", "exit 3"):
            self.assertIn(needle, host.PREFLIGHT)


class ControllerTunnel(unittest.TestCase):
    def setUp(self):
        self.patch = mock.patch.object(devvm, "host_config", lambda: {"port": 2224, "target": "aidevvm@192.0.2.1"})
        self.patch.start()
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.addCleanup(self.patch.stop)
        devvm_home = Path(self.home.name)
        (devvm_home / "leases" / LEASE["id"]).mkdir(parents=True)
        (devvm_home / "config.json").write_text(json.dumps({"proxy": "http://127.0.0.1:3128"}))
        for name, value in (("HOME", devvm_home), ("LEASES", devvm_home / "leases"), ("CONTROL", devvm_home / "ctl")):
            p = mock.patch.object(devvm, name, value)
            p.start()
            self.addCleanup(p.stop)

    def test_guest_ssh_goes_to_the_pool_address_and_multiplexes(self):
        argv = devvm.guest_ssh(LEASE)
        proxy = next(a for a in argv if a.startswith("ProxyCommand="))
        self.assertIn("-W 10.231.0.13:22", proxy)
        self.assertIn("ControlMaster=no", argv)
        control = next(a for a in argv if a.startswith("ControlPath="))
        self.assertTrue(control.endswith("/ctl/" + "a" * 16))
        self.assertLess(len(control) - len("ControlPath="), 108 - 20, "socket path fits with ssh's temporary suffix")
        self.assertTrue(pairs_ok(argv))

    def test_explicit_identity_requires_fresh_authentication(self):
        # Even the normal lease key must authenticate when explicitly requested:
        # reusing a tunnel would hide a revoked, missing, or incorrect key.
        for key in (devvm.LEASES / LEASE["id"] / "identity", Path("other-key")):
            with self.subTest(key=key):
                argv = devvm.guest_ssh(LEASE, key=key)
                self.assertIn("ControlPath=none", argv)
                self.assertEqual(sum(a.startswith("ControlPath=") for a in argv), 1)
                self.assertIn("ControlMaster=no", argv)
                self.assertIn("IdentitiesOnly=yes", argv)
                self.assertEqual(argv[argv.index("-i") + 1], str(key))
                self.assertTrue(pairs_ok(argv))

    def test_guest_ssh_rejects_non_pool_addresses(self):
        for ip in ("8.8.8.8", "10.231.0", "10.231.0.300", "127.0.0.1", "", None, "10.0.0.1;rm"):
            with self.subTest(ip=ip), self.assertRaises(RuntimeError):
                devvm.guest_ssh(LEASE | {"guest_ip": ip})

    def test_tunnel_opens_one_master_reverse_forwarding_guest_loopback_to_the_proxy(self):
        calls = []

        def run(argv, **kwargs):
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 1 if "-O" in argv else 0)

        with mock.patch.object(devvm.subprocess, "run", run):
            devvm.tunnel(LEASE)
        check, master = calls
        self.assertIn("check", check)
        self.assertIn("ControlMaster=yes", master)
        self.assertNotIn("ControlMaster=no", master)
        self.assertIn("ExitOnForwardFailure=yes", master)
        self.assertEqual(master[master.index("-R") + 1], "127.0.0.1:3128:127.0.0.1:3128")
        self.assertTrue(pairs_ok(master))

    def test_tunnel_is_reused_when_the_master_is_up(self):
        calls = []
        with mock.patch.object(devvm.subprocess, "run", lambda argv, **k: calls.append(argv) or subprocess.CompletedProcess(argv, 0)):
            devvm.tunnel(LEASE)
        self.assertEqual(len(calls), 1)

    def test_tunnel_failure_is_an_error(self):
        with mock.patch.object(devvm.subprocess, "run", lambda argv, **k: subprocess.CompletedProcess(argv, 255)):
            with self.assertRaisesRegex(RuntimeError, "egress tunnel"):
                devvm.tunnel(LEASE)

    def test_image_build_bakes_the_guest_side_proxy(self):
        self.assertEqual(devvm.GUEST_PROXY, "http://127.0.0.1:3128")
        seen = {}

        def run(argv, **kwargs):
            seen["argv"] = argv
            return subprocess.CompletedProcess(argv, 0)
        with mock.patch.object(devvm, "provision", lambda *a, **k: LEASE), \
                mock.patch.object(devvm, "request", lambda *a, **k: {"image": "x"}), \
                mock.patch.object(devvm, "destroy", lambda *a, **k: None), \
                mock.patch.object(devvm.subprocess, "run", run):
            devvm.image_build()
        self.assertIn("PROXY=http://127.0.0.1:3128", seen["argv"][-1])

    def _batch(self, members, spec, network=True, read_rc=0, raw=None, transport=0):
        import io as _io, tarfile as _tar
        buf = _io.BytesIO()
        with _tar.open(fileobj=buf, mode="w") as t:
            for name, data, kind in members:
                info = _tar.TarInfo(name)
                if kind == "sym":
                    info.type, info.linkname = _tar.SYMTYPE, "/etc/passwd"
                    t.addfile(info)
                else:
                    info.size = len(data); t.addfile(info, _io.BytesIO(data))
        calls = []

        class Reader:
            def __init__(self, argv, **kwargs):
                calls.append(argv); self.stdout = _io.BytesIO(buf.getvalue() if raw is None else raw); self.returncode = read_rc
            def kill(self): pass
            def wait(self, timeout=None): return self.returncode

        d = tempfile.mkdtemp()
        specf = Path(d) / "spec.json"
        specf.write_text(json.dumps(spec))
        out = Path(d) / "out"
        with mock.patch.object(devvm, "provision", lambda *a, **k: LEASE), \
                mock.patch.object(devvm, "destroy", lambda *a, **k: None), \
                mock.patch.object(devvm.subprocess, "run", lambda argv, **k: calls.append(argv) or subprocess.CompletedProcess(argv, transport)), \
                mock.patch.object(devvm.subprocess, "Popen", Reader):
            rc = devvm.gate_batch(specf, out, 2, 2048, 12, 30, network=network)
        return rc, out, calls, d

    def test_gate_batch_runs_all_gates_in_one_vm_and_reads_back_only_status_files(self):
        spec = {"setup": "npm ci", "gates": [{"command": "npm run lint", "timeout_sec": 60}, {"command": "sleep 9", "timeout_sec": 1}]}
        rc, out, calls, d = self._batch([("unpack.rc", b"0\n", ""), ("setup.rc", b"0\n", ""), ("0.rc", b"0\n", ""), ("0.log", b"ok\n", ""),
                                          ("1.rc", b"124\n", ""), ("../0.log", b"evil", ""), ("1.log", b"", "sym"), ("other.txt", b"x", "")], spec)
        self.assertEqual(rc, 0)
        script = shlex.split(calls[0][-1])[2]  # dev@localhost "bash -c <script>"
        self.assertEqual(script.count("runuser -u devgate"), 3, "setup plus two gates, all as devgate")
        self.assertEqual(script.count("unshare --pid --fork --mount-proc runuser"), 3, "a PID namespace per step, network or not")
        self.assertEqual(script.count("sudo pkill -KILL -u devgate"), 3, "leftovers killed after every step")
        self.assertIn("timeout --kill-after=15 1 /bin/bash -c 'sleep 9'", script)
        self.assertIn(f"| tail -c {devvm.LOG_CAP} >", script, "logs are capped in the guest")
        self.assertIn('if [ "$(cat "$status/setup.rc")" != 0 ]; then exit 0; fi', script, "gates skipped after a failed setup")
        self.assertIn("HTTPS_PROXY=http://127.0.0.1:3128", script)
        self.assertIn("sudo tee -a /etc/cron.deny /etc/at.deny", script, "no scheduled jobs for devgate")
        self.assertEqual(sorted(p.name for p in out.iterdir()), ["0.log", "0.rc", "1.rc", "setup.rc", "unpack.rc"])
        self.assertEqual((out / "0.log").read_bytes(), b"ok\n", "a ../ member cannot overwrite a result")
        self.assertFalse((Path(d) / "0.log").exists())

    def test_gate_batch_offline_gets_no_network_namespace(self):
        rc, out, calls, d = self._batch([("unpack.rc", b"0\n", ""), ("0.rc", b"0\n", "")], {"gates": [{"command": "true"}]}, network=False)
        self.assertEqual(rc, 0)
        script = shlex.split(calls[0][-1])[2]
        self.assertIn("unshare --pid --fork --mount-proc --net runuser", script)
        self.assertNotIn("HTTPS_PROXY", script)

    def test_gate_batch_fails_closed_on_missing_results_and_bad_spec(self):
        spec = {"gates": [{"command": "true"}, {"command": "false"}]}
        rc, *_ = self._batch([("unpack.rc", b"0\n", ""), ("0.rc", b"0\n", "")], spec)
        self.assertEqual(rc, 3, "a step without status is never a pass")
        rc, *_ = self._batch([("0.rc", b"0\n", "")], spec)
        self.assertEqual(rc, 3, "results without unpack status are incomplete")
        rc, *_ = self._batch([], spec, read_rc=255, raw=b"")
        self.assertEqual(rc, devvm.EX_UNAVAILABLE, "nothing read over a lost transport is an outage")
        rc, *_ = self._batch([("unpack.rc", b"0\n", ""), ("0.rc", b"0\n", "")], spec, transport=255)
        self.assertEqual(rc, devvm.EX_LOST_MIDWAY, "SSH dropped after gate code ran: its own exit code")
        rc, *_ = self._batch([], spec, read_rc=255, raw=b"")
        self.assertEqual(rc, devvm.EX_UNAVAILABLE, "nothing read over a lost transport is an outage")
        rc, *_ = self._batch([("unpack.rc", b"0\n", "")], {"gates": [{"command": "true", "timeout_sec": "x"}]})
        self.assertEqual(rc, 2)

    def test_gate_batch_size_cap(self):
        with mock.patch.object(devvm, "LOG_CAP", 16):
            rc, *_ = self._batch([("unpack.rc", b"0\n", ""), ("0.rc", b"0\n", ""), ("0.log", b"x" * 400_000, "")], {"gates": [{"command": "yes"}]})
        self.assertEqual(rc, 3)


if __name__ == "__main__":
    unittest.main()
