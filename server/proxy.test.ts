import { describe, expect, it, vi } from 'vitest';
import { c } from '../src/lib/cosponsor/__tests__/example';
import { OUTPUTS, UNSPENT, json } from '../src/lib/cosponsor/chain';
import { nameOf } from './document';
import { MAX_ADDRESSES, MAX_OUTPUTS, proxy, read } from './proxy';

const env={CARDANO_NETWORK:'preprod',COSPONSOR_PILOT:'rehearsal'};
const origin='https://local.invalid';
const post=(input:unknown,source=origin)=>new Request(`${origin}/api/preprod`,{method:'POST',headers:{origin:source,'content-type':'application/json'},body:json(input)});
const open=async()=>true;
describe('pass-through API',()=>{
  const upstream=()=>vi.fn(async(_url:string|URL|Request,_init?:RequestInit)=>new Response('[1]'));
  it('requires both settings, the same origin and a free slot in the limit',async()=>{
    const send=upstream();
    for(const flags of [{},{CARDANO_NETWORK:'preprod'},{...env,CARDANO_NETWORK:'mainnet'},{...env,CARDANO_NETWORK:'preview'},{...env,COSPONSOR_PILOT:'disabled'}])
      expect((await proxy(post({read:'tip'}),flags,open,send)).status).toBe(404);
    expect((await proxy(post({read:'tip'},'https://other.invalid'),env,open,send)).status).toBe(403);
    expect((await proxy(post({read:'tip'}),env,async()=>false,send)).status).toBe(429);
    expect((await proxy(new Request(`${origin}/api/preprod`),env,open,send)).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });
  it('sends only listed reads, rebuilt from checked values, and only to Preprod',async()=>{
    const send=upstream();
    const id=c.id;
    for(const [input,path] of [
      [{read:'tip'},'tip'],[{read:'params'},'epoch_params?limit=1'],[{read:'states',ids:[id]},'asset_utxos'],[{read:'listed',since:142000000},'tx_by_metalabel?_label=100101&absolute_slot=gte.142000000&order=absolute_slot.desc&limit=50'],
      [{read:'account',reward:c.reward},'account_info'],[{read:'history',id,offset:0},`asset_txs?_asset_policy=${id}&_asset_name=&_history=true&limit=1000&offset=0`],
      [{read:'transactions',hashes:['ab'.repeat(32)],extra:'x'},'tx_cbor'],[{read:'outputs',refs:[`${'ab'.repeat(32)}#1`]},'utxo_info'],
      [{read:'evaluate',cbor:'84a0'},'ogmios'],
    ] as const){
      send.mockClear();
      expect((await proxy(post(input),{...env,KOIOS_API_KEY:'k'},open,send)).status).toBe(200);
      const [url,init]=send.mock.calls[0];
      expect(url).toBe(`https://preprod.koios.rest/api/v1/${path}`);
      expect(init?.headers).toMatchObject({authorization:'Bearer k'});
      expect(String(init?.body)).not.toContain('extra');
    }
    expect(JSON.parse(String(send.mock.calls[0][1]?.body)).method).toBe('evaluateTransaction');
  });
  it('takes a group of wallet outputs, and no more',()=>{
    expect(MAX_OUTPUTS).toBe(OUTPUTS);
    const refs=(n:number)=>Array.from({length:n},(_,i)=>`${'ab'.repeat(32)}#${i}`);
    expect(read({read:'outputs',refs:refs(MAX_OUTPUTS)})?.path).toBe('utxo_info');
    expect(read({read:'outputs',refs:refs(MAX_OUTPUTS+1)})).toBeNull();
  });
  // Two of a base address and one without a staking part, made up.
  const addresses=[`addr_test1q${'q'.repeat(97)}`,`addr_test1qz${'x'.repeat(96)}`,`addr_test1v${'z'.repeat(52)}`];
  it('asks for the outputs of addresses, in the body and with nothing else',()=>{
    const {path,body}=read({read:'unspent',addresses,offset:1000,extra:'x'})!;
    expect(path).toBe(`${UNSPENT}1000`);
    expect(path).not.toContain('addr_');
    expect(body).toEqual({_addresses:addresses,_extended:false});
    const many=Array(MAX_ADDRESSES).fill(addresses[0]);
    expect(json(read({read:'unspent',addresses:many,offset:0})!.body).length).toBeLessThan(5120);
    const [base,,bare]=addresses;
    for(const list of [undefined,[],'x',[...many,base],[null],[base,'x'],[base.replace('addr_test1','addr1')],[base.slice(0,-1)],[`${base}q`],[bare.slice(0,-1)],[`${bare}q`],[base.toUpperCase()],
      // A contract, one with somebody else's contract as the staking part, a staking key, the oldest kind.
      [`addr_test1w${'q'.repeat(52)}`],[`addr_test1z${'q'.repeat(97)}`],[`addr_test1y${'q'.repeat(97)}`],[`addr_test1x${'q'.repeat(97)}`],[`stake_test1u${'q'.repeat(52)}`],['2cWKMJemoBajQpLbN3bDRjqdaCJNjWr1Yyh1dN7dGQfZQm8cSQz9J9ds6tVcDnQsZsBW2']])
      expect(read({read:'unspent',addresses:list,offset:0}),json(list)).toBeNull();
    for(const offset of [undefined,-1,1,999,5000,'0','0&limit=9',null])expect(read({read:'unspent',addresses,offset}),String(offset)).toBeNull();
  });
  it('never shares them, passes on no endless answer, and counts them as rare',async()=>{
    const ask=(answer:string,limits={})=>proxy(post({read:'unspent',addresses,offset:0}),env,open,async()=>new Response(answer),undefined,limits);
    const good=await ask('[{"value":"1"}]');
    expect([good.status,good.headers.get('cache-control'),await good.text()]).toEqual([200,'no-store','[{"value":"1"}]']);
    expect((await ask(`[${' '.repeat(600_000)}]`)).status).toBe(502);
    const send=upstream();
    expect((await proxy(post({read:'unspent',addresses,offset:0}),env,open,send,undefined,{rare:async()=>false})).status).toBe(429);
    // Not hidden among other questions either.
    expect((await proxy(post({read:'many',ask:[{read:'unspent',addresses,offset:0}]}),env,open,send)).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });
  it('refuses anything else before calling out',async()=>{
    const send=upstream();
    for(const input of [null,[],{},{read:'submittx',cbor:'84a0'},{read:'ogmios',method:'submitTransaction'},{read:'states',ids:['../tip']},{read:'states',ids:Array(51).fill(c.id)},{read:'states',ids:[]},{read:'listed',since:'1&limit=9999'},{read:'listed',since:-1},{read:'listed'},
      {read:'states',ids:[`${c.id}&x=1`]},{read:'history',id:c.id,offset:-1},{read:'history',id:c.id,offset:'0&limit=9'},{read:'history',id:c.id,offset:1.5},
      {read:'account',reward:'stake1uxxxx'},{read:'transactions',hashes:[]},{read:'transactions',hashes:Array(26).fill('ab'.repeat(32))},
      {read:'outputs',refs:['x']},{read:'unspent',addresses:['x'],offset:0},{read:'evaluate',cbor:'8'},{read:'evaluate',cbor:'00'.repeat(16385)},{read:'document',cid:'../../etc'},{read:'document',cid:'bafy/../x'}])
      expect((await proxy(post(input),env,open,send)).status,json(input)).toBe(400);
    expect((await proxy(post({read:'tip',pad:'x'.repeat(41000)}),env,open,send)).status).toBe(413);
    expect(send).not.toHaveBeenCalled();
  });
  it('never sends the key to the document gateway and hides upstream errors',async()=>{
    const named=(text:string)=>nameOf(new TextEncoder().encode(text));
    const cid=await named('{}');
    const send=vi.fn(async(_url:string|URL|Request,_init?:RequestInit)=>new Response('{}'));
    const res=await proxy(post({read:'document',cid}),{...env,KOIOS_API_KEY:'secret'},open,send);
    expect(await res.text()).toBe('{}');
    expect(send.mock.calls[0][0]).toBe(`https://ipfs.filebase.io/ipfs/${cid}`);
    let tries=0;
    const second=await proxy(post({read:'document',cid:await named('text')}),env,open,async()=>++tries===1?new Response('busy',{status:429}):new Response('text'));
    expect([await second.text(),tries]).toEqual(['text',2]);
    expect((await proxy(post({read:'document',cid}),env,open,async()=>{throw Error('offline');})).status).toBe(424);
    expect(json(send.mock.calls)).not.toContain('secret');
    for(const [status,shown] of [[429,503],[500,502],[302,502],[400,502]]){
      const failed=await proxy(post({read:'tip'}),env,open,async()=>new Response('internal detail',{status}));
      expect(failed.status).toBe(shown);
      expect(await failed.text()).not.toContain('internal');
    }
    // A refused script comes back as 400 with a reason the page has to read.
    expect((await proxy(post({read:'evaluate',cbor:'84a0'}),env,open,async()=>new Response('{"error":{}}',{status:400}))).status).toBe(200);
  });
});
