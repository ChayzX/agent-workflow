"""Check that hardware acceptance exercises the configured CPU admission limit."""

import subprocess
import unittest
from unittest import mock

import acceptance
import host


class CpuAcceptance(unittest.TestCase):
    def test_overcommit_probe_exceeds_small_and_large_pool_budgets(self):
        active = [dict(cpus=2, ram_mib=2048, disk_gib=8),
                  dict(cpus=1, ram_mib=1536, disk_gib=10)]
        for total in (6, 22):
            with self.subTest(total_cpus=total):
                limits = dict(max_vms=16, total_cpus=total, total_ram_mib=32768,
                              total_disk_gib=2048, min_free_ram_mib=4096, min_free_disk_gib=30)

                def provision(*args, **kwargs):
                    self.assertEqual(args[0], "provision")
                    self.assertFalse(kwargs["check"])
                    cpus = args[args.index("--cpus") + 1]
                    self.assertTrue(host.RANGES["cpus"][0] <= cpus <= host.RANGES["cpus"][1])
                    request = dict(cpus=cpus, ram_mib=1024, disk_gib=8)
                    try:
                        host.check_budget(request, active, limits, 32768, 4096)
                    except ValueError as error:
                        return subprocess.CompletedProcess(args, 1, "", str(error))
                    return subprocess.CompletedProcess(args, 0, "{}", "")

                with mock.patch.object(acceptance, "json_cli", return_value={"limits": limits}), \
                        mock.patch.object(acceptance, "cli", side_effect=provision):
                    acceptance.assert_cpu_limit("a" * 32)

    def test_probe_does_not_accept_success_or_an_unrelated_rejection(self):
        for result in (subprocess.CompletedProcess([], 0, "{}", ""),
                       subprocess.CompletedProcess([], 1, "", "Host RAM reserve would be breached")):
            with self.subTest(result=result), \
                    mock.patch.object(acceptance, "json_cli", return_value={"limits": {"total_cpus": 22}}), \
                    mock.patch.object(acceptance, "cli", return_value=result):
                with self.assertRaises(AssertionError):
                    acceptance.assert_cpu_limit("a" * 32)


if __name__ == "__main__":
    unittest.main()
