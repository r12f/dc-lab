import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { builtinCatalogPlugin } from './scripts/builtin-catalog.mjs';

function runGit(args: string[]): string {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

const appVersion = process.env.APP_VERSION?.trim() || runGit(['describe', '--tags', '--always']) || 'dev';
const appCommit = process.env.APP_COMMIT?.trim() || runGit(['rev-parse', '--short', 'HEAD']);

export default defineConfig({
  base: './',
  plugins: [react(), builtinCatalogPlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_COMMIT__: JSON.stringify(appCommit),
  },
  // Listen on IPv4 and IPv6 so both http://localhost:5199 and http://127.0.0.1:5199 work.
  server: { host: true, port: 5199, strictPort: true },
  test: { environment: 'node', setupFiles: ['./src/test-setup.ts'] },
} as never);
