import worker,{report} from './worker.js'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'

const tool='bitcoin_cycle'
function setup(){
  const db=new DatabaseSync(':memory:')
  db.exec(readFileSync('schema.sql','utf8'))
  const pending=[]; const OBS={prepare(q){
    const stmt=(...args)=>({bind:stmt,run(){
      const results=db.prepare(q).all(...args)
      return {results,meta:db.prepare('SELECT changes() changes').get()}
    }})
    return stmt()
  },async batch(items){return items.map(s=>s.run())}}
  const request=(path,data,method='POST',headers={})=>worker.fetch(new Request('https://agents.rblvnt.com/'+path,{
    method,headers:{'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.1',...headers},
    body:data===undefined?undefined:JSON.stringify(data)}),{OBS},{waitUntil(p){pending.push(p)}})
  const send=async args=> (await request('mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'submit_feedback',arguments:args}})).json()
  return {db,OBS,request,send,pending}
}
test('web and MCP feedback stay separate from activity',async()=>{
  const {db,OBS,request,send}=setup()
  const catalog=await (await request('',undefined,'GET')).json()
  assert.equal(catalog.tools.length,25)
  const card=catalog.tools.find(t=>t.name==='submit_feedback')
  assert.equal(card.annotations.readOnlyHint,false)
  assert.equal(card.inputSchema.properties.tool.enum.length,18)
  assert(card.inputSchema.properties.tool.enum.includes('ai_evidence_brief'))
  assert.equal((await request('feedback',{tool,rating:5})).status,201)
  assert.equal((await send({tool,comment:'  private note  '})).result.isError,false)
  assert.equal((await send({tool,rating:1,comment:'needs work'})).result.isError,false)
  const rows=db.prepare('SELECT * FROM feedback ORDER BY id').all()
  assert.deepEqual(rows.map(x=>[x.channel,x.rating,x.comment]),[['web',5,null],['mcp',null,'private note'],['mcp',1,'needs work']])
  assert.ok(!JSON.stringify(rows).includes('192.0.2.1'))
  const publicData=await report(OBS)
  assert.equal(publicData.week,0)
  assert.deepEqual(publicData.recent,[])
  assert.ok(!JSON.stringify(publicData).includes('private note'))
})
test('validation, origins, size and write failures',async()=>{
  const {request,send,OBS}=setup()
  for(const args of [null,{},[],{tool},{tool,rating:'5'},{tool,rating:1.5},{tool,rating:0},{tool,rating:6},
    {tool,comment:' '},{tool,comment:'a\nb'},{tool,comment:'a'.repeat(201)},{tool:'other',rating:3},{tool,rating:4,extra:true}]){
    assert.equal((await request('feedback',args)).status,400)
    assert.equal((await send(args)).error.code,-32602)
  }
  assert.equal((await request('feedback',undefined,'GET')).status,405)
  assert.equal((await request('feedback',{tool,rating:4},'POST',{Origin:'https://other.example'})).status,403)
  assert.equal((await request('feedback',{tool,comment:'a'.repeat(5000)})).status,413)
  const pre=await request('feedback',undefined,'OPTIONS',{Origin:'https://rblvnt.com'})
  assert.equal(pre.status,204)
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'),'https://rblvnt.com')
  OBS.batch=async()=>{throw Error()}
  assert.equal((await request('feedback',{tool,rating:4})).status,503)
  assert.equal((await send({tool,rating:4})).result.isError,true)
})
test('shared duplicate protection, hourly quota, cleanup and network isolation',async()=>{
  const {request,send,db}=setup()
  const post=(comment,headers)=>request('feedback',{tool,comment},'POST',headers)
  assert.equal((await post('old')).status,201)
  db.exec("UPDATE feedback SET ts=0")
  for(let i=0;i<10;i++)assert.equal((await post('card '+i)).status,201)
  assert.equal((await send({tool,comment:'different'})).result.isError,true)
  assert.equal((await post('new')).status,429)
  const headers={'CF-Connecting-IP':'192.0.2.2'}
  assert.equal((await post('new',headers)).status,201)
  assert.equal((await post('new',headers)).status,429)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM feedback').get().n,11)
})

test('tips are read-only, never counted as product usage and cannot accept payment instructions',async t=>{
  const {request,send,OBS}=setup()
  t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected external call')})
  const listing=await (await request('mcp',{jsonrpc:'2.0',id:1,method:'tools/list'})).json()
  const tool=listing.result.tools.find(t=>t.name==='get_tip_info')
  assert.equal(tool.annotations.readOnlyHint,true)
  const call=async args=>(await request('mcp',{jsonrpc:'2.0',id:2,method:'tools/call',
    params:{name:'get_tip_info',arguments:args}})).json()
  const info=await (await request('tips',undefined,'GET')).json()
  assert.equal(info.address,'1532_special@strike.me')
  assert.equal(info.optional,true)
  assert.equal(info.accessRequiresPayment,false)
  for(const args of [{},undefined])assert.deepEqual((await call(args)).result.structuredContent,info)
  for(const args of [null,[],{amount:1},{address:'other'}])assert.equal((await call(args)).error.code,-32602)
  assert.equal((await send({tool:'get_tip_info',rating:4})).error.code,-32602)
  assert.equal((await request('tips',{})).status,404)
  assert.equal((await report(OBS)).week,0)
  assert.equal(globalThis.fetch.mock.calls.length,0)
})

test('only consented cards appear in public JSON and MCP, without identifiers',async()=>{
  const {request,send,db}=setup()
  await send({tool,comment:'private note',rating:1})
  for(const comment of ['<script>','a@b.co','192.0.2.1','https://spam.test','555-222-3333']){
    assert.equal((await send({tool,comment,publish:true})).error.code,-32602)
  }
  assert.equal((await send({tool,rating:1,publish:'false'})).error.code,-32602)
  await send({tool,comment:'Works well',rating:5,publish:true})
  await request('feedback',{tool,rating:3,publish:true})
  await send({tool:'self_help',rating:2,publish:true})
  const get=async()=> (await request('reviews',undefined,'GET')).json()
  const result=await get()
  assert.deepEqual(result.scores[0],{tool,ratings:2,average:4,negative:0,neutral:1,positive:1})
  assert.equal(result.scores[1].negative,1)
  assert.deepEqual(result.comments,[{tool,comment:'Works well',ts:result.comments[0].ts}])
  const rpc=await (await request('mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_feedback'}})).json()
  assert.deepEqual(rpc.result.structuredContent,result)
  db.exec('UPDATE feedback SET ts=0')
  assert.deepEqual((await get()).scores,[])
  assert.deepEqual((await get()).comments,[])
})
test('affirmations are text only, and repeat counts exclude bad calls and missing sessions',async()=>{
  const {request,OBS,pending}=setup()
  const call=async(args={},sid='')=> (await request('mcp',{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'self_help',arguments:args}},'POST',{'Mcp-Session-Id':sid})).json()
  const sid=crypto.randomUUID()
  assert.deepEqual((await call({},sid)).result.content,[{type:'text',text:'You are special and beautiful.'}])
  await call()
  await call()
  assert.equal((await call({a:1},sid)).error.code,-32602)
  await Promise.all(pending)
  assert.equal((await report(OBS)).selfHelpRepeat,0)
  await call({},sid)
  await Promise.all(pending)
  assert.equal((await report(OBS)).selfHelpRepeat,1)
})
test('archive and dial share a baseline during partial coverage, stale data and outages',async t=>{
  const {request}=setup()
  const data=JSON.parse(readFileSync('apocalypse.json'))
  data.at=new Date().toISOString()
  data.feeds=3
  const mock=t.mock.method(globalThis,'fetch',async()=>Response.json(data))
  const read=async()=> (await request('apocalypse.json',undefined,'GET')).json()
  const current=await read()
  assert.equal(current.partial,true)
  assert.equal(current.freshness,'current')
  assert.deepEqual(current.dial.rings.map(r=>r.stage),['Crisis','Apathy','Democracy'])
  data.at=new Date(Date.now()-9*3600000).toISOString()
  assert.equal((await read()).freshness,'stale')
  mock.mock.mockImplementation(async()=>{throw Error()})
  assert.equal((await read()).freshness,'unavailable')
})

function mall(){
  const s=setup()
  const read=async()=> (await s.request('community',undefined,'GET')).json()
  const post=(args,ip='192.0.2.1')=>s.request('community',args,'POST',{'CF-Connecting-IP':ip})
  const call=async(name,args={})=>(await s.request('mcp',{id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}})).json()
  return {...s,read,post,call}
}
test('community requires public consent and isolates private feedback and identity',async()=>{
  const {request,post,call,send,read,db}=mall()
  await send({tool,comment:'private note'})
  const args={action:'sign_guestbook',message:'Glitch sent me',publish:true}
  for(const bad of [{publish:false},{publish:'yes'},{message:' '},{message:'a'.repeat(201)},{message:'@contact'},{message:'<div>'},{message:'192.0.2.1'},{message:'x\ny'},{client:'me'},{action:'other'}])
    assert.equal((await post({...args,...bad})).status,400)
  assert.equal((await call('sign_guestbook',{message:'private'})).error.code,-32602)
  assert.equal((await request('community',args,'POST',{Origin:'https://other.example'})).status,403)
  assert.equal((await request('community',undefined,'OPTIONS')).status,204)
  assert.equal((await post(args)).status,201)
  assert.equal((await post(args,'192.0.2.2')).status,429)
  const result=(await call('get_community')).result.structuredContent
  assert.equal(result.entries[0].message,args.message)
  assert.equal(result.entries[0].ts%3600000,0)
  assert.doesNotMatch(JSON.stringify(result),/private note|192\.0|bucket|salt|visitor|sid"/)
  assert.deepEqual((await (await request('reviews',undefined,'GET')).json()).comments,[])
  db.exec('UPDATE community SET ts=0')
  assert.deepEqual((await read()).entries,[])
})
test('feature support is ranked, expires, and prevents repeats within an hourly bucket',async()=>{
  const {call,post,db,read}=mall()
  const add=message=>call('request_feature',{message,publish:true})
  assert.equal((await add('Weather window')).result.isError,false)
  const requestId=(await read()).requests[0].requestId
  await add('Calendar')
  assert.equal((await add('weather window')).result.isError,true)
  const vote={action:'support_feature',publish:true,requestId}
  assert.equal((await post(vote)).status,429)
  assert.equal((await post(vote,'192.0.2.2')).status,201)
  assert.equal((await post(vote,'192.0.2.2')).status,429)
  assert.equal((await post({...vote,requestId:crypto.randomUUID()},'192.0.2.3')).status,429)
  assert.equal((await read()).requests[0].votes,1)
  assert.equal((await read()).requests[0].requestId,requestId)
  db.exec('UPDATE community SET ts=0')
  assert.equal((await post(vote,'192.0.2.4')).status,429)
  assert.deepEqual((await read()).requests,[])
})
test('session guide counts linked sessions once, omits checks and summarizes returning networks',async()=>{
  const {read,db}=mall()
  await read()
  const now=Date.now()
  const enter=(i,kind='connect',ok=1,client='Claude')=>db.prepare('INSERT INTO events(ts,kind,client,sid,country,ok) VALUES(?,?,?,?,?,?)').run(now,kind,client,String(i),'',ok)
  for(let i=0;i<5;i++)enter(i)
  enter(1,'discover')
  enter(2,'unknown',0)
  enter(3,'self_help')
  enter(3,'self_help')
  enter(4,'bitcoin_cycle')
  enter(4,'market_snapshot')
  enter(5,'connect',1,'Site check')
  enter('','self_help')
  for(const ts of [now,now-1800000])db.prepare("INSERT INTO signals(ts,kind,category,visitor) VALUES(?,'connect','Browser','secret')").run(ts)
  const data=await read()
  assert.deepEqual(data.taxonomy.map(x=>x.sessions),[1,1,1,1,1])
  assert.equal(data.sightings.length,1)
  assert.equal(data.sightings[0].connections,5)
  assert.equal(data.returningNetworks,1)
  assert.doesNotMatch(JSON.stringify(data),/secret|Site check/)
})
test('community hourly limit spans tools and transport, database errors fail closed',async()=>{
  const {call,post,OBS,request}=mall()
  for(let i=0;i<10;i++)assert.equal((await call('sign_guestbook',{message:'hello '+i,publish:true})).result.isError,false)
  assert.equal((await post({action:'request_feature',message:'News',publish:true})).status,429)
  OBS.batch=async()=>{throw Error()}
  assert.equal((await request('community',undefined,'GET')).status,503)
  assert.equal((await call('get_community')).error.code,-32603)
  assert.equal((await post({action:'sign_guestbook',publish:true,message:'Hi'})).status,503)
})
test('GET /community edge-caches responses with public max-age=30 and avoids repeat D1 reads',async t=>{
  const {request,OBS,pending}=mall()
  const store=new Map()
  const prev=Object.getOwnPropertyDescriptor(globalThis,'caches')
  Object.defineProperty(globalThis,'caches',{configurable:true,writable:true,value:{default:{
    async match(key){return store.get(key.url)?.clone()},
    async put(key,res){store.set(key.url,res)}
  }}})
  t.after(()=>{
    if(prev)Object.defineProperty(globalThis,'caches',prev)
    else delete globalThis.caches
  })
  let queries=0
  const origBatch=OBS.batch
  OBS.batch=async items=>{queries++;return origBatch(items)}
  const first=await request('community',undefined,'GET')
  assert.equal(first.status,200)
  assert.equal(first.headers.get('cache-control'),'public,max-age=30')
  const body1=await first.json()
  // A cold start initializes both schemas before reading the public aggregates.
  const coldBatches=queries
  assert.ok(coldBatches>0)
  assert.equal(store.size,1)
  await Promise.all(pending)
  const second=await request('community',undefined,'GET')
  assert.equal(second.status,200)
  assert.equal(second.headers.get('cache-control'),'public,max-age=30')
  assert.deepEqual(await second.json(),body1)
  assert.equal(queries,coldBatches,'cache hit must not issue any D1 batch')
  store.clear()
  assert.equal((await request('community',undefined,'GET')).status,200)
  await Promise.all(pending)
  assert.equal(queries,coldBatches+1,'a warm miss must read one aggregate batch')
  // Cache misses that error fail closed with no-store and are not cached.
  store.clear()
  OBS.batch=async()=>{throw Error('boom')}
  const err=await request('community',undefined,'GET')
  assert.equal(err.status,503)
  assert.equal(err.headers.get('cache-control'),'no-store')
  assert.equal(store.size,0)
})
