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
  assert.strictEqual(await onhand(), before + 7);
  await cx.close();
});
