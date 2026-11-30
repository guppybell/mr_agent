import { configDefaults, defineConfig } from 'vitest/config';

// Run test files in worker threads inside one process instead of separate child processes.
// On Windows, Cline workers run without a console window; every child process vitest started
// (the default "forks" pool) then opened its own visible console ("node (vitest N)").
// Also skip the build sessions' own worktrees under .claude/, and apps/web (it has its own
// vitest.config.ts with a browser-like environment: run it from apps/web).
export default defineConfig({
  test: { pool: 'threads', exclude: [...configDefaults.exclude, '.claude/**', 'apps/web/**'] },
});
