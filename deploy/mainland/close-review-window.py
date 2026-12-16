#!/usr/bin/python3
"""Close the fixed Pigeon review instance; never print environment values."""
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile

CONFIG = Path("/etc/pigeon/runtime.env")
CLOSED = {
    "PIGEON_REGISTRATION_ENABLED": "false",
    "PIGEON_IDENTITY_VERIFICATION_ENABLED": "false",
    "PIGEON_GROUPS_ENABLED": "false",
    "PIGEON_REVIEW_IP_ALLOWLIST": "127.0.0.1,::1",
}


def close_configuration(path):
    # The parent directory must be operator-controlled. Refuse a redirected file.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "r", encoding="utf-8") as source:
        metadata = os.fstat(source.fileno())
        if not stat.S_ISREG(metadata.st_mode) or stat.S_IMODE(metadata.st_mode) & 0o077:
            raise ValueError("configuration permissions")
        original = source.read()
    lines = []
    seen = set()
    for line in original.splitlines():
        key = line.split("=", 1)[0].strip()
        if key in CLOSED:
            if key not in seen:
                lines.append(key + "=" + CLOSED[key])
                seen.add(key)
        else:
            lines.append(line)
    lines.extend(key + "=" + value for key, value in CLOSED.items() if key not in seen)
    temporary = None
    try:
        fd, temporary = tempfile.mkstemp(prefix=".review-close-", dir=path.parent)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            os.fchmod(output.fileno(), stat.S_IMODE(metadata.st_mode))
            os.fchown(output.fileno(), metadata.st_uid, metadata.st_gid)
            output.write("\n".join(lines) + "\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        temporary = None
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if temporary is not None:
            os.unlink(temporary)


def verify_closed(health):
    return (isinstance(health, dict) and health.get("status") == "ok"
            and health.get("region") == "mainland" and health.get("mode") == "review"
            and all(health.get(key) is False for key in
                    ("registration_enabled", "identity_verification_enabled", "groups_enabled")))


def main():
    try:
        close_configuration(CONFIG)
        subprocess.run(["/usr/bin/systemctl", "restart", "pigeon.service"],
                       check=True, timeout=45, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        result = subprocess.run(["/usr/bin/curl", "--fail", "--silent", "--max-time", "10",
                                 "--max-filesize", "16384", "--retry", "5", "--retry-delay", "1",
                                 "--retry-connrefused", "--noproxy", "*",
                                 "http://127.0.0.1:18860/healthz"],
                                check=True, timeout=30, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        if len(result.stdout) > 16384 or not verify_closed(json.loads(result.stdout)):
            raise ValueError("closure not verified")
        print('{"action":"review.close","outcome":"verified_closed"}')
        return 0
    except Exception:
        print('{"action":"review.close","outcome":"failed","owner_review_required":true}')
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
