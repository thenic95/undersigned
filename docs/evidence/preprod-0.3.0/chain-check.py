"""Check the 0.3.0 campaigns from the public chain alone. Uses none of the app's code.
python3 chain-check.py campaign-d.link campaign-e.link campaign-f.link"""
import base64, hashlib, json, sys, urllib.request
K = 'https://preprod.koios.rest/api/v1/'
def api(p, b=None):
    r = urllib.request.Request(K + p, json.dumps(b).encode() if b else None, {'content-type': 'application/json', 'user-agent': 'check'})
    return json.load(urllib.request.urlopen(r, timeout=60))
ada = lambda n: f'{n / 1e6:,.6f}'.rstrip('0').rstrip('.')
for path in sys.argv[1:]:
    raw = open(path).read().strip().split('/')[-1].split('.')[0]
    s = json.loads(base64.urlsafe_b64decode(raw + '=' * (-len(raw) % 4)))['s']
    seed, opener = s['seed'].split('#')[0], s['opener'][2:58]
    # The token of the campaign is minted by the transaction that spends the seed.
    used = [t['tx_hash'] for t in api('credential_txs', {'_payment_credentials': [opener]})]
    def info(h): return api('tx_info', {'_tx_hashes': h, '_inputs': True, '_assets': True, '_withdrawals': True, '_certs': True, '_governance': True, '_scripts': True, '_metadata': True})
    make = [t for i in range(0, len(used), 10) for t in info(used[i:i + 10]) if any(f"{x['tx_hash']}#{x['tx_index']}" == s['seed'] for x in t['inputs']) and t['assets_minted']]
    assert len(make) == 1
    policy = make[0]['assets_minted'][0]['policy_id']
    txs = [t['tx_hash'] for t in api(f'asset_txs?_asset_policy={policy}&_asset_name=&_history=true')][::-1]
    all_ = {t['tx_hash']: t for i in range(0, len(txs), 10) for t in info(txs[i:i + 10])}
    pool = lambda t, k: sum(int(x['value']) for x in t[k] if any(a['policy_id'] == policy for a in x.get('asset_list') or []))
    print(f'\n{path}  contract {s["version"]}  campaign {policy}')
    given, back = {}, {}
    for h in sorted(txs, key=lambda h: all_[h]['block_height']):
        t = all_[h]; a, b = pool(t, 'inputs'), pool(t, 'outputs')
        who = {x['payment_addr']['cred'] for x in t['inputs']} - {policy}
        assert all(c.get('valid_contract', True) for c in t.get('plutus_contracts') or [])
        kind = 'open' if not a else 'close' if not b else 'submit' if t.get('proposal_procedures') else 'pledge' if b > a else 'repay'
        if kind == 'pledge':
            k, = who; given[k] = given.get(k, 0) + b - a
        if kind == 'repay':
            o = t['outputs'][1] if pool({'o': t['outputs'][:1]}, 'o') else t['outputs'][0]
            k = o['payment_addr']['cred']; back[k] = back.get(k, 0) + int(o['value']); assert int(o['value']) == a - b
        if kind == 'close':
            o = t['outputs'][0]; assert o['payment_addr']['cred'] == opener and int(o['value']) == a, 'reserve'
            assert t['assets_minted'][0]['quantity'] == '-1'
        print(f"  {kind:7} {h} block {t['block_height']} inputs {len(t['inputs'])} pool {ada(a)} -> {ada(b)} fee {ada(int(t['fee']))}" + (f"  metadata {json.dumps(t['metadata'], ensure_ascii=False)}" if t.get('metadata') else ''))
        for p in t.get('proposal_procedures') or []:
            assert p['type'] == 'InfoAction' and p['deposit'] == s['target'] and p['meta_url'] == s['anchorUrl'] and p['meta_hash'] == s['anchorHash']
            print('          Info Action, deposit, address and hash of the document match the link')
    print('  pledged', ada(sum(given.values())), 'by', len(given), '| repaid', ada(sum(back.values())), '| exact:', back == given if back else 'deposit held by the ledger')
