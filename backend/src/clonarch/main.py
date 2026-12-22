from __future__ import annotations

import calendar
import csv
import logging
import hashlib
import io
import json
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from contextlib import asynccontextmanager
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Generic, Literal, TypeVar
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import re2
from cryptography.fernet import Fernet, InvalidToken
from fastapi import Depends, FastAPI, File, Header, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import Boolean, Date, DateTime, ForeignKey, Integer, String, Text, case, create_engine, event, func, or_, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

ROOT = Path(__file__).resolve().parents[3]
DATA_DIR = Path(os.environ.get("CLONARCH_DATA_DIR", ROOT / "var")).resolve()
DB_PATH = DATA_DIR / "clonarch.sqlite3"
APP_HOST = os.environ.get("CLONARCH_HOST", "192.168.105.10")
APP_PORT = int(os.environ.get("CLONARCH_PORT", "8787"))
APP_ORIGIN = os.environ.get("CLONARCH_ORIGIN", f"http://{APP_HOST}:{APP_PORT}")
TIMEZONE = os.environ.get("CLONARCH_TIMEZONE", "America/New_York")
COOKIE_SECURE = os.environ.get("CLONARCH_COOKIE_SECURE", "").strip().lower() in {"1", "true", "yes"}


def _parse_allowed_hosts(raw: str, *, default_host: str, default_port: int) -> set[str]:
    base_host = default_host.strip().lower()
    hosts = {
        base_host,
        f"{base_host}:{default_port}",
        "localhost",
        f"localhost:{default_port}",
        "127.0.0.1",
        f"127.0.0.1:{default_port}",
    }
    for segment in raw.split(","):
        entry = segment.strip().lower()
        if not entry:
            continue
        if any(ch in entry for ch in "* /\\?#@") or any(ch.isspace() for ch in entry):
            raise RuntimeError("Invalid CLONARCH_ALLOWED_HOSTS entry; wildcards and URLs are not permitted")
        hosts.add(entry)
    return hosts


def _normalize_origin(entry: str) -> str:
    origin = entry.strip().rstrip("/")
    parsed = urllib.parse.urlsplit(origin)
    if (parsed.scheme not in {"http", "https"} or not parsed.netloc
            or parsed.path not in {"", "/"} or parsed.query or parsed.fragment
            or "*" in parsed.netloc or "@" in parsed.netloc or any(ch.isspace() for ch in origin)):
        raise RuntimeError("Invalid CLONARCH_ALLOWED_ORIGINS entry; exact http(s) origins only, no wildcards")
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"


def _parse_allowed_origins(raw: str, *, default_origin: str) -> set[str]:
    origins = {_normalize_origin(default_origin)}
    for segment in raw.split(","):
        if segment.strip():
            origins.add(_normalize_origin(segment))
    return origins


def _host_is_allowed(host_header: str | None, allowed_hosts: set[str]) -> bool:
    if not host_header:
        return False
    host = host_header.strip().lower()
    if not host or any(ch in host for ch in "/\\?#@") or any(ch.isspace() for ch in host):
        return False
    if host in allowed_hosts:
        return True
    if host.startswith("["):
        closing = host.find("]")
        if closing == -1:
            return False
        bare = host[:closing + 1]
    elif ":" in host:
        bare, port = host.rsplit(":", 1)
        if not port.isdigit():
            return False
    else:
        bare = host
    return bare in allowed_hosts


def _is_https_request(request: Request) -> bool:
    if COOKIE_SECURE or request.url.scheme == "https":
        return True
    if request.client and request.client.host in {"127.0.0.1", "::1"}:
        forwarded = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        if forwarded == "https":
            return True
    return False


ALLOWED_HOSTS = _parse_allowed_hosts(
    os.environ.get("CLONARCH_ALLOWED_HOSTS", ""), default_host=APP_HOST, default_port=APP_PORT
)
ALLOWED_ORIGINS = _parse_allowed_origins(
    os.environ.get("CLONARCH_ALLOWED_ORIGINS", ""), default_origin=APP_ORIGIN
)


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


try:
    ZoneInfo(TIMEZONE)
except ZoneInfoNotFoundError as exc:
    raise RuntimeError(f"Invalid CLONARCH_TIMEZONE: {TIMEZONE}") from exc

def _set_sqlite_pragmas(dbapi_connection, _connection_record) -> None:
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.execute("PRAGMA busy_timeout=20000")
    finally:
        cursor.close()


def configure_sqlite_engine(target_engine) -> None:
    if not event.contains(target_engine, "connect", _set_sqlite_pragmas):
        event.listen(target_engine, "connect", _set_sqlite_pragmas)


def compile_re2(pattern: str):
    options = re2.Options()
    options.case_sensitive = False
    options.log_errors = False
    options.max_mem = 2 * 1024 * 1024
    return re2.compile(pattern, options=options)


DATA_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
os.chmod(DATA_DIR, 0o700)
engine = create_engine(f"sqlite:///{DB_PATH}", connect_args={"check_same_thread": False, "timeout": 20})
configure_sqlite_engine(engine)
SessionLocal = sessionmaker(engine, expire_on_commit=False)
CSRF_TTL_SECONDS = 28800
MAX_CSRF_SESSIONS = 1000
csrf_sessions: dict[str, tuple[str, float]] = {}
csrf_lock = threading.Lock()
plaid_sync_lock = threading.Lock()
MAX_SYNC_JOBS = 100
sync_jobs: dict[str, dict[str, Any]] = {}
sync_jobs_lock = threading.Lock()


def _prune_csrf_sessions(now: float) -> None:
    expired = [sid for sid, (_, expires_at) in csrf_sessions.items() if expires_at <= now]
    for sid in expired:
        csrf_sessions.pop(sid, None)
    while len(csrf_sessions) >= MAX_CSRF_SESSIONS:
        oldest = min(csrf_sessions.items(), key=lambda item: item[1][1])[0]
        csrf_sessions.pop(oldest, None)


def _get_valid_csrf(session_id: str) -> str | None:
    now = time.monotonic()
    with csrf_lock:
        entry = csrf_sessions.get(session_id)
        if not entry:
            return None
        token, expires_at = entry
        if expires_at <= now:
            csrf_sessions.pop(session_id, None)
            return None
        return token


def _issue_csrf_session(existing_session_id: str | None) -> tuple[str, str]:
    now = time.monotonic()
    with csrf_lock:
        if existing_session_id:
            entry = csrf_sessions.get(existing_session_id)
            if entry and entry[1] > now:
                token = entry[0]
                csrf_sessions[existing_session_id] = (token, now + CSRF_TTL_SECONDS)
                return existing_session_id, token
        _prune_csrf_sessions(now)
        session_id = secrets.token_urlsafe(32)
        token = secrets.token_urlsafe(32)
        csrf_sessions[session_id] = (token, now + CSRF_TTL_SECONDS)
        return session_id, token


class Base(DeclarativeBase):
    pass


class Account(Base):
    __tablename__ = "accounts"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    name: Mapped[str] = mapped_column(String(100))
    owner: Mapped[str] = mapped_column(String(100), default="Household")
    kind: Mapped[str] = mapped_column(String(20), default="credit_card")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Category(Base):
    __tablename__ = "categories"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    name: Mapped[str] = mapped_column(String(80), unique=True)
    archived: Mapped[bool] = mapped_column(Boolean, default=False)


class CategoryBudget(Base):
    __tablename__ = "category_budgets"
    category_id: Mapped[str] = mapped_column(ForeignKey("categories.id"), primary_key=True)
    is_essential: Mapped[bool] = mapped_column(Boolean, default=False)
    monthly_budget_minor: Mapped[int | None] = mapped_column(Integer, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Transaction(Base):
    __tablename__ = "transactions"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"))
    amount_minor: Mapped[int] = mapped_column(Integer)
    currency: Mapped[str] = mapped_column(String(3), default="USD")
    purchase_date: Mapped[date] = mapped_column(Date)
    source_purchase_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    posted_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    description: Mapped[str] = mapped_column(String(500))
    merchant: Mapped[str | None] = mapped_column(String(200), nullable=True)
    kind: Mapped[str] = mapped_column(String(20), default="expense")
    category_id: Mapped[str | None] = mapped_column(ForeignKey("categories.id"), nullable=True)
    spend_type: Mapped[str] = mapped_column(String(20), default="regular")
    event: Mapped[str | None] = mapped_column(String(120), nullable=True)
    source: Mapped[str] = mapped_column(String(20), default="manual")
    status: Mapped[str] = mapped_column(String(20), default="posted")
    rule_locked: Mapped[bool] = mapped_column(Boolean, default=False)
    rule_reviewed: Mapped[bool] = mapped_column(Boolean, default=False)
    date_locked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class RecurringExpense(Base):
    __tablename__ = "recurring_expenses"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    request_json: Mapped[str] = mapped_column(Text)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"))
    amount_minor: Mapped[int] = mapped_column(Integer)
    description: Mapped[str] = mapped_column(String(500))
    category_id: Mapped[str | None] = mapped_column(ForeignKey("categories.id"), nullable=True)
    spend_type: Mapped[str] = mapped_column(String(20), default="regular")
    start_date: Mapped[date] = mapped_column(Date)
    end_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    next_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    version: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class RecurringOccurrence(Base):
    __tablename__ = "recurring_occurrences"
    recurring_id: Mapped[str] = mapped_column(ForeignKey("recurring_expenses.id"), primary_key=True)
    purchase_date: Mapped[date] = mapped_column(Date, primary_key=True)
    transaction_id: Mapped[str] = mapped_column(ForeignKey("transactions.id"), unique=True)


class Rule(Base):
    __tablename__ = "rules"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    name: Mapped[str] = mapped_column(String(120))
    pattern: Mapped[str] = mapped_column(String(512))
    category_id: Mapped[str | None] = mapped_column(ForeignKey("categories.id"), nullable=True)
    spend_type: Mapped[str] = mapped_column(String(20), default="regular")
    kind: Mapped[str | None] = mapped_column(String(20), nullable=True)
    priority: Mapped[int] = mapped_column(Integer, default=100)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)


class AIRuleSuggestion(Base):
    __tablename__ = "ai_rule_suggestions"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    fingerprint: Mapped[str] = mapped_column(String(64), index=True)
    name: Mapped[str] = mapped_column(String(120))
    pattern: Mapped[str] = mapped_column(String(512))
    category_id: Mapped[str | None] = mapped_column(ForeignKey("categories.id"), nullable=True)
    spend_type: Mapped[str] = mapped_column(String(20), default="regular")
    kind: Mapped[str | None] = mapped_column(String(20), nullable=True)
    rationale: Mapped[str] = mapped_column(String(500), default="")
    confidence: Mapped[str] = mapped_column(String(20), default="high")
    sample_tx_ids_json: Mapped[str] = mapped_column(Text, default="[]")
    source_model: Mapped[str | None] = mapped_column(String(80), nullable=True)
    status: Mapped[str] = mapped_column(String(20), default="pending", index=True)
    created_rule_id: Mapped[str | None] = mapped_column(ForeignKey("rules.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class Allocation(Base):
    __tablename__ = "allocations"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    transaction_id: Mapped[str] = mapped_column(ForeignKey("transactions.id"), unique=True)
    start_month: Mapped[str] = mapped_column(String(7))
    end_month_exclusive: Mapped[str] = mapped_column(String(7))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class ImportBatch(Base):
    __tablename__ = "import_batches"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    file_hash: Mapped[str] = mapped_column(String(64), index=True)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"))
    rows_json: Mapped[str] = mapped_column(Text)
    errors_json: Mapped[str] = mapped_column(Text)
    state: Mapped[str] = mapped_column(String(20), default="previewed")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class PlaidConnection(Base):
    __tablename__ = "plaid_connections"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    item_id: Mapped[str] = mapped_column(String(128), unique=True)
    institution_id: Mapped[str | None] = mapped_column(String(100), nullable=True)
    institution_name: Mapped[str | None] = mapped_column(String(160), nullable=True)
    access_token_encrypted: Mapped[str] = mapped_column(Text)
    cursor: Mapped[str | None] = mapped_column(Text, nullable=True)
    update_status: Mapped[str | None] = mapped_column(String(50), nullable=True)
    state: Mapped[str] = mapped_column(String(30), default="active")
    last_success_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_error_code: Mapped[str | None] = mapped_column(String(100), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class PlaidAccountLink(Base):
    __tablename__ = "plaid_account_links"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    connection_id: Mapped[str] = mapped_column(ForeignKey("plaid_connections.id"))
    external_account_id: Mapped[str] = mapped_column(String(128), unique=True)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"))
    mask: Mapped[str | None] = mapped_column(String(8), nullable=True)
    subtype: Mapped[str | None] = mapped_column(String(50), nullable=True)


class PlaidTransactionSource(Base):
    __tablename__ = "plaid_transaction_sources"
    external_transaction_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"))
    transaction_id: Mapped[str] = mapped_column(ForeignKey("transactions.id"))


class AccountIn(BaseModel):
    model_config = {"extra": "forbid"}
    name: str = Field(min_length=1, max_length=100)
    owner: str = Field(default="Household", min_length=1, max_length=100)
    kind: Literal["credit_card", "checking", "cash", "other"] = "credit_card"

    @field_validator("name", "owner")
    @classmethod
    def trim_non_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Value cannot be blank")
        return value


class PlaidExchangeIn(BaseModel):
    public_token: str = Field(min_length=1, max_length=4096)
    metadata: dict[str, Any] | None = None


class TransactionIn(BaseModel):
    account_id: str
    amount_minor: int = Field(ge=-100_000_000_000, le=100_000_000_000)
    purchase_date: date
    posted_date: date | None = None
    description: str = Field(min_length=1, max_length=500)
    merchant: str | None = Field(default=None, max_length=200)
    kind: Literal["expense", "refund", "income", "transfer", "interest"] = "expense"
    category_id: str | None = None
    spend_type: Literal["regular", "exceptional"] = "regular"
    event: str | None = Field(default=None, max_length=120)

    @field_validator("description")
    @classmethod
    def trim_description(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Description cannot be blank")
        return value

    @model_validator(mode="after")
    def check_sign(self):
        if self.kind == "expense" and self.amount_minor > 0:
            raise ValueError("Expense amounts must be negative")
        if self.kind in {"refund", "income"} and self.amount_minor < 0:
            raise ValueError("Refund and income amounts must be positive")
        if self.event and self.spend_type != "exceptional":
            raise ValueError("Events are only valid for exceptional spending")
        return self


class RecurringExpenseIn(BaseModel):
    model_config = {"extra": "forbid"}
    account_id: str
    amount_minor: int = Field(strict=True, ge=-100_000_000_000, lt=0)
    description: str = Field(min_length=1, max_length=500)
    category_id: str | None = None
    spend_type: Literal["regular", "exceptional"] = "regular"
    start_date: date = Field(ge=date(1900, 1, 1), le=date(9998, 12, 31))
    end_date: date | None = None

    @field_validator("description")
    @classmethod
    def trim_description(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Description cannot be blank")
        return value

    @model_validator(mode="after")
    def check_dates(self):
        if self.end_date and self.end_date < self.start_date:
            raise ValueError("End date must be on or after the start date")
        return self


class RecurringExpensePatch(BaseModel):
    model_config = {"extra": "forbid"}
    expected_version: int = Field(strict=True, ge=1)
    amount_minor: int | None = Field(default=None, strict=True, ge=-100_000_000_000, lt=0)
    description: str | None = Field(default=None, min_length=1, max_length=500)
    category_id: str | None = None
    spend_type: Literal["regular", "exceptional"] | None = None
    end_date: date | None = None
    active: Literal[False] | None = None

    @model_validator(mode="after")
    def check_changes(self):
        changes = self.model_fields_set - {"expected_version"}
        if not changes:
            raise ValueError("At least one change is required")
        for key in changes - {"category_id", "end_date"}:
            if getattr(self, key) is None:
                raise ValueError(f"{key} cannot be null")
        if self.description is not None:
            self.description = self.description.strip()
            if not self.description:
                raise ValueError("Description cannot be blank")
        return self


class TransactionSearchIn(BaseModel):
    model_config = {"extra": "forbid"}
    query: str = Field(default="", max_length=512)
    mode: Literal["text", "regex"] = "text"
    hide_non_expenses: bool = False
    uncategorized: bool = False
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=50, ge=1, le=100)


class TransactionPatch(BaseModel):
    model_config = {"extra": "forbid"}
    category_id: str | None = None
    spend_type: Literal["regular", "exceptional"] | None = None
    kind: Literal["expense", "refund", "income", "transfer", "interest"] | None = None
    event: str | None = Field(default=None, max_length=120)
    purchase_date: date | None = Field(default=None, ge=date(1900, 1, 1), le=date(9998, 12, 31))
    reset_purchase_date: bool = False

    @model_validator(mode="after")
    def validate_date_override(self):
        if "purchase_date" in self.model_fields_set and self.purchase_date is None:
            raise ValueError("purchase_date cannot be null; set reset_purchase_date to restore the original date")
        if "purchase_date" in self.model_fields_set and self.reset_purchase_date:
            raise ValueError("Cannot specify both purchase_date and reset_purchase_date")
        return self


class RuleIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    pattern: str = Field(min_length=1, max_length=512)
    category_id: str | None = None
    spend_type: Literal["regular", "exceptional"] = "regular"
    kind: Literal["expense", "refund", "income", "transfer", "interest"] | None = None
    priority: int = Field(default=100, ge=0, le=10000)

    @field_validator("name")
    @classmethod
    def trim_name(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Rule name cannot be blank")
        return value

    @field_validator("pattern")
    @classmethod
    def safe_pattern(cls, value: str) -> str:
        if len(value) > 512:
            raise ValueError("Regex too long")
        try:
            compile_re2(value)
        except Exception as exc:
            raise ValueError("Unsupported or invalid RE2 expression") from exc
        return value


class RulePatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    pattern: str | None = Field(default=None, min_length=1, max_length=512)
    category_id: str | None = None
    spend_type: Literal["regular", "exceptional"] | None = None
    kind: Literal["expense", "refund", "income", "transfer", "interest"] | None = None
    priority: int | None = Field(default=None, ge=0, le=10000)
    enabled: bool | None = None

    @field_validator("pattern")
    @classmethod
    def safe_pattern(cls, value: str | None) -> str | None:
        if value is not None:
            try:
                compile_re2(value)
            except Exception as exc:
                raise ValueError("Unsupported or invalid RE2 expression") from exc
        return value


class RuleFromTransactionIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    pattern: str = Field(min_length=1, max_length=512)
    category_id: str | None = None
    spend_type: Literal["regular", "exceptional"] | None = None
    kind: Literal["expense", "refund", "income", "transfer", "interest"] | None = None

    @field_validator("name")
    @classmethod
    def trim_name(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Rule name cannot be blank")
        return value

    @field_validator("pattern")
    @classmethod
    def safe_pattern(cls, value: str) -> str:
        try:
            compile_re2(value)
        except Exception as exc:
            raise ValueError("Unsupported or invalid RE2 expression") from exc
        return value


class AISuggestionIn(BaseModel):
    model_config = {"extra": "forbid"}
    name: str = Field(min_length=1, max_length=120)
    pattern: str = Field(min_length=1, max_length=512)
    category_id: str | None = None
    spend_type: Literal["regular", "exceptional"] = "regular"
    kind: Literal["expense", "refund", "income", "transfer", "interest"] | None = None
    rationale: str = Field(default="", max_length=500)
    confidence: Literal["high", "medium"] = "high"
    sample_transaction_ids: list[str] = Field(default_factory=list, max_length=25)
    source_model: str | None = Field(default=None, max_length=80)

    @field_validator("name")
    @classmethod
    def trim_name(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Suggestion name cannot be blank")
        return value

    @field_validator("rationale")
    @classmethod
    def trim_rationale(cls, value: str) -> str:
        return value.strip()

    @field_validator("pattern")
    @classmethod
    def safe_pattern(cls, value: str) -> str:
        try:
            compile_re2(value)
        except Exception as exc:
            raise ValueError("Unsupported or invalid RE2 expression") from exc
        return value


class AISuggestionApproveIn(BaseModel):
    model_config = {"extra": "forbid"}
    name: str | None = Field(default=None, min_length=1, max_length=120)
    pattern: str | None = Field(default=None, min_length=1, max_length=512)
    category_id: str | None = None
    spend_type: Literal["regular", "exceptional"] | None = None
    kind: Literal["expense", "refund", "income", "transfer", "interest"] | None = None

    @field_validator("name")
    @classmethod
    def trim_name(cls, value: str | None) -> str | None:
        if value is not None:
            value = value.strip()
            if not value:
                raise ValueError("Rule name cannot be blank")
        return value

    @field_validator("pattern")
    @classmethod
    def safe_pattern(cls, value: str | None) -> str | None:
        if value is not None:
            try:
                compile_re2(value)
            except Exception as exc:
                raise ValueError("Unsupported or invalid RE2 expression") from exc
        return value


class AllocationIn(BaseModel):
    start_month: str = Field(pattern=r"^\d{4}-(0[1-9]|1[0-2])$")
    end_month_exclusive: str = Field(pattern=r"^\d{4}-(0[1-9]|1[0-2])$")

    @model_validator(mode="after")
    def validate_range(self):
        start = month_index(self.start_month)
        end = month_index(self.end_month_exclusive)
        if end <= start or end - start > 60:
            raise ValueError("Allocation period must be between 1 and 60 months")
        return self


class CategoryBudgetItemIn(BaseModel):
    model_config = {"extra": "forbid"}
    category_id: str = Field(min_length=1, max_length=100)
    is_essential: bool = Field(strict=True)
    monthly_budget_minor: int | None = Field(default=None, strict=True, ge=1, le=100_000_000_000)


class BudgetsPutIn(BaseModel):
    model_config = {"extra": "forbid"}
    items: list[CategoryBudgetItemIn] = Field(max_length=200)

    @model_validator(mode="after")
    def check_unique_categories(self):
        seen: set[str] = set()
        for item in self.items:
            if item.category_id in seen:
                raise ValueError("Duplicate category_id in budget items")
            seen.add(item.category_id)
        return self


T = TypeVar("T")


class MetaOut(BaseModel):
    request_id: str


class Envelope(BaseModel, Generic[T]):
    data: T
    meta: MetaOut


class HealthReadyOut(BaseModel):
    status: str
    app: str


class ContextFeaturesOut(BaseModel):
    plaid: bool
    jex: bool
    imports: bool


class ContextOut(BaseModel):
    name: str
    currency: str
    timezone: str
    date_basis: str
    features: ContextFeaturesOut


class AccountOut(BaseModel):
    id: str
    name: str
    owner: str
    kind: str


class CategoryOut(BaseModel):
    id: str
    name: str


class AllocationSummaryOut(BaseModel):
    start_month: str
    end_month_exclusive: str


class AllocationOut(BaseModel):
    transaction_id: str
    start_month: str
    end_month_exclusive: str
    monthly_minor: list[int]


class TransactionOut(BaseModel):
    id: str
    account_id: str
    account_name: str
    amount_minor: int
    currency: str
    purchase_date: str
    source_purchase_date: str | None = None
    posted_date: str | None
    date_provenance: str
    date_locked: bool = False
    description: str
    merchant: str | None
    kind: str
    category_id: str | None
    category: str
    spend_type: str
    event: str | None
    source: str
    status: str
    rule_locked: bool
    can_delete: bool
    recurring_id: str | None
    allocation: AllocationSummaryOut | None


class TransactionSearchOut(BaseModel):
    items: list[TransactionOut]
    total: int
    offset: int
    limit: int


class RecurringExpenseOut(BaseModel):
    id: str
    account_id: str
    account_name: str
    amount_minor: int
    currency: str
    kind: str
    description: str
    category_id: str | None
    category: str
    spend_type: str
    start_date: str
    end_date: str | None
    next_date: str | None
    active: bool
    version: int


class MonthlyActualTotalsOut(BaseModel):
    regular_minor: int
    exceptional_minor: int
    total_expense_minor: int
    income_minor: int
    recorded_surplus_minor: int


class MonthlyNormalizedTotalsOut(BaseModel):
    regular_minor: int
    exceptional_minor: int
    total_expense_minor: int


class MonthlyCategoryTotalOut(BaseModel):
    category_id: str
    actual_minor: int
    normalized_minor: int


class MonthlyReportOut(BaseModel):
    month: str
    currency: str
    timezone: str
    actual: MonthlyActualTotalsOut
    normalized: MonthlyNormalizedTotalsOut
    basis: Literal["actual", "normalized"]
    by_category: list[MonthlyCategoryTotalOut]
    transactions: int


class TrendBucketOut(BaseModel):
    month: str
    record_count: int
    regular_expense_minor: int
    exceptional_expense_minor: int
    regular_refund_minor: int
    exceptional_refund_minor: int
    income_minor: int
    interest_minor: int
    transfer_in_minor: int
    transfer_out_minor: int


class TrendMonthPointOut(TrendBucketOut):
    is_current_month: bool
    coverage: str


class TrendCategorySeriesOut(BaseModel):
    id: str
    name: str
    months: list[TrendBucketOut]


class TrendsReportOut(BaseModel):
    currency: str
    timezone: str
    basis: Literal["actual", "normalized"]
    start_month: str
    end_month: str
    months: list[TrendMonthPointOut]
    categories: list[TrendCategorySeriesOut]
    warnings: list[str]


class TrendItemOut(TransactionOut):
    contribution_minor: int


class TrendItemsOut(BaseModel):
    items: list[TrendItemOut]
    total: int
    total_contribution_minor: int
    offset: int
    limit: int


class CategoryBudgetOut(BaseModel):
    category_id: str
    category_name: str
    is_essential: bool
    monthly_budget_minor: int | None


class MonthPaceOut(BaseModel):
    state: Literal["past", "current", "future"]
    day_of_month: int | None
    days_in_month: int
    elapsed_ratio_bps: int


class BudgetSummaryOut(BaseModel):
    has_budgets: bool
    budgeted_count: int
    total_budget_minor: int
    total_budgeted_spent_minor: int
    non_essential_budget_minor: int
    non_essential_budgeted_spent_minor: int
    non_essential_unbudgeted_spent_minor: int
    non_essential_total_spent_minor: int
    non_essential_3mo_avg_minor: int | None
    essential_budget_minor: int
    essential_budgeted_spent_minor: int
    essential_unbudgeted_spent_minor: int
    essential_total_spent_minor: int
    uncategorized_regular_spent_minor: int
    regular_total_spent_minor: int
    exceptional_total_spent_minor: int
    overall_total_spent_minor: int


class BudgetCategoryRowOut(BaseModel):
    category_id: str
    category_name: str
    is_essential: bool
    monthly_budget_minor: int | None
    regular_spent_minor: int
    exceptional_spent_minor: int
    prior_3mo_regular_avg_minor: int
    tx_count: int


class BudgetSpotlightItemOut(TransactionOut):
    contribution_minor: int


class BudgetReportOut(BaseModel):
    month: str
    currency: str
    timezone: str
    basis: Literal["actual", "normalized"]
    pace: MonthPaceOut
    summary: BudgetSummaryOut
    categories: list[BudgetCategoryRowOut]
    exceptional_items: list[BudgetSpotlightItemOut]
    large_regular_items: list[BudgetSpotlightItemOut]


class RuleSuggestionOut(BaseModel):
    transaction_id: str
    description: str
    merchant: str | None
    kind: str
    category_id: str | None
    category: str
    spend_type: str
    suggested_pattern: str


class RuleSummaryOut(BaseModel):
    id: str
    name: str
    pattern: str
    category_id: str | None
    spend_type: str
    kind: str | None
    changed: int | None = None


class RuleOut(RuleSummaryOut):
    priority: int
    enabled: bool


class RuleApplyOut(BaseModel):
    changed: int


class DismissedOut(BaseModel):
    dismissed: bool


class DeletedOut(BaseModel):
    deleted: bool


class ImportErrorOut(BaseModel):
    row: int
    error: str


class ImportSampleRowOut(BaseModel):
    row: int
    purchase_date: str
    amount_minor: int
    description: str
    kind: str


class ImportPreviewOut(BaseModel):
    import_id: str
    state: str
    account_name: str
    candidate_count: int
    error_count: int
    errors: list[ImportErrorOut]
    sample: list[ImportSampleRowOut]
    sign_convention: str
    warning: str


class ImportCommitOut(BaseModel):
    import_id: str
    state: str
    created: int
    warning: str


class PlaidAccountSummaryOut(BaseModel):
    name: str
    mask: str | None
    subtype: str | None


class PlaidConnectionSummaryOut(BaseModel):
    id: str
    institution_name: str
    state: str
    update_status: str | None
    last_success_at: str | None
    accounts: list[PlaidAccountSummaryOut]


class PlaidStatusOut(BaseModel):
    configured: bool
    environment: str | None
    history_days_requested: int
    connections: list[PlaidConnectionSummaryOut]


class PlaidLinkTokenOut(BaseModel):
    link_token: str
    expiration: str | None
    history_days_requested: int


class PlaidExchangedAccountOut(BaseModel):
    id: str
    name: str
    kind: str


class PlaidExchangeOut(BaseModel):
    connection_id: str
    institution_name: str
    accounts: list[PlaidExchangedAccountOut]


class PlaidSyncResultOut(BaseModel):
    added: int
    modified: int
    removed: int
    skipped: int
    update_status: str | None
    has_cursor: bool


class JobErrorOut(BaseModel):
    code: str
    message: str


class PlaidSyncJobOut(BaseModel):
    id: str
    connection_id: str
    state: Literal["running", "succeeded", "failed"]
    created_at: str
    finished_at: str | None
    result: PlaidSyncResultOut | None
    error: JobErrorOut | None


def month_index(month: str) -> int:
    year, m = map(int, month.split("-"))
    return year * 12 + m - 1


def month_name(index: int) -> str:
    return f"{index // 12:04d}-{index % 12 + 1:02d}"


def plaid_configuration() -> tuple[dict[str, str], Fernet] | None:
    secrets_dir = Path(os.environ.get("CLONARCH_SECRETS_DIR", ROOT / ".secrets")).resolve()
    config_path = secrets_dir / "plaid.json"
    key_path = secrets_dir / "plaid-fernet.key"
    if not config_path.is_file() or not key_path.is_file():
        return None
    if config_path.stat().st_mode & 0o077 or key_path.stat().st_mode & 0o077:
        raise RuntimeError("Plaid credential files must be private (mode 0600)")
    config = json.loads(config_path.read_text())
    if config.get("environment") != "production" or not config.get("client_id") or not config.get("secret"):
        raise RuntimeError("Plaid configuration must contain Trial Production credentials")
    return config, Fernet(key_path.read_bytes().strip())


def plaid_api(endpoint: str, payload: dict[str, Any]) -> dict[str, Any]:
    configured = plaid_configuration()
    if not configured:
        raise HTTPException(409, "Plaid credentials are not configured on this VM")
    config, _ = configured
    # Plaid Trial uses Production. API host is fixed; the frontend cannot select an endpoint.
    body = {"client_id": config["client_id"], "secret": config["secret"], **payload}
    request = urllib.request.Request(
        f"https://production.plaid.com/{endpoint.lstrip('/')}",
        data=json.dumps(body, separators=(",", ":")).encode(),
        headers={"Content-Type": "application/json", "Plaid-Version": "2020-09-14"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=40) as response:
            raw = response.read(8 * 1024 * 1024 + 1)
        if len(raw) > 8 * 1024 * 1024:
            raise HTTPException(502, "Plaid response exceeded the configured size limit")
        return json.loads(raw, parse_float=Decimal)
    except urllib.error.HTTPError as exc:
        try:
            error = json.loads(exc.read(65536))
            code = str(error.get("error_code", "PLAID_ERROR"))[:80]
        except Exception:
            code = "PLAID_ERROR"
        raise HTTPException(502, f"Plaid request failed ({code}); check connection status") from None
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
        raise HTTPException(503, "Plaid could not be reached; retry later") from None


def allocate(amount_minor: int, months: int) -> list[int]:

    quotient, remainder = divmod(abs(amount_minor), months)
    sign = -1 if amount_minor < 0 else 1
    return [sign * (quotient + (i < remainder)) for i in range(months)]


def db_session():
    with SessionLocal() as session:
        yield session


def envelope(data: Any, request: Request, revision: int | None = None):
    result = {"data": data, "meta": {"request_id": request.state.request_id}}
    if revision is not None:
        result["meta"]["ledger_revision"] = revision
    return result


def is_manual_only(tx: Transaction, db: Session) -> bool:
    return tx.source in {"manual", "manual_recurring"} and db.scalar(
        select(PlaidTransactionSource.external_transaction_id)
        .where(PlaidTransactionSource.transaction_id == tx.id).limit(1)
    ) is None


def tx_dicts(rows: list[Transaction], db: Session) -> list[dict[str, Any]]:
    if not rows:
        return []
    tx_ids = [tx.id for tx in rows]
    account_ids = {tx.account_id for tx in rows}
    category_ids = {tx.category_id for tx in rows if tx.category_id}
    accounts_map = {a.id: a for a in db.scalars(select(Account).where(Account.id.in_(account_ids))).all()}
    categories_map = ({c.id: c for c in db.scalars(select(Category).where(Category.id.in_(category_ids))).all()}
                      if category_ids else {})
    allocations_map = {a.transaction_id: a for a in db.scalars(
        select(Allocation).where(Allocation.transaction_id.in_(tx_ids))).all()}
    plaid_tx_ids = set(db.scalars(
        select(PlaidTransactionSource.transaction_id).where(PlaidTransactionSource.transaction_id.in_(tx_ids))).all())
    recurring_map = {occ.transaction_id: occ.recurring_id for occ in db.scalars(
        select(RecurringOccurrence).where(RecurringOccurrence.transaction_id.in_(tx_ids))).all()}
    result = []
    for tx in rows:
        category = categories_map.get(tx.category_id) if tx.category_id else None
        account = accounts_map.get(tx.account_id)
        allocation = allocations_map.get(tx.id)
        can_delete = tx.status != "deleted" and tx.source in {"manual", "manual_recurring"} and tx.id not in plaid_tx_ids
        result.append({
            "id": tx.id, "account_id": tx.account_id, "account_name": account.name if account else "Unknown",
            "amount_minor": tx.amount_minor, "currency": "USD", "purchase_date": tx.purchase_date.isoformat(),
            "source_purchase_date": tx.source_purchase_date.isoformat() if tx.source_purchase_date else None,
            "posted_date": tx.posted_date.isoformat() if tx.posted_date else None,
            "date_provenance": ("user" if tx.date_locked else
                                "manual_purchase" if tx.source == "manual_recurring" else
                                "posted_income" if tx.kind in {"income", "interest"} and tx.posted_date else
                                "posted_fallback" if tx.posted_date and tx.purchase_date == tx.posted_date else "purchase_date"),
            "date_locked": bool(tx.date_locked),
            "description": tx.description, "merchant": tx.merchant, "kind": tx.kind,
            "category_id": tx.category_id, "category": category.name if category else "Uncategorized",
            "spend_type": tx.spend_type, "event": tx.event, "source": tx.source, "status": tx.status,
            "rule_locked": tx.rule_locked, "can_delete": can_delete,
            "recurring_id": recurring_map.get(tx.id),
            "allocation": ({"start_month": allocation.start_month, "end_month_exclusive": allocation.end_month_exclusive}
                           if allocation else None),
        })
    return result


def tx_dict(tx: Transaction, db: Session) -> dict[str, Any]:
    return tx_dicts([tx], db)[0]


def _rule_kind_compatible(kind: str | None, amount_minor: int) -> bool:
    if kind == "expense" and amount_minor > 0:
        return False
    if kind in {"income", "refund"} and amount_minor < 0:
        return False
    return True


def load_compiled_rules(db: Session) -> list[tuple[Rule, Any]]:
    rules = db.scalars(select(Rule).where(Rule.enabled.is_(True)).order_by(Rule.priority, Rule.id)).all()
    compiled_rules: list[tuple[Rule, Any]] = []
    for rule in rules:
        try:
            compiled_rules.append((rule, compile_re2(rule.pattern)))
        except Exception:
            logging.getLogger(__name__).warning("Skipping invalid RE2 rule %s", rule.id)
    return compiled_rules


def apply_rules(tx: Transaction, db: Session, compiled_rules: list[tuple[Rule, Any]] | None = None,
                *, force: bool = False) -> bool:
    if tx.rule_locked and not force:
        return False
    if compiled_rules is None:
        compiled_rules = load_compiled_rules(db)
    text = tx.description.casefold()[:4096]
    texts = [text]
    if tx.merchant and tx.merchant.casefold() != text:
        texts.append(tx.merchant.casefold()[:4096])
    for rule, compiled in compiled_rules:
        if any(compiled.search(value) for value in texts):
            tx.category_id = rule.category_id
            tx.spend_type = rule.spend_type
            if tx.spend_type == "regular":
                tx.event = None
            if rule.kind and _rule_kind_compatible(rule.kind, tx.amount_minor):
                tx.kind = rule.kind
            if force:
                tx.rule_locked = False
            return True
    return False


def validate_tx(payload: TransactionIn, db: Session):
    if not db.get(Account, payload.account_id):
        raise HTTPException(422, "Unknown account")
    if payload.category_id and not db.get(Category, payload.category_id):
        raise HTTPException(422, "Unknown category")


def seed(db: Session):
    if not db.scalar(select(Account.id).limit(1)):
        for name, owner, kind in [
            ("Chase Card 1", "Household", "credit_card"), ("Chase Card 2", "Household", "credit_card"),
            ("Amex Card 1", "Household", "credit_card"), ("Amex Card 2", "Household", "credit_card"),
            ("Chase Checking", "Owner", "checking"),
        ]:
            db.add(Account(name=name, owner=owner, kind=kind))
    if not db.scalar(select(Category.id).limit(1)):
        for name in ["Groceries", "Dining", "Housing", "Utilities", "Transport", "Health", "Shopping",
                     "Subscriptions", "Insurance", "Travel", "Home maintenance", "Other"]:
            db.add(Category(name=name))
    db.commit()


def household_today() -> date:
    return datetime.now(ZoneInfo(TIMEZONE)).date()


def next_monthly_date(start: date, current: date) -> date | None:
    year, month = current.year + (current.month == 12), current.month % 12 + 1
    if year > 9999:
        return None
    return date(year, month, min(start.day, calendar.monthrange(year, month)[1]))


def materialize_recurring(db: Session, today: date, recurring_id: str | None = None) -> int:
    """Caller holds BEGIN IMMEDIATE; occurrences + cursor commit together, without provider calls."""
    stmt = select(RecurringExpense).where(RecurringExpense.active.is_(True), RecurringExpense.next_date <= today)
    if recurring_id is not None:
        stmt = stmt.where(RecurringExpense.id == recurring_id)
    created = 0
    for schedule in db.scalars(stmt).all():
        while schedule.next_date and schedule.next_date <= today:
            due = schedule.next_date
            if schedule.end_date and due > schedule.end_date:
                break
            if not db.get(RecurringOccurrence, (schedule.id, due)):
                tx = Transaction(account_id=schedule.account_id, amount_minor=schedule.amount_minor,
                                 purchase_date=due, posted_date=due, description=schedule.description,
                                 kind="expense", category_id=schedule.category_id, spend_type=schedule.spend_type,
                                 source="manual_recurring", status="posted", rule_locked=True, rule_reviewed=True)
                db.add(tx)
                db.flush()
                db.add(RecurringOccurrence(recurring_id=schedule.id, purchase_date=due, transaction_id=tx.id))
                created += 1
            schedule.next_date = next_monthly_date(schedule.start_date, due)
        if schedule.end_date and schedule.next_date and schedule.next_date > schedule.end_date:
            schedule.next_date = None
    return created


def catch_up_recurring() -> int:
    with SessionLocal() as db:
        db.connection().exec_driver_sql("BEGIN IMMEDIATE")
        created = materialize_recurring(db, household_today())
        db.commit()
        return created


def recurring_worker(stop: threading.Event):
    while not stop.wait(60):
        try:
            catch_up_recurring()
        except Exception as exc:
            # Do not log statements/parameters containing financial descriptions.
            logging.getLogger(__name__).error("Recurring expense generation failed (%s); will retry in 60 seconds", type(exc).__name__)


@asynccontextmanager
async def lifespan(_: FastAPI):
    os.umask(0o077)
    configure_sqlite_engine(engine)
    with engine.begin() as conn:
        conn.exec_driver_sql("PRAGMA journal_mode=WAL")
        conn.exec_driver_sql("PRAGMA foreign_keys=ON")
        conn.exec_driver_sql("PRAGMA busy_timeout=20000")
    Base.metadata.create_all(engine)
    with engine.begin() as conn:
        transaction_columns = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(transactions)")}
        if "rule_reviewed" not in transaction_columns:
            conn.exec_driver_sql("ALTER TABLE transactions ADD COLUMN rule_reviewed BOOLEAN NOT NULL DEFAULT 0")
        if "source_purchase_date" not in transaction_columns:
            conn.exec_driver_sql("ALTER TABLE transactions ADD COLUMN source_purchase_date DATE")
        if "date_locked" not in transaction_columns:
            conn.exec_driver_sql("ALTER TABLE transactions ADD COLUMN date_locked BOOLEAN NOT NULL DEFAULT 0")
        rule_columns = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(rules)")}
        if "kind" not in rule_columns:
            conn.exec_driver_sql("ALTER TABLE rules ADD COLUMN kind VARCHAR(20)")
        conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_transactions_status_purchase_date ON transactions (status, purchase_date)")
        conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_transactions_account_id ON transactions (account_id)")
        conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_transactions_category_id ON transactions (category_id)")
        conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_plaid_tx_sources_transaction_id ON plaid_transaction_sources (transaction_id)")
        conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_recurring_expenses_active_next_date ON recurring_expenses (active, next_date)")
        conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_ai_rule_suggestions_status_created ON ai_rule_suggestions (status, created_at)")
        conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_ai_rule_suggestions_fingerprint ON ai_rule_suggestions (fingerprint)")
    with SessionLocal() as db:
        seed(db)
    catch_up_recurring()
    stop = threading.Event()
    worker = threading.Thread(target=recurring_worker, args=(stop,), name="clonarch-recurring", daemon=True)
    worker.start()
    try:
        yield
    finally:
        stop.set()
        worker.join(timeout=5)
        engine.dispose()


app = FastAPI(title="Clonarch", version="0.1.0", lifespan=lifespan, docs_url=None, redoc_url=None)


@app.middleware("http")
async def browser_safety(request: Request, call_next):
    request.state.request_id = str(uuid.uuid4())
    if not _host_is_allowed(request.headers.get("host"), ALLOWED_HOSTS):
        return JSONResponse(
            {"error": {"code": "INVALID_HOST", "message": "Invalid host header"}},
            status_code=400,
            headers={"Cache-Control": "no-store"},
        )
    raw_origin = request.headers.get("origin")
    origin = raw_origin.strip().rstrip("/").lower() if raw_origin else None
    if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
        session_id = request.cookies.get("clonarch_session")
        token = request.headers.get("x-csrf-token")
        expected = _get_valid_csrf(session_id) if session_id else None
        if origin not in ALLOWED_ORIGINS or not expected or not token or not secrets.compare_digest(expected, token):
            return JSONResponse(
                {"error": {"code": "CSRF_REJECTED", "message": "Refresh Clonarch and retry"}},
                status_code=403,
                headers={"Cache-Control": "no-store"},
            )
    elif origin is not None and origin not in ALLOWED_ORIGINS:
        return JSONResponse(
            {"error": {"code": "FOREIGN_ORIGIN", "message": "Cross-origin requests are not allowed"}},
            status_code=403,
            headers={"Cache-Control": "no-store"},
        )
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self' https://cdn.plaid.com; style-src 'self' 'unsafe-inline'; connect-src 'self' https://*.plaid.com; frame-src https://*.plaid.com; img-src 'self' data: https://*.plaid.com; frame-ancestors 'none'; base-uri 'self'"
    return response


@app.get("/api/v1/context", response_model=Envelope[ContextOut])
def context(request: Request, response: Response):
    session_id, csrf = _issue_csrf_session(request.cookies.get("clonarch_session"))
    response.set_cookie(
        "clonarch_session", session_id, httponly=True, samesite="strict",
        secure=_is_https_request(request), max_age=CSRF_TTL_SECONDS, path="/",
    )
    response.headers["X-CSRF-Token"] = csrf
    return envelope({"name": "Clonarch", "currency": "USD", "timezone": TIMEZONE,
                     "date_basis": "purchase date; posted fallback shown",
                     "features": {"plaid": plaid_configuration() is not None, "jex": False, "imports": True}}, request)


def utc_iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.replace(tzinfo=timezone.utc).isoformat().replace("+00:00", "Z")


@app.get("/api/v1/plaid/status", response_model=Envelope[PlaidStatusOut])
def plaid_status(request: Request, db: Session = Depends(db_session)):
    configured = plaid_configuration() is not None
    rows = db.scalars(select(PlaidConnection).order_by(PlaidConnection.created_at)).all()
    all_links = db.scalars(select(PlaidAccountLink)).all()
    account_ids = {link.account_id for link in all_links}
    accounts_map = ({a.id: a for a in db.scalars(select(Account).where(Account.id.in_(account_ids))).all()}
                    if account_ids else {})
    links_by_conn: dict[str, list[PlaidAccountLink]] = {}
    for link in all_links:
        links_by_conn.setdefault(link.connection_id, []).append(link)
    return envelope({"configured": configured, "environment": "production" if configured else None,
                     "history_days_requested": 365, "connections": [{
                         "id": c.id, "institution_name": c.institution_name or "Financial institution",
                         "state": c.state, "update_status": c.update_status,
                         "last_success_at": utc_iso(c.last_success_at),
                         "accounts": [{"name": (accounts_map[link.account_id].name if link.account_id in accounts_map else "Account"),
                                       "mask": link.mask, "subtype": link.subtype}
                                      for link in links_by_conn.get(c.id, [])]
                     } for c in rows]}, request)


@app.post("/api/v1/plaid/link-token", response_model=Envelope[PlaidLinkTokenOut])
def plaid_link_token(request: Request):
    response = plaid_api("link/token/create", {
        "client_name": "Clonarch", "user": {"client_user_id": "clonarch-household-v1"},
        "products": ["transactions"], "country_codes": ["US"], "language": "en",
        "transactions": {"days_requested": 365}
    })
    return envelope({"link_token": response["link_token"], "expiration": response.get("expiration"),
                     "history_days_requested": 365}, request)


@app.post("/api/v1/plaid/exchange", response_model=Envelope[PlaidExchangeOut])
def plaid_exchange(payload: PlaidExchangeIn, request: Request, db: Session = Depends(db_session)):
    public_token = payload.public_token
    metadata = payload.metadata if isinstance(payload.metadata, dict) else {}
    raw_institution = metadata.get("institution")
    institution_meta = raw_institution if isinstance(raw_institution, dict) else {}
    configured = plaid_configuration()
    if not configured:
        raise HTTPException(409, "Plaid credentials are not configured")
    _, fernet = configured
    exchanged = plaid_api("item/public_token/exchange", {"public_token": public_token})
    item_id = exchanged.get("item_id")
    access_token = exchanged.get("access_token")
    if not isinstance(item_id, str) or not isinstance(access_token, str):
        raise HTTPException(502, "Plaid returned an invalid connection response")
    connection = db.scalar(select(PlaidConnection).where(PlaidConnection.item_id == item_id))
    if connection:
        raise HTTPException(409, "This Plaid connection is already saved; use the existing connection")
    accounts_response = plaid_api("accounts/get", {"access_token": access_token})
    connection = PlaidConnection(item_id=item_id,
                                 institution_id=str(institution_meta.get("institution_id") or "")[:100] or None,
                                 institution_name=str(institution_meta.get("name") or "")[:160] or None,
                                 access_token_encrypted=fernet.encrypt(access_token.encode()).decode(), state="active")
    db.add(connection)
    db.flush()
    saved_accounts: list[Account] = []
    institution = connection.institution_name or "Plaid"
    for provider_account in accounts_response.get("accounts", []):
        external_id = provider_account.get("account_id")
        if not isinstance(external_id, str):
            continue
        existing = db.scalar(select(PlaidAccountLink).where(PlaidAccountLink.external_account_id == external_id))
        if existing:
            existing_account = db.get(Account, existing.account_id)
            if existing_account:
                saved_accounts.append(existing_account)
            continue
        account_type = provider_account.get("type")
        subtype = str(provider_account.get("subtype") or "")[:50]
        is_card = account_type == "credit"
        kind = "credit_card" if is_card else ("checking" if account_type == "depository" and subtype == "checking" else "other")
        mask = str(provider_account.get("mask") or "")[-4:] or None
        display = str(provider_account.get("name") or provider_account.get("official_name") or "Account")[:70]
        label = f"{institution} · {display}" + (f" ····{mask}" if mask else "")
        account = Account(name=label[:100], owner="Household" if is_card else "Owner", kind=kind)
        db.add(account)
        db.flush()
        link = PlaidAccountLink(connection_id=connection.id, external_account_id=external_id,
                                account_id=account.id, mask=mask, subtype=subtype or None)
        db.add(link)
        saved_accounts.append(account)
    db.commit()
    return envelope({"connection_id": connection.id, "institution_name": institution,
                     "accounts": [{"id": account.id, "name": account.name, "kind": account.kind}
                                  for account in saved_accounts]}, request)


def sync_plaid_connection(connection: PlaidConnection, db: Session) -> dict[str, Any]:
    configured = plaid_configuration()
    if not configured:
        raise HTTPException(409, "Plaid credentials are not configured")
    _, fernet = configured
    try:
        access_token = fernet.decrypt(connection.access_token_encrypted.encode()).decode()
    except (InvalidToken, ValueError):
        raise HTTPException(500, "Could not decrypt Plaid connection token; check the local key file") from None
    starting_cursor = connection.cursor
    # Plaid can mutate a transaction set while a multi-page sync is in progress.
    # In that case it rejects subsequent pages; discard the staged pages and replay
    # the complete update from its original cursor, as required by the Sync contract.
    for restart in range(3):
        cursor = starting_cursor
        added: list[dict[str, Any]] = []
        modified: list[dict[str, Any]] = []
        removed: list[dict[str, Any]] = []
        update_status = None
        try:
            for _ in range(1000):
                body: dict[str, Any] = {"access_token": access_token, "count": 500}
                if cursor:
                    body["cursor"] = cursor
                page = plaid_api("transactions/sync", body)
                added.extend(page.get("added", []))
                modified.extend(page.get("modified", []))
                removed.extend(page.get("removed", []))
                cursor = page.get("next_cursor", cursor)
                update_status = page.get("transactions_update_status", update_status)
                if not page.get("has_more"):
                    break
            else:
                raise HTTPException(502, "Plaid history exceeded the safe pagination limit; no updates were applied")
            break
        except HTTPException as exc:
            mutation_error = "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" in str(exc.detail)
            if not mutation_error or restart == 2:
                raise
            time.sleep(0.25)


    links = {link.external_account_id: link for link in db.scalars(
        select(PlaidAccountLink).where(PlaidAccountLink.connection_id == connection.id)).all()}
    linked_account_ids = {link.account_id for link in links.values()}
    accounts_by_id = ({a.id: a for a in db.scalars(select(Account).where(Account.id.in_(linked_account_ids))).all()}
                      if linked_account_ids else {})
    compiled_rules = load_compiled_rules(db)
    replaced_pending: set[str] = set()
    added_count = modified_count = removed_count = skipped = 0
    for row, is_added in [(r, True) for r in added] + [(r, False) for r in modified]:
        external_account_id = row.get("account_id")
        account_link = links.get(external_account_id)
        external_id = row.get("transaction_id")
        account = accounts_by_id.get(account_link.account_id) if account_link else None
        if not account_link or not account or not isinstance(external_id, str):
            skipped += 1
            continue
        iso_currency = row.get("iso_currency_code") or "USD"
        if iso_currency != "USD":
            skipped += 1
            continue
        try:
            pla_amount = Decimal(str(row.get("amount")))
            cents = pla_amount * 100
            if cents != cents.to_integral_value():
                raise ValueError("non-cent amount")
            amount_minor = -int(cents)
            raw_date = row.get("date")
            purchase = date.fromisoformat(str(row.get("authorized_date") or raw_date))
            posted = date.fromisoformat(str(raw_date)) if not row.get("pending") and raw_date else None
        except (ValueError, InvalidOperation, TypeError):
            skipped += 1
            continue
        description = str(row.get("name") or row.get("original_description") or "Plaid transaction")[:500]
        merchant = str(row.get("merchant_name") or "")[:200] or None
        is_pending = bool(row.get("pending"))
        source = db.get(PlaidTransactionSource, external_id)
        pending_id = row.get("pending_transaction_id")
        pending_source = None
        if source is None and isinstance(pending_id, str) and pending_id:
            pending_source = db.get(PlaidTransactionSource, pending_id)
            if pending_source:
                source = pending_source
                replaced_pending.add(pending_id)
        tx = db.get(Transaction, source.transaction_id) if source else None
        if tx is None:
            # Only the explicit, owner-approved duplicate-Item maintenance path
            # can create these markers. Reuse each preserved source once when
            # its canonical feed later supplies exactly the same posted record.
            # This is NOT general cross-account or fuzzy transaction deduping.
            preserved = db.scalar(select(Transaction).where(
                Transaction.account_id == account_link.account_id,
                Transaction.source == "plaid_reconciled",
                Transaction.status == ("pending" if is_pending else "posted"),
                Transaction.currency == iso_currency,
                Transaction.amount_minor == amount_minor,
                or_(Transaction.purchase_date == purchase, Transaction.source_purchase_date == purchase),
                Transaction.posted_date == posted,
                Transaction.description == description,
            ).order_by(Transaction.id).limit(1)) if source is None else None
            if preserved:
                tx = preserved
            else:
                tx = Transaction(account_id=account_link.account_id, amount_minor=amount_minor,
                                 purchase_date=purchase, source_purchase_date=purchase, posted_date=posted,
                                 description=description, merchant=merchant, source="plaid",
                                 status="pending" if is_pending else "posted")
                db.add(tx)
                db.flush()
                if source is not None:
                    source.transaction_id = tx.id
        is_card = account.kind == "credit_card"
        classification_text = f"{description} {merchant or ''}".casefold()
        payment_hint = bool(re.search(r"\b(payment|autopay|payment thank you|credit card|cardmember|online payment|transfer)\b", classification_text))
        payroll_hint = bool(re.search(r"\b(payroll|paycheck|salary|direct deposit|employer)\b", classification_text))
        interest_hint = bool(re.search(r"\b(interest|interest earned|interest paid|interest credit|apy)\b", classification_text))
        if not is_card and amount_minor > 0 and interest_hint:
            kind = "interest"
        elif payment_hint:
            kind = "transfer"
        elif is_card:
            kind = "expense" if amount_minor < 0 else "refund"
        else:
            kind = "income" if amount_minor > 0 and payroll_hint else ("transfer" if amount_minor > 0 else "expense")
        tx.account_id = account_link.account_id
        tx.amount_minor = amount_minor
        tx.source_purchase_date = purchase
        if not tx.date_locked:
            tx.purchase_date = purchase
        tx.posted_date = posted
        tx.description = description
        tx.merchant = merchant
        if not tx.rule_locked:
            tx.kind = kind
        tx.status = "pending" if is_pending else "posted"
        tx.source = "plaid"
        if not tx.rule_locked:
            apply_rules(tx, db, compiled_rules)
        if pending_source is not None and not is_pending and external_id != pending_id:
            # Remove the superseded pending alias so a later sync's removed=[pending_id]
            # cannot mark the posted transaction as removed.
            db.delete(pending_source)
        if db.get(PlaidTransactionSource, external_id) is None:
            db.add(PlaidTransactionSource(external_transaction_id=external_id,
                                          account_id=account_link.account_id, transaction_id=tx.id))
        if is_added:
            added_count += 1
        else:
            modified_count += 1
    for row in removed:
        external_id = row.get("transaction_id")
        if not isinstance(external_id, str) or external_id in replaced_pending:
            continue
        source = db.get(PlaidTransactionSource, external_id)
        if source:
            tx = db.get(Transaction, source.transaction_id)
            if tx and tx.status != "removed":
                tx.status = "removed"
                removed_count += 1
    connection.cursor = cursor
    connection.update_status = update_status
    connection.last_success_at = utcnow()
    connection.last_error_code = None
    connection.state = "active"
    db.commit()
    return {"added": added_count, "modified": modified_count, "removed": removed_count,
            "skipped": skipped, "update_status": update_status, "has_cursor": bool(cursor)}


@app.get("/api/v1/plaid/connections", response_model=Envelope[PlaidStatusOut])
def plaid_connections(request: Request, db: Session = Depends(db_session)):
    return plaid_status(request, db)


def _prune_sync_jobs() -> None:
    if len(sync_jobs) <= MAX_SYNC_JOBS:
        return
    finished = [
        (job_id, job["created_at"])
        for job_id, job in sync_jobs.items()
        if job["state"] != "running"
    ]
    finished.sort(key=lambda item: item[1])
    for job_id, _ in finished[:max(0, len(sync_jobs) - MAX_SYNC_JOBS)]:
        sync_jobs.pop(job_id, None)


def _run_plaid_sync_job(job_id: str, connection_id: str) -> None:
    try:
        with SessionLocal() as db:
            connection = db.get(PlaidConnection, connection_id)
            if not connection:
                with sync_jobs_lock:
                    job = sync_jobs.get(job_id)
                    if job is not None:
                        job["state"] = "failed"
                        job["finished_at"] = utc_iso(utcnow())
                        job["error"] = {"code": "NOT_FOUND", "message": "Plaid connection not found"}
                return
            try:
                result = sync_plaid_connection(connection, db)
            except HTTPException as exc:
                db.rollback()
                connection = db.get(PlaidConnection, connection_id)
                if connection:
                    connection.last_error_code = str(exc.detail)[:100]
                    connection.state = "error" if exc.status_code >= 500 else connection.state
                    db.commit()
                with sync_jobs_lock:
                    job = sync_jobs.get(job_id)
                    if job is not None:
                        job["state"] = "failed"
                        job["finished_at"] = utc_iso(utcnow())
                        job["error"] = {"code": f"HTTP_{exc.status_code}", "message": str(exc.detail)[:200]}
                return
            except Exception as exc:
                db.rollback()
                logging.getLogger(__name__).error("Async Plaid sync job failed (%s)", type(exc).__name__)
                connection = db.get(PlaidConnection, connection_id)
                if connection:
                    connection.last_error_code = "SYNC_FAILED"
                    connection.state = "error"
                    db.commit()
                with sync_jobs_lock:
                    job = sync_jobs.get(job_id)
                    if job is not None:
                        job["state"] = "failed"
                        job["finished_at"] = utc_iso(utcnow())
                        job["error"] = {"code": "SYNC_FAILED", "message": "Plaid sync failed unexpectedly; check connection status"}
                return
            with sync_jobs_lock:
                job = sync_jobs.get(job_id)
                if job is not None:
                    job["state"] = "succeeded"
                    job["finished_at"] = utc_iso(utcnow())
                    job["result"] = result
    finally:
        plaid_sync_lock.release()


@app.post("/api/v1/plaid/{connection_id}/sync", response_model=Envelope[PlaidSyncResultOut])
def plaid_sync(connection_id: str, request: Request, db: Session = Depends(db_session)):
    connection = db.get(PlaidConnection, connection_id)
    if not connection:
        raise HTTPException(404, "Plaid connection not found")
    if not plaid_sync_lock.acquire(blocking=False):
        raise HTTPException(409, "A Plaid sync is already running; retry shortly")
    try:
        try:
            result = sync_plaid_connection(connection, db)
        except HTTPException as exc:
            db.rollback()
            connection = db.get(PlaidConnection, connection_id)
            if connection:
                connection.last_error_code = str(exc.detail)[:100]
                connection.state = "error" if exc.status_code >= 500 else connection.state
                db.commit()
            raise
        return envelope(result, request)
    finally:
        plaid_sync_lock.release()


@app.post("/api/v1/plaid/{connection_id}/sync-jobs", status_code=202, response_model=Envelope[PlaidSyncJobOut])
def start_plaid_sync_job(connection_id: str, request: Request, db: Session = Depends(db_session)):
    connection = db.get(PlaidConnection, connection_id)
    if not connection:
        raise HTTPException(404, "Plaid connection not found")
    if plaid_configuration() is None:
        raise HTTPException(409, "Plaid credentials are not configured")
    with sync_jobs_lock:
        for existing in sync_jobs.values():
            if existing["state"] == "running" and existing["connection_id"] == connection_id:
                return envelope(dict(existing), request)
        if not plaid_sync_lock.acquire(blocking=False):
            raise HTTPException(409, "A Plaid sync is already running; retry shortly")
        job_id = str(uuid.uuid4())
        job = {
            "id": job_id,
            "connection_id": connection_id,
            "state": "running",
            "created_at": utc_iso(utcnow()),
            "finished_at": None,
            "result": None,
            "error": None,
        }
        sync_jobs[job_id] = job
        _prune_sync_jobs()
        snapshot = dict(job)
    try:
        thread = threading.Thread(target=_run_plaid_sync_job, args=(job_id, connection_id), name=f"plaid-sync-{job_id[:8]}", daemon=True)
        thread.start()
    except Exception:
        with sync_jobs_lock:
            sync_jobs.pop(job_id, None)
        plaid_sync_lock.release()
        raise
    return envelope(snapshot, request)


@app.get("/api/v1/plaid/sync-jobs/{job_id}", response_model=Envelope[PlaidSyncJobOut])
def get_plaid_sync_job(job_id: str, request: Request):
    with sync_jobs_lock:
        job = sync_jobs.get(job_id)
        if not job:
            raise HTTPException(404, "Plaid sync job not found")
        snapshot = dict(job)
    return envelope(snapshot, request)


@app.get("/api/v1/health/ready", response_model=HealthReadyOut)
def health(db: Session = Depends(db_session)):
    db.execute(select(Account.id).limit(1))
    return {"status": "ready", "app": "Clonarch"}


@app.get("/api/v1/accounts", response_model=Envelope[list[AccountOut]])
def accounts(request: Request, db: Session = Depends(db_session)):
    rows = db.scalars(select(Account).order_by(Account.kind, Account.name)).all()
    return envelope([{"id": a.id, "name": a.name, "owner": a.owner, "kind": a.kind} for a in rows], request)


@app.post("/api/v1/accounts", status_code=201, response_model=Envelope[AccountOut])
def create_account(payload: AccountIn, request: Request, db: Session = Depends(db_session)):
    account = Account(name=payload.name, owner=payload.owner, kind=payload.kind)
    db.add(account)
    db.commit()
    return envelope({"id": account.id, "name": account.name, "owner": account.owner, "kind": account.kind}, request)


def recurring_dict(schedule: RecurringExpense, db: Session,
                   accounts_map: dict[str, Account] | None = None,
                   categories_map: dict[str, Category] | None = None) -> dict[str, Any]:
    account = accounts_map.get(schedule.account_id) if accounts_map is not None else db.get(Account, schedule.account_id)
    category = (categories_map.get(schedule.category_id) if categories_map is not None else db.get(Category, schedule.category_id)) if schedule.category_id else None
    return {"id": schedule.id, "account_id": schedule.account_id,
            "account_name": account.name if account else "Unknown",
            "amount_minor": schedule.amount_minor, "currency": "USD", "kind": "expense",
            "description": schedule.description, "category_id": schedule.category_id,
            "category": category.name if category else "Uncategorized", "spend_type": schedule.spend_type,
            "start_date": schedule.start_date.isoformat(),
            "end_date": schedule.end_date.isoformat() if schedule.end_date else None,
            "next_date": schedule.next_date.isoformat() if schedule.next_date and schedule.active else None,
            "active": schedule.active, "version": schedule.version}


def validate_recurring_category(category_id: str | None, db: Session):
    if category_id is not None:
        category = db.get(Category, category_id)
        if not category or category.archived:
            raise HTTPException(422, "Choose an active category")


@app.get("/api/v1/recurring-expenses", response_model=Envelope[list[RecurringExpenseOut]])
def recurring_expenses(request: Request, db: Session = Depends(db_session)):
    rows = db.scalars(select(RecurringExpense).order_by(RecurringExpense.created_at, RecurringExpense.id)).all()
    if not rows:
        return envelope([], request)
    account_ids = {row.account_id for row in rows}
    category_ids = {row.category_id for row in rows if row.category_id}
    accounts_map = {a.id: a for a in db.scalars(select(Account).where(Account.id.in_(account_ids))).all()}
    categories_map = ({c.id: c for c in db.scalars(select(Category).where(Category.id.in_(category_ids))).all()}
                      if category_ids else {})
    return envelope([recurring_dict(row, db, accounts_map, categories_map) for row in rows], request)


@app.post("/api/v1/recurring-expenses", status_code=201, response_model=Envelope[RecurringExpenseOut])
def create_recurring_expense(payload: RecurringExpenseIn, request: Request,
                             idempotency_key: uuid.UUID = Header(alias="Idempotency-Key"),
                             db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    schedule_id = str(idempotency_key)
    signature = payload.model_dump_json()
    existing = db.get(RecurringExpense, schedule_id)
    if existing:
        if existing.request_json != signature:
            raise HTTPException(409, "This request key was already used with different payment details")
        return envelope(recurring_dict(existing, db), request)
    if not db.get(Account, payload.account_id):
        raise HTTPException(422, "Unknown account")
    validate_recurring_category(payload.category_id, db)
    schedule = RecurringExpense(id=schedule_id, request_json=signature,
                                **payload.model_dump(), next_date=payload.start_date)
    db.add(schedule)
    db.flush()
    materialize_recurring(db, household_today(), schedule_id)
    db.commit()
    return envelope(recurring_dict(schedule, db), request)


@app.patch("/api/v1/recurring-expenses/{schedule_id}", response_model=Envelope[RecurringExpenseOut])
def update_recurring_expense(schedule_id: str, payload: RecurringExpensePatch, request: Request,
                             db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    schedule = db.get(RecurringExpense, schedule_id)
    if not schedule:
        raise HTTPException(404, "Recurring payment not found")
    if payload.expected_version != schedule.version:
        raise HTTPException(409, "This payment changed; refresh before editing")
    if not schedule.active or schedule.next_date is None:
        raise HTTPException(409, "This payment has ended or stopped; create a new schedule")
    changes = payload.model_dump(exclude_unset=True, exclude={"expected_version"})
    today = household_today()
    if "category_id" in changes:
        validate_recurring_category(payload.category_id, db)
    if payload.end_date and (payload.end_date < today or payload.end_date < schedule.start_date):
        raise HTTPException(422, "An updated end date cannot precede today or the start date")
    # Dates already due (including today) keep the old template, even after VM downtime.
    materialized = materialize_recurring(db, today, schedule_id)
    if schedule.next_date is None and changes.get("active") is not False:
        if materialized:
            db.commit()
        raise HTTPException(409, "This payment has ended; create a new schedule for future payments")
    for key, value in changes.items():
        setattr(schedule, key, value)
    if schedule.end_date and schedule.next_date and schedule.next_date > schedule.end_date:
        schedule.next_date = None
    schedule.version += 1
    db.commit()
    return envelope(recurring_dict(schedule, db), request)


@app.get("/api/v1/categories", response_model=Envelope[list[CategoryOut]])
def categories(request: Request, db: Session = Depends(db_session)):
    rows = db.scalars(select(Category).where(Category.archived.is_(False)).order_by(Category.name)).all()
    return envelope([{"id": c.id, "name": c.name} for c in rows], request)


@app.get("/api/v1/transactions", response_model=Envelope[list[TransactionOut]])
def transactions(request: Request, month: str | None = None, spend_type: str | None = None,
                category_id: str | None = None, offset: int = 0, limit: int = 100, db: Session = Depends(db_session)):
    if offset < 0:
        raise HTTPException(422, "offset must be nonnegative")
    limit = min(max(limit, 1), 250)
    stmt = select(Transaction).where(Transaction.status == "posted").order_by(Transaction.purchase_date.desc(), Transaction.id)
    if month:
        if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month):
            raise HTTPException(422, "month must be YYYY-MM")
        start = date.fromisoformat(month + "-01")
        y, m = map(int, month.split("-"))
        end = date(y + (m == 12), 1 if m == 12 else m + 1, 1)
        effective_date = case(
            (Transaction.kind.in_(["income", "interest"]), func.coalesce(Transaction.posted_date, Transaction.purchase_date)),
            else_=Transaction.purchase_date,
        )
        stmt = stmt.where(effective_date >= start, effective_date < end)
    if spend_type:
        stmt = stmt.where(Transaction.spend_type == spend_type)
    if category_id == "uncategorized":
        stmt = stmt.where(Transaction.category_id.is_(None))
    elif category_id:
        stmt = stmt.where(Transaction.category_id == category_id)
    rows = db.scalars(stmt.offset(offset).limit(limit)).all()
    return envelope(tx_dicts(rows, db), request)


@app.post("/api/v1/transactions/search", response_model=Envelope[TransactionSearchOut])
def search_transactions(payload: TransactionSearchIn, request: Request, db: Session = Depends(db_session)):
    # Query-only POST keeps merchant/regex searches out of URLs/access logs.
    compiled = None
    if payload.mode == "regex" and payload.query:
        try:
            compiled = compile_re2(payload.query)
        except Exception:
            raise HTTPException(422, "Invalid or unsupported RE2 regex (no lookaround or backreferences)") from None
    terms = payload.query.casefold().split() if payload.mode == "text" else []
    # One read snapshot for matching/counting plus page serialization. No ledger writes or provider calls.
    db.connection().exec_driver_sql("BEGIN")
    stmt = (select(Transaction, Account.name, Account.owner, Category.name)
            .outerjoin(Account, Transaction.account_id == Account.id)
            .outerjoin(Category, Transaction.category_id == Category.id)
            .where(Transaction.status == "posted")
            .order_by(Transaction.purchase_date.desc(), Transaction.id))
    if payload.hide_non_expenses:
        stmt = stmt.where(Transaction.kind.not_in(["transfer", "income", "interest"]))
    if payload.uncategorized:
        stmt = stmt.where(Transaction.category_id.is_(None))
    page, total = [], 0
    for tx, account_name, owner, category_name in db.execute(stmt.execution_options(yield_per=500)):
        amount = f"{'-' if tx.amount_minor < 0 else ''}{abs(tx.amount_minor) // 100}.{abs(tx.amount_minor) % 100:02d}"
        fields = [tx.description, tx.merchant or "", account_name or "Unknown", owner or "",
                  category_name or "Uncategorized", tx.purchase_date.isoformat(),
                  tx.posted_date.isoformat() if tx.posted_date else "", tx.kind, tx.spend_type,
                  amount, tx.currency, tx.source, tx.event or ""]
        fields = [value[:4096] for value in fields]
        if compiled is not None:
            matches = any(compiled.search(value) for value in fields)
        elif terms:
            text = " ".join(fields).casefold()
            matches = all(term in text for term in terms)
        else:
            matches = True
        if matches:
            if payload.offset <= total < payload.offset + payload.limit:
                page.append(tx)
            total += 1
    return envelope({"items": tx_dicts(page, db), "total": total,
                     "offset": payload.offset, "limit": payload.limit}, request)


@app.post("/api/v1/transactions", status_code=201, response_model=Envelope[TransactionOut])
def add_transaction(payload: TransactionIn, request: Request, db: Session = Depends(db_session)):
    validate_tx(payload, db)
    tx = Transaction(**payload.model_dump(), source="manual", status="posted")
    apply_rules(tx, db)
    # Explicit manual classification beats matching rules.
    explicit = payload.model_fields_set & {"category_id", "spend_type", "kind", "event"}
    for field in explicit:
        setattr(tx, field, getattr(payload, field))
    if explicit:
        tx.rule_locked = True
        tx.rule_reviewed = True
    db.add(tx)
    db.commit()
    return envelope(tx_dict(tx, db), request)


@app.delete("/api/v1/transactions/{tx_id}", status_code=204, response_class=Response)
def delete_transaction(tx_id: str, db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    tx = db.get(Transaction, tx_id)
    if not tx:
        raise HTTPException(404, "Transaction not found")
    if not is_manual_only(tx, db):
        raise HTTPException(409, "Only manually added transactions can be deleted; imported/bank records are protected")
    # Retain the row, allocations and recurring occurrence identity for recovery and replay safety.
    tx.status = "deleted"
    tx.rule_reviewed = True
    tx.rule_locked = True
    db.commit()


@app.patch("/api/v1/transactions/{tx_id}", response_model=Envelope[TransactionOut])
def update_transaction(tx_id: str, payload: TransactionPatch, request: Request, db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    tx = db.get(Transaction, tx_id)
    if not tx:
        raise HTTPException(404, "Transaction not found")
    if tx.status == "deleted":
        raise HTTPException(409, "This transaction was deleted; refresh the list")
    changes = payload.model_dump(exclude_unset=True)
    date_changed = False
    if "purchase_date" in changes:
        new_purchase_date = changes.pop("purchase_date")
        if tx.source_purchase_date is None:
            tx.source_purchase_date = tx.purchase_date
        tx.purchase_date = new_purchase_date
        tx.date_locked = True
        date_changed = True
    if "reset_purchase_date" in changes:
        if changes.pop("reset_purchase_date"):
            if tx.source_purchase_date is not None:
                tx.purchase_date = tx.source_purchase_date
            tx.date_locked = False
            date_changed = True
    if "category_id" in changes and changes["category_id"] and not db.get(Category, changes["category_id"]):
        raise HTTPException(422, "Unknown category")
    next_kind = changes.get("kind", tx.kind)
    if next_kind == "expense" and tx.amount_minor > 0:
        raise HTTPException(422, "Expense amounts must be negative")
    if next_kind in {"income", "refund"} and tx.amount_minor < 0:
        raise HTTPException(422, "Income and refund amounts must be positive")
    if changes.get("event") and changes.get("spend_type", tx.spend_type) != "exceptional":
        raise HTTPException(422, "Events are only valid for exceptional spending")
    for key, value in changes.items():
        setattr(tx, key, value)
    if tx.spend_type == "regular":
        tx.event = None
    if tx.kind not in {"expense", "refund"}:
        stale_allocation = db.scalar(select(Allocation).where(Allocation.transaction_id == tx.id))
        if stale_allocation:
            db.delete(stale_allocation)
    if any(key in changes for key in ("category_id", "spend_type", "kind")):
        tx.rule_reviewed = False
    if any(key in changes for key in ("category_id", "spend_type", "kind", "event")) or not date_changed:
        tx.rule_locked = True
    db.commit()
    return envelope(tx_dict(tx, db), request)


@app.get("/api/v1/reports/monthly", response_model=Envelope[MonthlyReportOut])
def monthly_report(request: Request, month: str, basis: Literal["actual", "normalized"] = "actual", db: Session = Depends(db_session)):
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month):
        raise HTTPException(422, "month must be YYYY-MM")
    rows = db.scalars(select(Transaction).where(Transaction.status == "posted")).all()
    allocations = {a.transaction_id: a for a in db.scalars(select(Allocation)).all()}
    idx = month_index(month)

    def report_month(tx: Transaction) -> str:
        basis_date = (tx.posted_date or tx.purchase_date) if tx.kind in {"income", "interest"} else tx.purchase_date
        return basis_date.strftime("%Y-%m")

    category_totals: dict[str, dict[str, int]] = {}
    income_minor = 0
    actual_by_type = {"regular": 0, "exceptional": 0}
    normalized = {"regular": 0, "exceptional": 0}
    month_tx_count = 0
    for tx in rows:
        txmonth = report_month(tx)
        in_month = txmonth == month
        contributed = in_month
        if in_month:
            if tx.kind in ("expense", "refund"):
                contribution = -tx.amount_minor
                actual_by_type[tx.spend_type] += contribution
                actual_bucket = category_totals.setdefault(tx.category_id or "uncategorized", {"actual": 0, "normalized": 0})
                actual_bucket["actual"] += contribution
            elif tx.kind == "income":
                income_minor += tx.amount_minor
        if tx.kind in ("expense", "refund"):
            allocation = allocations.get(tx.id)
            if allocation:
                start, stop = month_index(allocation.start_month), month_index(allocation.end_month_exclusive)
                if start <= idx < stop:
                    share = allocate(-tx.amount_minor, stop - start)[idx - start]
                    normalized[tx.spend_type] += share
                    bucket = category_totals.setdefault(tx.category_id or "uncategorized", {"actual": 0, "normalized": 0})
                    bucket["normalized"] += share
                    contributed = True
            elif in_month:
                contribution = -tx.amount_minor
                normalized[tx.spend_type] += contribution
                bucket = category_totals.setdefault(tx.category_id or "uncategorized", {"actual": 0, "normalized": 0})
                bucket["normalized"] += contribution
        if contributed:
            month_tx_count += 1
    report = {
        "month": month, "currency": "USD", "timezone": TIMEZONE,
        "actual": {"regular_minor": actual_by_type["regular"], "exceptional_minor": actual_by_type["exceptional"],
                   "total_expense_minor": sum(actual_by_type.values()), "income_minor": income_minor,
                   "recorded_surplus_minor": income_minor - sum(actual_by_type.values())},
        "normalized": {"regular_minor": normalized["regular"], "exceptional_minor": normalized["exceptional"],
                       "total_expense_minor": sum(normalized.values())},
        "basis": basis,
        "by_category": [{"category_id": key, "actual_minor": value["actual"], "normalized_minor": value["normalized"]}
                        for key, value in category_totals.items()],
        "transactions": month_tx_count,
    }
    return envelope(report, request)


@app.get("/api/v1/reports/trends", response_model=Envelope[TrendsReportOut])
def spending_trends(request: Request, end_month: str, months: int = 6,
                    basis: Literal["actual", "normalized"] = "actual", db: Session = Depends(db_session)):
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", end_month) or end_month.startswith("0000"):
        raise HTTPException(422, "end_month must be YYYY-MM with a positive year")
    if not 1 <= months <= 12:
        raise HTTPException(422, "months must be between 1 and 12")
    stop = month_index(end_month) + 1
    start = stop - months
    if start < 12:
        raise HTTPException(422, "Report range cannot precede year 0001")
    month_names = [month_name(idx) for idx in range(start, stop)]
    fields = ("regular_expense_minor", "exceptional_expense_minor", "regular_refund_minor",
              "exceptional_refund_minor", "income_minor", "interest_minor", "transfer_in_minor", "transfer_out_minor")

    def empty_points():
        return [{"month": name, "record_count": 0, **dict.fromkeys(fields, 0)} for name in month_names]

    points = empty_points()
    by_category: dict[str, list[dict[str, Any]]] = {}
    allocations = {a.transaction_id: a for a in db.scalars(select(Allocation)).all()}
    # Read all eligible records, not the paginated transaction-list endpoint. A
    # normalized contribution may come from a purchase outside the selected range.
    rows = db.scalars(select(Transaction).where(Transaction.status == "posted")).all()
    for tx in rows:
        effective_date = (tx.posted_date or tx.purchase_date) if tx.kind in {"income", "interest"} else tx.purchase_date
        idx = effective_date.year * 12 + effective_date.month - 1
        if tx.kind in {"expense", "refund"}:
            field = f"{tx.spend_type}_{tx.kind}_minor"
            amount = -tx.amount_minor if tx.kind == "expense" else tx.amount_minor
        elif tx.kind == "transfer":
            field = "transfer_in_minor" if tx.amount_minor >= 0 else "transfer_out_minor"
            amount = abs(tx.amount_minor)
        elif tx.kind in {"income", "interest"}:
            field, amount = f"{tx.kind}_minor", tx.amount_minor
        else:
            continue
        if field not in fields:
            continue
        contributions = [(idx, amount)]
        allocation = allocations.get(tx.id)
        if basis == "normalized" and tx.kind in {"expense", "refund"} and allocation:
            first, last = month_index(allocation.start_month), month_index(allocation.end_month_exclusive)
            contributions = [(first + offset, share) for offset, share in enumerate(allocate(amount, last - first))]
        for target, value in contributions:
            if not start <= target < stop:
                continue
            category_key = tx.category_id or "uncategorized"
            category_points = by_category.setdefault(category_key, empty_points())
            for bucket in (points[target - start], category_points[target - start]):
                bucket[field] += value
                bucket["record_count"] += 1
    category_names = {c.id: c.name for c in db.scalars(select(Category)).all()}
    today = datetime.now(ZoneInfo(TIMEZONE)).date()
    for point in points:
        point["is_current_month"] = point["month"] == today.strftime("%Y-%m")
        point["coverage"] = "unknown"
    return envelope({
        "currency": "USD", "timezone": TIMEZONE, "basis": basis,
        "start_month": month_names[0], "end_month": end_month, "months": points,
        "categories": [{"id": key, "name": category_names.get(key, "Uncategorized"), "months": values}
                       for key, values in sorted(by_category.items(), key=lambda item: category_names.get(item[0], "Uncategorized"))],
        "warnings": ["Recorded data only; bank-history coverage is unverified. Empty months are not proof of zero activity.",
                     "Transfers are shown as gross inflows/outflows, never as income or spending; linked-account movements can appear on both sides."],
    }, request)


@app.get("/api/v1/reports/trends/items", response_model=Envelope[TrendItemsOut])
def trend_items(request: Request, month: str, category_id: str,
                basis: Literal["actual", "normalized"] = "actual",
                regular: bool = True, exceptional: bool = True, refunds: bool = True,
                offset: int = 0, limit: int = 100, db: Session = Depends(db_session)):
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month) or month.startswith("0000"):
        raise HTTPException(422, "month must be YYYY-MM with a positive year")
    if offset < 0 or not 1 <= limit <= 100:
        raise HTTPException(422, "offset must be nonnegative and limit between 1 and 100")
    target = month_index(month)
    allocations = {a.transaction_id: a for a in db.scalars(select(Allocation)).all()}
    stmt = select(Transaction).where(Transaction.status == "posted", Transaction.kind.in_(["expense", "refund"]))
    stmt = stmt.where(Transaction.category_id.is_(None) if category_id == "uncategorized" else Transaction.category_id == category_id)
    rows = db.scalars(stmt.order_by(Transaction.purchase_date.desc(), Transaction.id)).all()
    matched: list[tuple[Transaction, int]] = []
    for tx in rows:
        if (tx.spend_type == "regular" and not regular) or (tx.spend_type == "exceptional" and not exceptional):
            continue
        if tx.kind == "refund" and not refunds:
            continue
        contribution = -tx.amount_minor
        allocation = allocations.get(tx.id)
        if basis == "normalized" and allocation:
            first, last = month_index(allocation.start_month), month_index(allocation.end_month_exclusive)
            if not first <= target < last:
                continue
            contribution = allocate(contribution, last - first)[target - first]
        elif tx.purchase_date.strftime("%Y-%m") != month:
            continue
        matched.append((tx, contribution))
    page_slice = matched[offset:offset + limit]
    serialized = tx_dicts([tx for tx, _ in page_slice], db)
    items = [{**row_dict, "contribution_minor": contribution}
             for row_dict, (_, contribution) in zip(serialized, page_slice)]
    return envelope({"items": items, "total": len(matched),
                     "total_contribution_minor": sum(contribution for _, contribution in matched),
                     "offset": offset, "limit": limit}, request)


DEFAULT_ESSENTIAL_CATEGORY_NAMES = frozenset({
    "housing",
    "home",
    "home maintenance",
    "utilities",
    "groceries",
    "insurance",
    "transport",
    "health",
    "tax",
    "tithing",
})
LARGE_REGULAR_THRESHOLD_MINOR = 25000  # $250.00


def default_is_essential(category_name: str) -> bool:
    return " ".join(category_name.strip().casefold().split()) in DEFAULT_ESSENTIAL_CATEGORY_NAMES


def _round_minor_average(total: int, count: int) -> int:
    if count <= 0:
        return 0
    sign = -1 if total < 0 else 1
    return sign * ((abs(total) * 2 + count) // (2 * count))


def serialize_active_budgets(db: Session) -> list[dict[str, Any]]:
    active_categories = db.scalars(
        select(Category).where(Category.archived.is_(False)).order_by(Category.name)
    ).all()
    budget_rows = {b.category_id: b for b in db.scalars(select(CategoryBudget)).all()}
    result: list[dict[str, Any]] = []
    for cat in active_categories:
        row = budget_rows.get(cat.id)
        is_essential = row.is_essential if row is not None else default_is_essential(cat.name)
        result.append({
            "category_id": cat.id,
            "category_name": cat.name,
            "is_essential": is_essential,
            "monthly_budget_minor": row.monthly_budget_minor if row is not None else None,
        })
    return result


@app.get("/api/v1/budgets", response_model=Envelope[list[CategoryBudgetOut]])
def get_budgets(request: Request, db: Session = Depends(db_session)):
    return envelope(serialize_active_budgets(db), request)


@app.put("/api/v1/budgets", response_model=Envelope[list[CategoryBudgetOut]])
def put_budgets(payload: BudgetsPutIn, request: Request, db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    active_categories = {
        c.id: c
        for c in db.scalars(select(Category).where(Category.archived.is_(False))).all()
    }
    for item in payload.items:
        if item.category_id not in active_categories:
            raise HTTPException(422, "Unknown or archived category")
    existing_rows = {b.category_id: b for b in db.scalars(select(CategoryBudget)).all()}
    now = utcnow()
    for item in payload.items:
        row = existing_rows.get(item.category_id)
        if row is None:
            row = CategoryBudget(
                category_id=item.category_id,
                is_essential=item.is_essential,
                monthly_budget_minor=item.monthly_budget_minor,
                updated_at=now,
            )
            db.add(row)
            existing_rows[item.category_id] = row
        else:
            row.is_essential = item.is_essential
            row.monthly_budget_minor = item.monthly_budget_minor
            row.updated_at = now
    db.commit()
    return envelope(serialize_active_budgets(db), request)


@app.get("/api/v1/reports/budget", response_model=Envelope[BudgetReportOut])
def budget_report(request: Request, month: str,
                  basis: Literal["actual", "normalized"] = "actual",
                  db: Session = Depends(db_session)):
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month) or month.startswith("0000"):
        raise HTTPException(422, "month must be YYYY-MM with a positive year")
    db.connection().exec_driver_sql("BEGIN")
    target_idx = month_index(month)
    year, month_num = map(int, month.split("-"))
    days_in_month = calendar.monthrange(year, month_num)[1]
    today = household_today()
    today_idx = today.year * 12 + today.month - 1
    if target_idx < today_idx:
        pace_state: Literal["past", "current", "future"] = "past"
        day_of_month: int | None = days_in_month
        elapsed_ratio_bps = 10000
    elif target_idx > today_idx:
        pace_state = "future"
        day_of_month = None
        elapsed_ratio_bps = 0
    else:
        pace_state = "current"
        day_of_month = min(today.day, days_in_month)
        elapsed_ratio_bps = (day_of_month * 10000) // days_in_month

    prior_indices = [idx for idx in range(max(12, target_idx - 3), target_idx)]
    prior_month_has_records: dict[int, bool] = {idx: False for idx in prior_indices}
    prior_regular_by_cat: dict[str, dict[int, int]] = {}
    prior_non_essential_by_month: dict[int, int] = {idx: 0 for idx in prior_indices}

    all_categories = {c.id: c for c in db.scalars(select(Category)).all()}
    budget_rows = {b.category_id: b for b in db.scalars(select(CategoryBudget)).all()}

    def category_meta(cat_id: str | None) -> tuple[str, str, bool, int | None, bool]:
        if cat_id is None or cat_id not in all_categories:
            return "uncategorized", "Uncategorized", False, None, False
        cat = all_categories[cat_id]
        row = budget_rows.get(cat.id)
        is_essential = row.is_essential if row is not None else default_is_essential(cat.name)
        budget_minor = row.monthly_budget_minor if (row is not None and not cat.archived) else None
        return cat.id, cat.name, is_essential, budget_minor, cat.archived

    allocations = {a.transaction_id: a for a in db.scalars(select(Allocation)).all()}
    rows = db.scalars(
        select(Transaction)
        .where(Transaction.status == "posted")
        .order_by(Transaction.purchase_date.desc(), Transaction.id)
    ).all()

    cat_regular: dict[str, int] = {}
    cat_exceptional: dict[str, int] = {}
    cat_tx_count: dict[str, int] = {}
    exceptional_candidates: list[tuple[Transaction, int]] = []
    large_regular_candidates: list[tuple[Transaction, int, bool]] = []

    for tx in rows:
        if tx.kind in {"income", "interest"}:
            eff_date = tx.posted_date or tx.purchase_date
            tx_idx = eff_date.year * 12 + eff_date.month - 1
            if tx_idx in prior_month_has_records:
                prior_month_has_records[tx_idx] = True
            continue
        if tx.kind == "transfer":
            tx_idx = tx.purchase_date.year * 12 + tx.purchase_date.month - 1
            if tx_idx in prior_month_has_records:
                prior_month_has_records[tx_idx] = True
            continue
        if tx.kind not in {"expense", "refund"}:
            continue

        base_contribution = -tx.amount_minor
        allocation = allocations.get(tx.id)
        cat_key, _, is_essential, _, _ = category_meta(tx.category_id)
        month_contrib: int | None = None

        if basis == "normalized" and allocation is not None:
            first = month_index(allocation.start_month)
            last = month_index(allocation.end_month_exclusive)
            shares = allocate(base_contribution, last - first)
            if first <= target_idx < last:
                month_contrib = shares[target_idx - first]
            for p_idx in prior_indices:
                if first <= p_idx < last:
                    prior_month_has_records[p_idx] = True
                    if tx.spend_type == "regular":
                        share = shares[p_idx - first]
                        cat_buckets = prior_regular_by_cat.setdefault(cat_key, {})
                        cat_buckets[p_idx] = cat_buckets.get(p_idx, 0) + share
                        if not is_essential:
                            prior_non_essential_by_month[p_idx] += share
        else:
            tx_idx = tx.purchase_date.year * 12 + tx.purchase_date.month - 1
            if tx_idx == target_idx:
                month_contrib = base_contribution
            if tx_idx in prior_month_has_records:
                prior_month_has_records[tx_idx] = True
                if tx.spend_type == "regular":
                    cat_buckets = prior_regular_by_cat.setdefault(cat_key, {})
                    cat_buckets[tx_idx] = cat_buckets.get(tx_idx, 0) + base_contribution
                    if not is_essential:
                        prior_non_essential_by_month[tx_idx] += base_contribution

        if month_contrib is None:
            continue

        if tx.spend_type == "regular":
            cat_regular[cat_key] = cat_regular.get(cat_key, 0) + month_contrib
            cat_tx_count[cat_key] = cat_tx_count.get(cat_key, 0) + 1
            if (
                tx.kind == "expense"
                and tx.source != "manual_recurring"
                and month_contrib >= LARGE_REGULAR_THRESHOLD_MINOR
            ):
                large_regular_candidates.append((tx, month_contrib, is_essential))
        else:
            cat_exceptional[cat_key] = cat_exceptional.get(cat_key, 0) + month_contrib
            exceptional_candidates.append((tx, month_contrib))

    active_prior = [idx for idx in prior_indices if prior_month_has_records[idx]]
    n_prior = len(active_prior)
    non_essential_3mo_avg_minor: int | None = (
        _round_minor_average(sum(prior_non_essential_by_month[idx] for idx in active_prior), n_prior)
        if n_prior > 0
        else None
    )

    category_rows: list[dict[str, Any]] = []
    for cat in sorted(all_categories.values(), key=lambda c: (c.name.casefold(), c.id)):
        _, name, is_essential, budget_minor, archived = category_meta(cat.id)
        reg_spent = cat_regular.get(cat.id, 0)
        exc_spent = cat_exceptional.get(cat.id, 0)
        tx_cnt = cat_tx_count.get(cat.id, 0)
        if archived and reg_spent == 0 and exc_spent == 0 and tx_cnt == 0:
            continue
        prior_total = sum(prior_regular_by_cat.get(cat.id, {}).get(idx, 0) for idx in active_prior)
        category_rows.append({
            "category_id": cat.id,
            "category_name": name,
            "is_essential": is_essential,
            "monthly_budget_minor": budget_minor,
            "regular_spent_minor": reg_spent,
            "exceptional_spent_minor": exc_spent,
            "prior_3mo_regular_avg_minor": _round_minor_average(prior_total, n_prior) if n_prior > 0 else 0,
            "tx_count": tx_cnt,
        })

    uncat_reg = cat_regular.get("uncategorized", 0)
    uncat_exc = cat_exceptional.get("uncategorized", 0)
    uncat_cnt = cat_tx_count.get("uncategorized", 0)
    if uncat_reg != 0 or uncat_exc != 0 or uncat_cnt > 0:
        uncat_prior = sum(prior_regular_by_cat.get("uncategorized", {}).get(idx, 0) for idx in active_prior)
        category_rows.append({
            "category_id": "uncategorized",
            "category_name": "Uncategorized",
            "is_essential": False,
            "monthly_budget_minor": None,
            "regular_spent_minor": uncat_reg,
            "exceptional_spent_minor": uncat_exc,
            "prior_3mo_regular_avg_minor": _round_minor_average(uncat_prior, n_prior) if n_prior > 0 else 0,
            "tx_count": uncat_cnt,
        })

    budgeted_rows = [r for r in category_rows if r["monthly_budget_minor"] is not None]
    non_ess_rows = [r for r in category_rows if not r["is_essential"]]
    ess_rows = [r for r in category_rows if r["is_essential"]]

    non_essential_budget_minor = sum(
        r["monthly_budget_minor"] for r in non_ess_rows if r["monthly_budget_minor"] is not None
    )
    non_essential_budgeted_spent_minor = sum(
        r["regular_spent_minor"] for r in non_ess_rows if r["monthly_budget_minor"] is not None
    )
    non_essential_unbudgeted_spent_minor = sum(
        r["regular_spent_minor"] for r in non_ess_rows if r["monthly_budget_minor"] is None
    )
    non_essential_total_spent_minor = (
        non_essential_budgeted_spent_minor + non_essential_unbudgeted_spent_minor
    )

    essential_budget_minor = sum(
        r["monthly_budget_minor"] for r in ess_rows if r["monthly_budget_minor"] is not None
    )
    essential_budgeted_spent_minor = sum(
        r["regular_spent_minor"] for r in ess_rows if r["monthly_budget_minor"] is not None
    )
    essential_unbudgeted_spent_minor = sum(
        r["regular_spent_minor"] for r in ess_rows if r["monthly_budget_minor"] is None
    )
    essential_total_spent_minor = essential_budgeted_spent_minor + essential_unbudgeted_spent_minor

    regular_total_spent_minor = non_essential_total_spent_minor + essential_total_spent_minor
    exceptional_total_spent_minor = sum(r["exceptional_spent_minor"] for r in category_rows)
    overall_total_spent_minor = regular_total_spent_minor + exceptional_total_spent_minor

    exceptional_candidates.sort(
        key=lambda item: (-abs(item[1]), -item[0].purchase_date.toordinal(), item[0].id)
    )
    large_regular_candidates.sort(
        key=lambda item: (1 if item[2] else 0, -item[1], -item[0].purchase_date.toordinal(), item[0].id)
    )
    capped_large = large_regular_candidates[:25]

    spotlight_txs = [tx for tx, _ in exceptional_candidates] + [tx for tx, _, _ in capped_large]
    serialized_map: dict[str, dict[str, Any]] = {}
    if spotlight_txs:
        unique_txs = list({tx.id: tx for tx in spotlight_txs}.values())
        serialized_map = {row["id"]: row for row in tx_dicts(unique_txs, db)}

    exceptional_items = [
        {**serialized_map[tx.id], "contribution_minor": contrib}
        for tx, contrib in exceptional_candidates
    ]
    large_regular_items = [
        {**serialized_map[tx.id], "contribution_minor": contrib}
        for tx, contrib, _ in capped_large
    ]

    return envelope({
        "month": month,
        "currency": "USD",
        "timezone": TIMEZONE,
        "basis": basis,
        "pace": {
            "state": pace_state,
            "day_of_month": day_of_month,
            "days_in_month": days_in_month,
            "elapsed_ratio_bps": elapsed_ratio_bps,
        },
        "summary": {
            "has_budgets": len(budgeted_rows) > 0,
            "budgeted_count": len(budgeted_rows),
            "total_budget_minor": sum(r["monthly_budget_minor"] for r in budgeted_rows),
            "total_budgeted_spent_minor": sum(r["regular_spent_minor"] for r in budgeted_rows),
            "non_essential_budget_minor": non_essential_budget_minor,
            "non_essential_budgeted_spent_minor": non_essential_budgeted_spent_minor,
            "non_essential_unbudgeted_spent_minor": non_essential_unbudgeted_spent_minor,
            "non_essential_total_spent_minor": non_essential_total_spent_minor,
            "non_essential_3mo_avg_minor": non_essential_3mo_avg_minor,
            "essential_budget_minor": essential_budget_minor,
            "essential_budgeted_spent_minor": essential_budgeted_spent_minor,
            "essential_unbudgeted_spent_minor": essential_unbudgeted_spent_minor,
            "essential_total_spent_minor": essential_total_spent_minor,
            "uncategorized_regular_spent_minor": uncat_reg,
            "regular_total_spent_minor": regular_total_spent_minor,
            "exceptional_total_spent_minor": exceptional_total_spent_minor,
            "overall_total_spent_minor": overall_total_spent_minor,
        },
        "categories": category_rows,
        "exceptional_items": exceptional_items,
        "large_regular_items": large_regular_items,
    }, request)


def suggested_rule_pattern(text: str) -> str:
    normalized = " ".join(text.casefold().split())[:500]
    parts: list[str] = []
    length = 4  # Reserve for leading and trailing ".*"
    for part in re.split(r"(\d+)", normalized):
        if not part:
            continue
        if part.isdigit():
            token = r"\d+"
            if length + len(token) > 512:
                break
            parts.append(token)
            length += len(token)
        else:
            for ch in part:
                escaped = r"\s+" if ch == " " else re.escape(ch)
                if length + len(escaped) > 512:
                    break
                parts.append(escaped)
                length += len(escaped)
            else:
                continue
            break
    # Keep the generated transaction signature, but allow surrounding merchant text.
    # Rules use regex search too; explicit wildcards make the suggested intent clear in the UI.
    return ".*" + "".join(parts) + ".*"


@app.get("/api/v1/rules/suggestions", response_model=Envelope[list[RuleSuggestionOut]])
def get_rule_suggestions(request: Request, db: Session = Depends(db_session)):
    rows = db.scalars(select(Transaction).where(
        Transaction.status == "posted", Transaction.rule_locked.is_(True),
        Transaction.rule_reviewed.is_(False)
    ).order_by(Transaction.created_at.desc()).limit(100)).all()
    category_ids = {tx.category_id for tx in rows if tx.category_id}
    categories_map = ({c.id: c.name for c in db.scalars(select(Category).where(Category.id.in_(category_ids))).all()}
                      if category_ids else {})
    suggestions = []
    for tx in rows:
        suggestions.append({
            "transaction_id": tx.id, "description": tx.description, "merchant": tx.merchant,
            "kind": tx.kind, "category_id": tx.category_id,
            "category": categories_map.get(tx.category_id, "Uncategorized") if tx.category_id else "Uncategorized",
            "spend_type": tx.spend_type,
            "suggested_pattern": suggested_rule_pattern(tx.description),
        })
    return envelope(suggestions, request)


def apply_rules_batch_to_history(compiled_rules: list[tuple[Rule, Any]], db: Session) -> int:
    if not compiled_rules:
        return 0
    changed = 0
    rows = db.scalars(select(Transaction).where(Transaction.status == "posted")).all()
    for tx in rows:
        if tx.source == "manual_recurring":
            continue  # Scheduled payments retain their explicitly chosen classification.
        before = (tx.category_id, tx.spend_type, tx.kind, tx.event)
        apply_rules(tx, db, compiled_rules, force=True)
        changed += before != (tx.category_id, tx.spend_type, tx.kind, tx.event)
    return changed


def apply_single_rule_to_history(rule: Rule, db: Session) -> int:
    if not rule.enabled:
        return 0
    return apply_rules_batch_to_history([(rule, compile_re2(rule.pattern))], db)


def suggestion_fingerprint(pattern: str) -> str:
    return hashlib.sha256(pattern.strip().casefold().encode("utf-8")).hexdigest()


def serialize_ai_suggestions(rows: list[AIRuleSuggestion], db: Session, *, include_matches: bool = True) -> list[dict[str, Any]]:
    if not rows:
        return []
    categories_map = {c.id: c.name for c in db.scalars(select(Category)).all()}
    accounts_map = {a.id: a.name for a in db.scalars(select(Account)).all()}
    posted_txs: list[Transaction] = []
    tx_by_id: dict[str, Transaction] = {}
    if include_matches:
        posted_txs = db.scalars(select(Transaction).where(
            Transaction.status == "posted").order_by(Transaction.purchase_date.desc(), Transaction.id)).all()
        tx_by_id = {tx.id: tx for tx in posted_txs}
    items = []
    for s in rows:
        uncat_count = same_count = conflict_count = 0
        sample_txs: list[Transaction] = []
        seen_ids: set[str] = set()
        if include_matches:
            try:
                raw_ids = json.loads(s.sample_tx_ids_json or "[]")
            except json.JSONDecodeError:
                raw_ids = []
            for tx_id in raw_ids:
                if isinstance(tx_id, str) and tx_id in tx_by_id and tx_id not in seen_ids:
                    sample_txs.append(tx_by_id[tx_id])
                    seen_ids.add(tx_id)
            try:
                compiled = compile_re2(s.pattern)
            except Exception:
                compiled = None
            if compiled is not None:
                for tx in posted_txs:
                    if tx.source == "manual_recurring":
                        continue
                    texts = [tx.description.casefold()[:4096]]
                    if tx.merchant and tx.merchant.casefold() != texts[0]:
                        texts.append(tx.merchant.casefold()[:4096])
                    if any(compiled.search(value) for value in texts):
                        if tx.category_id is None:
                            uncat_count += 1
                            if len(sample_txs) < 5 and tx.id not in seen_ids:
                                sample_txs.append(tx)
                                seen_ids.add(tx.id)
                        elif tx.category_id == s.category_id:
                            same_count += 1
                        else:
                            conflict_count += 1
        items.append({
            "id": s.id,
            "name": s.name,
            "pattern": s.pattern,
            "category_id": s.category_id,
            "category": categories_map.get(s.category_id, "Uncategorized") if s.category_id else "Uncategorized",
            "spend_type": s.spend_type,
            "kind": s.kind,
            "rationale": s.rationale,
            "confidence": s.confidence,
            "source_model": s.source_model,
            "status": s.status,
            "created_rule_id": s.created_rule_id,
            "created_at": utc_iso(s.created_at),
            "reviewed_at": utc_iso(s.reviewed_at),
            "match_uncategorized_count": uncat_count,
            "match_same_category_count": same_count,
            "conflict_count": conflict_count,
            "sample_transactions": [{
                "id": tx.id,
                "purchase_date": tx.purchase_date.isoformat(),
                "amount_minor": tx.amount_minor,
                "description": tx.description,
                "merchant": tx.merchant,
                "account_name": accounts_map.get(tx.account_id, "Unknown"),
                "category": categories_map.get(tx.category_id, "Uncategorized") if tx.category_id else "Uncategorized",
            } for tx in sample_txs[:5]],
        })
    return items


@app.get("/api/v1/ai-suggestions")
def list_ai_suggestions(request: Request, status: Literal["pending", "approved", "dismissed", "all"] = "pending",
                        db: Session = Depends(db_session)):
    stmt = select(AIRuleSuggestion).order_by(AIRuleSuggestion.created_at.desc(), AIRuleSuggestion.id)
    if status != "all":
        stmt = stmt.where(AIRuleSuggestion.status == status)
    rows = db.scalars(stmt.limit(200)).all()
    return envelope(serialize_ai_suggestions(rows, db, include_matches=(status in {"pending", "all"})), request)


@app.post("/api/v1/ai-suggestions", status_code=201)
def create_ai_suggestion(payload: AISuggestionIn, request: Request, db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    if payload.category_id is not None:
        category = db.get(Category, payload.category_id)
        if not category or category.archived:
            raise HTTPException(422, "Unknown or archived category")
    normalized_pattern = payload.pattern.strip().casefold()
    existing_rule = next(
        (r for r in db.scalars(select(Rule).where(Rule.enabled.is_(True))).all()
         if r.pattern.strip().casefold() == normalized_pattern),
        None,
    )
    if existing_rule:
        raise HTTPException(409, "An active rule with this pattern already exists")
    fp = suggestion_fingerprint(payload.pattern)
    existing_suggestion = db.scalar(select(AIRuleSuggestion).where(
        AIRuleSuggestion.fingerprint == fp,
        AIRuleSuggestion.status.in_(["pending", "dismissed"]),
    ).limit(1))
    if existing_suggestion:
        raise HTTPException(409, "This suggestion is already pending or was dismissed")
    valid_sample_ids = []
    if payload.sample_transaction_ids:
        found = set(db.scalars(select(Transaction.id).where(Transaction.id.in_(payload.sample_transaction_ids))).all())
        valid_sample_ids = [tx_id for tx_id in payload.sample_transaction_ids if tx_id in found]
    suggestion = AIRuleSuggestion(
        fingerprint=fp, name=payload.name, pattern=payload.pattern, category_id=payload.category_id,
        spend_type=payload.spend_type, kind=payload.kind, rationale=payload.rationale,
        confidence=payload.confidence, sample_tx_ids_json=json.dumps(valid_sample_ids),
        source_model=payload.source_model, status="pending",
    )
    db.add(suggestion)
    db.commit()
    return envelope(serialize_ai_suggestions([suggestion], db, include_matches=True)[0], request)


@app.post("/api/v1/ai-suggestions/approve-all")
def approve_all_ai_suggestions(request: Request, db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    pending = db.scalars(select(AIRuleSuggestion).where(
        AIRuleSuggestion.status == "pending").order_by(AIRuleSuggestion.created_at, AIRuleSuggestion.id)).all()
    if not pending:
        return envelope({"approved": 0, "changed": 0}, request)
    compiled_new: list[tuple[Rule, Any]] = []
    now = utcnow()
    for suggestion in pending:
        if suggestion.category_id and not db.get(Category, suggestion.category_id):
            raise HTTPException(422, f"Unknown category on suggestion {suggestion.name}")
        rule = Rule(name=suggestion.name, pattern=suggestion.pattern, category_id=suggestion.category_id,
                    spend_type=suggestion.spend_type, kind=suggestion.kind, priority=100, enabled=True)
        db.add(rule)
        db.flush()
        suggestion.status = "approved"
        suggestion.reviewed_at = now
        suggestion.created_rule_id = rule.id
        compiled_new.append((rule, compile_re2(rule.pattern)))
    changed = apply_rules_batch_to_history(compiled_new, db)
    db.commit()
    return envelope({"approved": len(compiled_new), "changed": changed}, request)


@app.post("/api/v1/ai-suggestions/{suggestion_id}/approve", status_code=201)
def approve_ai_suggestion(suggestion_id: str, payload: AISuggestionApproveIn, request: Request,
                          db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    suggestion = db.get(AIRuleSuggestion, suggestion_id)
    if not suggestion:
        raise HTTPException(404, "Suggestion not found")
    if suggestion.status != "pending":
        raise HTTPException(409, "This suggestion has already been reviewed")
    changes = payload.model_dump(exclude_unset=True)
    name = changes.get("name") or suggestion.name
    pattern = changes.get("pattern") or suggestion.pattern
    category_id = changes["category_id"] if "category_id" in changes else suggestion.category_id
    spend_type = changes.get("spend_type") or suggestion.spend_type
    kind = changes["kind"] if "kind" in changes else suggestion.kind
    if category_id is not None:
        category = db.get(Category, category_id)
        if not category or category.archived:
            raise HTTPException(422, "Unknown or archived category")
    rule = Rule(name=name, pattern=pattern, category_id=category_id,
                spend_type=spend_type, kind=kind, priority=100, enabled=True)
    db.add(rule)
    db.flush()
    suggestion.name = name
    suggestion.pattern = pattern
    suggestion.category_id = category_id
    suggestion.spend_type = spend_type
    suggestion.kind = kind
    suggestion.fingerprint = suggestion_fingerprint(pattern)
    suggestion.status = "approved"
    suggestion.reviewed_at = utcnow()
    suggestion.created_rule_id = rule.id
    changed = apply_single_rule_to_history(rule, db)
    db.commit()
    return envelope({"suggestion_id": suggestion.id, "rule_id": rule.id, "changed": changed}, request)


@app.post("/api/v1/ai-suggestions/{suggestion_id}/dismiss")
def dismiss_ai_suggestion(suggestion_id: str, request: Request, db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    suggestion = db.get(AIRuleSuggestion, suggestion_id)
    if not suggestion:
        raise HTTPException(404, "Suggestion not found")
    if suggestion.status != "pending":
        raise HTTPException(409, "This suggestion has already been reviewed")
    suggestion.status = "dismissed"
    suggestion.reviewed_at = utcnow()
    db.commit()
    return envelope({"dismissed": True}, request)


@app.post("/api/v1/rules/suggestions/{tx_id}/create", status_code=201, response_model=Envelope[RuleSummaryOut])
def create_rule_from_suggestion(tx_id: str, payload: RuleFromTransactionIn, request: Request,
                                db: Session = Depends(db_session)):
    tx = db.get(Transaction, tx_id)
    if not tx or tx.status != "posted":
        raise HTTPException(404, "Transaction not found")
    if not tx.rule_locked or tx.rule_reviewed:
        raise HTTPException(409, "This transaction has no pending rule suggestion")
    changes = payload.model_dump(exclude_unset=True)
    category_id = changes.get("category_id", tx.category_id)
    spend_type = changes.get("spend_type") or tx.spend_type
    rule_kind = changes.get("kind")
    next_kind = rule_kind or tx.kind
    if category_id and not db.get(Category, category_id):
        raise HTTPException(422, "Unknown category")
    if next_kind == "expense" and tx.amount_minor > 0:
        raise HTTPException(422, "Expense rules require negative outflows")
    if next_kind in {"income", "refund"} and tx.amount_minor < 0:
        raise HTTPException(422, "Income and refund rules require positive inflows")
    rule = Rule(name=payload.name, pattern=payload.pattern, category_id=category_id,
                spend_type=spend_type, kind=rule_kind, priority=100)
    tx.category_id = category_id
    tx.spend_type = spend_type
    tx.kind = next_kind
    if spend_type == "regular":
        tx.event = None
    tx.rule_locked = False
    tx.rule_reviewed = True
    db.add(rule)
    db.flush()
    changed = apply_single_rule_to_history(rule, db)
    db.commit()
    return envelope({"id": rule.id, "name": rule.name, "pattern": rule.pattern,
                     "category_id": rule.category_id, "spend_type": rule.spend_type,
                     "kind": rule.kind, "changed": changed}, request)


@app.post("/api/v1/rules/suggestions/{tx_id}/dismiss", response_model=Envelope[DismissedOut])
def dismiss_rule_suggestion(tx_id: str, request: Request, db: Session = Depends(db_session)):
    tx = db.get(Transaction, tx_id)
    if not tx or tx.status != "posted":
        raise HTTPException(404, "Transaction not found")
    tx.rule_reviewed = True
    db.commit()
    return envelope({"dismissed": True}, request)


@app.get("/api/v1/rules", response_model=Envelope[list[RuleOut]])
def get_rules(request: Request, db: Session = Depends(db_session)):
    rows = db.scalars(select(Rule).order_by(Rule.priority, Rule.id)).all()
    return envelope([{"id": r.id, "name": r.name, "pattern": r.pattern, "category_id": r.category_id,
                      "spend_type": r.spend_type, "kind": r.kind, "priority": r.priority, "enabled": r.enabled} for r in rows], request)


@app.post("/api/v1/rules", status_code=201, response_model=Envelope[RuleOut])
def create_rule(payload: RuleIn, request: Request, db: Session = Depends(db_session)):
    if payload.category_id and not db.get(Category, payload.category_id):
        raise HTTPException(422, "Unknown category")
    rule = Rule(**payload.model_dump())
    db.add(rule)
    db.flush()
    changed = apply_single_rule_to_history(rule, db)
    db.commit()
    return envelope({"id": rule.id, **payload.model_dump(), "enabled": rule.enabled, "changed": changed}, request)


@app.patch("/api/v1/rules/{rule_id}", response_model=Envelope[RuleOut])
def update_rule(rule_id: str, payload: RulePatch, request: Request, db: Session = Depends(db_session)):
    rule = db.get(Rule, rule_id)
    if not rule:
        raise HTTPException(404, "Rule not found")
    changes = payload.model_dump(exclude_unset=True)
    for field in ("name", "pattern", "spend_type", "priority", "enabled"):
        if field in changes and changes[field] is None:
            raise HTTPException(422, f"{field} cannot be null")
    if "category_id" in changes and changes["category_id"] and not db.get(Category, changes["category_id"]):
        raise HTTPException(422, "Unknown category")
    if "name" in changes:
        changes["name"] = changes["name"].strip()
        if not changes["name"]:
            raise HTTPException(422, "Rule name cannot be blank")
    for key, value in changes.items():
        setattr(rule, key, value)
    changed = apply_single_rule_to_history(rule, db) if rule.enabled else 0
    db.commit()
    return envelope({"id": rule.id, "name": rule.name, "pattern": rule.pattern,
                     "category_id": rule.category_id, "spend_type": rule.spend_type,
                     "kind": rule.kind, "priority": rule.priority, "enabled": rule.enabled,
                     "changed": changed}, request)


@app.delete("/api/v1/rules/{rule_id}", response_model=Envelope[DeletedOut])
def delete_rule(rule_id: str, request: Request, db: Session = Depends(db_session)):
    rule = db.get(Rule, rule_id)
    if not rule:
        raise HTTPException(404, "Rule not found")
    for linked in db.scalars(select(AIRuleSuggestion).where(AIRuleSuggestion.created_rule_id == rule_id)).all():
        linked.created_rule_id = None
    db.delete(rule)
    db.commit()
    return envelope({"deleted": True}, request)


@app.post("/api/v1/rules/apply", response_model=Envelope[RuleApplyOut])
def run_rules(request: Request, db: Session = Depends(db_session)):
    compiled_rules = load_compiled_rules(db)
    changed = apply_rules_batch_to_history(compiled_rules, db)
    db.commit()
    return envelope({"changed": changed}, request)


@app.put("/api/v1/transactions/{tx_id}/allocation", response_model=Envelope[AllocationOut])
def put_allocation(tx_id: str, payload: AllocationIn, request: Request, db: Session = Depends(db_session)):
    tx = db.get(Transaction, tx_id)
    if not tx or tx.status != "posted" or tx.kind not in {"expense", "refund"}:
        raise HTTPException(422, "Only posted expenses and refunds can be allocated")
    allocation = db.scalar(select(Allocation).where(Allocation.transaction_id == tx_id))
    if allocation is None:
        allocation = Allocation(transaction_id=tx_id, start_month=payload.start_month,
                                end_month_exclusive=payload.end_month_exclusive)
        db.add(allocation)
    else:
        allocation.start_month = payload.start_month
        allocation.end_month_exclusive = payload.end_month_exclusive
    db.commit()
    return envelope({"transaction_id": tx_id, "start_month": allocation.start_month,
                     "end_month_exclusive": allocation.end_month_exclusive,
                     "monthly_minor": allocate(-tx.amount_minor, month_index(allocation.end_month_exclusive)-month_index(allocation.start_month))}, request)


@app.delete("/api/v1/transactions/{tx_id}/allocation", response_model=Envelope[DeletedOut])
def delete_allocation(tx_id: str, request: Request, db: Session = Depends(db_session)):
    allocation = db.scalar(select(Allocation).where(Allocation.transaction_id == tx_id))
    if allocation:
        db.delete(allocation)
        db.commit()
    return envelope({"deleted": True}, request)


@app.post("/api/v1/imports/csv", status_code=201, response_model=Envelope[ImportPreviewOut])
async def import_csv(request: Request, file: UploadFile = File(...), account_id: str = "", db: Session = Depends(db_session)):
    account = db.get(Account, account_id)
    if not account:
        raise HTTPException(422, "Choose an account before importing")
    raw = await file.read(10 * 1024 * 1024 + 1)
    if len(raw) > 10 * 1024 * 1024:
        raise HTTPException(413, "CSV exceeds 10 MiB")
    digest = hashlib.sha256(raw).hexdigest()
    duplicate = db.scalar(select(ImportBatch).where(
        ImportBatch.file_hash == digest, ImportBatch.account_id == account_id, ImportBatch.state == "committed"))
    if duplicate:
        raise HTTPException(409, "This exact file was already imported for this account")
    try:
        text = raw.decode("utf-8-sig")
        reader = csv.DictReader(io.StringIO(text))
        rows = list(reader)
    except Exception as exc:
        raise HTTPException(422, "Could not parse UTF-8 CSV") from exc
    if not reader.fieldnames or len(rows) > 50000:
        raise HTTPException(422, "CSV needs headers and at most 50,000 rows")
    headers = {h.strip().casefold(): h for h in reader.fieldnames if h}
    date_col = next((headers[x] for x in ("purchase_date", "authorized_date", "date", "transaction date") if x in headers), None)
    amount_col = next((headers[x] for x in ("amount", "amount_minor") if x in headers), None)
    desc_col = next((headers[x] for x in ("description", "merchant", "name") if x in headers), None)
    if not date_col or not amount_col or not desc_col:
        raise HTTPException(422, "CSV needs date, amount and description columns; expected purchase_date/date, amount and description")
    candidates, errors = [], []
    for line, row in enumerate(rows, start=2):
        try:
            raw_date_text = (row.get(date_col) or "").strip()
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}(?:[T ].*)?", raw_date_text):
                raise ValueError("invalid ISO date")
            txdate = date.fromisoformat(raw_date_text[:10])
            amount_text = (row.get(amount_col) or "").replace("$", "").replace(",", "").strip()
            value = Decimal(amount_text)
            if amount_col.strip().casefold() == "amount_minor":
                if value != value.to_integral_value(): raise ValueError("amount_minor must be an integer")
                amount_minor = int(value)
            else:
                cents = value * 100
                if cents != cents.to_integral_value(): raise ValueError("amount must have no more than two decimal places")
                amount_minor = int(cents)
            description = (row.get(desc_col) or "").strip()[:500]
            if not description: raise ValueError("blank description")
            if amount_minor == 0: raise ValueError("zero amount")
            description_key = description.casefold()
            card_payment = bool(re.search(r"\b(credit card payment|card payment|payment thank you|autopay|payment to (chase|amex))\b", description_key))
            payroll = bool(re.search(r"\b(payroll|paycheck|salary|direct deposit|employer)\b", description_key))
            interest = bool(re.search(r"\b(interest|apy)\b", description_key))
            if account.kind == "credit_card":
                kind = "transfer" if amount_minor > 0 and card_payment else ("expense" if amount_minor < 0 else "refund")
            else:
                kind = "transfer" if card_payment else ("interest" if amount_minor > 0 and interest else
                                                          "income" if amount_minor > 0 and payroll else
                                                          "expense" if amount_minor < 0 else "transfer")
            candidates.append({"row": line, "purchase_date": txdate.isoformat(), "amount_minor": amount_minor,
                               "description": description, "kind": kind})
        except (ValueError, InvalidOperation, TypeError) as exc:
            errors.append({"row": line, "error": str(exc)[:100]})
    batch = ImportBatch(file_hash=digest, account_id=account_id, rows_json=json.dumps(candidates),
                        errors_json=json.dumps(errors), state="previewed")
    db.add(batch)
    db.commit()
    return envelope({"import_id": batch.id, "state": batch.state, "account_name": account.name,
                     "candidate_count": len(candidates), "error_count": len(errors),
                     "errors": errors[:100], "sample": candidates[:25],
                     "sign_convention": "negative=outflow; positive=card refund or checking income/interest",
                     "warning": "Review the preview. Overlapping statement files may duplicate transactions."}, request)


@app.post("/api/v1/imports/{batch_id}/commit", response_model=Envelope[ImportCommitOut])
def commit_import(batch_id: str, request: Request, db: Session = Depends(db_session)):
    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    batch = db.get(ImportBatch, batch_id)
    if not batch: raise HTTPException(404, "Import preview not found")
    if batch.state == "committed": raise HTTPException(409, "Import was already committed")
    candidates = json.loads(batch.rows_json)
    errors = json.loads(batch.errors_json)
    if errors: raise HTTPException(422, "Fix or remove invalid CSV rows before importing; no rows committed")
    compiled_rules = load_compiled_rules(db)
    created = 0
    for item in candidates:
        txdate = date.fromisoformat(item["purchase_date"])
        tx = Transaction(account_id=batch.account_id, amount_minor=item["amount_minor"], purchase_date=txdate,
                         posted_date=txdate if item["kind"] in {"income", "interest"} else None,
                         description=item["description"], merchant=item["description"], kind=item["kind"],
                         spend_type="regular", source="csv", status="posted")
        apply_rules(tx, db, compiled_rules)
        db.add(tx)
        created += 1
    batch.state = "committed"
    db.commit()
    return envelope({"import_id": batch.id, "state": batch.state, "created": created,
                     "warning": "Overlapping statement periods are not automatically deduplicated."}, request)


@app.get("/{path:path}", include_in_schema=False)
def frontend(path: str):
    index = ROOT / "frontend" / "dist" / "index.html"
    if path.startswith("api/"):
        raise HTTPException(404, "Not found")
    if not index.exists():
        return JSONResponse({"status": "building", "message": "Clonarch frontend has not been built yet"}, status_code=503)
    dist_dir = index.parent.resolve()
    asset = (dist_dir / path).resolve()
    if path and asset.is_relative_to(dist_dir) and asset.is_file():
        return FileResponse(asset)
    return FileResponse(index)
