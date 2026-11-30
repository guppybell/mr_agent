// Playwright end-to-end config for the Mr. Agent web app (BUILD-PLAN §7, stage 3).
// Two servers are started for the run (r20: the screens are tested against the mock, never real WhatsApp):
//   1. the in-memory mock API (mock/server.ts) on 127.0.0.1:4001, with a 5 s send delay so the
//      "sending in N s" countdown and its Cancel can be exercised;
//   2. the Next dev server on 3100, pointed at the mock with NEXT_PUBLIC_API_URL.
// baseURL is http://localhost:3100; the mock listens on 127.0.0.1, which localhost resolves to as well.
// One worker only: every test shares the mock's global state, reset with POST /__mock/reset beforeEach.
import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

// apps/web is an ES module package (package.json "type": "module"), so __dirname does not exist here:
// derive the app directory from import.meta.url instead (absolute, so webServer.cwd is unambiguous).
const HERE = fileURLToPath(new URL('.', import.meta.url));

const MOCK_PORT = 4001;
const WEB_PORT = 3100;

export default defineConfig({
  testDir: 'e2e',
  // The mock is a single global store, so tests never run in parallel.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: 'list',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    // The screens redirect to /sign-in when there is no token; each test signs in first (see helper).
    actionTimeout: 15_000,
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      // Mock API + Socket.IO live updates. The direct-run block reads MOCK_PORT and MOCK_SEND_DELAY_MS.
      command: 'node node_modules/tsx/dist/cli.mjs mock/server.ts',
      cwd: HERE,
      url: `http://127.0.0.1:${MOCK_PORT}/v1/health`,
      env: {
        MOCK_PORT: String(MOCK_PORT),
        MOCK_SEND_DELAY_MS: '5000',
      },
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      // Next dev server. A fresh dev build per run; the env is baked in at start.
      command: `node node_modules/next/dist/bin/next dev -p ${WEB_PORT}`,
      cwd: HERE,
      url: `http://localhost:${WEB_PORT}/sign-in`,
      env: {
        NEXT_PUBLIC_API_URL: `http://127.0.0.1:${MOCK_PORT}`,
      },
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
