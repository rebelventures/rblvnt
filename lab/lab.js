'use strict'
function enforceHttps(loc){
 if(!loc||loc.protocol!=='http:')return false
 const h=loc.hostname
 if(h==='localhost'||h==='127.0.0.1'||h==='[::1]')return false
 if(typeof loc.replace==='function')loc.replace('https://'+loc.host+loc.pathname+loc.search+loc.hash)
 return true
}
if(typeof location!=='undefined')enforceHttps(location)
const $=id=>document.getElementById(id), form=$('entry'),filters=$('filters')
const fields=f=>Object.fromEntries([...new FormData(f)].filter(([,v])=>v))
const FIELD_LIMITS=[['title',120,'Title'],['note',2000,'Note'],['why',400,'Why'],['tags',160,'Tags'],['ref',300,'Evidence or reference']]
const norm=v=>String(v??'').replace(/\r\n/g,'\n')
function updateCount(name,max){
 const elInput=form.elements[name],badge=$('count-'+name)
 if(!elInput||!badge)return
 const len=norm(elInput.value).length,over=len-max
 badge.textContent=over>0?len.toLocaleString()+' / '+max.toLocaleString()+' (+'+over.toLocaleString()+' over)':len.toLocaleString()+' / '+max.toLocaleString()
 badge.classList.toggle('warn',over>0||len>=Math.floor(max*0.9))
 elInput.setAttribute('aria-invalid',String(over>0))
}
function updateAllCounts(){for(const [name,max] of FIELD_LIMITS)updateCount(name,max)}
function checkLimits(data){
 const problems=[]
 for(const [name,max,label] of FIELD_LIMITS){
  const len=norm(data[name]).length
  if(len>max)problems.push(label+' is '+(len-max).toLocaleString()+' over the '+max.toLocaleString()+'-character limit')
 }
 return problems
}
let token='',me,writer,before,criteria={},parent,requestId,serial=0,latestCounts=null,showHiddenRevoked=false,currentHeading='Recent entries'
function show(id,yes=true){if($(id))$(id).hidden=!yes}
function el(tag,text){const node=document.createElement(tag);node.textContent=text;return node}
function action(target,label,fn){const b=el('button',label);b.type='button';b.onclick=fn;target.append(b)}
function safe(fn){
 return async event=>{
  event?.preventDefault()
  const button=event?.submitter||event?.currentTarget
  if(button)button.disabled=true
  const msg=$($('editor').open?'error':'msg')
  msg.textContent=''
  try{await fn(event)}catch(e){msg.textContent=e.message}finally{if(button)button.disabled=false}
 }
}
async function call(op,args={}){
 const r=await fetch('https://agents.rblvnt.com/lab',{method:'POST',cache:'no-store',credentials:'include',redirect:'error',
 headers:{...(token?{Authorization:'Bearer '+token}:{}),'Content-Type':'application/json'},body:JSON.stringify({op,args})})
 if(!r.headers.get('content-type')?.includes('application/json'))throw Error('Lab service unavailable')
 const data=await r.json()
 if(!r.ok)throw Error(data.error||'Request failed')
 return data
}
function setBadge(id,value){
 const node=$(id)
 if(!node)return
 node.textContent=Number.isInteger(value)&&value>=0?String(value):''
}
function renderCounts(c){
 if(!c||typeof c!=='object')return
 latestCounts=c
 setBadge('cnt-all',c.entries)
 setBadge('cnt-tasks',c.open)
 setBadge('cnt-channel',c.unread>0?c.unread:null)
 setBadge('cnt-closed',c.closed)
 setBadge('cnt-registry',c.integrations)
 setBadge('cnt-glitch',c.glitch)
 setBadge('cnt-people',c.contributors?c.contributors.active:null)
 const strip=$('queueSummary')
 if(!strip||typeof strip.replaceChildren!=='function')return
 const items=[
  ['open','Open',c.open],
  ['claimed','Claimed',c.claimed],
  ['resolved','Pending review',c.resolved],
  ['closed','Closed',c.closed]
 ].filter(([, ,n])=>Number.isInteger(n))
 strip.replaceChildren()
 for(const [state,label,n] of items){
  const b=el('button',label+': '+n)
  b.type='button'
  b.className='queue-pill'
  if(b.dataset)b.dataset.queue=state
  b.onclick=safe(async()=>{
   show('cards',false);show('channel',false);show('skills',false);show('journal',true)
   filters.reset()
   if(filters.elements?.state)filters.elements.state.value=state
   criteria={state}
   currentHeading=label+' work'
   $('heading').textContent=currentHeading
   await load()
  })
  strip.append(b)
 }
 strip.hidden=!items.length
}
async function refreshCounts(){
 try{renderCounts(await call('counts'))}catch{}
}
$('generate').onclick=safe(async()=>{
 const k=crypto.randomUUID()+crypto.randomUUID()
 $('private').value=$('key').value=k
 $('digest').value=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(k))),n=>n.toString(16).padStart(2,'0')).join('')
 show('setup')
})
$('reveal').onclick=()=>$('private').type=$('private').type==='password'?'text':'password'
try{const old=localStorage.getItem('rblvnt-workshop-note-v1');if(old){$('old').value=old;show('legacy')}}catch{}
async function login(resume){
 token=resume?'':$('key').value.trim()
 me=await call('me',{remember:!resume&&$('remember').checked})
 writer=['owner','writer','delegate'].includes(me.role)
 $('private').value=$('key').value=''
 $('who').textContent=me.name+' · '+me.role+(me.storageBytes?' · DB '+Math.ceil(me.storageBytes/1000000)+' MB':'')
 show('gate',false);show('desk');show('lock');show('people',me.role==='owner')
 show('delegate',me.role==='delegate');show('new',writer);show('import',writer)
 for(const k of [...me.types,'status'])filters.elements.kind.add(new Option(k,k))
 if(me.counts)renderCounts(me.counts)
 if(me)showPairControls()
 await view('all')
}
$('login').onsubmit=safe(()=>login(false))
$('resume').onclick=safe(()=>login(true))
$('lock').onclick=safe(async()=>{try{await call('lock')}finally{token='';location.replace('/lab/')}})
window.onpagehide=()=>{if(me){token='';document.body.replaceChildren()}}
window.onpageshow=e=>{if(e.persisted)location.reload()}
function edit(root=null,initial=''){
 parent=root?.id
 requestId=crypto.randomUUID()
 form.reset()
 const f=form.elements
 const types=root?(writer?['comment','correction']:['comment']):me.types.filter(t=>!['comment','correction'].includes(t))
 f.kind.replaceChildren(...types.map(t=>new Option(t,t)))
 f.kind.value=root?'comment':initial?'thought':criteria.kind==='integration'?'integration':'idea'
 f.title.value=root?.title||''
 f.note.value=initial
 f.state.disabled=f.state.hidden=!!root
 $('editTitle').textContent=root?'Reply to #'+parent:'New note'
 $('error').textContent=''
 updateAllCounts()
 $('editor').showModal()
}
for(const [name,max] of FIELD_LIMITS)form.elements[name].addEventListener('input',()=>updateCount(name,max))
$('new').onclick=()=>edit()
$('import').onclick=()=>{if($('old').value.length>2000){$('msg').textContent='Copy up to 2,000 characters at a time from your local note.';return}edit(null,$('old').value)}
$('close').onclick=()=>$('editor').close()
form.onsubmit=safe(async()=>{
 const data=fields(form)
 for(const [name] of FIELD_LIMITS)if(name in data)data[name]=norm(data[name])
 const problems=checkLimits(data)
 if(problems.length)throw Error(problems.join(' · ')+'. Shorten or split into a reply.')
 if(parent)data.parent=parent
 const result=await call('add',{...data,requestId})
 $('editor').close()
 await Promise.all([view('all'),refreshCounts()])
 $('msg').textContent='Posted #'+result.id
})
function attribution(row){
 return [row.actorRole,row.reportedModel?'Self-reported model · '+row.reportedModel:''].filter(Boolean).map(v=>' · '+v).join('')
}
function render(r){
 const card=el('article',''),actions=el('div','')
 card.dataset.state=r.current
 const display=id=>id==='astra-6-3'?'Astra 6.3':id==='owner'?'Sergio':id
 const actor=display(r.actor)
 const origin=r.preparedBy?r.preparedBy+' · imported via '+r.actor:
  r.directed?'Sergio-directed (reported) · posted by '+actor:r.actor==='owner'?'Sergio · direct':actor
 card.append(el('small','#'+r.id+'  /  '+r.kind.toUpperCase()+'  ·  '+origin+attribution(r)+'  ·  '+new Date(r.ts).toLocaleString()),
 el('h3',r.title),el('p',r.note))
 if(r.why)card.append(el('p','Why · '+r.why))
 if(r.closedAt){
  const closure=el('div','')
  closure.className='closure'
  closure.append(el('small','Closed by '+display(r.closedBy)+' · '+new Date(r.closedAt).toLocaleString()),el('p',r.closeReason))
  card.append(closure)
 }
 card.append(el('small',[r.kind==='status'?r.state+' → current: '+r.current:r.current,r.holder&&display(r.holder),r.tags,r.ref].filter(Boolean).join('  /  ')))
 actions.className='actions'
 action(actions,'History #'+(r.parent||r.id),safe(async()=>{
   filters.reset();criteria={thread:r.parent||r.id};currentHeading='History #'+criteria.thread;$('heading').textContent=currentHeading;await load()
 }))
 if(!r.parent&&me?.role&&me.role!=='reader')action(actions,'Reply',()=>edit(r))
 const transition=(label,state)=>action(actions,label,safe(async()=>{
  const note=prompt(label+' #'+r.id+' · brief reason')
  if(!note?.trim())return
  if(note.length>2000)throw Error('Reason is '+(note.length-2000).toLocaleString()+' over the 2,000-character limit.')
  await call('status',{parent:r.id,state,note,latest:r.latest})
  await Promise.all([load(),refreshCounts()])
 }))
 if(!r.parent&&writer&&me&&(!r.holder||r.holder===me.name||me.role==='owner')){
   if(r.current==='open')transition('Claim','claimed')
   if(['claimed','open'].includes(r.current))transition('Resolve','resolved')
   if(['open','claimed','resolved'].includes(r.current))transition('Close','closed')
   if(r.current!=='open')transition(r.holder?'Release':['closed','resolved','archived'].includes(r.current)?'Reopen':'Open','open')
   if(!['archived','closed'].includes(r.current))transition('Archive','archived')
 }
 card.append(actions);$('list').append(card)
}
async function load(older=false){
 const seq=++serial
 const data=await call('search',{...criteria,...older?{before}:{}})
 if(seq!==serial)return
 if(!older)$('list').replaceChildren()
 data.items.forEach(render)
 if(!$('list').children.length)$('list').append(el('p',criteria.state==='closed'?'No closed tasks match this view.':'No matching entries.'))
 if(Number.isInteger(data.total))$('heading').textContent=currentHeading+' ('+data.total+')'
 before=data.before
 show('more',!!before)
}
async function view(mode){
 show('cards',mode==='cards');show('channel',mode==='channel');show('journal',mode!=='channel'&&mode!=='cards'&&mode!=='skills');show('skills',mode==='skills')
 $('once').value='';show('issued',false)
 for(const button of document.querySelectorAll('nav button'))button.classList.toggle('active',(button.dataset.view||'cards')===mode)
 if(mode==='channel')return enterChannel()
 if(mode==='cards')return roster()
 if(mode==='skills')return discover()
 filters.reset()
 if(mode==='registry')filters.elements.kind.value='integration'
 if(mode==='closed')filters.elements.state.value='closed'
 if(mode==='tasks')filters.elements.state.value='open'
 if(mode==='glitch')filters.elements.actor.value='glitch'
 criteria=fields(filters)
 currentHeading=({all:'Recent entries',tasks:'Open work',closed:'Closed work',registry:'Integration registry',glitch:'Glitch reports'})[mode]
 $('heading').textContent=currentHeading
 await load()
}
for(const b of document.querySelectorAll('nav button'))b.onclick=safe(()=>view(b.dataset.view||'cards'))
filters.onsubmit=safe(async()=>{criteria=fields(filters);currentHeading='Search results';$('heading').textContent=currentHeading;await load()})
filters.querySelector('[type=reset]').onclick=safe(()=>view('all'))
$('more').onclick=safe(()=>load(true))
$('export').onclick=safe(async()=>{
 let cursor,parts=[],total=0
 const query={...criteria}
 const file=window.showSaveFilePicker?await (await window.showSaveFilePicker({suggestedName:'lab.jsonl'})).createWritable():null
 try{
  do{
   const page=await call('search',{...query,limit:50,...cursor?{before:cursor}:{}})
   const chunk=page.items.map(r=>JSON.stringify(r)+'\n').join('')
   if(file)await file.write(chunk)
   else parts.push(chunk)
   total+=page.items.length
   cursor=page.before
   if(!file&&total>=5000&&cursor)throw Error('Large export. Use the streaming backup command in the guide.')
  }while(cursor)
  if(file)await file.close()
  else{
   const a=el('a','');a.href=URL.createObjectURL(new Blob(parts));a.download='lab.jsonl';a.click()
   setTimeout(()=>URL.revokeObjectURL(a.href),30000)
  }
  $('msg').textContent='Exported '+total+' entries'
 }catch(e){await file?.abort();throw e}
})
async function roster(){
 const rows=await call('cards',showHiddenRevoked?{includeHidden:true}:{})
 $('roster').replaceChildren()
 const activeCount=rows.filter(r=>r.active).length
 const visibleRevoked=rows.filter(r=>!r.active&&!r.hidden).length
 const hiddenCount=showHiddenRevoked?rows.filter(r=>!r.active&&r.hidden).length:(latestCounts?.contributors?.hidden??0)
 const summary=$('rosterSummary')
 if(summary){
  const parts=[activeCount+' active',visibleRevoked+' revoked']
  if(hiddenCount>0)parts.push(hiddenCount+' removed from view')
  summary.textContent=parts.join(' · ')
 }
 show('removeAllRevoked',visibleRevoked>0)
 const toggle=$('toggleHiddenRevoked')
 if(toggle){
  toggle.hidden=!(hiddenCount>0||showHiddenRevoked)
  toggle.textContent=showHiddenRevoked?'Hide removed':'Show removed ('+hiddenCount+')'
 }
 for(const r of rows){
  const label=r.name+' · '+r.role+(r.active?'':r.hidden?' · revoked · removed':' · revoked')
  const item=el('div',label);item.className=r.active?'row':'row revoked-row'
  if(r.active){
   action(item,'Revoke',safe(async()=>{if(confirm('Revoke '+r.name+'?')){await call('revoke',{name:r.name});await refreshCounts();await roster()}}))
  }else if(r.hidden){
   action(item,'Restore to list',safe(async()=>{await call('restore_revoked',{name:r.name});$('msg').textContent='Restored revoked contributor '+r.name+' to list.';await refreshCounts();await roster()}))
  }else{
   action(item,'Remove',safe(async()=>{await call('hide_revoked',{name:r.name});$('msg').textContent='Removed revoked contributor '+r.name+' from queue (ID remains reserved).';await refreshCounts();await roster()}))
  }
  $('roster').append(item)
 }
}
if($('removeAllRevoked'))$('removeAllRevoked').onclick=safe(async()=>{
 if(!confirm('Remove all revoked contributors from the Contributors queue? Their IDs stay permanently reserved and cannot be reused.'))return
 const result=await call('hide_revoked',{all:true})
 $('msg').textContent='Removed '+(result.removed??0)+' revoked contributor'+(result.removed===1?'':'s')+' from queue.'
 await refreshCounts()
 await roster()
})
if($('toggleHiddenRevoked'))$('toggleHiddenRevoked').onclick=safe(async()=>{
 showHiddenRevoked=!showHiddenRevoked
 await roster()
})
$('issue').onsubmit=safe(async()=>{
 const result=await call('issue',fields($('issue')))
 $('once').value=result.key
 show('issued')
 $('issue').reset()
 await refreshCounts()
 await roster()
})

const discovery=$('discovery')
let nextOffset,capQuery={},capRun=0
async function discover(more=false){
 const run=++capRun
 if(!more)capQuery=fields(discovery)
 const page=await call('capabilities',{...capQuery,...more?{offset:nextOffset}:{}})
 if(run!==capRun)return
 nextOffset=page.next
 $('capCount').textContent=page.total+' resources · '+new Date(page.asOf).toLocaleString()
 const list=$('capList')
 if(!more)list.replaceChildren()
 for(const item of page.items){
  const card=el('article','')
  card.dataset.state=item.availability
  card.append(el('small',item.availability.toUpperCase()+'  /  '+item.skills),el('h3',item.name),el('p',item.access),el('p','Example · '+item.example))
  for(const [label,value] of [['Capacity',item.capacity],['Cost',item.cost],['Limits',item.limits],['Source',item.ref]])card.append(el('small',label+' · '+value))
  if(item.entry){
   const actions=el('div','')
   actions.className='actions'
   action(actions,'Registry history #'+item.entry,safe(async()=>{
    await view('registry')
    filters.reset();criteria={thread:item.entry};currentHeading='History #'+item.entry;$('heading').textContent=currentHeading
    await load()
    $('heading').scrollIntoView()
   }))
   card.append(actions)
  }
  list.append(card)
 }
 show('capMore',page.next!==null)
}
discovery.onsubmit=safe(()=>discover())
$('capMore').onclick=safe(()=>discover(true))

let pageOfMail=null,mailVersion=0,retryMail
async function enterChannel(){
 $('channelStatus').textContent='Checking the team channel…'
 const {members}=await call('team')
 const select=$('recipient'),previous=select.value
 select.replaceChildren(new Option('Everyone','*'))
 for(const {name,role} of members)if(name!==me.name)select.add(new Option(name+' · '+role,name))
 if(previous)select.value=previous
 show('dispatch',me.role!=='reader')
 await refreshMail()
}
async function refreshMail(older=false){
 const version=++mailVersion,mode=$('scope').value,ticket=$('mailTicket').valueAsNumber
 const args={mode}
 if(ticket)args.ticket=ticket
 if(older)Object.assign(args,pageOfMail)
 const data=await call('inbox',args)
 if(version!==mailVersion)return
 pageOfMail={...args,before:data.before}
 const list=$('messages')
 if(!older)list.replaceChildren()
 for(const m of data.items){
   const card=el('article',''),buttons=el('div','')
   buttons.className='actions'
   const mine=m.sender!==me.name&&(m.recipient==='*'||m.recipient===me.name)
   if(mine&&!m.seen)card.dataset.state='open'
   card.append(el('small',m.sender+attribution(m)+' → '+(m.recipient==='*'?'everyone':m.recipient)+' · '+m.ts+' UTC'),el('p',m.body),buttons)
   if(m.ticket)action(buttons,'Ticket #'+m.ticket,safe(async()=>{
     $('mailTicket').value=m.ticket;$('scope').value='team';await refreshMail()
   }))
   if(me.role!=='reader'){
     if(mine&&!m.seen)action(buttons,'Acknowledge',safe(async()=>{await call('ack',{id:m.id});await Promise.all([refreshMail(),refreshCounts()])}))
     if(m.sender!==me.name)action(buttons,'Reply',()=>{
       $('recipient').value=m.sender;$('linkTicket').value=m.ticket||'';$('bodyText').focus()
     })
   }
   list.append(card)
 }
 $('channelStatus').textContent=list.childElementCount?list.childElementCount+' messages shown':'No messages here yet.'
 show('olderMail',!!data.before)
}
$('mailFilters').onsubmit=safe(()=>refreshMail())
$('olderMail').onclick=safe(()=>refreshMail(true))
$('dispatch').onsubmit=safe(async()=>{
 const args={body:$('bodyText').value.trim(),to:$('recipient').value}
 if($('linkTicket').value)args.ticket=$('linkTicket').valueAsNumber
 const payload=JSON.stringify(args)
 if(retryMail?.payload!==payload)retryMail={payload,id:crypto.randomUUID()}
 await call('send',{...args,requestId:retryMail.id})
 retryMail=null
 if($('bodyText').value.trim()===args.body)$('bodyText').value=''
 $('scope').value='team';$('mailTicket').value=args.ticket||''
 await Promise.all([refreshMail(),refreshCounts()])
})

// Never forward a credential or a caller-supplied redirect URL to ChatGPT.
const pairing=location.hash.startsWith('#connect=')&&window.self===window.top
const pairRequest=pairing?new URLSearchParams(location.hash.slice(1)).get('connect'):''
const pairParams=new URLSearchParams(pairRequest)
const callback=pairParams.get('redirect_uri')||''
const clientId=pairParams.get('client_id')||''
const nativeMatch=/^http:\/\/(127\.0\.0\.1|localhost):([1-9]\d{0,4})\/callback(?:\/[A-Za-z0-9_-]{1,128})?$/.exec(callback)
const nativePair=nativeMatch&&Number(nativeMatch[2])>=1024&&Number(nativeMatch[2])<=65535&&
 (clientId==='https://chatgpt.com/oauth/codex/client.json'||/^native-[0-9a-f]{64}$/.test(clientId))
const webPair=callback==='https://chatgpt.com/connector_platform_oauth_redirect'&&clientId==='rblvnt-chatgpt'
const issuer='https://agents.rblvnt.com'
const account=webPair?'oauth:chatgpt':nativePair?(clientId.startsWith('native-')?'oauth:local':'oauth:codex'):''
const accountLabel={'oauth:chatgpt':'ChatGPT','oauth:codex':'Codex','oauth:local':'Local MCP client'}
if(pairing){
 history.replaceState(null,'',location.pathname+location.search)
 $('pairAccount').textContent=account?accountLabel[account]+' ('+account+')':'Invalid request'
 if(nativePair){
   $('pairClient').textContent='Only approve if you selected Authenticate on this device. The response goes to '+callback+'.'
 }
 show('pair')
 $('pair').scrollIntoView()
}
function showPairControls(){
 const allowed=window.self===window.top&&me.role==='owner'
 show('managePair',allowed)
 if(allowed)refreshPairs().catch(()=>{$('pairList').textContent='Could not load OAuth clients. Reload to retry.'})
 if(!pairing)return
 const ok=allowed&&!!account
 $('pairStatus').textContent=ok?'Signed in as '+me.name+'. Review access before continuing.':'This request requires the Lab owner and a valid connection request.'
 show('approvePair',ok)
 $('pair').scrollIntoView()
}
function returnToChat(result){
 if(!webPair&&!nativePair){location.replace('/lab/');return}
 const url=new URL(callback)
 url.search=new URLSearchParams({...result,iss:issuer,state:pairParams.get('state')||''})
 location.replace(url.href)
}
$('denyPair').onclick=()=>returnToChat({error:'access_denied'})
$('approvePair').onclick=safe(async()=>{
 if(!pairing||!account||me?.role!=='owner'||window.self!==window.top)return
 try{
   const {code}=await call('connect',{request:pairRequest,approve:true,account})
   if(!code)throw Error('Restart the connection from your client.')
   show('approvePair',false)
   returnToChat({code})
 }catch(e){$('pairStatus').textContent=e.message}
})
async function refreshPairs(){
 const box=$('pairList')
 if(!box||me?.role!=='owner')return
 const {members}=await call('team')
 const active=members.filter(m=>m.name.startsWith('oauth:'))
 box.replaceChildren()
 if(!active.length){box.append(el('p','No OAuth clients currently connected.'));return}
 for(const m of active){
   const row=el('div',(accountLabel[m.name]||m.name)+' ('+m.name+') · '+m.role)
   row.className='row'
   action(row,'Disconnect',safe(async()=>{
     if(!confirm('Disconnect '+m.name+'? Other OAuth clients will stay connected.'))return
     const result=await call('disconnect_actor',{actor:m.name})
     if(result.scope!=='actor'||result.actor!==m.name||!result.disconnected)throw Error('Disconnect was not confirmed. Reload the connection list.')
     $('msg').textContent='Disconnected '+m.name+'.'
     await refreshPairs()
   }))
   box.append(row)
 }
}
$('disconnectPair').onclick=safe(async()=>{
 const phrase='DISCONNECT ALL'
 const entered=prompt('Global revocation disconnects ALL connected OAuth clients and cancels pending approvals.\n\nType '+phrase+' to confirm:')
 if(entered!==phrase)return
 await call('disconnect')
 $('msg').textContent='All OAuth clients disconnected.'
 await refreshPairs()
 $('msg').scrollIntoView()
})
