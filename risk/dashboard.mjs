import {INDICATORS,PUBLIC_INDICATORS,PILLARS,calculate,parseMarketCSV,template} from './engine.mjs?v=0.3';
import {assessRiskFreshness,assessThrustFreshness,formatUtcTimestamp} from './freshness.mjs?v=0.4';
const $=id=>document.getElementById(id),ok=Number.isFinite,fmt=v=>ok(v)?(v>0?'+':'')+v.toFixed(2):'—';
let current=null,publicSnapshot=null,localData=null,range=252,chartRows=[],pointer=-1;
const scoreOf=(model,p)=>model?.mode==='public alternatives'?p?.riskScore:p?.riskZ;
const unitOf=model=>model?.mode==='public alternatives'?'z':'σ';
const colors=()=>{const c=getComputedStyle(document.documentElement);return Object.fromEntries(['text','muted','amber','up','down','line','raised','panel'].map(k=>[k,c.getPropertyValue('--'+k).trim()]));};
function element(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}
function tone(v){return ok(v)?v>0?'positive':v<0?'negative':'muted':'muted'}
function drawGauge(val){const can=$('gauge'),ctx=can.getContext('2d'),c=colors(),x=220,y=210,r=166;ctx.clearRect(0,0,440,250);const segments=[c.down,'#c47d66','#ad936d','#77a78c',c.up];ctx.lineWidth=19;ctx.lineCap='butt';
 for(let i=0;i<5;i++){ctx.beginPath();ctx.strokeStyle=segments[i];ctx.globalAlpha=ok(val)?1:.35;ctx.arc(x,y,r,Math.PI+i*Math.PI/5+.019,Math.PI+(i+1)*Math.PI/5-.019);ctx.stroke();}
 ctx.globalAlpha=1;ctx.font='12px ui-monospace,monospace';ctx.textAlign='center';ctx.fillStyle=c.muted;
 for(let i=0;i<=6;i++){const a=Math.PI+i*Math.PI/6;ctx.strokeStyle=c.muted;ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(x+Math.cos(a)*146,y+Math.sin(a)*146);ctx.lineTo(x+Math.cos(a)*137,y+Math.sin(a)*137);ctx.stroke();ctx.fillText(String(i-3),x+Math.cos(a)*123,y+Math.sin(a)*123+4);}
 ctx.font='11px system-ui';ctx.fillText('RISK OFF',58,242);ctx.fillText('NEUTRAL',220,242);ctx.fillText('RISK ON',382,242);
 if(ok(val)){const a=Math.PI+(Math.max(-3,Math.min(3,val))+3)*Math.PI/6;ctx.strokeStyle=c.text;ctx.lineWidth=3;ctx.lineCap='round';ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x+Math.cos(a)*136,y+Math.sin(a)*136);ctx.stroke();ctx.beginPath();ctx.fillStyle=c.amber;ctx.arc(x,y,7,0,2*Math.PI);ctx.fill();}
 can.setAttribute('aria-label',ok(val)?'Risk appetite '+fmt(val)+' '+unitOf(current):'Risk appetite unavailable');}
function renderRows(latest,definitions){const root=$('indicators');root.replaceChildren();for(let p=0;p<PILLARS.length;p++){const group=element('tr',undefined,'group'),th=element('th',PILLARS[p]);th.colSpan=5;group.append(th);root.append(group);
 definitions.filter(i=>i.pillar===p).forEach(ind=>{const r=latest?.indicators?.find(x=>x.id===ind.id),tr=element('tr'),cell=element('td'),det=element('details'),sum=element('summary',ind.name);det.append(sum,element('span',ind.proxy?'PUBLIC ALTERNATIVE · PROXY':(ind.market?'LOCAL MARKET IMPORT':'PUBLIC FEED')+(ind.visser?' · RELATIONSHIP MENTIONED':' · INDEPENDENT SIGNAL'),'tag'),element('p',ind.description));
 if(r&&ok(r.raw))det.append(element('p','Transformed raw value: '+fmt(r.raw)+'. '+Object.entries(r.sourceDates).map(([k,v])=>k+': '+(v||'missing')).join(' · ')));
 for(const s of ind.sources){const link=element('a',s.key+' ↗');link.href=s.url;link.target='_blank';link.rel='noopener noreferrer';det.append(link);}cell.append(det);tr.append(cell,element('td',fmt(r?.score),tone(r?.score)),element('td',r?.trend5==null?'—':r.trend5>0?'↑':r.trend5<0?'↓':'–',tone(r?.trend5)),element('td',r?.trend20==null?'—':r.trend20>0?'↑':r.trend20<0?'↓':'–',tone(r?.trend20)),element('td',r&&ok(r.score)?Object.values(r.sourceDates).filter(Boolean).sort()[0]||'—':ind.market?'Local CSV':'Unavailable','muted'));root.append(tr);});}}
function renderPillars(latest,definitions){const root=$('pillars');root.replaceChildren();PILLARS.forEach((name,i)=>{const p=latest?.pillars[i],v=p?.score,row=element('div',undefined,'pillar'),label=element('div',name,'pillar-name'),total=definitions.filter(a=>a.pillar===i).length;label.append(element('small',(p?.available??0)+' / '+total+' inputs'));const track=element('div',undefined,'track');if(ok(v)){const bar=element('span'),w=Math.min(50,Math.abs(v)/3*50);Object.assign(bar.style,{width:w+'%',left:(v>=0?50:50-w)+'%',background:v>=0?'var(--up)':'var(--down)'});track.append(bar);}row.append(label,track,element('div',fmt(v),'pillar-value '+tone(v)));root.append(row);});}
function renderChart(){const can=$('historyChart'),w=can.clientWidth||400,h=can.clientHeight||250,ratio=Math.min(devicePixelRatio||1,2);can.width=w*ratio;can.height=h*ratio;const ctx=can.getContext('2d');ctx.scale(ratio,ratio);const c=colors(),showPanic=current?.mode==='local market import'&&current?.latest?.complete;chartRows=(current?.history||[]).slice(-range);const pad={l:36,r:12,t:14,b:26},pw=w-pad.l-pad.r,ph=h-pad.t-pad.b,x=i=>pad.l+(chartRows.length>1?i/(chartRows.length-1):.5)*pw,y=v=>pad.t+(4-v)/8*ph;ctx.font='10px ui-monospace,monospace';ctx.textAlign='right';
 for(const v of (showPanic?[-4,-2,-1,0,2,4]:[-4,-2,0,2,4])){ctx.beginPath();ctx.strokeStyle=v===-1?c.down:c.line;ctx.setLineDash(v===-1?[4,5]:[]);ctx.moveTo(pad.l,y(v));ctx.lineTo(w-pad.r,y(v));ctx.stroke();ctx.fillStyle=c.muted;ctx.fillText((v>0?'+':'')+v,pad.l-5,y(v)+3);}ctx.setLineDash([]);ctx.lineWidth=2;chartRows.forEach((r,i)=>{const v=scoreOf(current,r),before=chartRows[i-1],b=scoreOf(current,before);if(!ok(v)||!ok(b))return;const partial=current?.mode==='public alternatives'&&(r.available!==27||before.available!==27);ctx.strokeStyle=partial?c.muted:c.amber;ctx.setLineDash(partial?[3,4]:[]);ctx.beginPath();ctx.moveTo(x(i-1),y(b));ctx.lineTo(x(i),y(v));ctx.stroke();});ctx.setLineDash([]);chartRows.forEach((r,i)=>{if(r.recovery&&ok(scoreOf(current,r))){ctx.fillStyle=c.up;ctx.beginPath();ctx.arc(x(i),y(scoreOf(current,r)),4,0,Math.PI*2);ctx.fill();}});
 const valid=chartRows.some(r=>ok(scoreOf(current,r)));if(!valid){ctx.fillStyle=c.muted;ctx.textAlign='center';ctx.font='12px system-ui';ctx.fillText('Not enough comparable observations',w/2,h/2-8);}
 if(chartRows.length){ctx.fillStyle=c.muted;ctx.textAlign='left';ctx.fillText(chartRows[0].date,pad.l,h-6);ctx.textAlign='right';ctx.fillText(chartRows.at(-1).date,w-pad.r,h-6);}
 const slider=$('historySlider');slider.max=Math.max(0,chartRows.length-1);slider.disabled=!chartRows.length;if(pointer<0||pointer>=chartRows.length)pointer=chartRows.length-1;slider.value=Math.max(0,pointer);const p=chartRows[pointer];if(p){ctx.strokeStyle=c.muted;ctx.setLineDash([3,3]);ctx.beginPath();ctx.moveTo(x(pointer),pad.t);ctx.lineTo(x(pointer),h-pad.b);ctx.stroke();ctx.setLineDash([]);if(ok(scoreOf(current,p))){ctx.fillStyle=c.amber;ctx.beginPath();ctx.arc(x(pointer),y(scoreOf(current,p)),4,0,Math.PI*2);ctx.fill();}$('chartReadout').textContent=p.date+' · '+fmt(scoreOf(current,p))+unitOf(current)+' · '+p.available+'/27';}else $('chartReadout').textContent='No history yet';}
function render(data){current=data;const p=data?.latest,v=scoreOf(data,p),local=data?.mode==='local market import',alternative=data?.mode==='public alternatives',definitions=alternative||!data?PUBLIC_INDICATORS:INDICATORS;drawGauge(v);$('score').textContent=ok(v)?fmt(v)+unitOf(data):'—';$('score').className='score '+tone(v);$('scoreLabel').textContent=ok(v)?(v<=-1?'Risk-off':v<-.3?'Defensive':v>.8?'Risk-on':v>.3?'Improving appetite':'Neutral')+' · '+(p.available===27?(alternative?'full proxy panel':'full market panel'):'partial panel'):'Awaiting comparable history';$('coverage').textContent=(p?.available??0)+' / 27 inputs';$('mode').textContent=local?'LOCAL TEST DRIVE':alternative?'PUBLIC DATA / ALTERNATIVES':'PUBLIC DATA / PARTIAL';
 const fresh=assessRiskFreshness(data);
 $('asof').textContent=fresh.asOf?'Risk model as of '+fresh.asOf+(fresh.latestSourceDate&&fresh.latestSourceDate>fresh.asOf?' (OFR cutoff; daily feeds '+fresh.latestSourceDate+')':''):'Risk model as of —';
 const badge=$('riskStatusBadge');
 if(badge){badge.textContent=local?'Local CSV · '+fresh.badge:fresh.badge;badge.className='fresh-badge '+fresh.tone;}
 const refreshEl=$('riskRefresh');
 if(refreshEl){
  if(fresh.retrievedAt){
   refreshEl.textContent='Risk feed refreshed '+formatUtcTimestamp(fresh.retrievedAt)+(fresh.refreshAgeLabel?' ('+fresh.refreshAgeLabel+')':'')+(fresh.partial?' · partial':'');
  }else{
   refreshEl.textContent='Risk feed refresh —';
  }
 }
 $('breadth5').textContent=p?.evaluated5?p.improving5+'/'+p.evaluated5:'—';$('breadth20').textContent=p?.evaluated?p.improving+'/'+p.evaluated:'—';
 renderThrust(data?.thrust,local);
 $('chart-key').textContent=alternative?'Mean pillar z-score':'Composite standard deviations';$('partial-legend').hidden=!alternative;
 $('notice').textContent=!p?'No verified data snapshot yet. The daily updater will populate this page; no readings are fabricated.':(alternative?'Public alternative model: '+p.available+' of 27 inputs scored, including labeled substitutes for market-price inputs. Public gauge is the mean of pillar z-scores, not composite standard deviations. CFTC positioning updates periodically, not daily. Recovery Thrust uses a separate daily calculation and refresh schedule across 15 ETFs.':p.complete?'Full 27-input local market panel.':'Partial research panel: '+p.available+' of 27 inputs scored. Recovery Thrust is calculated separately from the risk score using the ETF import.')+' '+fresh.summary+(fresh.retrievedAt?' Risk feed last refreshed '+formatUtcTimestamp(fresh.retrievedAt)+'.':'');
 $('panic-legend').hidden=!(local&&p?.complete);renderRows(p,definitions);renderPillars(p,definitions);pointer=-1;renderChart();}
const dataBase='https://raw.githubusercontent.com/rebelventures/rblvnt/data/risk/';
const rawBase='https://raw.githubusercontent.com/rebelventures/rblvnt/main/risk/';
async function jsonFile(name){let error;const ver='?v=0.3-'+Math.floor(Date.now()/900000);for(const url of [dataBase+name+ver, './'+name+ver, rawBase+name+ver]){try{const r=await fetch(url,{signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error('HTTP '+r.status);return await r.json();}catch(e){error=e;}}throw error;}
function renderThrust(t,local=false){
 const fresh=assessThrustFreshness(t),ready=t?.status==='ready',stale=fresh.status==='stale';
 $('thrust').textContent=stale?fresh.badge:ready?(t.recovery?'THRUST':'No signal'):t?.status==='warming'?'Warming up':local?'Missing ETFs':'Unavailable';
 $('thrust').className=stale?'negative':ready&&t.recovery?'positive':'muted';
 $('thrustPct').textContent=ready?(t.ema*100).toFixed(2)+'%':'—';
 $('pin').hidden=!ready;
 if(ready)$('pin').style.left=(100*t.ema)+'%';
 $('thrustDetail').textContent=ready?((local?'Local · ':'')+'Observation as of '+t.date+' · Last thrust '+(t.lastSignal||'none recorded')):!local?'No verified breadth reading':t?.status==='warming'?'Need 30 consecutive daily breadth readings':'Missing '+(t?.missing||[]).join(', ');
 const thrustRefresh=$('thrustRefresh');
 if(thrustRefresh){
  thrustRefresh.textContent=local?'Calculated locally in this tab from imported CSV.':ready?(fresh.retrievedAt?'Thrust feed refreshed '+formatUtcTimestamp(fresh.retrievedAt)+(fresh.refreshAgeLabel?' ('+fresh.refreshAgeLabel+')':''):'Separate daily ETF feed · refresh timestamp recorded on next scheduled update.'):'Separate daily ETF feed · awaiting verified refresh.';
 }
 $('thrust-legend').hidden=!ready;$('thrustImport').hidden=!!(ready&&!stale);
}
async function refresh(){
 const b=$('refresh');
 b.disabled=true;
 try{
  const [snapshot,t]=await Promise.all([
   jsonFile('snapshot.json').catch(()=>null),
   jsonFile('thrust.json').then(t=>{
    if(t?.status!=='ready'||!ok(t.ema)||t.ema<0||t.ema>1||typeof t.recovery!=='boolean'||
      !Array.isArray(t.signals)||!Number.isFinite(Date.parse(t.date))||Date.parse(t.date)>Date.now())return null;
    if(t.retrievedAt!==undefined&&(typeof t.retrievedAt!=='string'||!Number.isFinite(Date.parse(t.retrievedAt))))return null;
    if(!localData)renderThrust(t);
    return t;
   }).catch(()=>null)
  ]);
  const valid=['0.1','0.2','0.3'].includes(snapshot?.version)&&snapshot.total===27&&snapshot.latest&&Array.isArray(snapshot.history);
  const d=valid?snapshot:publicSnapshot||{mode:'public alternatives',history:[]};
  const reading=t||publicSnapshot?.thrust;
  if(reading?.status==='ready'){
   const signals=new Set(reading.signals);
   d.thrust=reading;
   for(const row of d.history)row.recovery=signals.has(row.date);
  }
  publicSnapshot=d;
  if(localData)await importLocal(localData);
  else render(d);
  if(!valid)$('notice').textContent+=' Risk gauge refresh failed.';
  if(!t&&!localData&&reading?.status==='ready')$('thrustDetail').textContent+=' · Refresh failed';
 }finally{b.disabled=false;}
}
async function importLocal(series){$('importStatus').textContent='Calculating your local market history…';try{const data=await jsonFile('public-series.json');if(data.schema!==1||!data.series)throw Error('Public data not yet available');const result=calculate(data.series,{privateSeries:series});if(!result.latest)throw Error('No overlapping observations');localData=series;render({...result,retrievedAt:data.retrievedAt,refreshStatus:data.refreshStatus,lastFullSuccessAt:data.lastFullSuccessAt,ceilingSource:data.ceilingSource,latestDates:data.latestDates,sourceErrors:data.sourceErrors});$('clear').hidden=false;$('importStatus').textContent='Local calculation complete: '+result.latest.available+'/27 scored. No data was uploaded.';}catch(e){$('importStatus').textContent='Could not calculate: '+e.message;}}
$('refresh').onclick=refresh;$('marketFile').onchange=async e=>{const f=e.target.files[0];if(!f)return;try{if(f.size>8e6)throw Error('File is too large (8 MB maximum).');await importLocal(parseMarketCSV(await f.text()));}catch(e){$('importStatus').textContent=e.message;}finally{e.target.value='';}};
$('clear').onclick=()=>{localData=null;$('clear').hidden=true;$('importStatus').textContent='Imported data cleared from this tab.';render(publicSnapshot);};$('template').onclick=()=>{const url=URL.createObjectURL(new Blob([template()],{type:'text/csv'})),a=element('a');a.href=url;a.download='rblvnt-risk-market-template.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
document.querySelectorAll('[data-range]').forEach(b=>b.onclick=()=>{range=+b.dataset.range;document.querySelectorAll('[data-range]').forEach(a=>a.setAttribute('aria-pressed',String(a===b)));pointer=-1;renderChart();});$('historySlider').oninput=e=>{pointer=+e.target.value;renderChart();};$('historyChart').addEventListener('click',e=>{if(!chartRows.length)return;const box=e.target.getBoundingClientRect();pointer=Math.max(0,Math.min(chartRows.length-1,Math.round((e.clientX-box.left-36)/(box.width-48)*(chartRows.length-1))));renderChart();});
new ResizeObserver(()=>renderChart()).observe($('historyChart'));render(null);refresh();
