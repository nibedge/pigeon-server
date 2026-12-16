#!/usr/bin/python3
"""Pigeon-only local operations checks. Never print command output, secrets or exceptions."""
import datetime
import json
import os
import re
import stat
import subprocess
import time

DOMAIN = "pigeon.fhr.cool"
NODE = "/opt/pigeon/node/bin/node"
ADMIN = "/opt/pigeon/current/runtime/node/dist/admin.mjs"
BACKUPS = "/var/lib/pigeon-backups"
MAX_AGE = 30 * 3600
MIN_FREE = 5 * 1024 ** 3
MIN_RATIO = 0.15
SERVICES = ("pigeon-backup.service", "pigeon-backup-prune.service")
TIMERS = ("pigeon-backup.timer", "pigeon-backup-prune.timer")
ENV_KEYS = ("PIGEON_DATA_DIR", "PIGEON_AUDIT_KEY_FILE", "PIGEON_DATA_KEY_FILE",
            "PIGEON_PUBLIC_ORIGIN", "PIGEON_MODE", "PIGEON_REGISTRATION_ENABLED",
            "PIGEON_IDENTITY_VERIFICATION_ENABLED", "PIGEON_GROUPS_ENABLED")


def command(arguments, timeout, environment):
    try:
        result = subprocess.run(arguments, env=environment, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                text=True, timeout=timeout, check=False)
        if result.returncode != 0 or len(result.stdout) > 16384:
            return None
        return result.stdout
    except Exception:
        return None


def read_json(arguments, timeout, environment):
    text = command(arguments, timeout, environment)
    if text is None:
        return None
    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def read_health(environment):
    text = command(["/usr/bin/curl", "--fail", "--silent", "--max-time", "10", "--max-filesize", "16384",
                    "--noproxy", "*", "--resolve", DOMAIN + ":443:127.0.0.1", "--write-out", "\n%{http_code}",
                    "https://" + DOMAIN + "/healthz"], 12, environment)
    try:
        body, status = text.rsplit("\n", 1)
        if status != "200":
            return None
        value = json.loads(body)
        return value if isinstance(value, dict) else None
    except Exception:
        return None


def backup_timestamp(directory):
    found = []
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                match = re.fullmatch(r"pigeon-(\d{8}T\d{6}Z)\.enc", entry.name)
                if not match:
                    continue
                info = entry.stat(follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode) or info.st_size < 128:
                    return None
                stamp = datetime.datetime.strptime(match.group(1), "%Y%m%dT%H%M%SZ")
                found.append(stamp.replace(tzinfo=datetime.timezone.utc).timestamp())
        return max(found) if found else None
    except Exception:
        return None


def unit_states(environment):
    properties = "Id,LoadState,ActiveState,UnitFileState,Result,ExecMainStatus,ExecMainExitTimestampMonotonic"
    text = command(["/usr/bin/systemctl", "show", *SERVICES, *TIMERS, "--property=" + properties], 10, environment)
    if text is None:
        return {}
    result = {}
    for block in text.strip().split("\n\n"):
        values = dict(line.split("=", 1) for line in block.splitlines() if "=" in line)
        if values.get("Id") in SERVICES + TIMERS:
            result[values["Id"]] = values
    return result


def collect(environment):
    safe_env = {"PATH": "/opt/pigeon/node/bin:/usr/bin:/bin", "LC_ALL": "C"}
    safe_env.update({key: environment[key] for key in ENV_KEYS if key in environment})
    health = read_health(safe_env)
    admin = read_json([NODE, ADMIN, "status", "--actor", "system-monitor", "--purpose", "routine-health-check"], 120, safe_env)
    disks = []
    for directory in (environment.get("PIGEON_DATA_DIR", "/var/lib/pigeon"), BACKUPS,
                      environment.get("PIGEON_LEDGER_DIR", "/var/lib/pigeon-ledger")):
        try:
            info = os.statvfs(directory)
            disks.append({"available": info.f_bavail * info.f_frsize, "capacity": info.f_blocks * info.f_frsize})
        except Exception:
            disks.append(None)
    return {"now": time.time(), "monotonic": time.monotonic(), "health": health, "admin": admin,
            "backup_timestamp": backup_timestamp(BACKUPS), "units": unit_states(safe_env), "disks": disks}


def evaluate(snapshot, mode="review", registration=False, identity=False, groups=False):
    checks = {}
    health = snapshot.get("health")
    health_ok = (isinstance(health, dict) and health.get("status") == "ok" and health.get("region") == "mainland"
                 and health.get("mode") == mode and mode in ("review", "production")
                 and type(health.get("registration_enabled")) is bool and health["registration_enabled"] is registration
                 and type(health.get("identity_verification_enabled")) is bool and health["identity_verification_enabled"] is identity
                 and type(health.get("groups_enabled")) is bool and health["groups_enabled"] is groups)
    checks["local_https"] = {"ok": health_ok, "reason": "ok" if health_ok else "health_or_config_mismatch"}
    admin = snapshot.get("admin")
    audit_ok = (isinstance(admin, dict) and isinstance(admin.get("audit"), dict) and admin["audit"].get("verified") is True)
    checks["audit_chain"] = {"ok": audit_ok, "reason": "ok" if audit_ok else "audit_check_unavailable_or_failed"}
    overdue = admin.get("overdue_cases") if isinstance(admin, dict) else None
    count_valid = type(overdue) is int and 0 <= overdue <= 9007199254740991
    checks["overdue_reports"] = {"ok": count_valid and overdue == 0, "count": overdue if count_valid else None,
                                 "reason": "ok" if count_valid and overdue == 0 else "owner_action_required_or_count_unavailable"}
    stamp = snapshot.get("backup_timestamp")
    age = snapshot["now"] - stamp if type(stamp) in (int, float) else None
    backup_ok = age is not None and -300 <= age <= MAX_AGE
    checks["backup_freshness"] = {"ok": backup_ok, "age_seconds": max(0, int(age)) if age is not None and age >= -300 else None,
                                   "reason": "ok" if backup_ok else "backup_missing_invalid_future_or_stale"}
    units = snapshot.get("units", {})
    for name in SERVICES:
        values = units.get(name, {})
        try:
            exit_at = int(values.get("ExecMainExitTimestampMonotonic", "0")) / 1000000
            since = snapshot["monotonic"] - exit_at
            ok = (values.get("LoadState") == "loaded" and values.get("Result") == "success"
                  and values.get("ExecMainStatus") == "0" and exit_at > 0 and 0 <= since <= MAX_AGE)
        except Exception:
            ok = False
        checks[name] = {"ok": ok, "reason": "ok" if ok else "job_failed_unobserved_or_stale"}
    for name in TIMERS:
        values = units.get(name, {})
        ok = values.get("LoadState") == "loaded" and values.get("ActiveState") == "active" and values.get("UnitFileState") == "enabled"
        checks[name] = {"ok": ok, "reason": "ok" if ok else "timer_not_enabled_and_active"}
    disks = snapshot.get("disks", [])
    valid = len(disks) == 3 and all(isinstance(d, dict) and type(d.get("available")) is int and type(d.get("capacity")) is int
                                  and 0 <= d["available"] <= d["capacity"] and d["capacity"] > 0 for d in disks)
    available = min(d["available"] for d in disks) if valid else None
    ratio = min(d["available"] / d["capacity"] for d in disks) if valid else None
    disk_ok = valid and available >= MIN_FREE and ratio >= MIN_RATIO
    checks["disk_capacity"] = {"ok": bool(disk_ok), "available_bytes_min": available, "available_fraction_min": round(ratio, 4) if valid else None,
                                "reason": "ok" if disk_ok else "disk_unavailable_or_below_threshold"}
    success = all(item["ok"] for item in checks.values())
    return {"at": datetime.datetime.now(datetime.timezone.utc).isoformat(), "action": "operations.check",
            "outcome": "passed" if success else "failed", "checks": checks,
            "owner_review_required": not checks["overdue_reports"]["ok"], "notifications_sent": False}


def main():
    try:
        mode = os.environ.get("PIGEON_MODE", "review")
        registration = os.environ.get("PIGEON_REGISTRATION_ENABLED", "false")
        identity = os.environ.get("PIGEON_IDENTITY_VERIFICATION_ENABLED", "false")
        groups = os.environ.get("PIGEON_GROUPS_ENABLED", "false")
        if mode not in ("review", "production") or any(value not in ("true", "false") for value in (registration, identity, groups)):
            raise ValueError()
        report = evaluate(collect(os.environ), mode, registration == "true", identity == "true", groups == "true")
    except Exception:
        report = {"at": datetime.datetime.now(datetime.timezone.utc).isoformat(), "action": "operations.check",
                  "outcome": "failed", "reason": "monitor_configuration_or_execution_failed", "notifications_sent": False}
    print(json.dumps(report, separators=(",", ":")))
    return 0 if report["outcome"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
