#!/usr/bin/env python3
"""Remove one rule of the contract at a time, in a copy, and require that the
attack suite notices. Run: npm run test:cosponsor:rules, optionally with the names of single rules."""
import os, re, shutil, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
root = os.getcwd()
src = open('cosponsor/validators/campaign.ak').read()
RULES = {
    'opener key length': ('  expect length(cfg.opener_key) == 28\n', ''),
    'opener stake length': ('  expect cfg.opener_stake == #"" || length(cfg.opener_stake) == 28\n', ''),
    'nobody is owed': ('  expect old.credits == []\n', ''),
    'closed, or empty after the cutoff': ('  expect old.stage == Closed || old.stage == Funding && from(tx, cfg.cutoff)\n', ''),
    'cutoff for empty campaigns': ('old.stage == Funding && from(tx, cfg.cutoff)', 'old.stage == Funding'),
    'exact burn': ('  expect tx.mint == assets.from_asset(id, #"", -1)\n', ''),
    'no proposal while closing': ('  expect tx.mint == assets.from_asset(id, #"", -1)\n  expect tx.proposal_procedures == []\n', '  expect tx.mint == assets.from_asset(id, #"", -1)\n'),
    'only the own account unregisters': ('  expect credential == Script(id)\n  // The ledger', '  expect credential == credential\n  // The ledger'),
    'only the own account pays in': ('        expect account == Script(id)\n        balance\n', '        expect account == account\n        balance\n'),
    'late balance goes to the opener': ('old.excess + late', 'old.excess'),
    'excess goes to the opener': ('cfg.reserve + old.excess + late', 'cfg.reserve + late'),
    'nothing stays at the script': ('  expect transaction.find_script_outputs(tx.outputs, id) == []\n', ''),
    'opener address': ('    o.address == opener,\n', ''),
    'plain ADA': ('    o.value == assets.from_lovelace(coin),\n', ''),
    'no datum': ('    o.datum == NoDatum,\n', ''),
    'no reference script': ('    o.reference_script == None,\n  }', '  }'),
    'burn needs the state': ('      spends_state(tx, id)\n    } else', '      True\n    } else'),
    'registration needs the mint': ('tx.mint == assets.from_asset(id, #"", 1)\n    Unreg', 'True\n    Unreg'),
    'unregistration needs the burn': ('tx.mint == assets.from_asset(id, #"", -1)\n    _ ->', 'True\n    _ ->'),
    'no other certificate': ('    _ -> False\n  }\n}\n\nvalidator', '    _ -> True\n  }\n}\n\nvalidator'),
}
def run(item):
    name, (a, b) = item
    only = sys.argv[1:]
    if only and name not in only: return name, None
    n = src.count(a)
    if n != 1: return name, f'PATTERN FOUND {n} TIMES'
    d = tempfile.mkdtemp(prefix='rule-')
    try:
        for x in ('src', 'scripts', 'cosponsor', 'tsconfig.json', 'package.json', 'vitest.config.ts', '.void'):
            if os.path.exists(x): (shutil.copytree if os.path.isdir(x) else shutil.copy)(x, os.path.join(d, x))
        os.symlink(f'{root}/node_modules', f'{d}/node_modules')
        open(f'{d}/cosponsor/validators/campaign.ak', 'w').write(src.replace(a, b))
        q = dict(cwd=d, capture_output=True, text=True, env={**os.environ, 'NO_COLOR': '1'})
        if subprocess.run(['aiken', 'build'], **{**q, 'cwd': f'{d}/cosponsor'}).returncode: return name, 'DOES NOT COMPILE'
        subprocess.run(['node', 'scripts/cosponsor/blueprint.mjs'], check=True, **q)
        t = subprocess.run(['node_modules/.bin/vitest', 'run', 'src/lib/cosponsor/contract/attacks.test.ts'], **q)
        got = sorted(set(re.findall(r'^\s*\+\s+"([^"]+ \| [^"]+)"', t.stdout + t.stderr, re.M)))
        return name, ('noticed: ' + '; '.join(got)[:150]) if t.returncode and got else ('FAILED OTHERWISE: ' + (t.stdout + t.stderr)[-700:] if t.returncode else 'NOT NOTICED')
    finally:
        shutil.rmtree(d, ignore_errors=True)
with ThreadPoolExecutor(int(os.environ.get('JOBS', '3'))) as pool: results = list(pool.map(run, RULES.items()))
results = [(n, r) for n, r in results if r]
for name, r in results: print(f'{name:38} {r}')
sys.exit(any(not r.startswith('noticed:') for _, r in results))
