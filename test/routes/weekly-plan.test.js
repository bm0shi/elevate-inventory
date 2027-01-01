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
test('a later delivery of bottles already owed is counted once', { skip }, async () => {
  const held = async () => { const d = (await get()).body; return [...d.plan.buy, ...d.plan.stop, ...d.hold].find(r => r.asin === P.cond).held; };
  const before = await held();
  await q(`INSERT INTO inv_invoices(order_number,base_order,invoice_date,status) VALUES('261600009',NULL,'12/1/26','received'),('261600009-2','261600009','12/8/26','pending')`);
  await q(`INSERT INTO inv_invoice_items(order_number,cosmo_num,description,asin,qty_expected,qty_received,qty_owed,unit_cost) VALUES
    ('261600009','570002','TEST BRAND COND 33.8OZ',$1,40,15,25,13),('261600009-2','570002','TEST BRAND COND 33.8OZ',$1,20,0,0,13)`, [P.cond]);
  assert.equal(await held(), before + 25);   // 20 on the way and 5 still owed
});
test('a part sold only inside a kit is planned from the kit, not listed as unknown', { skip }, async () => {
  await q(`INSERT INTO inv_products(asin,name,sku,is_part,unit_cost) VALUES('PART-TEST1','Test Nail File','PART-TEST1',true,1)`);
  await q(`INSERT INTO inv_stock(asin,onhand) VALUES('PART-TEST1',90000)`);
  await q(`INSERT INTO inv_bundles(bundle_asin,component_asin,qty) VALUES($1,'PART-TEST1',1)`, [P.duo]);
  const d = (await get()).body;
  assert.ok(!d.plan.unknown.some(u => u.asin === 'PART-TEST1'));
  assert.ok(d.plan.stop.some(r => r.asin === 'PART-TEST1'));
});
test('a day Amazon never sent, or sent before it was over, is not read as no sales', { skip }, async () => {
  const perDay = async () => { const d = (await get()).body; return [...d.plan.buy, ...d.plan.stop, ...d.hold].find(r => r.asin === P.shampoo).perDay; };
  const before = await perDay(), last = `(now() AT TIME ZONE 'America/Los_Angeles')::date`;
  await q(`DELETE FROM inv_sales_asin_daily WHERE day >= ${last} - 8 AND day < ${last} AND asin <> $1`, [P.spray]);
  assert.ok(await perDay() < before * 0.9, 'read days with no rows are real zeros');
  await q(`DELETE FROM inv_sales_daily WHERE day >= ${last} - 8 AND day < ${last} - 1`);
  await q(`UPDATE inv_sales_daily SET updated_at = ((day + time '12:00') AT TIME ZONE 'America/Los_Angeles') WHERE day = ${last} - 1`);
  assert.ok(Math.abs(await perDay() - before) < 0.3, String(await perDay()));
});
test('a listing Amazon stopped is not sent, bought for or warned about', { skip }, async () => {
  await q(`DELETE FROM inv_fbm_holds WHERE order_id='TEST-1'`);
  const named = async () => { const d = (await get()).body; return [...d.plan.send, ...d.plan.unknown, ...d.alerts].some(r => r.asin === P.spray); };
  assert.ok(await named());
  await q(`INSERT INTO inv_stopped_listings(asin, reason) VALUES($1,'test')`, [P.spray]);
  assert.ok(!await named());
});
test('orders we ship ourselves are bought for, and not sent to Amazon', { skip }, async () => {
  await q('UPDATE inv_stock SET onhand=60 WHERE asin=$1', [P.extra]);
  await q(`INSERT INTO inv_sales_asin_daily(day,asin,units,sales) SELECT CURRENT_DATE - d, $1, 5, 100 FROM generate_series(1,59) d`, [P.extra]);
  const sent = async () => (await get()).body.plan.send.some(r => r.asin === P.extra);
  assert.ok(await sent(), 'the same sales through Amazon are sent for');
  // the same orders, shipped by us: one is in both records and counts once
  await q(`INSERT INTO inv_fbm_orders(order_id, sku, asin, product_asin, qty, ordered_at)
    SELECT 'FBM-' || d, 'SKU-GEL', $1, $1, 5, (CURRENT_DATE - d) + time '20:00' FROM generate_series(1,59) d`, [P.extra]);
  await q(`INSERT INTO inv_fbm_holds(order_id, sku, asin, product_asin, qty, state, ordered_at)
    SELECT 'FBM-' || d, 'SKU-GEL', $1, $1, 5, 'shipped', (CURRENT_DATE - d) + time '20:00' FROM generate_series(1,59) d`, [P.extra]);
  const d = (await get()).body, row = [...d.plan.buy, ...d.plan.stop, ...d.hold].find(r => r.asin === P.extra);
  assert.ok(!d.plan.send.some(r => r.asin === P.extra));
  assert.ok(Math.abs(row.perDay - 5) < 0.2, String(row.perDay));
});
test('a sale that starts today is not read as tomorrow', { skip }, async () => {
  await q('UPDATE inv_stock SET onhand=0 WHERE asin=$1', [P.extra]);
  await q(`DELETE FROM inv_fbm_orders`); await q(`DELETE FROM inv_fbm_holds`);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
  await post('settings', { cashLimit: null, sale: null });
  assert.ok((await get()).body.plan.buy.some(r => r.asin === P.extra));
  await post('settings', { sale: { start: today, discount: 20 } });
  const p = (await get()).body.plan;
  assert.equal(p.buy.length, 0); assert.ok(p.saleOrder.some(r => r.asin === P.extra));
});
test('stock that left here but is not in Amazon\'s count yet is still stock, once', { skip }, async () => {
  await q(`DELETE FROM inv_stopped_listings`);
  const held = async a => { const d = (await get()).body; return [...d.plan.buy, ...d.plan.stop, ...d.hold].find(r => r.asin === a).held; };
  const inbound = (a, n) => q(`UPDATE inv_cache SET data = (SELECT jsonb_agg(CASE WHEN x->>'asin'=$1 THEN x || jsonb_build_object('fba_inbound', $2::int) ELSE x END)
    FROM jsonb_array_elements(data) x) WHERE cache_key='fba_inventory'`, [a, n]);
  await post('settings', { sale: null });
  const sh = await held(P.shampoo), co = await held(P.cond);
  await q(`DELETE FROM inv_bundles WHERE component_asin='PART-TEST1'`);   // the duo is two bottles again
  // ten duos on a shipment, and five singles sent from the Ship screen
  await q(`INSERT INTO inv_shipments(shipment_id, shipment_name) VALUES('FBATEST1','Test')`);
  await q(`INSERT INTO inv_shipment_items(shipment_id, asin, qty, shipped_as) VALUES('FBATEST1',$1,10,$3),('FBATEST1',$2,10,$3)`, [P.shampoo, P.cond, P.duo]);
  await q('UPDATE inv_stock SET onhand = onhand - 10, transit = transit + 10 WHERE asin IN ($1,$2)', [P.shampoo, P.cond]);
  await app.call('POST', '/api/ship', { who: 'staff', body: { asin: P.shampoo, qty: 5 } });
  await inbound(P.duo, 0); await inbound(P.shampoo, 0);
  assert.equal(await held(P.shampoo), sh - 24);   // only the 12 + 12 Amazon said were coming are gone
  assert.equal(await held(P.cond), co - 12);
  await inbound(P.duo, 10); await inbound(P.shampoo, 5);   // Amazon catches up: the same units, not more
  assert.equal(await held(P.shampoo), sh - 24); assert.equal(await held(P.cond), co - 12);
  // an old shipment never cleared here is not trusted over Amazon's count
  await inbound(P.duo, 0); await q(`UPDATE inv_shipments SET created_at = now() - interval '20 days' WHERE shipment_id='FBATEST1'`);
  assert.equal(await held(P.cond), co - 22);
});
test('pre-labeled bottles are ready to send, not already going', { skip }, async () => {
  await q(`UPDATE inv_stock SET onhand=400, transit=0 WHERE asin=$1`, [P.extra]);
  const row = async () => (await get()).body.plan.send.find(r => r.asin === P.extra);
  const before = await row();
  assert.ok(before.qty > 20);
  await q(`INSERT INTO inv_prepped(asin, qty, prelabel_qty) VALUES($1,30,20) ON CONFLICT (asin) DO UPDATE SET qty=30, prelabel_qty=20`, [P.extra]);
  await q(`INSERT INTO inv_pending_prep(asin, qty, is_duo, prelabel) VALUES($1,360,false,true)`, [P.extra]);
  const r = await row();
  assert.equal(r.have, before.have + 10);   // only the 10 prepped for a shipment
  assert.equal(r.qty, before.qty - 10); assert.ok(r.labeled > 0);
});
