# Running implementation status — 0.1.0

Updated 2026-10-30. Running on the current VM at `http://192.168.105.10:8787`. Only app listener is the specifically bound private IPv4 address/port; no router, firewall, DNS, tunnel or shell startup changes made. The explicitly approved user-level systemd service starts at boot/restarts on failure; user lingering was already enabled.

## Usable now

- Responsive React single-page UI with actual/smoothed toggle, month picker and USD totals.
- **Search tab:** plain-text or case-insensitive RE2 regex across all posted transactions/all months, not just the monthly 250-row list. Full dates, exact match count, 50-row pages, hide-non-expense/uncategorized filters, invalid-regex/error/retry handling. Edit category, spending type or kind inline; allocation controls and manual-only Delete also work. Changes refresh results/reports; queries stay local and are not stored. Pending/removed/deleted records excluded; no new bulk or financial amount/date editing. Uses query-only POST `/transactions/search`, documented in API.md.
- Dedicated Trends tab (separate from the selected-month Overview): income/spending bar chart with 3/6/12-month ranges ending at the selected month, large Regular/Exceptional/Refunds/Income/Interest/Transfers filters, and category multi-select/search with monthly chart and heatmap table. Exact-value tables support keyboard/touch use. Transfers show separate gross directions; interest is separate from income. Defaults: three months, regular/exceptional/refunds/income on, transfers/interest off. Filters affect this dashboard only; old selected-month cards below are unfiltered.
- Both Trends charts label the main bar types (Income/Spending, plus enabled movement types) directly and display exact aggregate totals on bars and in an always-visible month-by-month table. Spending totals sum category segments including negative refunds; per-category details remain expandable. More horizontal spacing keeps type/amount labels readable; long ranges scroll.
- Both Trends charts support clicking/tapping a category segment (or Enter/Space) to open a paginated, read-only list of contributing transactions for that month/category and active spending filters. `/reports/trends/items` returns exact actual or smoothed contributions (including purchases outside the month), original amounts, and all-page totals. Income/interest/transfer series are not category spending drill-downs. List has loading/error/retry, Close/Escape and pagination; browser/iPad visual review pending.
- New query-only `/reports/trends` aggregates all posted rows (not the capped transaction list), by category/month; supports actual and smoothed basis with exact-cent allocations from outside the report range. Current-month/unknown-history warnings are explicit. Income less smoothed spending is not labeled actual surplus. Also corrected the older monthly normalized report when a bill's actual purchase month lies outside its spread period.
- Header theme selector: System (default), Light, or Dark. Preference is saved in this browser; System follows device appearance changes. Same-origin pre-paint script avoids a light flash without weakening CSP. Dark styling covers forms, transactions, notices and allocation dialog.
- FastAPI same-origin JSON endpoints on SQLite; basic CSRF token + exact Origin/Host validation; SQLite data in project-local private `var/` directory.
- Synthetic account placeholders (four card labels with generic household ownership plus Chase Checking/Owner). They are **not linked bank accounts**; account editor is not implemented.
- Manual transaction input supports expense/income/refund/transfer/interest with explicit category and regular/exceptional spending type. Explicit choices are preserved over matching rules on creation. Interest is distinct from income and excluded from spending/income totals; checking/savings Plaid or CSV inflows labeled as interest are detected where possible.
- **Repeat monthly** for manual purchases: set amount, category, regular/exceptional, start date and optional inclusive end date. Create a manual account without Plaid from the account picker. Due dates through Eastern today become ordinary assumed manual expenses, including backfill; future payments do not count early. Month-end dates clip shorter months then return to the original day. Startup/minute worker catches up without external calls. Edit future payment details or stop while retaining due history. Generated transactions are labeled monthly manual payments and protected from Apply rules. No automatic deduplication against imported/connected transactions; don't enter the same spending twice. Rule-only GitHub backups do not include these schedules. API details: `/recurring-expenses` GET/POST and `/recurring-expenses/{id}` PATCH in API.md.
- Persistent RE2 rules match merchant or description case-insensitively and can set category, regular/exceptional type, and transaction kind (including income/transfers/interest); users can edit or delete existing rules. Rule edits affect future records; “Apply rules to history” re-evaluates existing rows.
- Manual transaction classification edits are saved in SQLite and appear in a pending-review queue on the Rules tab. “Create rule” derives a local regex candidate by replacing digit runs with `\\d+` and wrapping it in `.*` wildcards so surrounding text is allowed; the owner can edit the pattern, category, regular/exceptional type, and transaction kind before accepting/dismissing. Accepting saves the rule and updates the source transaction; the rule applies to future matches. No transaction text is sent to an LLM by this local suggestion.
- Delete manually added transactions (including individual monthly manual payments) from either transaction list, after confirmation. Imported/bank transactions are protected even if manually recategorized. Deletion retains a private tombstone, removes the payment from all spending/income/normalized reports, and leaves monthly recurrence unchanged. Deleted monthly occurrences cannot reappear on catch-up/restart. No undo UI.
- Explicit expense/refund month spreading with exact-cent arithmetic; actual vs smoothed totals separate.
- Each transaction list (overview and full list) has shared **Hide transfers, income & interest** and **Only uncategorized** filters; they filter rows without changing stored data. Refunds remain visible. CSV initial preview and explicit commit. CSV must have recognized ISO-style date, signed amount and description headers; negative outflow, positive inflow/refund. Checking positive rows are inferred as income/interest only on matching descriptions; other checking inflows and card-payment-like descriptions are transfers; other card positive rows are refunds. Review before commit; overlapping-file periods are **not deduplicated**, and bank-specific debit/credit CSV mapping waits for provided headers.
- React production bundle is served by FastAPI on same origin; no third-party font CDN.
- **Mobile & Tailscale backend prep (2026-12-05):** configurable exact `CLONARCH_ALLOWED_HOSTS`/`CLONARCH_ALLOWED_ORIGINS` (wildcards rejected), foreign-Origin read rejection, HTTPS-aware `clonarch_session` cookies (including loopback `X-Forwarded-Proto: https` for tailnet-only `tailscale serve`), `offset` pagination on `GET /api/v1/transactions`, non-blocking `POST /api/v1/plaid/{id}/sync-jobs` (`202` with per-connection coalescing) + `GET /api/v1/plaid/sync-jobs/{job_id}`, and typed Pydantic `response_model` annotations across `/api/v1` with `scripts/export-openapi.py` for Swift codegen. iOS device authentication/authorization remains TBD.
- **Effective purchase-date overrides & Plaid date-lock protection (2026-12-21):** additive `source_purchase_date` and `date_locked` columns on `transactions`, `purchase_date` / `reset_purchase_date` support on `PATCH /api/v1/transactions/{id}`, **Effective date** picker + original bank date display + **Reset to bank date** + Toast Undo in the slide-over Transaction Inspector, and Plaid sync protection so `modified` refreshes and rule re-applications never overwrite manual date adjustments. Includes `scripts/normalize-mortgage-dates.py` for auditable, backed-up normalization of Saturday pre-authorized monthly mortgage payments.

## Not implemented/enabled yet

- Plaid Production Trial: one retained Chase Item (checking, savings and two credit cards) plus one Amex Item are linked. Owner-approved redundant bank-only Chase Item was revoked/removed 2026-10-29, along with its duplicate local bank data; three unique posted rows were preserved on canonical checking. Private recovery backups and exact verification are documented in HANDOFF.md. Narrow `plaid_reconciled` source markers permit one-time exact canonical-feed alias reconciliation; this is not general deduplication or a public disconnect UI. History completeness still needs statement reconciliation. Periodic scheduler, robust pending UI reconciliation, durable sync jobs and Trial quota accounting remain incomplete.
- LLM-powered rule/categorization suggestions. The requested model name (“GPT luna”) needs clarification; no model/API calls or transaction-data transmission are configured. Current rule suggestions are deterministic/local, with owner approval.
- Owner-specific Chase/Amex CSV mapping; generic import is not a full duplicate-safe production importer. Plaid API calls should first be tested with one login and reconciled against a statement.
- Actual date fallback semantics are incomplete: UI labels posted fallback but backend currently accepts one effective date. Income classification in manual UI selects `purchase_date` plus `posted_date`; report uses posted date.
- Historical transactions are currently returned/filtered by purchase date. Monthly report logic covers expenses/refunds and actual vs normalized basics, but needs further integration/edge-case tests. No coverage-completeness model.
- Expected pay schedule, coverage-aware complete-month averages, account management/editor, named exceptional events, refunds matching and audit/change history. Multi-month charts are implemented, but history completeness is still unverified.
- The extensive docs/API.md is the **target contract**; many listed routes/contracts do not yet exist in 0.1. Do not treat documentation breadth as implementation parity.
- No login: any device that can reach the local listener can view/change the data. Do not expose beyond the trusted LAN.

## Verification performed

- `uv sync` installed backend/test dependencies into `backend/.venv`; Node deps in `frontend/node_modules`; Python 3.12.16 at `.tools/python`; uv and Codex CLI at `.tools` (see INSTALLATION_PROPOSAL.md).
- `npm run build --prefix frontend`: passes.
- `cd backend && ../.tools/bin/uv run --python ../.tools/python/cpython-3.12.16-linux-x86_64-gnu/bin/python3.12 pytest -q`: 26 tests pass, including mocked Plaid pagination recovery, classification-to-rule flow, rule edit/delete, trend reconciliation, maintenance preservation/refusal, provider alias reconciliation and monthly manual spending (calendar/date boundaries, backfill/restarts, concurrency/idempotency, rollback, future-only edits/stop and report reconciliation). Frontend Vitest: 47 tests pass (theme, Trends, local/global search, search paging/regex/error/stale-response/edit/delete flows, manual recurrence/account/edit/stop and manual-transaction Delete controls); production build succeeds. No browser/iPad visual review performed for the new recurring-payment form or Search tab.
- Production app GET `/`, `/api/v1/health/ready`, `/api/v1/accounts`, `/api/v1/reports/monthly` verified from the VM.
- Listener verified as `192.168.105.10:8787`, not wildcard. The enabled user systemd service starts at boot and restarts on failure. Host router/firewall/WAN/VLAN exposure cannot be verified from this inspection.
- Runtime DB directory mode 0700, database/WAL/SHM/log mode 0600; server process runs under the current user.
- Plaid config/key are mode 0600. Retained Chase and Amex Items contain real transaction rows. One-off private pre-cleanup backups (0600) exist under `var/backups/`; no automated schedule. Treat database/backups as sensitive financial data. No LLM/AI calls have been made.

## Operations

The app is managed by an enabled user-level systemd service and starts at boot (user lingering was already enabled). Manage it with:

```sh
systemctl --user status clonarch.service
systemctl --user restart clonarch.service
systemctl --user stop clonarch.service
systemctl --user start clonarch.service
journalctl --user -u clonarch.service
```

The legacy start/stop scripts remain available for manual use, but do not use them while the systemd service is active. Check the listener and health with:

```sh
ss -ltn | grep 192.168.105.10:8787
curl -fsS http://192.168.105.10:8787/api/v1/health/ready
```

Data file: `/home/rudi/clonarch/var/clonarch.sqlite3`. Do not copy while running; no automated backups have been configured (one-off consistent maintenance snapshots exist under `var/backups/`). The app currently has no DB migration framework wired in despite Alembic being installed.
