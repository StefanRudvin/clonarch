#!/usr/bin/env python3
"""One-time, owner-approved removal of a bank-only duplicate Chase Item.

Default: read-only preview. --apply requires the app to be stopped. Always backs
up and tests cleanup on an in-memory copy before revoking the redundant Item.
Only use for the confirmed same checking/savings account pair; matching masks
alone are NOT proof of account identity. Never use this for unrelated accounts.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from collections import defaultdict
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[1]
DB = ROOT / "var" / "clonarch.sqlite3"


def plan(db):
    db.row_factory = sqlite3.Row
    chase = list(db.execute("SELECT id FROM plaid_connections WHERE institution_name='Chase'"))
    candidates = []
    retained = []
    for connection in chase:
        links = list(db.execute("SELECT account_id, mask, subtype FROM plaid_account_links WHERE connection_id=?", (connection['id'],)))
        kinds = sorted(row['subtype'] or '' for row in links)
        if kinds == ['checking', 'savings']:
            candidates.append((connection['id'], links))
        if kinds == ['checking', 'credit card', 'credit card', 'savings']:
            retained.append((connection['id'], links))
    if len(chase) != 2 or len(candidates) != 1 or len(retained) != 1:
        raise RuntimeError('Connection inventory differs from the approved two-Chase-Item scope; refusing changes')
    remove_id, links = candidates[0]
    keep_id, keep_links = retained[0]
    preserved = []
    for link in links:
        matches = [row for row in keep_links if (row['mask'], row['subtype']) == (link['mask'], link['subtype'])]
        if not link['mask'] or len(matches) != 1:
            raise RuntimeError('Bank account mappings differ from approved scope; refusing changes')
        if db.execute("SELECT count(*) FROM transactions WHERE account_id=? AND source!='plaid'", (link['account_id'],)).fetchone()[0]:
            raise RuntimeError('Redundant account has non-Plaid records; needs manual reconciliation')
        if db.execute('SELECT count(*) FROM import_batches WHERE account_id=?', (link['account_id'],)).fetchone()[0]:
            raise RuntimeError('Redundant account has CSV import history; needs manual reconciliation')
        canonical = matches[0]['account_id']
        groups = defaultdict(list)
        fields = ('currency', 'amount_minor', 'purchase_date', 'posted_date', 'description', 'status')
        for row in db.execute('SELECT * FROM transactions WHERE account_id=? ORDER BY id', (canonical,)):
            groups[tuple(row[field] for field in fields)].append(row)
        for row in db.execute('SELECT * FROM transactions WHERE account_id=? ORDER BY id', (link['account_id'],)):
            key = tuple(row[field] for field in fields)
            if groups[key]:
                kept = groups[key].pop(0)
                if (row['rule_locked'] or row['rule_reviewed']) and any(row[field] != kept[field] for field in ('kind', 'category_id', 'spend_type', 'event')):
                    raise RuntimeError('A reviewed redundant copy has conflicting markings; refusing to discard it')
            elif row['status'] == 'posted':
                preserved.append((row['id'], canonical))
    return {'remove_id': remove_id, 'keep_id': keep_id, 'account_ids': [row['account_id'] for row in links], 'preserved': sorted(preserved)}


def fingerprints(db, p):
    """Hash all rows outside removal scope, without printing financial values."""
    ids = p['account_ids']
    placeholders = ','.join('?' for _ in ids)
    result = {}
    for table in ('transactions', 'accounts', 'categories', 'rules', 'allocations', 'plaid_connections', 'plaid_account_links', 'plaid_transaction_sources', 'import_batches'):
        if table in ('transactions', 'plaid_transaction_sources', 'import_batches'):
            where, args = f'account_id NOT IN ({placeholders})', ids
        elif table == 'accounts':
            where, args = f'id NOT IN ({placeholders})', ids
        elif table == 'allocations':
            where, args = f'transaction_id NOT IN (SELECT id FROM transactions WHERE account_id IN ({placeholders}))', ids
        elif table == 'plaid_connections':
            where, args = 'id != ?', [p['remove_id']]
        elif table == 'plaid_account_links':
            where, args = 'connection_id != ?', [p['remove_id']]
        else:
            where, args = '1=1', []
        if p['preserved'] and table in ('transactions', 'plaid_transaction_sources', 'allocations'):
            preserved_ids = [entry[0] for entry in p['preserved']]
            column = 'id' if table == 'transactions' else 'transaction_id'
            where += f' AND {column} NOT IN ({",".join("?" for _ in preserved_ids)})'
            args = list(args) + preserved_ids
        rows = [tuple(row) for row in db.execute(f'SELECT * FROM {table} WHERE {where} ORDER BY 1', args)]
        result[table] = hashlib.sha256(json.dumps(rows, default=str, separators=(',', ':')).encode()).hexdigest()
    return result


def cleanup(db, p):
    ids = p['account_ids']
    placeholders = ','.join('?' for _ in ids)
    count = db.execute(f'SELECT count(*) FROM transactions WHERE account_id IN ({placeholders})', ids).fetchone()[0]
    # Keep unmatched posted activity on the confirmed canonical bank account.
    # The source marker allows a one-time exact match when the retained feed
    # eventually supplies this activity under different provider IDs.
    for transaction_id, canonical_account in p['preserved']:
        db.execute("UPDATE transactions SET account_id=?, source='plaid_reconciled' WHERE id=?", (canonical_account, transaction_id))
        db.execute('UPDATE plaid_transaction_sources SET account_id=? WHERE transaction_id=?', (canonical_account, transaction_id))
    # Preserve referential integrity: source aliases and allocation children first.
    db.execute(f'DELETE FROM allocations WHERE transaction_id IN (SELECT id FROM transactions WHERE account_id IN ({placeholders}))', ids)
    db.execute(f'DELETE FROM plaid_transaction_sources WHERE account_id IN ({placeholders})', ids)
    db.execute(f'DELETE FROM transactions WHERE account_id IN ({placeholders})', ids)
    db.execute('DELETE FROM plaid_account_links WHERE connection_id=?', (p['remove_id'],))
    db.execute(f'DELETE FROM accounts WHERE id IN ({placeholders})', ids)
    db.execute('DELETE FROM plaid_connections WHERE id=?', (p['remove_id'],))
    if db.execute('PRAGMA foreign_key_check').fetchall():
        raise RuntimeError('Foreign-key verification failed')
    return count - len(p['preserved'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    db = sqlite3.connect(f'file:{DB}?mode=ro', uri=True)
    p = plan(db)
    snapshot = sqlite3.connect(':memory:')
    db.backup(snapshot)
    snapshot.row_factory = sqlite3.Row
    snapshot.execute('PRAGMA foreign_keys=ON')
    original = fingerprints(snapshot, p)
    with snapshot:
        count = cleanup(snapshot, p)
        if fingerprints(snapshot, p) != original:
            raise RuntimeError('Non-target data changed during cleanup rehearsal')
    if snapshot.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
        raise RuntimeError('Rehearsal database integrity check failed')
    snapshot.close()
    print(f'Rehearsal passed: remove bank-only Chase Item, its two local account mappings and {count} redundant-feed rows; preserve {len(p["preserved"])} unmatched posted rows on the retained accounts.')
    print('Kept Chase bank/card records, Amex records, categories and rules verified unchanged in rehearsal.')
    if not args.apply:
        db.close()
        print('Read-only preview. No Plaid call or live database changes made.')
        return
    pid_path = ROOT / 'var' / 'server.pid'
    service_active = subprocess.run(['systemctl', '--user', 'is-active', '--quiet', 'clonarch.service'], check=False).returncode == 0
    if pid_path.exists() or service_active:
        raise RuntimeError('Stop Clonarch (systemctl --user stop clonarch.service / scripts/stop.sh) before applying this maintenance action')
    directory = ROOT / 'var' / 'backups'
    directory.mkdir(mode=0o700, exist_ok=True)
    os.chmod(directory, 0o700)
    backup = directory / ('before-chase-removal-final-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '.sqlite3')
    fd = os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    with sqlite3.connect(backup) as target:
        db.backup(target)
        if target.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
            raise RuntimeError('Recovery backup integrity check failed')
    db.close()
    print('Verified private recovery backup:', backup)
    # Owner explicitly requested revoking this redundant connection. Use the
    # existing credential adapter; no tokens/provider response bodies are logged.
    sys.path.insert(0, str(ROOT / 'backend' / 'src'))
    from clonarch.main import plaid_api, plaid_configuration
    configured = plaid_configuration()
    if not configured:
        raise RuntimeError('Plaid credentials unavailable; live data unchanged')
    with sqlite3.connect(f'file:{DB}?mode=ro', uri=True) as read:
        if plan(read) != p:
            raise RuntimeError('Inventory changed; aborting')
        encrypted = read.execute('SELECT access_token_encrypted FROM plaid_connections WHERE id=?', (p['remove_id'],)).fetchone()[0]
    token = configured[1].decrypt(encrypted.encode()).decode()
    plaid_api('item/remove', {'access_token': token})
    print('Plaid confirmed redundant Item removal. Remaining Items were not revoked.')
    live = sqlite3.connect(DB)
    live.row_factory = sqlite3.Row
    live.execute('PRAGMA foreign_keys=ON')
    try:
        with live:
            live.execute('BEGIN IMMEDIATE')
            if plan(live) != p:
                raise RuntimeError('Inventory changed after revocation; needs recovery from backup')
            before = fingerprints(live, p)
            removed = cleanup(live, p)
            if fingerprints(live, p) != before:
                raise RuntimeError('Non-target data changed')
        if live.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
            raise RuntimeError('Live database integrity check failed')
    finally:
        live.close()
    print(f'Local cleanup committed: {removed} redundant-feed rows removed; all non-target records unchanged.')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # Never print provider payloads, tokens or data-bearing exception reprs.
        print('Maintenance stopped:', str(exc) if isinstance(exc, (RuntimeError, AssertionError)) else type(exc).__name__, file=sys.stderr)
        sys.exit(1)
