/**
 * Browser tests, against `next start` (one build, two servers):
 *
 *  - `desktop`, `mobile` (task T9): e2e/a11y.spec.ts and e2e/phone.spec.ts in
 *    mock mode, no database. E2E_EVIDENCE=1 also writes screenshots and axe
 *    reports to evidence/m2/phone-a11y/. `webkit-phone` runs the train list
 *    layout check in WebKit (`npx playwright install webkit` once).
 *  - `e2e-desktop`, `e2e-mobile`, `e2e-fast-4g` (task T11): the end to end
 *    suite in Supabase mode against the local Supabase stack from
 *    supabase/config.toml, seeded by e2e/support/seed.ts.
 *
 * `npm run e2e` runs everything and starts the local stack if it is down.
 * E2E_SKIP_BUILD=1 reuses the last `next build`. See docs/runbook.md.
 */
import { defineConfig, devices } from '@playwright/test';
import { ensureStack } from './e2e/support/stack.ts';

// Resolved once in the main process; the test workers inherit it.
process.env.GBTT_E2E_STACK ??= JSON.stringify(ensureStack());
const stack = JSON.parse(process.env.GBTT_E2E_STACK) as ReturnType<typeof ensureStack>;

const MOCK_PORT = Number(process.env.E2E_PORT ?? 3648);
const SUPABASE_PORT = Number(process.env.E2E_SUPABASE_PORT ?? 3647);
const build = process.env.E2E_SKIP_BUILD === '1' ? '' : 'npm run build --workspace @gbtt/web && ';
const T9_SPECS = ['**/a11y.spec.ts', '**/phone.spec.ts', '**/card-layout.spec.ts', '**/train-list.spec.ts'];
const desktop = { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } };
const phone = { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
// iPhone Safari's engine at the same size: layout bugs there do not always show in Chromium
const iphone = { ...devices['iPhone 13'], viewport: { width: 390, height: 844 } };
const supabase = { baseURL: `http://127.0.0.1:${SUPABASE_PORT}` };

export default defineConfig({
  testDir: 'e2e',
  outputDir: 'test-results/e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // one seeded database: spec files run one after another
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }], ['json', { outputFile: 'test-results/e2e-report.json' }]],
  use: { baseURL: `http://127.0.0.1:${MOCK_PORT}`, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: desktop, testMatch: T9_SPECS },
    { name: 'mobile', use: phone, testMatch: T9_SPECS },
    { name: 'webkit-phone', use: iphone, testMatch: ['**/train-list.spec.ts'] },
    { name: 'e2e-desktop', use: { ...desktop, ...supabase }, testIgnore: [...T9_SPECS, '**/load.spec.ts', '**/mobile.spec.ts'] },
    { name: 'e2e-mobile', use: { ...phone, ...supabase }, testMatch: ['**/mobile.spec.ts'] },
    { name: 'e2e-fast-4g', use: { ...desktop, ...supabase }, testMatch: ['**/load.spec.ts'] },
  ],
  webServer: [
    {
      command: `${build}cd apps/web && npx next start --hostname 127.0.0.1 --port ${MOCK_PORT}`,
      env: { DATA_MODE: 'mock', NEXT_TELEMETRY_DISABLED: '1' },
      url: `http://127.0.0.1:${MOCK_PORT}/api/snapshot`,
      reuseExistingServer: false,
      timeout: 300_000,
    },
    {
      // started after the first server, so it uses the build that one made
      command: `cd apps/web && npx next start --hostname 127.0.0.1 --port ${SUPABASE_PORT}`,
      env: { DATA_MODE: 'supabase', SUPABASE_URL: stack.apiUrl, SUPABASE_ANON_KEY: stack.anonKey, NEXT_TELEMETRY_DISABLED: '1' },
      url: `http://127.0.0.1:${SUPABASE_PORT}/api/share/config`,
      reuseExistingServer: false,
      timeout: 120_000,
      stderr: 'pipe',
    },
  ],
});
