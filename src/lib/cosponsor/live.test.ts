import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { base32nopad, base58 } from '@scure/base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addr, c, cutoffSlot, ledger, metadata, params, pledge, slot, wallet } from './__tests__/example';
import { bridge } from './__tests__/wallet';
import { build, set } from './builder';
import { campaign, digest, encode, preprodMs, reference, total, type Action } from './campaign';
import { freeze, json, type Koios } from './chain';
import { evaluator } from './evaluate';
import { decodeLink, encodeLink, liveLink, readLiveLink } from './link';
import { site, type LiveReview } from './live';
import { UNREAD, cidOf, metadataOf, names, proposalOf, type Proposal } from './proposal';
import { blocked, overtaken } from './wallet';
import { encodeBech32 } from '../crypto/bech32';
import { bytesToHex, hexToBytes } from '../crypto/hex';

afterEach(()=>vi.restoreAllMocks());
const { evaluateLive } = site({enabled:true,evaluate:async()=>{}});
describe('check before the wallet prompt',()=>{
  function setup(){
    vi.spyOn(Date,'now').mockReturnValue(preprodMs(slot));
    const l=ledger();
    l.next({kind:'create'});
    const w={...wallet,funds:{...wallet.funds,ref:`${'bb'.repeat(32)}#0`}};
    const action=pledge(1,10000000n);
    const ctx=l.context();
    const tx=build(c,ctx,w,action);
    const review={model:{c,ctx,metadata:'',history:[]},wallet:w,action,tx} as unknown as LiveReview;
    const state={spent:false,mem:100,evaluated:[] as unknown[]};
    const local=vi.fn(async()=>{});
    const chain:Koios=async(path,body)=>{
      if(path==='utxo_info')return [w.funds,w.collateral].map(coin=>({tx_hash:coin.ref.slice(0,64),tx_index:0,is_spent:state.spent,value:String(coin.amount),address:encodeBech32('addr_test',hexToBytes(coin.address)),asset_list:[],reference_script:null,datum_hash:null}));
      if(path==='ogmios'){state.evaluated.push(body);return state.mem?{result:tx.purposes.map(x=>({validator:{purpose:x.tag,index:x.index},budget:{memory:state.mem,cpu:100}}))}:{error:{code:3010,message:'refused'}};}
      return l.api(path,body);
    };
    return {l,review,state,chain,tx,local};
  }
  it('evaluates exactly the reviewed bytes',async()=>{
    const {review,chain,state,tx,local}=setup();
    expect(await evaluateLive(review,chain,local)).toBe(tx.txId);
    expect(local).toHaveBeenCalledWith(review);
    expect(state.evaluated).toEqual([{cbor:tx.unsigned}]);
  });
  it('stops when someone else was faster, an input is spent, the preview is old or the script refuses',async()=>{
    const a=setup();
    a.l.next(pledge(2,10000000n));
    await expect(evaluateLive(a.review,a.chain,a.local)).rejects.toThrow('Someone else changed');
    const b=setup(); b.state.spent=true;
    await expect(evaluateLive(b.review,b.chain,b.local)).rejects.toThrow('still catching up');
    const d=setup(); d.l.h.slot=slot+91;
    vi.spyOn(Date,'now').mockReturnValue(preprodMs(slot+91));
    await expect(evaluateLive(d.review,d.chain,d.local)).rejects.toThrow('too old');
    const e=setup(); e.state.mem=0;
    await expect(evaluateLive(e.review,e.chain,e.local)).rejects.toThrow('refused');
    const f=setup(); f.state.mem=99_000_000;
    await expect(evaluateLive(f.review,f.chain,f.local)).rejects.toThrow('budget');
    // The contract runs here first. A refusal never reaches the public node.
    const g=setup(); g.local.mockRejectedValue(Error('script'));
    await expect(evaluateLive(g.review,g.chain,g.local)).rejects.toThrow('refused');
    for(const x of [a,b,d,g])expect(x.state.evaluated).toEqual([]);
    for(const x of [a,b,d])expect(x.local).not.toHaveBeenCalled();
  });
});
describe('after losing a race',()=>{
  const mine={txId:'aa'.repeat(32),ttl:slot,spends:`${'01'.repeat(32)}#0`};
  const at=(hash:string)=>({hash,ref:`${hash}#0`});
  it('knows when someone else changed the campaign first',()=>{
    expect(overtaken(mine,[at('01'.repeat(32))])).toBe(false);
    expect(overtaken(mine,[at('01'.repeat(32)),at('02'.repeat(32))])).toBe(true);
    // A history that doesn't have the state it spends is older than the review.
    expect(overtaken(mine,[at('00'.repeat(32))])).toBe(false);
    expect(overtaken(mine,[])).toBe(false);
    // Confirmed, also when others followed. An opening spends no campaign state.
    expect(overtaken(mine,[at('01'.repeat(32)),at(mine.txId),at('02'.repeat(32))])).toBe(false);
    expect(overtaken({txId:mine.txId,ttl:slot},[at('02'.repeat(32))])).toBe(false);
  });
  it('allows a retry only when it spends the same wallet output',()=>{
    const known={...mine,funds:`${'09'.repeat(32)}#1`};
    expect(blocked(null,[])).toBe(false);
    expect(blocked(mine,[at('01'.repeat(32)),at('02'.repeat(32))])).toBe(true);
    expect(blocked(known,[at('01'.repeat(32)),at('02'.repeat(32))])).toBe(false);
    expect(blocked(known,[at('00'.repeat(32))])).toBe(true);
    expect(blocked(known,[at('01'.repeat(32))])).toBe(true);
  });
});
describe('evaluation on this machine',()=>{
  const evaluate=evaluator(readFileSync('node_modules/@evolution-sdk/aiken-uplc/dist/web/aiken_uplc_bg.wasm'));
  function setup(){
    const l=ledger();
    l.next({kind:'create'});
    const ctx=l.context();
    const w={...wallet,funds:{...wallet.funds,ref:`${'bb'.repeat(32)}#0`}};
    return {model:{c,ctx},wallet:w,tx:build(c,ctx,w,pledge(1,10000000n))};
  }
  it('accepts what the contract accepts',async()=>{
    await expect(evaluate(setup())).resolves.toBeUndefined();
  });
  it('refuses a campaign state that is not the one the transaction was built for',async()=>{
    const r=setup();
    const current={...r.model.ctx.current!,state:{...r.model.ctx.current!.state,excess:1n}};
    await expect(evaluate({...r,model:{c,ctx:{...r.model.ctx,current}}})).rejects.toBeDefined();
  });
});
describe('a site without wallet access',()=>{
  it('asks for nothing and signs nothing',async()=>{
    const send=vi.fn(async()=>new Response('[]'));
    const off=site({enabled:false,evaluate:async()=>{},send});
    await expect(off.readLive(c.s)).rejects.toThrow('no wallet access');
    await expect(off.approveLive({model:{c}} as unknown as LiveReview,()=>{})).rejects.toThrow('disabled');
    expect(send).not.toHaveBeenCalled();
  });
  it('never signs a simulation',async()=>{
    const on=site({enabled:true,evaluate:async()=>{}});
    await expect(on.approveLive({model:{c,demo:{}}} as unknown as LiveReview,()=>{})).rejects.toThrow('disabled');
  });
});
describe('links and proposals',()=>{
  const p={title:'A title',abstract:'What',motivation:'Why',rationale:'How'};
  it('carry the snapshot and the text, and give the same campaign back',()=>{
    const {snapshot,linked}=readLiveLink(liveLink(c.s,p).slice(9));
    expect(campaign(snapshot).id).toBe(c.id);
    expect(linked).toEqual(p);
    expect(readLiveLink(liveLink(c.s).slice(9)).linked).toBeUndefined();
  });
  it('refuse extra fields, hidden characters and very long links',()=>{
    expect(()=>readLiveLink(encodeLink({s:c.s,balance:'5'}))).toThrow();
    expect(()=>readLiveLink(encodeLink({s:c.s,p:{...p,title:'A\u202e title'}}))).toThrow();
    expect(()=>decodeLink('A'.repeat(32768))).toThrow('too large');
  });
  it('rebuild the exact document, and refuse another text for the same campaign',async()=>{
    expect(proposalOf(metadataOf(p))).toEqual(p);
    const {readLive}=site({enabled:true,evaluate:async()=>{},send:async()=>new Response('[]')});
    // This campaign was frozen with another document.
    expect(metadata).not.toBe(metadataOf(p));
    await expect(readLive(c.s,p)).rejects.toThrow('not the one that was funded');
  });
});

// The chain names an address and a hash. An opener with a tool of their own can
// name an address that leads elsewhere, or nowhere.
describe('the document at the address on the chain',()=>{
  const p={title:'More benches in the park',abstract:'A',motivation:'M',rationale:'R'};
  const text=metadataOf(p);
  // The welcome page of IPFS, and "hello world". Real addresses, from elsewhere.
  const OLD='ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
  const QM_HELLO='ipfs://Qmf412jQZiuVUtdgnB36FXFX7xg5V6KEbSJ4dpQuhkLyfD';
  // Written apart from names(), for a text of 128 to 16,383 bytes.
  const qm=async(x:string)=>{
    const data=Buffer.from(x),two=(n:number)=>[(n&127)|128,n>>7];
    const file=Buffer.from([8,2,18,...two(data.length),...data,24,...two(data.length)]);
    return base58.encode(Uint8Array.from([18,32,...createHash('sha256').update(Buffer.from([10,...two(file.length),...file])).digest()]));
  };
  type Service={gone?:string[];pending?:(ref:string)=>object;damaged?:number;at?:string;gateway?:()=>Response|Promise<Response>;pledged?:bigint;late?:boolean};
  // A campaign on a service that answers everything, and a wallet.
  async function page({at,gateway=()=>new Response(text),pledged=0n,late=false,damaged=0,gone=[],pending}:Service){
    vi.spyOn(Date,'now').mockReturnValue(preprodMs(late?cutoffSlot:slot));
    const b=bridge();
    vi.stubGlobal('window',{cardano:b.extensions});
    const own=freeze(params,wallet.funds.ref,'x',at??`ipfs://${await cidOf(text)}`,text,cutoffSlot,wallet.change);
    const txs=[build(own,{params,slot,registered:false,rewards:0n},wallet,{kind:'create'})];
    const current=()=>({ref:`${txs.at(-1)!.txId}#0`,state:txs.at(-1)!.next});
    if(pledged){
      const funds={ref:`${'bb'.repeat(32)}#0`,address:b.payment,amount:5_000_000_000n};
      txs.push(build(own,{params,slot,registered:true,rewards:0n,current:current()},{...wallet,funds,change:b.payment},{kind:'pledge',credit:{address:b.payment,amount:pledged}}));
    }
    const state=current().state;
    const asked:string[]=[];
    // Questions may travel together, see questions.ts.
    const answer=async(read:string)=>{
      asked.push(read);
      if(read==='document')return gateway();
      const answers:Record<string,unknown>={
        status:{paused:false},params:[params],tip:[{abs_slot:late?cutoffSlot:slot,epoch_no:params.epoch_no,hash:'55'.repeat(32),block_height:1}],
        states:[{address:own.address,tx_hash:txs.at(-1)!.txId,tx_index:0,is_spent:false,value:String(33_000_000n+total(state))}],
        account:[{stake_address:own.reward,status:'registered',rewards_available:'0'}],
        outputs:[wallet.funds,wallet.collateral].filter(x=>!gone.includes(x.ref)).map(x=>({tx_hash:x.ref.slice(0,64),tx_index:0,is_spent:false,value:String(x.amount),address:encodeBech32('addr_test',hexToBytes(b.payment)),asset_list:[],reference_script:null,datum_hash:null})),
        unspent:[wallet.funds,wallet.collateral].filter(x=>!gone.includes(x.ref)).map(x=>({tx_hash:x.ref.slice(0,64),tx_index:0,is_spent:false,value:String(x.amount),address:encodeBech32('addr_test',hexToBytes(b.payment)),datum_hash:null})),
        history:txs.map(x=>({tx_hash:x.txId})).reverse(),transactions:txs.map(x=>({tx_hash:x.txId,cbor:x.unsigned})),
      };
      if(read==='transactions'&&damaged-->0)return new Response(json(txs.map(x=>({tx_hash:x.txId,cbor:x.unsigned.replace('581c','581d')}))));
      return new Response(json(answers[read]));
    };
    const send=(async(_url:unknown,init:{body:string})=>{
      const {read,ask}=JSON.parse(init.body);
      if(read!=='many')return answer(read);
      return new Response(`[${(await Promise.all(ask.map(async(x:{read:string})=>`{"status":200,"body":${await (await answer(x.read)).text()}}`))).join(',')}]`);
    }) as unknown as typeof fetch;
    const s=site({enabled:true,evaluate:async()=>{},send,wait:50,storage:()=>({length:0,getItem:()=>pending?json(pending(txs[0].txId)):null}) as unknown as Storage});
    const review=(kind:Exclude<Action['kind'],'create'>,linked:Proposal|undefined=p)=>
      s.reviewLive(own,kind,'lace',kind==='pledge'?200_000_000n:undefined,b.payment,linked);
    return {...s,own,asked,review,wallet:b.api};
  }
  afterEach(()=>vi.unstubAllGlobals());
  it('knows the address of a text without asking anyone',async()=>{
    expect(await cidOf('hello world')).toBe('bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e');
    // The campaigns that were opened with real wallets on public Preprod.
    for(const x of 'def'){
      const {snapshot,linked}=readLiveLink(readFileSync(`docs/evidence/preprod-0.3.0/campaign-${x}.link`,'utf8').trim().split('#preprod/')[1]);
      expect(`ipfs://${await cidOf(metadataOf(linked!))}`).toBe(campaign(snapshot).s.anchorUrl);
    }
  });
  it('is loaded before a pledge, also when a link brought the text',async()=>{
    const {review,asked}=await page({});
    expect((await review('pledge')).document).toBe('found');
    expect(asked.filter(x=>x==='document')).toHaveLength(1);
    expect((await (await page({at:OLD})).review('pledge')).document).toBe('found');
  });
  it('cannot be pledged to when the address cannot exist, but still be repaid',async()=>{
    for(const [at,reason] of [['ipfs://demoNOTHINGisHEREorSOMETHINGelse','Demo campaigns'],['ipfs://NOTHINGisHEREorSOMETHINGelse','cannot exist']]){
      const x=await page({at});
      expect((await x.readLive(x.own.s,p)).c.id).toBe(x.own.id);
      await expect(x.review('pledge')).rejects.toThrow(reason);
      expect(x.asked).not.toContain('document');
      const due=await page({at,pledged:200_000_000n,late:true});
      expect((await due.review('refund')).tx.payouts[0].amount).toBe(200_000_000n);
    }
  });
  it('is not needed for a repayment, also without the text of the link',async()=>{
    const x=await page({pledged:200_000_000n,late:true,gateway:()=>new Response('',{status:424})});
    const model=await x.readLive(x.own.s);
    expect(proposalOf(model.metadata)).toEqual(UNREAD);
    expect((await x.review('refund',proposalOf(model.metadata))).tx.payouts[0].amount).toBe(200_000_000n);
    // A link made from that page has the stand-in text. It asks again.
    const back=await page({pledged:200_000_000n,late:true});
    expect((await back.readLive(back.own.s,UNREAD)).metadata).toBe(text);
    // Another text in the link stays a mistake.
    await expect(x.readLive(x.own.s,{...p,title:'Other'})).rejects.toThrow('not the one that was funded');
    // Before the deadline people have to read it first.
    const open=await page({gateway:()=>new Response('',{status:424})});
    await expect(open.readLive(open.own.s)).rejects.toThrow('No public IPFS gateway');
    await expect(open.review('pledge',UNREAD)).rejects.toThrow('No public IPFS gateway');
  });
  it('stops a pledge when it is another one',async()=>{
    const elsewhere=await page({at:`ipfs://${await cidOf('another text')}`,gateway:()=>new Response('another text')});
    await expect(elsewhere.review('pledge')).rejects.toThrow('leads to another document');
    // The address alone says so.
    expect(elsewhere.asked).not.toContain('document');
    await expect((await page({at:QM_HELLO,gateway:()=>new Response('hello world')})).review('pledge')).rejects.toThrow('leads to another document');
  });
  const faults:[string,()=>Response|Promise<Response>][]=[
    ['nothing',()=>new Response('',{status:424})],['busy',()=>new Response('',{status:503})],['offline',()=>{throw Error('offline');}],['silent',()=>new Promise<Response>(()=>{})],
    ['an error page',()=>new Response('<h1>Busy</h1>')],['a huge page',()=>new Response(`<html>${'x'.repeat(40_000)}`)],['too large, says the server',()=>new Response('{"error":"size"}',{status:413})],
  ];
  it.each(faults)('is only missing when a gateway answers with: %s',async(_name,gateway)=>{
    // Known to be right, with a new address or an older one.
    for(const at of [undefined,`ipfs://${await qm(text)}`])expect((await (await page({at,gateway})).review('pledge')).document).toBe('missing');
    // Nobody can say what stands at this one. It is no accusation, but no pledge.
    await expect((await page({at:OLD,gateway})).review('pledge')).rejects.toThrow('does not show whether it is the text above');
  });
  it('knows older addresses too',async()=>{
    expect(await names(QM_HELLO.slice(7),'hello world')).toBe(true);
    expect(await names('QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o','hello world\n')).toBe(true);
    expect(await names(QM_HELLO.slice(7),'hello world!')).toBe(false);
    // The same record under a version 1 address, and a text of more than 127 bytes.
    const v1=`b${base32nopad.encode(Uint8Array.from([1,0x70,...base58.decode(QM_HELLO.slice(7))])).toLowerCase()}`;
    expect(v1.startsWith('bafybei')).toBe(true);
    expect(await names(v1,'hello world')).toBe(true);
  });
  it('stops loading when it is too long, or when the wait is over',async()=>{
    let sent=0,stopped=false;
    const drip=()=>new Response(new ReadableStream({async pull(x){await new Promise(r=>setTimeout(r,2));sent++;x.enqueue(new Uint8Array(20_000));},cancel(){stopped=true;}}));
    expect((await (await page({gateway:drip})).review('pledge')).document).toBe('missing');
    expect(stopped).toBe(true);
    expect(sent).toBeLessThan(6);
  });
  it('is asked for before a submission, and never holds up a refund',async()=>{
    const gone=()=>new Response('',{status:424});
    const full=await page({pledged:BigInt(params.gov_action_deposit),gateway:gone});
    expect((await full.review('submit')).document).toBe('missing');
    const refund=await page({pledged:200_000_000n,late:true,gateway:gone});
    const r=await refund.review('refund');
    expect(r.document).toBeUndefined();
    expect(r.tx.payouts[0].amount).toBe(200_000_000n);
    expect(refund.asked).not.toContain('document');
  });
  it('and a damaged transaction are not kept',async()=>{
    const x=await page({damaged:1});
    // It asks once more, past every cache.
    expect((await x.readLive(x.own.s,p)).c.id).toBe(x.own.id);
    expect(x.asked.filter(y=>y==='transactions')).toHaveLength(2);
    // The next look asks for nothing it already has.
    await x.readLive(x.own.s,p);
    expect(x.asked.filter(y=>y==='transactions')).toHaveLength(2);
    // A service that stays wrong is refused, and right again later.
    const y=await page({damaged:4});
    await expect(y.readLive(y.own.s,p)).rejects.toThrow('missing some transactions');
    expect((await y.readLive(y.own.s,p)).c.id).toBe(y.own.id);
  });
});
describe('a retry after a lost race',()=>{
  // Someone else went first, and this browser remembers its own try.
  function setup(){
    let now=preprodMs(slot);
    vi.spyOn(Date,'now').mockImplementation(()=>now);
    const l=ledger();
    l.next({kind:'create'});
    const opened=`${l.txs[0].txId}#0`;
    l.next(pledge(7,50_000_000n));
    const b=bridge();
    vi.stubGlobal('window',{cardano:b.extensions});
    const to=hexToBytes(b.payment);
    const large={ref:wallet.funds.ref,address:b.payment,amount:wallet.funds.amount};
    // From a transaction that exists, so that the page can check its hash.
    const body=encode(new Map<bigint,unknown>([[0n,set([reference(wallet.funds.ref)])],[1n,[[to,50_000_000n]]],[2n,1n]]) as never);
    const kept={ref:`${digest(body)}#0`,address:b.payment,amount:50_000_000n};
    const made={tx_hash:digest(body),cbor:`84${bytesToHex(body)}a0f5f6`};
    const shows=(...coins:(typeof large)[])=>b.api.getUtxos.mockResolvedValue(coins.map(x=>bytesToHex(encode([reference(x.ref),[to,x.amount]]))));
    shows(large,kept);
    const mine={txId:'aa'.repeat(32),ttl:slot+5000,spends:opened,funds:kept.ref};
    const state={there:[large,kept],wrong:'',asked:[] as string[]};
    const send=(async(_:unknown,init:{body:string})=>{
      const {read,ask}=JSON.parse(init.body);
      const rows=async(x:{read:string;hashes?:string[];refs?:string[]})=>{
        state.asked.push(x.read);
        const light=state.there.map(y=>({tx_hash:y.ref.slice(0,64),tx_index:0,is_spent:false,value:String(y.amount),address:encodeBech32('addr_test',hexToBytes(b.payment)),datum_hash:null}));
        if(x.read==='status')return {paused:false};
        if(x.read==='document')return {};
        if(x.read==='unspent')return light;
        if(x.read==='outputs')return light.filter(y=>x.refs!.includes(`${y.tx_hash}#0`)).map(y=>({...y,value:`${y.tx_hash}#0`===state.wrong?'1':y.value,asset_list:[],reference_script:null}));
        if(x.read==='transactions'&&x.hashes![0]===made.tx_hash)return [made];
        const path={tip:'tip',params:'epoch_params?limit=1',states:'asset_utxos',account:'account_info',history:'asset_txs?',transactions:'tx_cbor'}[x.read]!;
        return l.api(path,{_tx_hashes:x.hashes});
      };
      if(read!=='many')return new Response(json(await rows(JSON.parse(init.body))));
      return new Response(`[${(await Promise.all(ask.map(async(x:{read:string})=>`{"status":200,"body":${json(await rows(x))}}`))).join(',')}]`);
    }) as unknown as typeof fetch;
    const s=site({enabled:true,evaluate:async()=>{},send,wait:20,storage:()=>({getItem:(k:string)=>k.endsWith(c.id)?json(mine):null}) as unknown as Storage});
    l.h.slot=cutoffSlot;
    now=preprodMs(cutoffSlot);
    const review=()=>s.reviewLive(c,'refund','lace',undefined,addr(7));
    const pass=(seconds:number)=>{now+=seconds*1000;l.h.slot+=seconds;};
    return {large,kept,shows,state,review,pass,l,retry:()=>review().then(r=>r.wallet.funds.ref,e=>e.message as string)};
  }
  afterEach(()=>vi.unstubAllGlobals());
  it('never takes another wallet output, whatever the service says',async()=>{
    const {large,kept,state,retry}=setup();
    // The larger one would be the usual choice.
    expect(await retry()).toBe(kept.ref);
    state.there=[large];
    expect(await retry()).toContain('that one may still count');
    state.there=[];
    expect(await retry()).toContain('Preprod knows none');
    state.there=[large,kept];
    state.wrong=kept.ref;
    expect(await retry()).toContain('that one may still count');
    // Only the other one is missing: one output is enough.
    state.wrong='';
    state.there=[kept];
    expect(await retry()).toBe(kept.ref);
  });
  it('waits for a wallet that still believes in the first try, but not for ever',async()=>{
    const {large,kept,shows,review,pass,l,state}=setup();
    shows(large);
    vi.useFakeTimers({toFake:['setTimeout']});
    const waiting=review();
    for(let i=0;i<60;i++){pass(2);await vi.advanceTimersByTimeAsync(2000);}
    const r=await waiting;
    vi.useRealTimers();
    expect(r.wallet.funds.ref).toBe(kept.ref);
    expect([...r.session.purse.hidden]).toEqual([kept.ref]);
    // A preview has to be signed within 90 seconds, so this is a new one.
    expect(l.h.slot-r.model.ctx.slot).toBeLessThan(40);
    expect(state.asked.filter(x=>x==='unspent')).toHaveLength(2);
  });
});
