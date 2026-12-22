# Decision log

Status: **Required/Confirmed** = owner instruction/answer; **Proposed** = recommendation, not approval; **Verified docs** = official public behavior, not a tested account integration; **Unresolved** = do not assume.

## Current decisions — updated 2026-10-27

| ID | Status | Decision / rationale |
|---|---|---|
| D01 | Required | App Clonarch; Python backend, browser UI, project-local plans for future agents. |
| D02 | Required | Shared household cards, CSV/manual expenses, persistent rules and monthly focus. |
| D03 | Required | Normal vs exceptional spending separate; no initial password. |
| D04 | Confirmed | Deploy on current VM; owner permits web listener/port selection. Preserve no-public-ingress/router-forwarding constraint. Observed private IP 192.168.105.10; app listening on port 8787. |
| D05 | Confirmed | Owner's income via Chase checking transactions, roughly 15th/month-end; spouse no income. Checking additional to four credit accounts. |
| D06 | Proposed | Modular monolith FastAPI/Pydantic v2/SQLAlchemy 2/Alembic/SQLite WAL, React/TypeScript/Vite. Python 3.12 project-local runtime installed with owner approval. |
| D07 | Proposed | Backend serves built frontend on same origin; one worker/durable jobs. No Redis, Celery, Docker, public webhook or reverse proxy required for MVP. |
| D08 | Confirmed | USD, purchase-date calendar months, Eastern timezone. Use authorization date when available and visibly marked posted-date fallback otherwise; income uses deposit posting date. Proposed America/New_York including DST. |
| D09 | Confirmed | Default regular until changed by owner; category and spend type independent. Unreviewed/default provenance remains visible. |
| D10 | Proposed | Negative minor units = outflow; positive = inflow/refund. Transfers/card payments excluded from expenditure and income, including both checking/card sides. |
| D11 | Proposed | Deterministic ordered per-field rules with previews; manual locks first, rules before accepted AI suggestions. |
| D12 | Confirmed / proposed details | Annual bills can be averaged over a chosen timeframe. Implement separate normalized month allocations without altering actual ledger; calendar-month periods/cent rounding in architecture/API. Splits/FX/net-worth/full accrual remain deferred. |
| D13 | Confirmed | Plaid Trial plan intended, authorization to be supplied later. One-year target; request 365 days on initial Link. CSV/manual remains available, not dependent on live Plaid success. |
| D14 | Verified docs / proposed | Trial allows 10 lifetime Production Items, deletion doesn't recover slots. Use Sandbox for development; persist tokens, reuse login Items and update mode. Outbound sync polling with update status; no public webhook. |
| D15 | Confirmed / gated | Classification piece named JEX; remote allowed; prefer owner's Codex subscription. Official Codex CLI installed locally; owner accepts resetting subscription limits if JEX reaches them. Still requires dedicated owner login and isolation validation. No general API entitlement or existing-agent-token reuse assumed; suggestions only proposed. |
| D16 | Proposed | Expected paydays are planning overlays, never actual income/bank balance. |
| D17 | Confirmed / unresolved details | Latest four distinct cards: two Chase + two Amex, replacing original inventory. Ownership/login grouping picked during Link; actual Trial/Safari/account availability still needs testing. |
| D18 | Unresolved | Secure credential setup, CLI isolation/limits, exact CSV headers, annual allocation default periods, backups and unverified network routing. |
| D19 | Verified docs / proposed | Standard desktop/mobile web OAuth supports popup flow without redirect_uri. Try standalone Safari first; supplied production redirect URI must be HTTPS. No public callback workaround. |
| D20 | Confirmed | Add `interest` as a distinct transaction kind, separate from transfer and income totals. Add a shared hide toggle in both transaction-list views for transfer, income and interest; refunds/expenses remain visible. |
| D21 | Confirmed / implemented defaults | Multi-month income/spending bar charts with large transaction-type switches and category-over-time filtering. Default six months inclusive of selected month, 3/6/12 options; income/net spending shown by default, transfers/interest opt-in separate series. Category section filters spending independently; never reclassifies data. Actual vs smoothed follows page basis, history completeness remains unknown. |

2026-10-28 owner follow-up: place the multi-month dashboard, charts and type/category filters in a dedicated **Trends** tab, not Overview. Both tabs use the shared selected month and Actual/Smoothed basis; Overview keeps the existing monthly workflows.

Owner follow-up: category segments on both Trends charts open a read-only transaction drill-down matching the clicked month/category, spending filters and Actual/Smoothed basis; normalized contributions must include off-month source purchases and reconcile in integer cents.

## Monthly manual payments — 2026-10-29

- **Owner confirmed:** manual transaction entry must support recurring monthly spending starting on a selected date, with amount/category and other spending classification, for accounts not connected through Plaid.
- **Implemented defaults:** optional inclusive end date; chosen day clipped for short months without permanently drifting; due dates through Eastern today are assumed posted manual expenses, not bank-confirmed charges. Future dates do not count early. Startup/60-second local worker catches up after downtime. Edit changes future template values; stop retains payments already due. An individual transaction edit does not change the template. Account/start-date changes require a replacement schedule. Clear backfill/assumed-payment/duplicate-feed warnings in UI. No provider calls or new dependencies.
- Rule-only GitHub backup approval does not authorize uploading recurring schedules, amounts or transactions; these remain private in the local database/backups.

## Manual transaction deletion — 2026-10-29

Owner requested Delete in the transaction list for manually added transactions. Implemented confirmation-protected single-record soft deletion in both lists. Imported/bank-sourced records remain protected even after manual edits. Monthly manual payment deletion affects only the selected occurrence, not its recurring schedule or future payments; the retained occurrence identity prevents re-creation. Original rows/metadata are retained privately, excluded from reports, with no undo UI or full audit implementation claimed.

## Search across all months — 2026-10-30

- **Owner confirmed:** add a view called Search that searches across all months, supports regex and allows transaction changes.
- **Implemented defaults:** independent of selected month; posted records only (pending/removed/deleted excluded), plain multi-term text by default, case-insensitive RE2 regex as an option, 50-row pages with full dates and exact match count. Individual category/spend-type/kind edits, allocation controls and protected manual-only deletion reuse existing behavior. No bulk operations or new amount/date/source editing.
- Read-only POST body avoids putting search terms into access-log URLs; existing CSRF/Origin/Host boundary stays intact. No search history stored, schema changes, new dependencies, provider calls or additional service/listener.

## Future iOS app & Tailscale prep — 2026-12-05

- **Owner confirmed:** a future iOS app will connect privately via Tailscale (or similar, no open ports) and will **not** need to add or change Plaid bank connections from mobile. iOS device security/authentication details remain **TBD**.
- **Implemented backend prep:** strict configurable multi-host/multi-origin allowlists (`CLONARCH_ALLOWED_HOSTS`, `CLONARCH_ALLOWED_ORIGINS`, rejecting wildcards), foreign-Origin rejection on reads, HTTPS-aware session cookies (including loopback `X-Forwarded-Proto: https`), `offset` pagination on `GET /api/v1/transactions`, non-blocking async Plaid sync jobs (`POST /api/v1/plaid/{id}/sync-jobs` + `GET /api/v1/plaid/sync-jobs/{job_id}`), and typed Pydantic response models across `/api/v1` with `scripts/export-openapi.py`. Native client auth remains intentionally deferred until device details are settled.

## Local read-only stdio MCP server for T3 Code / Antigravity — 2026-12-21

- **Owner confirmed:** build and register a local read-only `stdio` MCP server for Clonarch globally across all T3 Code threads on this VM so agents can answer questions about monthly spending, outliers, and budgeting improvements without opening any network port. Owner acknowledged that invoking these MCP tools transmits returned spending summaries/matching transaction fields into the active agent conversation context.
- **Implemented defaults:** `scripts/clonarch-mcp.py` runs under existing project-local `backend/.venv/bin/python` (zero new dependencies), opens `var/clonarch.sqlite3` strictly read-only (`?mode=ro` + `PRAGMA query_only=ON`), never accesses `.secrets/` or selects `plaid_connections.access_token_encrypted`/`cursor`, uses exact integer minor units + `Decimal` (`parse_float=Decimal`), excludes zero-activity pre-history months from trailing baseline averages, and reconciles cent-for-cent with `/api/v1/reports/monthly` and `/api/v1/reports/trends`.

## Mortgage monthly alignment & effective purchase-date overrides — 2026-12-21

- **Owner confirmed:** normalize the household `$2,900.00` monthly mortgage payments so each month since the mortgage began (April 2026 onward) has a single payment, keep rules classification-only, and add locked `purchase_date` override support in the API/Inspector UI while deploying to the live service.
- **Implemented defaults:** additive `source_purchase_date` + `date_locked` columns on `transactions` preserve Plaid's original date separately, emit `date_provenance: "user"`, protect overridden dates from Plaid `modified` syncs and `POST /api/v1/rules/apply`, avoid polluting rule suggestions on date-only edits, and allow one-click reset to the original bank date in `TransactionInspector`. Two Saturday pre-authorized mortgage rows (`2026-05-30` posted `2026-06-01`, and `2026-10-31` posted `2026-11-02`) are normalized to `2026-06-01` and `2026-11-01` after a mode-`0600` online SQLite backup.

## Monthly budget glance, non-essential tracking & exceptional spotlight — 2026-12-21

- **Owner confirmed:**
  1. Place the monthly budget view in a dedicated top-level **Budget** tab (`/budget`) paired with a compact **Budget Pulse** card on **Overview** (`/`).
  2. Tag each category as **Non-essential** or **Essential**, seeded with smart defaults by category name (`Housing`, `Home`, `Home maintenance`, `Utilities`, `Groceries`, `Insurance`, `Transport`, `Health`, `Tax`, `Tithing` start as Essential; all others as Non-essential) and 1-tap editable in the budget preset editor.
  3. Category budget progress bars measure **Regular** spending so one-off events do not distort everyday category habits; **Exceptional** purchases appear in a separate spotlight card showing their monthly dollar impact.
  4. The spotlight section lists **all** purchases marked `Exceptional` this month (sorted largest impact first) plus flags large (`$250.00+`) non-recurring `Regular` expenses so potential one-offs can be switched to `Exceptional` in one tap (with Toast Undo).
- **Implemented defaults:** standing monthly presets in integer USD cents (`category_budgets` table, optional per category; unbudgeted regular spending and `Uncategorized` remain visible below the bars), calendar month pacing in `America/New_York` (`On pace` / `Watch pace` / `Over budget` + vertical Today tick on current month), 3-month prior non-empty regular averages for 1-tap preset autofill, Actual vs. Smoothed basis support reconciling to `/reports/monthly`, and strict privacy separation so `scripts/backup-rules.py` never exports budget dollar targets into `backups/rules.json`. Zero new dependencies or external calls.

## Revision notes

2026-10-27 owner follow-up supersedes these initial assumptions: target VM unknown → current VM; three Chase/one Amex → latest two Chase/two Amex; posted-date default → purchase date with explicit fallback; manual-only income → owner's Chase checking; amortization deferred → limited explicit expense spreading in v1; JEV undefined → JEX module using remote/Codex preference. Full account grouping and bank availability are not inferred from the word “account.”

Public integration documentation was researched on 2026-10-27; citations and limitations are in [INTEGRATIONS.md](INTEGRATIONS.md). Project-local installation and local server startup have occurred with owner approval. No credentials/login, actual connections, inference, router/firewall/boot configuration changes have occurred. Approval scope does not extend to network or startup changes.

Change process: update affected architecture/data/API/plan/operations files with each material change, and preserve which choices are owner requirements versus implementation recommendations.
