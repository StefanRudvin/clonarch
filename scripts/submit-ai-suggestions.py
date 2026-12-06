#!/usr/bin/env python3
"""Helper for scheduled background AI rule-suggestion runs.

Read-only inspection (--list-uncategorized) or CSRF-authenticated proposal
submission (--submit). Never modifies transactions or live rules directly;
all proposals require explicit owner approval in Clonarch's Suggestions tab.
"""
from __future__ import annotations

import argparse
import http.cookiejar
import json
import os
import sqlite3
import sys
import urllib.error
import urllib.request
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DB_PATH = Path(os.environ.get("CLONARCH_DATA_DIR", ROOT / "var")) / "clonarch.sqlite3"
DEFAULT_ORIGIN = os.environ.get("CLONARCH_ORIGIN", "http://192.168.105.10:8787")


def list_uncategorized(days: int) -> None:
    since = (date.today() - timedelta(days=days)).isoformat()
    with sqlite3.connect(f"{DB_PATH.resolve().as_uri()}?mode=ro", uri=True) as db:
        db.row_factory = sqlite3.Row
        categories = [dict(r) for r in db.execute(
            "SELECT id, name FROM categories WHERE archived = 0 ORDER BY name"
        )]
        txs = [dict(r) for r in db.execute(
            """
            SELECT t.id, t.purchase_date, t.amount_minor, t.description, t.merchant
            FROM transactions t
            WHERE t.status = 'posted'
              AND t.kind = 'expense'
              AND t.category_id IS NULL
              AND t.purchase_date >= ?
            ORDER BY t.purchase_date DESC, t.id
            """,
            (since,),
        )]
        existing_rules = [r["pattern"] for r in db.execute(
            "SELECT pattern FROM rules WHERE enabled = 1"
        )]
        try:
            seen_suggestions = [dict(r) for r in db.execute(
                "SELECT pattern, status FROM ai_rule_suggestions WHERE status IN ('pending', 'dismissed')"
            )]
        except sqlite3.OperationalError:
            seen_suggestions = []
    print(json.dumps({
        "since": since,
        "categories": categories,
        "uncategorized_expenses": txs,
        "existing_rule_count": len(existing_rules),
        "pending_or_dismissed_suggestions": seen_suggestions,
    }, indent=2))


def submit_proposals(source: str, base_url: str) -> int:
    raw = sys.stdin.read() if source == "-" else Path(source).read_text(encoding="utf-8")
    proposals = json.loads(raw)
    if not isinstance(proposals, list):
        raise SystemExit("Input JSON must be a list of suggestion objects")

    cj = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    base = base_url.rstrip("/")

    def request_json(method: str, path: str, body=None, csrf: str | None = None):
        headers = {}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if method in ("POST", "PUT", "PATCH", "DELETE"):
            headers["Origin"] = base
            if csrf:
                headers["X-CSRF-Token"] = csrf
        req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
        with opener.open(req, timeout=20) as resp:
            return resp.status, dict(resp.headers), json.loads(resp.read().decode("utf-8"))

    _, headers, _ = request_json("GET", "/api/v1/context")
    csrf = headers.get("X-CSRF-Token") or headers.get("x-csrf-token")
    if not csrf:
        raise SystemExit("Failed to obtain CSRF token from Clonarch")

    _, _, cats_resp = request_json("GET", "/api/v1/categories")
    cats_by_name = {c["name"].casefold(): c["id"] for c in cats_resp["data"]}
    cats_by_id = {c["id"] for c in cats_resp["data"]}

    submitted = skipped = failed = 0
    for item in proposals:
        cat_id = item.get("category_id")
        if cat_id is None and item.get("category"):
            cat_id = cats_by_name.get(str(item["category"]).casefold())
            if not cat_id:
                print(f"ERROR unknown category {item.get('category')!r} for {item.get('name')!r}", file=sys.stderr)
                failed += 1
                continue
        elif cat_id is not None and cat_id not in cats_by_id:
            print(f"ERROR unknown category_id {cat_id!r} for {item.get('name')!r}", file=sys.stderr)
            failed += 1
            continue

        payload = {
            "name": item["name"],
            "pattern": item["pattern"],
            "category_id": cat_id,
            "spend_type": item.get("spend_type", "regular"),
            "kind": item.get("kind"),
            "rationale": item.get("rationale", ""),
            "confidence": item.get("confidence", "high"),
            "sample_transaction_ids": item.get("sample_transaction_ids", []),
            "source_model": item.get("source_model"),
        }
        try:
            request_json("POST", "/api/v1/ai-suggestions", payload, csrf=csrf)
            submitted += 1
        except urllib.error.HTTPError as exc:
            if exc.code == 409:
                skipped += 1
            else:
                failed += 1
                detail = exc.read(4096).decode("utf-8", errors="replace")
                print(f"ERROR {exc.code} for {item.get('name')!r}: {detail}", file=sys.stderr)

    print(json.dumps({"submitted": submitted, "skipped_duplicate": skipped, "failed": failed}))
    return 1 if failed else 0


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--list-uncategorized", action="store_true", help="Print uncategorized expenses as JSON")
    group.add_argument("--submit", metavar="FILE", help="Submit JSON proposals file (or '-' for stdin)")
    parser.add_argument("--days", type=int, default=90, help="Lookback days for --list-uncategorized (default: 90)")
    parser.add_argument("--url", default=DEFAULT_ORIGIN, help=f"Clonarch base URL (default: {DEFAULT_ORIGIN})")
    args = parser.parse_args()
    if args.list_uncategorized:
        list_uncategorized(max(1, args.days))
    else:
        raise SystemExit(submit_proposals(args.submit, args.url))


if __name__ == "__main__":
    main()
