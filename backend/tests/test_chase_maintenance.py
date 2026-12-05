"""Synthetic fixtures for the explicitly approved one-time maintenance script."""
import importlib.util
from pathlib import Path
import sqlite3

import pytest

spec = importlib.util.spec_from_file_location("chase_maintenance", Path(__file__).resolve().parents[2] / "scripts/remove-redundant-chase.py")
maintenance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(maintenance)


def fixture():
    db = sqlite3.connect(':memory:')
    db.row_factory = sqlite3.Row
    db.executescript('''
    PRAGMA foreign_keys=ON;
    CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE rules (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE plaid_connections (id TEXT PRIMARY KEY, institution_name TEXT);
    CREATE TABLE plaid_account_links (id TEXT PRIMARY KEY, connection_id TEXT REFERENCES plaid_connections(id), account_id TEXT REFERENCES accounts(id), mask TEXT, subtype TEXT);
    CREATE TABLE transactions (id TEXT PRIMARY KEY, account_id TEXT REFERENCES accounts(id), source TEXT, currency TEXT, amount_minor INTEGER, purchase_date TEXT, posted_date TEXT, description TEXT, status TEXT, rule_locked INTEGER, rule_reviewed INTEGER, kind TEXT, category_id TEXT, spend_type TEXT, event TEXT);
    CREATE TABLE allocations (id TEXT PRIMARY KEY, transaction_id TEXT REFERENCES transactions(id));
    CREATE TABLE plaid_transaction_sources (external_transaction_id TEXT PRIMARY KEY, account_id TEXT REFERENCES accounts(id), transaction_id TEXT REFERENCES transactions(id));
    CREATE TABLE import_batches (id TEXT PRIMARY KEY, account_id TEXT REFERENCES accounts(id));
    INSERT INTO plaid_connections VALUES ('keep','Chase'), ('remove','Chase'), ('amex','American Express');
    INSERT INTO categories VALUES ('other','Other');
    INSERT INTO rules VALUES ('rule','Keep this rule');
    ''')
    mappings = [('kbank','keep','1234','checking'), ('ksavings','keep','5678','savings'), ('card1','keep','9000','credit card'), ('card2','keep','9001','credit card'), ('rbank','remove','1234','checking'), ('rsavings','remove','5678','savings'), ('amex','amex','2222','credit card')]
    for account, connection, mask, subtype in mappings:
        db.execute('INSERT INTO accounts VALUES (?,?)', (account, 'Synthetic account'))
        db.execute('INSERT INTO plaid_account_links VALUES (?,?,?,?,?)', (account, connection, account, mask, subtype))
    entries = [('kept','kbank','EXAMPLE','posted',1,'transfer'), ('duplicate','rbank','EXAMPLE','posted',0,'expense'), ('kept-savings','ksavings','SAVINGS','posted',0,'interest'), ('duplicate-savings','rsavings','SAVINGS','posted',0,'interest'), ('unique','rbank','UNIQUE RECENT','posted',0,'income'), ('pending','rbank','PENDING','pending',0,'transfer')]
    for id_, account, description, status, reviewed, kind in entries:
        db.execute("INSERT INTO transactions VALUES (?,?,'plaid','USD',100,'2026-10-27','2026-10-27',?,?,0,?,?,NULL,'regular',NULL)", (id_, account, description, status, reviewed, kind))
        db.execute('INSERT INTO plaid_transaction_sources VALUES (?,?,?)', (id_, account, id_))
    db.commit()
    return db


def test_cleanup_preserves_unique_activity_and_all_non_target_records():
    with fixture() as db:
        plan = maintenance.plan(db)
        assert plan['preserved'] == [('unique', 'kbank')]
        before = maintenance.fingerprints(db, plan)
        assert maintenance.cleanup(db, plan) == 3
        assert maintenance.fingerprints(db, plan) == before
        row = db.execute("SELECT account_id, source, kind FROM transactions WHERE id='unique'").fetchone()
        assert tuple(row) == ('kbank', 'plaid_reconciled', 'income')
        source = db.execute("SELECT account_id, transaction_id FROM plaid_transaction_sources WHERE external_transaction_id='unique'").fetchone()
        assert tuple(source) == ('kbank', 'unique')
        assert db.execute('SELECT count(*) FROM transactions').fetchone()[0] == 3
        assert db.execute('SELECT count(*) FROM accounts').fetchone()[0] == 5
        assert db.execute('SELECT count(*) FROM plaid_connections').fetchone()[0] == 2
        assert db.execute("SELECT kind FROM transactions WHERE id='kept'").fetchone()[0] == 'transfer'
        assert not db.execute('PRAGMA foreign_key_check').fetchall()
        with pytest.raises(RuntimeError, match='scope'):
            maintenance.plan(db)


def test_cleanup_preview_refuses_unexpected_manual_data_or_reviewed_conflicts():
    with fixture() as db:
        db.execute("UPDATE transactions SET source='manual' WHERE id='duplicate'")
        with pytest.raises(RuntimeError, match='non-Plaid'):
            maintenance.plan(db)
    with fixture() as db:
        db.execute("UPDATE transactions SET rule_reviewed=1 WHERE id='duplicate'")
        with pytest.raises(RuntimeError, match='conflicting'):
            maintenance.plan(db)
