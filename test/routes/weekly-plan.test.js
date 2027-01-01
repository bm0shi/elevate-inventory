// The Monday buying plan on the real server with made-up products: who may
// read it, what goes into it, and that it stays off until the owner turns it on.
const test = require('node:test');
const assert = require('node:assert');
const T = require('./_app');
const { P, skip } = T;
let app;
const q = (s, a) => app.pool.query(s, a);
const get = (who = 'owner') => app.call('GET', '/api/weekly-plan', { who });
const post = (p, body, who = 'owner') => app.call('POST', '/api/weekly-plan/' + p, { who, body });
test.before(async () => {
  if (skip) return;
  app = await T.start();
  // Sixty days of stock at Amazon beside the seeded sales.
  await q(`INSERT INTO inv_fba_daily(asin,day,onhand,fulfillable,inbound) SELECT a, CURRENT_DATE - d, 40, 40, 0
    FROM unnest($1::text[]) a, generate_series(0,59) d ON CONFLICT DO NOTHING`, [Object.values(P)]);
});
test.after(async () => { if (app) await app.stop(); });

test('owner only: it shows cost and sales', { skip }, async () => {
  for (const [m, p] of [['GET', ''], ['POST', '/settings'], ['POST', '/make']])
    assert.ok([401, 403].includes((await app.call(m, '/api/weekly-plan' + p, { who: 'staff', body: {} })).status), m + p);
});
test('the plan reads our own in-stock sales, and counts a pending invoice as on order', { skip }, async () => {
  const d = (await get()).body;
  assert.equal(d.ok, true); assert.equal(d.on, false);
  const row = [...d.plan.buy, ...d.plan.stop, ...d.hold].find(r => r.asin === P.shampoo);
  assert.ok(row, 'the shampoo is somewhere in the plan');
  // 3 a day alone plus about 3 a day inside the duo
  assert.ok(row.perDay > 5 && row.perDay < 7, String(row.perDay));
  // 240 on the shelf + 24 on the pending invoice + what Amazon holds of it and its duo
  const f = (await q(`SELECT x->>'asin' a, GREATEST((x->>'fba_onhand')::int,(x->>'fba_fulfillable')::int) + (x->>'fba_inbound')::int n FROM inv_cache, jsonb_array_elements(data) x WHERE cache_key='fba_inventory'`)).rows;
  const at = a => f.find(r => r.a === a).n;
  assert.equal(row.held, 240 + 24 + at(P.shampoo) + at(P.duo));
});
test('today is not counted: the day is not over', { skip }, async () => {
  const d = (await get()).body;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
  assert.ok(d.asOf < today);
});
test('settings are checked and kept', { skip }, async () => {
  assert.equal((await post('settings', { cashLimit: -5 })).status, 400);
  assert.equal((await post('settings', { sale: { start: 'soon', discount: 20 } })).status, 400);
  assert.equal((await post('settings', { sale: { start: '2027-02-20', discount: 95 } })).status, 400);
  const r = await post('settings', { cashLimit: 5000, sale: { start: '2027-02-20', discount: 20 } });
  assert.equal(r.status, 200);
  const d = (await get()).body;
  assert.equal(d.settings.cashLimit, 5000); assert.deepEqual(d.settings.sale, { start: '2027-02-20', discount: 20 });
  assert.equal((await post('settings', { cashLimit: null, sale: null })).status, 200);
  assert.equal((await get()).body.settings.sale, null);
});
test('making the plan saves one for the week and moves no stock', { skip }, async () => {
  const before = (await q('SELECT asin, onhand, transit FROM inv_stock ORDER BY asin')).rows;
  assert.equal((await post('make', {})).body.ok, true); assert.equal((await post('make', {})).body.ok, true);
  assert.equal((await q('SELECT COUNT(*)::int n FROM inv_weekly_plans')).rows[0].n, 1);
  assert.deepEqual((await q('SELECT asin, onhand, transit FROM inv_stock ORDER BY asin')).rows, before);
  const d = (await get()).body; assert.equal(d.saved.length, 1);
});
test('the screen does not warn about a shipment its own list already has', { skip }, async () => {
  await q(`INSERT INTO inv_sales_asin_daily(day,asin,units,sales) SELECT CURRENT_DATE - d, $1, 30, 600 FROM generate_series(1,59) d ON CONFLICT (day,asin) DO UPDATE SET units=30`, [P.spray]);
  const d = (await get()).body;
  assert.ok(d.plan.send.some(r => r.asin === P.spray)); assert.ok(!d.alerts.some(a => a.key === 'runout:' + P.spray));
});
test('bottles held for a customer order are left out of what can be sent', { skip }, async () => {
  const sent = async () => ((await get()).body.plan.send.find(r => r.asin === P.spray) || { qty: 0 }).qty;
  const before = await sent(), on = (await q('SELECT onhand FROM inv_stock WHERE asin=$1', [P.spray])).rows[0].onhand;
  assert.ok(before > 0);
  await q(`INSERT INTO inv_fbm_holds(order_id, product_asin, qty, state) VALUES('TEST-1', $1, $2, 'held')`, [P.spray, on]);
  assert.equal(await sent(), 0);
});
