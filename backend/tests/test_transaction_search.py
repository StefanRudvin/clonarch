"""All-month text/RE2 search uses isolated synthetic data, never real financial records."""
import os
import tempfile
from datetime import date

os.environ['CLONARCH_DATA_DIR'] = tempfile.mkdtemp(prefix='clonarch-search-test-')

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
import clonarch.main as main


@pytest.fixture
def search_household(tmp_path, monkeypatch):
    engine = create_engine(f'sqlite:///{tmp_path}/search.sqlite3', connect_args={'check_same_thread': False})
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(main, 'engine', engine)
    monkeypatch.setattr(main, 'SessionLocal', sessions)
    with TestClient(main.app, base_url='http://192.168.105.10:8787') as client:
        context = client.get('/api/v1/context')
        headers = {'Origin': 'http://192.168.105.10:8787', 'X-CSRF-Token': context.headers['x-csrf-token']}
        with sessions() as db:
            account = main.Account(name='Offsite Checking', owner='Synthetic Owner', kind='other')
            category = main.Category(name='Synthetic Dining')
            db.add_all([account, category]); db.commit()
            yield client, headers, sessions, account.id, category.id


def add(sessions, account_id, category_id=None, **kwargs):
    data = {'id': 'example', 'account_id': account_id, 'category_id': category_id, 'amount_minor': -12345,
            'description': 'Synthetic merchant purchase', 'merchant': 'CAVA 42', 'purchase_date': date(2023, 4, 3),
            'posted_date': date(2023, 4, 5), 'kind': 'expense', 'spend_type': 'exceptional', 'status': 'posted', 'source': 'manual'}
    with sessions() as db:
        tx = main.Transaction(**{**data, **kwargs})
        db.add(tx); db.commit()
        return tx.id


def search(client, headers, **body):
    return client.post('/api/v1/transactions/search', headers=headers, json=body)


def test_all_months_and_pagination_beyond_old_cap(search_household):
    client, headers, sessions, account_id, category_id = search_household
    with sessions() as db:
        for index in range(307):
            db.add(main.Transaction(id=f'synthetic-{index:04d}', account_id=account_id, amount_minor=-101,
                category_id=category_id, description=f'Search Target purchase {index}', kind='expense',
                purchase_date=date(2024 + index % 2, index % 12 + 1, index % 28 + 1), status='posted'))
        db.commit()
    for status in ('pending', 'removed', 'deleted'):
        add(sessions, account_id, id=status, status=status, description='Search Target hidden')
    seen, dates = [], []
    for offset in (0, 100, 200, 300):
        response = search(client, headers, query='search TARGET', offset=offset, limit=100)
        assert response.status_code == 200, response.text
        data = response.json()['data']
        assert data['total'] == 307 and data['offset'] == offset and data['limit'] == 100
        seen.extend(tx['id'] for tx in data['items'])
        dates.extend(tx['purchase_date'] for tx in data['items'])
    assert len(seen) == len(set(seen)) == 307
    assert dates == sorted(dates, reverse=True)
    assert dates[0][:4] == '2025' and dates[-1][:4] == '2024'
    assert search(client, headers, offset=400).json()['data']['items'] == []
    assert search(client, headers).json()['data']['total'] == 307
    assert len(client.get('/api/v1/transactions?limit=1000').json()['data']) == 250
    # Matching does not alter classification, amounts or transaction statuses.
    with sessions() as db:
        tx = db.get(main.Transaction, 'synthetic-0001')
        assert tx.amount_minor == -101 and tx.category_id == category_id and tx.kind == 'expense'
        assert db.get(main.Transaction, 'deleted').status == 'deleted'


def test_plain_terms_search_displayed_fields_and_exact_decimal_amounts(search_household):
    client, headers, sessions, account_id, category_id = search_household
    add(sessions, account_id, category_id, description='Café receipt [shop].', event='Synthetic Event', source='csv')
    for query in ('CAVA offsite dining -123.45', '2023-04-03 2023-04-05', 'USD CSV exceptional expense',
                  'café [shop].', 'Synthetic Owner', 'Synthetic Event'):
        result = search(client, headers, query=query)
        assert result.status_code == 200
        assert result.json()['data']['total'] == 1, query
    assert search(client, headers, query='cava impossible').json()['data']['total'] == 0
    assert search(client, headers, query='[shop].', mode='text').json()['data']['total'] == 1
    assert search(client, headers, query="'; DROP TABLE transactions;--").json()['data']['total'] == 0
    assert search(client, headers, query='   ').json()['data']['total'] == 1


def test_regex_search_is_case_insensitive_per_field_not_full_string(search_household):
    client, headers, sessions, account_id, category_id = search_household
    add(sessions, account_id, category_id)
    add(sessions, account_id, id='second', description='MARSHALL PURCHASE', merchant=None, purchase_date=date(2025, 6, 1))
    assert search(client, headers, query='cava|marshall', mode='regex').json()['data']['total'] == 2
    assert search(client, headers, query=r'^cava\s+\d+$', mode='regex').json()['data']['total'] == 1
    assert search(client, headers, query=r'^-123\.45$', mode='regex').json()['data']['total'] == 2
    assert search(client, headers, query=r'^offsite checking$', mode='regex').json()['data']['total'] == 2
    assert search(client, headers, query=r'^cava$', mode='regex').json()['data']['total'] == 0
    assert search(client, headers, query='', mode='regex').json()['data']['total'] == 2
    # Linear-time RE2, not Python's potentially catastrophic backtracking engine.
    assert search(client, headers, query=r'(a+)+$', mode='regex').status_code == 200


def test_invalid_regex_bounds_and_csrf_fail_safely(search_household):
    client, headers, sessions, account_id, category_id = search_household
    add(sessions, account_id)
    for regex in ('[', '(?=cava)', r'(cava)\1'):
        response = search(client, headers, query=regex, mode='regex')
        assert response.status_code == 422
        assert 'RE2 regex' in response.json()['detail']
        assert regex not in response.json()['detail']
    for body in ({'query': 'a' * 513}, {'mode': 'sql'}, {'offset': -1}, {'limit': 101}, {'limit': 0}, {'month': '2024-01'}):
        assert search(client, headers, **body).status_code == 422
    assert search(client, {}, query='cava').status_code == 403
    assert search(client, {**headers, 'Origin': 'https://foreign.example'}, query='cava').status_code == 403
    result = search(client, headers, query='cava')
    assert result.status_code == 200 and result.headers['Cache-Control'] == 'no-store'


def test_filters_apply_before_pagination_and_category_edits_change_results(search_household):
    client, headers, sessions, account_id, category_id = search_household
    add(sessions, account_id, category_id)
    for kind in ('income', 'interest', 'transfer', 'refund'):
        add(sessions, account_id, id=kind, kind=kind, amount_minor=200, merchant=None)
    data = search(client, headers, hide_non_expenses=True, limit=1).json()['data']
    assert data['total'] == 2 and len(data['items']) == 1
    assert search(client, headers, uncategorized=True).json()['data']['total'] == 4
    assert search(client, headers, query='dining').json()['data']['total'] == 1
    updated = client.patch('/api/v1/transactions/example', headers=headers, json={'category_id': None, 'spend_type': 'regular'})
    assert updated.status_code == 200
    assert search(client, headers, query='dining').json()['data']['total'] == 0
    matches = search(client, headers, query='cava regular').json()['data']['items']
    assert len(matches) == 1 and matches[0]['rule_locked']
    assert client.delete('/api/v1/transactions/example', headers=headers).status_code == 204
    assert search(client, headers, query='cava').json()['data']['total'] == 0
