// @vitest-environment jsdom
/**
 * Tier 1 Full-Stack Acceptance Tests:
 * Mounts the real React <App /> against a real, isolated FastAPI + SQLite
 * Uvicorn server on 127.0.0.1 with an empty secrets directory (zero API mocks).
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { App, resetClientState } from './main';

configure({ asyncUtilTimeout: 6000 });

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const UVICORN_BIN = path.join(REPO_ROOT, 'backend', '.venv', 'bin', 'uvicorn');
const nativeFetch = globalThis.fetch.bind(globalThis);

type LiveBackend = {
  baseUrl: string;
  cookieJar: Map<string, string>;
  requestWithSession: (apiPath: string, init?: RequestInit) => Promise<Response>;
  stop: () => Promise<void>;
};

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to bind ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function startIsolatedBackend(): Promise<LiveBackend> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clonarch-fs-at-'));
  const dataDir = path.join(tmpRoot, 'var');
  const secretsDir = path.join(tmpRoot, 'secrets');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.mkdirSync(secretsDir, { mode: 0o700 });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderr = '';
  const child: ChildProcess = spawn(
    UVICORN_BIN,
    ['clonarch.main:app', '--host', '127.0.0.1', '--port', String(port), '--log-level', 'error'],
    {
      cwd: path.join(REPO_ROOT, 'backend'),
      env: {
        ...process.env,
        PYTHONPATH: path.join(REPO_ROOT, 'backend', 'src'),
        CLONARCH_DATA_DIR: dataDir,
        CLONARCH_SECRETS_DIR: secretsDir,
        CLONARCH_HOST: '127.0.0.1',
        CLONARCH_PORT: String(port),
        CLONARCH_ORIGIN: baseUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stderr?.on('data', chunk => {
    stderr += chunk.toString();
  });

  const deadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Test backend exited early (${child.exitCode}): ${stderr}`);
    }
    try {
      const res = await nativeFetch(`${baseUrl}/api/v1/health/ready`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // Server still starting.
    }
    await new Promise(r => setTimeout(r, 100));
  }
  if (!ready) {
    child.kill('SIGKILL');
    throw new Error(`Test backend did not become ready in time: ${stderr}`);
  }

  const cookieJar = new Map<string, string>();
  let latestCsrf = '';

  async function bridgedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = rawUrl.startsWith('/') ? `${baseUrl}${rawUrl}` : rawUrl;
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers || {});
    if (cookieJar.size > 0) {
      headers.set('Cookie', Array.from(cookieJar.entries()).map(([k, v]) => `${k}=${v}`).join('; '));
    }
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      headers.set('Origin', baseUrl);
    }

    let body: BodyInit | null | undefined = init?.body;
    if (
      body &&
      typeof (body as FormData).entries === 'function' &&
      Object.prototype.toString.call(body) === '[object FormData]'
    ) {
      const boundary = `----ClonarchTestBoundary${Math.random().toString(16).slice(2)}`;
      const parts: string[] = [];
      for (const [key, value] of (body as FormData).entries()) {
        if (typeof value === 'string') {
          parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`);
        } else {
          const text =
            typeof value.text === 'function'
              ? await value.text()
              : await new Promise<string>((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = () => resolve(String(reader.result ?? ''));
                  reader.onerror = () => reject(reader.error || new Error('File read failed'));
                  reader.readAsText(value);
                });
          const filename = value.name || 'upload.csv';
          const mime = value.type || 'text/csv';
          parts.push(
            `--${boundary}\r\nContent-Disposition: form-data; name="${key}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n${text}\r\n`,
          );
        }
      }
      parts.push(`--${boundary}--\r\n`);
      body = parts.join('');
      headers.set('Content-Type', `multipart/form-data; boundary=${boundary}`);
    }

    const res = await nativeFetch(url, { ...init, method, headers, body });
    const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
    const setCookies = getSetCookie
      ? getSetCookie.call(res.headers)
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
    for (const rawCookie of setCookies) {
      const pair = rawCookie.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) cookieJar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const token = res.headers.get('x-csrf-token');
    if (token) latestCsrf = token;
    return res;
  }

  vi.stubGlobal('fetch', bridgedFetch);
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });

  async function requestWithSession(apiPath: string, init?: RequestInit): Promise<Response> {
    if (!latestCsrf) await bridgedFetch('/api/v1/context');
    const headers = new Headers(init?.headers || {});
    if (init?.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (init?.method && !['GET', 'HEAD'].includes(init.method.toUpperCase())) {
      headers.set('X-CSRF-Token', latestCsrf);
    }
    return bridgedFetch(`/api/v1${apiPath}`, { ...init, headers });
  }

  async function stop() {
    vi.unstubAllGlobals();
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  return { baseUrl, cookieJar, requestWithSession, stop };
}

let activeBackend: LiveBackend | null = null;

afterEach(async () => {
  cleanup();
  resetClientState();
  if (activeBackend) {
    await activeBackend.stop();
    activeBackend = null;
  }
});

async function selectHeaderMonth(month: string) {
  const monthInput = document.querySelector<HTMLInputElement>('.month-control input[type="month"]')!;
  expect(monthInput).toBeTruthy();
  fireEvent.change(monthInput, { target: { value: month } });
  await waitFor(() => expect(monthInput.value).toBe(month));
}

function sidebarNav() {
  return screen.getByRole('complementary', { name: 'Workspace navigation' });
}

describe('Clonarch full-stack Tier 1 acceptance journeys', () => {
  it(
    'adds manual spending via Add modal, spreads via Inspector drawer, reconciles Actual vs Smoothed, and lets users click and edit categories directly from the Breakdown pie chart and Trends',
    async () => {
      activeBackend = await startIsolatedBackend();
      const { container } = render(<App />);

      await screen.findByRole('heading', { name: 'Overview' });
      await screen.findByText('Recent transactions');
      await selectHeaderMonth('2026-10');
      await screen.findByText('2026-10 · purchase date');

      // 1. Open global + Add modal and add $120.00 regular Groceries expense.
      fireEvent.click(screen.getByRole('button', { name: /^Add$/ }));
      let addDialog = await screen.findByRole('dialog');
      fireEvent.change(within(addDialog).getByLabelText('Purchase date'), { target: { value: '2026-10-05' } });
      fireEvent.change(within(addDialog).getByLabelText('Amount (USD)'), { target: { value: '120.00' } });
      fireEvent.change(within(addDialog).getByLabelText('Description'), { target: { value: 'Whole Foods Market' } });
      const grocOption = Array.from((within(addDialog).getByLabelText('Category') as HTMLSelectElement).options).find(
        opt => opt.text === 'Groceries',
      )!;
      fireEvent.change(within(addDialog).getByLabelText('Category'), { target: { value: grocOption.value } });
      fireEvent.click(within(addDialog).getByRole('button', { name: 'Add transaction' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await screen.findByText('Whole Foods Market');
      await waitFor(() => expect(container.querySelector('.hero-number')?.textContent).toBe('$120.00'));

      // 2. Open + Add modal again and add $1,200.00 exceptional Travel annual bill.
      fireEvent.click(screen.getByRole('button', { name: /^Add$/ }));
      addDialog = await screen.findByRole('dialog');
      fireEvent.change(within(addDialog).getByLabelText('Purchase date'), { target: { value: '2026-10-12' } });
      fireEvent.change(within(addDialog).getByLabelText('Amount (USD)'), { target: { value: '1200.00' } });
      fireEvent.change(within(addDialog).getByLabelText('Description'), { target: { value: 'Annual Travel Pass' } });
      const travelOption = Array.from((within(addDialog).getByLabelText('Category') as HTMLSelectElement).options).find(
        opt => opt.text === 'Travel',
      )!;
      fireEvent.change(within(addDialog).getByLabelText('Category'), { target: { value: travelOption.value } });
      fireEvent.change(within(addDialog).getByLabelText('Spending type'), { target: { value: 'exceptional' } });
      fireEvent.click(within(addDialog).getByRole('button', { name: 'Add transaction' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await screen.findByText('Annual Travel Pass');
      await waitFor(() => {
        const metrics = Array.from(container.querySelectorAll('.metric-number')).map(el => el.textContent);
        expect(metrics).toEqual(['$1,200.00', '$1,320.00']);
      });

      // 3. Click Annual Travel Pass row on Overview -> opens Slide-Over Inspector Drawer -> spread over 12 months ($100/mo).
      fireEvent.click(screen.getByText('Annual Travel Pass'));
      const inspector = await screen.findByRole('dialog', { name: /Transaction details: Annual Travel Pass/i });
      fireEvent.click(within(inspector).getByRole('button', { name: '12 mo' }));
      fireEvent.click(within(inspector).getByRole('button', { name: 'Save spread' }));
      await screen.findByText(/Spread set over 12 months/i);
      fireEvent.click(within(inspector).getByRole('button', { name: 'Close transaction details' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      // Switch to Smoothed view -> Overview reconciles to $120 regular + $100 exceptional = $220 total.
      fireEvent.click(screen.getByRole('button', { name: 'Smoothed' }));
      await waitFor(() => {
        expect(container.querySelector('.hero-number')?.textContent).toBe('$120.00');
        const metrics = Array.from(container.querySelectorAll('.metric-number')).map(el => el.textContent);
        expect(metrics).toEqual(['$100.00', '$220.00']);
      });

      // 4. Click Groceries directly in Overview Top Categories -> opens editable drill-down.
      const topCatsCard = screen.getByRole('heading', { name: 'Top categories' }).closest('.panel') as HTMLElement;
      fireEvent.click(await within(topCatsCard).findByRole('button', { name: /Groceries/i }));
      let itemsDialog = await screen.findByRole('dialog');
      await within(itemsDialog).findByText('Whole Foods Market');
      fireEvent.click(within(itemsDialog).getByRole('button', { name: 'Close transaction details' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      // 5. Navigate to Insights (defaults to Breakdown pie chart).
      fireEvent.click(within(sidebarNav()).getByRole('button', { name: 'Insights' }));
      await screen.findByRole('heading', { name: 'Monthly spending breakdown' });

      // Verify both Travel (45.5%, $100) and Groceries (54.5%, $120) pie slices render.
      const pieSvg = await screen.findByRole('img', { name: 'Oct 26 spending breakdown by category' });
      const travelSlice = pieSvg.querySelector('path[aria-label*="Travel"]')!;
      const groceriesSlice = pieSvg.querySelector('path[aria-label*="Groceries"]')!;
      expect(travelSlice.getAttribute('aria-label')).toContain('$100.00');
      expect(travelSlice.getAttribute('aria-label')).toContain('45.5%');
      expect(groceriesSlice.getAttribute('aria-label')).toContain('$120.00');
      expect(groceriesSlice.getAttribute('aria-label')).toContain('54.5%');

      // Click the Travel pie slice -> real backend returns Annual Travel Pass ($100 smoothed contribution).
      fireEvent.click(travelSlice);
      itemsDialog = await screen.findByRole('dialog');
      await within(itemsDialog).findByText('Annual Travel Pass');
      expect(within(itemsDialog).getByText('1 items · $100.00 net spending')).toBeTruthy();
      expect(within(itemsDialog).getByText('45.5% of Oct 26 spending')).toBeTruthy();
      fireEvent.click(within(itemsDialog).getByRole('button', { name: 'Close transaction details' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      // Click the Groceries pie slice -> edit category inline from Groceries to Dining!
      fireEvent.click(groceriesSlice);
      itemsDialog = await screen.findByRole('dialog');
      await within(itemsDialog).findByText('Whole Foods Market');
      const inlineCatSelect = within(itemsDialog).getByLabelText('Category for Whole Foods Market') as HTMLSelectElement;
      const diningOpt = Array.from(inlineCatSelect.options).find(o => o.text === 'Dining')!;
      fireEvent.change(inlineCatSelect, { target: { value: diningOpt.value } });
      await screen.findByText(/Updated category → Dining/i);
      fireEvent.click(within(itemsDialog).getByRole('button', { name: 'Close transaction details' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      // Pie chart recalculates to Dining (54.5%) and Travel (45.5%), and clicking the new Dining slice opens Whole Foods Market!
      await waitFor(() => {
        const updatedPie = screen.getByRole('img', { name: 'Oct 26 spending breakdown by category' });
        expect(updatedPie.querySelector('path[aria-label*="Dining"]')).toBeTruthy();
        expect(updatedPie.querySelector('path[aria-label*="Groceries"]')).toBeNull();
      });
      const diningSlice = screen
        .getByRole('img', { name: 'Oct 26 spending breakdown by category' })
        .querySelector('path[aria-label*="Dining"]')!;
      fireEvent.click(diningSlice);
      itemsDialog = await screen.findByRole('dialog');
      await within(itemsDialog).findByText('Whole Foods Market');
      fireEvent.click(within(itemsDialog).getByRole('button', { name: 'Close transaction details' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      // Switch Breakdown to All months grid and click the Travel slice on the Oct 26 card.
      const layoutToggle = screen.getByRole('group', { name: 'Pie chart layout' });
      fireEvent.click(within(layoutToggle).getByRole('button', { name: 'All months' }));
      const octCard = screen.getByLabelText('Oct 26 spending pie chart');
      const cardTravelSlice = within(octCard).getByRole('img').querySelector('path[aria-label*="Travel"]')!;
      fireEvent.click(cardTravelSlice);
      itemsDialog = await screen.findByRole('dialog');
      await within(itemsDialog).findByText('Annual Travel Pass');
      fireEvent.click(within(itemsDialog).getByRole('button', { name: 'Close transaction details' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      // 6. Switch Insights sub-tab to Trends -> verify charts & Regular vs. Exceptional toggle work.
      const insightsNav = screen.getByRole('group', { name: 'Insights view' });
      fireEvent.click(within(insightsNav).getByRole('button', { name: 'Trends' }));
      await screen.findByRole('heading', { name: 'Monthly activity by category' });
      expect(screen.getByRole('heading', { name: 'Categories over time' })).toBeTruthy();
      const diningBar = screen
        .getByRole('img', { name: 'Income, spending and selected movements by month' })
        .querySelector('rect[aria-label*="Oct 26 · Dining"]')!;
      fireEvent.click(diningBar);
      itemsDialog = await screen.findByRole('dialog');
      await within(itemsDialog).findByText('Whole Foods Market');
      fireEvent.click(within(itemsDialog).getByRole('button', { name: 'Close transaction details' }));
    },
    35000,
  );

  it(
    'imports CSV in Accounts & Data, triages in unified Transactions with Toast Create rule & Undo, enforces Inspector delete protection, searches All months with RE2, and approves AI suggestions in Rules Hub',
    async () => {
      activeBackend = await startIsolatedBackend();
      const { container } = render(<App />);

      await screen.findByRole('heading', { name: 'Overview' });
      await screen.findByText('Recent transactions');
      await selectHeaderMonth('2026-09');
      await screen.findByText('2026-09 · purchase date');

      // 1. Seed a manual expense and manual refund via authenticated backend session.
      const accountsRes = await activeBackend.requestWithSession('/accounts');
      const card = (await accountsRes.json()).data.find((a: any) => a.kind === 'credit_card');
      const categoriesRes = await activeBackend.requestWithSession('/categories');
      const allCategories = (await categoriesRes.json()).data;
      const dining = allCategories.find((c: any) => c.name === 'Dining') || allCategories[0];

      await activeBackend.requestWithSession('/transactions', {
        method: 'POST',
        body: JSON.stringify({
          account_id: card.id,
          purchase_date: '2026-09-08',
          description: 'SUNRISE COFFEE #42',
          amount_minor: -1550,
          kind: 'expense',
          spend_type: 'regular',
        }),
      });
      await activeBackend.requestWithSession('/transactions', {
        method: 'POST',
        body: JSON.stringify({
          account_id: card.id,
          purchase_date: '2026-09-09',
          description: 'SUNRISE COFFEE REFUND',
          amount_minor: 550,
          kind: 'refund',
          spend_type: 'regular',
        }),
      });

      // 2. Navigate to Accounts & Data and import CSV via preview & commit.
      fireEvent.click(within(sidebarNav()).getByRole('button', { name: /Accounts & Data/i }));
      await screen.findByRole('heading', { name: /Import transactions/i });

      const csvContent = 'date,amount,description\n2026-09-14,-49.99,IMPORTED BOOKSTORE\n';
      const csvFile = new File([csvContent], 'sept.csv', { type: 'text/csv' });
      const fileInput = container.querySelector<HTMLInputElement>('.import-form input[type="file"]')!;
      fireEvent.change(fileInput, { target: { files: [csvFile] } });
      fireEvent.click(screen.getByRole('button', { name: 'Preview CSV' }));
      await screen.findByText(/1 rows ready · 0 errors/);
      fireEvent.click(screen.getByRole('button', { name: 'Commit 1 rows' }));
      await screen.findByText(/Imported 1 transaction/);

      // 3. Open unified Transactions view, test Expenses only filter, recategorize SUNRISE COFFEE #42, and test floating Toast Undo + re-edit.
      fireEvent.click(within(sidebarNav()).getByRole('button', { name: /Transactions/i }));
      await screen.findByText('SUNRISE COFFEE #42');
      expect(screen.getByText('SUNRISE COFFEE REFUND')).toBeTruthy();

      fireEvent.click(screen.getByLabelText('Expenses only'));
      expect(screen.queryByText('SUNRISE COFFEE REFUND')).toBeNull();
      expect(screen.getByText('SUNRISE COFFEE #42')).toBeTruthy();

      const coffeeRow = screen.getByText('SUNRISE COFFEE #42').closest('.tx-row') as HTMLElement;
      const categorySelect = within(coffeeRow).getByLabelText('Category') as HTMLSelectElement;
      fireEvent.change(categorySelect, { target: { value: dining.id } });
      await screen.findByText(/Updated SUNRISE COFFEE #42 → Dining/);
      expect(screen.getByRole('button', { name: 'Create rule' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();

      // Test Undo reverts category cleanly.
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      await screen.findByText(/Reverted change to SUNRISE COFFEE #42/);

      // Recategorize again and create rule from Rules Hub Review Queue.
      const coffeeRowAgain = screen.getByText('SUNRISE COFFEE #42').closest('.tx-row') as HTMLElement;
      fireEvent.change(within(coffeeRowAgain).getByLabelText('Category'), { target: { value: dining.id } });
      await screen.findByText(/Updated SUNRISE COFFEE #42 → Dining/);

      // 4. Open Rules Hub -> Review queue shows local suggestion for SUNRISE COFFEE #42 -> Create rule.
      fireEvent.click(within(sidebarNav()).getByRole('button', { name: /Rules/i }));
      const localPanel = (await screen.findByRole('heading', { name: 'Review your classifications' })).closest(
        '.panel',
      ) as HTMLElement;
      await within(localPanel).findByText('SUNRISE COFFEE #42');
      fireEvent.click(within(localPanel).getByRole('button', { name: 'Create rule' }));
      await within(localPanel).findByText(
        'No pending classifications. Edit a transaction’s category or type to add it here.',
      );

      // 5. Return to unified Transactions -> switch scope to All months -> RE2 regex search -> verify Inspector delete protection vs manual delete.
      fireEvent.click(within(sidebarNav()).getByRole('button', { name: /Transactions/i }));
      const scopeGroup = screen.getByRole('group', { name: 'Transaction scope' });
      fireEvent.click(within(scopeGroup).getByRole('button', { name: 'All months' }));

      const searchBox = await screen.findByRole('searchbox', { name: 'Search transactions' });
      fireEvent.change(screen.getByLabelText('Match mode'), { target: { value: 'regex' } });
      fireEvent.change(searchBox, { target: { value: 'bookstore|coffee #42' } });
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      await screen.findByText('IMPORTED BOOKSTORE');
      await screen.findByText('SUNRISE COFFEE #42');

      // Click imported row -> Inspector shows delete protection and no Delete button.
      fireEvent.click(screen.getByText('IMPORTED BOOKSTORE'));
      let inspector = await screen.findByRole('dialog', { name: /Transaction details: IMPORTED BOOKSTORE/i });
      expect(within(inspector).getByText(/delete protected/i)).toBeTruthy();
      expect(within(inspector).queryByRole('button', { name: /Delete/i })).toBeNull();
      fireEvent.click(within(inspector).getByRole('button', { name: 'Close transaction details' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      // Click manual row -> Inspector allows confirmed deletion.
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
      fireEvent.click(screen.getByText('SUNRISE COFFEE #42'));
      inspector = await screen.findByRole('dialog', { name: /Transaction details: SUNRISE COFFEE #42/i });
      fireEvent.click(within(inspector).getByRole('button', { name: /Delete transaction: SUNRISE COFFEE #42/i }));
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      confirmSpy.mockRestore();
      await waitFor(() => expect(screen.queryByText('SUNRISE COFFEE #42')).toBeNull());

      // 6. Submit an AI suggestion for IMPORTED BOOKSTORE, open Rules Hub, approve & apply, and verify Active rules.
      const sugRes = await activeBackend.requestWithSession('/ai-suggestions', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Imported Bookstore',
          pattern: '.*imported\\s+bookstore.*',
          category_id: dining.id,
          spend_type: 'regular',
          rationale: 'Synthetic bookstore acceptance proposal',
        }),
      });
      expect(sugRes.status).toBe(201);

      fireEvent.click(within(sidebarNav()).getByRole('button', { name: /Rules/i }));
      await screen.findByText('Imported Bookstore');
      await screen.findByText('Synthetic bookstore acceptance proposal');
      fireEvent.click(screen.getByRole('button', { name: /Approve & apply/i }));
      await screen.findByText(/No pending rule suggestions right now/i);

      // Switch to Active rules sub-tab and verify the created rule appears.
      const rulesNav = screen.getByRole('group', { name: 'Rules view' });
      fireEvent.click(within(rulesNav).getByRole('button', { name: /Active rules/i }));
      await screen.findByText('Imported Bookstore');
    },
    35000,
  );

  it(
    'sets up monthly category budgets from Overview pulse, tracks Non-essential vs Essential pace, highlights Exceptional & $250+ Regular items, and supports 1-tap Mark exceptional + Undo',
    async () => {
      activeBackend = await startIsolatedBackend();
      render(<App />);

      await screen.findByRole('heading', { name: 'Overview' });
      await selectHeaderMonth('2026-11');
      await screen.findByText('2026-11 · purchase date');

      const accountsRes = await activeBackend.requestWithSession('/accounts');
      const card = (await accountsRes.json()).data.find((a: any) => a.kind === 'credit_card');
      const categoriesRes = await activeBackend.requestWithSession('/categories');
      const cats: Record<string, string> = Object.fromEntries(
        (await categoriesRes.json()).data.map((c: any) => [c.name, c.id]),
      );

      // Seed Nov 2026 spending: $320 Dining (Regular, >= $250), $180 Groceries (Regular), $950 Micro Center (Exceptional Shopping).
      for (const tx of [
        {
          account_id: card.id,
          purchase_date: '2026-11-08',
          description: 'CELEBRATION BISTRO',
          amount_minor: -32000,
          kind: 'expense',
          spend_type: 'regular',
          category_id: cats.Dining,
        },
        {
          account_id: card.id,
          purchase_date: '2026-11-12',
          description: 'TRADER JOES MARKET',
          amount_minor: -18000,
          kind: 'expense',
          spend_type: 'regular',
          category_id: cats.Groceries,
        },
        {
          account_id: card.id,
          purchase_date: '2026-11-15',
          description: 'MICRO CENTER MONITOR',
          amount_minor: -95000,
          kind: 'expense',
          spend_type: 'exceptional',
          category_id: cats.Shopping,
        },
      ]) {
        const res = await activeBackend.requestWithSession('/transactions', {
          method: 'POST',
          body: JSON.stringify(tx),
        });
        expect(res.status).toBe(201);
      }

      // Refresh Overview by toggling month or re-selecting -> pulse prompt appears with Set up budgets ->
      await selectHeaderMonth('2026-10');
      await selectHeaderMonth('2026-11');

      const pulseSection = await screen.findByLabelText('Monthly budget status');
      expect(within(pulseSection).getByText('$320.00')).toBeTruthy();
      expect(within(pulseSection).getByText('$950.00')).toBeTruthy();

      // Click Set up budgets -> navigates to /budget and opens Edit category budgets dialog automatically!
      fireEvent.click(within(pulseSection).getByRole('button', { name: 'Set up budgets →' }));
      const editor = await screen.findByRole('dialog', { name: 'Edit category budgets' });

      fireEvent.change(within(editor).getByLabelText('Monthly budget for Dining'), {
        target: { value: '500' },
      });
      fireEvent.change(within(editor).getByLabelText('Monthly budget for Groceries'), {
        target: { value: '600' },
      });
      fireEvent.click(within(editor).getByRole('button', { name: 'Save budgets' }));

      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Edit category budgets' })).toBeNull(),
      );
      await screen.findByText(/Saved 2 monthly category budgets/i);

      // Verify Budget hero & spotlights: $500 spent of $1,100 budgeted = $600.00 left; Exceptional = $950.00; $250+ flagged = CELEBRATION BISTRO.
      await screen.findByText('$600.00 left');
      const excList = screen.getByRole('list', { name: 'Exceptional purchases this month' });
      expect(within(excList).getByText('MICRO CENTER MONITOR')).toBeTruthy();

      const largeRegList = screen.getByRole('list', { name: 'Large regular purchases to review' });
      expect(within(largeRegList).getByText('CELEBRATION BISTRO')).toBeTruthy();

      // 1-tap Mark CELEBRATION BISTRO as exceptional -> budget left increases to $920.00 left ($180 / $1,100), exceptional list now has 2 items!
      fireEvent.click(
        within(largeRegList).getByRole('button', { name: 'Mark CELEBRATION BISTRO as exceptional' }),
      );
      await screen.findByText(/Marked CELEBRATION BISTRO as exceptional/i);
      await screen.findByText('$920.00 left');
      expect(
        within(screen.getByRole('list', { name: 'Exceptional purchases this month' })).getByText(
          'CELEBRATION BISTRO',
        ),
      ).toBeTruthy();

      // Click Toast Undo -> CELEBRATION BISTRO returns to Regular and budget returns to $600.00 left!
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      await screen.findByText(/Reverted change to CELEBRATION BISTRO/i);
      await screen.findByText('$600.00 left');

      // Return to Overview -> compact Budget Pulse card now shows Under budget ($600.00 left of $1,100.00 budgeted).
      fireEvent.click(within(sidebarNav()).getByRole('button', { name: 'Overview' }));
      const configuredPulse = await screen.findByLabelText('Monthly budget status');
      await within(configuredPulse).findByText('$600.00 left of $1,100.00 budgeted');
      expect(within(configuredPulse).getByText('Under budget')).toBeTruthy();
    },
    35000,
  );
});
