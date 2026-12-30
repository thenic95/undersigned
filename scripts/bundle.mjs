// Runs a script together with the TypeScript it imports:
//   node scripts/bundle.mjs <file> [arguments]
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { build } from 'esbuild';

const [entry, ...rest] = process.argv.slice(2);
const outfile = `node_modules/.cache/${basename(entry)}`;
await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  logLevel: 'warning',
});
process.exitCode = spawnSync(process.execPath, [outfile, ...rest], { stdio: 'inherit' }).status ?? 1;
