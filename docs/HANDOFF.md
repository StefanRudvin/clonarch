# Handoff — updated 2026-12-12

## Tier 1 full-stack acceptance test suite — 2026-12-12

- Owner requested implementing Tier 1 headless acceptance tests (zero new dependencies, isolated from live data and `.secrets/`) covering real backend journeys and real React `<App />` ↔ real FastAPI/SQLite flows.
- **Testability hooks (`backend/src/clonarch/main.py`, `frontend/src/main.tsx`):**
  - `plaid_configuration()` now honors optional `CLONARCH_SECRETS_DIR` (defaulting to `ROOT/.secrets`), allowing isolated test servers to run with an empty temp secrets directory and never touch real Plaid credentials.
  - Exported `App` and `resetClientState()` from `frontend/src/main.tsx` and guarded `createRoot` on `#root` existence so the real `<App />` mounts cleanly in Vitest.
- **Backend end-to-end acceptance suite (`backend/tests/test_acceptance.py`):**
  - 4 isolated-DB acceptance tests covering:
    1. Full monthly household workflow: manual entries (expense, refund, income, interest, transfer) → manual recategorization → local rule suggestion queue → create rule + auto-apply → exact-cent reconciliation across `/reports/monthly`, `/reports/trends`, and `/reports/trends/items`.
    2. Annual bill and refund allocation lifecycle across year boundary (`PUT`/`DELETE /transactions/{id}/allocation`, Actual vs. Smoothed monthly/trends/drill-down agreement).
    3. Plaid `modified` sync preserving manual category/spend-type/kind locks, import delete refusal (`409`), security headers (`Cache-Control`, `X-Content-Type-Options`, `X-Frame-Options`, `CSP`), foreign-Origin CSRF rejection, and SPA path-traversal safety.
    4. Operational scripts: `scripts/backup-rules.py` (mode-`0600` JSON snapshot integrity against temp root) and `scripts/submit-ai-suggestions.py --list-uncategorized`.
- **Full-stack React `<App />` ↔ FastAPI acceptance suite (`frontend/src/App.acceptance.test.tsx`) & dialog tests (`frontend/src/TrendItemsDialog.test.tsx`):**
  - Spawns a real Uvicorn/FastAPI backend on an ephemeral `127.0.0.1` port with isolated temp `CLONARCH_DATA_DIR` and empty `CLONARCH_SECRETS_DIR`, bridging relative `/api/v1/*` fetches, real `HttpOnly` session cookies, `Origin`, `X-CSRF-Token`, and multipart CSV uploads with zero API mocks.
  - Journey 1: Manual regular & exceptional entries → Spread modal (12-month allocation) → Actual vs. Smoothed reconciliation across Overview, Breakdown pie charts, slice drill-down (`TrendItemsDialog`), and Trends.
  - Journey 2: CSV preview → commit → Transactions `Expenses only` filter & inline recategorization → Rules pending review queue → Create rule → Global Search RE2 regex → delete protection on CSV imports vs. confirmed delete on manual rows → AI Suggestions approve & apply.
  - Added `frontend/src/TrendItemsDialog.test.tsx` covering pagination, error/retry, empty state, Escape/cancel, and backdrop click-to-close.
- **Verification performed:**
  - Backend pytest (`cd backend && ../.tools/bin/uv run --python ../.tools/python/cpython-3.12.16-linux-x86_64-gnu/bin/python3.12 pytest -q`): **40 passed** (including 4 new tests in `test_acceptance.py`).
  - Frontend Vitest (`npm test --prefix frontend`): **61 passed** across 10 test files (including `App.acceptance.test.tsx` and `TrendItemsDialog.test.tsx`).
  - Frontend production build (`npm run build --prefix frontend`, `tsc -b && vite build`): passed cleanly.
  - `git diff --check`: clean. Live DB, `.secrets/`, Plaid connections, and running `clonarch.service` untouched; no software or dependencies installed.

## Dedicated Breakdown tab with monthly spending pie charts & slice drill-down — 2026-12-05

- Owner requested adding interactive monthly spending pie charts with spending percentages and click-to-inspect slice drill-downs, and then moving them into their own dedicated top-level **Breakdown** tab so **Trends** stays focused on bar charts and category history.
- **Frontend (`frontend/src/trends.ts`, `frontend/src/SpendingPieCharts.tsx`, `frontend/src/SpendingBreakdown.tsx`, `frontend/src/main.tsx`, `frontend/src/TrendItemsDialog.tsx`, `frontend/src/trends.css`, `frontend/src/style.css`, `frontend/src/TrendsOverview.tsx`, `frontend/src/SpendingBreakdown.test.tsx`, `frontend/src/TrendsOverview.test.tsx`):**
  - Added top-level **Breakdown** tab (placed right after **Trends**) in `main.tsx` sharing the header month picker and Actual/Smoothed spending view selector, with horizontally scrollable `.tabs` on narrow screens.
  - Added `SpendingBreakdown.tsx` as the standalone tab view with 3/6/12-month range controls (defaulting to the past 6 months), dedicated Regular/Exceptional/Refunds filter cards, loading/error/retry states, and `TrendItemsDialog` integration.
  - Added pure integer-minor-unit pie helpers in `trends.ts`: `formatPercent`, `buildMonthlyPies`, and `donutSlicePath` (including full 360° single-slice donut rings and stable category colors matching the bar charts).
  - Added `SpendingPieCharts.tsx` with two layouts:
    - **By month**: horizontal month strip with mini-donut thumbnails and monthly net totals, paired with a spotlight interactive SVG donut chart (on-slice `%` labels, hover/focus slice pop-out and live center readout, Regular vs Exceptional split bar when both are enabled) and a synced ranked percentage breakdown list with proportional bars.
    - **All months**: responsive side-by-side comparison grid of interactive monthly pie cards with expandable category lists, synchronized cross-month category highlighting (hovering/focusing a category highlights that category's slice, row, and center readout—including `$0.00`/`0%` or `Net credit`—across every month card simultaneously), and one-tap **Details** focus.
  - Clicking or pressing `Enter`/`Space` on any pie slice, breakdown row, or net-credit row opens `TrendItemsDialog` via the existing `GET /api/v1/reports/trends/items` endpoint for that exact month, category, basis (`actual`/`normalized`), and active Regular/Exceptional/Refunds filters.
  - Categories with net refunds (`< 0`) are transparently separated into a clickable **Net refunds & credits** block so pie percentages remain proportional to positive category spending while clearly showing reconciled net totals.
  - Updated `TrendItemsDialog.tsx` to display the category swatch, percentage share pill, and support backdrop click-to-close. Styled for both light and dark themes and responsive desktop/iPad/mobile viewports in `trends.css`.
- **Verification performed:**
  - Frontend Vitest (`npm test --prefix frontend`): **57 passed** across 8 test files (including `frontend/src/SpendingBreakdown.test.tsx` and pie helper tests in `frontend/src/TrendsOverview.test.tsx`).
  - Frontend production build (`npm run build --prefix frontend`, `tsc -b && vite build`): passed cleanly.
  - `git diff --check`: clean.
  - No backend/API/database changes, no dependencies installed, no live Plaid/LLM calls, no service/network changes. Visual iPad/browser review pending.
- **Next:** Refresh the app on `http://192.168.105.10:8787`, open the new **Breakdown** tab, switch between **By month** and **All months**, and tap any slice or category row to inspect its underlying transactions.

## Dedicated AI Suggestions tab, auto-apply rules to history & Expenses-only filter — 2026-12-05

- Owner approved adding a dedicated **Suggestions** tab for periodic background AI rule proposals, automatically categorizing matching history whenever a rule is approved/created/edited, and adding an **Expenses only** filter (`kind === 'expense'`, excluding refunds) to the Transactions list.
- **Backend (`backend/src/clonarch/main.py`):**
  - Added additive table `ai_rule_suggestions` (with indexes on `(status, created_at)` and `fingerprint`) and endpoints:
    - `GET /api/v1/ai-suggestions?status=pending|approved|dismissed|all` (returns live uncategorized match counts, conflict counts, and up to 5 sample matching transactions).
    - `POST /api/v1/ai-suggestions` (validates RE2 syntax & active category; deduplicates against existing active rules and pending/dismissed proposals with `409`).
    - `POST /api/v1/ai-suggestions/{id}/approve` (accepts inline edits, creates the `Rule`, automatically applies it to matching posted non-`manual_recurring` history, marks `approved`).
    - `POST /api/v1/ai-suggestions/approve-all` (atomically approves all pending proposals and applies them to history).
    - `POST /api/v1/ai-suggestions/{id}/dismiss` (marks `dismissed` so scheduled jobs will not re-propose the same pattern).
  - Updated `POST /api/v1/rules`, `PATCH /api/v1/rules/{id}`, and `POST /api/v1/rules/suggestions/{tx_id}/create` to automatically apply the rule to matching posted non-`manual_recurring` history and return `changed`. Updated `DELETE /api/v1/rules/{id}` to null any referencing `ai_rule_suggestions.created_rule_id` for FK safety.
- **Frontend (`frontend/src/AISuggestions.tsx`, `ai-suggestions.css`, `main.tsx`, `TransactionList.tsx`):**
  - Added top-level **Suggestions** tab with live unread badge (`tab-badge`), rationale display, sample transaction rows, match/conflict badges, inline Category & Spend type selectors, collapsible advanced Name/Pattern/Kind editor, **Approve & apply**, **Dismiss**, and **Approve all** actions, styled for both light and dark modes.
  - Added **Expenses only** checkbox filter (`kind === 'expense'`, excluding refunds) to `TransactionList` and `Overview` recent rows.
- **Helper script (`scripts/submit-ai-suggestions.py`):** Standard-library helper for scheduled 5-day background runs (`--list-uncategorized` read-only JSON export; `--submit` CSRF-authenticated proposal submission skipping `409` duplicates). Never modifies transactions or live rules directly.
- **Verification performed:**
  - Backend pytest: **36 passed** (including new `backend/tests/test_ai_suggestions.py`).
  - Frontend Vitest: **53 passed** across 7 test files (including new `frontend/src/AISuggestions.test.tsx`).
  - Frontend build (`tsc -b && vite build`): passed cleanly.
  - Read-only smoke of `scripts/submit-ai-suggestions.py --list-uncategorized --days 90`: passed.
  - `docs/API.md` and `docs/HANDOFF.md` updated. Live Plaid connections and existing financial data untouched.

## Mobile & Tailscale backend readiness — 2026-12-05

- Owner plans a future iOS app over Tailscale (no open ports), confirmed mobile does not need to add/modify Plaid connections, left iOS device security/auth details **TBD**, and asked to implement the remaining backend prep changes.
- **Changed files:**
  - `backend/src/clonarch/main.py`: replaced fixed single-host `TrustedHostMiddleware` with strict configurable `CLONARCH_ALLOWED_HOSTS` / `CLONARCH_ALLOWED_ORIGINS` allowlists (defaulting to existing LAN host/origin + localhost/127.0.0.1; wildcards/URLs rejected at startup; invalid `Host` returns JSON `400 INVALID_HOST`; explicit foreign `Origin` on reads returns JSON `403 FOREIGN_ORIGIN`); made `clonarch_session` cookie `Secure` automatically on HTTPS, `CLONARCH_COOKIE_SECURE=1`, or loopback `X-Forwarded-Proto: https`; added `offset` pagination (`>= 0`, `422` if negative) to `GET /api/v1/transactions`; added non-blocking async Plaid sync job endpoints `POST /api/v1/plaid/{connection_id}/sync-jobs` (`202`, coalescing per running connection, `409` on cross-connection lock conflict) and `GET /api/v1/plaid/sync-jobs/{job_id}` (`200`/`404`, bounded in-memory history of 100 jobs, redacted errors) while keeping synchronous `POST /api/v1/plaid/{connection_id}/sync` intact; added typed Pydantic `response_model` definitions across all `/api/v1` routes (also returning `enabled` on `POST /api/v1/rules` for schema consistency) and excluded SPA `/{path:path}` from OpenAPI.
  - `scripts/export-openapi.py`: zero-dependency script exporting `app.openapi()` JSON using a temporary `CLONARCH_DATA_DIR` so live `var/` is never touched.
  - `backend/tests/test_mobile_readiness.py`: 5 new tests covering allowlist parsers/wildcard rejection, Tailscale host/origin + HTTPS/loopback-proxy cookies + foreign-Origin read blocking, transaction `offset` pagination, async Plaid sync job coalescing/completion/failure/lock-release, and typed OpenAPI schema + export script.
  - Updated `docs/API.md`, `docs/IMPLEMENTATION_STATUS.md`, `docs/DECISIONS.md`, and this handoff.
- **Verification performed:**
  - Hydrated project-local `backend/.venv` strictly from existing `backend/uv.lock` (`UV_CACHE_DIR=../.cache/uv uv sync --extra test --frozen`; exact 2026-10-27 approved package scope, zero new dependencies or system changes).
  - Backend pytest (`.venv/bin/pytest -q` in `backend/`): **39 passed** across all 6 test files (34 pre-existing + 5 new in `test_mobile_readiness.py`).
  - `git diff --check`: verified clean after edits.
  - No live DB, `.secrets/`, Plaid API calls, frontend files, network/firewall, or systemd service modifications performed.
- **Unresolved / next:** iOS device security/auth (e.g., Keychain bearer token or Tailscale identity header, scoped away from Plaid Link) remains TBD until iOS device details are decided. To activate on the production VM later, pull/restart `clonarch.service`; when enabling Tailscale Serve, set `CLONARCH_ALLOWED_HOSTS` / `CLONARCH_ALLOWED_ORIGINS` to the exact `.ts.net` hostname/origin.

## Phase 1 & Phase 2 codebase audit fixes — 2026-12-05

- Owner requested a full security/bug/code-quality audit and approved bundling Phase 1 + Phase 2 fixes while keeping existing saved Plaid connections untouched and allowing `POST /api/v1/rules/apply` to continue re-evaluating manually edited transactions when a rule matches.
- **Backend (`backend/src/clonarch/main.py`):**
  - Security: fixed CSRF `None == None` token bypass on unknown/expired session cookies with omitted `X-CSRF-Token`, switched to `secrets.compare_digest`, prevented session fixation on `/api/v1/context`, and added 8-hour TTL + bounded max-session eviction (`1000` sessions). Added `os.umask(0o077)` in `lifespan`, resolved `dist_dir` in SPA asset serving, replaced raw `dict` endpoints (`/accounts`, `/plaid/exchange`) with strict Pydantic models, added numeric bounds on `TransactionIn.amount_minor` and `RuleIn.priority`, and unified bounded RE2 compilation (`max_mem = 2 MiB`, `case_sensitive = False`).
  - Data integrity & Plaid safety (no schema changes or live Plaid/DB modifications): registered a per-connection SQLAlchemy `connect` listener to enforce `PRAGMA foreign_keys=ON` and `PRAGMA busy_timeout=20000` on every pooled connection; fixed `sync_plaid_connection` to parse/validate amount/date/USD currency *before* creating/flushing `Transaction` (eliminating ghost `$0.00` rows on malformed records), delete superseded `pending_transaction_id` `PlaidTransactionSource` rows when posted (preventing cross-sync `removed` from hiding posted rows), and roll back on `plaid_sync` HTTP errors before recording error state; made `plaid_exchange` fetch `accounts/get` before committing `PlaidConnection` and safely handle `metadata.institution=None`.
  - Rules, reports, CSV & recurring: `POST /api/v1/rules/apply` now precompiles rules once, edits matching manually edited rows (per owner decision) while preserving `rule_locked` on unmatched rows, enforces sign/kind compatibility so rules cannot create invalid positive expenses or negative income/refunds, and clears `event` when setting `regular`. Aligned `GET /api/v1/transactions?month=` income/interest date basis with reports, consolidated `monthly_report` to a single pass with preloaded allocations and accurate monthly `transactions` count, batched `tx_dicts` and `trend_items` serialization, added 5 additive `CREATE INDEX IF NOT EXISTS` indexes on startup, cleared stale `event`/`Allocation` in `PATCH /transactions/{id}`, wrapped `DELETE /transactions/{id}/allocation` in standard `envelope`, emitted UTC `Z` suffix on `last_success_at`, capped `suggested_rule_pattern` at `<= 512` chars, added `BEGIN IMMEDIATE` to `commit_import`, allowed re-uploading uncommitted CSV previews while keeping committed duplicate hash blocking, committed due recurring occurrences before 409 on ended-schedule edits, and hardened `recurring_worker` error handling + shutdown `join(timeout=5)`.
- **Scripts (`scripts/configure-plaid.py`, `scripts/stop.sh`, `scripts/backup-rules.py`, `scripts/remove-redundant-chase.py`):** fixed TOCTOU secret temp-file permissions (`umask 077` + `os.open(..., 0o600)`), prevented `stop.sh` from deleting PID file if process is still running, added systemd active-service check to `remove-redundant-chase.py`, and replaced runtime `assert` integrity checks with explicit `RuntimeError` guards.
- **Frontend (`frontend/src/main.tsx`, `TransactionList.tsx`, `TransactionSearch.tsx`, `TrendsOverview.tsx`, `TrendItemsDialog.tsx`, `ManualTransactions.tsx`, `style.css`, `frontend/public/theme-init.js`):** added `AbortController` to `App` `refresh()` and guarded empty/invalid month inputs; surfaced `/context` errors; fixed `RuleSuggestions` pattern input (`??` instead of `||`), added per-card busy state and parent refresh; fixed Allocation modal pre-population on Edit spread, closing on Remove spread, Escape/dialog a11y, and enabled spreading refunds; fixed Overview `onlyUncategorized` filtering before `.slice(0, 8)`; fixed Trends category search swatch color mismatch, memoized `rankedCategories`, and removed zero-height SVG tab stops; prevented `TransactionSearch` double-fetches and list-unmount flashes on edits; added outgoing/incoming direction selector for manual transfers; normalized UTC `last_success_at` display; guarded `TrendItemsDialog` `showModal()` and offset reset; added `encodeURIComponent` on dynamic paths and null guard in `theme-init.js`.
- **Verification performed:**
  - Backend pytest (`cd backend && ../.tools/bin/uv run --python ../.tools/python/cpython-3.12.16-linux-x86_64-gnu/bin/python3.12 pytest -q`): **34 passed** (including 8 new regression tests in `backend/tests/test_audit_fixes.py`).
  - Frontend Vitest (`npm test --prefix frontend`): **49 passed** across 6 test files.
  - Frontend production build (`npm run build --prefix frontend`): **passed** (`tsc -b && vite build`).
  - `git diff --check`: clean.
  - Live database (`var/clonarch.sqlite3`), `.secrets/`, existing Plaid connections, and running `clonarch.service` were **not** modified or restarted during this session. No software/dependencies installed, no live Plaid calls made, no commits/pushes performed.
- **Next:** When ready to activate the backend fixes (including additive DB indexes and CSRF/Plaid sync fixes), restart `clonarch.service` (`systemctl --user restart clonarch.service`) and reload the UI. Frontend production assets in `frontend/dist/` are already rebuilt and compatible with both the running and updated backend. Phase 3 structural cleanup (splitting `main.py`, wiring Alembic, formatting/linting, removing unused deps) remains optional future work.

## Search all months and edit results — 2026-10-30

- Owner requested a new **Search** view across all months with regex support and transaction changes. Added Search tab, independent of the selected month (month control is replaced with All months). Plain-text multi-term search by default, case-insensitive RE2 option, server-side hide-non-expense/uncategorized filters, 50-row pages with exact count, full dates, retry/error handling and refresh after changes. Empty search browses all posted records. Pending/removed/deleted rows excluded. Current amount/date/source editing and bulk operations are not added.
- Backend `backend/src/clonarch/main.py`: new query-only POST `/api/v1/transactions/search`, JSON `{query, mode, offset, limit, hide_non_expenses, uncategorized}`. POST body keeps terms/patterns out of access-log URLs; existing session/Origin/CSRF required. Streams all eligible ledger rows joined with account/category display data, not the monthly 250-row API cap. RE2 pattern/input/memory bounds and safe invalid-pattern 422; substring matching per field, text terms ANDed. Integer-only decimal amount formatting. One SQLite read snapshot for count/match/page serialization; no writes/provider calls/schema/dependencies. Offset pages can shift between requests after ledger changes; linear scan, not a search index.
- Frontend: added `frontend/src/TransactionSearch.tsx`, `frontend/src/transaction-search.css`, `frontend/src/TransactionSearch.test.tsx`; extracted shared list/types into `frontend/src/TransactionList.tsx`. Updated `frontend/src/main.tsx` navigation and wiring. Search reuses inline category/spend-type/kind editors, allocation dialog and manual-only Delete confirmation. Shared row controls now disable during saves and surface failed edits without pretending success. Queries/regex are not stored in browser storage or database. Aborted/superseded responses ignored, emptied last pages recover, and outside report revisions refresh current search.
- Updated `docs/API.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/PLAN.md`, `docs/IMPLEMENTATION_STATUS.md` and this handoff. Existing monthly local text search retained. No unrelated dirty files reverted/committed/pushed.
- Verified backend **26 tests pass**, frontend **47 tests pass**, production build and `git diff --check` pass. New tests cover 307 results across months/years and page boundaries, exclusions/filters, text/Unicode/amount/SQL-looking terms, field anchors/alternation/unsupported regex/size bounds, CSRF, classification edits/deletion affecting matches, UI paging/filter/reset/error/retry/row edits/deletes, stale responses and ledger refresh. Initial build caught unsupported Testing Library `exact` test options; removed those options and reran build/tests successfully. No installed browser/iPad visual review performed.
- Deployment: verified private consistent SQLite online backup `var/backups/before-global-search-20261031T005425Z.sqlite3` (UTC filename, 0600, contains financial data/credentials; never git/upload). Restarted existing approved user `clonarch.service`; HTTP ready, CSRF-authenticated query-only RE2 search and rebuilt index/asset checks pass; service active, listener still `192.168.105.10:8787`. No live financial rows edited/deleted during smoke checks, no Plaid/model calls, installs or network/service configuration changes.
- Next: owner refreshes, opens Search, tries a keyword or regex such as `cava|marshall`, and reviews desired category/type edits. Searches match current posted records only; manual locks/source/deletion protections continue to apply. Full browser/iPad layout/tap review remains pending.

## Delete manually added transactions — 2026-10-29

- Owner requested a Delete option in transaction lists. Both recent and full lists now show a confirmation-protected Delete button for server-authorized manual transactions, including monthly manual payment occurrences. Imported/bank records remain protected after manual classification edits. Confirmation explicitly warns that deleting an occurrence does not stop/change its recurring schedule or future payments.
- `backend/src/clonarch/main.py`: added DELETE `/api/v1/transactions/{id}` (204; idempotent repeat; 404 unknown; 409 nonmanual/provider aliases), derived `can_delete` in transaction responses, and immediate-write serialization for edit/delete. Deletion sets `status=deleted` and retains the original financial row, allocation and permanent occurrence identity; all posted-only reports/lists/suggestions exclude it. Deleted records reject PATCH, and recurring generation cannot recreate them even after cursor replay/restart. No schema change, purge, undo endpoint or full audit system introduced.
- Frontend: added `frontend/src/DeleteTransactionButton.tsx` and `.test.tsx`; wired both list instances in `frontend/src/main.tsx` to DELETE/refresh transactions and report revision. Button disables while pending; failed requests leave the row visible with an error and retry. Updated `docs/API.md`, `docs/ARCHITECTURE.md`, `docs/DATA_MODEL.md`, `docs/DECISIONS.md`, `docs/IMPLEMENTATION_STATUS.md`, and this handoff.
- Verified backend **21 tests pass** and frontend **38 tests pass**; production build and `git diff --check` pass. New synthetic tests cover confirmation/cancel/error/pending/protected UI, one-off and recurring deletion, actual/normalized/Trends/drill-down reconciliation, suspended allocations, idempotency, bank/CSV/alias refusals, CSRF/foreign Origin, stale edits, and recurrence replay/restart safety. No browser/iPad visual review performed.
- Deployment: private consistent SQLite online backup verified at `var/backups/before-manual-delete-20261029T171746Z.sqlite3` (0600; financial data/credentials, never git/upload). Restarted existing approved `clonarch.service`; HTTP ready, read-only `can_delete` checks and rebuilt index succeed; listener remains `192.168.105.10:8787`, service active. No real transactions deleted in live verification. No software installations, provider calls, new services or network/boot changes; unrelated dirty files preserved, nothing committed/pushed.
- Next: refresh the app on iPad and delete the intended manual row. Deleting a monthly occurrence affects only that date; use Stop payment separately if future recurring entries should stop. Original records are retained internally, but no user-facing undo is available.

## Monthly manual spending — 2026-10-29

- Owner requested monthly recurring spend on accounts that cannot/will not be connected to Plaid. Added **Repeat monthly** in Overview → Add a transaction, with amount, description, category, regular/exceptional spend type, start date and optional inclusive end date. Account picker can create an unconnected manual account via existing `/accounts`. Below the form, monthly payments can be edited for future dates or permanently stopped; already-due history is retained.
- New files: `frontend/src/ManualTransactions.tsx`, `frontend/src/manual-transactions.css`, `frontend/src/ManualTransactions.test.tsx`, `backend/tests/test_recurring_expenses.py`. Changed `frontend/src/main.tsx` to use the new form/manager and label generated transactions. `backend/src/clonarch/main.py` adds templates and permanent `(schedule,date)` occurrence identities, GET/POST `/api/v1/recurring-expenses`, PATCH `/api/v1/recurring-expenses/{id}`, and nullable transaction `recurring_id`. Creation requires a UUID idempotency key; edits require expected version. New tables are additive via the existing startup create-all path, not a newly wired migration framework.
- Due dates through Eastern today become **assumed manual posted expenses**, not bank-confirmed charges. Backfills a past start date, never creates future spending early. Monthly dates anchor to the original day, clipped in short months then returning to the original day. Startup catch-up plus one dedicated 60-second thread in the existing single web process uses SQLite immediate transactions; transaction/occurrence/cursor commit atomically. Replays/concurrency do not duplicate entries or overwrite individual corrections. No external provider calls. Dates already due (including today) use old values before an edit/stop. Stopped/ended templates cannot resume; replacement schedule needed for account/start-date changes. Existing payment category/type can be edited in Transactions; historical amount/date correction/deletion remains outside current transaction editor.
- Explicit category/spend-type/kind choices now survive matching rules when creating one-off manual records. Monthly occurrences bypass classification rules and are skipped by the explicit Apply rules endpoint. No general rewrite of legacy rule locking behavior. Recurrence and regular/exceptional classification are independent. Existing reports/drill-downs include generated expenses once; no automatic matching against Plaid/imports. UI warns not to enter the same charges twice.
- Updated contracts/status/plan/operations: `docs/API.md`, `docs/DATA_MODEL.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/IMPLEMENTATION_STATUS.md`, `docs/PLAN.md`, `docs/OPERATIONS.md`. No new dependencies, packages, services, network/boot configuration, credentials or integration calls. No commits/uploads in this session; unrelated earlier dirty files retained. The existing rule-backup approval does not cover uploading financial recurrence data.
- Verified backend **18 tests pass** (including leap/non-leap month ends, year transitions, Eastern date boundary, startup catch-up, inclusive end/future exclusion, edit/stop, stale versions, concurrent idempotent creation/generation, rollback after flush, rules precedence, monthly/Trends/drill-down reconciliation, CSRF/input validation and worker retry). Frontend **34 tests pass**, production build passes, `git diff --check` passes. Tests use isolated synthetic DBs/mocked UI calls. LAN HTTP request UUIDs use `crypto.getRandomValues`, not HTTPS-only `randomUUID`. No browser/iPad visual review performed.
- Deployment: briefly stopped/restarted existing `clonarch.service`; first created and verified private SQLite online backup `var/backups/before-monthly-manual-20261029T162805Z.sqlite3` (0600, contains real data/credentials; never git/upload). Post-deployment all **9 pre-existing tables unchanged**, new tables empty, integrity/FKs clean. HTTP ready endpoint succeeds; GET new list returns 200/empty; service active, listener remains only `192.168.105.10:8787`. No synthetic entries or real recurring schedules created in live DB during verification.
- Next: owner refreshes Overview on iPad, optionally creates a manual account and adds the intended payment. Review start date carefully: historical occurrences are backfilled into spending. Reload to see background-generated payments. No automated full DB/off-VM backup or end-to-end recovery configured; rule-only GitHub snapshots do not protect recurrence schedules/transactions.

## Private rules backup — 2026-10-29

- Owner requested another rules-only GitHub backup. Exported **260 rules / 25 categories** to private `var/backups/rules-20261029T214417092677Z.json`, refreshed `backups/rules.json` and its README. Verified round-trip/snapshot equality, exact allowed rule/category fields and category references. Only the two backup files are included in this refresh commit; unrelated dirty app/docs files (including this mixed-session handoff) are excluded. No transactions, accounts, recurring schedules or credentials uploaded; no installations or runtime changes. Automated scheduling and tested restore remain unimplemented.

- Owner requested backup of all rules and suggested GitHub persistence. Created `scripts/backup-rules.py`, a standard-library read-only SQLite snapshot exporter of all rule fields and referenced category definitions. JSON versioned format supports future recovery independent of the original database; no restore importer implemented or restore into an empty database tested.
- Ran with `backend/.venv/bin/python scripts/backup-rules.py`: exported **242 rules / 25 categories**, verified JSON round-trip equality. Backup: `var/backups/rules-20261029T155658041292Z.json`, private umask 077 and gitignored. No transactions/accounts/provider secrets exported, but rule names/patterns themselves may contain sensitive financial descriptions. No uploads or commits performed. `git diff --check` passes.
- Owner subsequently explicitly approved uploading rules/categories to `StefanRudvin/clonarch`, confirming the repo is private and these rules are not sensitive. Fresh snapshot: **253 rules / 25 categories**, `var/backups/rules-20261029T160058973452Z.json`; copied to tracked `backups/rules.json`. Verified JSON equality, exact allowed fields and intact category references. Added `backups/README.md` with refresh/recovery instructions and limitations; `scripts/backup-rules.py` is included with the snapshot. Backup-only commit/push excludes unrelated app work and this mixed-session handoff file. Committed as `19b5fe1` and successfully pushed to `origin/master`. No automated schedule or tested restore importer.

## Rule suggestion matching — 2026-10-29

- Owner asked for simple keyword suggestions to match with arbitrary text on either side. `backend/src/clonarch/main.py` now generates suggested regexes with `.*` prefix/suffix, while preserving whitespace normalization and digit-run `\\d+` generalization. This makes a keyword-only suggestion visible as `.*marshall.*`; manually typed unanchored keywords already matched as substrings through RE2 `search` semantics.
- Updated `backend/tests/test_app.py` to assert wildcard suggestions and verify the generalized rule matches a future transaction with extra leading/trailing description text. Clarified the local suggestion UI and `docs/IMPLEMENTATION_STATUS.md`.
- Verified: backend 11 tests pass; frontend 25 tests pass; production build passes. An initial backend test invocation from the wrong working directory failed to locate `.tools/bin/uv`; reran from `backend/` successfully. Restarted service and checked ready health. No dependencies installed or external data sent.

## Boot startup service — 2026-10-29

- Owner explicitly approved configuring Clonarch to restart on boot. Added and enabled `/home/rudi/.config/systemd/user/clonarch.service` for user `rudi`; existing user lingering is enabled. The unit runs the existing project-local Uvicorn executable directly, binds only `192.168.105.10:8787`, uses `Restart=on-failure`, and appends output to the existing private `var/server.log`. No software installed, firewall/router/network changes made.
- Updated `docs/OPERATIONS.md` and `docs/IMPLEMENTATION_STATUS.md` with service controls and approval scope.
- Verification: `systemd --user daemon-reload` succeeded; service enabled and active. Health endpoint returned `{"status":"ready","app":"Clonarch"}` and `ss` showed only `192.168.105.10:8787`. Tested failure recovery by SIGKILLing Uvicorn; systemd relaunched it (new PID) and health returned ready. Service logs append to `var/server.log`. No application tests or boot-cycle/reboot test performed. Rollback: `systemctl --user disable --now clonarch.service`, remove the unit, then `systemctl --user daemon-reload`.

## Redundant Chase Item removed — 2026-10-29

- Owner explicitly identified and authorized removal of the Chase Item exposing only checking/savings, not the original Chase Item with those same banks plus two credit cards. Verified structural mapping and owner-confirmed shared bank identity; did not use last-four digits alone as proof or perform broad name/date deduplication.
- Created a private SQLite online backup and synced the retained Chase Item once (0 added/modified/removed, historical complete). Found 563 exact duplicate checking posted pairs and 77 savings pairs. Three newer posted checking records existed only in the redundant feed; preserved them under the canonical checking account with original IDs, classification and provider source aliases. One pending-only redundant-feed row was removed from active storage with the redundant feed; all original rows remain recoverable in backups.
- Added `scripts/remove-redundant-chase.py`: defaults to read-only preview, validates exact two-Item account structure and refuses non-Plaid/imported/manual-review conflicts, rehearses deletion on an in-memory DB copy and fingerprints unaffected tables. `--apply` requires stopped app, creates a mode-0600 consistent backup, calls Plaid `/item/remove` only for the bank-only Item, then atomically cleans local redundant mappings/accounts/rows with FK checks. This maintenance script is scoped to this explicitly approved reconciliation; never reuse merely because masks match.
- Applied successfully: Plaid confirmed revocation; removed redundant Item, two local account mappings/accounts, and **641** redundant-feed rows (640 exact duplicate posted copies + one pending-only row); preserved **3** unique posted rows. Read-only post-check verified **1,626 existing transactions unchanged**, categories/rules unchanged, integrity/FKs clean. One Chase Item remains with checking/savings + both credit cards; Amex Item unchanged.
- Final pre-removal recovery backup: `var/backups/before-chase-removal-final-20261029T043525Z.sqlite3` (0600; directory 0700). Earlier pre-sync snapshot is also in this directory. Sensitive financial data, not for git/upload. Restoring a DB snapshot cannot undo provider revocation or recover a Trial lifetime Item slot; do not relink the removed Item. No automated backup schedule was installed.
- `backend/src/clonarch/main.py`: maintenance-preserved rows use `source=plaid_reconciled`. When the retained feed later supplies an exact matching posted row on the canonical account (currency, amount, purchase/posted dates, description, status), one preserved occurrence is reused, a new source alias attached, and marker consumed back to `plaid`. This is NOT general fuzzy/cross-account deduplication; different genuine repeated occurrences remain separate. Manual kind locks now survive provider updates as category/spend-type locks already did. If provider dates/descriptions change, exact alias reconciliation may require review.
- Verified backend **11 tests pass** (new synthetic maintenance-scope/refusal/preservation tests and one-time alias/replay/manual-lock/genuine-repeat test). Live app restarted with ordinary approved scripts, HTTP 200, same listener. No frontend/API-route/schema changes, software installs, network/boot config or unrelated Item calls. Only approved retained sync and redundant Item revocation called Plaid. Refresh browser to clear stale accounts/totals.

## Primary bar labels and visible monthly totals

- Owner requested clear Income/Spending labels on primary chart bars and always-visible month-by-month totals. Updated `frontend/src/TrendsOverview.tsx`: each bar/group now has a type label below and a full dollar total above/below it; stacked spending sums all category segments, including negative refunds. Both charts now show an always-open aggregate monthly totals table, while per-category details remain expandable. Income, interest and gross transfer directions remain separate and respect existing switches.
- Updated `frontend/src/trends.css` for theme-aware value/type text and summary tables. Increased chart spacing so labels and exact dollar totals do not overlap; longer ranges scroll horizontally. Kept category click/keyboard drill-down and hover/focus tooltips.
- Verified: frontend **25 tests pass**, production build passes, `git diff --check` clean. New tests cover type labels, visible Income/Spending monthly totals, label spacing and mixed positive/negative category net sums. No backend/API/database changes, dependencies installed, provider calls, listener/configuration or startup changes. Existing app serves rebuilt frontend; iPad visual review still pending.

## Transaction list search — 2026-10-28

- Owner asked for search in the transaction list. Added case-insensitive, multi-term search across merchant, description, account, category, date, kind, spend type and amount in the shared list component; works with existing hide/uncategorized filters and shows an empty-match message. Monthly transaction fetch now requests up to the existing API cap of 250 rows. Search applies to loaded/current-month rows; overview's recent list is limited to the recent subset.
- Added `frontend/src/transaction-search.ts` and unit tests. Verified: frontend **23 tests pass**, production build passes, `git diff --check` clean. Current backend API already supports limit 250; no backend restart/data/dependency changes. Existing app serves rebuilt frontend assets; refresh to use. Search does not query across other months.

## Click category bars for transactions — 2026-10-28

- Owner requested clicking category segments in both charts to see their underlying items. Added click/tap and Enter/Space handling to `frontend/src/TrendsOverview.tsx`, category identity in `frontend/src/trends.ts`, and new `frontend/src/TrendItemsDialog.tsx` with native modal focus handling, Close/Escape, loading/error/retry, pagination, account/date/type/original amount and exact spending contribution. Updated `frontend/src/trends.css` and chart interaction tests. Non-category income/transfer/interest bars do not open this spending drill-down.
- Added query-only `GET /api/v1/reports/trends/items` in `backend/src/clonarch/main.py`, documented in `docs/API.md`. Matches clicked category/month and Regular/Exceptional/Refunds filters; normalized allocations include purchases from outside the month, exact signed cent shares. Posted spending only; totals cover all pages (100 items/page), uncategorized supported. No ledger/provider mutations. Pagination is not snapshot-isolated if the ledger changes between requests.
- Verified: frontend **21 tests pass**, backend **8 tests pass** (extended synthetic report test covers actual/normalized reconciliation, refunds/filters, uncategorized, >250 rows/pagination and validation), production build passes, `git diff --check` clean. Restarted existing app with ordinary scripts on approved `192.168.105.10:8787`; detail API live read-only smoke returned HTTP 200 without printing financial data. No installations, network/boot configuration or provider calls. iPad/browser visual and tap review pending; refresh Trends and tap a category segment next.

## Category breakdown chart follow-up — 2026-10-28

- Owner asked the second/category chart to show each category with hover and color. Replaced its one aggregated bar series with a stacked series per selected category, retaining stable colors from the main chart and the visible month/category/amount hover/focus tooltip. Category selection/search still controls which series appear; updated chart helper text and UI test.
- Verified: frontend **20 tests pass**, production build passes, `git diff --check` clean. Existing server uses rebuilt frontend assets; no restart, dependency, API/data or provider changes. iPad visual review pending.

## Trend bar hover details — 2026-10-28

- Owner reported browser-native SVG titles were not visible on hover. Added a prominent in-chart tooltip to `frontend/src/TrendsOverview.tsx` with month, category/series name and amount; bars are keyboard-focusable and show the same tooltip on focus. Styled in `frontend/src/trends.css`, covered by hover/focus interaction test.
- Verified: frontend **20 tests pass**, production build passes, `git diff --check` clean. Existing app serves the rebuilt assets; no backend restart/data/API/dependency changes. iPad visual review pending.

## Category-colored trend bars — 2026-10-28

- Owner requested seeing category share directly in the bar graphs. Updated `frontend/src/TrendsOverview.tsx` and `frontend/src/trends.ts` so monthly activity stacks each spending category in its own stable palette color, with income/transfers/interest as separate series. Legends and category filter chips show matching colors; negative net category months stack below zero. Added swatch styling in `frontend/src/trends.css` and tests in `frontend/src/TrendsOverview.test.tsx`.
- Verified: frontend **19 tests pass**, production build passes, `git diff --check` clean. Build assets are served by existing app; no backend restart, dependency installation, API/data change or provider calls. iPad visual review remains pending; refresh and check Trends.

## Trends tab follow-up — 2026-10-28

- Owner requested moving the new multi-month dashboard out of Overview into a dedicated **Trends** tab. Updated `frontend/src/main.tsx`: Trends now contains charts, range/type/category filters, summary metrics and coverage warnings; Overview retains its original selected-month cards and workflows. Shared month and Actual/Smoothed controls work on both tabs.
- Verified: frontend **17 tests pass**, production build passes. Existing server serves rebuilt assets; no backend restart needed for this UI change. Browser/iPad navigation and visual review still pending; refresh and select Trends next.
- Earlier trends 404 was resolved by restarting the stale backend on the existing approved LAN listener; backend **8 tests passed**, live trends endpoint returned 200. No new installs, provider calls, network/startup configuration or financial edits for these follow-ups.

## Multi-month overview — 2026-10-28

- Owner requested a polished month-by-month income/spending dashboard with large kind/type switches and category-over-time filtering. Built at the top of Overview without removing existing monthly transaction/account/manual/import features.
- New `frontend/src/TrendsOverview.tsx`, `frontend/src/trends.ts`, `frontend/src/trends.css`, and `frontend/src/TrendsOverview.test.tsx`; integrated in `frontend/src/main.tsx`. Pure SVG bar charts (no chart dependency) include negative refund-heavy months, legends, exact-value tables, touch-scroll overflow, keyboard controls, dark neutral surfaces, loading/error/retry and history warnings.
- Defaults: 6 months inclusive of selected end month (3/6/12 options); regular/exceptional/refunds/income enabled, interest/transfers disabled. Transfers show separate gross directions and never inflate spending/paycheck income. Category search/multi-select affects the category spending chart/table only; follows regular/exceptional/refund filters. Single-month cards below remain unfiltered and labeled. Smoothed gap is not actual surplus/bank balance.
- Added query-only `GET /api/v1/reports/trends` (`end_month`, `months` 1–12, `basis=actual|normalized`); documented shipped contract in `docs/API.md`. Full posted-row aggregation, purchase dates for expenses/refunds, posted dates for income/interest, aligned categories including uncategorized, exact-cent normalized shares even from purchases outside report range; no provider/LLM calls or DB/schema writes. Fixed monthly normalized report for an actual purchase outside its spread period so the old month cards reconcile with trends.
- Verified: backend **8 tests pass**; frontend **17 tests pass**; production build passes. Includes >250 records, cross-year/posted-date grouping, pending/removed exclusion, gross transfers, unknown coverage/empty months, category reconciliation, off-window allocation/refund cent shares and monthly consistency; frontend arithmetic/filter/category/range/basis/retry and negative/zero chart tests.
- Deployed with ordinary app stop/start scripts; live UI HTTP 200, same explicit `192.168.105.10:8787` listener. Read-only live checks reconciled six actual and six normalized monthly/category totals against the existing monthly report. No provider calls or transaction edits made during verification.
- No dependencies/software installed, config/firewall/listener/startup changes or actual transaction edits. No installed browser available for visual screenshots; iPad visual review still needed. Refresh Overview and check 6-month chart/filter/category controls. Existing Plaid/savings/JEX limitations below remain.

## Transaction list usability — 2026-10-28

- Moved transaction amounts to the first (leftmost) column in the transaction list.
- Added an Amount toggle to the Transactions view; clicking switches between descending and ascending numeric dollar amount order (signed amount, in cents).
- Changed `frontend/src/main.tsx` and `frontend/src/style.css`.
- Verified: `npm run build --prefix frontend` passes. No tests or visual browser review performed; no dependencies, backend/data, listener, or startup changes.

## Dark mode session — 2026-10-27

- Added header **Theme** selector (System/Light/Dark), defaulting to device appearance and persisting explicit selection in browser localStorage. System tracks device changes; blocked storage is tolerated for the current page.
- Changed `frontend/src/main.tsx`, `frontend/index.html`; added `frontend/src/theme.ts`, `frontend/src/theme.css`, `frontend/src/theme.test.ts`, and `frontend/public/theme-init.js`. Updated `docs/IMPLEMENTATION_STATUS.md` and this handoff. External blocking initialization script resolves appearance before paint and respects existing `script-src 'self'` CSP.
- Verified: `npm test --prefix frontend` **10 tests pass** (preference storage, system/explicit resolution, blocked storage, theme metadata). `npm run build --prefix frontend` passes. Live GET `/` and `/theme-init.js` succeed, and GET headers retain existing CSP. HEAD `/` returns 405 (existing GET-only SPA route); use GET for smoke checks.
- Rebuilt production assets served by the existing process; no restart, dependency installation, backend/data/API changes, or listener/configuration changes. User authorized dark-mode implementation only.
- Not verified: actual browser/iPad visual appearance, native control rendering, or end-to-end theme selector interaction. Next: refresh on iPad and check all three themes, forms and the spread-bill dialog. Earlier integration next steps remain unchanged.

## Dark palette follow-up — 2026-10-27

- Owner requested grey rather than green dark mode. Reworked `frontend/src/theme.css` to neutral charcoal backgrounds, grey borders/text and neutral active controls/buttons. Amber warnings and red errors remain distinct; positive transaction amounts retain a muted green hint. Light mode is unchanged.
- Updated dark browser theme color to `#18181b` in `frontend/src/theme.ts`, `frontend/public/theme-init.js`, and `frontend/src/theme.test.ts`.
- Verified: `npm test --prefix frontend` (10 pass) and `npm run build --prefix frontend` pass; production bundle rebuilt. Browser/iPad visual review still pending. No dependencies, backend/data, listener or startup changes. Next: refresh the UI and confirm the neutral palette with the owner.

## Running application

A first Clonarch 0.1 MVP is implemented and currently running on the confirmed VM at **http://192.168.105.10:8787**. The explicit listener is `192.168.105.10:8787`, not a wildcard. No boot service, firewall/router rule, public ingress, tunnel, DNS, or other VM changes were made. Ordinary background process; VM reboot will stop it. Start/stop scripts are in `scripts/`.

Read `docs/IMPLEMENTATION_STATUS.md` before claiming features. One Chase Plaid Production Trial Item is linked; Link/exchange discovered four accounts. A retry after the pagination-mutation error now reports `HISTORICAL_UPDATE_COMPLETE` and imported transaction rows. The Item includes checking, two cards, and savings ending 8208; account scope should be confirmed. JEX/LLM classification remains unconfigured.

## Owner requirements

- Current VM; private IP 192.168.105.10, selected port 8787.
- USD, Eastern (`America/New_York` proposed), purchase-date spending.
- Latest inventory two Chase + two Amex credit cards; ownership/login grouping remains TBD. Additional owner Chase checking for real paychecks; spouse has no income.
- Owner connected one Chase login using local hidden-input credentials. Do not relink/remove it; Trial has 10 lifetime Items. Initial history request is 365 days. Reconcile before linking additional logins.
- Spending defaults regular; owner marks exceptional. Explicit annual-bill spreading over selected period in separate normalized report; actual purchase/income remains actual.
- Remote JEX permitted, preference Codex subscription. Use official Codex CLI only; installed but not logged in. No agent OAuth-token reuse and no JEX data calls without a safe isolated adapter.
- CSV headers to be provided later.

## Installed scope (approved)

Owner approved `docs/INSTALLATION_PROPOSAL.md` 2026-10-27. Project local:
- `.tools/bin/uv`, `.tools/python` CPython 3.12.16.
- `backend/.venv` FastAPI, Pydantic, SQLAlchemy, Alembic, RE2, cryptography, multipart, pytest/httpx.
- `frontend/node_modules` React, Vite, TypeScript, test/types packages.
- `.tools/codex` official Codex CLI 0.165.0.

No system/global packages, Python upgrade, shell startup, Codex login/auth, firewall/router/boot changes. Plaid credentials are private local files; one Item was linked and its initial sync completed after a bounded pagination restart. Lockfiles are `backend/uv.lock`, `frontend/package-lock.json`. Runtime/credentials/dependencies/build assets are gitignored.

## Features that work now

- React production UI and FastAPI/SQLite same-origin.
- Seeded generic household labels for four card accounts plus owner's checking; account label/ownership editor not yet implemented.
- Manual transaction add, list, category/type edit; `interest` is a distinct kind like transfer and is excluded from spend/income totals. Both transaction list views also share **Hide transfers, income & interest** and **Only uncategorized** filters.
- Case-insensitive RE2 rules match merchant or description and can set category, regular/exceptional, and transaction kind (including income/transfer/interest); rules can be edited or deleted. Manual classification edits persist and enter a pending review queue; the Rules tab offers an editable local digit-generalized regex plus editable rule category/type/kind. Create updates the original transaction and saves the rule; Dismiss is persisted. No LLM call or external transmission is configured. Rules apply to future imports; Apply rules re-evaluates history.
- CSV preview then explicit commit, strict signed Clonarch amount convention and generic ISO-date/amount/description headers. Overlapping statement periods are **not** deduplicated; do not claim bank-format production importer.
- Plaid Production Trial credentials configured; one Chase Item linked and four accounts discovered. First sync hit `TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION`; backend discards partial pages and retries from the original cursor (three attempts maximum). Latest status is `HISTORICAL_UPDATE_COMPLETE`, with transaction rows imported. Local tokens are encrypted at rest; 365 days requested.
- Explicit month allocation for posted expenses/refunds, actual versus smoothed totals and exact-cent distribution.
- No login; same-origin CSRF + Origin check + Host allowlist. Runtime `var/` is mode 0700 and server uses explicit LAN IPv4.

Known implementation caveats: see IMPLEMENTATION_STATUS.md. Target API/architecture are ahead of shipped code. Avoid importing real bank CSVs until the CSV headers, signs, posted/purchase dates and mapping are verified. It is not yet a Plaid-quality financial source-of-truth.

## Verification actually run

- `npm run build --prefix /home/rudi/clonarch/frontend` passes (Vite production output).
- `cd /home/rudi/clonarch/backend && ../.tools/bin/uv run --python ../.tools/python/cpython-3.12.16-linux-x86_64-gnu/bin/python3.12 pytest -q`: **8 tests pass**, including mocked Plaid pagination restart, a categorization-to-income-rule workflow, rule edit/delete, and multi-month reporting.
- VM smoke: app GET `/` serves Clonarch index and built assets; health ready, accounts and monthly report endpoints succeed.
- `ss` verified `192.168.105.10:8787` listener only for this app. Does not verify router, host firewall or remote/VLAN reachability.
- SQLite DB, WAL, SHM, logs mode 0600; data directory 0700. No backup configured.
- Codex CLI version command only; no authentication/subprocess inference.
- Plaid Link/exchange and historical Transactions sync used for one Chase login. Latest status is complete; real transaction rows now reside in the local SQLite database. No LLM/AI calls were made.

## Integration research

Official public Plaid/ OpenAI documents checked 2026-10-27; URLs/findings recorded in `docs/INTEGRATIONS.md`. Plaid Trial docs: 10 lifetime Production Items, Transactions available; initial history supports requested 365 days (institution-dependent); positive amounts are outflow; purchase authorization date can be earlier than posted date; standard mobile/desktop web can use OAuth popup without supplied redirect URI; supplied production redirect must be HTTPS. Actual entitlement and standalone iPad Safari flow remain untested.

## Next steps

1. Verify user can load the UI by IP on iPad; let them explore manual entry, monthly actual/smoothed, category/type edits, regex rules and a **synthetic/test** CSV.
2. Keep process running unless user asks to stop. Ops scripts: `scripts/start.sh`, `scripts/stop.sh`. Port/log/db paths in IMPLEMENTATION_STATUS.md.
3. Add real integration incrementally: implement schema migrations, exact-date/source semantics, account editor/CSV mapping and more tests before real account data.
4. Plaid: initial Chase history now reports complete. The Item includes checking, two credit cards, and savings ending 8208. Confirm the owner wants savings included in ongoing local sync; do not relink/remove the Trial Item.
5. JEX: Codex CLI requires owner-managed login. Before transmitting descriptions, verify installed CLI's tool-free capability and OS-enforced isolation so it cannot read household DB/Plaid secrets or run tools. No credentials or more software install without explicit approval.
6. Check actual LAN reachability/exposure from owner's client; never bind wildcard/add firewall or router changes without separate scope.

## Exact current endpoints

Implemented: GET `/api/v1/context`, `/health/ready`, `/accounts`, `/categories`, `/recurring-expenses`, `/transactions`, `/reports/monthly`, `/reports/trends`, `/reports/trends/items`, `/rules`, `/rules/suggestions`, `/plaid/status`, `/plaid/connections`, `/plaid/sync-jobs/{job_id}`; POST `/accounts`, `/recurring-expenses`, `/transactions`, `/transactions/search`, `/rules`, `/rules/apply`, `/rules/suggestions/{id}/create`, `/rules/suggestions/{id}/dismiss`, `/imports/csv`, `/imports/{id}/commit`, `/plaid/link-token`, `/plaid/exchange`, `/plaid/{id}/sync`, `/plaid/{id}/sync-jobs`; PATCH `/recurring-expenses/{id}`, `/transactions/{id}`, `/rules/{id}`; DELETE `/transactions/{id}`, `/rules/{id}`, `/transactions/{id}/allocation`; PUT `/transactions/{id}/allocation`; SPA static routes. The rest of API.md is target design, not guaranteed implemented.
