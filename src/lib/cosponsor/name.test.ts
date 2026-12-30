import { CBOR } from '@evolution-sdk/evolution';
import { describe, expect, it } from 'vitest';
import { c, ledger, wallet as opener } from './__tests__/example';
import { build } from './builder';
import { digest, encode } from './campaign';
import { event } from './chain';
import { cleanName, nameData, readName } from './name';
import { bytesToHex, hexToBytes } from '../crypto/hex';

// A campaign right after its opening, and a wallet with a fresh output.
const wallet={...opener,funds:{...opener.funds,ref:`${'bb'.repeat(32)}#0`}};
function opened(){
  const l=ledger();
  l.next({kind:'create'});
  return {c,ctx:l.context()};
}
describe('names next to pledges',()=>{
  it('takes names in any script and refuses links, hidden text and long ones',()=>{
    for(const good of ['Ana','J.R. Smith','O’Connor','Đorđe Ilić','田中 由紀','محمد علي','Pool 42','Jo & Uma','علی\u200cرضا','श्रीनिवास रामानुजन','မြို့တော်','Nguyễn Thị Mơ','ジョン・スミス','สมชาย ใจดี','אבי׳','አበበ በቀለ'])expect(cleanName(good)).toBe(good);
    expect(cleanName('  Ana   Souza ')).toBe('Ana Souza');
    for(const bad of ['','  ','scam.xyz','https://x','a\u202eb','a\u200bb','<b>','x'.repeat(25),'田'.repeat(25),'-','A\u200dna','An\u200ca','e\u0301\u0302\u0303\u0304','@ana','$ana'])expect(cleanName(bad)).toBeNull();
  });
  it('splits long names for the chain and joins them again',()=>{
    const long='श्रीनिवास रामानुजन अय्यंगार'.normalize('NFC');
    const note=nameData(long);
    const parts=note.get(100100n)!.get('name') as string[];
    expect(parts.length).toBeGreaterThan(1);
    for(const part of parts)expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(64);
    expect(readName(note,hexToBytes(digest(encode(note))))).toBe(long);
  });
  it('refuses invisible letters, look-alike alphabets and names that look like an address',()=>{
    const invisible=['A\u{e0100}b','葛\u{e0100}\u{e0100}城','山\u3164田','A\u{e0041}b','\u3164','\u115f\u1160','\uffa0','A\ufe0f\ufe0fb','A\u034fb','A\u00adb'];
    const alike=['C\u0430rdano Foundation','\u0391nna','Ann\u03b1'];
    const address=['addr1qx9f3k2','stake1u8','Pool1abc','drep1xyz'];
    for(const bad of [...invisible,...alike,...address])expect(cleanName(bad),escape(bad)).toBeNull();
    // Styled letters become plain ones, so nobody can own a special version.
    expect(cleanName('𝐀𝐝𝐦𝐢𝐧')).toBe('Admin');
    for(const good of ['Анна Петрова','Άννα','अनिल','山田 たろう','김민수'])expect(cleanName(good)).toBe(good.normalize('NFKC'));
  });
  it('reads a campaign whatever a contributor attaches to a pledge',()=>{
    const start=opened();
    const tx=build(start.c,start.ctx,wallet,{kind:'pledge',credit:{address:wallet.funds.address,amount:200_000_000n}});
    const [body,witness]=CBOR.fromCBORHex(tx.unsigned) as [Map<bigint,CBOR.CBOR>,CBOR.CBOR];
    const hash=(h:string)=>digest(hexToBytes(h));
    const odd={duplicates:'a101a2616101616102',chunks:'a1017f61616162ff',endless:'a1019f0102ff',shelley:'82a1010180',scripts:'d90103a10181820400',
      deep:`a101${'81'.repeat(12000)}01`,'not text':'a10161ff',cut:'a1'};
    for(const [name,note] of Object.entries(odd)){
      const signed=CBOR.toCBORHex(new Map([...body,[7n,hexToBytes(hash(note))]]));
      const seen=event(start.c,hash(signed),`84${signed}${CBOR.toCBORHex(witness)}f5${note}`);
      expect(seen.state.credits,name).toHaveLength(1);
      expect(seen.name,name).toBeUndefined();
    }
  });
  it('ignores a note that is altered, malformed or not a name',()=>{
    const note=nameData('Ana');
    const hash=hexToBytes(digest(encode(note)));
    expect(readName(note,hash)).toBe('Ana');
    expect(readName(nameData('Eve'),hash)).toBeUndefined();
    expect(readName(null,hash)).toBeUndefined();
    const link=nameData('scam.xyz');
    expect(readName(link,hexToBytes(digest(encode(link))))).toBeUndefined();
    const odd=new Map([[100100n,5n]]);
    expect(readName(odd,hexToBytes(digest(encode(odd))))).toBeUndefined();
  });
  it('travels in the signed transaction without touching the campaign state',()=>{
    const start=opened();
    const credit={address:wallet.funds.address,amount:200_000_000n};
    const plain=build(start.c,start.ctx,wallet,{kind:'pledge',credit});
    const named=build(start.c,start.ctx,wallet,{kind:'pledge',credit,name:'Ana Souza'});
    expect(event(start.c,named.txId,named.unsigned).name).toBe('Ana Souza');
    expect(event(start.c,named.txId,named.unsigned).state).toEqual(event(start.c,plain.txId,plain.unsigned).state);
    expect(event(start.c,plain.txId,plain.unsigned).name).toBeUndefined();
    expect(named.fee-plain.fee).toBeLessThan(10_000n);
    expect(()=>build(start.c,start.ctx,wallet,{kind:'pledge',credit,name:'scam.xyz'})).toThrow('name');
    // Removing the note after signing changes nothing that was signed.
    const cut=`${named.unsigned.slice(0,-2*(encode(nameData('Ana Souza')).length))}f6`;
    expect(event(start.c,named.txId,cut).name).toBeUndefined();
    expect(bytesToHex(encode(nameData('Ana Souza')))).toBe(named.unsigned.slice(-2*encode(nameData('Ana Souza')).length));
  });
  it('takes what a japanese keyboard types',()=>{
    expect(cleanName('山田\u3000花子')).toBe('山田 花子');
    expect(cleanName('Ｙｕｋｉ')).toBe('Yuki');
    expect(cleanName('ﾀﾅｶ')).toBe('タナカ');
    for(const name of ['髙橋 一郎','山﨑 賢人','𠮷野','佐々木 希','葛󠄀城','ジョン・スミス'])expect(cleanName(name)).toBe(name);
  });
});
