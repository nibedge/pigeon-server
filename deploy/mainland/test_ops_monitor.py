import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("monitor", Path(__file__).with_name("ops-monitor.py"))
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)


def healthy():
    units = {name: {"LoadState": "loaded", "Result": "success", "ExecMainStatus": "0", "ExecMainExitTimestampMonotonic": "99940000000"} for name in monitor.SERVICES}
    units.update({name: {"LoadState": "loaded", "ActiveState": "active", "UnitFileState": "enabled"} for name in monitor.TIMERS})
    return {"now": 1800000000, "monotonic": 100000, "health": {"status": "ok", "region": "mainland", "mode": "review", "registration_enabled": False,
            "identity_verification_enabled": False, "groups_enabled": False},
            "admin": {"audit": {"verified": True}, "overdue_cases": 0}, "backup_timestamp": 1799999900, "units": units,
            "disks": [{"available": 20 * 1024 ** 3, "capacity": 100 * 1024 ** 3}] * 3}


class MonitorTests(unittest.TestCase):
    def test_healthy_metadata_only_and_failure_exit(self):
        snapshot = healthy(); snapshot["admin"]["extra"] = "SECRET-URL-PHONE-TEXT"
        report = monitor.evaluate(snapshot)
        self.assertEqual(report["outcome"], "passed")
        self.assertNotIn("SECRET", json.dumps(report))
        snapshot["admin"]["overdue_cases"] = 1
        with patch.object(monitor, "collect", return_value=snapshot), patch.dict(os.environ, {}, clear=True), contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(monitor.main(), 1)
        self.assertTrue(json.loads(output.getvalue())["owner_review_required"])

    def test_health_and_audit_types_fail_closed(self):
        for change in [None, {}, {"verified": "true"}]:
            s = healthy(); s["admin"]["audit"] = change
            self.assertEqual(monitor.evaluate(s)["outcome"], "failed")
        for count in [-1, "0", True, 9007199254740992]:
            s = healthy(); s["admin"]["overdue_cases"] = count
            self.assertEqual(monitor.evaluate(s)["outcome"], "failed")
        for key, value in [("region", "overseas"), ("mode", "production"), ("registration_enabled", "false"),
                           ("identity_verification_enabled", True), ("groups_enabled", True), ("status", "SECRET")]:
            s = healthy(); s["health"][key] = value
            out = monitor.evaluate(s)
            self.assertEqual(out["outcome"], "failed"); self.assertNotIn("SECRET", json.dumps(out))

    def test_independent_capabilities_must_match_operator_configuration(self):
        for mask in range(8):
            flags = [bool(mask & bit) for bit in (1, 2, 4)]
            s = healthy()
            for key, value in zip(("registration_enabled", "identity_verification_enabled", "groups_enabled"), flags):
                s["health"][key] = value
            self.assertEqual(monitor.evaluate(s, "review", *flags)["outcome"], "passed")
            self.assertEqual(monitor.evaluate(s, "review", not flags[0], *flags[1:])["outcome"], "failed")

    def test_never_run_failed_stale_jobs_and_disabled_timers(self):
        for prop, value in [("ExecMainExitTimestampMonotonic", "0"), ("Result", "exit-code"), ("ExecMainStatus", "1"), ("LoadState", "not-found")]:
            s = healthy(); s["units"][monitor.SERVICES[0]][prop] = value
            self.assertEqual(monitor.evaluate(s)["outcome"], "failed")
        s = healthy(); s["monotonic"] += monitor.MAX_AGE
        self.assertEqual(monitor.evaluate(s)["outcome"], "failed")
        for prop, value in [("UnitFileState", "disabled"), ("ActiveState", "inactive")]:
            s = healthy(); s["units"][monitor.TIMERS[0]][prop] = value
            self.assertEqual(monitor.evaluate(s)["outcome"], "failed")

    def test_backup_age_future_partial_and_touched_old_name(self):
        for stamp in [None, 1800000000 - monitor.MAX_AGE - 1, 1800000600]:
            s = healthy(); s["backup_timestamp"] = stamp
            self.assertEqual(monitor.evaluate(s)["outcome"], "failed")
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, "pigeon-20261120T000000Z.enc.partial").write_bytes(b"x" * 256)
            self.assertIsNone(monitor.backup_timestamp(directory))
            old = Path(directory, "pigeon-20260101T000000Z.enc"); old.write_bytes(b"x" * 256); os.utime(old, None)
            self.assertLess(monitor.backup_timestamp(directory), 1770000000)
            Path(directory, "pigeon-20261120T000000Z.enc").write_bytes(b"")
            self.assertIsNone(monitor.backup_timestamp(directory))

    def test_disk_both_absolute_and_fraction_thresholds(self):
        for value in [None, {"available": 4 * 1024 ** 3, "capacity": 10 * 1024 ** 3}, {"available": 10 * 1024 ** 3, "capacity": 100 * 1024 ** 3}]:
            s = healthy(); s["disks"][0] = value
            self.assertEqual(monitor.evaluate(s)["outcome"], "failed")

    def test_commands_reject_nonzero_even_with_success_body_timeout_and_oversize(self):
        for result in [subprocess.CompletedProcess([], 1, '{"verified":true}', "SECRET"), subprocess.CompletedProcess([], 0, "x" * 16385, "SECRET")]:
            with patch.object(subprocess, "run", return_value=result):
                self.assertIsNone(monitor.command(["synthetic"], 1, {}))
        for failure in [subprocess.TimeoutExpired("SECRET", 1), OSError("SECRET")]:
            with patch.object(subprocess, "run", side_effect=failure):
                self.assertIsNone(monitor.command(["synthetic"], 1, {}))
        with patch.object(monitor, "collect", side_effect=ValueError("SECRET")), patch.dict(os.environ, {}, clear=True), contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(monitor.main(), 1)
        self.assertNotIn("SECRET", output.getvalue())

    def test_https_200_required_and_fixed_loopback_tls_endpoint(self):
        for status in ["301", "302", "500"]:
            with patch.object(monitor, "command", return_value=json.dumps(healthy()["health"]) + "\n" + status):
                self.assertIsNone(monitor.read_health({}))
        with patch.object(monitor, "command", return_value=json.dumps(healthy()["health"]) + "\n200") as call:
            self.assertEqual(monitor.read_health({})["status"], "ok")
            arguments = call.call_args[0][0]
            self.assertIn("pigeon.fhr.cool:443:127.0.0.1", arguments)
            self.assertNotIn("--insecure", arguments); self.assertNotIn("--location", arguments)


if __name__ == "__main__":
    unittest.main()
