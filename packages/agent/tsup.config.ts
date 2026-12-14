import { defineConfig } from 'tsup';

export default defineConfig({
  // hooks-config is its own entry: scripts/install-agent.sh --uninstall imports it to remove hooks.
  // history-worker is loaded by path from history-scanner (worker_threads).
  entry: ['src/index.ts', 'src/cli.ts', 'src/hooks-config.ts', 'src/history-worker.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  noExternal: ['@chq/shared', 'zod'],
  external: [
    'node-pty',
    'ws',
    'commander',
    'pino',
    'dockerode',
  ],
});
