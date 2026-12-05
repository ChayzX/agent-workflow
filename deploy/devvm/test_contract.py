import base64
import struct
import unittest

from host import GAMING, check_budget, default_limits, disk_plan, gaming_limits, gaming_override, reapable, validate_lease


def ssh_key():
    fields = [b"ssh-ed25519", b"k" * 32]
    data = b"".join(struct.pack(">I", len(field)) + field for field in fields)
    return "ssh-ed25519 " + base64.b64encode(data).decode()


def spec(**overrides):
    defaults = dict(id="a" * 32, cpus=2, ram_mib=2048, disk_gib=8,
                    ttl_minutes=30, public_key=ssh_key())
    return defaults | overrides


class ContractTests(unittest.TestCase):
    def test_valid_lease_and_key(self):
        self.assertEqual(validate_lease(spec())["cpus"], 2)

    def test_rejects_invalid_lease_inputs(self):
        for changes in (dict(id="../escape"), dict(cpus=True), dict(disk_gib=1000), dict(cpus=33),
                        dict(public_key=ssh_key() + "\nPermitRootLogin yes"), dict(ttl_minutes=0)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                validate_lease(spec(**changes))

    def test_disk_plan_grows_never_shrinks(self):
        self.assertEqual(disk_plan(12, 8192), 12288)
        self.assertIsNone(disk_plan(8, 8192))  # same size: no resize
        with self.assertRaisesRegex(ValueError, "at least 32"):
            disk_plan(12, 32768)

    def test_budget_reserves_host_memory_and_disk(self):
        limits = dict(max_vms=3, total_cpus=6, total_ram_mib=8192, total_disk_gib=72,
                      min_free_ram_mib=8192, min_free_disk_gib=30)
        check_budget(spec(), [spec()], limits, 12_000, 100)
        for ram, disk in ((9_000, 100), (12_000, 45)):
            with self.assertRaises(ValueError):
                check_budget(spec(), [spec()], limits, ram, disk)
        with self.assertRaises(ValueError):
            check_budget(spec(cpus=4), [spec(cpus=4)], limits, 12_000, 100)


    def test_reaper_drops_leases_whose_vm_stopped(self):
        live = {"phase": "running", "expires_at": 2000}
        self.assertFalse(reapable(live, 1000, lambda lease: "running"))
        for state in ("poweroff", "aborted", "saved", "absent"):
            self.assertTrue(reapable(live, 1000, lambda lease: state))
        self.assertTrue(reapable(live, 3000, lambda lease: "running"))
        self.assertTrue(reapable({"phase": "deleting", "expires_at": 2000}, 1000, lambda lease: "running"))

    def test_gaming_mode_only_tightens_the_pool(self):
        base = dict(default_limits(48, 32768), total_ram_mib=38048, min_free_ram_mib=2048)
        capped = gaming_limits(base, GAMING)
        self.assertEqual(capped["total_ram_mib"], GAMING["total_ram_mib"])
        self.assertEqual(capped["min_free_ram_mib"], GAMING["min_free_ram_mib"])
        self.assertEqual(capped["total_cpus"], base["total_cpus"])
        # Never loosens a host that is already tighter than the cap.
        tight = dict(base, total_ram_mib=4096, min_free_ram_mib=16384)
        self.assertEqual(gaming_limits(tight, GAMING)["total_ram_mib"], 4096)
        self.assertEqual(gaming_limits(tight, GAMING)["min_free_ram_mib"], 16384)
        # A third 4 GiB VM fits the cap's total; a fourth is refused with the existing capacity wording.
        vm = dict(cpus=4, ram_mib=4096, disk_gib=32)
        check_budget(vm, [vm, vm], capped, 30000, 1000)
        with self.assertRaisesRegex(ValueError, "Aggregate ram_mib limit reached"):
            check_budget(vm, [vm, vm, vm], capped, 30000, 1000)
        with self.assertRaisesRegex(ValueError, "Host RAM reserve would be breached"):
            check_budget(vm, [], capped, 12000, 1000)

    def test_gaming_override_ignores_invalid_values(self):
        self.assertEqual(gaming_override(lambda: {"total_ram_mib": 8192, "other": 1}), {"total_ram_mib": 8192})
        for bad in ([], "x", None, {"total_ram_mib": 0}, {"total_ram_mib": -1}, {"total_ram_mib": "8192"}, {"total_ram_mib": True}):
            self.assertEqual(gaming_override(lambda bad=bad: bad), {}, bad)

        def broken():
            raise ValueError("bad json")
        self.assertEqual(gaming_override(broken), {})

    def test_default_limits_take_the_whole_pc_minus_a_small_reserve(self):
        limits = default_limits(24, 32768)
        self.assertEqual(limits["total_cpus"], 22)
        self.assertEqual(limits["total_ram_mib"], 28672)
        self.assertEqual(limits["min_free_ram_mib"], 4096)
        check_budget(spec(cpus=16, ram_mib=24576), [], limits, 30000, 500)
        with self.assertRaises(ValueError):
            check_budget(spec(cpus=16, ram_mib=26000), [], limits, 30000, 500)
        custom = default_limits(24, 32768, dict(cpus=4, ram_mib=8192, disk_gib=50))
        self.assertEqual(custom["total_cpus"], 20)


if __name__ == "__main__":
    unittest.main()
