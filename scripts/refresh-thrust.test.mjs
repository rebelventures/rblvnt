import test from 'node:test';
import assert from 'node:assert/strict';
import {summary,adjust} from './refresh-thrust.mjs';
const now=Date.parse('2026-12-18T23:43Z');
const dates=Array.from({length:60},(_,i)=>new Date(now-(59-i)*86400000))
 .filter(d=>d.getUTCDay()%6).map(d=>d.toISOString().slice(0,10));
const bars=dates.map((d,i)=>({d,c:i<15?100:i<25?50:49}));
const prices=rows=>'data('+JSON.stringify(rows)+');';
const factors=k=>'var '+k+'_qfq= '+JSON.stringify({total:3,data:[
 {d:dates[25],f:1,c:0},{d:dates[15],f:1,c:-1},{d:'1970-01-01',f:0.5,c:-1}]});
const get=url=>url.includes('?')?prices(bars):factors(url.split('/').pop().split('_')[0]);
test('split and cash distribution leave a flat total return',()=>{
 const data=adjust('ABC',prices(bars),factors('ABC'),'2026-12-19');
 assert.ok(Object.values(data).every(x=>x===49));
 assert.throws(()=>adjust('ABC',prices(bars),'invalid','2026-12-19'));
});
test('publish only aggregate fields including retrievedAt and respect US close',async()=>{
 const t=await summary(now,get);
 assert.deepEqual(Object.keys(t),['method','experimental','status','date','retrievedAt','ema','recovery','lastSignal','signals']);
 assert.equal(t.date,dates.at(-1));assert.equal(t.ema,0.5);
 assert.equal(t.retrievedAt,new Date(now).toISOString());
 assert.equal((await summary(now-8640000,get)).date,dates.at(-2));
});
test('reject stale or incomplete input',async()=>{
 await assert.rejects(summary(now+7*86400000,get),/stale/);
 await assert.rejects(summary(now,u=>u.endsWith('=IEF')?prices(bars.slice(0,-1)):get(u)),/Mismatched/);
});
