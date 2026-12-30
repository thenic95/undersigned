// Local CPU estimate, not a Workers or network benchmark. Use synthetic
// transaction bodies, not the public Preprod service. Time only readChain.
import { strict as assert } from 'node:assert';
import { build } from '../src/lib/cosponsor/builder.ts';
import { locked, keyOf, preprodMs } from '../src/lib/cosponsor/campaign.ts';
import { readChain } from '../src/lib/cosponsor/chain.ts';
import { c, addr, ledger, pledge, s, wallet } from '../src/lib/cosponsor/__tests__/example.ts';

const l=ledger();
function append(action,i){
  const w={...wallet,funds:{...wallet.funds,address:addr(i),ref:`${l.txs.at(-1).txId}#1`}};
  l.txs.push(build(c,l.context(),w,action));
}
async function measure(){
  const tip=l.txs.at(-1);
  const api=async(path,body)=>{
    const data=await l.api(path,body);
    if(path==='asset_utxos')assert.equal(String(locked(s,tip.next)),data[0].value);
    return data;
  };
  const cpuMs=[];
  for(let i=0;i<4;i++){
    const start=process.cpuUsage();
    const view=await readChain(c,api);
    const delta=process.cpuUsage(start);
    assert.equal(view.history.length,l.txs.length);
    if(i>0)cpuMs.push(Math.round((delta.user+delta.system)/1000));
  }
  console.log({transactions:l.txs.length,stage:tip.next.stage,cpuMs});
}
const original=Date.now;
try {
  Date.now=()=>preprodMs(l.h.slot);
  l.next({kind:'create'});
  await measure();
  for(let i=1;i<=100;i++)append(pledge(i,10000000n),i);
  await measure();
  l.h.slot=s.cutoffSlot;
  for(let i=1;i<=100;i++)append({kind:'refund',keys:[keyOf(addr(i))]},i);
  await measure();
} finally { Date.now=original; }
