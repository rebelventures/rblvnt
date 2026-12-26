import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import worker from './worker.js'
const key=crypto.randomUUID()+crypto.randomUUID()
const sqlite=new DatabaseSync(':memory:')
const wrap=(sql,args=[])=>({
 bind:(...v)=>wrap(sql,v),run:()=>{const total=()=>sqlite.prepare("SELECT total_changes() n").get().n;const before=total();const r=sqlite.prepare(sql).run(...args);return {meta:{changes:total()-before,last_row_id:r.lastInsertRowid}}},
 all:()=>({results:sqlite.prepare(sql).all(...args)}),first:()=>sqlite.prepare(sql).get(...args)
})
const env={LAB_OWNER_SHA:createHash('sha256').update(key).digest('hex'),OBS:{prepare:wrap,batch:list=>list.map(q=>q.run())}}
async function api(op,args={},token=key,path='/lab',origin='https://rblvnt.com'){
 const r=await worker.fetch(new Request('https://agents.rblvnt.com'+path,{method:'POST',headers:{origin,Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(path==='/lab'?{op,args}:{jsonrpc:'2.0',id:1,method:op,params:args})}),env,{})
 return {code:r.status,...await r.json()}
}
test('private Lab lifecycle, FTS, task conflicts and attribution',async()=>{
 assert.equal((await api('me',{},'bad')).code,401)
 assert.equal((await api('me',{},key,'/lab','https://example.org')).code,403)
 assert.equal((await api('me')).role,'owner')
 const registry=await api('search',{kind:'integration',limit:50})
 assert.ok(registry.items.length>=35)
 const launch=await api('search',{actor:'Astra 6.3',limit:50})
 assert.equal(launch.items.length,41)
 assert.ok(launch.items.every(x=>x.actor==='migration'&&x.preparedBy==='Astra 6.3'))
 assert.equal((await api('search',{q:'thrust'})).items[0].title,'Sina Finance')
 const delegate=(await api('issue',{name:'local',role:'delegate'})).key
 const writer=(await api('issue',{name:'second',role:'writer'})).key
 const comment=(await api('issue',{name:'review',role:'commenter'})).key
 const note={kind:'idea',title:'New feature',note:'Test something',directed:'owner',state:'open',requestId:'one'}
 assert.equal((await api('add',note,writer)).code,403)
 assert.equal((await api('add',{...note,actor:'owner'},delegate)).code,400)
 const {id}=await api('add',note,delegate)
 assert.ok(id)
 assert.equal((await api('add',note,delegate)).code,409)
 const task={parent:id,state:'claimed',note:'Working'}
 const pair=await Promise.all([api('status',task,writer),api('status',task,delegate)])
 assert.deepEqual(pair.map(x=>x.code).sort(),[200,409])
 const record=(await api('search',{state:'claimed',directed:'owner'})).items[0]
 assert.equal(record.actor,'local')
 assert.equal((await api('status',{...task,state:'resolved'},record.holder==='local'?writer:delegate)).code,409)
 assert.equal((await api('add',{kind:'comment',parent:id,note:'Thanks'},comment)).code,200)
 assert.equal((await api('search',{thread:id})).items.length,3)
 assert.equal((await api('status',{...task,state:'resolved'})).code,200)
 assert.equal((await api('search',{state:'claimed'})).items.length,0)
 const p=await api('search',{limit:2})
 assert.ok((await api('search',{before:p.before})).items[0].id<p.before)
 assert.equal((await api('tools/list',{},comment,'/lab/mcp')).result.tools.length,10)
 assert.ok((await api('tools/call',{name:'lab_search',arguments:{q:'thrust'}},writer,'/lab/mcp')).result.content[0].text.includes('Sina'))
 await api('revoke',{name:'local'})
 assert.equal((await api('me',{},delegate)).code,401)
 let pending
 await worker.scheduled({}, {...env,AI:{},AI_BRIEF_ENABLED:'true',OBS:{...env.OBS,batch:list=>{if(list.length===4)throw Error('simulated');return env.OBS.batch(list)}}},{waitUntil:p=>pending=p})
 await pending
 assert.equal((await api('search',{actor:'glitch'})).items.length,1)
})
test('capabilities are private, bounded and never expose credentials',async()=>{
 await api('me')
 env.LAB_RESOURCES=JSON.stringify([{name:'Test host',skills:'offline inference',availability:'restricted',access:'Ask',capacity:'unknown',cost:'unknown',example:'test',ref:'inventory',limits:'local',key:'never-print'}])
 env.EXA_API_KEY='never-print'
 env.AI_BRIEF_ENABLED='true'
 env.EXA_FREE_CALLS='10'
 env.EXA_FREE_ONLY='true'
 env.EXA_FREE_UNTIL=new Date(Date.now()+86400000).toISOString()
 sqlite.exec("CREATE TABLE IF NOT EXISTS glitch_usage(provider TEXT PRIMARY KEY,used INTEGER,last_day INTEGER); INSERT OR REPLACE INTO glitch_usage VALUES('exa',3,1)")
 assert.equal((await api('capabilities',{},'no')).code,401)
 const result=await api('capabilities',{limit:50})
 assert.equal(result.total,40)
 assert.ok(!JSON.stringify(result).includes('never-print'))
 assert.match(result.items.find(x=>x.name==='Exa').capacity,/7 remaining/)
 assert.equal((await api('capabilities',{q:'offline inference'})).items[0].name,'Test host')
 assert.equal((await api('capabilities',{q:'web search',availability:'unavailable'})).items[0].name,'Tavily')
 const reader=(await api('issue',{name:'readtest',role:'reader'})).key
 const rpc=await api('tools/call',{name:'lab_capabilities',arguments:{q:'sql storage'}},reader,'/lab/mcp')
 assert.match(rpc.result.content[0].text,/Cloudflare D1/)
 assert.equal((await api('capabilities',{limit:2})).next,2)
})
test('contributor resume is opt-in and excludes owner, MCP and foreign origins',async()=>{
 const d=(await api('issue',{name:'test-resume',role:'delegate'})).key
 const browser=(token,cookie='',origin='https://rblvnt.com',path='/lab',op='me')=>worker.fetch(new Request('https://agents.rblvnt.com'+path,{method:'POST',headers:{origin,cookie,...token?{Authorization:'Bearer '+token}:{},'Content-Type':'application/json'},body:JSON.stringify({op,args:{remember:true}})}),env,{})
 assert.equal((await browser(key)).headers.get('set-cookie'),null)
 const cookie=(await browser(d)).headers.get('set-cookie')
 assert.match(cookie,/Secure; HttpOnly; SameSite=Strict/)
 assert.equal((await browser(null,cookie)).status,200)
 assert.equal((await browser(null,cookie,'https://evil.com')).status,403)
 assert.equal((await browser(null,cookie,'https://rblvnt.com','/lab/mcp')).status,401)
 assert.match((await browser(null,cookie,undefined,undefined,'lock')).headers.get('set-cookie'),/Max-Age=0/)
 await api('revoke',{name:'test-resume'})
 assert.equal((await browser(null,cookie)).status,401)
})
test('owner post returns the event ID despite extra writes from indexing triggers',async()=>{
 const before=sqlite.prepare('SELECT total_changes() n').get().n
 const args={kind:'report',title:'Tested deployment',note:'Sanity check',requestId:'test-owner'}
 const post=await api('add',args)
 assert.equal(post.code,200)
 assert.ok(sqlite.prepare('SELECT total_changes() n').get().n-before>1)
 assert.equal((await api('search',{id:post.id})).items[0].title,args.title)
 assert.equal((await api('add',args)).code,409)
 assert.equal((await api('search',{q:'sanity'})).items.length,1)
})
test('close, query and reopen with history, stale writes and claim ownership',async()=>{
 const token=(await api('issue',{name:'closer',role:'writer'})).key
 const other=(await api('issue',{name:'other-closer',role:'writer'})).key
 const {id:parent}=await api('add',{kind:'roadmap',state:'open',title:'Closure test',note:'Finish this task'})
 const close={parent,state:'closed',note:'Verified complete'}
 const claim=await api('status',{...close,state:'claimed'},token)
 assert.equal((await api('status',close,other)).code,409)
 assert.equal((await api('status',{...close,latest:parent},token)).code,409)
 assert.equal((await api('status',{...close,note:''},token)).code,400)
 const done=await api('status',{...close,latest:claim.id},token)
 assert.equal(done.code,200)
 const closed=(await api('search',{state:'closed',q:'closure'})).items[0]
 assert.equal(closed.id,parent)
 assert.equal(closed.closedBy,'closer')
 assert.equal(closed.closeReason,close.note)
 assert.ok(closed.closedAt&&!closed.holder)
 assert.equal((await api('search',{state:'open',id:parent})).items.length,0)
 assert.equal((await api('status',close)).code,409)
 assert.equal((await api('status',{...close,state:'resolved'})).code,409)
 const rpc=await api('tools/call',{name:'lab_status',arguments:{parent,state:'open',note:'Recheck'}},token,'/lab/mcp')
 assert.ok(!rpc.result.isError)
 assert.equal((await api('search',{state:'closed',id:parent})).items.length,0)
 assert.equal((await api('search',{state:'open',id:parent})).items[0].closedAt,undefined)
 assert.equal((await api('search',{thread:parent})).items.length,4)
 assert.equal((await api('status',close)).code,200)
})
test('cookie-free sessions, team delivery, isolation, paging, duplicate retries and revocation',async()=>{
 await api('me')
 const issue=async(name,role)=>(await api('issue',{name,role})).key
 const a=await issue('client-a','delegate'), b=await issue('client-b','writer'), c=await issue('client-c','commenter'), reader=await issue('observer','reader')
 const rpc=async(token,name,args={})=>{
   const res=await api('tools/call',{name,arguments:args},token,'/lab/mcp')
   assert.equal(res.code,200)
   assert.ok(!res.result.isError,res.result.content[0].text)
   return JSON.parse(res.result.content[0].text)
 }
 assert.equal((await rpc(a,'lab_brief')).name,'client-a')
 const {id:ticket,actor}=await rpc(a,'lab_add',{kind:'priority',title:'Demo',note:'Handoff',state:'open'})
 assert.equal(actor,'client-a')
 assert.equal((await rpc(b,'lab_brief')).open.items[0].id,ticket)
 assert.equal((await rpc(a,'lab_search',{id:ticket})).items[0].actor,actor)
 assert.ok(!JSON.stringify(await rpc(a,'lab_team')).includes('digest'))
 const msg={ticket,to:'client-b',body:'Review',requestId:'abc'}
 for(const arg of [{sender:'owner'},{ticket:999999},{body:'x'.repeat(601)},{to:'missing'},{requestId:''}])
   assert.equal((await api('send',{...msg,...arg},a)).code,400)
 assert.equal((await api('send',msg,reader)).code,403)
 const direct=await rpc(a,'lab_send',msg)
 assert.deepEqual(await rpc(a,'lab_send',msg),direct)
 assert.equal((await api('send',{...msg,body:'different'},a)).code,409)
 assert.equal((await api('ack',{id:direct.id},c)).code,404)
 const all=await rpc(a,'lab_send',{...msg,to:'*',requestId:'def'})
 const page=await rpc(b,'lab_inbox',{limit:1})
 assert.equal(page.before,all.id)
 assert.equal((await rpc(b,'lab_inbox',{before:page.before})).items[0].id,direct.id)
 for(const id of [direct.id,all.id,all.id])await rpc(b,'lab_ack',{id})
 assert.equal((await rpc(b,'lab_brief')).inbox.items.length,0)
 assert.equal((await rpc(c,'lab_inbox')).items.length,1)
 assert.equal((await rpc(a,'lab_inbox',{mode:'team',ticket})).items.length,2)
 assert.equal((await api('search',{q:'Review',thread:ticket},a)).items.length,0)
 await api('revoke',{name:'client-a'})
 assert.equal((await api('tools/list',{},a,'/lab/mcp')).code,401)
})

test('ChatGPT consent, PKCE, scoped sessions, renewal and disconnect',async()=>{
 const base='https://agents.rblvnt.com',resource=base+'/lab/mcp',redirect_uri='https://chatgpt.com/connector_platform_oauth_redirect'
 const delegate=(await api('issue',{name:'astra-6-3',role:'delegate'})).key
 const other=(await api('issue',{name:'outsider',role:'writer'})).key
 const fetchLab=(path,init)=>worker.fetch(new Request(base+path,init),env,{})
 const unauth=await fetchLab('/lab/mcp',{method:'POST'})
 assert.match(unauth.headers.get('WWW-Authenticate'),/oauth-protected-resource/)
 assert.equal((await (await fetchLab('/.well-known/oauth-protected-resource/lab/mcp')).json()).resource,resource)
 const verifier=crypto.randomUUID()+crypto.randomUUID()
 const common={client_id:'rblvnt-chatgpt',resource}
 const auth={...common,response_type:'code',state:'session-1',redirect_uri,scope:'lab',code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')}
 const start=async(extra={})=>fetchLab('/lab/authorize?'+new URLSearchParams({...auth,...extra}))
 for(const a of [{redirect_uri:'https://example.org'},{scope:'owner'},{code_challenge_method:'plain'},{resource:base}])assert.equal((await start(a)).status,400)
 const response=await start()
 assert.equal(response.status,302)
 const request=decodeURIComponent(new URL(response.headers.get('Location')).hash.slice(9))
 const consent=async(token,raw=request,account='oauth:chatgpt')=>fetchLab('/lab',{method:'POST',headers:{Origin:'https://rblvnt.com',Authorization:'Bearer '+token,Cookie:response.headers.get('Set-Cookie').split(';')[0],'Content-Type':'application/json'},body:JSON.stringify({op:'connect',args:{request:raw,approve:true,account}})})
 assert.equal((await consent(other)).status,403)
 assert.equal((await consent(delegate)).status,403)
 assert.equal((await consent(key,request+'&state=changed')).status,403)
 assert.equal((await consent(key,request,'owner')).status,400)
 assert.equal((await api('connect',{request,approve:true},delegate)).code,403)
 const {code}=await (await consent(key)).json()
 assert.ok(code)
 const exchange=async fields=>(await fetchLab('/lab/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','Content-Length':String(new URLSearchParams(fields).toString().length)},body:new URLSearchParams(fields)})).json()
 const grant={...common,grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri}
 assert.equal((await exchange({...grant,code_verifier:'x'.repeat(50)})).error,'invalid_grant')
 const first=await exchange(grant)
 assert.ok(first.access_token)
 assert.equal((await exchange(grant)).error,'invalid_grant')
 const call=async(token,name,args={})=>api('tools/call',{name,arguments:args},token,'/lab/mcp')
 assert.equal((await api('me',{},first.access_token)).code,401)
 const brief=await call(first.access_token,'lab_brief')
 assert.equal(JSON.parse(brief.result.content[0].text).name,'oauth:chatgpt')
 const renew={...common,grant_type:'refresh_token',refresh_token:first.refresh_token}
 const next=await exchange(renew)
 assert.equal((await exchange(renew)).error,'invalid_grant')
 assert.equal((await call(first.access_token,'lab_inbox')).code,401)
 const sent=await call(next.access_token,'lab_send',{to:'*',body:'Test',requestId:'oauth-1'})
 assert.equal(JSON.parse(sent.result.content[0].text).sender,'oauth:chatgpt')
 assert.equal((await api('disconnect',{},other)).code,403)
 assert.equal((await api('disconnect',{},delegate)).code,403)
 assert.equal((await api('disconnect')).disconnected,true)
 assert.equal((await call(next.access_token,'lab_inbox')).code,401)
 assert.equal((await exchange({...renew,refresh_token:next.refresh_token})).error,'invalid_grant')
})

test('native MCP Auto and dynamic registration bind the exact loopback callback and client',async()=>{
 await api('me')
 if(!sqlite.prepare("SELECT name FROM lab_cards WHERE name='astra-6-3'").get())await api('issue',{name:'astra-6-3',role:'delegate'})
 const host='https://agents.rblvnt.com',resource=host+'/lab/mcp'
 const run=(path,init)=>worker.fetch(new Request(host+path,init),env,{})
 const post=(path,data,type='application/json',headers={})=>run(path,{method:'POST',headers:{'Content-Type':type,'Content-Length':String(data.length),...headers},body:data})
 const discovery=await (await run('/.well-known/oauth-authorization-server')).json()
 assert.equal(discovery.client_id_metadata_document_supported,true)
 const register=uri=>post('/lab/register',JSON.stringify({redirect_uris:[uri],token_endpoint_auth_method:'none',scope:'lab',application_type:'native'}))
 for(const uri of ['http://localhost:3000/callback?target=evil','http://localhost:3000@invalid.com/callback','http://localhost:65536/callback','https://example.org/callback','http://127.0.0.1:80/callback'])
   assert.equal((await register(uri)).status,400)
 const redirect_uri='http://127.0.0.1:48000/callback'
 const registration=await register(redirect_uri)
 assert.equal(registration.status,201)
 const dynamic=(await registration.json()).client_id
 const profile='https://chatgpt.com/oauth/codex/client.json'
 for(const client_id of [profile,dynamic]){
   const verifier=crypto.randomUUID()+crypto.randomUUID()
   const params={resource,client_id,redirect_uri,scope:'lab',response_type:'code',state:'test',code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')}
   const authorize=extra=>run('/lab/authorize?'+new URLSearchParams({...params,...extra}))
   assert.equal((await authorize({client_id:'https://example.org/meta'})).status,400)
   if(client_id===dynamic)assert.equal((await authorize({redirect_uri:'http://localhost:48000/callback'})).status,400)
   const auth=await authorize({})
   assert.equal(auth.status,302)
   const request=decodeURIComponent(new URL(auth.headers.get('Location')).hash.slice(9))
   const account=client_id===profile?'oauth:codex':'oauth:local'
   const consent=await post('/lab',JSON.stringify({op:'connect',args:{approve:true,request,account}}),'application/json',{Origin:'https://rblvnt.com',Authorization:'Bearer '+key,Cookie:auth.headers.get('Set-Cookie').split(';')[0]})
   const {code}=await consent.json()
   assert.ok(code)
   const token=extra=>post('/lab/token',new URLSearchParams({resource,client_id,redirect_uri,code,code_verifier:verifier,grant_type:'authorization_code',...extra}).toString(),'application/x-www-form-urlencoded')
   assert.equal((await token({client_id:client_id===profile?dynamic:profile})).status,400)
   assert.equal((await token({redirect_uri:'http://127.0.0.1:48001/callback'})).status,400)
   const result=await (await token({})).json()
   assert.ok(result.access_token)
   const rpc=await api('tools/call',{name:'lab_brief',arguments:{}},result.access_token,'/lab/mcp')
   assert.equal(JSON.parse(rpc.result.content[0].text).name,account)
   const note=await api('tools/call',{name:'lab_add',arguments:{title:'Client identity',kind:'report',note:'Example',reportedModel:'Example 2.1'}},result.access_token,'/lab/mcp')
   const posted=JSON.parse(note.result.content[0].text)
   assert.equal(posted.actor,account)
   assert.equal(posted.actorRole,'delegate')
   const entry=(await api('search',{id:posted.id})).items[0]
   assert.equal(entry.reportedModel,'Example 2.1')
   assert.equal(entry.actor,account)
   assert.ok((await api('team')).members.some(m=>m.name===account))
   const msg=await api('send',{to:account,body:'Review the report',requestId:account})
   const inbox=await api('tools/call',{name:'lab_inbox',arguments:{}},result.access_token,'/lab/mcp')
   assert.equal(JSON.parse(inbox.result.content[0].text).items[0].id,msg.id)
   assert.equal((await token({grant_type:'refresh_token',refresh_token:result.refresh_token,client_id:'rblvnt-chatgpt'})).status,400)
   assert.equal((await token({grant_type:'refresh_token',refresh_token:result.refresh_token})).status,200)
   await api('disconnect')
 }
})

test('separate account, permission and optional reported model on each write',async()=>{
 await api('me')
 const {key:writer}=await api('issue',{name:'author-b',role:'writer'})
 const note={title:'Attribution',kind:'priority',state:'open',note:'A task'}
 for(const override of [{actorRole:'owner'},{actor:'astra-6-3'},{reportedModel:'bad\nmodel'},{reportedModel:'X'.repeat(81)}])
   assert.equal((await api('add',{...note,...override},writer)).code,400)
 const {id}=await api('add',note,writer)
 const status=await api('status',{parent:id,note:'Claiming',state:'claimed',reportedModel:'Model A 1.1'},writer)
 const {items}=await api('search',{thread:id})
 assert.equal(items[0].id,status.id)
 assert.equal(items[0].reportedModel,'Model A 1.1')
 assert.equal(items[0].actorRole,'writer')
 assert.equal(items[1].reportedModel,undefined)
 assert.equal(items[1].holder,'author-b')
 const message={body:'Ready',ticket:id,to:'*',requestId:'same',reportedModel:'Model B 1.2'}
 await api('send',message,writer)
 assert.equal((await api('send',{...message,reportedModel:'Different'},writer)).code,409)
 const mail=(await api('inbox',{ticket:id})).items[0]
 assert.equal(mail.sender,'author-b')
 assert.equal(mail.actorRole,'writer')
 assert.equal(mail.reportedModel,'Model B 1.2')
 assert.equal((await api('issue',{name:'oauth:codex',role:'writer'})).code,400)
})
test('pre-upgrade OAuth access is neutral and remains revocable',async()=>{
 await api('me')
 if(!sqlite.prepare("SELECT 1 FROM lab_cards WHERE name='astra-6-3'").get())await api('issue',{name:'astra-6-3',role:'delegate'})
 await api('disconnect')
 const access='la_'+crypto.randomUUID()+crypto.randomUUID()
 sqlite.prepare("INSERT INTO lab_oauth_session VALUES('astra-6-3',?,NULL,?,?)").run(createHash('sha256').update(access).digest('hex'),Date.now(),Date.now())
 const brief=()=>api('tools/call',{name:'lab_brief',arguments:{}},access,'/lab/mcp')
 assert.equal(JSON.parse((await brief()).result.content[0].text).name,'oauth:legacy')
 await api('revoke',{name:'astra-6-3'})
 assert.equal((await brief()).code,401)
})
test('Lab API and OAuth endpoints reject plain-HTTP requests with 403',async()=>{
 for(const [path,method,body] of [
  ['/lab','POST',JSON.stringify({op:'brief'})],
  ['/lab/mcp','POST',JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})],
  ['/lab/authorize','GET',undefined],
  ['/lab/token','POST','grant_type=authorization_code']
 ]){
  const headers=body?{'Content-Type':path==='/lab/token'?'application/x-www-form-urlencoded':'application/json'}:{}
  const r=await worker.fetch(new Request('http://agents.rblvnt.com'+path,{method,headers,body}),env,{})
  assert.equal(r.status,403)
  assert.deepEqual(await r.json(),{error:'HTTPS required'})
 }
})
test('concurrent OAuth clients stay active, replace only same actor, and support targeted or global disconnect',async()=>{
 await api('me')
 await api('disconnect')
 const writer=(await api('issue',{name:'oauth-tester',role:'writer'})).key
 const host='https://agents.rblvnt.com',resource=host+'/lab/mcp'
 const run=(path,init)=>worker.fetch(new Request(host+path,init),env,{})
 const post=(path,data,type='application/json',headers={})=>run(path,{method:'POST',headers:{'Content-Type':type,'Content-Length':String(data.length),...headers},body:data})
 const approve=async({client_id,redirect_uri,account})=>{
  const verifier=crypto.randomUUID()+crypto.randomUUID()
  const params={resource,client_id,redirect_uri,scope:'lab',response_type:'code',state:'multi-'+account,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')}
  const auth=await run('/lab/authorize?'+new URLSearchParams(params))
  assert.equal(auth.status,302)
  const raw=decodeURIComponent(new URL(auth.headers.get('Location')).hash.slice(9))
  const consent=await post('/lab',JSON.stringify({op:'connect',args:{approve:true,request:raw,account}}),'application/json',{Origin:'https://rblvnt.com',Authorization:'Bearer '+key,Cookie:auth.headers.get('Set-Cookie').split(';')[0]})
  assert.equal(consent.status,200)
  const {code}=await consent.json()
  assert.ok(code)
  return {client_id,redirect_uri,code,verifier}
 }
 const exchange=async({client_id,redirect_uri,code,verifier})=>{
  const res=await post('/lab/token',new URLSearchParams({resource,client_id,redirect_uri,code,code_verifier:verifier,grant_type:'authorization_code'}).toString(),'application/x-www-form-urlencoded')
  assert.equal(res.status,200)
  return res.json()
 }
 const chatgptClient={client_id:'rblvnt-chatgpt',redirect_uri:'https://chatgpt.com/connector_platform_oauth_redirect',account:'oauth:chatgpt'}
 const codexClient={client_id:'https://chatgpt.com/oauth/codex/client.json',redirect_uri:'http://127.0.0.1:48002/callback',account:'oauth:codex'}
 // Concurrent pending approvals do not overwrite each other.
 const pendingChatgpt=await approve(chatgptClient)
 const pendingCodex=await approve(codexClient)
 const chatgpt1=await exchange(pendingChatgpt)
 const codex=await exchange(pendingCodex)
 const call=(token,name,args={})=>api('tools/call',{name,arguments:args},token,'/lab/mcp')
 assert.equal(JSON.parse((await call(chatgpt1.access_token,'lab_brief')).result.content[0].text).name,'oauth:chatgpt')
 assert.equal(JSON.parse((await call(codex.access_token,'lab_brief')).result.content[0].text).name,'oauth:codex')
 // Both appear in lab_team and both are valid lab_send recipients.
 const teamNames=(await api('team')).members.map(m=>m.name)
 assert.ok(teamNames.includes('oauth:chatgpt'))
 assert.ok(teamNames.includes('oauth:codex'))
 const msgGpt=await api('send',{to:'oauth:chatgpt',body:'Hello ChatGPT',requestId:'multi-oauth-chatgpt'})
 const msgCodex=await api('send',{to:'oauth:codex',body:'Hello Codex',requestId:'multi-oauth-codex'})
 assert.ok(msgGpt.id&&msgCodex.id)
 assert.equal(JSON.parse((await call(chatgpt1.access_token,'lab_inbox')).result.content[0].text).items[0].id,msgGpt.id)
 assert.equal(JSON.parse((await call(codex.access_token,'lab_inbox')).result.content[0].text).items[0].id,msgCodex.id)
 // Re-connecting oauth:chatgpt replaces only oauth:chatgpt without evicting oauth:codex.
 const chatgpt2=await exchange(await approve(chatgptClient))
 assert.equal((await call(chatgpt1.access_token,'lab_brief')).code,401)
 assert.equal(JSON.parse((await call(chatgpt2.access_token,'lab_brief')).result.content[0].text).name,'oauth:chatgpt')
 assert.equal(JSON.parse((await call(codex.access_token,'lab_brief')).result.content[0].text).name,'oauth:codex')
 // Targeted disconnect enforces owner auth and actor allowlist, revoking only the target actor.
 assert.equal((await api('disconnect',{actor:'oauth:codex'},writer)).code,403)
 assert.equal((await api('disconnect',{actor:'owner'})).code,400)
 assert.equal((await api('disconnect',{actor:'oauth:unknown'})).code,400)
 const waiting=await approve(codexClient)
 const otherWaiting=await approve(chatgptClient)
 assert.equal((await api('disconnect_actor',{})).code,400)
 assert.equal((await api('disconnect_actor',{actor:'oauth:codex'},writer)).code,403)
 assert.equal((await call(codex.access_token,'lab_brief')).code,200)
 const scoped=await api('disconnect_actor',{actor:'oauth:codex'})
 assert.deepEqual({disconnected:scoped.disconnected,scope:scoped.scope,actor:scoped.actor},{disconnected:true,scope:'actor',actor:'oauth:codex'})
 assert.equal((await call(codex.access_token,'lab_brief')).code,401)
 assert.equal(JSON.parse((await call(chatgpt2.access_token,'lab_brief')).result.content[0].text).name,'oauth:chatgpt')
 assert.equal((await api('send',{to:'oauth:codex',body:'Should fail',requestId:'multi-oauth-codex-revoked'})).code,400)
 const rejected=await post('/lab/token',new URLSearchParams({resource,client_id:waiting.client_id,redirect_uri:waiting.redirect_uri,code:waiting.code,code_verifier:waiting.verifier,grant_type:'authorization_code'}).toString(),'application/x-www-form-urlencoded')
 assert.equal(rejected.status,400)
 assert.equal((await rejected.json()).error,'invalid_grant')
 const remaining=await exchange(otherWaiting)
 assert.equal((await call(remaining.access_token,'lab_brief')).code,200)
 assert.equal((await api('disconnect',{actor:'oauth:local'})).scope,'actor')
 // Global disconnect remains backward-compatible and revokes all remaining OAuth sessions.
 const global=await api('disconnect')
 assert.deepEqual({disconnected:global.disconnected,scope:global.scope},{disconnected:true,scope:'all'})
 assert.equal((await call(remaining.access_token,'lab_brief')).code,401)
 assert.ok(!(await api('team')).members.some(m=>m.name.startsWith('oauth:')))
})
test('scoped MCP lab_status for ChatGPT Desk enforces transitions, verification, idempotency, and role boundaries',async()=>{
 await api('me')
 const desk=(await api('issue',{name:'chatgpt-desk',role:'writer'})).key
 const eng=(await api('issue',{name:'desk-eng',role:'writer'})).key
 const commenter=(await api('issue',{name:'desk-commenter',role:'commenter'})).key
 const reader=(await api('issue',{name:'desk-reader',role:'reader'})).key
 const call=(token,name,args={})=>api('tools/call',{name,arguments:args},token,'/lab/mcp')
 // Native MCP tools/list exposes lab_status with explicit state enum and non-destructive annotation to writer only.
 const deskTools=(await api('tools/list',{},desk,'/lab/mcp')).result.tools
 const statusTool=deskTools.find(t=>t.name==='lab_status')
 assert.ok(statusTool)
 assert.deepEqual(statusTool.inputSchema.properties.state,{type:'string',enum:['claimed','open','resolved','closed','archived']})
 assert.equal(statusTool.annotations.readOnlyHint,false)
 assert.equal(statusTool.annotations.destructiveHint,false)
 assert.ok(!deskTools.some(t=>['lab_cards','lab_issue','lab_revoke','lab_connect','lab_disconnect'].includes(t.name)))
 assert.ok(!(await api('tools/list',{},reader,'/lab/mcp')).result.tools.some(t=>t.name==='lab_status'))
 assert.ok(!(await api('tools/list',{},commenter,'/lab/mcp')).result.tools.some(t=>t.name==='lab_status'))
 // Engineer claims and resolves an open ticket; ChatGPT Desk closes verified work via MCP with idempotency and state verification.
 const {id:ticket}=await api('add',{kind:'roadmap',state:'open',title:'Desk hygiene test',note:'Verify scoped status updates'},desk)
 const claimed=await api('status',{parent:ticket,state:'claimed',note:'Engineer working'},eng)
 assert.equal(claimed.code,200)
 assert.equal(claimed.holder,'desk-eng')
 // ChatGPT Desk cannot override an active claim held by another contributor.
 const conflict=await call(desk,'lab_status',{parent:ticket,state:'closed',note:'Cannot hijack claim',latest:claimed.id})
 assert.equal(conflict.result.isError,true)
 assert.equal((await api('status',{parent:ticket,state:'closed',note:'Cannot override'},desk)).code,409)
 const resolved=await api('status',{parent:ticket,state:'resolved',note:'Ready for product close',latest:claimed.id},eng)
 assert.equal(resolved.code,200)
 assert.equal(resolved.current,'resolved')
 assert.equal(resolved.holder,null)
 assert.equal((await api('status',{parent:ticket,state:'claimed',note:'Reopen first'},desk)).code,409)
 const closeArgs={parent:ticket,state:'closed',note:'Verified complete',ref:'PR#99',latest:resolved.id,requestId:'desk-close-1',reportedModel:'ChatGPT Desk'}
 const closeRpc=await call(desk,'lab_status',closeArgs)
 assert.ok(!closeRpc.result.isError,closeRpc.result.content[0].text)
 const closed=JSON.parse(closeRpc.result.content[0].text)
 assert.equal(closed.parent,ticket)
 assert.equal(closed.actor,'chatgpt-desk')
 assert.equal(closed.actorRole,'writer')
 assert.equal(closed.reportedModel,'ChatGPT Desk')
 assert.equal(closed.previousState,'resolved')
 assert.equal(closed.state,'closed')
 assert.equal(closed.current,'closed')
 assert.equal(closed.holder,null)
 assert.equal(closed.latest,closed.id)
 assert.equal((await api('status',{parent:ticket,state:'archived',note:'Reopen first'},desk)).code,409)
 // Idempotent retry with same requestId succeeds and returns the verified state without duplicating history.
 const retryRpc=await call(desk,'lab_status',closeArgs)
 assert.ok(!retryRpc.result.isError,retryRpc.result.content[0].text)
 const retried=JSON.parse(retryRpc.result.content[0].text)
 assert.equal(retried.id,closed.id)
 assert.equal(retried.current,'closed')
 assert.equal(retried.idempotent,true)
 // Reusing the same requestId for a different payload fails with conflict.
 const reuseRpc=await call(desk,'lab_status',{...closeArgs,state:'open',note:'Different payload'})
 assert.equal(reuseRpc.result.isError,true)
 assert.match(reuseRpc.result.content[0].text,/Reused requestId/)
 // Reopening closed work succeeds and returns verified open state.
 const reopenRpc=await call(desk,'lab_status',{parent:ticket,state:'open',note:'Reopen for follow-up',latest:closed.latest,requestId:'desk-reopen-1'})
 assert.ok(!reopenRpc.result.isError,reopenRpc.result.content[0].text)
 const reopened=JSON.parse(reopenRpc.result.content[0].text)
 assert.equal(reopened.previousState,'closed')
 assert.equal(reopened.current,'open')
 // Unauthorized transitions and role/admin boundaries are rejected server-side.
 assert.equal((await api('status',{parent:ticket,state:'closed',note:'Reader blocked'},reader)).code,403)
 assert.equal((await api('status',{parent:ticket,state:'closed',note:'Commenter blocked'},commenter)).code,403)
 assert.equal((await api('status',{parent:ticket,state:'closed',note:'Writer cannot direct',directed:'owner'},desk)).code,403)
 assert.equal((await api('status',{parent:ticket,state:'closed',note:'Cannot spoof',actor:'owner'},desk)).code,400)
 // Disallowed transitions from info, archived, closed, and resolved states.
 const info=await api('add',{kind:'decision',state:'info',title:'Info record',note:'Reference only',why:'Exercise informational record transitions'},desk)
 assert.equal(info.code,200)
 const infoId=info.id
 assert.equal((await api('status',{parent:infoId,state:'resolved',note:'Invalid info->resolved'},desk)).code,409)
 assert.equal((await api('status',{parent:infoId,state:'closed',note:'Invalid info->closed'},desk)).code,409)
 const archived=await api('status',{parent:infoId,state:'archived',note:'Retire info'},desk)
 assert.equal(archived.code,200)
 assert.equal(archived.current,'archived')
 for(const bad of ['resolved','closed','claimed']){
  assert.equal((await api('status',{parent:infoId,state:bad,note:'Invalid archived->'+bad},desk)).code,409)
 }
 assert.equal((await api('status',{parent:infoId,state:'open',note:'Reopen archived'},desk)).code,200)
 // Writer has zero credential or OAuth administration privileges.
 for(const [op,args] of [['cards',{}],['issue',{name:'rogue',role:'writer'}],['revoke',{name:'desk-eng'}],['disconnect',{}],['disconnect_actor',{actor:'oauth:codex'}]]){
  assert.equal((await api(op,args,desk)).code,403)
 }
})

test('duplicate status requests share one event and a late retry cannot undo a reopen',{timeout:5000},async t=>{
 const token=(await api('issue',{name:'desk-retries',role:'writer'})).key
 const {id:parent}=await api('add',{kind:'roadmap',title:'Retry verification',note:'Check concurrency',state:'open'},token)
 const args={parent,latest:parent,state:'closed',note:'Complete',requestId:'same-close'}
 const post=changes=>api('status',{...args,...changes},token)
 // Pause both initial reads before either insert, as on concurrent D1 requests.
 const barrier=Promise.withResolvers()
 let reads=0
 const prepare=env.OBS.prepare
 t.mock.method(env.OBS,'prepare',sql=>{
   const query=prepare(sql)
   if(!sql.includes('FROM lab_log WHERE nonce=?')||!sql.includes('actorRole'))return query
   return {bind(...args){return {async first(){
     const row=query.bind(...args).first()
     if(++reads===2)barrier.resolve()
     await barrier.promise
     return row
   }}}}
 })
 const results=await Promise.all([post(),post()])
 assert.ok(reads>=3)
 assert.deepEqual(results.map(r=>r.code),[200,200])
 const first=results.find(r=>!r.idempotent)
 assert.ok(first)
 assert.equal(results.find(r=>r.idempotent).id,first.id)
 const reopen=await post({state:'open',latest:first.id,requestId:'reopen',note:'Revisit'})
 assert.equal(reopen.current,'open')
 const replay=await post()
 assert.equal(replay.id,first.id)
 assert.equal(replay.latest,reopen.id)
 assert.equal(replay.current,'open')
 assert.equal(replay.state,'closed')
 assert.equal(replay.idempotent,true)
 assert.equal((await post({latest:reopen.id})).code,409)
 assert.equal((await post({ref:'different evidence'})).code,409)
 assert.equal((await post({requestId:''})).code,400)
 assert.equal((await post({requestId:'stale-close'})).code,409)
 assert.equal((await api('search',{thread:parent},token)).items.length,3)
})
