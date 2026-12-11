import json, pathlib
from playwright.sync_api import sync_playwright
fx = pathlib.Path('fixture.json').read_text()
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page(viewport={'width':1280,'height':800})
    errs=[]; pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.route('**/api/interpreter', lambda r: r.fulfill(status=200, content_type='application/json', headers={'Access-Control-Allow-Origin':'*'}, body=fx))
    pg.route('**/tile.openstreetmap.org/**', lambda r: r.abort())
    pg.goto('file:///tmp/build/app/index.html'); pg.wait_for_selector('#list li')
    print(pg.inner_text('#count'))
    pg.screenshot(path='shot1.png')
    pg.check('#onlyClub'); print(pg.inner_text('#count'))
    pg.fill('#search','TESTVEREIN C'); pg.wait_for_timeout(400); print(pg.inner_text('#count'))
    pg.screenshot(path='shot2.png')
    pg.fill('#search',''); pg.uncheck('#onlyClub'); pg.wait_for_timeout(300)
    pg.click('#list li >> nth=0'); pg.wait_for_timeout(1500)
    pg.screenshot(path='shot3.png'); print('popup' , pg.locator('.popup').count())
    print('errors', errs); b.close()
