import importlib.machinery
import importlib.util
from pathlib import Path
import unittest

loader = importlib.machinery.SourceFileLoader('devvm_controller', str(Path(__file__).with_name('devvm')))
spec = importlib.util.spec_from_loader(loader.name, loader)
devvm = importlib.util.module_from_spec(spec)
loader.exec_module(devvm)


class GuestPortTests(unittest.TestCase):
    def test_all_sixteen_configured_guest_ports_are_accepted(self):
        original = devvm.host_config
        devvm.host_config = lambda: {'port': 2224, 'target': 'aidevvm@192.0.2.1'}
        try:
            for port in range(22400, 22416):
                lease = {'id': 'a' * 32, 'port': port, 'guest_ip': '10.231.0.10', 'host_key': 'ssh-ed25519 ' + 'A' * 68}
                self.assertTrue(devvm.guest_ssh(lease))
            for port in (22399, 22416):
                lease = {'id': 'a' * 32, 'port': port, 'guest_ip': '10.231.0.10', 'host_key': 'ssh-ed25519 ' + 'A' * 68}
                with self.assertRaises(RuntimeError):
                    devvm.guest_ssh(lease)
        finally:
            devvm.host_config = original


if __name__ == '__main__':
    unittest.main()
