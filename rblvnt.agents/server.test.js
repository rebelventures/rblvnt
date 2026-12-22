import test from 'node:test'
import assert from 'node:assert/strict'
import { buildServer } from './server.js'

async function setup(t) {
  const logs = []
  const server = buildServer(line => logs.push(JSON.parse(line)))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { logs, request: (path, method = 'GET') =>
    fetch('http://127.0.0.1:' + server.address().port + path, { method }) }
}

test('health probe and request correlation omit query strings', async t => {
  const { request, logs } = await setup(t)
  const res = await request('/healthz?private=test')
  assert.equal(res.status, 200)
  assert.equal((await res.json()).service, 'rblvnt.agents')
  assert.equal(logs[0].id, res.headers.get('x-request-id'))
  assert.ok(!JSON.stringify(logs).includes('private'))
  const head = await request('/healthz', 'HEAD')
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
})
test('health rejects writes', async t => {
  const { request } = await setup(t)
  const res = await request('/healthz', 'POST')
  assert.equal(res.status, 405)
  assert.equal(res.headers.get('allow'), 'GET, HEAD')
})
import worker from './worker.js'
async function rpc(method,params={},id=1,headers={}) {
  const r=await worker.fetch(new Request('https://agents.rblvnt.com/mcp',{method:'POST',
    headers:{'Content-Type':'application/json',...headers},body:JSON.stringify({jsonrpc:'2.0',method,params,...(id===null?{}:{id})})}))
  return r.status===200?(await r.json()):r.status
}
test('initialize, notify, list and call',async()=>{
  assert.equal((await rpc('initialize',{protocolVersion:'2025-06-18'})).result.protocolVersion,'2025-06-18')
  assert.equal(await rpc('notifications/initialized',{},null),202)
  assert.equal((await rpc('tools/list')).result.tools.length,19)
  const r=await rpc('tools/call',{name:'apocalypse_meter'})
  assert.equal(r.result.structuredContent.fourthTurning.assumedEndYear,2033)
})
test('reject untrusted origins, bad arguments and unknown names',async()=>{
  assert.equal(await rpc('ping',{},1,{Origin:'https://evil.example'}),403)
  for(const params of [{name:'other'},{name:'bitcoin_cycle',arguments:{url:'bad'}},{name:'market_snapshot',arguments:{market:'other'}}])
    assert.equal((await rpc('tools/call',params)).error.code,-32602)
})
test('incomplete feeds fail closed',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json([]))
  for(const name of ['bitcoin_cycle','market_snapshot']) assert.equal((await rpc('tools/call',{name})).result.isError,true)
})
test('daily phase and Pi inputs use completed UTC days',async t=>{
  const series=[0,100,-0.1,1,0.9,...Array(9).fill(1)].map((value,i)=>({index:'day1',start:1,
    data:Array.from({length:540},(_,k)=>i?value:new Date(Date.now()-(539-k)*86400000).toISOString().slice(0,10))}))
  t.mock.method(globalThis,'fetch',async()=>Response.json(series))
  const data=(await rpc('tools/call',{name:'bitcoin_cycle'})).result.structuredContent
  assert.equal(data.phase,'Accumulation')
  assert.equal(data.piCycle.doubleMa350,200)
  assert.equal(data.behindLatestClose,false)
})

test('expansion enforces ranges, rejects unknown and inherited names and never fetches invalid arguments',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw Error()})
  for(const [name,args] of [['market_backtest',{days:181}],['news_digest',{topic:'bad'}],['macro_indicators',{constructor:1}],['company_filings',{cik:'0'}],['company_filings',{cik:'1/../../'}],['weather_window',{lat:1}],['weather_window',{lat:40,lon:-85,minF:99,maxF:45}]]){
    assert.equal((await rpc('tools/call',{name,arguments:args})).error.code,-32602)
  }
  assert.equal(globalThis.fetch.mock.calls.length,0)
})
test('storefront uses completed candles, charges both sides and fails on gaps',async t=>{
  const items=Array.from({length:9},(_,i)=>[Math.floor(Date.now()/86400000-i-1)*86400,null,null,109-i,109-i])
  t.mock.method(globalThis,'fetch',async()=>Response.json({BTC:{items,checked:new Date().toISOString()}}))
  const run=()=>rpc('tools/call',{name:'market_backtest',arguments:{days:7,window:2,feeBps:100}})
  const d=(await run()).result.structuredContent
  assert.equal(d.trades,2)
  assert.equal(d.curve.length,7)
  assert(Math.abs(d.returnPct-100*(109/103*.99**2-1))<1e-6)
  items[4][0]-=86400
  assert.equal((await run()).result.isError,true)
})
test('SEC query is fixed to the issuer and returns filing links',async t=>{
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'https://data.sec.gov/submissions/CIK0000320193.json')
    return Response.json({name:'Apple',cik:320193,filings:{recent:{form:['10-K','4'],accessionNumber:['0000320193-25-000001'],filingDate:['2025-11-01'],reportDate:['2025-09-30']}}})
  })
  const d=(await rpc('tools/call',{name:'company_filings',arguments:{cik:'320193',form:'10-K'}})).result.structuredContent
  assert.equal(d.filings.length,1)
  assert.equal(d.filings[0].url,'https://www.sec.gov/Archives/edgar/data/320193/000032019325000001/0000320193-25-000001-index.html')
})
test('weather uses only NWS, merges adjacent eligible hours and excludes missing probabilities',async t=>{
  const periods=Array.from({length:4},(_,i)=>({startTime:new Date(Date.now()+3600000*(i+1)).toISOString(),endTime:new Date(Date.now()+3600000*(i+2)).toISOString(),temperatureUnit:'F',temperature:60,windSpeed:'5 to 10 mph',probabilityOfPrecipitation:{value:i===2?null:0},shortForecast:i===3?'Thunderstorms':'Sunny',isDaytime:true}))
  let forecastHourly='https://api.weather.gov/gridpoints/BOI/123,45/forecast/hourly'
  t.mock.method(globalThis,'fetch',async url=>Response.json({properties:url===forecastHourly?{periods}:{forecastHourly}}))
  const run=()=>rpc('tools/call',{name:'weather_window',arguments:{lat:43.62,lon:-116.2}})
  const d=(await run()).result.structuredContent
  assert.deepEqual(d.windows,[{start:periods[0].startTime,end:periods[1].endTime}])
  forecastHourly='https://example.com/forecast'
  assert.equal((await run()).result.isError,true)
})
test('storefront exposes public dial safely and reports missing chart sources',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({apps:{items:[{previousRank:null}],previousCheck:'2026-01-01',checked:new Date().toISOString()}}))
  const svg=await worker.fetch(new Request('https://agents.rblvnt.com/dial.svg'))
  assert.match(svg.headers.get('content-type'),/svg/)
  assert.match(await svg.text(),/Apocalypse Index/)
  const res=await worker.fetch(new Request('https://agents.rblvnt.com/store',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://rblvnt.com'},body:JSON.stringify({name:'human_demand_index',arguments:{}})}))
  const d=await res.json()
  assert.deepEqual(d.missing,['games','shoes'])
  assert.equal(d.turnoverPct,100)
  assert.equal(d.partial,true)
})
test('report fallback discloses limited coverage and never mislabels a report as a filing',async t=>{
  t.mock.method(globalThis,'fetch',async url=>url.includes('data.sec.gov')?new Response(null,{status:403}):Response.json({reports320193:{name:'Apple',ticker:'AAPL',items:[{report:'Annual report',filed:'2026-11-03'}],source:'https://stockanalysis.com/stocks/aapl/filings/',checked:new Date().toISOString()}}))
  const call=form=>rpc('tools/call',{name:'company_filings',arguments:{cik:'0000320193',form}})
  const d=(await call('10-K')).result.structuredContent
  assert.equal(d.partial,true)
  assert.equal(d.filings[0].form,'Annual report')
  assert.equal((await call('8-K')).result.isError,true)
})
test('weather fallback keeps missing probabilities out of the results and credits the provider',async t=>{
  const future=new Date(Date.now()+3600000).toISOString().slice(0,16)
  t.mock.method(globalThis,'fetch',async url=>url.includes('api.weather.gov')?new Response(null,{status:503}):Response.json({hourly:{time:[future],temperature_2m:[53],wind_speed_10m:[2],is_day:[1],weather_code:[1],precipitation_probability:[null]}}))
  const d=(await rpc('tools/call',{name:'weather_window',arguments:{lat:43.62,lon:-116.2}})).result.structuredContent
  assert.deepEqual(d.windows,[])
  assert.match(d.provider,/Open-Meteo/)
})
test('worker /healthz includes gitSha when env.GIT_SHA is configured and omits it when unset', async () => {
  const withoutSha = await worker.fetch(new Request('https://agents.rblvnt.com/healthz'), {}, {})
  assert.equal(withoutSha.status, 200)
  assert.deepEqual(await withoutSha.json(), { service: 'rblvnt.agents', version: '1.3.4', status: 'ok' })
  const withSha = await worker.fetch(new Request('https://agents.rblvnt.com/healthz'), { GIT_SHA: '7c2cdc90' }, {})
  assert.equal(withSha.status, 200)
  assert.deepEqual(await withSha.json(), { service: 'rblvnt.agents', version: '1.3.4', status: 'ok', gitSha: '7c2cdc90' })
})
