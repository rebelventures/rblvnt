import fs from 'node:fs';
import {calculate} from '../risk/engine.mjs';
const source=new URL('../risk/public-series.json',import.meta.url);
const data=JSON.parse(fs.readFileSync(source,'utf8'));
// Align cutoff with refresh-risk.py and refresh-thrust.mjs (accept completed US close after 23:00 UTC).
const cutoff=new Date(Date.now()+3600000).toISOString().slice(0,10);
const result=calculate(data.series,{today:cutoff});
if(!result.latest||!result.latest.available)throw Error('No valid readings: snapshot retained');
const target=new URL('../risk/snapshot.json',import.meta.url);
const hasErrors=Object.keys(data.sourceErrors||{}).length>0;
const refreshStatus=data.refreshStatus||(hasErrors?'partial':'ok');
const lastFullSuccessAt=data.lastFullSuccessAt||(!hasErrors?data.retrievedAt:null);
const resultOut={
  ...result,
  retrievedAt:data.retrievedAt,
  refreshStatus,
  lastFullSuccessAt,
  sourcesReceived:data.sourcesReceived??null,
  sourcesExpected:data.sourcesExpected??null,
  ceilingSource:data.ceilingSource||'OFR_CREDIT',
  sourceErrors:data.sourceErrors||{},
  latestDates:data.latestDates||{}
};
const temp=new URL('../risk/snapshot.tmp',import.meta.url);
fs.writeFileSync(temp,JSON.stringify(resultOut)+'\n');
fs.renameSync(temp,target);
console.log(result.mode,result.asOf,result.latest.available+'/'+result.total,refreshStatus);
