// The recorded answers of public Preprod nodes belong to the transactions that the
// builder makes. If it makes others, or reads other parameters, this fails.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('still makes the transactions that public nodes have evaluated', { timeout: 120_000 }, () => {
  const recorded = JSON.parse(readFileSync('cosponsor/evidence/preprod-evaluation.json', 'utf8'));
  expect(recorded.results.map((x: { kind: string }) => x.kind)).toEqual(['create', 'pledge', 'submit', 'collect-return', 'claim', 'refund', 'close']);
  // The same as npm run cosponsor:preprod-evaluation -- --replay. It asks nobody.
  const run = spawnSync(process.execPath, ['scripts/bundle.mjs', 'scripts/cosponsor/preprod-evaluation.mjs', '--replay'], { encoding: 'utf8', timeout: 100_000 });
  expect(run.stdout + run.stderr).toContain('Local phase-two execution matched the public measurements, transaction IDs and fees.');
  expect(run.status).toBe(0);
});
