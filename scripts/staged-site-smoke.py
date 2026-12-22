from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse
import mimetypes,json
site=Path('.').resolve()
actions=[]
pairs=['oauth:chatgpt','oauth:codex']
def fixture(route):
 req=route.request
 url=urlparse(req.url)
 if url.netloc=='agents.rblvnt.com' and url.path=='/lab':
  options={'Access-Control-Allow-Origin':'https://rblvnt.com','Access-Control-Allow-Credentials':'true','Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'authorization, content-type'}
  if req.method=='OPTIONS':return route.fulfill(status=204,headers=options)
  data=req.post_data_json
  op=data['op']
  actions.append((op,data['args']))
  if op=='disconnect_actor':
   actor=data['args']['actor'];pairs.remove(actor)
   res=dict(scope='actor',actor=actor,disconnected=True)
  elif op=='disconnect':
   pairs.clear();res=dict(scope='all',disconnected=True)
  elif op=='me':res=dict(role='owner',name='fixture',types=['report'])
  elif op=='team':res=dict(members=[dict(name=i,role='delegate') for i in pairs])
  else:res=dict(items=[],before=None)
  return route.fulfill(json=res,headers=options)
 if url.netloc!='rblvnt.com':return route.abort()
 file=site/url.path.lstrip('/')
 if file.is_dir():file=file/'index.html'
 if file.exists() and file.is_relative_to(site):return route.fulfill(path=file,content_type=mimetypes.guess_type(file)[0] or 'text/plain')
 return route.fulfill(status=404)
with sync_playwright() as p:
 browser=p.chromium.launch(channel='chrome',headless=True)
 pg=browser.new_page();pg.set_default_timeout(4000);pg.route('**/*',fixture)
 errors=[];pg.on('pageerror',lambda e:errors.append(str(e)))
 pg.goto('https://rblvnt.com/risk/')
 pg.wait_for_function("!document.querySelector('#refresh').disabled && !document.querySelector('#coverage').textContent.includes('—')")
 print('risk',pg.inner_text('#coverage'),pg.inner_text('#thrust'),pg.inner_text('#notice')[:80]);assert 'refresh failed' not in pg.inner_text('#notice')
 for url in ['toolbox/','field-tools.html','connections/','movies/','observatory/']:
  pg.goto('https://rblvnt.com/'+url)
  assert pg.locator('link[rel=canonical]').count()==1,url
  if url=='toolbox/':assert pg.locator('h1').count()==1
 print('canonical links + toolbox heading OK')
 pg.goto('https://rblvnt.com/lab/')
 pg.locator('#key').fill('local-fixture');pg.locator('#key').press('Enter')
 pg.locator('#managePair summary').click()
 btn=pg.locator('#pairList .row').filter(has_text='oauth:codex').get_by_role('button')
 pg.once('dialog',lambda d:d.accept());btn.click()
 pg.wait_for_function("document.querySelectorAll('#pairList .row').length===1")
 assert pairs==['oauth:chatgpt']
 pg.once('dialog',lambda d:d.accept('wrong'));pg.locator('#disconnectPair').click()
 assert pairs==['oauth:chatgpt']
 pg.once('dialog',lambda d:d.accept('DISCONNECT ALL'));pg.locator('#disconnectPair').click()
 pg.wait_for_function("document.querySelectorAll('#pairList .row').length===0")
 assert pairs==[]
 print('mocked browser OAuth OK',[a for a in actions if a[0].startswith('disconnect')])
 print('browser errors',errors);assert not errors
 browser.close()
