// A stand-in for public Preprod and two browser wallets, for the browser test of
// real campaigns. The page, the pass-through API and the contract evaluation are
// the real ones. The chain is a small UTxO set in memory that starts now, with
// throwaway keys. Nothing leaves this machine.
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { CBOR, Redeemer, Transaction } from '@evolution-sdk/evolution';
import { ed25519 } from '@noble/curves/ed25519.js';
import { eval_phase_two_raw, initSync } from '../node_modules/@evolution-sdk/aiken-uplc/dist/web/aiken_uplc.js';
import { Shelf } from '../server/cache.ts';
import { proxy } from '../server/proxy.ts';
import { shelfStore } from '../server/stand-in.ts';
import { coinOutput, paramsSchema, set } from '../src/lib/cosponsor/builder.ts';
import { digest, encode, epochOf, reference } from '../src/lib/cosponsor/campaign.ts';
import { blake2b224 } from '../src/lib/crypto/blake.ts';
import { encodeBech32 } from '../src/lib/crypto/bech32.ts';
import { bytesToHex as hex, hexToBytes as bytes } from '../src/lib/crypto/hex.ts';

const port = Number(process.argv[2] ?? 4190);
const root = '.cloudflare/output/v1/workers/default/assets';
// Circles of the site itself, where there is one. Only the links.
const real = existsSync('src/settings.ts') ? (readFileSync('src/settings.ts', 'utf8').match(/https:\/\/[^'\s]+#preprod\/[\w-]+/g) ?? []) : [];
initSync({ module: readFileSync('node_modules/@evolution-sdk/aiken-uplc/dist/web/aiken_uplc_bg.wasm') });
const recorded = paramsSchema.parse(JSON.parse(readFileSync('cosponsor/evidence/preprod.json', 'utf8'))[0]);

let offset = 0;
const realNow = Date.now;
Date.now = () => realNow() + offset;
const slotNow = () => 86400 + Math.floor((Date.now() - 1655769600000) / 1000);
const params = () => ({ ...recorded, epoch_no: epochOf(slotNow()) });

const wallets = {};
let utxos = new Map(); // ref -> raw output
let txs = []; // { hash, cbor, policies }
const rewards = new Map(); // reward account hex -> lovelace
const spent = new Set();
const documents = new Map();
let upstreamDown = false;
// Real Eternl reports success for a transaction that then loses the race.
let loseNext = false;
// The service knows a new state before it knows the step that led there.
let historyLate = false;
// The addresses that the page asked for.
let asked = [];
// Visitors share answers here as they do on the real site.
const newShelf = () => new Shelf(shelfStore(0).store, `http://127.0.0.1:${port}`, () => {});
let shelf;
function reset() {
  shelf = newShelf();
  utxos = new Map();
  txs = [];
  rewards.clear();
  spent.clear();
  documents.clear();
  offset = 0;
  upstreamDown = false;
  loseNext = false;
  historyLate = false;
  asked = [];
  for (const [i, name] of ['eternl', 'lace'].entries()) {
    const secret = new Uint8Array(32).fill(i + 41);
    const pub = ed25519.getPublicKey(secret);
    const address = `00${hex(blake2b224(pub))}${'33'.repeat(28)}`;
    wallets[name] = { secret, pub, address };
    for (const [k, amount] of [2_000_000_000n, 1_500_000_000n, 10_000_000n].entries())
      utxos.set(`${digest(bytes(address))}#${k + i * 3}`, [bytes(address), amount]);
  }
}
reset();
const field = (out, i) => (out instanceof Map ? out.get(BigInt(i)) : out[i]);
const lovelaceOf = out => (Array.isArray(field(out, 1)) ? field(out, 1)[0] : field(out, 1));
const policyOf = out => (Array.isArray(field(out, 1)) ? [...field(out, 1)[1].keys()].map(hex) : []);
const inputsOf = body => (body.get(0n).value ?? body.get(0n)).map(([h, i]) => `${hex(h)}#${i}`);
const textAddress = raw =>
  encodeBech32('addr_test', raw);

function evaluate(cbor) {
  const body = CBOR.fromCBORBytes(Transaction.extractBodyBytes(bytes(cbor)));
  // An input may be the collateral as well. It is still one output.
  const refs = [...new Set([...inputsOf(body), ...inputsOf(new Map([[0n, body.get(13n)]]))])];
  const outs = refs.map(r => utxos.get(r));
  if (outs.some(x => !x)) return { error: { code: 3117, message: 'unknown inputs' } };
  try {
    const used = eval_phase_two_raw(
      bytes(cbor),
      refs.map(r => encode(reference(r))),
      outs.map(encode),
      encode(new Map([[2n, recorded.cost_models.PlutusV3.map(BigInt)]])),
      BigInt(recorded.max_tx_ex_steps),
      BigInt(recorded.max_tx_ex_mem),
      1655769600000n,
      86400n,
      1000,
    ).map(x => Redeemer.fromCBORBytes(x));
    const purpose = { cert: 'publish', reward: 'withdraw' };
    return {
      result: used.map(x => ({
        validator: { purpose: purpose[x.tag] ?? x.tag, index: Number(x.index) },
        budget: { memory: Number(x.exUnits.mem), cpu: Number(x.exUnits.steps) },
      })),
    };
  } catch (e) {
    return { error: { code: 3010, message: String(e).slice(0, 200) } };
  }
}
// What a node checks and this test needs: inputs, validity, balance, required
// signatures, scripts.
function submit(cbor) {
  const raw = bytes(cbor);
  const original = Transaction.extractBodyBytes(raw);
  const hash = digest(original);
  const body = CBOR.fromCBORBytes(original);
  const refs = inputsOf(body);
  if (refs.some(r => !utxos.has(r))) throw Error('BadInputsUTxO');
  const slot = BigInt(slotNow());
  if (body.has(3n) && slot >= body.get(3n)) throw Error('OutsideValidityIntervalUTxO');
  if (body.has(8n) && slot < body.get(8n)) throw Error('OutsideValidityIntervalUTxO');
  const result = evaluate(cbor);
  if (result.error) throw Error(result.error.message);
  const signatures = CBOR.fromCBORBytes(raw)[1].get(0n)?.value ?? [];
  const signed = new Set();
  for (const [pub, sig] of signatures) {
    if (!ed25519.verify(sig, bytes(hash), pub)) throw Error('InvalidWitnessesUTXOW');
    signed.add(hex(blake2b224(pub)));
  }
  const owners = [...refs, ...inputsOf(new Map([[0n, body.get(13n)]]))].map(r => field(utxos.get(r), 0));
  for (const a of owners) if (a[0] === 0 && !signed.has(hex(a.slice(1, 29)))) throw Error('MissingVKeyWitnessesUTXOW');
  const withdrawals = [...(body.get(5n) ?? [])].map(([a, n]) => [hex(a), n]);
  for (const [a, n] of withdrawals) if (rewards.get(a) !== n) throw Error('WithdrawalsNotInRewardsCERTS');
  const sum = list => list.reduce((a, b) => a + b, 0n);
  const outputs = body.get(1n);
  const registered = (body.get(4n)?.value ?? []).reduce((n, [kind, , coin]) => n + (kind === 7n ? coin : -coin), 0n);
  const deposit = body.has(20n) ? body.get(20n).value[0][0] : 0n;
  if (
    sum(refs.map(r => lovelaceOf(utxos.get(r)))) + sum(withdrawals.map(x => x[1])) !==
    sum(outputs.map(lovelaceOf)) + body.get(2n) + registered + deposit
  )
    throw Error('ValueNotConservedUTxO');
  // The same for tokens, but for the one that a campaign makes and burns.
  const held = new Map();
  const count = (list, sign) => { for (const o of list) for (const x of tokensOf(o)) held.set(x.policy_id + x.asset_name, (held.get(x.policy_id + x.asset_name) ?? 0n) + sign * BigInt(x.quantity)); };
  count(refs.map(r => utxos.get(r)), 1n);
  count(outputs, -1n);
  for (const [policy, names] of body.get(9n) ?? []) for (const [name, n] of names) held.set(hex(policy) + hex(name), (held.get(hex(policy) + hex(name)) ?? 0n) + n);
  if ([...held.values()].some(n => n)) throw Error('ValueNotConservedUTxO');
  for (const r of refs) {
    utxos.delete(r);
    spent.add(r);
  }
  for (const [i, out] of outputs.entries()) utxos.set(`${hash}#${i}`, out);
  for (const [a] of withdrawals) rewards.set(a, 0n);
  for (const [kind, credential] of body.get(4n)?.value ?? []) {
    if (kind === 7n) rewards.set(`f0${hex(credential[1])}`, 0n);
    if (kind === 8n) rewards.delete(`f0${hex(credential[1])}`);
  }
  const note = CBOR.fromCBORHex(cbor)[3];
  txs.push({ hash, cbor, labels: note instanceof Map ? [...note.keys()] : [], slot: Number(slot), policies: [...outputs.flatMap(policyOf), ...[...(body.get(9n) ?? new Map()).keys()].map(hex)] });
  return hash;
}
const tokensOf = o =>
  (Array.isArray(field(o, 1)) ? [...field(o, 1)[1]] : []).flatMap(([policy, names]) =>
    [...names].map(([name, n]) => ({ policy_id: hex(policy), asset_name: hex(name), quantity: String(n) })));
const extrasOf = o => ({ datum_hash: o instanceof Map && o.has(2n) ? '11'.repeat(32) : null, reference_script: o instanceof Map && o.has(3n) ? { hash: '22'.repeat(28) } : null });
const datumOf = o => { const d = o instanceof Map ? o.get(2n) : null; return d ? { bytes: hex(d[1].value) } : null; };
function koios(path, body) {
  if (path === 'tip')
    return [{ abs_slot: slotNow(), epoch_no: params().epoch_no, hash: '55'.repeat(32), block_height: 1000 + txs.length }];
  if (path === 'epoch_params?limit=1') return [params()];
  if (path === 'asset_utxos') {
    const asked = body._asset_list.map(([policy]) => policy);
    return [...utxos].filter(([, o]) => policyOf(o).some(p => asked.includes(p))).map(([ref, o]) => ({
      asset_list: policyOf(o).map(policy_id => ({ policy_id, quantity: '1' })), inline_datum: datumOf(o),
      tx_hash: ref.slice(0, 64), tx_index: Number(ref.slice(65)), address: textAddress(field(o, 0)),
      value: String(lovelaceOf(o)), is_spent: false,
    }));
  }
  if (path === 'account_info')
    return body._stake_addresses.flatMap(a => {
      const found = [...rewards].find(([raw]) => encodeBech32('stake_test', bytes(raw)) === a);
      return found ? [{ stake_address: a, status: 'registered', rewards_available: String(found[1]) }] : [];
    });
  if (path.startsWith('tx_by_metalabel?')) {
    const q = new URLSearchParams(path.split('?')[1]);
    const label = BigInt(q.get('_label'));
    const from = Number(q.get('offset') ?? 0);
    const since = Number(/^gte\.(\d+)$/.exec(q.get('absolute_slot') ?? '')?.[1] ?? 0);
    return txs.filter(t => t.labels.includes(label) && t.slot >= since).map(t => ({ tx_hash: t.hash, absolute_slot: t.slot })).reverse().slice(from, from + Number(q.get('limit')));
  }
  if (path.startsWith('asset_txs?')) {
    const q = new URLSearchParams(path.split('?')[1]);
    const all = txs.filter(t => t.policies.includes(q.get('_asset_policy'))).map(t => ({ tx_hash: t.hash })).reverse();
    return all.slice(historyLate ? 1 : 0).slice(Number(q.get('offset')));
  }
  if (path === 'tx_cbor') return txs.filter(t => body._tx_hashes.includes(t.hash)).map(t => ({ tx_hash: t.hash, cbor: t.cbor }));
  if (path === 'utxo_info')
    // It leaves out what it has never seen.
    return body._utxo_refs.filter(ref => utxos.has(ref) || spent.has(ref)).map(ref => {
      const o = utxos.get(ref);
      return { tx_hash: ref.slice(0, 64), tx_index: Number(ref.slice(65)), is_spent: spent.has(ref), address: o ? textAddress(field(o, 0)) : '',
        value: String(o ? lovelaceOf(o) : 0n), asset_list: o ? tokensOf(o) : [], ...extrasOf(o) };
    });
  if (path.startsWith('address_utxos?')) {
    const q = new URLSearchParams(path.split('?')[1]);
    asked.push(...body._addresses);
    return [...utxos].map(([ref, o]) => ({ tx_hash: ref.slice(0, 64), tx_index: Number(ref.slice(65)), address: textAddress(field(o, 0)), value: String(lovelaceOf(o)), datum_hash: extrasOf(o).datum_hash, is_spent: false }))
      .filter(x => body._addresses.includes(x.address)).slice(Number(q.get('offset'))).slice(0, 1000);
  }
  if (path === 'ogmios') return evaluate(body.params.transaction.cbor);
  throw Error(`Unexpected request ${path}`);
}
async function upstream(url, init) {
  if (upstreamDown) return new Response('down', { status: 503 });
  const u = new URL(url);
  // The first gateway fails, so the test also covers the next one.
  if (u.hostname === 'ipfs.filebase.io') return new Response('busy', { status: 429 });
  if (u.hostname === 'gateway.pinata.cloud') {
    const text = documents.get(u.pathname.slice(6));
    return text === undefined ? new Response('missing', { status: 404 }) : new Response(text);
  }
  if (u.hostname !== 'preprod.koios.rest') throw Error('Unexpected host');
  const data = koios(u.pathname.slice(8) + u.search, init.body && JSON.parse(init.body));
  return Response.json(data, { status: data.error ? 400 : 200 });
}
const own = name => [...utxos].filter(([, o]) => hex(field(o, 0)) === wallets[name].address);
const control = {
  reset,
  advance: ({ to }) => { offset += Number(to) - Date.now(); return Date.now(); },
  now: () => Date.now(),
  down: ({ value }) => { upstreamDown = value; },
  pin: ({ cid, text }) => { documents.set(cid, text); },
  // Outputs of a wallet that keeps its own ledger, such as cip30-test-wallet.
  add: ({ outputs }) => {
    for (const o of outputs) {
      const tokens = Object.fromEntries(Object.entries(o.assets ?? {}).map(([unit, n]) => [unit, BigInt(n)]));
      const [address, value] = coinOutput({ address: o.addressHex, amount: BigInt(o.lovelace), tokens });
      const extra = [...(o.datumHash ? [[2n, [0n, bytes(o.datumHash)]]] : []), ...(o.scriptRef ? [[3n, { _tag: 'Tag', tag: 24, value: bytes(o.scriptRef) }]] : [])];
      utxos.set(`${o.txId}#${o.index}`, extra.length ? new Map([[0n, address], [1n, value], ...extra]) : [address, value]);
    }
  },
  asked: () => [...new Set(asked)],
  // The ledger returns the deposit of the submitted action.
  credit: ({ id }) => { rewards.set(`f0${id}`, BigInt(recorded.gov_action_deposit)); },
  utxos: ({ name }) => own(name).filter(([ref]) => !wallets[name].hides?.includes(ref)).map(([ref, o]) => hex(encode([reference(ref), o]))),
  address: ({ name }) => wallets[name].address,
  balance: ({ name }) => String(own(name).reduce((n, [, o]) => n + lovelaceOf(o), 0n)),
  sign: ({ name, tx }) => {
    const { secret, pub } = wallets[name];
    const hash = digest(Transaction.extractBodyBytes(bytes(tx)));
    return hex(encode(new Map([[0n, set([[pub, ed25519.sign(bytes(hash), secret)]])]])));
  },
  // An output that a wallet offers and the chain doesn't have.
  drop: ({ ref }) => { utxos.delete(ref); },
  // One output with everything, as after the faucet. And a wallet that shows
  // something else than it has: `hides` leaves outputs out of its list.
  single: ({ name, amount }) => {
    for (const [ref] of own(name)) utxos.delete(ref);
    // The transaction of a faucet, so that its hash can be checked.
    const out = [bytes(wallets[name].address), BigInt(amount)];
    const body = new Map([[0n, set([reference(`${'fa'.repeat(32)}#0`)])], [1n, [out]], [2n, 170000n]]);
    const hash = digest(encode(body));
    txs.push({ hash, cbor: hex(encode([body, new Map(), true, null])), labels: [], slot: slotNow(), policies: [] });
    utxos.set(`${hash}#0`, out);
    return `${hash}#0`;
  },
  hides: ({ name, refs }) => { wallets[name].hides = refs; },
  lose: () => { loseNext = true; },
  late: ({ value }) => { historyLate = value; },
  // What visitors share is gone, as after a few minutes.
  forget: () => { shelf = newShelf(); },
  // The last transaction of a campaign no longer is what its hash says.
  spoil: ({ title }) => {
    const { policies } = txs.find(t => t.cbor.includes(Buffer.from(title).toString('hex')));
    const last = txs.findLast(t => t.policies.includes(policies[0]));
    const other = last.cbor.slice(40, 42) === '00' ? '01' : '00';
    last.cbor = last.cbor.slice(0, 40) + other + last.cbor.slice(42);
    shelf = newShelf();
    return policies[0];
  },
  submit: ({ tx }) => {
    if (!loseNext) return submit(tx);
    loseNext = false;
    return digest(Transaction.extractBodyBytes(bytes(tx)));
  },
};
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.zip': 'application/zip', '.png': 'image/png', '.txt': 'text/plain' };
createServer(async (req, res) => {
  const chunks = [];
  for await (const x of req) chunks.push(x);
  const body = Buffer.concat(chunks);
  const url = `http://127.0.0.1:${port}${req.url}`;
  let answer;
  try {
    if (req.url === '/api/preprod')
      answer = await proxy(
        new Request(url, { method: req.method, headers: req.headers, body: body.length ? body : undefined }),
        { CARDANO_NETWORK: 'preprod', COSPONSOR_PILOT: 'rehearsal' },
        undefined,
        upstream,
        shelf,
      );
    else if (req.url.startsWith('/fake/')) {
      const name = req.url.slice(6);
      try {
        answer = Response.json({ value: control[name](body.length ? JSON.parse(body) : {}) ?? null });
      } catch (e) {
        answer = Response.json({ error: e.message });
      }
    } else {
      const file = join(root, normalize(new URL(url).pathname));
      const found = existsSync(file) && extname(file) ? file : join(root, 'index.html');
      if (!existsSync(found)) throw Error('Only the chain and the API run here. There is no page in this folder.');
      // The circles in the settings are on the real chain and not on this one.
      let data = readFileSync(found);
      if (/index-[^/]*\.js$/.test(found)) data = real.reduce((text, link) => text.replaceAll(link, ''), data.toString());
      answer = new Response(data, { headers: { 'content-type': types[extname(found)] ?? 'text/plain' } });
    }
  } catch (e) {
    answer = new Response(String(e), { status: 500 });
  }
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
}).listen(port, '127.0.0.1', () => console.log(`Fake Preprod on http://127.0.0.1:${port}`));
