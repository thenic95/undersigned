// Campaigns that live through a change of era, on a throwaway local ledger.
// They open in Conway. Then the network moves to Dijkstra, and this tool has to
// finish them: pledge, submit, collect, repay, refund and close.
//
//   NODE12=/path/to/cardano-node-12/bin [OLD=/path/to/0.2.0/checkout] \
//     npm run test:cosponsor:era
//
// Kupo and Ogmios are not used: their pinned versions do not know the new era.
import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { CBOR } from '@evolution-sdk/evolution';
import { z } from 'zod';
import { buildAt, set } from '../../src/lib/cosponsor/builder.ts';
import {
  RESERVE, VERSION, digest, encode, instantiate, keyOf, locked, minimumPledge, readDatum, reference, snapshotSchema,
} from '../../src/lib/cosponsor/campaign.ts';
import { ending, event, historyView, newNonce, reconcile } from '../../src/lib/cosponsor/chain.ts';
import { encodeBech32 } from '../../src/lib/crypto/bech32.ts';
import { bytesToHex as hex, hexToBytes as bytes } from '../../src/lib/crypto/hex.ts';

const bin = process.env.NODE12;
assert(bin && existsSync(join(bin, 'cardano-node')), 'Set NODE12 to the bin folder of cardano-node 12.');
const old = process.env.OLD ? await import(pathToFileURL(resolve(process.env.OLD)).href) : null;
const slotMs = 100;
const epochSlots = 300;
const FORK = 3;
const validity = 60;
const dir = mkdtempSync(join(tmpdir(), 'era-'));
const env = {
  PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, LANG: 'en_US.UTF-8',
  CARDANO_CLI: join(bin, 'cardano-cli'), CARDANO_NODE: join(bin, 'cardano-node'),
  CARDANO_NODE_SOCKET_PATH: join(dir, 'node.socket'), CARDANO_NODE_NETWORK_ID: '42',
};
const run = (name, ...args) =>
  execFileSync(join(bin, name), args, { cwd: dir, env, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const query = (...a) => JSON.parse(run('cardano-cli', 'latest', 'query', ...a, '--testnet-magic', '42'));
const read = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));
const write = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data));

run('cardano-testnet', 'create-env', '--num-pool-nodes', '1', '--epoch-length', String(epochSlots),
  '--slot-length', String(slotMs / 1000), '--active-slots-coeff', '0.2', '--testnet-magic', '42', '--output', join(dir, 'local'));
const config = read('local/configuration.yaml');
const shelley = read('local/shelley-genesis.json');
const byron = read('local/byron-genesis.json');
const conway = read('local/conway-genesis.json');
const start = Math.ceil(Date.now() / 1000) + 5;
shelley.systemStart = new Date(start * 1000).toISOString().replace('.000Z', 'Z');
byron.startTime = start;
Object.assign(shelley.protocolParams, { protocolVersion: { major: 11, minor: 0 }, minFeeA: 44, minFeeB: 155381, keyDeposit: 2_000_000 });
Object.assign(conway, { govActionDeposit: 1_000_000_000, govActionLifetime: 2 });
config.Configuration.Testing = { ...config.Configuration.Testing, TestDijkstraHardForkAtEpoch: FORK };
write('local/shelley-genesis.json', shelley);
write('local/byron-genesis.json', byron);
write('local/conway-genesis.json', conway);
config.Configuration.Protocol.ByronGenesisHash = run('cardano-cli', 'byron', 'genesis', 'print-genesis-hash', '--genesis-json', 'local/byron-genesis.json');
for (const key of ['Shelley', 'Conway'])
  config.Configuration.Protocol[`${key}GenesisHash`] = digest(readFileSync(join(dir, `local/${key.toLowerCase()}-genesis.json`)));
write('local/configuration.yaml', config);
const log = openSync(join(dir, 'node.log'), 'w');
const node = spawn(join(bin, 'cardano-node'), [
  'run', '--config', 'configuration.yaml', '--topology', 'node-data/node1/topology.json', '--database-path', 'db',
  '--socket-path', env.CARDANO_NODE_SOCKET_PATH, '--host-addr', '127.0.0.1',
  '--port', readFileSync(join(dir, 'local/node-data/node1/port'), 'utf8').trim(),
  '--shelley-kes-key', 'pools-keys/pool1/kes.skey', '--shelley-vrf-key', 'pools-keys/pool1/vrf.skey',
  '--shelley-operational-certificate', 'pools-keys/pool1/opcert.cert',
], { env, cwd: join(dir, 'local'), stdio: ['ignore', log, log] });
process.once('exit', () => { node.kill('SIGTERM'); if (!process.env.KEEP) rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(1));

async function until(fn, seconds = 40) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (node.exitCode !== null) throw Error(`node stopped: ${readFileSync(join(dir, 'node.log'), 'utf8').slice(-1500)}`);
    const v = await fn();
    if (v) return v;
    await wait(200);
  }
  throw Error(`Timed out: ${fn}`);
}
const clock = slot => start * 1000 + slot * slotMs;
const reach = slot => until(() => query('tip').slot >= slot, 200);
await until(() => existsSync(env.CARDANO_NODE_SOCKET_PATH) && Date.now() > start * 1000 + 1500 && query('tip').block > 0);
const pp = query('protocol-parameters');
const params = {
  epoch_no: 0, gov_action_deposit: String(pp.govActionDeposit), gov_action_lifetime: pp.govActionLifetime,
  key_deposit: String(pp.stakeAddressDeposit), min_fee_a: pp.txFeePerByte, min_fee_b: pp.txFeeFixed, max_tx_size: pp.maxTxSize,
  coins_per_utxo_size: String(pp.utxoCostPerByte), price_mem: pp.executionUnitPrices.priceMemory,
  price_step: pp.executionUnitPrices.priceSteps, collateral_percent: pp.collateralPercentage,
  max_tx_ex_mem: pp.maxTxExecutionUnits.memory, max_tx_ex_steps: pp.maxTxExecutionUnits.steps, cost_models: { PlutusV3: pp.costModels.PlutusV3 },
};
// Wallets hand over what they always did, also after the change of era.
function relay(unsigned, i, id) {
  write('tx.json', { type: 'Tx ConwayEra', description: '', cborHex: unsigned });
  run('cardano-cli', 'latest', 'transaction', 'sign', '--tx-file', 'tx.json', '--signing-key-file', `local/utxo-keys/utxo${i}/utxo.skey`, '--testnet-magic', '42', '--out-file', 'signed.json');
  run('cardano-cli', 'latest', 'transaction', 'submit', '--tx-file', 'signed.json', '--testnet-magic', '42');
  return until(() => query('utxo', '--tx-in', `${id}#0`)[`${id}#0`]).then(out => ({ out, signed: read('signed.json').cborHex }));
}
const wallets = [];
{
  const outputs = [];
  let seed;
  const count = 4;
  for (let i = 1; i <= count; i++) {
    const root = `local/utxo-keys/utxo${i}`;
    if (!existsSync(join(dir, root, 'utxo.vkey'))) {
      mkdirSync(join(dir, root), { recursive: true });
      run('cardano-cli', 'address', 'key-gen', '--verification-key-file', `${root}/utxo.vkey`, '--signing-key-file', `${root}/utxo.skey`);
    }
    const hash = run('cardano-cli', 'address', 'key-hash', '--payment-verification-key-file', `${root}/utxo.vkey`);
    const address = `00${hash}${hash}`;
    const amount = 10_000_000_000n;
    if (i === 1) seed = Object.entries(query('utxo', '--address', encodeBech32('addr_test', bytes(`60${hash}`))))[0];
    outputs.push([bytes(address), amount], [bytes(address), 10_000_000n]);
    wallets.push({ funds: { address, amount }, collateral: { address, amount: 10_000_000n }, change: address });
  }
  outputs.push([bytes(wallets[0].change), BigInt(seed[1].value.lovelace) - outputs.reduce((a, o) => a + o[1], 0n) - 1_000_000n]);
  const body = new Map([[0n, set([reference(seed[0])])], [1n, outputs], [2n, 1_000_000n]]);
  const id = digest(encode(body));
  await relay(hex(encode([body, new Map(), true, null])), 1, id);
  wallets.forEach((w, i) => { w.funds.ref = `${id}#${2 * i}`; w.collateral.ref = `${id}#${2 * i + 1}`; });
}
const local = s => instantiate(snapshotSchema.extend({ network: z.literal('local'), magic: z.literal(42), epoch: z.number().int().nonnegative() }).parse(s));
const url = 'ipfs://bafkreidgbez3gpkh3ybzs4pwiecbpu2zn4ofaymeeys2akp42zgn4wzcc4';
const eraOf = () => query('tip').era;
const record = [];
function campaign(name, cutoffEpoch, version = VERSION) {
  const { epoch } = query('tip');
  const cutoffSlot = cutoffEpoch * epochSlots;
  const s = {
    version, network: 'local', magic: 42, action: 'InfoAction', draft: 'era-change', seed: wallets[0].funds.ref, epoch, lifetime: params.gov_action_lifetime,
    cutoffSlot, cutoffMs: clock(cutoffSlot), earliestReturnMs: clock((epoch + params.gov_action_lifetime + 2) * epochSlots),
    target: params.gov_action_deposit, minimum: String(minimumPledge(params.gov_action_deposit)), reserve: String(RESERVE),
    anchorUrl: url, anchorHash: 'ab'.repeat(32), nonce: newNonce(), ...(version === VERSION ? { opener: wallets[0].change } : {}),
  };
  return { name, c: local(s), older: version === VERSION ? null : old.instantiate(s), events: [], steps: [] };
}
// In a block the marker for a valid transaction moved to the end.
const inBlock = raw => { const [body, witness, valid, note] = CBOR.fromCBORHex(raw); return hex(encode([body, witness, note, valid])); };
async function send(p, action, i = 0, rewards = 0n) {
  const { slot, epoch } = query('tip');
  const w = wallets[i];
  const ctx = { params: { ...params, epoch_no: epoch }, slot, current: p.current, registered: !!p.current, rewards };
  const before = eraOf();
  // Version 0.2.0 campaigns were opened by the program of that time.
  const make = p.older && before === 'Conway' ? old.buildAt : buildAt;
  const tx = make(p.older && before === 'Conway' ? p.older : p.c, ctx, w, action, clock(slot), undefined, validity);
  const { out, signed } = await relay(tx.unsigned, i + 1, tx.txId);
  const era = eraOf();
  assert.equal(before, era, 'The era changed during this step. Run it again.');
  p.steps.push({ step: action.kind, era, hash: tx.txId, fee: Number(tx.fee), singleOutput: w.collateral.ref === w.funds.ref });
  console.log(`${p.name.padEnd(28)} ${era.padEnd(9)} ${action.kind}`);
  w.funds = { ...w.funds, ref: `${tx.txId}#${action.kind === 'close' ? 1 : 1 + tx.payouts.length}`, amount: tx.changeAmount };
  for (const raw of era === 'Dijkstra' ? [signed, inBlock(signed)] : [signed]) {
    if (action.kind === 'close') { assert.equal(ending(p.c, tx.txId, raw).returned, String(out.value.lovelace)); continue; }
    assert.deepEqual(event(p.c, tx.txId, raw).state, tx.next);
  }
  if (action.kind === 'close') {
    assert.equal(out.address, encodeBech32('addr_test', bytes(wallets[0].change)));
    assert.deepEqual(query('stake-address-info', '--address', p.c.reward), []);
    return tx;
  }
  p.events.push(event(p.c, tx.txId, signed));
  assert.equal(BigInt(out.value.lovelace), locked(p.c.s, tx.next));
  p.current = { ref: `${tx.txId}#0`, state: readDatum(bytes(out.inlineDatumRaw), p.c.s) };
  for (const [n, x] of tx.payouts.entries())
    assert.equal(BigInt(query('utxo', '--tx-in', `${tx.txId}#${n + 1}`)[`${tx.txId}#${n + 1}`].value.lovelace), x.amount + x.topUp);
  return tx;
}
const pledge = (i, n, name) => ({ kind: 'pledge', credit: { address: wallets[i].change, amount: n * 1_000_000n }, ...(name ? { name } : {}) });
const key = i => keyOf(wallets[i].change);
const balance = p => BigInt(query('stake-address-info', '--address', p.c.reward)[0]?.rewardAccountBalance ?? 0);
async function finish(p) {
  await until(() => balance(p) > 0n && clock(query('tip').slot) >= p.c.s.earliestReturnMs, 200);
  await send(p, { kind: 'collect-return' }, 2, balance(p));
  await send(p, { kind: 'claim', keys: [key(1)] }, 1);
  await send(p, { kind: 'claim', keys: [key(2)] }, 3);
  if (!p.older) await send(p, { kind: 'close' }, 3);
}
function settled(p, expected) {
  const view = historyView(reconcile(p.c, p.events, p.current.ref));
  const sum = f => view.flatMap(e => e[f]).reduce((a, r) => a + BigInt(r.amount), 0n);
  assert.equal(sum('credited'), expected);
  assert.equal(sum('paid'), expected);
  record.push({ campaign: p.name, contract: p.c.s.version, id: p.c.id, repaid: String(expected), steps: p.steps });
}

console.log(run('cardano-node', '--version').split('\n')[0], '· change of era at epoch', FORK);
await reach(epochSlots);
assert.equal(eraOf(), 'Conway');
// The ledger holds the deposit while the era changes.
const held = campaign('deposit held', FORK);
await send(held, { kind: 'create' });
await send(held, pledge(1, 400n), 1);
await send(held, pledge(2, 600n), 2);
await send(held, { kind: 'submit' }, 3);
let live;
if (old) {
  live = campaign('deposit held, version 0.2.0', FORK, '0.2.0');
  await send(live, { kind: 'create' });
  await send(live, pledge(1, 400n), 1);
  await send(live, pledge(2, 600n), 2);
  await send(live, { kind: 'submit' }, 3);
}
// From here on everyone has a single output, as after the faucet. It pays and is
// the collateral at once, before the change and after it.
for (const w of wallets) Object.defineProperty(w, 'collateral', { get: () => w.funds });
await reach(2 * epochSlots);
// Half funded while the era changes, and one that will miss its deadline.
const half = campaign('half funded', 5);
await send(half, { kind: 'create' });
await send(half, pledge(1, 400n), 1);
const missed = campaign('missed the deadline', FORK + 1);
await send(missed, { kind: 'create' });
await send(missed, pledge(1, 130n, 'Anna Lee'), 1);
await reach(FORK * epochSlots + 5);
await until(() => eraOf() === 'Dijkstra');
const after = query('protocol-parameters');
console.log('Now in', eraOf(), 'protocol', after.protocolVersion.major);
assert.deepEqual(after.costModels.PlutusV3, pp.costModels.PlutusV3, 'The cost model changed with the era.');
await send(half, pledge(2, 600n, 'Bea'), 2);
await send(half, { kind: 'submit' }, 3);
const fresh = campaign('opened after the change', 5);
await send(fresh, { kind: 'create' });
await send(fresh, pledge(3, 130n), 3);
await finish(held);
if (live) await finish(live);
await reach(missed.c.s.cutoffSlot + 2);
await send(missed, { kind: 'refund', keys: [key(1)] }, 2);
await send(missed, { kind: 'close' }, 3);
await reach(fresh.c.s.cutoffSlot + 2);
await send(fresh, { kind: 'refund', keys: [key(3)] }, 1);
await send(fresh, { kind: 'close' }, 2);
await finish(half);
settled(held, 1_000_000_000n);
if (live) settled(live, 1_000_000_000n);
settled(missed, 130_000_000n);
settled(fresh, 130_000_000n);
settled(half, 1_000_000_000n);

// How a block of the new era really stores the last transaction.
const last = half.steps.at(-1);
const layout = [];
for (const folder of ['volatile', 'immutable']) {
  const at = join(dir, 'local/db', folder);
  for (const f of existsSync(at) ? readdirSync(at) : []) {
    const data = readFileSync(join(at, f));
    const body = Buffer.from(read('signed.json').cborHex, 'hex');
    // Everything between the array header and the marker: body and witnesses.
    const core = body.subarray(1, -2);
    const found = data.indexOf(core);
    if (found > 0) layout.push(data.subarray(found + core.length, found + core.length + 2).toString('hex'));
  }
}
console.log('Bytes after the witnesses in the block:', layout, '(f6f5 = note, then valid)');
mkdirSync('cosponsor/artifacts', { recursive: true });
writeFileSync('cosponsor/artifacts/era-change.json', `${JSON.stringify({
  scope: 'A throwaway local ledger that changes from Conway to Dijkstra. No public network.',
  node: run('cardano-node', '--version').split('\n')[0], fork: FORK, protocol: [pp.protocolVersion, after.protocolVersion],
  inBlock: layout, lastTransaction: last.hash, campaigns: record,
}, null, 2)}\n`);
const kinds = [...new Set(record.flatMap(x => x.steps).filter(x => x.singleOutput && x.era === 'Dijkstra').map(x => x.step))].sort();
assert.deepEqual(kinds, ['claim', 'close', 'collect-return', 'create', 'pledge', 'refund', 'submit']);
console.log('One output was input and collateral at once in every kind of step after the change.');
console.log(`${record.length} campaigns finished across the change of era.`);
process.exit(0);
