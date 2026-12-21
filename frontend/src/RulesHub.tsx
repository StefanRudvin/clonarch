import React, { useCallback, useEffect, useMemo, useState } from 'react';
import AISuggestions from './AISuggestions';
import type { ApiLoader, Category } from './types';

export type RulesHubProps = {
  categories: Category[];
  load: ApiLoader;
  revision: number;
  aiPendingCount: number;
  localPendingCount: number;
  onChanged: (message: string) => Promise<void>;
  onLocalPendingCountChange?: (count: number) => void;
  defaultSubTab?: 'queue' | 'active';
};

type RuleRecord = {
  id: string;
  name: string;
  pattern: string;
  category_id: string | null;
  spend_type: 'regular' | 'exceptional';
  kind: string | null;
  priority: number;
  enabled: boolean;
};

type RuleDraft = {
  name: string;
  pattern: string;
  category_id: string;
  spend_type: 'regular' | 'exceptional';
  kind: string;
  priority: string;
  enabled: boolean;
};

type LocalSuggestion = {
  transaction_id: string;
  description: string;
  kind: string;
  category_id: string | null;
  category: string;
  spend_type: 'regular' | 'exceptional';
  suggested_pattern: string;
};

type LocalDraft = {
  pattern: string;
  category_id: string;
  spend_type: 'regular' | 'exceptional';
  kind: string;
};

export default function RulesHub({
  categories,
  load,
  revision,
  aiPendingCount,
  localPendingCount,
  onChanged,
  onLocalPendingCountChange,
  defaultSubTab = 'queue',
}: RulesHubProps) {
  const [subTab, setSubTab] = useState<'queue' | 'active'>(defaultSubTab);

  // Active rules state
  const [rules, setRules] = useState<RuleRecord[]>([]);
  const [rulesError, setRulesError] = useState('');
  const [rulesLoading, setRulesLoading] = useState(true);
  const [ruleFilter, setRuleFilter] = useState('');
  const [editingId, setEditingId] = useState('');
  const [editDraft, setEditDraft] = useState<RuleDraft | null>(null);
  const [ruleBusyId, setRuleBusyId] = useState('');

  // Create rule form state
  const [ruleName, setRuleName] = useState('');
  const [pattern, setPattern] = useState('');
  const [ruleCategory, setRuleCategory] = useState('');
  const [ruleType, setRuleType] = useState<'regular' | 'exceptional'>('regular');
  const [ruleKind, setRuleKind] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);
  const [createError, setCreateError] = useState('');

  // Local manual-edit suggestions state
  const [suggestions, setSuggestions] = useState<LocalSuggestion[]>([]);
  const [suggestionDrafts, setSuggestionDrafts] = useState<Record<string, LocalDraft>>({});
  const [suggestionsLoaded, setSuggestionsLoaded] = useState(false);
  const [suggestionsError, setSuggestionsError] = useState('');
  const [suggestionBusyId, setSuggestionBusyId] = useState('');

  const categoriesById = useMemo(
    () => new Map(categories.map(c => [c.id, c.name])),
    [categories],
  );

  const fetchRules = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await load('/rules', signal ? { signal } : undefined);
        if (signal?.aborted) return;
        setRules(Array.isArray(res?.data) ? (res.data as RuleRecord[]) : []);
        setRulesError('');
      } catch (e) {
        if (!signal?.aborted) setRulesError((e as Error).message);
      } finally {
        if (!signal?.aborted) setRulesLoading(false);
      }
    },
    [load],
  );

  const fetchSuggestions = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await load('/rules/suggestions', signal ? { signal } : undefined);
        if (signal?.aborted) return;
        const rows = Array.isArray(res?.data) ? (res.data as LocalSuggestion[]) : [];
        setSuggestions(rows);
        setSuggestionsLoaded(true);
        onLocalPendingCountChange?.(rows.length);
        setSuggestionDrafts(previous =>
          Object.fromEntries(
            rows.map(x => [
              x.transaction_id,
              {
                pattern: previous[x.transaction_id]?.pattern ?? x.suggested_pattern,
                category_id: previous[x.transaction_id]?.category_id ?? (x.category_id || ''),
                spend_type: previous[x.transaction_id]?.spend_type ?? x.spend_type,
                kind: previous[x.transaction_id]?.kind ?? '',
              },
            ]),
          ),
        );
        setSuggestionsError('');
      } catch (e) {
        if (!signal?.aborted) setSuggestionsError((e as Error).message);
      }
    },
    [load, onLocalPendingCountChange],
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchRules(controller.signal);
    void fetchSuggestions(controller.signal);
    const onRulesChanged = () => {
      void fetchRules();
      void fetchSuggestions();
    };
    window.addEventListener('clonarch-rules-changed', onRulesChanged);
    return () => {
      controller.abort();
      window.removeEventListener('clonarch-rules-changed', onRulesChanged);
    };
  }, [fetchRules, fetchSuggestions, revision]);

  const effectiveLocalPending = suggestionsLoaded ? suggestions.length : localPendingCount;
  const totalPendingCount = aiPendingCount + effectiveLocalPending;

  const filteredRules = useMemo(() => {
    const q = ruleFilter.trim().toLowerCase();
    if (!q) return rules;
    return rules.filter(r => {
      const catName = (r.category_id ? categoriesById.get(r.category_id) : 'Uncategorized') || '';
      return (
        r.name.toLowerCase().includes(q) ||
        r.pattern.toLowerCase().includes(q) ||
        catName.toLowerCase().includes(q) ||
        r.spend_type.toLowerCase().includes(q) ||
        (r.kind || '').toLowerCase().includes(q)
      );
    });
  }, [rules, ruleFilter, categoriesById]);

  function updateSuggestionDraft(id: string, key: keyof LocalDraft, value: string) {
    setSuggestionDrafts(previous => ({
      ...previous,
      [id]: {
        ...previous[id],
        [key]: value,
      },
    }));
  }

  async function createFromSuggestion(row: LocalSuggestion) {
    if (suggestionBusyId) return;
    setSuggestionBusyId(row.transaction_id);
    setSuggestionsError('');
    try {
      const draft = suggestionDrafts[row.transaction_id] || {
        pattern: row.suggested_pattern,
        category_id: row.category_id || '',
        spend_type: row.spend_type,
        kind: '',
      };
      const name = `${draft.kind || row.kind}: ${row.description}`.slice(0, 120);
      const res = await load(
        `/rules/suggestions/${encodeURIComponent(row.transaction_id)}/create`,
        {
          method: 'POST',
          body: JSON.stringify({
            name,
            pattern: draft.pattern ?? row.suggested_pattern,
            category_id: draft.category_id || null,
            spend_type: draft.spend_type || row.spend_type,
            kind: draft.kind || null,
          }),
        },
      );
      window.dispatchEvent(new Event('clonarch-rules-changed'));
      await fetchSuggestions();
      await fetchRules();
      const changed = res?.data?.changed ?? 0;
      await onChanged(`Rule created and applied to history (${changed} updated).`);
    } catch (e) {
      setSuggestionsError((e as Error).message);
    } finally {
      setSuggestionBusyId('');
    }
  }

  async function dismissSuggestion(row: LocalSuggestion) {
    if (suggestionBusyId) return;
    setSuggestionBusyId(row.transaction_id);
    setSuggestionsError('');
    try {
      await load(`/rules/suggestions/${encodeURIComponent(row.transaction_id)}/dismiss`, {
        method: 'POST',
        body: '{}',
      });
      await fetchSuggestions();
    } catch (e) {
      setSuggestionsError((e as Error).message);
    } finally {
      setSuggestionBusyId('');
    }
  }

  function startEditRule(rule: RuleRecord) {
    setEditingId(rule.id);
    setEditDraft({
      name: rule.name,
      pattern: rule.pattern,
      category_id: rule.category_id || '',
      spend_type: rule.spend_type,
      kind: rule.kind || '',
      priority: String(rule.priority),
      enabled: rule.enabled,
    });
    setRulesError('');
  }

  async function saveEditedRule(e: React.FormEvent) {
    e.preventDefault();
    if (!editingId || !editDraft || ruleBusyId) return;
    setRuleBusyId(editingId);
    setRulesError('');
    try {
      const res = await load(`/rules/${encodeURIComponent(editingId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ...editDraft,
          category_id: editDraft.category_id || null,
          kind: editDraft.kind || null,
          priority: Number(editDraft.priority),
        }),
      });
      setEditingId('');
      setEditDraft(null);
      window.dispatchEvent(new Event('clonarch-rules-changed'));
      await fetchRules();
      const changed = res?.data?.changed ?? 0;
      await onChanged(`Rule updated and applied to history (${changed} updated).`);
    } catch (err) {
      setRulesError((err as Error).message);
    } finally {
      setRuleBusyId('');
    }
  }

  async function deleteRule(rule: RuleRecord) {
    if (ruleBusyId) return;
    if (
      !window.confirm(
        `Delete “${rule.name}”? Existing transaction classifications will stay as they are, but this rule will stop applying to future transactions.`,
      )
    ) {
      return;
    }
    setRuleBusyId(rule.id);
    setRulesError('');
    try {
      await load(`/rules/${encodeURIComponent(rule.id)}`, { method: 'DELETE' });
      if (editingId === rule.id) {
        setEditingId('');
        setEditDraft(null);
      }
      window.dispatchEvent(new Event('clonarch-rules-changed'));
      await fetchRules();
      await onChanged(`Deleted rule “${rule.name}”.`);
    } catch (err) {
      setRulesError((err as Error).message);
    } finally {
      setRuleBusyId('');
    }
  }

  async function saveNewRule(e: React.FormEvent) {
    e.preventDefault();
    if (createBusy) return;
    setCreateBusy(true);
    setCreateError('');
    try {
      const res = await load('/rules', {
        method: 'POST',
        body: JSON.stringify({
          name: ruleName,
          pattern,
          category_id: ruleCategory || null,
          spend_type: ruleType,
          kind: ruleKind || null,
          priority: 100,
        }),
      });
      setRuleName('');
      setPattern('');
      setRuleKind('');
      window.dispatchEvent(new Event('clonarch-rules-changed'));
      await fetchRules();
      const changed = res?.data?.changed ?? 0;
      await onChanged(`Rule saved and applied to history (${changed} updated).`);
    } catch (err) {
      setCreateError((err as Error).message);
    } finally {
      setCreateBusy(false);
    }
  }

  async function applyAllRules() {
    if (applyBusy) return;
    setApplyBusy(true);
    setCreateError('');
    try {
      const res = await load('/rules/apply', { method: 'POST', body: '{}' });
      const changed = res?.data?.changed ?? 0;
      await onChanged(`Rules applied to history (${changed} updated).`);
    } catch (err) {
      setCreateError((err as Error).message);
    } finally {
      setApplyBusy(false);
    }
  }

  return (
    <div className="rules-hub">
      <div className="subtabs" role="group" aria-label="Rules view">
        <button
          type="button"
          className={subTab === 'queue' ? 'active' : ''}
          aria-pressed={subTab === 'queue'}
          onClick={() => setSubTab('queue')}
        >
          Review queue
          {totalPendingCount > 0 && (
            <span className="nav-badge" aria-label={`${totalPendingCount} pending items`}>
              {totalPendingCount}
            </span>
          )}
        </button>
        <button
          type="button"
          className={subTab === 'active' ? 'active' : ''}
          aria-pressed={subTab === 'active'}
          onClick={() => setSubTab('active')}
        >
          Active rules
          <span className="nav-badge subtle" aria-label={`${rules.length} active rules`}>
            {rules.length}
          </span>
        </button>
      </div>

      {subTab === 'queue' ? (
        <div className="rules-queue-stack">
          <AISuggestions
            categories={categories}
            load={load}
            revision={revision}
            onChanged={onChanged}
          />

          <section className="panel rule-suggestions" aria-label="Review your classifications">
            <div className="panel-head">
              <div>
                <h2>Review your classifications</h2>
                <p>
                  Your manual choices are saved. Adjust the rule’s category and transaction types
                  before creating it.
                </p>
              </div>
              <button
                type="button"
                className="text-button"
                disabled={Boolean(suggestionBusyId)}
                onClick={() => void fetchSuggestions()}
              >
                Refresh
              </button>
            </div>

            {suggestionsError && (
              <p className="error-text" role="alert">
                {suggestionsError}{' '}
                <button
                  type="button"
                  className="text-button"
                  onClick={() => void fetchSuggestions()}
                >
                  Retry
                </button>
              </p>
            )}

            {!suggestions.length && !suggestionsError && (
              <div className="empty">
                No pending classifications. Edit a transaction’s category or type to add it here.
              </div>
            )}

            {suggestions.map(row => {
              const draft = suggestionDrafts[row.transaction_id] || {
                pattern: row.suggested_pattern,
                category_id: row.category_id || '',
                spend_type: row.spend_type,
                kind: '',
              };
              const busy = suggestionBusyId === row.transaction_id;
              return (
                <div className="suggestion-card" key={row.transaction_id}>
                  <strong>{row.description}</strong>
                  <small>
                    Currently marked: {row.kind} · {row.category} · {row.spend_type}
                  </small>
                  <label>
                    Suggested match pattern
                    <input
                      value={draft.pattern ?? row.suggested_pattern}
                      onChange={e =>
                        updateSuggestionDraft(row.transaction_id, 'pattern', e.target.value)
                      }
                      disabled={busy}
                    />
                  </label>
                  <label>
                    Rule category
                    <select
                      value={draft.category_id ?? (row.category_id || '')}
                      onChange={e =>
                        updateSuggestionDraft(row.transaction_id, 'category_id', e.target.value)
                      }
                      disabled={busy}
                    >
                      <option value="">Uncategorized</option>
                      {categories.map(c => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Rule spending type
                    <select
                      value={draft.spend_type || row.spend_type}
                      onChange={e =>
                        updateSuggestionDraft(row.transaction_id, 'spend_type', e.target.value)
                      }
                      disabled={busy}
                    >
                      <option value="regular">Regular</option>
                      <option value="exceptional">Exceptional</option>
                    </select>
                  </label>
                  <label>
                    Rule transaction kind
                    <select
                      value={draft.kind ?? ''}
                      onChange={e =>
                        updateSuggestionDraft(row.transaction_id, 'kind', e.target.value)
                      }
                      disabled={busy}
                    >
                      <option value="">Leave unchanged</option>
                      <option value="expense">Expense</option>
                      <option value="refund">Refund</option>
                      <option value="income">Income</option>
                      <option value="transfer">Transfer</option>
                      <option value="interest">Interest</option>
                    </select>
                  </label>
                  <small>
                    Local suggestions allow surrounding text with <code>.*</code> and generalize
                    digit runs as <code>\d+</code>; no transaction text is sent to an LLM.
                  </small>
                  <div className="suggestion-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => void createFromSuggestion(row)}
                    >
                      {busy ? 'Saving…' : 'Create rule'}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => void dismissSuggestion(row)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              );
            })}
          </section>
        </div>
      ) : (
        <div className="lower-grid">
          <section className="panel" aria-label="Persistent categorization rules">
            <div className="panel-head">
              <div>
                <h2>Persistent categorization rules</h2>
                <p>
                  RE2 regular expressions run against merchant or description. New and edited rules
                  automatically apply to matching history.
                </p>
              </div>
              <button
                type="button"
                className="text-button"
                disabled={Boolean(ruleBusyId)}
                onClick={() => void fetchRules()}
              >
                Refresh
              </button>
            </div>

            <label className="transaction-search" style={{ display: 'block', maxWidth: 'none' }}>
              <span className="sr-only">Filter rules by name or pattern</span>
              <input
                type="search"
                value={ruleFilter}
                onChange={e => setRuleFilter(e.target.value)}
                placeholder="Filter rules by name or pattern…"
              />
            </label>

            <div className="rule-list">
              {rulesError && (
                <p className="error-text" role="alert">
                  {rulesError}{' '}
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => void fetchRules()}
                  >
                    Retry
                  </button>
                </p>
              )}

              {rulesLoading && !rules.length ? (
                <div className="empty" role="status">
                  Loading rules…
                </div>
              ) : rules.length === 0 && !rulesError ? (
                <div className="empty">No rules yet.</div>
              ) : filteredRules.length === 0 && !rulesError ? (
                <div className="empty">No rules match “{ruleFilter}”.</div>
              ) : (
                filteredRules.map(rule =>
                  editingId === rule.id && editDraft ? (
                    <form
                      className="stack-form rule-editor"
                      key={rule.id}
                      onSubmit={saveEditedRule}
                    >
                      <label>
                        Rule name
                        <input
                          required
                          value={editDraft.name}
                          disabled={ruleBusyId === rule.id}
                          onChange={e => setEditDraft({ ...editDraft, name: e.target.value })}
                        />
                      </label>
                      <label>
                        Match pattern
                        <input
                          required
                          value={editDraft.pattern}
                          disabled={ruleBusyId === rule.id}
                          onChange={e => setEditDraft({ ...editDraft, pattern: e.target.value })}
                        />
                      </label>
                      <label>
                        Category
                        <select
                          value={editDraft.category_id}
                          disabled={ruleBusyId === rule.id}
                          onChange={e =>
                            setEditDraft({ ...editDraft, category_id: e.target.value })
                          }
                        >
                          <option value="">Uncategorized</option>
                          {categories.map(c => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Spending type
                        <select
                          value={editDraft.spend_type}
                          disabled={ruleBusyId === rule.id}
                          onChange={e =>
                            setEditDraft({
                              ...editDraft,
                              spend_type: e.target.value as 'regular' | 'exceptional',
                            })
                          }
                        >
                          <option value="regular">Regular</option>
                          <option value="exceptional">Exceptional</option>
                        </select>
                      </label>
                      <label>
                        Transaction kind
                        <select
                          value={editDraft.kind}
                          disabled={ruleBusyId === rule.id}
                          onChange={e => setEditDraft({ ...editDraft, kind: e.target.value })}
                        >
                          <option value="">Leave unchanged</option>
                          <option value="expense">Expense</option>
                          <option value="refund">Refund</option>
                          <option value="income">Income</option>
                          <option value="transfer">Transfer</option>
                          <option value="interest">Interest</option>
                        </select>
                      </label>
                      <label>
                        Priority
                        <input
                          type="number"
                          min="0"
                          max="10000"
                          value={editDraft.priority}
                          disabled={ruleBusyId === rule.id}
                          onChange={e => setEditDraft({ ...editDraft, priority: e.target.value })}
                        />
                      </label>
                      <label className="rule-enabled">
                        <input
                          type="checkbox"
                          checked={editDraft.enabled}
                          disabled={ruleBusyId === rule.id}
                          onChange={e =>
                            setEditDraft({ ...editDraft, enabled: e.target.checked })
                          }
                        />{' '}
                        Enabled
                      </label>
                      <div className="suggestion-actions">
                        <button
                          type="submit"
                          className="primary"
                          disabled={ruleBusyId === rule.id}
                        >
                          {ruleBusyId === rule.id ? 'Saving…' : 'Save rule'}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={ruleBusyId === rule.id}
                          onClick={() => {
                            setEditingId('');
                            setEditDraft(null);
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="rule-row" key={rule.id}>
                      <div>
                        <strong>{rule.name}</strong>
                        <small>
                          <code>/{rule.pattern}/</code> ·{' '}
                          {(rule.category_id && categoriesById.get(rule.category_id)) ||
                            'Uncategorized'}{' '}
                          · {rule.kind || 'kind unchanged'} · {rule.spend_type}
                          {rule.enabled ? '' : ' · disabled'}
                        </small>
                      </div>
                      <div className="rule-actions">
                        <button
                          type="button"
                          className="mini-action"
                          disabled={Boolean(ruleBusyId)}
                          onClick={() => startEditRule(rule)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="mini-action delete-rule"
                          disabled={Boolean(ruleBusyId)}
                          onClick={() => void deleteRule(rule)}
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  ),
                )
              )}
            </div>
          </section>

          <section className="panel" aria-label="Create a rule">
            <h2>Create a rule</h2>
            <form className="stack-form" onSubmit={saveNewRule}>
              <label>
                Rule name
                <input
                  required
                  value={ruleName}
                  disabled={createBusy}
                  onChange={e => setRuleName(e.target.value)}
                />
              </label>
              <label>
                Merchant / description regex
                <input
                  required
                  placeholder="e.g. ^trader joe"
                  value={pattern}
                  disabled={createBusy}
                  onChange={e => setPattern(e.target.value)}
                />
              </label>
              <label>
                Category
                <select
                  value={ruleCategory}
                  disabled={createBusy}
                  onChange={e => setRuleCategory(e.target.value)}
                >
                  <option value="">Uncategorized</option>
                  {categories.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Spending type
                <select
                  value={ruleType}
                  disabled={createBusy}
                  onChange={e => setRuleType(e.target.value as 'regular' | 'exceptional')}
                >
                  <option value="regular">Regular</option>
                  <option value="exceptional">Exceptional</option>
                </select>
              </label>
              <label>
                Transaction kind
                <select
                  value={ruleKind}
                  disabled={createBusy}
                  onChange={e => setRuleKind(e.target.value)}
                >
                  <option value="">Leave unchanged</option>
                  <option value="expense">Expense</option>
                  <option value="refund">Refund</option>
                  <option value="income">Income</option>
                  <option value="transfer">Transfer</option>
                  <option value="interest">Interest</option>
                </select>
              </label>
              {createError && (
                <p className="error-text" role="alert">
                  {createError}
                </p>
              )}
              <button type="submit" className="primary" disabled={createBusy}>
                {createBusy ? 'Saving…' : 'Save & apply rule'}
              </button>
            </form>

            <button
              type="button"
              className="secondary wide"
              disabled={applyBusy}
              onClick={() => void applyAllRules()}
            >
              {applyBusy ? 'Re-applying…' : 'Re-apply all rules to history'}
            </button>
            <p className="tiny">
              New and edited rules automatically apply to matching history. Use Re-apply all rules
              if you changed priorities or deleted a rule.
            </p>
          </section>
        </div>
      )}
    </div>
  );
}
