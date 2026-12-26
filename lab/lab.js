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
let token='',me,writer,reviewer,before,criteria={},parent,requestId,serial=0,latestCounts=null,showHiddenRevoked=false,currentHeading='Recent entries'
function show(id,yes=true){const n=$(id);if(n)n.hidden=!yes}
function el(tag,text){const node=document.createElement(tag);node.textContent=text;return node}
function badge(target,text,tone=''){const b=el('span',text);b.className=tone?'badge '+tone:'badge';target.append(b)}
function action(target,label,fn){const b=el('button',label);b.type='button';b.onclick=fn;target.append(b)}
function bind(id,prop,fn){const n=$(id);if(n)n[prop]=fn}
function parseIdList(raw){
 return [...new Set(String(raw||'').split(/[\s,#]+/).map(s=>Number(s.trim())).filter(n=>Number.isSafeInteger(n)&&n>0))]
}
function safe(fn){
 return async event=>{
  event?.preventDefault()
  const button=event?.submitter||event?.currentTarget
  if(button)button.disabled=true
  const msg=$($('editor')?.open?'error':$('reviewDialog')?.open?'reviewError':$('serviceDialog')?.open?'serviceError':'msg')
  if(msg)msg.textContent=''
  try{await fn(event)}catch(e){if(msg)msg.textContent=e.message}finally{if(button)button.disabled=false}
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
   show('cards',false);show('channel',false);show('skills',false);show('researchView',false);show('servicesView',false);show('journal',true)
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
 reviewer=['owner','delegate'].includes(me.role)
 $('private').value=$('key').value=''
 $('who').textContent=me.name+' · '+me.role+(me.storageBytes?' · DB '+Math.ceil(me.storageBytes/1000000)+' MB':'')
 show('gate',false);show('desk');show('lock');show('people',me.role==='owner')
 show('delegate',me.role==='delegate');show('new',writer);show('import',writer);show('addService',writer)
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
for(const [name,max] of FIELD_LIMITS)if(typeof form?.elements?.[name]?.addEventListener==='function')form.elements[name].addEventListener('input',()=>updateCount(name,max))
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
function displayActor(id){return id==='astra-6-3'?'Astra 6.3':id==='owner'?'Sergio':id}
async function openThread(id){
 await view('all')
 filters.reset();criteria={thread:id};currentHeading='History #'+id;$('heading').textContent=currentHeading
 await load()
 if(typeof $('heading')?.scrollIntoView==='function')$('heading').scrollIntoView()
}
function render(r){
 const card=el('article',''),actions=el('div','')
 card.dataset.state=r.current
 const actor=displayActor(r.actor)
 const origin=r.preparedBy?r.preparedBy+' · imported via '+r.actor:
  r.directed?'Sergio-directed (reported) · posted by '+actor:r.actor==='owner'?'Sergio · direct':actor
 card.append(el('small','#'+r.id+'  /  '+r.kind.toUpperCase()+'  ·  '+origin+attribution(r)+'  ·  '+new Date(r.ts).toLocaleString()),
 el('h3',r.title),el('p',r.note))
 if(r.why)card.append(el('p','Why · '+r.why))
 if(r.closedAt){
  const closure=el('div','')
  closure.className='closure'
  closure.append(el('small','Closed by '+displayActor(r.closedBy)+' · '+new Date(r.closedAt).toLocaleString()),el('p',r.closeReason))
  card.append(closure)
 }
 card.append(el('small',[r.kind==='status'?r.state+' → current: '+r.current:r.current,r.holder&&displayActor(r.holder),r.tags,r.ref].filter(Boolean).join('  /  ')))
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
   if(['claimed','open'].includes(r.current))transition(r.kind==='research'?'Mark research complete':'Resolve','resolved')
   if(r.kind==='research'){
     if(reviewer&&r.current==='resolved')action(actions,'Implementation review',()=>openReview(r,'journal'))
   }else{
     if(['open','claimed','resolved'].includes(r.current))transition('Close','closed')
   }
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
 show('cards',mode==='cards')
 show('channel',mode==='channel')
 show('skills',mode==='skills')
 show('researchView',mode==='research')
 show('servicesView',mode==='services')
 show('journal',!['channel','cards','skills','research','services'].includes(mode))
 if($('once'))$('once').value='';show('issued',false)
 for(const button of document.querySelectorAll('nav button'))button.classList.toggle('active',(button.dataset.view||'cards')===mode)
 if(mode==='channel')return enterChannel()
 if(mode==='cards')return roster()
 if(mode==='skills')return discover()
 if(mode==='research')return loadResearch()
 if(mode==='services')return loadServices()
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
if(filters?.querySelector)filters.querySelector('[type=reset]').onclick=safe(()=>view('all'))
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

// Open Research queue and mandatory Implementation Review (#296).
let researchRun=0,reviewContext=null,reviewReqId=''
function syncReviewFields(){
 const rf=$('reviewForm')
 if(!rf?.elements?.decision)return
 const d=rf.elements.decision.value
 show('reviewForwardFields',d==='move_forward')
 show('reviewWaitFields',d==='wait')
 show('reviewAuthFields',me?.role==='delegate')
}
function openReview(item,source='research'){
 const rf=$('reviewForm'),dlg=$('reviewDialog')
 if(!rf||!dlg||!reviewer||item.current!=='resolved')return
 reviewContext={item,source}
 reviewReqId=crypto.randomUUID()
 rf.reset()
 $('reviewTitle').textContent='Implementation review · #'+item.id
 $('reviewTarget').textContent=item.title+' ('+item.current+')'
 if(item.review?.decision==='wait'){
   rf.elements.decision.value='wait'
   if(rf.elements.revisitDate)rf.elements.revisitDate.value=item.review.revisitDate||''
 }
 $('reviewError').textContent=''
 syncReviewFields()
 dlg.showModal()
}
if(typeof $('reviewForm')?.elements?.decision?.addEventListener==='function')$('reviewForm').elements.decision.addEventListener('change',syncReviewFields)
bind('closeReview','onclick',()=>$('reviewDialog')?.close())
bind('reviewForm','onsubmit',safe(async()=>{
 if(!reviewContext)return
 if(!reviewer||reviewContext.item.current!=='resolved')throw Error('Owner or authorized delegate review on a resolved research ticket is required.')
 const rf=$('reviewForm'),data=fields(rf)
 const payload={parent:reviewContext.item.id,decision:data.decision,rationale:data.rationale,latest:reviewContext.item.latest,requestId:reviewReqId}
 if(data.ref)payload.ref=data.ref
 if(me.role==='delegate'){
   const authId=String(data.ownerAuthId||'').trim()
   if(!authId)throw Error('Delegates must enter a verifiable ownerAuthId from owner lab_research_authorize (a directed flag alone is insufficient).')
   payload.ownerAuthId=authId
 }
 if(data.decision==='move_forward'){
   const ids=parseIdList(data.linkedTickets)
   if(!ids.length)throw Error('Enter at least one linked implementation ticket ID.')
   payload.linkedTickets=ids
   payload.priority=data.priority
 }
 if(data.decision==='wait'){
   if(!data.revisitDate)throw Error('Choose a revisit date for Wait decisions.')
   payload.revisitDate=data.revisitDate
 }
 const res=await call('research_review',payload)
 $('reviewDialog').close()
 $('msg').textContent='Recorded '+res.decision.replace('_',' ')+' review for #'+res.parent
 if(reviewContext.source==='research')await Promise.all([loadResearch(),refreshCounts()])
 else await Promise.all([load(),refreshCounts()])
}))
function renderResearchCard(target,item){
 const card=el('article',''),tags=el('div',''),actions=el('div','')
 tags.className='badges';actions.className='actions'
 card.dataset.state=item.bucket
 card.append(el('small','#'+item.id+'  /  RESEARCH  ·  '+displayActor(item.actor)+attribution(item)+'  ·  '+new Date(item.ts).toLocaleString()),el('h3',item.title))
 if(item.bucket==='awaiting_review')badge(tags,'AWAITING REVIEW','warn')
 else if(item.bucket==='deferred'){
   badge(tags,'WAIT · REVISIT '+(item.review?.revisitDate||'TBD'),item.review?.overdue?'danger':'ok')
   if(item.review?.overdue)badge(tags,'OVERDUE REVISIT','danger')
 }else badge(tags,item.current==='claimed'?'ACTIVE · CLAIMED BY '+displayActor(item.holder):'ACTIVE')
 card.append(tags,el('p',item.note))
 if(item.why)card.append(el('p','Why · '+item.why))
 if(item.review){
   const box=el('div','')
   box.className='closure'
   box.append(el('small','Last review ('+item.review.decision.toUpperCase()+') by '+displayActor(item.review.reviewer)+(item.review.ownerAuthId?' · auth '+item.review.ownerAuthId:'')+' · '+new Date(item.review.reviewedAt).toLocaleString()),el('p',item.review.rationale))
   card.append(box)
 }
 card.append(el('small',[item.tags,item.ref].filter(Boolean).join('  /  ')))
 action(actions,'History #'+item.id,safe(()=>openThread(item.id)))
 if(me.role!=='reader')action(actions,'Reply',()=>edit(item))
 if(writer&&(!item.holder||item.holder===me.name||me.role==='owner')){
   if(item.bucket==='active'){
     if(item.current==='open')action(actions,'Claim',safe(async()=>{
       const note=prompt('Claim research #'+item.id+' · brief reason');if(!note?.trim())return
       await call('status',{parent:item.id,state:'claimed',note,latest:item.latest});await loadResearch()
     }))
     action(actions,'Mark research complete',safe(async()=>{
       const note=prompt('Mark research #'+item.id+' complete (moves to Implementation Review) · brief summary');if(!note?.trim())return
       await call('status',{parent:item.id,state:'resolved',note,latest:item.latest});await loadResearch()
     }))
   }
   if(reviewer&&item.current==='resolved')action(actions,'Review decision',()=>openReview(item,'research'))
   if(item.current==='resolved')action(actions,'Reopen to active',safe(async()=>{
     const note=prompt('Reopen research #'+item.id+' · brief reason');if(!note?.trim())return
     await call('status',{parent:item.id,state:'open',note,latest:item.latest});await loadResearch()
   }))
 }
 card.append(actions);target.append(card)
}
async function loadResearch(){
 const run=++researchRun
 const summary=$('researchSummary')
 if(summary)summary.textContent='Loading Open Research queue…'
 const f=$('researchFilters')
 const q=f?fields(f):{}
 let data
 try{data=await call('research_queue',q)}catch(e){
   if(summary)summary.textContent='Open Research requires the updated Lab Worker ('+e.message+').'
   return
 }
 if(run!==researchRun)return
 const c=data.counts
 if(summary)summary.textContent=c.total+' open research · '+c.awaitingReview+' awaiting review · '+c.deferred+' deferred'+(c.overdueRevisit?' ('+c.overdueRevisit+' overdue revisit)':'')+' · '+c.active+' active'
 const fill=(id,items,empty)=>{
   const box=$(id);if(!box)return
   box.replaceChildren()
   if(!items.length){box.append(el('p',empty));return}
   for(const it of items)renderResearchCard(box,it)
 }
 fill('researchAwaiting',data.awaitingReview,'No completed research waiting for review.')
 fill('researchDeferred',data.deferred,'No deferred research with revisit dates.')
 fill('researchActive',data.active,'No active research tickets match this filter.')
}
bind('researchFilters','onsubmit',safe(()=>loadResearch()))

// Service Research Registry (#241/#297/#298/#300) and Unused Leads queue (#299).
let serviceView='unused_leads',serviceNext=null,serviceRun=0,serviceReqId='',serviceEditMode=false
function updateServiceTabPills(counts={}){
 const labels={
   unused_leads:'Unused Leads',active:'Active',overdue:'Overdue Checks',
   adopted:'Adopted',dismissed:'Dismissed Leads',inactive:'Rejected & Retired',all:'All Records'
 }
 const map={
   unused_leads:counts.unusedLeads,active:(counts.unusedLeads??0)+(counts.adopted??0),
   overdue:counts.overdue,adopted:counts.adopted,dismissed:counts.dismissed,inactive:counts.inactive,all:counts.all
 }
 for(const btn of document.querySelectorAll('#serviceTabs button')){
   const v=btn.dataset.sview
   btn.classList.toggle('active',v===serviceView)
   if(labels[v])btn.textContent=Number.isInteger(map[v])?labels[v]+' ('+map[v]+')':labels[v]
 }
}
function openServiceModal(svc=null,reactivate=false){
 const sf=$('serviceForm'),dlg=$('serviceDialog')
 if(!sf||!dlg||!writer)return
 sf.reset()
 serviceEditMode=!!svc
 serviceReqId=crypto.randomUUID()
 const today=new Date().toISOString().slice(0,10)
 $('serviceEditTitle').textContent=reactivate?'Reactivate service · '+svc.name:svc?'Edit / Re-verify · '+svc.name:'Add researched service'
 sf.elements.id.readOnly=!!svc
 if(svc){
   sf.elements.id.value=svc.id
   sf.elements.name.value=svc.name
   sf.elements.url.value=svc.url
   sf.elements.category.value=svc.category
   sf.elements.capabilities.value=svc.capabilities||''
   sf.elements.freeTierLimits.value=svc.freeTierLimits
   sf.elements.creditCardRequired.value=svc.creditCardRequired
   sf.elements.potentialValue.value=svc.potentialValue
   sf.elements.status.value=reactivate?'evaluated':svc.status
   sf.elements.tickets.value=(svc.tickets||[]).join(', ')
   sf.elements.lastVerified.value=reactivate?today:svc.lastVerified
   sf.elements.reverifyDays.value=String(svc.reverifyDays||90)
   sf.elements.inventoryRef.value=svc.inventoryRef||''
   sf.elements.rejectionRationale.value=reactivate?'':(svc.rejectionRationale||'')
   sf.elements.evidence.value=svc.evidence||''
 }else{
   sf.elements.lastVerified.value=today
   sf.elements.reverifyDays.value='90'
 }
 $('serviceError').textContent=''
 dlg.showModal()
}
bind('addService','onclick',()=>openServiceModal(null))
bind('closeService','onclick',()=>$('serviceDialog')?.close())
bind('serviceForm','onsubmit',safe(async()=>{
 const sf=$('serviceForm'),data=fields(sf)
 const tickets=parseIdList(data.tickets)
 if(!tickets.length)throw Error('Enter at least one source Lab ticket number.')
 const payload={
   id:data.id.trim().toLowerCase(),name:data.name,url:data.url,category:data.category.trim().toLowerCase(),
   capabilities:data.capabilities||'',freeTierLimits:data.freeTierLimits,creditCardRequired:data.creditCardRequired,
   potentialValue:data.potentialValue,status:data.status,tickets,lastVerified:data.lastVerified,
   reverifyDays:Number(data.reverifyDays||90),requestId:serviceReqId
 }
 if(data.inventoryRef)payload.inventoryRef=data.inventoryRef
 else if(serviceEditMode)payload.inventoryRef=null
 if(data.rejectionRationale)payload.rejectionRationale=data.rejectionRationale
 else if(serviceEditMode)payload.rejectionRationale=null
 if(data.evidence)payload.evidence=data.evidence
 const res=await call('service_upsert',payload)
 $('serviceDialog').close()
 $('msg').textContent='Service '+res.action+': '+res.service.name
 await loadServices()
}))
function renderServiceCard(list,s){
 const card=el('article',''),tags=el('div',''),actions=el('div','')
 tags.className='badges';actions.className='actions'
 card.dataset.state=s.dismissed?'dismissed':s.overdue?'overdue':s.status
 card.append(el('small',s.id+'  /  '+s.category.toUpperCase()+'  ·  Verified '+s.lastVerified+' (re-verify by '+s.reverifyBy+')'))
 const title=el('h3',s.name)
 card.append(title)
 if(/^https:\/\//i.test(s.url)){
   const p=el('p',''),a=el('a',s.url)
   a.href=s.url;a.target='_blank';a.rel='noopener noreferrer'
   p.append(a);card.append(p)
 }
 badge(tags,s.status.toUpperCase(),s.status==='adopted'?'ok':['rejected','retired'].includes(s.status)?'':'warn')
 badge(tags,'CARD: '+s.creditCardRequired.toUpperCase(),s.creditCardRequired==='no'?'ok':s.creditCardRequired==='yes'?'warn':'')
 if(s.overdue)badge(tags,'OVERDUE RE-VERIFY ('+s.ageDays+'d)','danger')
 if(s.deteriorationFlag)badge(tags,'DETERIORATED · NEEDS REVIEW','danger')
 if(s.dismissed)badge(tags,'DISMISSED FROM UNUSED LEADS','warn')
 card.append(tags)
 if(s.capabilities)card.append(el('p','Capabilities · '+s.capabilities))
 card.append(el('p','Free tier & limits · '+s.freeTierLimits))
 card.append(el('p','Potential use cases · '+s.potentialValue))
 if(s.rejectionRationale){
   const box=el('div','');box.className='closure'
   box.append(el('small',s.status==='retired'?'Retirement rationale':'Rejection rationale'),el('p',s.rejectionRationale))
   card.append(box)
 }
 if(s.deteriorationFlag&&s.deteriorationNote){
   const box=el('div','');box.className='closure'
   box.append(el('small','Adopted service deterioration · flagged by '+displayActor(s.deteriorationBy)),el('p',s.deteriorationNote))
   card.append(box)
 }
 if(s.dismissed){
   const box=el('div','');box.className='closure'
   box.append(el('small','Dismissed by '+displayActor(s.dismissedBy)+' · '+new Date(s.dismissedAt).toLocaleString()),el('p',s.dismissReason||'No reason recorded.'))
   card.append(box)
 }
 const meta=[s.inventoryRef?'Inventory · '+s.inventoryRef:'',s.evidence?'Evidence · '+s.evidence:'','Updated by '+displayActor(s.updatedBy)+(s.reportedModel?' ('+s.reportedModel+')':'')+' · '+new Date(s.updatedAt).toLocaleString()].filter(Boolean)
 card.append(el('small',meta.join('  /  ')))
 for(const tid of s.tickets||[])action(actions,'Ticket #'+tid,safe(()=>openThread(tid)))
 if(s.inventoryRef)action(actions,'Integrations: '+s.inventoryRef,safe(async()=>{
   await view('registry')
   filters.elements.q.value=s.inventoryRef
   criteria=fields(filters);currentHeading='Integration · '+s.inventoryRef;$('heading').textContent=currentHeading;await load()
 }))
 action(actions,'Audit history',safe(async()=>{
   const existingLog=card.querySelector?.('.audit-log')
   if(existingLog){existingLog.remove();return}
   const detail=await call('service_search',{id:s.id})
   const box=el('div','');box.className='audit-log'
   box.append(el('small','Audit trail ('+(detail.audit?.length||0)+' events)'))
   for(const a of detail.audit||[])box.append(el('p',new Date(a.ts).toLocaleString()+' · '+displayActor(a.actor)+' · '+a.action+' — '+a.summary))
   card.append(box)
 }))
 if(writer){
   action(actions,'Edit / Re-verify',()=>openServiceModal(s,false))
   if(!s.dismissed&&s.status!=='adopted')action(actions,'Dismiss',safe(async()=>{
     const reason=prompt('Dismiss '+s.name+' from Unused Leads queue (optional reason; registry record is preserved):')
     if(reason===null)return
     await call('service_dismiss',{id:s.id,action:'dismiss',reason:reason.trim()||undefined,requestId:crypto.randomUUID()})
     $('msg').textContent='Dismissed '+s.name+' from Unused Leads.'
     await loadServices()
   }))
   if(s.dismissed)action(actions,'Restore lead',safe(async()=>{
     const reason=prompt('Restore '+s.name+' to Unused Leads queue (optional reason):')
     if(reason===null)return
     await call('service_dismiss',{id:s.id,action:'restore',reason:reason.trim()||undefined,requestId:crypto.randomUUID()})
     $('msg').textContent='Restored '+s.name+' to Unused Leads.'
     await loadServices()
   }))
   if(!['rejected','retired','adopted'].includes(s.status))action(actions,'Retire',safe(async()=>{
     const reason=prompt('Retire '+s.name+' (requires reason >= 10 chars; preserved in registry history):')
     if(!reason?.trim())return
     await call('service_upsert',{id:s.id,status:'retired',rejectionRationale:reason.trim(),requestId:crypto.randomUUID()})
     $('msg').textContent='Retired '+s.name+'.'
     await loadServices()
   }))
   if(['rejected','retired'].includes(s.status))action(actions,'Reactivate',()=>openServiceModal(s,true))
   if(s.status==='adopted')action(actions,s.deteriorationFlag?'Clear deterioration':'Flag deterioration',safe(async()=>{
     if(s.deteriorationFlag){
       if(!confirm('Clear deterioration flag on '+s.name+'?'))return
       await call('service_upsert',{id:s.id,deteriorationFlag:false,requestId:crypto.randomUUID()})
     }else{
       const note=prompt('Flag '+s.name+' for Implementation Review (describe pricing, quota, ToS, or reliability deterioration >= 10 chars):')
       if(!note?.trim())return
       await call('service_upsert',{id:s.id,deteriorationFlag:true,deteriorationNote:note.trim(),requestId:crypto.randomUUID()})
     }
     await loadServices()
   }))
 }
 card.append(actions);list.append(card)
}
async function loadServices(more=false){
 const run=++serviceRun
 const summary=$('serviceSummary'),sf=$('serviceFilters')
 if(!more&&summary)summary.textContent='Loading Service Research Registry…'
 const raw=sf?fields(sf):{}
 const query={view:serviceView,...raw}
 if(query.ticket)query.ticket=Number(query.ticket)
 if(more&&serviceNext!=null)query.offset=serviceNext
 let data
 try{data=await call('service_search',query)}catch(e){
   if(summary)summary.textContent='Service Registry requires the updated Lab Worker ('+e.message+').'
   return
 }
 if(run!==serviceRun)return
 serviceNext=data.next
 updateServiceTabPills(data.counts)
 const catSel=sf?.elements?.category
 if(catSel&&data.categories&&catSel.options?.length<=1){
   for(const cat of data.categories)catSel.add(new Option(cat,cat))
 }
 if(summary)summary.textContent=data.total+' matching services · '+data.counts.unusedLeads+' unused leads · '+data.counts.overdue+' overdue · '+data.counts.adopted+' adopted'+(data.counts.deteriorated?' ('+data.counts.deteriorated+' deteriorated)':'')+' · '+data.counts.dismissed+' dismissed · '+data.counts.inactive+' rejected/retired'
 const list=$('serviceList')
 if(!list)return
 if(!more)list.replaceChildren()
 for(const s of data.items)renderServiceCard(list,s)
 if(!list.children.length)list.append(el('p','No services match this view.'))
 show('serviceMore',data.next!==null)
}
for(const btn of document.querySelectorAll('#serviceTabs button'))btn.onclick=safe(async()=>{serviceView=btn.dataset.sview;await loadServices()})
bind('serviceFilters','onsubmit',safe(()=>loadServices()))
if($('serviceFilters')?.querySelector)$('serviceFilters').querySelector('[type=reset]').onclick=safe(async()=>{serviceView='unused_leads';$('serviceFilters').reset();await loadServices()})
bind('serviceMore','onclick',safe(()=>loadServices(true)))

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
