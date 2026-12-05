"""Monthly manual spending uses synthetic isolated databases and a controllable Eastern date."""
import os
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from uuid import uuid4

os.environ['CLONARCH_DATA_DIR'] = tempfile.mkdtemp(prefix='clonarch-recurring-test-')

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

import clonarch.main as main


@pytest.fixture
def household(tmp_path, monkeypatch):
    engine = create_engine(f'sqlite:///{tmp_path}/test.sqlite3', connect_args={'check_same_thread': False, 'timeout': 20})
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(main, 'engine', engine)
    monkeypatch.setattr(main, 'SessionLocal', sessions)
    today = [date(2024, 3, 30)]
    monkeypatch.setattr(main, 'household_today', lambda: today[0])
    with TestClient(main.app, base_url='http://192.168.105.10:8787') as client:
        context = client.get('/api/v1/context')
        headers = {'Origin': 'http://192.168.105.10:8787', 'X-CSRF-Token': context.headers['x-csrf-token'], 'Idempotency-Key': str(uuid4())}
        account = client.post('/api/v1/accounts', headers=headers, json={'name': 'Unconnected synthetic account', 'kind': 'other'}).json()['data']
        category = client.get('/api/v1/categories').json()['data'][0]
        yield client, headers, account, category, sessions, today


def payment(account, category, **changes):
    return {'account_id': account['id'], 'amount_minor': -12345, 'description': 'Synthetic monthly payment',
            'category_id': category['id'], 'spend_type': 'exceptional', 'start_date': '2024-01-31', **changes}


def rows(sessions):
    with sessions() as db:
        return db.scalars(select(main.Transaction).order_by(main.Transaction.purchase_date)).all()


def test_month_end_backfill_future_and_restart_catchup(household):
    client, headers, account, category, sessions, today = household
    with sessions() as db:
        db.add(main.Rule(name='Conflicting rule', pattern='Synthetic', kind='transfer', spend_type='regular'))
        db.commit()
    result = client.post('/api/v1/recurring-expenses', headers=headers, json=payment(account, category))
    assert result.status_code == 201, result.text
    data = result.json()['data']
    assert data['next_date'] == '2024-03-31' and data['version'] == 1
    assert [t.purchase_date for t in rows(sessions)] == [date(2024, 1, 31), date(2024, 2, 29)]
    assert all(t.kind == 'expense' and t.category_id == category['id'] and t.spend_type == 'exceptional' and t.rule_locked for t in rows(sessions))
    txs = client.get('/api/v1/transactions?month=2024-02').json()['data']
    assert txs[0]['recurring_id'] == data['id']
    assert txs[0]['date_provenance'] == 'manual_purchase'
    report = client.get('/api/v1/reports/monthly?month=2024-02').json()['data']
    assert report['actual']['exceptional_minor'] == 12345
    assert report['actual']['income_minor'] == 0
    assert report['normalized']['exceptional_minor'] == 12345
    for basis in ('actual', 'normalized'):
        trend = client.get(f'/api/v1/reports/trends?end_month=2024-03&months=3&basis={basis}').json()['data']
        assert [m['exceptional_expense_minor'] for m in trend['months']] == [12345, 12345, 0]
        items = client.get(f"/api/v1/reports/trends/items?month=2024-02&category_id={category['id']}&basis={basis}").json()['data']
        assert items['total_contribution_minor'] == 12345 and items['total'] == 1
    assert main.catch_up_recurring() == 0
    today[0] = date(2024, 4, 30)
    assert main.catch_up_recurring() == 2
    assert main.catch_up_recurring() == 0
    assert [t.purchase_date for t in rows(sessions)] == [date(2024, 1, 31), date(2024, 2, 29), date(2024, 3, 31), date(2024, 4, 30)]
    # Explicit Apply rules cannot turn monthly manually entered spending into transfers.
    client.post('/api/v1/rules/apply', headers=headers, json={})
    assert all(t.kind == 'expense' and t.spend_type == 'exceptional' for t in rows(sessions))
    with sessions() as db:
        schedule = db.get(main.RecurringExpense, data['id'])
        schedule.next_date = date(2024, 1, 31)  # Replay remains safe even if a cursor is reset.
        db.commit()
    assert main.catch_up_recurring() == 0
    # An actual app lifespan restart catches up without a browser or separate scheduler service.
    today[0] = date(2025, 1, 31)
    with TestClient(main.app, base_url='http://192.168.105.10:8787') as restarted:
        assert restarted.get('/api/v1/recurring-expenses').status_code == 200
    assert len(rows(sessions)) == 13
    assert rows(sessions)[-1].purchase_date == date(2025, 1, 31)


def test_idempotent_create_concurrent_catchup_and_invalid_replay(household):
    client, headers, account, category, sessions, today = household
    body = payment(account, category)
    def create():
        return client.post('/api/v1/recurring-expenses', headers=headers, json=body)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: create(), range(2)))
    assert all(r.status_code == 201 for r in results)
    assert results[0].json()['data']['id'] == results[1].json()['data']['id']
    assert len(rows(sessions)) == 2
    assert client.post('/api/v1/recurring-expenses', headers=headers, json={**body, 'amount_minor': -100}).status_code == 409
    today[0] = date(2024, 3, 31)
    with ThreadPoolExecutor(max_workers=2) as pool:
        created = list(pool.map(lambda _: main.catch_up_recurring(), range(2)))
    assert sum(created) == 1 and len(rows(sessions)) == 3
    # Individual manual corrections survive replay and do not affect the template.
    tx = rows(sessions)[0]
    assert client.patch(f'/api/v1/transactions/{tx.id}', headers=headers, json={'category_id': None}).status_code == 200
    assert main.catch_up_recurring() == 0
    assert rows(sessions)[0].category_id is None


def test_future_start_inclusive_end_stop_and_nonleap_anchor(household):
    client, headers, account, category, sessions, today = household
    body = payment(account, category, start_date='2025-01-31', end_date='2025-03-31')
    response = client.post('/api/v1/recurring-expenses', headers=headers, json=body)
    assert response.status_code == 201
    assert not rows(sessions)
    today[0] = date(2025, 4, 1)
    assert main.catch_up_recurring() == 3
    assert [t.purchase_date for t in rows(sessions)] == [date(2025, 1, 31), date(2025, 2, 28), date(2025, 3, 31)]
    assert client.get('/api/v1/recurring-expenses').json()['data'][0]['next_date'] is None
    headers = {**headers, 'Idempotency-Key': str(uuid4())}
    result = client.post('/api/v1/recurring-expenses', headers=headers, json=payment(account, category, start_date='2025-05-15'))
    schedule = result.json()['data']
    stopped = client.patch(f"/api/v1/recurring-expenses/{schedule['id']}", headers=headers, json={'expected_version': 1, 'active': False})
    assert stopped.status_code == 200 and stopped.json()['data']['next_date'] is None
    today[0] = date(2026, 5, 1)
    assert main.catch_up_recurring() == 0 and len(rows(sessions)) == 3


def test_edits_are_future_only_and_stale_edits_rejected(household):
    client, headers, account, category, sessions, today = household
    schedule = client.post('/api/v1/recurring-expenses', headers=headers, json=payment(account, category, start_date='2024-03-30')).json()['data']
    today[0] = date(2024, 4, 30)
    patch = {'expected_version': 1, 'amount_minor': -999, 'description': 'New amount', 'spend_type': 'regular', 'category_id': None, 'end_date': '2024-06-30'}
    response = client.patch(f"/api/v1/recurring-expenses/{schedule['id']}", headers=headers, json=patch)
    assert response.status_code == 200, response.text
    assert [t.amount_minor for t in rows(sessions)] == [-12345, -12345]  # Today already due.
    assert client.patch(f"/api/v1/recurring-expenses/{schedule['id']}", headers=headers, json=patch).status_code == 409
    today[0] = date(2024, 5, 30)
    assert main.catch_up_recurring() == 1
    latest = rows(sessions)[-1]
    assert latest.amount_minor == -999 and latest.spend_type == 'regular' and latest.category_id is None
    assert latest.description == 'New amount'
    today[0] = date(2024, 6, 30)
    stopped = client.patch(f"/api/v1/recurring-expenses/{schedule['id']}", headers=headers, json={'expected_version': 2, 'active': False})
    assert stopped.status_code == 200
    assert len(rows(sessions)) == 4  # Stop retains the payment already due today.
    today[0] = date(2024, 8, 30)
    assert main.catch_up_recurring() == 0


def test_validation_security_and_manual_classification(household):
    client, headers, account, category, sessions, today = household
    body = payment(account, category)
    for patch in ({'amount_minor': 0}, {'amount_minor': 1}, {'amount_minor': -1.5}, {'amount_minor': '-100'},
                  {'amount_minor': -100_000_000_001}, {'description': '   '}, {'account_id': 'missing'},
                  {'category_id': 'missing'}, {'category_id': ''}, {'kind': 'transfer'}, {'end_date': '2024-01-01'}, {'start_date': '1899-01-01'}):
        assert client.post('/api/v1/recurring-expenses', headers=headers, json={**body, **patch}).status_code == 422
    assert client.post('/api/v1/recurring-expenses', headers={k: v for k, v in headers.items() if k != 'Idempotency-Key'}, json=body).status_code == 422
    assert client.post('/api/v1/recurring-expenses', json=body).status_code == 403
    assert client.post('/api/v1/recurring-expenses', headers={**headers, 'Origin': 'https://foreign.example'}, json=body).status_code == 403
    schedule = client.post('/api/v1/recurring-expenses', headers=headers, json=body).json()['data']
    for patch in ({'amount_minor': None}, {'description': '   '}, {'spend_type': None}, {'active': True}, {'end_date': '2024-02-01'}, {'category_id': 'missing'}):
        assert client.patch(f"/api/v1/recurring-expenses/{schedule['id']}", headers=headers, json={'expected_version': 1, **patch}).status_code == 422
    assert client.patch(f"/api/v1/recurring-expenses/{schedule['id']}", json={'expected_version': 1, 'active': False}).status_code == 403
    with sessions() as db:
        db.add(main.Rule(name='Conflicting rule', pattern='Manual purchase', kind='transfer', spend_type='regular'))
        db.commit()
    tx = client.post('/api/v1/transactions', headers=headers, json={'account_id': account['id'], 'amount_minor': -1234,
        'purchase_date': '2024-03-01', 'description': 'Manual purchase', 'kind': 'expense', 'category_id': category['id'], 'spend_type': 'exceptional'}).json()['data']
    assert tx['kind'] == 'expense' and tx['spend_type'] == 'exceptional' and tx['category_id'] == category['id']


def test_failed_generation_rolls_back_occurrences_and_cursor(household, monkeypatch):
    client, headers, account, category, sessions, today = household
    client.post('/api/v1/recurring-expenses', headers=headers, json=payment(account, category, start_date='2024-04-30'))
    today[0] = date(2024, 5, 31)
    original = main.next_monthly_date
    def fail_after_flush(start, current):
        raise main.SQLAlchemyError('synthetic crash after transaction flush')
    monkeypatch.setattr(main, 'next_monthly_date', fail_after_flush)
    with pytest.raises(main.SQLAlchemyError):
        main.catch_up_recurring()
    assert not rows(sessions)
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(main.RecurringOccurrence)) == 0
        assert db.scalar(select(main.RecurringExpense.next_date)) == date(2024, 4, 30)
    monkeypatch.setattr(main, 'next_monthly_date', original)
    assert main.catch_up_recurring() == 2
    assert main.catch_up_recurring() == 0


def test_delete_manual_transaction_updates_reports_and_retains_recovery_row(household):
    client, headers, account, category, sessions, today = household
    added = client.post('/api/v1/transactions', headers=headers, json={
        'account_id': account['id'], 'amount_minor': -12000, 'purchase_date': '2024-01-10',
        'description': 'Manual annual charge', 'category_id': category['id'], 'kind': 'expense'})
    tx = added.json()['data']
    assert tx['can_delete'] is True
    allocation = client.put(f"/api/v1/transactions/{tx['id']}/allocation", headers=headers,
                            json={'start_month': '2024-01', 'end_month_exclusive': '2024-04'})
    assert allocation.status_code == 200
    assert client.get('/api/v1/reports/monthly?month=2024-02').json()['data']['normalized']['total_expense_minor'] == 4000
    response = client.delete(f"/api/v1/transactions/{tx['id']}", headers=headers)
    assert response.status_code == 204 and not response.content
    assert client.delete(f"/api/v1/transactions/{tx['id']}", headers=headers).status_code == 204
    assert client.get('/api/v1/transactions?month=2024-01').json()['data'] == []
    assert client.get('/api/v1/reports/monthly?month=2024-01').json()['data']['actual']['total_expense_minor'] == 0
    assert client.get('/api/v1/reports/monthly?month=2024-02').json()['data']['normalized']['total_expense_minor'] == 0
    for basis in ('actual', 'normalized'):
        points = client.get(f'/api/v1/reports/trends?end_month=2024-03&months=3&basis={basis}').json()['data']['months']
        assert all(point['regular_expense_minor'] == 0 for point in points)
        detail = client.get(f"/api/v1/reports/trends/items?month=2024-01&category_id={category['id']}&basis={basis}").json()['data']
        assert detail['total'] == 0 and detail['total_contribution_minor'] == 0
    with sessions() as db:
        retained = db.get(main.Transaction, tx['id'])
        assert retained.status == 'deleted' and retained.amount_minor == -12000 and retained.rule_reviewed
        assert db.scalar(select(main.Allocation).where(main.Allocation.transaction_id == tx['id'])) is not None
    assert client.patch(f"/api/v1/transactions/{tx['id']}", headers=headers, json={'category_id': None}).status_code == 409
    assert client.post(f"/api/v1/rules/suggestions/{tx['id']}/create", headers=headers,
                       json={'name': 'Stale', 'pattern': 'manual'}).status_code == 404
    assert client.delete('/api/v1/transactions/missing', headers=headers).status_code == 404


def test_delete_protects_nonmanual_sources_provider_aliases_and_csrf(household):
    client, headers, account, category, sessions, today = household
    ids = []
    with sessions() as db:
        for source in ('csv', 'plaid', 'plaid_reconciled', 'manual'):
            tx = main.Transaction(account_id=account['id'], amount_minor=-100, purchase_date=date(2024, 3, 1),
                                  description=f'Synthetic {source}', kind='expense', source=source, status='posted')
            db.add(tx)
            db.flush()
            ids.append(tx.id)
        db.add(main.PlaidTransactionSource(external_transaction_id='synthetic-alias', account_id=account['id'], transaction_id=ids[-1]))
        db.commit()
    visible = client.get('/api/v1/transactions?month=2024-03').json()['data']
    assert all(tx['can_delete'] is False for tx in visible)
    for tx_id in ids:
        assert client.delete(f'/api/v1/transactions/{tx_id}', headers=headers).status_code == 409
    manual = client.post('/api/v1/transactions', headers=headers, json={
        'account_id': account['id'], 'amount_minor': 1500, 'purchase_date': '2024-03-01',
        'description': 'Manual income', 'kind': 'income'}).json()['data']
    assert client.delete(f"/api/v1/transactions/{manual['id']}").status_code == 403
    assert client.delete(f"/api/v1/transactions/{manual['id']}", headers={**headers, 'Origin': 'https://foreign.example'}).status_code == 403
    with sessions() as db:
        assert all(db.get(main.Transaction, tx_id).status == 'posted' for tx_id in ids + [manual['id']])
    assert client.delete(f"/api/v1/transactions/{manual['id']}", headers=headers).status_code == 204
    assert client.get('/api/v1/reports/monthly?month=2024-03').json()['data']['actual']['income_minor'] == 0


def test_deleted_recurring_occurrence_stays_deleted_after_replay_and_restart(household):
    client, headers, account, category, sessions, today = household
    schedule = client.post('/api/v1/recurring-expenses', headers=headers, json=payment(account, category)).json()['data']
    tx = client.get('/api/v1/transactions?month=2024-01').json()['data'][0]
    assert tx['can_delete'] and tx['recurring_id'] == schedule['id']
    assert client.delete(f"/api/v1/transactions/{tx['id']}", headers=headers).status_code == 204
    with sessions() as db:
        assert db.get(main.RecurringOccurrence, (schedule['id'], date(2024, 1, 31))).transaction_id == tx['id']
        template = db.get(main.RecurringExpense, schedule['id'])
        assert template.active and template.version == 1
        template.next_date = date(2024, 1, 31)  # Replay cannot recreate a deleted occurrence.
        db.commit()
    assert main.catch_up_recurring() == 0
    today[0] = date(2024, 4, 30)
    with TestClient(main.app, base_url='http://192.168.105.10:8787') as restarted:
        assert restarted.get('/api/v1/transactions?month=2024-01').json()['data'] == []
        assert len(restarted.get('/api/v1/transactions?month=2024-04').json()['data']) == 1
    retained = rows(sessions)
    assert len(retained) == 4 and sum(tx.status == 'posted' for tx in retained) == 3
    assert retained[0].status == 'deleted'


def test_timezone_and_background_retry(monkeypatch):
    class Clock:
        @classmethod
        def now(cls, zone):
            return datetime(2024, 3, 1, 2, 0, tzinfo=timezone.utc).astimezone(zone)
    monkeypatch.setattr(main, 'datetime', Clock)
    assert main.household_today() == date(2024, 2, 29)
    calls = []
    def catchup():
        calls.append('attempt')
        if len(calls) == 1:
            raise main.SQLAlchemyError('synthetic failure')
    class Stop:
        def wait(self, timeout):
            assert timeout == 60
            return len(calls) == 2
    monkeypatch.setattr(main, 'catch_up_recurring', catchup)
    main.recurring_worker(Stop())
    assert calls == ['attempt', 'attempt']
