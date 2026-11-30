// Chaos drills: docker compose against a separate project (plan 13 item 2, S7-ops).
// CONTRACT (test/core.test.ts): every docker command the helpers run carries `-p mr-agent-chaos` and the
// `-f` of scripts/chaos/docker-compose.chaos.yml, whichever helper builds it. The shared stack (project
// mr-agent) is never touched. The runner is injectable so the tests run offline.
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const COMPOSE_PROJECT = 'mr-agent-chaos';
export const COMPOSE_FILE = 'scripts/chaos/docker-compose.chaos.yml';
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const CHAOS_SERVICES = ['postgres', 'redis'] as const;
export type ChaosService = (typeof CHAOS_SERVICES)[number];

/** Runs one command; returns its exit code (0 = ok). */
export type CommandRunner = (argv: readonly string[]) => number | Promise<number>;

export class ChaosGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChaosGuardError';
  }
}

const hasPair = (argv: readonly string[], flag: string, value: string): boolean =>
  argv.some((a, i) => a === flag && argv[i + 1] === value);

/** Throws unless `argv` is a docker command pinned to this project and this compose file. */
export function guardDocker(argv: readonly string[]): readonly string[] {
  const [cmd] = argv;
  if (cmd !== 'docker' && cmd !== 'docker-compose') throw new ChaosGuardError('docker command required');
  if (!hasPair(argv, '-p', COMPOSE_PROJECT)) throw new ChaosGuardError(`command must carry -p ${COMPOSE_PROJECT}`);
  if (!hasPair(argv, '-f', COMPOSE_FILE)) throw new ChaosGuardError(`command must carry -f ${COMPOSE_FILE}`);
  return [...argv];   // copy, never the caller's array
}

/** The base argv for every compose command (guard applied). Extra docker flags go before `compose`. */
export function composeArgv(...args: string[]): string[] {
  return [...guardDocker(['docker', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, ...args])];
}

export interface Compose {
  readonly project: string;
  readonly file: string;
  run(...args: string[]): number | Promise<number>;           // guarded compose subcommand
  up(): number | Promise<number>;
  down(): number | Promise<number>;                          // keeps the volumes
  stop(): number | Promise<number>;                          // stop all chaos services
  restart(service?: ChaosService): number | Promise<number>;
  kill(service: ChaosService): number | Promise<number>;     // kill a host (plan 13: kill a session host)
  /** Network cut for the stack: disconnect the chaos default network, then reconnect (or not). */
  networkCut(): number | Promise<number>;
  networkRestore(): number | Promise<number>;
}

export function createCompose(runner: CommandRunner): Compose {
  const run = (...args: string[]) => runner(composeArgv(...args));
  const network = (action: 'connect' | 'disconnect') => {
    run('stop');   // a cut means the chaos containers lose the network for a while
    return runner(guardDocker(['docker', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, 'network', action,
      `${COMPOSE_PROJECT}_default`]));
  };
  return {
    project: COMPOSE_PROJECT,
    file: COMPOSE_FILE,
    run,
    up: () => run('up', '-d'),
    down: () => run('down'),
    stop: () => run('stop'),
    restart: (service?: ChaosService) => (service ? run('restart', service) : run('restart')),
    kill: (service: ChaosService) => run('kill', service),
    networkCut: () => network('disconnect'),
    networkRestore: () => network('connect'),
  };
}

/** A runner that actually spawns the command, from the repo root so the relative -f resolves. */
export const spawnRunner = (root: string = REPO_ROOT): CommandRunner => (argv) => {
  const r = spawnSync(argv[0], argv.slice(1), { cwd: resolve(root), stdio: 'inherit' });
  return r.status ?? 1;
};
