import React, { useEffect, useRef, useState } from 'react';
import './manual-transactions.css';

type Account = { id: string; name: string; owner: string; kind: string };
type Category = { id: string; name: string };
type Load = (path: string, options?: RequestInit) => Promise<any>;
type Saved = (message: string) => Promise<void>;
type Recurring = {
  id: string; version: number; account_name: string; description: string; amount_minor: number;
  category_id: string | null; category: string; spend_type: 'regular' | 'exceptional';
  start_date: string; end_date: string | null; next_date: string | null; active: boolean;
};

export function amountInCents(value: string): number {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) throw new Error('Enter a positive USD amount with at most two decimal places.');
  const [whole, fraction = ''] = value.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents < 1 || cents > 100_000_000_000) throw new Error('Amount must be between $0.01 and $1,000,000,000.00.');
  return cents;
}

function requestKey() {
  // randomUUID() requires HTTPS; getRandomValues() also works on the approved LAN HTTP origin.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function todayEastern() {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const part = (type: string) => parts.find(p => p.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}
const money = (minor: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(minor / 100);

export function ManualTransactionForm({ accounts, categories, load, onSaved }: {
  accounts: Account[]; categories: Category[]; load: Load; onSaved: Saved;
}) {
  const [accountId, setAccountId] = useState(accounts[0]?.id || '');
  const [extraAccounts, setExtraAccounts] = useState<Account[]>([]);
  const [newAccount, setNewAccount] = useState('');
  const [kind, setKind] = useState('expense'), [transferDirection, setTransferDirection] = useState<'outflow' | 'inflow'>('outflow'), [repeat, setRepeat] = useState(false);
  const [date, setDate] = useState(todayEastern), [endDate, setEndDate] = useState('');
  const [amount, setAmount] = useState(''), [description, setDescription] = useState('');
  const [categoryId, setCategoryId] = useState(''), [spendType, setSpendType] = useState('regular');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const request = useRef<{ signature: string; key: string } | null>(null);
  const options = [...accounts, ...extraAccounts.filter(a => !accounts.some(original => original.id === a.id))];
  useEffect(() => { if (!accountId && accounts[0]) setAccountId(accounts[0].id); }, [accounts, accountId]);

  async function createAccount() {
    if (busy || !newAccount.trim()) return;
    setBusy(true); setError('');
    try {
      const result = await load('/accounts', { method: 'POST', body: JSON.stringify({ name: newAccount.trim(), owner: 'Household', kind: 'other' }) });
      setExtraAccounts(previous => [...previous, result.data]);
      setAccountId(result.data.id); setNewAccount('');
      await onSaved('Manual account created. No bank connection was made.');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError('');
    try {
      const sign = kind === 'expense' || (kind === 'transfer' && transferDirection === 'outflow') ? -1 : 1;
      const minor = amountInCents(amount) * sign;
      const common = { account_id: accountId, amount_minor: minor, description, category_id: categoryId || null, spend_type: spendType };
      if (repeat && kind === 'expense') {
        const body = JSON.stringify({ ...common, start_date: date, end_date: endDate || null });
        if (request.current?.signature !== body) request.current = { signature: body, key: requestKey() };
        await load('/recurring-expenses', { method: 'POST', headers: { 'Idempotency-Key': request.current.key }, body });
        request.current = null;
      } else {
        await load('/transactions', { method: 'POST', body: JSON.stringify({ ...common, kind, purchase_date: date, posted_date: ['income', 'interest'].includes(kind) ? date : null }) });
      }
      setAmount(''); setDescription('');
      await onSaved(repeat ? 'Monthly payment saved. Payments due through today are included in spending; future ones will be added when due.' : 'Transaction saved');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return <form className="entry-form" onSubmit={submit} aria-label="Add manual transaction">
    <label>Account<select required value={accountId} onChange={e => setAccountId(e.target.value)} disabled={busy}>
      {!options.length && <option value="">Choose an account</option>}
      {options.map(a => <option key={a.id} value={a.id}>{a.name} · {a.owner}</option>)}
      <option value="__new__">+ New manual account (no Plaid)</option>
    </select></label>
    {accountId === '__new__' && <div className="manual-account wide-label"><label>Manual account name<input maxLength={100} value={newAccount} onChange={e => setNewAccount(e.target.value)} placeholder="e.g. Other household account" disabled={busy}/></label><button type="button" className="secondary" disabled={busy || !newAccount.trim()} onClick={createAccount}>Create account</button></div>}
    <label>Type<select value={kind} disabled={busy} onChange={e => { setKind(e.target.value); if (e.target.value !== 'expense') setRepeat(false); }}><option value="expense">Purchase</option><option value="income">Paycheck / income</option><option value="refund">Refund</option><option value="transfer">Transfer / card payment</option><option value="interest">Interest</option></select></label>
    {kind === 'transfer' && <label>Transfer direction<select value={transferDirection} onChange={e => setTransferDirection(e.target.value as 'outflow' | 'inflow')} disabled={busy}><option value="outflow">Outgoing (-)</option><option value="inflow">Incoming (+)</option></select></label>}
    <label>{repeat ? 'Start date' : ['income', 'interest'].includes(kind) ? 'Deposit date' : 'Purchase date'}<input required type="date" min={repeat ? '1900-01-01' : undefined} max={repeat ? '9998-12-31' : undefined} value={date} onChange={e => setDate(e.target.value)} disabled={busy}/></label>
    <label>Amount (USD)<input required type="number" min="0.01" max="1000000000" step="0.01" placeholder="0.00" value={amount} onChange={e => setAmount(e.target.value)} disabled={busy}/></label>
    <label className="wide-label">Description<input required maxLength={500} value={description} onChange={e => setDescription(e.target.value)} disabled={busy}/></label>
    <label>Category<select value={categoryId} onChange={e => setCategoryId(e.target.value)} disabled={busy}><option value="">Uncategorized</option>{categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
    <label>Spending type<select value={spendType} onChange={e => setSpendType(e.target.value)} disabled={busy}><option value="regular">Regular</option><option value="exceptional">Exceptional</option></select></label>
    {kind === 'expense' && <label className="monthly-toggle wide-label"><input type="checkbox" checked={repeat} onChange={e => setRepeat(e.target.checked)} disabled={busy}/> Repeat monthly</label>}
    {repeat && <>
      <label>End date (optional)<input type="date" min={date} value={endDate} onChange={e => setEndDate(e.target.value)} disabled={busy}/></label>
      <p className="tiny recurring-note">One expense per month starting on your chosen date, through the end date if set. Dates at month-end use the last available day in shorter months, then return to your original day. Past payments are added now; future payments count only when due (Eastern time). These are assumed payments, not bank-confirmed charges. Do not also import the same charges.</p>
    </>}
    {error && <p className="error-text recurring-note" role="alert">{error}</p>}
    <button className="primary" disabled={busy || !accountId || accountId === '__new__'}>{busy ? 'Saving…' : repeat ? 'Add monthly payment' : 'Add transaction'}</button>
  </form>;
}

export function RecurringExpenses({ categories, revision, load, onSaved }: {
  categories: Category[]; revision: number; load: Load; onSaved: Saved;
}) {
  const [rows, setRows] = useState<Recurring[]>([]), [error, setError] = useState('');
  const [busy, setBusy] = useState(false), [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<Recurring | null>(null), [amount, setAmount] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    load('/recurring-expenses', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setRows(result.data); setError(''); }
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [revision, load, attempt]);

  async function update(row: Recurring, changes: object, message: string) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await load(`/recurring-expenses/${encodeURIComponent(row.id)}`, { method: 'PATCH', body: JSON.stringify({ expected_version: row.version, ...changes }) });
      setDraft(null); setAttempt(v => v + 1); await onSaved(message);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function save(event: React.FormEvent) {
    event.preventDefault(); if (!draft) return;
    try { void update(draft, { amount_minor: -amountInCents(amount), description: draft.description, category_id: draft.category_id, spend_type: draft.spend_type, end_date: draft.end_date || null }, 'Monthly payment updated for future dates. Existing transactions were not changed.'); }
    catch (e) { setError((e as Error).message); }
  }
  return <section className="recurring-list" aria-label="Monthly manual payments">
    <h3>Monthly manual payments</h3>
    <p className="tiny">Due payments appear in transactions and both spending views. Edit changes future payments only; stop keeps payments already due. Change an existing payment’s category/type separately in Transactions.</p>
    {error && <div role="alert" className="error-text">{error} <button className="text-button" onClick={() => { setDraft(null); setAttempt(v => v + 1); }}>Refresh payments</button></div>}
    {!rows.length && !error && <p className="tiny">No monthly payments yet.</p>}
    {rows.map(row => draft?.id === row.id ? <form className="entry-form recurring-editor" key={row.id} onSubmit={save} aria-label={`Edit ${row.description}`}>
      <label className="wide-label">Payment description<input required maxLength={500} value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} disabled={busy}/></label>
      <label>Monthly amount (USD)<input required type="number" min="0.01" max="1000000000" step="0.01" value={amount} onChange={e => setAmount(e.target.value)} disabled={busy}/></label>
      <label>Payment category<select value={draft.category_id || ''} onChange={e => setDraft({ ...draft, category_id: e.target.value || null })} disabled={busy}><option value="">Uncategorized</option>{categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      <label>Payment spending type<select value={draft.spend_type} onChange={e => setDraft({ ...draft, spend_type: e.target.value as Recurring['spend_type'] })} disabled={busy}><option value="regular">Regular</option><option value="exceptional">Exceptional</option></select></label>
      <label>Payment end date<input type="date" min={todayEastern() > row.start_date ? todayEastern() : row.start_date} value={draft.end_date || ''} onChange={e => setDraft({ ...draft, end_date: e.target.value || null })} disabled={busy}/></label>
      <div className="suggestion-actions wide-label"><button className="primary" disabled={busy}>Save future payments</button><button type="button" className="secondary" disabled={busy} onClick={() => setDraft(null)}>Cancel</button></div>
    </form> : <div className="recurring-row" key={row.id}>
      <div><strong>{row.description} · {money(-row.amount_minor)}/month</strong><small>{row.account_name} · {row.category} · {row.spend_type}</small><small>From {row.start_date}{row.end_date ? ` through ${row.end_date}` : ''} · {!row.active ? 'Stopped' : row.next_date ? `Next: ${row.next_date}` : 'Ended'}</small></div>
      {row.active && row.next_date && <div className="suggestion-actions"><button className="text-button" disabled={busy} onClick={() => { setDraft(row); setAmount((-row.amount_minor / 100).toFixed(2)); }}>Edit payment</button><button className="text-button" disabled={busy} onClick={() => { if (window.confirm(`Stop “${row.description}”? Payments already due, including today, will remain in spending.`)) void update(row, { active: false }, 'Monthly payment stopped. Payments already due were kept.'); }}>Stop payment</button></div>}
    </div>)}
  </section>;
}
