#!/usr/bin/env python3
"""Read-only local stdio MCP server for Clonarch spending & budgeting analysis.

Connects to Clonarch's local SQLite ledger in strictly read-only mode (?mode=ro +
PRAGMA query_only=ON), never reads encrypted Plaid access tokens or .secrets/, and
performs all monetary aggregation in exact integer minor units (USD cents).
"""
from __future__ import annotations

import argparse
import calendar
import json
import os
import re
import sqlite3
import sys
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from typing import Any, BinaryIO
from zoneinfo import ZoneInfo

import re2

ROOT = Path(__file__).resolve().parents[1]
SERVER_NAME = "clonarch"
SERVER_VERSION = "0.1.0"
SUPPORTED_PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
DEFAULT_PROTOCOL_VERSION = "2025-03-26"
MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
DATE_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$")

SERVER_INSTRUCTIONS = (
    "Read-only Clonarch household spending and budgeting analyst tools. "
    "All amounts are USD with exact formatted dollar strings and integer minor units (cents). "
    "Clonarch domain rules: (1) 'regular' vs 'exceptional' spending are tracked separately so "
    "holidays, travel, or major repairs do not distort normal monthly run-rate; (2) 'actual' "
    "basis counts full purchases in their purchase month, while 'normalized' (smoothed) basis "
    "replaces allocated annual/multi-month bills with exact-cent monthly shares across their "
    "allocation window; (3) income and interest use posted_date (with purchase_date fallback), "
    "while expenses, refunds, and transfers use purchase_date; (4) credit-card payments, "
    "transfers, interest, and pending/removed/deleted rows never enter settled spending or "
    "income totals; (5) income minus normalized spending is an analytical run-rate comparison, "
    "not actual bank surplus."
)

POS_PREFIX_RE = re.compile(
    r"^(?:tst\*\s*|sq\s*\*\s*|sp\s*\*\s*|dd\s*\*\s*|uber\s*\*\s*|paypal\s*\*\s*|google\s*\*\s*|amzn\s+mktp\s+us\*?)",
    re.IGNORECASE,
)


class ToolInputError(ValueError):
    """Raised when tool arguments fail validation."""


def get_timezone() -> ZoneInfo:
    tz_name = os.environ.get("CLONARCH_TIMEZONE", "America/New_York")
    return ZoneInfo(tz_name)


def household_today() -> date:
    return datetime.now(get_timezone()).date()


def get_db_path() -> Path:
    data_dir = Path(os.environ.get("CLONARCH_DATA_DIR", ROOT / "var")).resolve()
    return data_dir / "clonarch.sqlite3"


def open_readonly_db(db_path: Path | None = None) -> sqlite3.Connection:
    target = (db_path or get_db_path()).resolve()
    if not target.is_file():
        raise ToolInputError(f"Clonarch database not found at {target}")
    conn = sqlite3.connect(f"{target.as_uri()}?mode=ro", uri=True, timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    conn.execute("PRAGMA busy_timeout = 10000")
    conn.execute("BEGIN")
    return conn


def table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
        (name,),
    ).fetchone()
    return row is not None


def compile_re2(pattern: str):
    if len(pattern) > 512:
        raise ToolInputError("Regex pattern exceeds 512 characters")
    options = re2.Options()
    options.case_sensitive = False
    options.log_errors = False
    options.max_mem = 2 * 1024 * 1024
    try:
        return re2.compile(pattern, options=options)
    except Exception as exc:
        raise ToolInputError("Invalid or unsupported RE2 regex (lookaround/backreferences unsupported)") from exc


def validate_month(value: str | None, *, default: str | None = None, field: str = "month") -> str:
    if value is None or str(value).strip() == "":
        if default is not None:
            return default
        raise ToolInputError(f"{field} is required (YYYY-MM)")
    text = str(value).strip()
    if not MONTH_RE.fullmatch(text) or text.startswith("0000"):
        raise ToolInputError(f"{field} must be YYYY-MM with a positive year")
    return text


def validate_iso_date(value: str | None, *, field: str) -> str | None:
    if value is None or str(value).strip() == "":
        return None
    text = str(value).strip()
    if not DATE_RE.fullmatch(text):
        raise ToolInputError(f"{field} must be YYYY-MM-DD")
    try:
        date.fromisoformat(text)
    except ValueError as exc:
        raise ToolInputError(f"{field} is not a valid calendar date") from exc
    return text


def validate_int(value: Any, *, field: str, minimum: int, maximum: int, default: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        try:
            if isinstance(value, str) and value.strip().lstrip("-").isdigit():
                value = int(value.strip())
            else:
                raise ToolInputError(f"{field} must be an integer between {minimum} and {maximum}")
        except ValueError as exc:
            raise ToolInputError(f"{field} must be an integer between {minimum} and {maximum}") from exc
    if not minimum <= value <= maximum:
        raise ToolInputError(f"{field} must be between {minimum} and {maximum}")
    return value


def parse_usd_to_minor(value: Any, *, field: str) -> int | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if isinstance(value, bool):
        raise ToolInputError(f"{field} must be a non-negative USD amount")
    cleaned = str(value).strip().replace("$", "").replace(",", "")
    try:
        dec = Decimal(cleaned)
    except InvalidOperation as exc:
        raise ToolInputError(f"{field} must be a valid decimal USD amount") from exc
    if not dec.is_finite() or dec < 0:
        raise ToolInputError(f"{field} must be a non-negative USD amount")
    cents = (dec * Decimal(100)).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    return int(cents)


def month_index(month: str) -> int:
    year, m = map(int, month.split("-"))
    return year * 12 + m - 1


def month_name(index: int) -> str:
    return f"{index // 12:04d}-{index % 12 + 1:02d}"


def allocate(amount_minor: int, months: int) -> list[int]:
    quotient, remainder = divmod(abs(amount_minor), months)
    sign = -1 if amount_minor < 0 else 1
    return [sign * (quotient + (i < remainder)) for i in range(months)]


def format_usd(minor: int, *, signed: bool = False) -> str:
    abs_val = abs(minor)
    dollars, cents = divmod(abs_val, 100)
    body = f"${dollars:,}.{cents:02d}"
    if minor < 0:
        return f"-{body}"
    if signed and minor > 0:
        return f"+{body}"
    return body


def minor_and_usd(minor: int, *, signed: bool = False) -> dict[str, Any]:
    return {"minor": minor, "usd": format_usd(minor, signed=signed)}


def pct_str(numerator: int, denominator: int, *, signed: bool = False) -> str | None:
    if denominator <= 0:
        return None
    pct = (Decimal(numerator) * Decimal(100) / Decimal(denominator)).quantize(
        Decimal("0.1"), rounding=ROUND_HALF_UP
    )
    prefix = "+" if signed and pct > 0 else ""
    return f"{prefix}{pct}%"


def mean_minor(values: list[int]) -> int:
    if not values:
        return 0
    avg = (Decimal(sum(values)) / Decimal(len(values))).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    return int(avg)


def median_minor(values: list[int]) -> int:
    if not values:
        return 0
    ordered = sorted(values)
    mid = len(ordered) // 2
    if len(ordered) % 2 == 1:
        return ordered[mid]
    avg = (Decimal(ordered[mid - 1] + ordered[mid]) / Decimal(2)).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    return int(avg)


def effective_tx_month(kind: str, purchase_date: str, posted_date: str | None) -> str:
    basis_date = (posted_date or purchase_date) if kind in {"income", "interest"} else purchase_date
    return basis_date[:7]


def normalize_merchant_key(description: str, merchant: str | None, *, kind: str | None = None) -> tuple[str, str]:
    """Return (group_key, display_label) grouping store-numbered charges and returns cleanly."""
    clean_merchant = (merchant or "").strip()
    clean_desc = " ".join(description.strip().split())
    if clean_merchant and clean_merchant.casefold() != clean_desc.casefold():
        raw = clean_merchant
    else:
        raw = clean_desc
    stripped = POS_PREFIX_RE.sub("", raw).strip()
    # Remove store numbers (#1234), trailing reference codes, and long digit runs.
    key_text = re.sub(r"#\s*\d+\b", " ", stripped)
    key_text = re.sub(r"\b\d{3,}\b", " ", key_text)
    key_text = " ".join(key_text.split()).strip(" -*/_.,")
    if kind == "refund":
        key_text = re.sub(r"\s+(?:return|refund|credit|reversal)$", "", key_text, flags=re.IGNORECASE)
    key_text = re.sub(r"\s+\d{1,2}$", "", key_text)
    key_text = " ".join(key_text.split()).strip(" -*/_.,")
    if len(key_text) < 2:
        key_text = " ".join(raw.split())
    display = clean_merchant if (clean_merchant and clean_merchant.casefold() != clean_desc.casefold()) else key_text
    return key_text.casefold(), display


def load_posted_dataset(conn: sqlite3.Connection) -> tuple[
    list[sqlite3.Row],
    dict[str, dict[str, str]],
    dict[str, str],
    dict[str, dict[str, str]],
]:
    accounts = {
        r["id"]: {"name": r["name"], "owner": r["owner"], "kind": r["kind"]}
        for r in conn.execute("SELECT id, name, owner, kind FROM accounts")
    }
    categories = {
        r["id"]: r["name"]
        for r in conn.execute("SELECT id, name FROM categories")
    }
    allocations: dict[str, dict[str, str]] = {}
    if table_exists(conn, "allocations"):
        allocations = {
            r["transaction_id"]: {
                "start_month": r["start_month"],
                "end_month_exclusive": r["end_month_exclusive"],
            }
            for r in conn.execute("SELECT transaction_id, start_month, end_month_exclusive FROM allocations")
        }
    rows = conn.execute(
        """
        SELECT id, account_id, amount_minor, currency, purchase_date, posted_date,
               description, merchant, kind, category_id, spend_type, event, source
        FROM transactions
        WHERE status = 'posted'
        ORDER BY purchase_date DESC, id ASC
        """
    ).fetchall()
    return rows, accounts, categories, allocations


def resolve_category_filter(conn: sqlite3.Connection, category_arg: str | None) -> tuple[str | None, str | None]:
    """Return (filter_mode, category_id) where filter_mode is None, 'uncategorized', or 'id'."""
    if category_arg is None or not str(category_arg).strip():
        return None, None
    raw = str(category_arg).strip()
    if raw.casefold() == "uncategorized":
        return "uncategorized", None
    rows = conn.execute("SELECT id, name FROM categories").fetchall()
    for r in rows:
        if r["id"] == raw or r["name"].casefold() == raw.casefold():
            return "id", r["id"]
    available = ", ".join(sorted(r["name"] for r in rows))
    raise ToolInputError(f"Unknown category {raw!r}. Available categories: {available}, Uncategorized")


def serialize_tx_item(
    row: sqlite3.Row,
    accounts: dict[str, dict[str, str]],
    categories: dict[str, str],
    allocations: dict[str, dict[str, str]],
    *,
    contribution_minor: int | None = None,
) -> dict[str, Any]:
    acc = accounts.get(row["account_id"], {"name": "Unknown", "owner": "", "kind": ""})
    cat_name = categories.get(row["category_id"], "Uncategorized") if row["category_id"] else "Uncategorized"
    alloc = allocations.get(row["id"])
    item: dict[str, Any] = {
        "id": row["id"],
        "purchase_date": row["purchase_date"],
        "posted_date": row["posted_date"],
        "amount_minor": row["amount_minor"],
        "amount_usd": format_usd(row["amount_minor"], signed=True),
        "kind": row["kind"],
        "spend_type": row["spend_type"],
        "category_id": row["category_id"] or "uncategorized",
        "category": cat_name,
        "description": row["description"],
        "merchant": row["merchant"],
        "account_id": row["account_id"],
        "account_name": acc["name"],
        "source": row["source"],
        "event": row["event"],
        "allocation": alloc,
    }
    if contribution_minor is not None:
        item["contribution_minor"] = contribution_minor
        item["contribution_usd"] = format_usd(contribution_minor)
    return item


def compute_monthly_aggregates(
    rows: list[sqlite3.Row],
    categories: dict[str, str],
    allocations: dict[str, dict[str, str]],
    start_idx: int,
    stop_idx: int,
) -> dict[str, Any]:
    """Compute exact actual and normalized monthly + category buckets over [start_idx, stop_idx)."""
    months = [month_name(i) for i in range(start_idx, stop_idx)]
    n_months = stop_idx - start_idx

    def blank_month(m: str) -> dict[str, Any]:
        return {
            "month": m,
            "actual_record_count": 0,
            "normalized_record_count": 0,
            "income_minor": 0,
            "interest_minor": 0,
            "transfer_in_minor": 0,
            "transfer_out_minor": 0,
            "actual_regular_minor": 0,
            "actual_exceptional_minor": 0,
            "normalized_regular_minor": 0,
            "normalized_exceptional_minor": 0,
        }

    month_buckets = [blank_month(m) for m in months]
    # category_key -> {"actual_regular": [..], "actual_exceptional": [..], "norm_regular": [..], "norm_exceptional": [..], "actual_count": [..], "norm_count": [..]}
    cat_series: dict[str, dict[str, list[int]]] = {}

    def get_cat(cat_key: str) -> dict[str, list[int]]:
        entry = cat_series.get(cat_key)
        if entry is None:
            entry = {
                "actual_regular": [0] * n_months,
                "actual_exceptional": [0] * n_months,
                "norm_regular": [0] * n_months,
                "norm_exceptional": [0] * n_months,
                "actual_count": [0] * n_months,
                "norm_count": [0] * n_months,
            }
            cat_series[cat_key] = entry
        return entry

    for row in rows:
        kind = row["kind"]
        eff_month = effective_tx_month(kind, row["purchase_date"], row["posted_date"])
        idx = month_index(eff_month)
        amount_minor: int = row["amount_minor"]
        cat_key = row["category_id"] or "uncategorized"
        spend_type = row["spend_type"]

        if start_idx <= idx < stop_idx:
            pos = idx - start_idx
            mb = month_buckets[pos]
            if kind in {"expense", "refund"}:
                contrib = -amount_minor
                mb["actual_record_count"] += 1
                if spend_type == "exceptional":
                    mb["actual_exceptional_minor"] += contrib
                    get_cat(cat_key)["actual_exceptional"][pos] += contrib
                else:
                    mb["actual_regular_minor"] += contrib
                    get_cat(cat_key)["actual_regular"][pos] += contrib
                get_cat(cat_key)["actual_count"][pos] += 1
            elif kind == "income":
                mb["income_minor"] += amount_minor
                mb["actual_record_count"] += 1
                mb["normalized_record_count"] += 1
            elif kind == "interest":
                mb["interest_minor"] += amount_minor
                mb["actual_record_count"] += 1
                mb["normalized_record_count"] += 1
            elif kind == "transfer":
                if amount_minor >= 0:
                    mb["transfer_in_minor"] += amount_minor
                else:
                    mb["transfer_out_minor"] += abs(amount_minor)
                mb["actual_record_count"] += 1
                mb["normalized_record_count"] += 1

        if kind in {"expense", "refund"}:
            contrib = -amount_minor
            alloc = allocations.get(row["id"])
            if alloc:
                a_start = month_index(alloc["start_month"])
                a_stop = month_index(alloc["end_month_exclusive"])
                shares = allocate(contrib, a_stop - a_start)
                norm_Contribs = [(a_start + i, share) for i, share in enumerate(shares)]
            else:
                norm_Contribs = [(idx, contrib)]

            for target_idx, share in norm_Contribs:
                if start_idx <= target_idx < stop_idx:
                    pos = target_idx - start_idx
                    mb = month_buckets[pos]
                    mb["normalized_record_count"] += 1
                    if spend_type == "exceptional":
                        mb["normalized_exceptional_minor"] += share
                        get_cat(cat_key)["norm_exceptional"][pos] += share
                    else:
                        mb["normalized_regular_minor"] += share
                        get_cat(cat_key)["norm_regular"][pos] += share
                    get_cat(cat_key)["norm_count"][pos] += 1

    return {
        "months": months,
        "month_buckets": month_buckets,
        "cat_series": cat_series,
        "category_names": {k: categories.get(k, "Uncategorized") for k in cat_series},
    }


def tool_spending_summary(conn: sqlite3.Connection, args: dict[str, Any]) -> dict[str, Any]:
    today = household_today()
    current_month = today.strftime("%Y-%m")
    target_month = validate_month(args.get("month"), default=current_month, field="month")
    basis = str(args.get("basis") or "both").strip().lower()
    if basis not in {"actual", "normalized", "both"}:
        raise ToolInputError("basis must be 'actual', 'normalized', or 'both'")
    baseline_months = validate_int(
        args.get("baseline_months"), field="baseline_months", minimum=1, maximum=24, default=6
    )

    target_idx = month_index(target_month)
    start_idx = max(12, target_idx - baseline_months)
    stop_idx = target_idx + 1

    rows, _, categories, allocations = load_posted_dataset(conn)
    agg = compute_monthly_aggregates(rows, categories, allocations, start_idx, stop_idx)
    month_buckets = agg["month_buckets"]
    target_pos = len(month_buckets) - 1
    tb = month_buckets[target_pos]
    prior_buckets = month_buckets[:target_pos]

    primary = "normalized" if basis in {"normalized", "both"} else "actual"
    active_prior = [
        b for b in prior_buckets
        if (b["normalized_record_count"] if primary == "normalized" else b["actual_record_count"]) > 0
    ]

    actual_total = tb["actual_regular_minor"] + tb["actual_exceptional_minor"]
    norm_total = tb["normalized_regular_minor"] + tb["normalized_exceptional_minor"]
    income_minor = tb["income_minor"]

    def bucket_reg(b: dict[str, Any]) -> int:
        return b["normalized_regular_minor"] if primary == "normalized" else b["actual_regular_minor"]

    def bucket_tot(b: dict[str, Any]) -> int:
        if primary == "normalized":
            return b["normalized_regular_minor"] + b["normalized_exceptional_minor"]
        return b["actual_regular_minor"] + b["actual_exceptional_minor"]

    target_reg = bucket_reg(tb)
    target_tot = bucket_tot(tb)
    prior_regs = [bucket_reg(b) for b in active_prior]
    prior_tots = [bucket_tot(b) for b in active_prior]
    avg_reg = mean_minor(prior_regs)
    med_reg = median_minor(prior_regs)
    avg_tot = mean_minor(prior_tots)
    med_tot = median_minor(prior_tots)

    # Build category breakdown for target month with trailing active-month comparison.
    active_prior_positions = [
        i for i, b in enumerate(prior_buckets)
        if (b["normalized_record_count"] if primary == "normalized" else b["actual_record_count"]) > 0
    ]
    category_rows: list[dict[str, Any]] = []
    for cat_key, series in agg["cat_series"].items():
        act_reg = series["actual_regular"][target_pos]
        act_exc = series["actual_exceptional"][target_pos]
        act_cat = act_reg + act_exc
        nrm_reg = series["norm_regular"][target_pos]
        nrm_exc = series["norm_exceptional"][target_pos]
        nrm_cat = nrm_reg + nrm_exc
        prior_vals = [
            (series["norm_regular"][i] + series["norm_exceptional"][i])
            if primary == "normalized"
            else (series["actual_regular"][i] + series["actual_exceptional"][i])
            for i in active_prior_positions
        ]
        if act_cat == 0 and nrm_cat == 0 and not any(v != 0 for v in prior_vals):
            continue
        prim_cat = nrm_cat if primary == "normalized" else act_cat
        prim_reg = nrm_reg if primary == "normalized" else act_reg
        prim_exc = nrm_exc if primary == "normalized" else act_exc
        cat_avg = mean_minor(prior_vals)
        cat_med = median_minor(prior_vals)
        delta_avg = prim_cat - cat_avg
        tx_count = series["norm_count"][target_pos] if primary == "normalized" else series["actual_count"][target_pos]

        entry: dict[str, Any] = {
            "category_id": cat_key,
            "category": agg["category_names"].get(cat_key, "Uncategorized"),
            "share_of_spending_pct": pct_str(prim_cat, target_tot) if prim_cat > 0 and target_tot > 0 else "0.0%",
            "regular_usd": format_usd(prim_reg),
            "exceptional_usd": format_usd(prim_exc),
            "transaction_count": tx_count,
            "trailing_avg_minor": cat_avg,
            "trailing_avg_usd": format_usd(cat_avg),
            "trailing_median_usd": format_usd(cat_med),
            "delta_vs_avg_minor": delta_avg,
            "delta_vs_avg_usd": format_usd(delta_avg, signed=True),
            "delta_vs_avg_pct": pct_str(delta_avg, cat_avg, signed=True),
        }
        if basis in {"actual", "both"}:
            entry["actual_minor"] = act_cat
            entry["actual_usd"] = format_usd(act_cat)
        if basis in {"normalized", "both"}:
            entry["normalized_minor"] = nrm_cat
            entry["normalized_usd"] = format_usd(nrm_cat)
        category_rows.append(entry)

    category_rows.sort(
        key=lambda item: -(item.get("normalized_minor", item.get("actual_minor", 0))),
    )

    year_num, month_num = map(int, target_month.split("-"))
    days_in_month = calendar.monthrange(year_num, month_num)[1]
    is_current = target_month == current_month
    is_future = target_month > current_month

    warnings: list[str] = []
    if is_current:
        warnings.append(
            f"{target_month} is still in progress ({today.day} of {days_in_month} days elapsed in Eastern time); "
            "month-to-date totals will normally sit below full-month averages until month-end."
        )
    elif is_future:
        warnings.append(f"{target_month} is in the future; only allocated shares from prior purchases may appear.")
    if len(active_prior) < len(prior_buckets):
        empty_months = [b["month"] for b in prior_buckets if b not in active_prior]
        warnings.append(
            f"Excluded {len(empty_months)} zero-activity month(s) ({', '.join(empty_months)}) from trailing "
            "averages so unrecorded pre-history months do not artificially depress your baseline."
        )
    uncat_row = next((c for c in category_rows if c["category_id"] == "uncategorized"), None)
    if uncat_row:
        uncat_minor = uncat_row.get("normalized_minor", uncat_row.get("actual_minor", 0))
        if uncat_minor > 0:
            warnings.append(
                f"Uncategorized spending in {target_month} is {format_usd(uncat_minor)} "
                f"({uncat_row['transaction_count']} posted record(s)); categorizing these may shift category totals."
            )

    totals_out: dict[str, Any] = {}
    if basis in {"actual", "both"}:
        totals_out["actual"] = {
            "regular": minor_and_usd(tb["actual_regular_minor"]),
            "exceptional": minor_and_usd(tb["actual_exceptional_minor"]),
            "total_spending": minor_and_usd(actual_total),
            "income": minor_and_usd(income_minor),
            "recorded_surplus": minor_and_usd(income_minor - actual_total, signed=True),
            "excluded_interest": minor_and_usd(tb["interest_minor"]),
            "excluded_transfers_in": minor_and_usd(tb["transfer_in_minor"]),
            "excluded_transfers_out": minor_and_usd(tb["transfer_out_minor"]),
        }
    if basis in {"normalized", "both"}:
        totals_out["normalized"] = {
            "regular": minor_and_usd(tb["normalized_regular_minor"]),
            "exceptional": minor_and_usd(tb["normalized_exceptional_minor"]),
            "total_spending": minor_and_usd(norm_total),
            "income": minor_and_usd(income_minor),
            "income_minus_normalized_spending": minor_and_usd(income_minor - norm_total, signed=True),
            "note": "Income minus normalized spending reflects smoothed annual-bill run-rate, not actual bank surplus.",
        }

    monthly_trend = []
    for b in month_buckets:
        b_act = b["actual_regular_minor"] + b["actual_exceptional_minor"]
        b_nrm = b["normalized_regular_minor"] + b["normalized_exceptional_minor"]
        point: dict[str, Any] = {
            "month": b["month"],
            "income_usd": format_usd(b["income_minor"]),
            "income_minor": b["income_minor"],
        }
        if basis in {"actual", "both"}:
            point["actual_regular_usd"] = format_usd(b["actual_regular_minor"])
            point["actual_exceptional_usd"] = format_usd(b["actual_exceptional_minor"])
            point["actual_total_spending_usd"] = format_usd(b_act)
            point["actual_total_spending_minor"] = b_act
        if basis in {"normalized", "both"}:
            point["normalized_regular_usd"] = format_usd(b["normalized_regular_minor"])
            point["normalized_exceptional_usd"] = format_usd(b["normalized_exceptional_minor"])
            point["normalized_total_spending_usd"] = format_usd(b_nrm)
            point["normalized_total_spending_minor"] = b_nrm
        monthly_trend.append(point)

    return {
        "month": target_month,
        "currency": "USD",
        "timezone": str(get_timezone()),
        "as_of_date": today.isoformat(),
        "is_current_month": is_current,
        "days_elapsed_in_month": today.day if is_current else (0 if is_future else days_in_month),
        "days_in_month": days_in_month,
        "primary_comparison_basis": primary,
        "totals": totals_out,
        "baseline_comparison": {
            "basis": primary,
            "requested_prior_months": len(prior_buckets),
            "active_prior_months_used": [b["month"] for b in active_prior],
            "regular_spending": {
                "target": minor_and_usd(target_reg),
                "trailing_avg": minor_and_usd(avg_reg),
                "trailing_median": minor_and_usd(med_reg),
                "delta_vs_avg": minor_and_usd(target_reg - avg_reg, signed=True),
                "delta_vs_avg_pct": pct_str(target_reg - avg_reg, avg_reg, signed=True),
            },
            "total_spending": {
                "target": minor_and_usd(target_tot),
                "trailing_avg": minor_and_usd(avg_tot),
                "trailing_median": minor_and_usd(med_tot),
                "delta_vs_avg": minor_and_usd(target_tot - avg_tot, signed=True),
                "delta_vs_avg_pct": pct_str(target_tot - avg_tot, avg_tot, signed=True),
            },
        },
        "by_category": category_rows,
        "monthly_trend": monthly_trend,
        "warnings": warnings,
    }


def collect_month_expense_contributions(
    rows: list[sqlite3.Row],
    allocations: dict[str, dict[str, str]],
    target_idx: int,
    *,
    basis: str,
) -> list[tuple[sqlite3.Row, int]]:
    """Return posted (row, contribution_minor) contributing to target_idx in selected basis."""
    target_month = month_name(target_idx)
    items: list[tuple[sqlite3.Row, int]] = []
    for row in rows:
        if row["kind"] not in {"expense", "refund"}:
            continue
        contrib = -row["amount_minor"]
        alloc = allocations.get(row["id"])
        if basis == "normalized" and alloc:
            a_start = month_index(alloc["start_month"])
            a_stop = month_index(alloc["end_month_exclusive"])
            if not a_start <= target_idx < a_stop:
                continue
            contrib = allocate(contrib, a_stop - a_start)[target_idx - a_start]
        elif row["purchase_date"][:7] != target_month:
            continue
        items.append((row, contrib))
    return items


def tool_find_outliers(conn: sqlite3.Connection, args: dict[str, Any]) -> dict[str, Any]:
    today = household_today()
    target_month = validate_month(args.get("month"), default=today.strftime("%Y-%m"), field="month")
    basis = str(args.get("basis") or "normalized").strip().lower()
    if basis not in {"actual", "normalized"}:
        raise ToolInputError("basis must be 'normalized' or 'actual'")
    baseline_months = validate_int(
        args.get("baseline_months"), field="baseline_months", minimum=1, maximum=24, default=6
    )
    top_n = validate_int(args.get("top_n"), field="top_n", minimum=1, maximum=50, default=10)
    include_exceptional = bool(args.get("include_exceptional", True))

    target_idx = month_index(target_month)
    start_idx = max(12, target_idx - baseline_months)
    stop_idx = target_idx + 1

    rows, accounts, categories, allocations = load_posted_dataset(conn)
    agg = compute_monthly_aggregates(rows, categories, allocations, start_idx, stop_idx)
    month_buckets = agg["month_buckets"]
    target_pos = len(month_buckets) - 1
    prior_buckets = month_buckets[:target_pos]
    active_prior_positions = [
        i for i, b in enumerate(prior_buckets)
        if (b["normalized_record_count"] if basis == "normalized" else b["actual_record_count"]) > 0
    ]
    active_prior_months = [prior_buckets[i]["month"] for i in active_prior_positions]

    target_contribs = collect_month_expense_contributions(rows, allocations, target_idx, basis=basis)

    # Historical per-category individual expense sizes across baseline window for typical ticket median,
    # and apples-to-apples prior merchant net contributions in the same basis.
    prior_month_set = set(active_prior_months)
    cat_ticket_sizes: dict[str, list[int]] = {}
    for row in rows:
        if row["kind"] != "expense":
            continue
        tx_month = row["purchase_date"][:7]
        if tx_month in prior_month_set:
            if not include_exceptional and row["spend_type"] != "regular":
                continue
            cat_key = row["category_id"] or "uncategorized"
            cat_ticket_sizes.setdefault(cat_key, []).append(-row["amount_minor"])

    prior_merchants: dict[str, dict[str, Any]] = {}
    for pos in active_prior_positions:
        m_idx = start_idx + pos
        m_name = month_name(m_idx)
        for r, c in collect_month_expense_contributions(rows, allocations, m_idx, basis=basis):
            if not include_exceptional and r["spend_type"] != "regular":
                continue
            m_key, m_label = normalize_merchant_key(r["description"], r["merchant"], kind=r["kind"])
            m_entry = prior_merchants.setdefault(
                m_key, {"label": m_label, "total_minor": 0, "months": set(), "count": 0}
            )
            m_entry["total_minor"] += c
            m_entry["months"].add(m_name)
            m_entry["count"] += 1

    # 1. Category spikes vs trailing active-month baseline.
    category_spikes: list[dict[str, Any]] = []
    for cat_key, series in agg["cat_series"].items():
        if basis == "normalized":
            target_val = series["norm_regular"][target_pos] + (
                series["norm_exceptional"][target_pos] if include_exceptional else 0
            )
            prior_vals = [
                series["norm_regular"][i] + (series["norm_exceptional"][i] if include_exceptional else 0)
                for i in active_prior_positions
            ]
        else:
            target_val = series["actual_regular"][target_pos] + (
                series["actual_exceptional"][target_pos] if include_exceptional else 0
            )
            prior_vals = [
                series["actual_regular"][i] + (series["actual_exceptional"][i] if include_exceptional else 0)
                for i in active_prior_positions
            ]
        avg_val = mean_minor(prior_vals)
        med_val = median_minor(prior_vals)
        delta = target_val - avg_val
        # Flag meaningful positive spikes (>= $25.00 over trailing average and > 15% jump, or new category >= $50).
        is_spike = (avg_val > 0 and delta >= 2500 and delta * 100 >= avg_val * 15) or (
            avg_val == 0 and prior_vals and target_val >= 5000
        )
        if not is_spike:
            continue
        drivers = [
            (r, c)
            for r, c in target_contribs
            if (r["category_id"] or "uncategorized") == cat_key
            and c > 0
            and (include_exceptional or r["spend_type"] == "regular")
        ]
        drivers.sort(key=lambda pair: -pair[1])
        category_spikes.append({
            "category_id": cat_key,
            "category": agg["category_names"].get(cat_key, "Uncategorized"),
            "month_spending": minor_and_usd(target_val),
            "trailing_avg": minor_and_usd(avg_val),
            "trailing_median": minor_and_usd(med_val),
            "delta_vs_avg": minor_and_usd(delta, signed=True),
            "delta_vs_avg_pct": pct_str(delta, avg_val, signed=True) if avg_val > 0 else "new_category_spend",
            "top_drivers": [
                serialize_tx_item(r, accounts, categories, allocations, contribution_minor=c)
                for r, c in drivers[:3]
            ],
        })
    category_spikes.sort(key=lambda item: -item["delta_vs_avg"]["minor"])

    # 2. Largest individual regular expenses (and comparison vs category median ticket).
    regular_expenses = [(r, c) for r, c in target_contribs if r["spend_type"] == "regular" and c > 0]
    regular_expenses.sort(key=lambda pair: -pair[1])
    largest_regular: list[dict[str, Any]] = []
    for r, c in regular_expenses[:top_n]:
        cat_key = r["category_id"] or "uncategorized"
        cat_med_ticket = median_minor(cat_ticket_sizes.get(cat_key, []))
        item = serialize_tx_item(r, accounts, categories, allocations, contribution_minor=c)
        item["category_typical_ticket_usd"] = format_usd(cat_med_ticket) if cat_med_ticket > 0 else None
        reasons: list[str] = []
        if cat_med_ticket > 0 and c >= max(5000, cat_med_ticket * 2):
            ratio = (Decimal(c) / Decimal(cat_med_ticket)).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
            reasons.append(f"{ratio}x typical {item['category']} purchase ({format_usd(cat_med_ticket)})")
        if -r["amount_minor"] >= 30000 and item["allocation"] is None:
            reasons.append("Large unallocated regular charge (>=$300); review if exceptional or annual bill to spread")
        item["outlier_signals"] = reasons
        largest_regular.append(item)

    # 3. Exceptional transactions in target month.
    exceptional_items: list[dict[str, Any]] = []
    if include_exceptional:
        exc_expenses = [(r, c) for r, c in target_contribs if r["spend_type"] == "exceptional" and c > 0]
        exc_expenses.sort(key=lambda pair: -pair[1])
        for r, c in exc_expenses[:top_n]:
            exceptional_items.append(serialize_tx_item(r, accounts, categories, allocations, contribution_minor=c))

    # 4. New or surging merchants in target month (regular + optional exceptional).
    target_merchants: dict[str, dict[str, Any]] = {}
    for r, c in target_contribs:
        if not include_exceptional and r["spend_type"] != "regular":
            continue
        m_key, m_label = normalize_merchant_key(r["description"], r["merchant"], kind=r["kind"])
        cat_name = categories.get(r["category_id"], "Uncategorized") if r["category_id"] else "Uncategorized"
        entry = target_merchants.setdefault(
            m_key,
            {"label": m_label, "net_minor": 0, "count": 0, "category": cat_name, "spend_types": set()},
        )
        entry["net_minor"] += c
        entry["count"] += 1
        entry["spend_types"].add(r["spend_type"])

    n_active_prior = len(active_prior_months)
    merchant_outliers: list[dict[str, Any]] = []
    for m_key, info in target_merchants.items():
        net_minor = info["net_minor"]
        if net_minor < 4000:  # Ignore trivial <$40 merchant noise
            continue
        prior = prior_merchants.get(m_key)
        if prior is None and n_active_prior > 0:
            merchant_outliers.append({
                "merchant": info["label"],
                "status": "new_in_window",
                "category": info["category"],
                "spend_types": sorted(info["spend_types"]),
                "month_spending": minor_and_usd(net_minor),
                "charge_count": info["count"],
                "prior_window_total_usd": "$0.00",
                "prior_monthly_avg_usd": "$0.00",
                "delta_vs_prior_monthly_avg_minor": net_minor,
                "delta_vs_prior_monthly_avg_usd": format_usd(net_minor, signed=True),
            })
        elif prior is not None and n_active_prior > 0:
            prior_total = max(0, prior["total_minor"])
            prior_monthly_avg = int(
                (Decimal(prior_total) / Decimal(n_active_prior)).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
            )
            delta = net_minor - prior_monthly_avg
            if delta >= 4000 and net_minor >= prior_monthly_avg * 2:
                merchant_outliers.append({
                    "merchant": info["label"],
                    "status": "surging_vs_baseline",
                    "category": info["category"],
                    "spend_types": sorted(info["spend_types"]),
                    "month_spending": minor_and_usd(net_minor),
                    "charge_count": info["count"],
                    "prior_active_months_seen": len(prior["months"]),
                    "prior_window_total_usd": format_usd(prior["total_minor"]),
                    "prior_monthly_avg_usd": format_usd(prior_monthly_avg),
                    "delta_vs_prior_monthly_avg_minor": delta,
                    "delta_vs_prior_monthly_avg_usd": format_usd(delta, signed=True),
                })

    merchant_outliers.sort(key=lambda item: -item["delta_vs_prior_monthly_avg_minor"])

    return {
        "month": target_month,
        "basis": basis,
        "active_baseline_months": active_prior_months,
        "category_spikes": category_spikes[:top_n],
        "largest_regular_transactions": largest_regular,
        "exceptional_transactions": exceptional_items,
        "new_or_surging_merchants": merchant_outliers[:top_n],
    }


def tool_merchant_and_recurring_breakdown(conn: sqlite3.Connection, args: dict[str, Any]) -> dict[str, Any]:
    today = household_today()
    end_month = validate_month(args.get("end_month"), default=today.strftime("%Y-%m"), field="end_month")
    months = validate_int(args.get("months"), field="months", minimum=1, maximum=24, default=6)
    top_n = validate_int(args.get("top_n"), field="top_n", minimum=1, maximum=50, default=20)
    spend_type = str(args.get("spend_type") or "regular").strip().lower()
    if spend_type not in {"regular", "exceptional", "all"}:
        raise ToolInputError("spend_type must be 'regular', 'exceptional', or 'all'")
    cat_mode, cat_id = resolve_category_filter(conn, args.get("category"))

    stop_idx = month_index(end_month) + 1
    start_idx = max(12, stop_idx - months)
    start_month = month_name(start_idx)

    rows, accounts, categories, _ = load_posted_dataset(conn)

    merchants: dict[str, dict[str, Any]] = {}
    active_months_seen: set[str] = set()
    total_net_minor = 0

    for row in rows:
        if row["kind"] not in {"expense", "refund"}:
            continue
        tx_month = row["purchase_date"][:7]
        idx = month_index(tx_month)
        if not start_idx <= idx < stop_idx:
            continue
        if spend_type != "all" and row["spend_type"] != spend_type:
            continue
        if cat_mode == "uncategorized" and row["category_id"] is not None:
            continue
        if cat_mode == "id" and row["category_id"] != cat_id:
            continue

        active_months_seen.add(tx_month)
        contrib = -row["amount_minor"]
        total_net_minor += contrib
        m_key, m_label = normalize_merchant_key(row["description"], row["merchant"], kind=row["kind"])
        cat_name = categories.get(row["category_id"], "Uncategorized") if row["category_id"] else "Uncategorized"
        entry = merchants.setdefault(
            m_key,
            {
                "label": m_label,
                "net_minor": 0,
                "gross_expense_minor": 0,
                "expense_count": 0,
                "refund_count": 0,
                "months": set(),
                "expense_amounts": [],
                "categories": {},
                "latest_date": row["purchase_date"],
                "latest_amount_minor": contrib,
            },
        )
        entry["net_minor"] += contrib
        entry["months"].add(tx_month)
        entry["categories"][cat_name] = entry["categories"].get(cat_name, 0) + abs(contrib)
        if row["purchase_date"] > entry["latest_date"]:
            entry["latest_date"] = row["purchase_date"]
            entry["latest_amount_minor"] = contrib
        if row["kind"] == "expense":
            entry["gross_expense_minor"] += contrib
            entry["expense_count"] += 1
            entry["expense_amounts"].append(contrib)
        else:
            entry["refund_count"] += 1

    n_active_months = max(1, len(active_months_seen))
    merchant_summaries: list[dict[str, Any]] = []
    recurring_candidates: list[dict[str, Any]] = []

    min_recurring_months = 2 if n_active_months <= 2 else min(3, n_active_months)

    for info in merchants.values():
        if info["net_minor"] <= 0:
            continue
        primary_cat = max(info["categories"].items(), key=lambda kv: kv[1])[0] if info["categories"] else "Uncategorized"
        avg_ticket = mean_minor(info["expense_amounts"])
        avg_per_window_month = int(
            (Decimal(info["net_minor"]) / Decimal(n_active_months)).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
        )
        months_present = len(info["months"])
        summary = {
            "merchant": info["label"],
            "primary_category": primary_cat,
            "net_spending": minor_and_usd(info["net_minor"]),
            "share_of_filtered_spending_pct": pct_str(info["net_minor"], total_net_minor) or "0.0%",
            "avg_per_active_month_usd": format_usd(avg_per_window_month),
            "expense_count": info["expense_count"],
            "refund_count": info["refund_count"],
            "months_present": months_present,
            "avg_ticket_usd": format_usd(avg_ticket),
            "latest_date": info["latest_date"],
            "latest_amount_usd": format_usd(info["latest_amount_minor"]),
        }
        merchant_summaries.append(summary)

        # Subscription / recurring bill heuristic: present across multiple distinct months
        # with roughly ~1-2 charges per active month (as opposed to 15 coffee runs/month).
        amounts = info["expense_amounts"]
        consistent_amount = False
        if len(amounts) >= 2:
            med = median_minor(amounts)
            if med > 0:
                consistent_amount = all(abs(a - med) * 100 <= med * 25 for a in amounts)
        monthly_cadence = months_present >= min_recurring_months and info["expense_count"] <= months_present * 2
        if (monthly_cadence or (months_present >= 2 and consistent_amount)) and n_active_months >= 2:
            est_monthly = mean_minor(amounts) if info["expense_count"] == months_present else avg_per_window_month
            recurring_candidates.append({
                "merchant": info["label"],
                "primary_category": primary_cat,
                "months_present": months_present,
                "expense_count": info["expense_count"],
                "consistent_ticket": consistent_amount,
                "typical_charge_usd": format_usd(median_minor(amounts)),
                "estimated_monthly_run_rate": minor_and_usd(est_monthly),
                "estimated_annualized_usd": format_usd(est_monthly * 12),
                "window_total_usd": format_usd(info["net_minor"]),
                "latest_date": info["latest_date"],
            })

    by_spend = sorted(merchant_summaries, key=lambda item: -item["net_spending"]["minor"])
    by_frequency = sorted(
        [m for m in merchant_summaries if m["expense_count"] >= 3],
        key=lambda item: (-item["expense_count"], -item["net_spending"]["minor"]),
    )
    recurring_candidates.sort(key=lambda item: -item["estimated_monthly_run_rate"]["minor"])

    manual_schedules: list[dict[str, Any]] = []
    if table_exists(conn, "recurring_expenses"):
        sched_rows = conn.execute(
            """
            SELECT id, account_id, amount_minor, description, category_id,
                   spend_type, start_date, end_date, next_date, active
            FROM recurring_expenses
            WHERE active = 1
            ORDER BY amount_minor ASC, description ASC
            """
        ).fetchall()
        for s in sched_rows:
            if spend_type != "all" and s["spend_type"] != spend_type:
                continue
            if cat_mode == "uncategorized" and s["category_id"] is not None:
                continue
            if cat_mode == "id" and s["category_id"] != cat_id:
                continue
            monthly_minor = -s["amount_minor"]
            manual_schedules.append({
                "id": s["id"],
                "description": s["description"],
                "account_name": accounts.get(s["account_id"], {}).get("name", "Unknown"),
                "category": categories.get(s["category_id"], "Uncategorized") if s["category_id"] else "Uncategorized",
                "spend_type": s["spend_type"],
                "monthly_amount": minor_and_usd(monthly_minor),
                "annualized_usd": format_usd(monthly_minor * 12),
                "start_date": s["start_date"],
                "end_date": s["end_date"],
                "next_date": s["next_date"],
            })

    return {
        "window": {
            "start_month": start_month,
            "end_month": end_month,
            "requested_months": months,
            "active_months_with_spending": sorted(active_months_seen),
            "spend_type_filter": spend_type,
            "category_filter": args.get("category") or "all",
            "total_filtered_net_spending": minor_and_usd(total_net_minor),
        },
        "active_manual_recurring_schedules": manual_schedules,
        "detected_recurring_merchants": recurring_candidates[:top_n],
        "top_merchants_by_spend": by_spend[:top_n],
        "high_frequency_merchants": by_frequency[:top_n],
    }


def tool_search_transactions(conn: sqlite3.Connection, args: dict[str, Any]) -> dict[str, Any]:
    query = str(args.get("query") or "")
    if len(query) > 512:
        raise ToolInputError("query must be at most 512 characters")
    mode = str(args.get("mode") or "text").strip().lower()
    if mode not in {"text", "regex"}:
        raise ToolInputError("mode must be 'text' or 'regex'")
    compiled = compile_re2(query) if (mode == "regex" and query) else None
    terms = query.casefold().split() if (mode == "text" and query.strip()) else []

    month_filter = validate_month(args.get("month"), default="", field="month") if args.get("month") else None
    date_from = validate_iso_date(args.get("date_from"), field="date_from")
    date_to = validate_iso_date(args.get("date_to"), field="date_to")
    if date_from and date_to and date_to < date_from:
        raise ToolInputError("date_to cannot precede date_from")

    cat_mode, cat_id = resolve_category_filter(conn, args.get("category"))
    uncategorized_only = bool(args.get("uncategorized_only", False))
    account_filter = str(args.get("account") or "").strip()

    kind_filter = str(args.get("kind") or "expenses_and_refunds").strip().lower()
    allowed_kinds = {"expenses_and_refunds", "expense", "refund", "income", "transfer", "interest", "all"}
    if kind_filter not in allowed_kinds:
        raise ToolInputError(f"kind must be one of: {', '.join(sorted(allowed_kinds))}")

    spend_type_filter = str(args.get("spend_type") or "all").strip().lower()
    if spend_type_filter not in {"regular", "exceptional", "all"}:
        raise ToolInputError("spend_type must be 'regular', 'exceptional', or 'all'")

    min_minor = parse_usd_to_minor(args.get("min_amount_usd"), field="min_amount_usd")
    max_minor = parse_usd_to_minor(args.get("max_amount_usd"), field="max_amount_usd")
    if min_minor is not None and max_minor is not None and max_minor < min_minor:
        raise ToolInputError("max_amount_usd cannot be less than min_amount_usd")

    sort_by = str(args.get("sort") or "date_desc").strip().lower()
    if sort_by not in {"date_desc", "date_asc", "amount_desc"}:
        raise ToolInputError("sort must be 'date_desc', 'date_asc', or 'amount_desc'")

    limit = validate_int(args.get("limit"), field="limit", minimum=1, maximum=100, default=50)
    offset = validate_int(args.get("offset"), field="offset", minimum=0, maximum=100_000, default=0)

    rows, accounts, categories, allocations = load_posted_dataset(conn)
    matched: list[sqlite3.Row] = []

    for row in rows:
        kind = row["kind"]
        if kind_filter == "expenses_and_refunds" and kind not in {"expense", "refund"}:
            continue
        elif kind_filter not in {"all", "expenses_and_refunds"} and kind != kind_filter:
            continue

        if spend_type_filter != "all" and row["spend_type"] != spend_type_filter:
            continue

        if uncategorized_only or cat_mode == "uncategorized":
            if row["category_id"] is not None:
                continue
        elif cat_mode == "id" and row["category_id"] != cat_id:
            continue

        acc = accounts.get(row["account_id"], {"name": "Unknown", "owner": "", "kind": ""})
        if account_filter:
            if row["account_id"] != account_filter and account_filter.casefold() not in acc["name"].casefold():
                continue

        eff_date = (row["posted_date"] or row["purchase_date"]) if kind in {"income", "interest"} else row["purchase_date"]
        if month_filter and eff_date[:7] != month_filter:
            continue
        if date_from and eff_date < date_from:
            continue
        if date_to and eff_date > date_to:
            continue

        abs_minor = abs(row["amount_minor"])
        if min_minor is not None and abs_minor < min_minor:
            continue
        if max_minor is not None and abs_minor > max_minor:
            continue

        if compiled is not None or terms:
            cat_name = categories.get(row["category_id"], "Uncategorized") if row["category_id"] else "Uncategorized"
            amount_str = f"{'-' if row['amount_minor'] < 0 else ''}{abs_minor // 100}.{abs_minor % 100:02d}"
            fields = [
                row["description"],
                row["merchant"] or "",
                acc["name"],
                acc["owner"],
                cat_name,
                row["purchase_date"],
                row["posted_date"] or "",
                kind,
                row["spend_type"],
                amount_str,
                row["currency"],
                row["source"],
                row["event"] or "",
            ]
            fields = [str(f)[:4096] for f in fields]
            if compiled is not None:
                if not any(compiled.search(f) for f in fields):
                    continue
            else:
                haystack = " ".join(fields).casefold()
                if not all(term in haystack for term in terms):
                    continue

        matched.append(row)

    if sort_by == "date_asc":
        matched.sort(key=lambda r: (r["purchase_date"], r["id"]))
    elif sort_by == "amount_desc":
        matched.sort(key=lambda r: (-abs(r["amount_minor"]), r["purchase_date"], r["id"]))
    # Default load_posted_dataset order is already purchase_date DESC, id ASC.

    net_expense_minor = sum(-r["amount_minor"] for r in matched if r["kind"] in {"expense", "refund"})
    income_minor = sum(r["amount_minor"] for r in matched if r["kind"] == "income")
    page = matched[offset:offset + limit]

    return {
        "total_matches": len(matched),
        "offset": offset,
        "limit": limit,
        "returned_count": len(page),
        "matching_totals": {
            "net_spending": minor_and_usd(net_expense_minor),
            "income": minor_and_usd(income_minor),
        },
        "items": [serialize_tx_item(r, accounts, categories, allocations) for r in page],
    }


def tool_ledger_health_and_hygiene(conn: sqlite3.Connection, args: dict[str, Any]) -> dict[str, Any]:
    large_threshold_minor = parse_usd_to_minor(
        args.get("large_charge_threshold_usd", 300), field="large_charge_threshold_usd"
    )
    if large_threshold_minor is None:
        large_threshold_minor = 30000
    today = household_today()
    since_90d = (today - timedelta(days=90)).isoformat()
    since_365d = (today - timedelta(days=365)).isoformat()

    status_counts = {
        r["status"]: r["cnt"]
        for r in conn.execute("SELECT status, COUNT(*) AS cnt FROM transactions GROUP BY status")
    }
    date_bounds = conn.execute(
        """
        SELECT MIN(purchase_date) AS earliest_date, MAX(purchase_date) AS latest_date
        FROM transactions
        WHERE status = 'posted'
        """
    ).fetchone()

    account_coverage = [
        {
            "account_id": r["id"],
            "account_name": r["name"],
            "owner": r["owner"],
            "kind": r["kind"],
            "posted_count": r["posted_count"],
            "pending_count": r["pending_count"],
            "earliest_posted_date": r["earliest_date"],
            "latest_posted_date": r["latest_date"],
        }
        for r in conn.execute(
            """
            SELECT a.id, a.name, a.owner, a.kind,
                   SUM(CASE WHEN t.status = 'posted' THEN 1 ELSE 0 END) AS posted_count,
                   SUM(CASE WHEN t.status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
                   MIN(CASE WHEN t.status = 'posted' THEN t.purchase_date END) AS earliest_date,
                   MAX(CASE WHEN t.status = 'posted' THEN t.purchase_date END) AS latest_date
            FROM accounts a
            LEFT JOIN transactions t ON t.account_id = a.id
            GROUP BY a.id
            ORDER BY a.kind, a.name
            """
        )
    ]

    # Safe Plaid connection freshness: NEVER select access_token_encrypted or cursor!
    plaid_connections: list[dict[str, Any]] = []
    if table_exists(conn, "plaid_connections"):
        links_by_conn: dict[str, list[dict[str, Any]]] = {}
        if table_exists(conn, "plaid_account_links"):
            for lk in conn.execute(
                """
                SELECT pal.connection_id, a.name AS account_name, pal.mask, pal.subtype
                FROM plaid_account_links pal
                LEFT JOIN accounts a ON a.id = pal.account_id
                ORDER BY a.name
                """
            ):
                links_by_conn.setdefault(lk["connection_id"], []).append({
                    "name": lk["account_name"] or "Account",
                    "mask": lk["mask"],
                    "subtype": lk["subtype"],
                })
        for pc in conn.execute(
            """
            SELECT id, institution_name, state, update_status, last_success_at, last_error_code
            FROM plaid_connections
            ORDER BY created_at
            """
        ):
            plaid_connections.append({
                "id": pc["id"],
                "institution_name": pc["institution_name"] or "Financial institution",
                "state": pc["state"],
                "update_status": pc["update_status"],
                "last_success_at": pc["last_success_at"],
                "last_error_code": pc["last_error_code"],
                "accounts": links_by_conn.get(pc["id"], []),
            })

    uncat_all = conn.execute(
        """
        SELECT COUNT(*) AS cnt, COALESCE(SUM(-amount_minor), 0) AS net_minor
        FROM transactions
        WHERE status = 'posted' AND kind IN ('expense', 'refund') AND category_id IS NULL
        """
    ).fetchone()
    uncat_90d = conn.execute(
        """
        SELECT COUNT(*) AS cnt, COALESCE(SUM(-amount_minor), 0) AS net_minor
        FROM transactions
        WHERE status = 'posted' AND kind IN ('expense', 'refund')
          AND category_id IS NULL AND purchase_date >= ?
        """,
        (since_90d,),
    ).fetchone()
    uncat_samples = [
        {
            "id": r["id"],
            "purchase_date": r["purchase_date"],
            "amount_usd": format_usd(-r["amount_minor"]),
            "description": r["description"],
            "merchant": r["merchant"],
        }
        for r in conn.execute(
            """
            SELECT id, purchase_date, amount_minor, description, merchant
            FROM transactions
            WHERE status = 'posted' AND kind = 'expense' AND category_id IS NULL
            ORDER BY -amount_minor DESC, purchase_date DESC
            LIMIT 10
            """
        )
    ]

    local_rule_queue_count = 0
    tx_cols = {r["name"] for r in conn.execute("PRAGMA table_info(transactions)")}
    if "rule_reviewed" in tx_cols:
        local_rule_queue_count = conn.execute(
            """
            SELECT COUNT(*) FROM transactions
            WHERE status = 'posted' AND rule_locked = 1 AND rule_reviewed = 0
            """
        ).fetchone()[0]

    pending_ai_suggestions = 0
    if table_exists(conn, "ai_rule_suggestions"):
        pending_ai_suggestions = conn.execute(
            "SELECT COUNT(*) FROM ai_rule_suggestions WHERE status = 'pending'"
        ).fetchone()[0]

    active_rules_count = 0
    if table_exists(conn, "rules"):
        active_rules_count = conn.execute("SELECT COUNT(*) FROM rules WHERE enabled = 1").fetchone()[0]

    allocations_map: set[str] = set()
    if table_exists(conn, "allocations"):
        allocations_map = {r["transaction_id"] for r in conn.execute("SELECT transaction_id FROM allocations")}

    categories = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM categories")}
    large_unallocated: list[dict[str, Any]] = []
    for r in conn.execute(
        """
        SELECT id, purchase_date, amount_minor, description, merchant, category_id, spend_type
        FROM transactions
        WHERE status = 'posted' AND kind = 'expense'
          AND -amount_minor >= ? AND purchase_date >= ?
        ORDER BY -amount_minor DESC, purchase_date DESC
        LIMIT 25
        """,
        (large_threshold_minor, since_365d),
    ):
        if r["id"] in allocations_map:
            continue
        large_unallocated.append({
            "id": r["id"],
            "purchase_date": r["purchase_date"],
            "amount_usd": format_usd(-r["amount_minor"]),
            "amount_minor": -r["amount_minor"],
            "category": categories.get(r["category_id"], "Uncategorized") if r["category_id"] else "Uncategorized",
            "spend_type": r["spend_type"],
            "description": r["description"],
            "merchant": r["merchant"],
        })
        if len(large_unallocated) >= 10:
            break

    return {
        "as_of_date": today.isoformat(),
        "timezone": str(get_timezone()),
        "transaction_counts": {
            "posted": status_counts.get("posted", 0),
            "pending_excluded_from_settled_totals": status_counts.get("pending", 0),
            "deleted_manual": status_counts.get("deleted", 0),
            "removed_provider": status_counts.get("removed", 0),
        },
        "posted_history_span": {
            "earliest_purchase_date": date_bounds["earliest_date"] if date_bounds else None,
            "latest_purchase_date": date_bounds["latest_date"] if date_bounds else None,
        },
        "accounts": account_coverage,
        "plaid_connections": plaid_connections,
        "classification_hygiene": {
            "active_rules_count": active_rules_count,
            "pending_local_rule_suggestions": local_rule_queue_count,
            "pending_ai_rule_suggestions": pending_ai_suggestions,
            "uncategorized_all_time": {
                "count": uncat_all["cnt"],
                "net_spending": minor_and_usd(uncat_all["net_minor"]),
            },
            "uncategorized_last_90_days": {
                "since": since_90d,
                "count": uncat_90d["cnt"],
                "net_spending": minor_and_usd(uncat_90d["net_minor"]),
            },
            "largest_uncategorized_expenses": uncat_samples,
        },
        "allocation_candidates": {
            "threshold_usd": format_usd(large_threshold_minor),
            "active_allocations_count": len(allocations_map),
            "large_unallocated_expenses_last_365d": large_unallocated,
        },
    }


READ_ONLY_ANNOTATIONS = {
    "readOnlyHint": True,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": False,
}

TOOLS: list[dict[str, Any]] = [
    {
        "name": "spending_summary",
        "description": (
            "Summarize Clonarch monthly spending, income, recorded surplus, category breakdown, "
            "and multi-month trend for a target month (default: current Eastern month) compared "
            "against trailing active months. Supports 'actual', 'normalized' (smoothed annual bills), "
            "or 'both' bases side-by-side."
        ),
        "annotations": READ_ONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "month": {
                    "type": "string",
                    "description": "Target month in YYYY-MM format (defaults to current Eastern month).",
                },
                "basis": {
                    "type": "string",
                    "enum": ["both", "normalized", "actual"],
                    "description": "Reporting basis: 'both' (default), 'normalized' (smoothed allocations), or 'actual'.",
                },
                "baseline_months": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 24,
                    "description": "Number of prior months to include in trailing average/median comparison and trend (default: 6).",
                },
            },
        },
    },
    {
        "name": "find_outliers",
        "description": (
            "Identify spending outliers in a target month (default: current Eastern month) vs. "
            "trailing active months: category spending spikes with driving transactions, largest "
            "individual regular purchases (flagged against typical category purchase size and "
            "unspread annual-bill heuristics), exceptional expenses, and new or surging merchants."
        ),
        "annotations": READ_ONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "month": {
                    "type": "string",
                    "description": "Target month in YYYY-MM format (defaults to current Eastern month).",
                },
                "basis": {
                    "type": "string",
                    "enum": ["normalized", "actual"],
                    "description": "Use 'normalized' (default, respects spread annual bills) or 'actual'.",
                },
                "baseline_months": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 24,
                    "description": "Number of prior months for baseline average/median comparison (default: 6).",
                },
                "top_n": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "Maximum items per outlier section (default: 10).",
                },
                "include_exceptional": {
                    "type": "boolean",
                    "description": "Include 'exceptional' spending in category/merchant comparisons and return exceptional items separately (default: true).",
                },
            },
        },
    },
    {
        "name": "merchant_and_recurring_breakdown",
        "description": (
            "Analyze spending by normalized merchant and recurring payment cadence over a trailing "
            "month window to find budget optimization opportunities: active manual recurring schedules, "
            "detected recurring/subscription merchants with annualized run-rates, top merchants by "
            "total spend, and high-frequency habitual merchants."
        ),
        "annotations": READ_ONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "end_month": {
                    "type": "string",
                    "description": "Inclusive end month YYYY-MM (defaults to current Eastern month).",
                },
                "months": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 24,
                    "description": "Number of months in the analysis window (default: 6).",
                },
                "category": {
                    "type": "string",
                    "description": "Optional category name (e.g. 'Dining', 'Subscriptions'), category UUID, or 'Uncategorized'.",
                },
                "spend_type": {
                    "type": "string",
                    "enum": ["regular", "exceptional", "all"],
                    "description": "Filter by 'regular' (default, best for ongoing budget cuts), 'exceptional', or 'all'.",
                },
                "top_n": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "Maximum merchants returned per ranked list (default: 20).",
                },
            },
        },
    },
    {
        "name": "search_transactions",
        "description": (
            "Search and filter posted Clonarch transactions across all months using plain multi-term "
            "text or case-insensitive RE2 regex, plus optional month/date, category, account, kind, "
            "spend_type, and USD amount range filters. Returns total match count, aggregate net spending "
            "across all matches, and a paginated transaction list."
        ),
        "annotations": READ_ONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Plain-text keywords (space-separated AND) or RE2 regex pattern.",
                },
                "mode": {
                    "type": "string",
                    "enum": ["text", "regex"],
                    "description": "Search mode: 'text' (default) or 'regex' (linear-time RE2).",
                },
                "month": {
                    "type": "string",
                    "description": "Optional YYYY-MM month filter.",
                },
                "date_from": {
                    "type": "string",
                    "description": "Optional inclusive start date YYYY-MM-DD.",
                },
                "date_to": {
                    "type": "string",
                    "description": "Optional inclusive end date YYYY-MM-DD.",
                },
                "category": {
                    "type": "string",
                    "description": "Optional category name, category UUID, or 'Uncategorized'.",
                },
                "account": {
                    "type": "string",
                    "description": "Optional account name substring or account UUID.",
                },
                "kind": {
                    "type": "string",
                    "enum": ["expenses_and_refunds", "expense", "refund", "income", "transfer", "interest", "all"],
                    "description": "Transaction kind filter (default: 'expenses_and_refunds').",
                },
                "spend_type": {
                    "type": "string",
                    "enum": ["all", "regular", "exceptional"],
                    "description": "Spend type filter (default: 'all').",
                },
                "uncategorized_only": {
                    "type": "boolean",
                    "description": "Return only uncategorized records (default: false).",
                },
                "min_amount_usd": {
                    "type": "number",
                    "minimum": 0,
                    "description": "Minimum absolute transaction amount in USD (e.g. 50 or 50.25).",
                },
                "max_amount_usd": {
                    "type": "number",
                    "minimum": 0,
                    "description": "Maximum absolute transaction amount in USD.",
                },
                "sort": {
                    "type": "string",
                    "enum": ["date_desc", "amount_desc", "date_asc"],
                    "description": "Sort order (default: 'date_desc').",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 100,
                    "description": "Page size 1-100 (default: 50).",
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "Pagination offset (default: 0).",
                },
            },
        },
    },
    {
        "name": "ledger_health_and_hygiene",
        "description": (
            "Check Clonarch data freshness, account history coverage, safe Plaid sync timestamps, "
            "uncategorized spending counts/amounts, pending rule suggestions, and large unallocated "
            "charges that may distort actual monthly totals if they are annual bills."
        ),
        "annotations": READ_ONLY_ANNOTATIONS,
        "inputSchema": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "large_charge_threshold_usd": {
                    "type": "number",
                    "minimum": 0,
                    "description": "USD threshold for flagging large unallocated expenses in the past 365 days (default: 300).",
                },
            },
        },
    },
]

TOOL_HANDLERS = {
    "spending_summary": tool_spending_summary,
    "find_outliers": tool_find_outliers,
    "merchant_and_recurring_breakdown": tool_merchant_and_recurring_breakdown,
    "search_transactions": tool_search_transactions,
    "ledger_health_and_hygiene": tool_ledger_health_and_hygiene,
}
TOOL_SCHEMAS = {tool["name"]: tool["inputSchema"] for tool in TOOLS}


def invoke_tool(name: str, arguments: dict[str, Any] | None, *, db_path: Path | None = None) -> dict[str, Any]:
    handler = TOOL_HANDLERS.get(name)
    if handler is None:
        raise KeyError(f"Unknown tool: {name}")
    if arguments is None:
        args: dict[str, Any] = {}
    elif isinstance(arguments, dict):
        args = arguments
    else:
        raise ToolInputError("Tool arguments must be a JSON object")

    allowed_keys = set(TOOL_SCHEMAS[name].get("properties", {}).keys())
    unknown = sorted(set(args.keys()) - allowed_keys)
    if unknown:
        raise ToolInputError(f"Unknown argument(s) for {name}: {', '.join(unknown)}")

    conn = open_readonly_db(db_path)
    try:
        return handler(conn, args)
    finally:
        conn.close()


def handle_jsonrpc_message(message: dict[str, Any], *, db_path: Path | None = None) -> dict[str, Any] | None:
    if not isinstance(message, dict):
        return {
            "jsonrpc": "2.0",
            "id": None,
            "error": {"code": -32600, "message": "Invalid Request"},
        }

    method = message.get("method")
    has_id = "id" in message
    req_id = message.get("id")
    params = message.get("params") or {}

    # Notifications have no id and expect no response.
    if not has_id:
        return None

    if not isinstance(method, str):
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32600, "message": "Missing method name"},
        }

    if method == "initialize":
        requested = str(params.get("protocolVersion") or "") if isinstance(params, dict) else ""
        negotiated = requested if requested in SUPPORTED_PROTOCOL_VERSIONS else DEFAULT_PROTOCOL_VERSION
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": negotiated,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                "instructions": SERVER_INSTRUCTIONS,
            },
        }

    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}

    if method == "resources/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"resources": []}}

    if method == "resources/templates/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"resourceTemplates": []}}

    if method == "prompts/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"prompts": []}}

    if method == "tools/call":
        if not isinstance(params, dict) or not isinstance(params.get("name"), str):
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": "tools/call requires a string 'name'"},
            }
        tool_name = params["name"]
        if tool_name not in TOOL_HANDLERS:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": f"Unknown tool: {tool_name}"},
            }
        try:
            payload = invoke_tool(tool_name, params.get("arguments"), db_path=db_path)
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(payload, indent=2)}],
                    "isError": False,
                },
            }
        except ToolInputError as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": f"Validation error: {exc}"}],
                    "isError": True,
                },
            }
        except sqlite3.Error as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": f"Database read error ({type(exc).__name__})"}],
                    "isError": True,
                },
            }

    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def _read_message(stream: BinaryIO) -> tuple[Any, str] | None:
    while True:
        line = stream.readline()
        if not line:
            return None
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.lower().startswith(b"content-length:"):
            length = int(stripped.split(b":", 1)[1].strip())
            while True:
                header_line = stream.readline()
                if not header_line or not header_line.strip():
                    break
            body = stream.read(length)
            if not body:
                return None
            return json.loads(body.decode("utf-8"), parse_float=Decimal), "content-length"
        return json.loads(stripped.decode("utf-8"), parse_float=Decimal), "newline"


def _write_message(stream: BinaryIO, payload: Any, framing: str) -> None:
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if framing == "content-length":
        header = f"Content-Length: {len(encoded)}\r\n\r\n".encode("ascii")
        stream.write(header + encoded)
    else:
        stream.write(encoded + b"\n")
    stream.flush()


def serve_stdio(*, db_path: Path | None = None, stdin: BinaryIO | None = None, stdout: BinaryIO | None = None) -> None:
    in_stream = stdin or sys.stdin.buffer
    out_stream = stdout or sys.stdout.buffer
    framing = "newline"
    while True:
        try:
            read_result = _read_message(in_stream)
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
            _write_message(
                out_stream,
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}},
                framing,
            )
            continue
        if read_result is None:
            break
        msg, framing = read_result
        if isinstance(msg, list):
            responses = [
                resp
                for item in msg
                if (resp := handle_jsonrpc_message(item, db_path=db_path)) is not None
            ]
            if responses:
                _write_message(out_stream, responses, framing)
        else:
            response = handle_jsonrpc_message(msg, db_path=db_path)
            if response is not None:
                _write_message(out_stream, response, framing)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--call",
        metavar="TOOL",
        help="Invoke one MCP tool directly for local CLI testing instead of starting stdio loop.",
    )
    parser.add_argument(
        "--args",
        default="{}",
        help="JSON arguments object for --call (default: '{}').",
    )
    args = parser.parse_args()
    if args.call:
        parsed_args = json.loads(args.args, parse_float=Decimal)
        result = invoke_tool(args.call, parsed_args)
        print(json.dumps(result, indent=2))
        return
    serve_stdio()


if __name__ == "__main__":
    main()
