import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { bodyOf, isNamed } from './genuine';
import { transaction } from './stand-in';

// Real ones from public Preprod.
const recorded = JSON.stringify(JSON.parse(readFileSync('src/lib/cosponsor/__tests__/preprod-0.2.0.json', 'utf8')));
const real = [...recorded.matchAll(/"tx_hash":"([0-9a-f]{64})","cbor":"([0-9a-f]+)"/g)].map(([, hash, cbor]) => ({ hash, cbor }));
const item = (body: string, more = 'a0f5f6') => bodyOf(`84${body}${more}`);
const hex = (x: Uint8Array | null) => x && Buffer.from(x).toString('hex');
describe('a transaction and its hash', () => {
  it('belong together for every recorded one, and not after a change of one digit', () => {
    expect(real.length).toBeGreaterThan(5);
    for (const { hash, cbor } of real) {
      expect(isNamed(bodyOf(cbor), hash), hash).toBe(true);
      const at = 60;
      const changed = cbor.slice(0, at) + (cbor[at] === '0' ? '1' : '0') + cbor.slice(at + 1);
      expect(isNamed(bodyOf(changed), hash), hash).toBe(false);
      expect(isNamed(bodyOf(cbor.slice(0, 200)), hash)).toBe(false);
    }
  });
  it('are read in every width the ledger accepts', () => {
    for (const body of [
      'a0', 'a10001', 'bf0001ff', 'a100820102', 'a1009f0102ff', 'a100d9010281 01', 'a1005f4101 420203ff', 'a1007f6161ff', 'a100fb3ff0000000000000', 'a100f820',
      // 8 bytes for a length of one, and for a tag.
      'bb0000000000000001 00 9b0000000000000001 01', 'a100db0000000000000102 80', 'a1001bffffffffffffffff', 'a100c25b0000000000000001 05', 'a10083bf0102ff9fff80',
    ].map(x => x.replaceAll(' ', '')))
      expect(hex(item(body)), body).toBe(body);
    // The list around it in other widths.
    for (const head of ['9804', '990004', '9b0000000000000004']) expect(hex(bodyOf(`${head}a10001a0f5f6`)), head).toBe('a10001');
    expect(hex(bodyOf('9fa10001a0f5f6ff'))).toBe('a10001');
  });
  it('are refused when the reading runs over the end or in circles', () => {
    for (const bad of ['', '8', 'zz', 'a0', '84', '84a1', '84a100', '845b7fffffffffffffff00', '845bffffffffffffffff00', '84ff', '841c', '841f', `84${'81'.repeat(5000)}`, `84${'9f'.repeat(5000)}`, `849bffffffffffffffff${'00'.repeat(50)}`])
      expect(bodyOf(bad), bad.slice(0, 40)).toBeNull();
  });
  it('take a few milliseconds for as much as one start of the Worker checks', () => {
    const hash = transaction(1, 12_000);
    const cbor = `84a200190001015 92ee0${'ab'.repeat(12_000)}a0f5f6`.replace(' ', '');
    for (let i = 0; i < 20; i++) expect(isNamed(bodyOf(cbor), hash)).toBe(true);
    const started = performance.now();
    for (let i = 0; i < 3; i++) isNamed(bodyOf(cbor), hash);
    const took = performance.now() - started;
    console.info(`Three of 12 KB: ${took.toFixed(1)} ms`);
    expect(took).toBeLessThan(200);
  });
});
