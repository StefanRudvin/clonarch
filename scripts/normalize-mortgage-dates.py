#!/usr/bin/env python3
"""Owner-approved normalization of misaligned month-end mortgage purchase dates.

Default: read-only preview + in-memory rehearsal.
--apply: writes a mode-0600 consistent SQLite online backup under var/backups/,
ensures additive source_purchase_date/date_locked columns exist, updates the two
Saturday pre-authorized mortgage rows into their settled months (2026-06-01 and
2026-11-01) with date_locked=1, and verifies exact 1-per-month Housing mortgage
distribution across 2026-04..2026-12 and bit-identical non-target records.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]

TARGET_UPDATES: tuple[dict[str, Any], ...] = (
    {
        "id": "5845dc43-70b8-4a3e-bcec-d237e3309a1d",
        "expected_source_date": "2026-05-30",
        "expected_posted_date": "2026-06-01",
        "target_purchase_date": "2026-06-01",
        "amount_minor": -290000,
    },
    {
        "id": "a9af574b-11a6-42c5-92a0-b7b0058a5a10",
        "expected_source_date": "2026-10-31",
        "expected_posted_date": "2026-11-02",
        "target_purchase_date": "2026-11-01",
        "amount_minor": -290000,
    },
)

EXPECTED_MONTHS: tuple[str, ...] = (
    "2026-04",
    "2026-05",
    "2026-06",
    "2026-07",
    "2026-08",
    "2026-09",
    "2026-10",
    "2026-11",
    "2026-12",
)


def default_db_path() -> Path:
    data_dir = Path(os.environ.get("CLONARCH_DATA_DIR", ROOT / "var")).resolve()
    return data_dir / "clonarch.sqlite3"


def get_tx_columns(db: sqlite3.Connection) -> set[str]:
    return {row[1] for row in db.execute("PRAGMA table_info(transactions)")}


def ensure_date_override_columns(db: sqlite3.Connection) -> None:
    cols = get_tx_columns(db)
    if "source_purchase_date" not in cols:
        db.execute("ALTER TABLE transactions ADD COLUMN source_purchase_date DATE")
    if "date_locked" not in cols:
        db.execute("ALTER TABLE transactions ADD COLUMN date_locked BOOLEAN NOT NULL DEFAULT 0")


def inspect_plan(db: sqlite3.Connection) -> dict[str, Any]:
    db.row_factory = sqlite3.Row
    cols = get_tx_columns(db)
    has_src = "source_purchase_date" in cols
    has_lock = "date_locked" in cols

    pending_ids: list[str] = []
    already_applied_ids: list[str] = []
    for spec in TARGET_UPDATES:
        select_cols = [
            "id",
            "amount_minor",
            "currency",
            "purchase_date",
            "posted_date",
            "kind",
            "status",
            "source",
        ]
        if has_src:
            select_cols.append("source_purchase_date")
        if has_lock:
            select_cols.append("date_locked")
        row = db.execute(
            f"SELECT {', '.join(select_cols)} FROM transactions WHERE id = ?",
            (spec["id"],),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"Target mortgage transaction {spec['id']} not found; refusing changes")
        if (
            row["amount_minor"] != spec["amount_minor"]
            or row["currency"] != "USD"
            or row["kind"] != "expense"
            or row["status"] != "posted"
            or row["posted_date"] != spec["expected_posted_date"]
        ):
            raise RuntimeError(
                f"Target mortgage transaction {spec['id']} attributes differ from expected scope; refusing changes"
            )
        src_date = row["source_purchase_date"] if has_src else None
        locked = bool(row["date_locked"]) if has_lock else False
        if row["purchase_date"] == spec["expected_source_date"]:
            pending_ids.append(spec["id"])
        elif (
            row["purchase_date"] == spec["target_purchase_date"]
            and src_date == spec["expected_source_date"]
            and locked
        ):
            already_applied_ids.append(spec["id"])
        else:
            raise RuntimeError(
                f"Target mortgage transaction {spec['id']} has unexpected purchase_date={row['purchase_date']}; refusing changes"
            )

    housing = db.execute("SELECT id FROM categories WHERE name = 'Housing'").fetchone()
    if housing is None:
        raise RuntimeError("Housing category not found; refusing changes")
    housing_id = housing["id"]

    before_by_month = _mortgage_counts_by_month(db, housing_id)
    total_rows, total_minor = db.execute(
        "SELECT COUNT(*), COALESCE(SUM(amount_minor), 0) FROM transactions"
    ).fetchone()

    return {
        "housing_id": housing_id,
        "pending_ids": pending_ids,
        "already_applied_ids": already_applied_ids,
        "before_by_month": before_by_month,
        "total_rows": int(total_rows),
        "total_minor": int(total_minor),
    }


def _mortgage_counts_by_month(db: sqlite3.Connection, housing_id: str) -> dict[str, int]:
    counts = {m: 0 for m in EXPECTED_MONTHS}
    rows = db.execute(
        """
        SELECT substr(purchase_date, 1, 7) AS ym, COUNT(*) AS cnt
        FROM transactions
        WHERE status = 'posted'
          AND kind = 'expense'
          AND category_id = ?
          AND amount_minor = -290000
          AND purchase_date >= '2026-04-01'
          AND purchase_date < '2027-01-01'
        GROUP BY substr(purchase_date, 1, 7)
        ORDER BY ym
        """,
        (housing_id,),
    ).fetchall()
    for row in rows:
        counts[row[0]] = int(row[1])
    return counts


def non_target_fingerprints(db: sqlite3.Connection) -> dict[str, str]:
    """Hash all non-target transactions (projected across stable base columns) and other tables."""
    target_ids = tuple(spec["id"] for spec in TARGET_UPDATES)
    placeholders = ",".join("?" for _ in target_ids)
    tx_cols = (
        "id",
        "account_id",
        "amount_minor",
        "currency",
        "purchase_date",
        "posted_date",
        "description",
        "merchant",
        "kind",
        "category_id",
        "spend_type",
        "event",
        "source",
        "status",
        "rule_locked",
        "rule_reviewed",
    )
    existing_tx_cols = get_tx_columns(db)
    projected = [c for c in tx_cols if c in existing_tx_cols]
    tx_rows = [
        tuple(r)
        for r in db.execute(
            f"SELECT {', '.join(projected)} FROM transactions WHERE id NOT IN ({placeholders}) ORDER BY id",
            target_ids,
        )
    ]
    digests = {
        "transactions_non_target": hashlib.sha256(
            json.dumps(tx_rows, default=str, separators=(",", ":")).encode()
        ).hexdigest()
    }
    tables = [
        r[0]
        for r in db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'transactions' ORDER BY name"
        )
    ]
    for table in tables:
        rows = [tuple(r) for r in db.execute(f'SELECT * FROM "{table}" ORDER BY 1')]
        digests[table] = hashlib.sha256(
            json.dumps(rows, default=str, separators=(",", ":")).encode()
        ).hexdigest()
    return digests


def apply_updates(db: sqlite3.Connection, plan_info: dict[str, Any]) -> int:
    ensure_date_override_columns(db)
    updated = 0
    for spec in TARGET_UPDATES:
        if spec["id"] not in plan_info["pending_ids"]:
            continue
        cur = db.execute(
            """
            UPDATE transactions
            SET source_purchase_date = COALESCE(source_purchase_date, purchase_date),
                purchase_date = ?,
                date_locked = 1
            WHERE id = ? AND purchase_date = ?
            """,
            (spec["target_purchase_date"], spec["id"], spec["expected_source_date"]),
        )
        if cur.rowcount != 1:
            raise RuntimeError(f"Expected 1 updated row for {spec['id']}, got {cur.rowcount}")
        updated += 1

    if db.execute("PRAGMA foreign_key_check").fetchall():
        raise RuntimeError("Foreign-key verification failed")

    total_rows, total_minor = db.execute(
        "SELECT COUNT(*), COALESCE(SUM(amount_minor), 0) FROM transactions"
    ).fetchone()
    if int(total_rows) != plan_info["total_rows"] or int(total_minor) != plan_info["total_minor"]:
        raise RuntimeError("Ledger row count or total minor-unit sum changed unexpectedly")

    after_by_month = _mortgage_counts_by_month(db, plan_info["housing_id"])
    expected_after = {m: 1 for m in EXPECTED_MONTHS}
    if after_by_month != expected_after:
        raise RuntimeError(
            f"Post-update monthly mortgage counts {after_by_month} do not match expected 1-per-month {expected_after}"
        )
    return updated


def create_private_backup(source_db: sqlite3.Connection, db_path: Path) -> Path:
    backup_dir = db_path.parent / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(backup_dir, 0o700)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    backup_path = backup_dir / f"before-mortgage-date-fix-{stamp}.sqlite3"
    fd = os.open(backup_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    with sqlite3.connect(backup_path) as target:
        source_db.backup(target)
        if target.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise RuntimeError("Recovery backup integrity check failed")
    return backup_path


def run(db_path: Path, *, apply: bool = False) -> dict[str, Any]:
    os.umask(0o077)
    resolved = db_path.resolve()
    if not resolved.is_file():
        raise RuntimeError(f"Database not found at {resolved}")

    ro = sqlite3.connect(f"{resolved.as_uri()}?mode=ro", uri=True, timeout=20.0)
    try:
        plan_info = inspect_plan(ro)
        snapshot = sqlite3.connect(":memory:")
        try:
            ro.backup(snapshot)
            snapshot.row_factory = sqlite3.Row
            snapshot.execute("PRAGMA foreign_keys=ON")
            before_fp = non_target_fingerprints(snapshot)
            with snapshot:
                rehearsed = apply_updates(snapshot, plan_info)
                if non_target_fingerprints(snapshot) != before_fp:
                    raise RuntimeError("Non-target records changed during rehearsal")
            if snapshot.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise RuntimeError("Rehearsal integrity check failed")
            after_by_month = _mortgage_counts_by_month(snapshot, plan_info["housing_id"])
        finally:
            snapshot.close()

        if not apply or not plan_info["pending_ids"]:
            return {
                "applied": False,
                "updated": 0,
                "rehearsed": rehearsed,
                "already_applied": len(plan_info["already_applied_ids"]),
                "before_by_month": plan_info["before_by_month"],
                "after_by_month": after_by_month,
                "backup_path": None,
            }

        backup_path = create_private_backup(ro, resolved)
    finally:
        ro.close()

    live = sqlite3.connect(resolved, timeout=20.0)
    live.row_factory = sqlite3.Row
    live.execute("PRAGMA foreign_keys=ON")
    live.execute("PRAGMA busy_timeout=20000")
    try:
        with live:
            live.execute("BEGIN IMMEDIATE")
            live_plan = inspect_plan(live)
            if live_plan["pending_ids"] != plan_info["pending_ids"]:
                raise RuntimeError("Target rows changed between backup and apply; aborting")
            before_live_fp = non_target_fingerprints(live)
            updated = apply_updates(live, live_plan)
            if non_target_fingerprints(live) != before_live_fp:
                raise RuntimeError("Non-target records changed during apply; rolling back")
            final_by_month = _mortgage_counts_by_month(live, live_plan["housing_id"])
        if live.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise RuntimeError("Live database integrity check failed")
    finally:
        live.close()

    return {
        "applied": True,
        "updated": updated,
        "rehearsed": rehearsed,
        "already_applied": len(plan_info["already_applied_ids"]),
        "before_by_month": plan_info["before_by_month"],
        "after_by_month": final_by_month,
        "backup_path": str(backup_path),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=None, help="Path to clonarch.sqlite3")
    parser.add_argument("--apply", action="store_true", help="Backup and apply updates (default: dry-run)")
    parser.add_argument("--dry-run", action="store_true", help="Explicit read-only preview (default)")
    args = parser.parse_args()
    if args.apply and args.dry_run:
        raise RuntimeError("Cannot combine --apply and --dry-run")
    target = args.db if args.db is not None else default_db_path()
    summary = run(target, apply=args.apply)
    print("Monthly $2,900 Housing mortgage counts (before):", json.dumps(summary["before_by_month"]))
    print("Monthly $2,900 Housing mortgage counts (after): ", json.dumps(summary["after_by_month"]))
    if summary["backup_path"]:
        print("Verified private recovery backup:", summary["backup_path"])
    if summary["applied"]:
        print(f"Committed {summary['updated']} mortgage date override(s) with date_locked=1.")
    elif summary["rehearsed"] == 0:
        print("Already normalized (0 pending updates); no database changes needed.")
    else:
        print(f"Dry-run rehearsal passed ({summary['rehearsed']} row(s) would update). No live changes made.")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        msg = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
        print(f"Mortgage normalization stopped: {msg}", file=sys.stderr)
        sys.exit(1)
