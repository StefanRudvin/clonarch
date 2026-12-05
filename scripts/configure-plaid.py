#!/usr/bin/env python3
"""Securely save the owner's Plaid Trial Production credentials on this VM."""
from __future__ import annotations

import getpass
import json
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SECRET_DIR = ROOT / ".secrets"
CONFIG_PATH = SECRET_DIR / "plaid.json"
KEY_PATH = SECRET_DIR / "plaid-fernet.key"


def _write_private(path: Path, data: bytes) -> None:
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def main() -> None:
    os.umask(0o077)
    try:
        from cryptography.fernet import Fernet
    except ImportError as exc:
        command = ROOT / "backend" / ".venv" / "bin" / "python"
        raise SystemExit(f"Project dependencies were not found in this interpreter. Run: {command} {Path(__file__).resolve()}") from exc
    SECRET_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(SECRET_DIR, 0o700)
    if CONFIG_PATH.exists():
        if input("Plaid credentials already exist. Replace them? Type REPLACE to continue: ").strip() != "REPLACE":
            raise SystemExit("No changes made.")
    print("Enter the Plaid Production keys for your active free Trial plan. Input is not echoed.")
    client_id = getpass.getpass("Plaid client ID: ").strip()
    secret = getpass.getpass("Plaid Production secret: ").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,256}", client_id):
        raise SystemExit("Client ID format was not accepted; no credentials saved.")
    if not re.fullmatch(r"[A-Za-z0-9_-]{16,512}", secret):
        raise SystemExit("Secret format was not accepted; no credentials saved.")
    if input("Confirm these are Production credentials for your Plaid Trial. Type PRODUCTION: ").strip() != "PRODUCTION":
        raise SystemExit("No changes made.")
    if not KEY_PATH.exists():
        _write_private(KEY_PATH, Fernet.generate_key())
    config = {"client_id": client_id, "secret": secret, "environment": "production"}
    _write_private(CONFIG_PATH, (json.dumps(config, separators=(",", ":")) + "\n").encode("utf-8"))
    print("Plaid Production credentials saved locally with mode 0600. Values were not displayed.")
    print("Reload Clonarch in your browser; the running server reads this private config on demand.")


if __name__ == "__main__":
    main()
