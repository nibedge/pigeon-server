import importlib.util
import os
from pathlib import Path
import stat
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("close_review", Path(__file__).with_name("close-review-window.py"))
closer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(closer)


class CloseReviewTests(unittest.TestCase):
    def test_closes_independent_flags_and_duplicates_preserving_other_values(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "runtime.env")
            path.write_text("# keep\nPIGEON_MODE=review\nSYNTHETIC_VALUE=a=b\n"
                            "PIGEON_REGISTRATION_ENABLED=true\nPIGEON_REGISTRATION_ENABLED=true\n"
                            "PIGEON_GROUPS_ENABLED=true\nPIGEON_REVIEW_IP_ALLOWLIST=192.0.2.1\n")
            path.chmod(0o600)
            old = path.stat()
            closer.close_configuration(path)
            content = path.read_text()
            for key, value in closer.CLOSED.items():
                self.assertEqual(content.count(key + "="), 1)
                self.assertIn(key + "=" + value + "\n", content)
            self.assertIn("# keep\nPIGEON_MODE=review\nSYNTHETIC_VALUE=a=b\n", content)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual((path.stat().st_uid, path.stat().st_gid), (old.st_uid, old.st_gid))
            closer.close_configuration(path)
            self.assertEqual(path.read_text(), content)
            self.assertEqual(list(Path(directory).iterdir()), [path])

    def test_refuses_symlink_or_readable_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "runtime.env"); path.write_text("SYNTHETIC_VALUE=x\n")
            path.chmod(0o644)
            with self.assertRaises(ValueError): closer.close_configuration(path)
            path.chmod(0o600)
            alias = Path(directory, "alias"); alias.symlink_to(path)
            with self.assertRaises(OSError): closer.close_configuration(alias)
            self.assertEqual(path.read_text(), "SYNTHETIC_VALUE=x\n")

    def test_requires_explicit_closed_runtime_response(self):
        health = {"status": "ok", "region": "mainland", "mode": "review",
                  "registration_enabled": False, "identity_verification_enabled": False, "groups_enabled": False}
        self.assertTrue(closer.verify_closed(health))
        for key in health:
            value = dict(health); del value[key]
            self.assertFalse(closer.verify_closed(value))
        for key in ("registration_enabled", "identity_verification_enabled", "groups_enabled"):
            for wrong in (True, 0, "false", None):
                self.assertFalse(closer.verify_closed({**health, key: wrong}))


if __name__ == "__main__":
    unittest.main()
