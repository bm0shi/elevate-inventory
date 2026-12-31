// Opens every screen in a real browser at desktop, tablet and phone sizes,
// logged in on a throwaway database, and fails on any page error. Also: a
// scan in Receiving fills the match box, and saving it moves stock once.
// Needs playwright, which is not an app dependency; skipped without it.
const test = require('node:test');
const assert = require('node:assert');
const { start, skip: noDb, P } = require('../routes/_app');
let pw = null; try { pw = require(process.env.PLAYWRIGHT || 'playwright'); } catch (e) {}
const skip = noDb || (!pw && !process.env.REQUIRE_ALL_TESTS ? 'playwright is not installed' : false);
const TABS = ['pendingprep', 'prep', 'prod', 'ship', 'onhand', 'reconcile', 'receive', 'log'];
const SIZES = { desktop: { viewport: { width: 1440, height: 900 } }, tablet: { viewport: { width: 1024, height: 768 } }, phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } };
let app, br;
test.before(async () => { if (skip) return; assert.ok(pw, 'playwright is not installed'); app = await start(); br = await pw.chromium.launch({ executablePath: process.env.CHROME }); });
test.after(async () => { if (br) await br.close(); if (app) await app.stop(); });

async function open(size) {
  const cx = await br.newContext({ ...SIZES[size], serviceWorkers: 'block', reducedMotion: 'reduce', timezoneId: 'America/Phoenix' });
  await cx.route(u => !u.href.includes('localhost'), r => r.abort());   // fonts and CDNs: never needed to pass
  const pg = await cx.newPage(), errs = [];
  pg.setDefaultTimeout(10000);
  pg.on('pageerror', e => errs.push(e.message)); pg.on('dialog', d => d.accept().catch(() => {}));
  await pg.goto(app.base + '/');
  const pwBox = '#login input[type=password]';
  await pg.waitForSelector(pwBox, { state: 'visible' });
  await pg.fill(pwBox, 'app-pw'); await pg.press(pwBox, 'Enter');
  await pg.waitForSelector('#login', { state: 'hidden' });
  const tab = t => pg.evaluate(t => [...document.querySelectorAll('.tab')].find(b => (b.getAttribute('onclick') || '').includes("'" + t + "'")).click(), t);
  return { cx, pg, errs, tab };
}
for (const size of Object.keys(SIZES)) test(`every screen opens without a page error (${size})`, { skip }, async () => {
  const { cx, pg, errs, tab } = await open(size), bad = [];
  const note = async n => { await pg.waitForLoadState('networkidle').catch(() => {}); await pg.waitForTimeout(100); if (errs.length) bad.push(n + ': ' + errs.splice(0).join(' | ')); };
  for (const t of TABS) { await tab(t); assert.ok(await pg.isVisible('#' + t), t + ' is not showing'); await note(t); }
  await tab('admin'); await pg.fill('#adminPw', 'owner-pw'); await pg.press('#adminPw', 'Enter');
  await pg.waitForSelector('#adminContent', { state: 'visible' });
  const subs = await pg.evaluate(() => [...new Set([...document.querySelectorAll('.subtab[data-sub]')].map(b => b.dataset.sub))]);
  assert.ok(subs.length > 25, 'only ' + subs.length + ' owner screens found');
  for (const s of subs) { await pg.evaluate(s => showSubTab(s), s); await note(s); }
  assert.deepStrictEqual(bad, []);
  await cx.close();
});
test('a scan in Receiving finds the product and saving moves stock once', { skip }, async () => {
  const { cx, pg, tab } = await open('tablet');
  const onhand = async () => (await app.pool.query('SELECT onhand FROM inv_stock WHERE asin=$1', [P.spray])).rows[0].onhand;
  const before = await onhand();
  await tab('receive'); await pg.fill('#scanIn', '850000000042'); await pg.press('#scanIn', 'Enter');
  await pg.waitForSelector('#matchIn.ok'); await pg.fill('#qtyIn', '7'); await pg.press('#qtyIn', 'Enter');
  for (let i = 0; i < 40 && (await onhand()) === before; i++) await new Promise(r => setTimeout(r, 100));
  // if it ever fails, say what the page showed: an error message, or a save still waiting
  const said = await pg.evaluate(() => 'waiting: ' + !!window._receiving + ', qty: ' + document.getElementById('qtyIn').value + ', ' + [...document.querySelectorAll('.errMsg, #toast.show')].map(e => e.textContent).join(' | '));
  assert.strictEqual(await onhand(), before + 7, said);
  await cx.close();
});

// Owner 12/29: "we may have zero on the shelf but 1000 at amazon".
for (const size of ['desktop', 'phone']) test(`Needs attention shows stock here and at Amazon (${size})`, { skip }, async () => {
  const { cx, pg, errs, tab } = await open(size);
  await tab('admin'); await pg.fill('#adminPw', 'owner-pw'); await pg.press('#adminPw', 'Enter');
  await pg.waitForSelector('#d2natabs [data-naview="top"]'); await pg.click('[data-naview="top"]');
  const cell = (asin, l) => pg.locator(`[data-na="${asin}"] td[data-l="${l}"]`).evaluate(e => parseInt(e.firstChild.textContent, 10));
  // the same numbers the page's product list holds, singles and duos apart
  const want = await pg.evaluate(a => { const p = products.find(x => x.asin === a); return [Math.max(p.fba_onhand, p.fba_fulfillable), p.fba_inbound, p.prepped_single]; }, P.duo);
  assert.deepStrictEqual([await cell(P.duo, 'At Amazon'), await cell(P.duo, 'On the way'), await cell(P.duo, 'Prepped')], want);
  assert.ok(await cell(P.duo, 'On hand') > 0, 'a duo shows how many its bottles build, not 0');
  const k = await pg.evaluate(() => { const f = o => Dash2.stockNeed(Object.assign({ sold: 300, avg: null, free: 0, pend: 0, prep: 0, way: 0, at: 0 }, o)).k;
    return [f({ at: 1000 }), f({ at: 300 }), f({}), f({ prep: 400 }), f({ free: 400 }), f({ at: 1000, free: 400 }), f({ sold: 0 }), f({ sold: 0, avg: 30 })]; });
  assert.deepStrictEqual(k, ['shelf', 'soon', 'both', 'ship', 'prep', 'ok', 'none', 'both']);
  assert.ok(await pg.evaluate(() => document.getElementById('d2-alerts').scrollWidth <= document.getElementById('d2-alerts').clientWidth + 1), 'the table runs off the card');
  assert.deepStrictEqual(errs, []);
  await cx.close();
});
test('Owed by Cosmoprof totals what is owed and credited at the price paid', { skip }, async () => {
  await app.pool.query(`INSERT INTO inv_invoices(order_number,invoice_date,status,completed_at) VALUES('262427706-4','11/19/26','received',now()),('262696435','12/15/26','received',now())`);
  await app.pool.query(`INSERT INTO inv_invoice_items(order_number,cosmo_num,description,asin,qty_expected,qty_received,qty_owed,credited_qty,credited_at,unit_cost) VALUES
    ('262427706-4','570941','COLOR PROTECT CONDITIONER LITER',$1,60,48,12,0,NULL,12.35),('262427706-4','570131','THE CONDITIONER LITER',$1,360,252,108,0,NULL,10.1),
    ('262427706-4','579999','NO PRICE ITEM',NULL,5,4,1,0,NULL,NULL),('262696435','570333','EXTRA BODY SHAMPOO LITER',$2,240,228,0,12,now(),9.99)`, [P.cond, P.shampoo]);
  const { cx, pg, errs, tab } = await open('desktop');
  await tab('admin'); await pg.fill('#adminPw', 'owner-pw'); await pg.press('#adminPw', 'Enter');
  await pg.waitForSelector('#adminContent', { state: 'visible' }); await pg.evaluate(() => { showSubTab('shortages'); toggleShortHist(); });
  await pg.waitForSelector('#shortOpen [data-total]');
  assert.strictEqual(await pg.textContent('#shortOpen [data-total]'), '$1,239.00');
  assert.strictEqual(await pg.textContent('#shortHist [data-total]'), '$119.88');
  const top = await pg.textContent('#shortTotals');
  assert.ok(top.includes('$1,239.00 owed') && top.includes('$119.88 credited') && top.includes('1 line has no price'), top);
  await pg.click('#shortOpen th:has-text("Amount owed")');
  assert.match(await pg.textContent('#shortOpen tbody tr'), /THE CONDITIONER LITER/);
  assert.deepStrictEqual(errs, []);
  await cx.close();
});
test('Needs attention prints net profit as sales − Amazon fees − item cost, nothing else', { skip }, async () => {
  const { cx, pg, errs, tab } = await open('desktop');
  await cx.addInitScript(() => { window.print = () => { window._printed = true; }; });
  await tab('admin'); await pg.fill('#adminPw', 'owner-pw'); await pg.press('#adminPw', 'Enter');
  await pg.waitForSelector('#d2natabs [data-naview="top"]'); await pg.click('[data-naview="top"]');
  await pg.waitForFunction(a => /\$/.test((document.querySelector(`[data-na="${a}"] td[data-l="Net profit"]`) || {}).textContent || ''), P.shampoo);
  const [w] = await Promise.all([cx.waitForEvent('page'), pg.click('[data-naprint]')]);
  await w.waitForSelector('tfoot');
  const day = k => new Date(Date.parse(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }) + 'T00:00:00Z') - k * 864e5).toISOString().slice(0, 10);
  const api = await (await fetch(`${app.base}/api/finance/top-sellers?limit=500&from=${day(29)}&to=${day(0)}`, { headers: { 'x-owner-password': 'owner-pw', 'x-app-password': 'app-pw' } })).json();
  const row = api.items.find(i => i.asin === P.shampoo), cells = await w.locator('tbody tr', { hasText: P.shampoo }).locator('td').allInnerTexts();
  const net = i => i.sales + (i.breakdown.amazon - i.breakdown.product) * i.units, usd = v => (v < 0 ? '−$' : '$') + Math.abs(Math.round(v)).toLocaleString('en-US');
  assert.deepStrictEqual([cells[1], cells[2], cells[4], cells[5]], [String(row.units), usd(row.sales), usd(-12.5 * row.units), usd(net(row))]);
  assert.strictEqual((await w.locator('tfoot td').allInnerTexts())[5], usd(api.items.filter(i => i.profit != null).reduce((t, i) => t + net(i), 0)));
  assert.deepStrictEqual(errs, []);
  await cx.close();
});
// Owner 12/31: errors faded after 1.8 s, and the camera reader came from an outside site.
for (const size of ['tablet', 'phone']) test(`an error stays until tapped, and the camera reader comes from the app (${size})`, { skip }, async () => {
  const { cx, pg, errs, tab } = await open(size);
  if (size === 'tablet') await pg.evaluate(() => document.documentElement.classList.add('tablet'));
  assert.strictEqual(await pg.evaluate(() => typeof ZXing.BrowserMultiFormatReader), 'function');   // outside sites are blocked here
  await tab('receive'); await pg.focus('#scanIn');
  await pg.evaluate(() => { toast('Not saved', true); toast('Not saved', true); toast('Saved 7'); });
  const box = q => pg.locator(q).boundingBox(), ok = await box('#toast'), er = await box('#errStack');
  assert.ok(ok.y + ok.height <= er.y, 'an error covers the Saved message');
  await pg.waitForTimeout(2300);
  assert.strictEqual(await pg.locator('.errMsg').count(), 1);
  assert.ok(!(await pg.getAttribute('#toast', 'class')).includes('show'), 'the ordinary message still fades');
  await pg.evaluate(() => { for (const t of 'abcd') toast('Problem ' + t, true); });
  assert.deepStrictEqual(await pg.locator('.errMsg span').allTextContents(), ['Problem b', 'Problem c', 'Problem d']);
  for (let i = 0; i < 3; i++) await pg.locator('.errMsg').first().click();
  assert.strictEqual(await pg.locator('.errMsg').count(), 0);
  assert.strictEqual(await pg.evaluate(() => document.activeElement.id), 'scanIn', 'the scan box keeps the cursor');
  assert.deepStrictEqual(errs, []);
  await cx.close();
});
// Owner 12/31: the new menu is his to turn on, inside Admin, and employees never see it.
for (const size of ['desktop', 'phone']) test(`the new owner menu: off by default, every page reachable, gone in the warehouse and when locked (${size})`, { skip }, async () => {
  const { cx, pg, errs, tab } = await open(size), nav = () => pg.evaluate(() => document.documentElement.classList.contains('onav'));
  assert.strictEqual(await pg.locator('.panel.active').getAttribute('id'), 'pendingprep');
  await tab('admin'); await pg.fill('#adminPw', 'owner-pw'); await pg.press('#adminPw', 'Enter');
  await pg.waitForSelector('#adminContent', { state: 'visible' });
  assert.ok(!(await nav()) && await pg.isVisible('#sub-dashboard'), 'the old menu is the default');
  await pg.click('text=Try the new menu');
  await pg.waitForFunction(() => /\$/.test((document.querySelector('.on .nums .v') || {}).textContent || ''));
  assert.ok(await nav()); assert.ok(!(await pg.isVisible('.tabs')) && !(await pg.isVisible('.subtabs')));
  const net = await (await fetch(`${app.base}/api/finance/pnl?months=2`, { headers: { 'x-owner-password': 'owner-pw', 'x-app-password': 'app-pw' } })).json();
  const m = net.months.filter(x => x.hasData).sort((a, b) => a.month < b.month ? 1 : -1)[0];
  assert.strictEqual(await pg.locator('.on .nums .v').first().textContent(), (m.net < 0 ? '−$' : '$') + Math.abs(Math.round(m.net)).toLocaleString('en-US'));
  // each page of the old menu is in the new one, once, and opens
  const all = await pg.evaluate(() => [...new Set([...document.querySelectorAll('.subtab[data-sub]')].map(b => b.dataset.sub))].sort());
  assert.deepStrictEqual(await pg.evaluate(() => OwnerMenu.SECTIONS.flatMap(s => s[2]).sort()), all);
  if (size === 'phone') { await pg.click('#onBar >> text=Money'); await pg.click('.on >> text=Cash & Draws'); } else { await pg.click('#onSide >> text=Money'); await pg.click('#onSide >> text=Cash & Draws'); }
  await pg.waitForSelector('#sub-fcash', { state: 'visible' });
  assert.ok(await pg.evaluate(() => document.getElementById('sub-fcash').getBoundingClientRect().top < 140), 'the page starts at the top');
  await pg.evaluate(() => { showSubTab('ownerhome'); });
  assert.ok(await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing runs off the side');
  await tab('receive'); assert.ok(!(await nav()) && await pg.isVisible('.tabs'));
  await tab('admin'); await pg.waitForFunction(() => document.documentElement.classList.contains('onav'));
  await pg.evaluate(() => adminLock()); assert.ok(!(await nav()) && await pg.isVisible('#adminGate') && await pg.isVisible('.tabs'));
  await pg.fill('#adminPw', 'owner-pw'); await pg.press('#adminPw', 'Enter'); await pg.waitForFunction(() => document.documentElement.classList.contains('onav'));
  await pg.evaluate(() => ownerMenuSet(false)); assert.ok(!(await nav()) && await pg.isVisible('.subtabs') && await pg.isVisible('#sub-dashboard'));
  assert.deepStrictEqual(errs, []);
  await cx.close();
});
// Owner 12/31: tap a period and the graph shows it; what it says must be the table's own numbers.
for (const size of ['desktop', 'phone']) test(`Home's graph follows the period picked (${size})`, { skip }, async () => {
  const { cx, pg, errs, tab } = await open(size);
  // enough days for this and last year, a different amount each day
  await app.pool.query(`INSERT INTO inv_sales_daily(day,units,sales,est,orders) SELECT d::date, 5, 100 + EXTRACT(DOY FROM d) + 40 * (EXTRACT(YEAR FROM d) - 2024), 0, 5
    FROM generate_series(make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int - 1, 1, 1)::timestamp, CURRENT_DATE::timestamp, interval '1 day') d ON CONFLICT (day) DO NOTHING`);
  await tab('admin'); await pg.fill('#adminPw', 'owner-pw'); await pg.press('#adminPw', 'Enter');
  await pg.waitForSelector('#adminContent', { state: 'visible' });
  await pg.evaluate(() => ownerMenuSet(true));
  await pg.waitForSelector('.on tr[data-on="see:ytd"] td b');
  assert.strictEqual(await pg.getAttribute('.on .picks [aria-pressed=true]', 'data-on'), 'pick:today');
  const seen = new Set();
  for (const k of ['7', '30', 'mtd', 'ytd']) for (const how of ['see', 'pick']) {
    await pg.click('.on .picks [data-on="pick:today"]');
    await pg.click(`.on button[data-on="${how}:${k}"]`);
    const r = await pg.evaluate(k => { const t = [...document.querySelectorAll('.on tr[data-on="see:' + k + '"] td')].map(x => x.textContent), q = s => (document.querySelector(s) || {}).textContent;
      const p = s => { const e = document.querySelector('#onChart ' + s); return e && e.getAttribute('d'); };
      return { t, big: q('#onSales .big'), before: q('#onSales .key b'), cu: p('.cu'), pv: p('.pv'), on: document.querySelector('.on tr.sel').dataset.on, wide: document.documentElement.scrollWidth > innerWidth }; }, k);
    assert.strictEqual(r.big, r.t[0], k + ': the total'); assert.strictEqual(r.before, r.t[1], k + ': the period before');
    assert.ok(r.cu && r.pv && r.big !== '—', k + ' is drawn'); assert.strictEqual(r.on, 'see:' + k); assert.ok(!r.wide);
    assert.strictEqual(await pg.evaluate(() => getComputedStyle(document.querySelector('.on tr.sel')).display), 'table-row');
    // owner 12/31: tap a day (a month, for the year) and it shows that one's sales. Sliding across every
    // mark must add up to the total, and the first and last must be the right day.
    if (how === 'pick') {
      const g = await pg.evaluate(async () => {
        const c = document.getElementById('onChart'), b = c.getBoundingClientRect(), money = t => +t.replace(/[^\d-]/g, ''), all = [];
        for (let x = 0; x <= b.width; x += 1) { c.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: b.left + x, clientY: b.top + 20 }));
          const n = document.querySelector('#onTip b').textContent, v = money(document.querySelector('#onTip .amt').textContent); if (!all.length || all[all.length - 1].n !== n) all.push({ n, v }); }
        return { all, marks: (document.querySelector('#onChart .mk').getAttribute('d').match(/M/g) || []).length, big: money(document.querySelector('#onSales .big').textContent), at: !!document.querySelector('#onChart .at') };
      });
      assert.strictEqual(g.all.length, g.marks, k + ': every mark can be tapped'); assert.ok(g.at);
      assert.ok(Math.abs(g.all.reduce((t, q) => t + q.v, 0) - g.big) <= g.marks, k + ': the marks add up to the total');
      if (k === '7' || k === '30') assert.strictEqual(g.marks, +k);
      if (k === 'ytd') assert.ok(g.all[0].n.startsWith('January'), g.all[0].n);
      await pg.focus('#onChart'); await pg.press('#onChart', 'Home'); assert.strictEqual(await pg.textContent('#onTip b'), g.all[0].n);
    }
    if (how === 'see') { assert.ok(!seen.has(r.cu), 'each period has its own line'); seen.add(r.cu); await pg.waitForFunction(() => document.getElementById('onSales').getBoundingClientRect().top >= -1); }
  }
  assert.deepStrictEqual(errs, []);
  await cx.close();
});
// Owner 12/31: hide what barely sells while order planning, and print the top N of what's left.
for (const size of ['desktop', 'phone']) test(`Order Watch: minimums hide slow sellers, and the PDF prints the top N (${size})`, { skip }, async () => {
  const { cx, pg, errs, tab } = await open(size);
  await cx.addInitScript(() => { window.print = () => { window._printed = true; }; });
  await tab('admin'); await pg.fill('#adminPw', 'owner-pw'); await pg.press('#adminPw', 'Enter');
  await pg.waitForSelector('#adminContent', { state: 'visible' });
  await pg.evaluate(() => showSubTab('orderwatch')); await pg.waitForSelector('#owMin3');
  // made-up sales: 3P avg / ours. E has no 3P figure; F sells nothing at all; G is a total, not an average.
  await pg.evaluate(() => {
    const mk = (asin, avg, sold, worst, x) => ({ asin, duo: false, pack: 0, name: 'Clean Beauty Shampoo ' + asin + ', 10 oz', prep: 1, way: 2, at: 3, fba: 6, free: 4, sold, avg, total: null, totalS: null, coverOurs: worst, cover3p: null, worst, noSales: false, amazonOnly: false, ...x });
    window.owRows = () => [mk('A', 200, 90, 5), mk('B', 2.4, 2, 6), mk('C', 150, 0, 7), mk('D', 9.6, 40, 8), mk('E', null, 30, 9), mk('F', null, 0, null, { noSales: true }), mk('G', null, 1, 10, { total: 300, totalS: '300+' })];
    ssAvg = ssAvg || { ok: true }; sortState('ow', 'worst', 1); renderOrderWatch();
  });
  const ids = () => pg.evaluate(() => [...document.querySelectorAll('#owBody table:last-of-type tbody tr')].map(r => (r.textContent.match(/Shampoo ([A-G])/) || [])[1]).join(''));
  const type = async (id, v) => { await pg.fill(id, v); await pg.waitForTimeout(450); };
  assert.strictEqual(await ids(), 'ABCDEG');
  await type('#owMin3', '10'); assert.strictEqual(await ids(), 'ACDG', '~10 reaches 10');
  assert.strictEqual(await pg.evaluate(() => document.activeElement.id), 'owMin3', 'the cursor stays in the box');
  await type('#owMinUs', '10'); assert.strictEqual(await ids(), 'AD', 'both');
  await pg.click('#owBody button:text-is("Either")'); assert.strictEqual(await ids(), 'ACDEG', 'either: the one we ran out of stays');
  await pg.click('#owBody button:has-text("under the minimum")'); assert.strictEqual(await ids(), 'ABCDEG');
  await pg.click('#owBody button:has-text("under the minimum")');
  await type('#owMin3', ''); assert.strictEqual(await ids(), 'ADE', 'ours alone');
  await pg.evaluate(() => { const r = owRows(); window.owRows = () => r.map(x => ({ ...x, sold: null })); renderOrderWatch(); }); assert.strictEqual(await ids(), 'ABCDEG', 'not loaded hides nothing');
  await type('#owMinUs', '');
  assert.ok(!await pg.evaluate(() => document.documentElement.scrollWidth > innerWidth), 'too wide');
  await pg.click('#owPrintBtn'); await pg.fill('#owTop', '3');
  const [w] = await Promise.all([cx.waitForEvent('page'), pg.click('#owTopGo')]);
  await w.waitForSelector('tbody tr');
  assert.deepStrictEqual((await w.locator('tbody tr td:nth-child(2) a').allInnerTexts()).map(t => t.slice(-1)), ['A', 'B', 'C']);
  assert.match(await w.textContent('h1'), /top 3 of 6/); assert.ok((await w.textContent('tbody')).includes('10 oz'));
  await w.waitForFunction(() => window._printed).catch(() => {});
  assert.deepStrictEqual(errs, []);
  await cx.close();
});
