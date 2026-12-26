"""Deterministic parser and refresh-metadata tests; no network or live observations."""
import datetime as dt
import runpy
import unittest

m=runpy.run_path('scripts/refresh-risk.py',run_name='risk_test')
def make_h10_broad_html(count=130):
    start=dt.date(2024,1,2)
    rows=[]
    for i in range(count):
        d=(start+dt.timedelta(days=i)).strftime('%d-%b-%y').lstrip('0').upper()
        rows.append(f'<tr><th id="r1">{d}</th><td>{120.0+i*0.01:.4f}</td></tr>')
    return '<h5>Nominal Broad Dollar Index - Daily Index</h5><table>'+''.join(rows)+'</table>'

class TestPublicParsers(unittest.TestCase):
    def test_h10(self):
        html='Historical Rates for the Brazilian Real<tr><th scope="row"> 2-JAN-24 </th><td> 4.92 </td></tr><tr><th>3-JAN-24</th><td>ND</td></tr>'
        self.assertEqual(m['parse_h10'](html,'Brazilian Real'),{'2024-01-02':4.92})
        with self.assertRaises(ValueError): m['parse_h10'](html,'Mexican Peso')
    def test_h10_broad(self):
        html='<h5>Nominal Broad Dollar Index - Daily Index</h5><tr><th> 2-JAN-24 </th><td> 120.1234 </td></tr><tr><th>3-JAN-24</th><td>ND</td></tr><tr><th>4-JAN-24</th><td>0</td></tr>'
        self.assertEqual(m['parse_h10_broad'](html),{'2024-01-02':120.1234})
        with self.assertRaises(ValueError): m['parse_h10_broad']('<h5>Unexpected Table</h5><tr><th>2-JAN-24</th><td>120.0</td></tr>')
    def test_load_broad_dollar_h10_primary(self):
        ns=runpy.run_path('scripts/refresh-risk.py',run_name='risk_broad_primary')
        called=[]
        def fake_download(url):
            called.append(url)
            return make_h10_broad_html(130)
        ns['download'].__globals__['download']=fake_download
        ns['load_fred'].__globals__['load_fred']=lambda k: (_ for _ in ()).throw(AssertionError('FRED fallback should not run'))
        res=ns['load_broad_dollar']()
        self.assertEqual(called,[ns['H10_BROAD_URL']])
        self.assertEqual(len(res['DTWEXBGS']),130)
    def test_load_broad_dollar_fred_fallback(self):
        ns=runpy.run_path('scripts/refresh-risk.py',run_name='risk_broad_fallback')
        ns['download'].__globals__['download']=lambda url: (_ for _ in ()).throw(RuntimeError('H10 down'))
        ns['load_fred'].__globals__['load_fred']=lambda k: {k:{'2024-01-02':120.5}}
        self.assertEqual(ns['load_broad_dollar'](),{'DTWEXBGS':{'2024-01-02':120.5}})
    def test_load_broad_dollar_both_fail(self):
        ns=runpy.run_path('scripts/refresh-risk.py',run_name='risk_broad_both_fail')
        ns['download'].__globals__['download']=lambda url: (_ for _ in ()).throw(RuntimeError('H10 down'))
        ns['load_fred'].__globals__['load_fred']=lambda k: (_ for _ in ()).throw(RuntimeError('HTTP 403'))
        with self.assertRaises(RuntimeError) as ctx:
            ns['load_broad_dollar']()
        self.assertIn('H.10 failed',str(ctx.exception))
        self.assertIn('FRED fallback failed',str(ctx.exception))
    def test_cot(self):
        row={'cftc_contract_market_code':'133741','report_date_as_yyyy_mm_dd':'2024-01-02T00:00:00.000','open_interest_all':'100','asset_mgr_positions_long':'40','asset_mgr_positions_short':'12'}
        self.assertEqual(m['parse_cot']([row])['COT_BTC'],{'2024-01-02':28.0})
        with self.assertRaises(ValueError): m['parse_cot']([row,row])
        with self.assertRaises(ValueError): m['parse_cot']([{**row,'open_interest_all':'0'}])
        with self.assertRaises(ValueError): m['parse_cot']([{**row,'cftc_contract_market_code':'unknown'}])
    def test_cutoff_date_aligns_post_23_utc_close(self):
        before_close=dt.datetime(2026,12,22,22,59,tzinfo=dt.timezone.utc)
        after_close=dt.datetime(2026,12,22,23,37,tzinfo=dt.timezone.utc)
        self.assertEqual(m['cutoff_date'](before_close),'2026-12-22')
        self.assertEqual(m['cutoff_date'](after_close),'2026-12-23')
        self.assertIsNone(m['valid']('2026-12-22','4.1',cutoff=m['cutoff_date'](before_close)))
        self.assertEqual(m['valid']('2026-12-22','4.1',cutoff=m['cutoff_date'](after_close)),('2026-12-22',4.1))
    def test_build_payload_tracks_partial_and_preserves_last_full_success(self):
        allowed={'DGS2','OFR_CREDIT'}
        t1=dt.datetime(2026,12,22,4,10,tzinfo=dt.timezone.utc)
        full=m['build_payload'](
            {'DGS2':{'2026-12-21':4.2},'OFR_CREDIT':{'2026-12-18':-0.75}},
            {},['DGS2','OFR_CREDIT'],allowed,old={},now=t1
        )
        self.assertEqual(full['refreshStatus'],'ok')
        self.assertEqual(full['lastFullSuccessAt'],t1.isoformat())
        self.assertEqual(full['ceilingSource'],'OFR_CREDIT')
        self.assertEqual(full['sourcesReceived'],2)
        self.assertEqual(full['sourcesExpected'],2)
        t2=dt.datetime(2026,12,23,3,38,tzinfo=dt.timezone.utc)
        partial=m['build_payload'](
            {'DGS2':{'2026-12-22':4.3},'OFR_CREDIT':{'2026-12-18':-0.75}},
            {'OFR':'HTTP 503'},['DGS2'],allowed,old=full,now=t2
        )
        self.assertEqual(partial['refreshStatus'],'partial')
        self.assertEqual(partial['retrievedAt'],t2.isoformat())
        self.assertEqual(partial['lastFullSuccessAt'],t1.isoformat())
        self.assertEqual(partial['sourcesReceived'],1)
        self.assertEqual(partial['latestDates']['OFR_CREDIT'],'2026-12-18')
if __name__=='__main__': unittest.main()
