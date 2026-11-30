// Vitest config for the web app. The check runs vitest from the repo root with --config, so `root`
// stays the cwd (test paths such as apps/web/test/x keep working) and only environments live here.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: process.cwd(),
  esbuild: {
    // tsconfig.json has jsx: "preserve" for Next; override it or every .tsx file fails to parse.
    jsx: 'automatic',
    tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
  },
  test: {
    include: ['**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', '**/.next/**'],
    environment: 'node',
    server: { deps: { inline: [/@mr-agent\//] } },
  },
});
