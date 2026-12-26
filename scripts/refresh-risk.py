"""Retrieve non-paywalled US government financial series; no API key or paid service."""
import concurrent.futures, csv, datetime as dt, io, json, math, pathlib, re, sys, urllib.request, urllib.parse
from time import sleep
ROOT=pathlib.Path(__file__).resolve().parents[1]
START="2018-01-01"
FRED=['DCPF3M','RIFSPPNA2P2D07NB','RIFSPPNAAD07NB']
H10={'DEXMXUS':('mx','Mexican Peso'),'DEXBZUS':('bz','Brazilian Real'),'DEXSFUS':('sf','South African Rand')}
H10_BROAD_URL='https://www.federalreserve.gov/releases/h10/summary/jrxwtfb_nb.htm'
H10_BROAD_TITLE='Nominal Broad Dollar Index - Daily Index'
# CFTC Traders in Financial Futures, futures only, official contract codes.
COT_CODES={'1170E1':'COT_VIX','13874C':'COT_FIN','13874F':'COT_IND',
           '13874I':'COT_TECH','138748':'COT_STAP','13874J':'COT_UTIL',
           '239742':'COT_RUSSELL','13874A':'COT_SP','133741':'COT_BTC',
           '209742':'COT_NASDAQ','124603':'COT_DOW'}
COT='https://publicreporting.cftc.gov/resource/gpe5-46if.json'
TREASURY='https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/all/all?type={}&field_tdr_date_value=all&page&_format=csv'
NYFED='https://markets.newyorkfed.org/api/rates/{}/{}/search.json?startDate={}&endDate={}&type=rate'
OFR='https://www.financialresearch.gov/financial-stress-index/data/fsi.csv'
OFR_COLS={'credit':'OFR_CREDIT','funding':'OFR_FUNDING','volatility':'OFR_VOLATILITY','equityvaluation':'OFR_EQUITY','safeassets':'OFR_SAFE','unitedstates':'OFR_US','otheradvancedeconomies':'OFR_AE','emergingmarkets':'OFR_EM'}
def cutoff_date(now=None):
    # Accept already-published US close dates after 23:00 UTC (matching refresh-thrust.mjs).
    # Never advance or fabricate observation dates.
    ts=now or dt.datetime.now(dt.timezone.utc)
    return (ts+dt.timedelta(hours=1)).date().isoformat()
TODAY=cutoff_date()
def download(url):
    for attempt in range(2):
        try:
            req=urllib.request.Request(url,headers={'User-Agent':'RBLVNT Risk Monitor research (rblvnt.com/risk/); daily data refresh','Accept':'text/csv, text/html, application/json'})
            with urllib.request.urlopen(req,timeout=25) as r:
                raw=r.read(8_000_001)
            if len(raw)>8_000_000: raise ValueError('CSV too large')
            return raw.decode('utf-8-sig')
        except Exception:
            if attempt: raise
            sleep(2)
def valid(d,v,cutoff=None):
    if v is None or not d: return None
    limit=cutoff or TODAY
    try:
        date=dt.date.fromisoformat(d.strip()).isoformat()
        num=float(v)
        if START <= date < limit and math.isfinite(num): return date,num
    except (ValueError, TypeError): return None
def parse_fred(text,key):
    reader=csv.DictReader(io.StringIO(text))
    if not reader.fieldnames or key not in reader.fieldnames: raise ValueError('Unexpected FRED CSV headers')
    dk=next((k for k in reader.fieldnames if k.lower() in ('date','observation_date')),None)
    if not dk: raise ValueError('Missing date')
    return dict(x for row in reader if (x:=valid(row.get(dk),row.get(key))))
def load_fred(k):
    url='https://fred.stlouisfed.org/graph/fredgraph.csv?'+urllib.parse.urlencode({'id':k})
    try: return {k:parse_fred(download(url),k)}
    except Exception:
        return {k:parse_fred(download(url+'&cosd='+START),k)}
def parse_h10_rows(html):
    out={}
    for date,value in re.findall(r'<th\b[^>]*>\s*(\d{1,2}-[A-Z]{3}-\d{2})\s*</th>\s*<td\b[^>]*>\s*([^<]+?)\s*</td>',html):
        try: d=dt.datetime.strptime(date,'%d-%b-%y').date().isoformat()
        except ValueError: continue
        x=valid(d,value)
        if x and x[1]>0: out[x[0]]=x[1]
    return out
def parse_h10(html,title):
    if 'Historical Rates for the '+title not in html:
        raise ValueError('Unexpected H.10 country table')
    return parse_h10_rows(html)
def parse_h10_broad(html):
    if H10_BROAD_TITLE not in html:
        raise ValueError('Unexpected H.10 broad dollar table')
    return parse_h10_rows(html)
def load_h10(key):
    # Official country history tables contain the same H.10 rate series as FRED.
    country,title=H10[key]
    html=download('https://www.federalreserve.gov/Releases/H10/hist/dat00_'+country+'.htm')
    out=parse_h10(html,title)
    if len(out)<126: raise ValueError('Insufficient H.10 rows')
    return {key:out}
def load_broad_dollar():
    # Official Fed H.10 table matches FRED DTWEXBGS exactly; keep FRED as fallback.
    try:
        out=parse_h10_broad(download(H10_BROAD_URL))
        if len(out)<126: raise ValueError('Insufficient H.10 broad dollar rows')
        return {'DTWEXBGS':out}
    except Exception as h10_err:
        try:
            return load_fred('DTWEXBGS')
        except Exception as fred_err:
            raise RuntimeError(f'H.10 failed ({h10_err}); FRED fallback failed ({fred_err})')
def parse_treasury(text, fields):
    rows=csv.DictReader(io.StringIO(text)); names={k.lower():k for k in rows.fieldnames or []}
    if not all(field.lower() in names for field in fields.values()): raise ValueError('Missing Treasury columns')
    out={k:{} for k in fields}
    for row in rows:
        try: d=dt.datetime.strptime(row[names['date']],'%m/%d/%Y').date().isoformat()
        except (ValueError, KeyError): continue
        for key,field in fields.items():
            x=valid(d,row[names[field.lower()]])
            if x: out[key][x[0]]=x[1]
    return out
def treasury():
    nominal=parse_treasury(download(TREASURY.format('daily_treasury_yield_curve')),{'DGS2':'2 Yr','DGS10':'10 Yr','DGS3MO':'3 Mo'})
    real=parse_treasury(download(TREASURY.format('daily_treasury_real_yield_curve')),{'DFII5':'5 YR','REAL10':'10 YR'})
    be={d:round(v-real['REAL10'][d],4) for d,v in nominal['DGS10'].items() if d in real['REAL10']}
    return {**nominal,'DFII5':real['DFII5'],'T10YIE':be}
def nyfed(k):
    start='2018-04-03' if k=='SOFR' else START
    url=NYFED.format('secured' if k=='SOFR' else 'unsecured',k.lower(),start,TODAY)
    rows=json.loads(download(url))['refRates']
    return {k:dict(x for row in rows if row.get('type')==k and (x:=valid(row.get('effectiveDate'),row.get('percentRate'))))}
def parse_ofr(text):
    reader=csv.DictReader(io.StringIO(text)); headers={re.sub('[^a-z]','',k.lower()):k for k in reader.fieldnames or []}
    if 'date' not in headers: raise ValueError('Missing OFR date')
    # Fail closed on unknown schema; never map columns by position.
    found={v:headers[k] for k,v in OFR_COLS.items() if k in headers}
    if len(found)!=len(OFR_COLS): raise ValueError(f'OFR schema: only {len(found)} of {len(OFR_COLS)} required columns found: {list(headers)}')
    out={k:{} for k in found}
    for row in reader:
        for k,field in found.items():
            x=valid(row.get(headers['date']),row.get(field))
            if x: out[k][x[0]]=x[1]
    return out
def parse_cot(rows):
    """Asset-manager net long position as percent of all market open interest.
    Retain official report dates; engine applies a lag and bounded carry-forward.
    Reject unknown/duplicate observations rather than guessing the schema."""
    out={key:{} for key in COT_CODES.values()}
    for row in rows:
        code=row['cftc_contract_market_code']
        if code not in COT_CODES: raise ValueError('Unexpected CFTC contract code')
        date=row['report_date_as_yyyy_mm_dd'][:10]
        oi=float(row['open_interest_all'])
        long=float(row['asset_mgr_positions_long'])
        short=float(row['asset_mgr_positions_short'])
        if not all(math.isfinite(v) for v in (oi,long,short)) or oi<=0 or min(long,short)<0 or max(long,short)>oi:
            raise ValueError('Invalid CFTC position/open interest')
        obs=valid(date,100*(long-short)/oi)
        if obs:
            target=out[COT_CODES[code]]
            if date in target: raise ValueError('Duplicate CFTC date/contract')
            target[date]=round(obs[1],6)
    return out
def load_cot():
    codes=','.join("'"+code+"'" for code in COT_CODES)
    query={'$select':'cftc_contract_market_code,report_date_as_yyyy_mm_dd,open_interest_all,asset_mgr_positions_long,asset_mgr_positions_short',
           '$where':"report_date_as_yyyy_mm_dd >= '"+START+"T00:00:00' AND cftc_contract_market_code in ("+codes+")",
           '$order':'report_date_as_yyyy_mm_dd,cftc_contract_market_code',
           '$limit':5000}
    rows=[]
    for offset in range(0,50000,5000):
        page=json.loads(download(COT+'?'+urllib.parse.urlencode({**query,'$offset':offset})))
        if not isinstance(page,list) or len(page)>5000: raise ValueError('Unexpected CFTC response')
        rows.extend(page)
        if len(page)<5000: return parse_cot(rows)
    raise ValueError('CFTC pagination exceeded limit')
def build_payload(series,errors,received,allowed,old=None,now=None):
    old=old or {}
    now_iso=(now or dt.datetime.now(dt.timezone.utc)).isoformat()
    is_partial=bool(errors) or len(received)<len(allowed)
    prev_full=old.get('lastFullSuccessAt')
    if not prev_full and old.get('retrievedAt') and not old.get('sourceErrors'):
        prev_full=old.get('retrievedAt')
    last_full=prev_full if is_partial else now_iso
    return {
        'schema':1,
        'retrievedAt':now_iso,
        'refreshStatus':'partial' if is_partial else 'ok',
        'lastFullSuccessAt':last_full,
        'sourcesReceived':len(received),
        'sourcesExpected':len(allowed),
        'ceilingSource':'OFR_CREDIT',
        'series':series,
        'sourceErrors':errors,
        'latestDates':{k:max(v) for k,v in series.items() if v}
    }
def main():
    target=ROOT/'risk'/'public-series.json'
    old=json.loads(target.read_text()) if target.exists() else {'series':{}}
    allowed=set(FRED)|{'DTWEXBGS'}|set(H10)|set(COT_CODES.values())|set(OFR_COLS.values())|{'DGS2','DGS10','DGS3MO','DFII5','T10YIE','SOFR','EFFR'}
    series={k:v for k,v in old.get('series',{}).items() if k in allowed}; errors={}; received=[]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futures={pool.submit(load_fred,k):k for k in FRED}
        futures[pool.submit(load_broad_dollar)]='DTWEXBGS'
        for k in H10: futures[pool.submit(load_h10,k)]=k
        futures[pool.submit(lambda:parse_ofr(download(OFR)))]='OFR'
        futures[pool.submit(treasury)]='Treasury'
        futures[pool.submit(load_cot)]='CFTC TFF'
        for k in ['SOFR','EFFR']: futures[pool.submit(nyfed,k)]=k
        for future in concurrent.futures.as_completed(futures):
            k=futures[future]
            try:
                values=future.result()
                for key,observations in values.items():
                    if len(observations)<126:
                        errors[key]='Insufficient observations';continue
                    if series.get(key) and max(observations)<max(series[key]):
                        errors[key]='Source regressed';continue
                    series[key]=observations;received.append(key)
            except Exception as e:
                errors[k]=str(e)[:240];print(f'{k}: {e}',file=sys.stderr)
    if not received: raise SystemExit('All sources failed; keeping previous snapshot unchanged')
    payload=build_payload(series,errors,received,allowed,old=old)
    temp=target.with_suffix('.tmp');temp.write_text(json.dumps(payload,separators=(',',':'),allow_nan=False)+'\n');temp.replace(target)
    print('Updated',len(received),'of',len(allowed),'series;',len(errors),'source errors; status:',payload['refreshStatus'])
if __name__=='__main__': main()
