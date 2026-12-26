import {readFileSync,writeFileSync,renameSync,existsSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {calculateRecoveryThrust,THRUST_ETFS} from '../risk/engine.mjs';

const day=86400000;
const iso=ms=>new Date(ms).toISOString().slice(0,10);
const valid=d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&iso(Date.parse(d))===d;
const requireData=(ok,msg)=>{if(!ok)throw Error(msg)};

// Parse the JSON only. Never run vendor JavaScript.
export function adjust(ticker,prices,factors,until){
 const body=prices.slice(prices.indexOf('data(['));
 const prefix='var '+ticker+'_qfq=';
 requireData(body.startsWith('data([')&&body.includes(']);')&&factors.startsWith(prefix),'Unexpected feed format');
 const rows=JSON.parse(body.slice(5,body.indexOf(']);')+1));
 const table=JSON.parse(factors.slice(prefix.length).split(/[;\n]/)[0]);
 const actions=table.data;
 requireData(actions.length===Number(table.total)&&actions.length>1,'Incomplete adjustments');
 let prior='9999-12-31';
 for(const a of actions){
  requireData(valid(a.d)&&a.d<prior&&Number.isFinite(+a.f)&&+a.f>0&&a.c!==''&&a.c!=null&&Number.isFinite(+a.c),'Invalid adjustment');
  prior=a.d;
 }
 let index=actions.length-1,prev=null,value=1,last=0;
 const series={};
 for(const row of rows){
  const d=row.d;
  if(d<'2017-08-07'||d>=until)continue;
  requireData(valid(d)&&(!prev||d>prev.date)&&Number.isFinite(+row.c)&&+row.c>0,'Invalid close');
  while(index>0&&actions[index-1].d<=d)index--;
  const a=actions[index];
  requireData(a.d<=d,'Missing adjustment baseline');
  // Split-normalize both closes, then reinvest only the change in cumulative cash.
  last=+row.c;
  const price=last*Number(a.f),cash=Number(a.c);
  if(prev){
   const growth=(price+(cash-prev.cash))/prev.price;
   requireData(growth>0.7&&growth<1.3,'Review extreme return or missing split');
   value*=growth;
  }
  series[d]=value;
  prev={price,cash,date:d};
 }
 requireData(prev&&Object.keys(series).length>=31,'Insufficient history');
 for(const d in series)series[d]=Number((series[d]*last/value).toFixed(10));
 return series;
}

async function download(url){
 const response=await fetch(url,{signal:AbortSignal.timeout(15000)});
 requireData(response.ok,'Data unavailable');
 return response.text();
}
export async function summary(now=Date.now(),get=download){
 // Use today's close only after 23 UTC, including during daylight saving.
 const until=iso(now+3600000);
 const series={};
 let calendar;
 const queue=[...THRUST_ETFS];
 async function worker(){
  while(queue.length){
   const k=queue.shift();
   const prices=await get('https://stock.finance.sina.com.cn/usstock/api/jsonp.php/data/US_MinKService.getDailyK?symbol='+k);
   const factors=await get('https://finance.sina.com.cn/us_stock/company/reinstatement/'+k+'_qfq.js');
   const data=adjust(k,prices,factors,until);
   const dates=Object.keys(data).join(',');
   calendar??=dates;
   requireData(calendar===dates,'Mismatched sessions');
   series[k]=data;
  }
 }
 await Promise.all([worker(),worker(),worker()]);
 const t=calculateRecoveryThrust(series,{today:until});
 requireData(t.status==='ready'&&Number.isFinite(t.ema)&&now-Date.parse(t.date)<5*day,'Incomplete or stale history');
 // Explicit allowlist. No prices, constituent votes or adjustment data leave memory.
 return {method:t.method,experimental:true,status:t.status,date:t.date,retrievedAt:new Date(now).toISOString(),ema:t.ema,
  recovery:t.recovery,lastSignal:t.lastSignal,signals:t.history.filter(p=>p.recovery).map(p=>p.date)};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const target=new URL('../risk/thrust.json',import.meta.url);
 const temp=new URL('../risk/thrust.tmp',import.meta.url);
 try{
  const result=await summary();
  if(existsSync(target))requireData(result.date>=JSON.parse(readFileSync(target)).date,'Older snapshot');
  writeFileSync(temp,JSON.stringify(result)+'\n');
  renameSync(temp,target);
  console.log('Recovery Thrust updated for',result.date);
 }catch{
  console.error('Recovery Thrust refresh failed validation or download. Prior snapshot retained.');
  process.exitCode=1;
 }
}
