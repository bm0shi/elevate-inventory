// ============================================================
// STOCK-MOVING ROUTES, end to end: a real server on a throwaway database,
// driven like a worker would (receive, check in an invoice, prep, ship,
// undo, count), then the numbers are checked. The cases are the ways stock
// has gone wrong before: a double tap, two tablets at once, a retry after a
// dropped connection, doing a once-only action twice.
//
//   TEST_DATABASE_URL=postgres://.../elevate_test npm run test:routes
//
// The database is WIPED once _db-guard.js accepts it. Skipped
// when TEST_DATABASE_URL isn't set (plain `npm test` stays database-free).
// No Amazon or Keepa keys are passed, so nothing leaves the machine.
// ============================================================
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { Pool } = require('pg');
const { wipe } = require('./_db-guard');

const URL = process.env.TEST_DATABASE_URL;
const skip = !URL && !process.env.REQUIRE_ALL_TESTS ? 'TEST_DATABASE_URL not set' : false;
const PORT = 3900 + Math.floor(Math.random() * 90);
const APP = 'app-pw', OWNER = 'owner-pw';
let server, pool;

const H = (extra) => Object.assign({ 'Content-Type': 'application/json', 'x-app-password': APP }, extra || {});
async function post(p, body, { idem, owner } = {}) {
  const r = await fetch(`http://localhost:${PORT}${p}`, { method: 'POST', headers: H(Object.assign(idem ? { 'x-idem-key': idem } : {}, owner ? { 'x-owner-password': OWNER } : {})), body: JSON.stringify(body || {}) });
  let json = null; try { json = await r.json(); } catch (e) {}
  return { status: r.status, body: json };
}
const one = async (sql, args) => (await pool.query(sql, args)).rows[0];
const stock = async (asin) => (await one('SELECT COALESCE(onhand,0)::int AS onhand, COALESCE(transit,0)::int AS transit FROM inv_stock WHERE asin=$1', [asin])) || { onhand: 0, transit: 0 };
const prepped = async (asin) => ((await one('SELECT qty FROM inv_prepped WHERE asin=$1', [asin])) || { qty: 0 }).qty;
const pending = async (asin) => ((await one('SELECT COALESCE(SUM(qty),0)::int AS q FROM inv_pending_prep WHERE asin=$1', [asin])) || { q: 0 }).q;

test.before(async () => {
  if (skip) return;
  await wipe(URL);
  pool = new Pool({ connectionString: URL });
  server = spawn(process.execPath, [path.join(__dirname, '..', '..', 'server.js')], {
    env: { PATH: process.env.PATH, DATABASE_URL: URL, PORT: String(PORT), APP_PASSWORD: APP, OWNER_PASSWORD: OWNER },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + log)), 60000);
    const on = (d) => { log += d; if (/Live on port/.test(log)) { clearTimeout(t); resolve(); } if (/DB init failed/.test(log)) { clearTimeout(t); reject(new Error(log)); } };
    server.stdout.on('data', on); server.stderr.on('data', on);
  });
  // Two bottles and the duo made of one of each.
  await pool.query(`INSERT INTO inv_products(asin, name, sku, fnsku) VALUES ('TSTA','Test Shampoo','SKU-A','X00TESTAAA'),('TSTB','Test Conditioner','SKU-B','X00TESTBBB'),('TSTDUO','Test Duo','SKU-DUO','X00TESTDUO') ON CONFLICT (asin) DO NOTHING`);
  await pool.query(`INSERT INTO inv_bundles(bundle_asin, component_asin, qty) VALUES ('TSTDUO','TSTA',1),('TSTDUO','TSTB',1)`);
});
test.after(async () => { if (server) server.kill(); if (pool) await pool.end(); });

test('receive adds exactly what was scanned; nonsense quantities are refused', { skip }, async () => {
  const before = (await stock('TSTA')).onhand;
  assert.strictEqual((await post('/api/receive', { asin: 'TSTA', qty: 24 })).status, 200);
  assert.strictEqual((await stock('TSTA')).onhand, before + 24);
  // A barcode typed into the qty box
  assert.strictEqual((await post('/api/receive', { asin: 'TSTA', qty: 850000123456 })).status, 400);
  assert.strictEqual((await post('/api/receive', { asin: 'NOPE', qty: 1 })).status, 404);
  assert.strictEqual((await stock('TSTA')).onhand, before + 24);
});

test('a double tap (same action id) receives once', { skip }, async () => {
  const before = (await stock('TSTB')).onhand;
  const a = await post('/api/receive', { asin: 'TSTB', qty: 10 }, { idem: 'tap-1' });
  const b = await post('/api/receive', { asin: 'TSTB', qty: 10 }, { idem: 'tap-1' });
  assert.strictEqual(a.status, 200);
  assert.strictEqual(b.status, 200);   // the first reply, replayed
  assert.strictEqual((await stock('TSTB')).onhand, before + 10);
});

test('an invoice checks in once, even when two tablets complete it at the same moment', { skip }, async () => {
  await pool.query(`INSERT INTO inv_invoices(order_number, status) VALUES ('INV-T1','pending')`);
  await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, asin, qty_expected, qty_received) VALUES ('INV-T1','111','Test Shampoo','TSTA',12,12)`);
  const before = (await stock('TSTA')).onhand;
  const [r1, r2] = await Promise.all([post('/api/invoices/INV-T1/complete', {}), post('/api/invoices/INV-T1/complete', {})]);
  assert.deepStrictEqual([r1.status, r2.status].sort(), [200, 409]);
  assert.strictEqual((await stock('TSTA')).onhand, before + 12);
  // and a third try later still changes nothing
  assert.strictEqual((await post('/api/invoices/INV-T1/complete', {})).status, 409);
  assert.strictEqual((await stock('TSTA')).onhand, before + 12);
});

test('a short invoice line is saved as owed; late units come in once, never past what is owed', { skip }, async () => {
  await pool.query(`INSERT INTO inv_invoices(order_number, status) VALUES ('INV-T3','pending')`);
  await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, asin, qty_expected, qty_received, unit_cost) VALUES ('INV-T3','333','Test Shampoo','TSTA',197,0,5.00),('INV-T3','334','Test Conditioner','TSTB',10,0,4.00)`);
  const lines = (await pool.query(`SELECT id, asin FROM inv_invoice_items WHERE order_number='INV-T3' ORDER BY id`)).rows;
  const [la, lb] = lines;
  // typed counts, by line
  assert.strictEqual((await post('/api/invoices/INV-T3/set-line', { id: la.id, qty_received: 149 })).status, 200);
  assert.strictEqual((await post('/api/invoices/INV-T3/set-line', { id: lb.id, qty_received: 10 })).status, 200);
  // late units are refused before the invoice is checked in
  assert.strictEqual((await post('/api/invoices/INV-T3/receive-late', { id: la.id, qty: 5 })).status, 409);
  const a0 = (await stock('TSTA')).onhand;
  assert.strictEqual((await post('/api/invoices/INV-T3/complete', {})).status, 200);
  assert.strictEqual((await stock('TSTA')).onhand, a0 + 149);
  assert.strictEqual((await one('SELECT qty_owed FROM inv_invoice_items WHERE id=$1', [la.id])).qty_owed, 48);
  assert.strictEqual((await one('SELECT qty_owed FROM inv_invoice_items WHERE id=$1', [lb.id])).qty_owed, 0);
  // a double tap of the same late receipt adds once
  const [r1, r2] = await Promise.all([
    post('/api/invoices/INV-T3/receive-late', { id: la.id, qty: 40 }, { idem: 'late-1' }),
    post('/api/invoices/INV-T3/receive-late', { id: la.id, qty: 40 }, { idem: 'late-1' })]);
  assert.ok([r1.status, r2.status].includes(200));
  assert.strictEqual((await stock('TSTA')).onhand, a0 + 189);
  // more than is still owed (8) is refused; nothing owed on a full line
  assert.strictEqual((await post('/api/invoices/INV-T3/receive-late', { id: la.id, qty: 9 })).status, 409);
  assert.strictEqual((await post('/api/invoices/INV-T3/receive-late', { id: lb.id, qty: 1 })).status, 409);
  assert.strictEqual((await post('/api/invoices/INV-T3/receive-late', { id: la.id, qty: 8 })).status, 200);
  assert.strictEqual((await stock('TSTA')).onhand, a0 + 197);
  const row = await one('SELECT qty_received, qty_owed FROM inv_invoice_items WHERE id=$1', [la.id]);
  assert.deepStrictEqual([row.qty_received, row.qty_owed], [197, 0]);
  assert.strictEqual((await one(`SELECT qty FROM inv_cost_history WHERE order_number='INV-T3' AND asin='TSTA'`)).qty, 197);
  assert.strictEqual((await post('/api/invoices/INV-T3/receive-late', { id: la.id, qty: 1 })).status, 409);
  const list = await (await fetch(`http://localhost:${PORT}/api/invoices`, { headers: H() })).json();
  assert.strictEqual(list.find(i => i.order_number === 'INV-T3').owed, 0);
});

test('a split invoice: each delivery is its own check-in; a repeat slip is refused; the later one takes down what was owed', { skip }, async () => {
  // 573244 is in the seeded Cosmo map; stock is read from whatever it maps to
  const slip = (shp, shipped) => ['10/7/26 Beauty Systems Group', 'FOR ORDER NUMBER: 262106088', shp ? 'SHP# ' + shp : '',
    `573244 PM TEA TREE SPECIAL SHAMPOO LITER 2000 22.91 ${shipped} ${(shipped * 22.91).toFixed(2)} N`].join('\n');
  // first delivery: the invoice says 1322, 1300 came; checked in short
  const a = await post('/api/invoices/add-multi', { text: slip('262100001', 1322) });
  assert.strictEqual(a.status, 200);
  assert.strictEqual(a.body.created[0].orderNumber, '262106088');
  const l1 = await one(`SELECT id, asin FROM inv_invoice_items WHERE order_number='262106088'`);
  assert.ok(l1.asin);
  const LITER = l1.asin;
  assert.strictEqual((await post('/api/invoices/262106088/set-line', { id: l1.id, qty_received: 1300 })).status, 200);
  const s0 = (await stock(LITER)).onhand;
  assert.strictEqual((await post('/api/invoices/262106088/complete', {})).status, 200);
  assert.strictEqual((await stock(LITER)).onhand, s0 + 1300);
  assert.strictEqual((await one('SELECT qty_owed FROM inv_invoice_items WHERE id=$1', [l1.id])).qty_owed, 22);
  // the same first slip again: refused, nothing changes
  const again = await post('/api/invoices/add-multi', { text: slip('262100001', 1322) });
  assert.strictEqual(again.status, 400);
  assert.match(again.body.error, /already added as #262106088/);
  // a week later, two slips at once (two phones): -2 and -3, never both -2
  const [b, c] = await Promise.all([post('/api/invoices/add-multi', { text: slip('262114389', 678) }),
                                    post('/api/invoices/add-multi', { text: slip('262119999', 5) })]);
  assert.deepStrictEqual([b.body.created[0].orderNumber, c.body.created[0].orderNumber].sort(), ['262106088-2', '262106088-3']);
  assert.ok(b.body.created[0].laterDelivery);
  // the same later slip pasted again while it waits: still one -2/-3, not a -4
  assert.strictEqual((await post('/api/invoices/add-multi', { text: slip('262114389', 678) })).status, 200);
  assert.strictEqual((await one(`SELECT COUNT(*)::int AS n FROM inv_invoices WHERE base_order='262106088'`)).n, 2);
  // the 678 delivery checks in on its own, once (two tablets at once)
  const p2 = (await one(`SELECT i.order_number, ii.id FROM inv_invoices i JOIN inv_invoice_items ii ON ii.order_number=i.order_number WHERE i.photo_slips @> ARRAY['262114389']`));
  assert.strictEqual((await post(`/api/invoices/${p2.order_number}/set-line`, { id: p2.id, qty_received: 678 })).status, 200);
  const s1 = (await stock(LITER)).onhand;
  const [d1, d2] = await Promise.all([post(`/api/invoices/${p2.order_number}/complete`, {}), post(`/api/invoices/${p2.order_number}/complete`, {})]);
  assert.deepStrictEqual([d1.status, d2.status].sort(), [200, 409]);
  assert.strictEqual((await stock(LITER)).onhand, s1 + 678);
  // the first delivery no longer says Cosmoprof owes the 22 that came
  assert.strictEqual((await one('SELECT qty_owed FROM inv_invoice_items WHERE id=$1', [l1.id])).qty_owed, 0);
  // and once checked in, that slip is refused too
  assert.match((await post('/api/invoices/add-multi', { text: slip('262114389', 678) })).body.error, /already added/);
});

test('a new product added from an invoice line is linked once; an existing product is never overwritten', { skip }, async () => {
  await pool.query(`INSERT INTO inv_invoices(order_number, status) VALUES ('INV-NP','pending')`);
  await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, qty_expected, qty_received) VALUES ('INV-NP','999001','PM NEW THING 3 OZ',12,0)`);
  // an ASIN already in the catalog: refused, its SKU untouched
  await pool.query(`INSERT INTO inv_products(asin, name, sku) VALUES ('B0EXISTS01','Kept Name','KEEP-SKU') ON CONFLICT (asin) DO NOTHING`);
  const dup = await post('/api/invoices/new-product', { asin: 'B0EXISTS01', cosmo_num: '999001', name: 'Other' });
  assert.strictEqual(dup.status, 409);
  assert.strictEqual((await one(`SELECT sku FROM inv_products WHERE asin='B0EXISTS01'`)).sku, 'KEEP-SKU');
  assert.strictEqual((await post('/api/invoices/new-product', { asin: 'nope', cosmo_num: '999001', name: 'x' })).status, 400);
  // the real add: product, stock row, unverified link, the line linked; a second tap is refused
  const [a, b] = await Promise.all([
    post('/api/invoices/new-product', { asin: 'b0newprod1', cosmo_num: '999001', name: 'PM NEW THING 3 OZ' }),
    post('/api/invoices/new-product', { asin: 'B0NEWPROD1', cosmo_num: '999001', name: 'PM NEW THING 3 OZ' })]);
  assert.deepStrictEqual([a.status, b.status].sort(), [200, 409]);
  assert.strictEqual((await one(`SELECT asin FROM inv_invoice_items WHERE order_number='INV-NP'`)).asin, 'B0NEWPROD1');
  const m = await one(`SELECT asin, verified FROM inv_cosmo_map WHERE cosmo_num='999001'`);
  assert.deepStrictEqual([m.asin, m.verified], ['B0NEWPROD1', false]);
  assert.strictEqual((await stock('B0NEWPROD1')).onhand, 0);
});

test('Shortages: an owed line is listed; marking it credited moves it to history without touching stock', { skip }, async () => {
  await pool.query(`INSERT INTO inv_invoices(order_number, invoice_date, status) VALUES ('INV-T4','10/1/26','pending')`);
  await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, asin, qty_expected, qty_received) VALUES ('INV-T4','444','Test Conditioner','TSTB',30,24)`);
  assert.strictEqual((await post('/api/invoices/INV-T4/complete', {})).status, 200);
  const get = async () => (await (await fetch(`http://localhost:${PORT}/api/shortages`, { headers: H() })).json()).rows.find(r => r.order_number === 'INV-T4');
  let r = await get();
  assert.deepStrictEqual([r.invoice_date, r.qty_expected, r.qty_received, r.qty_owed], ['10/1/26', 30, 24, 6]);
  const b0 = (await stock('TSTB')).onhand;
  assert.strictEqual((await post('/api/invoices/INV-T4/clear-owed', { id: r.id })).status, 200);
  assert.strictEqual((await post('/api/invoices/INV-T4/clear-owed', { id: r.id })).status, 404);
  r = await get();
  assert.deepStrictEqual([r.qty_owed, r.credited_qty], [0, 6]);
  assert.strictEqual((await stock('TSTB')).onhand, b0);
  assert.strictEqual((await post('/api/invoices/INV-T4/receive-late', { id: r.id, qty: 1 })).status, 409);
});

// Owner 12/29: "go off price we paid and show me the amounts owed and credited".
test('Shortage prices: that invoice\'s own price, owner only, and no price is null, never 0', { skip }, async () => {
  await pool.query(`INSERT INTO inv_invoices(order_number, invoice_date, status) VALUES ('INV-T9','10/2/26','received')`);
  const { rows } = await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, asin, qty_expected, qty_received, qty_owed, unit_cost) VALUES
    ('INV-T9','901','Priced','TSTB',30,24,6,7.35), ('INV-T9','902','No price',NULL,5,4,1,NULL), ('INV-T9','903','Filed cost','TSTA',5,4,1,NULL) RETURNING id`);
  await pool.query(`INSERT INTO inv_cost_history(asin, order_number, invoice_date, unit_cost, qty) VALUES ('TSTA','INV-T9','10/2/26',4.1,4)`);
  const get = h => fetch(`http://localhost:${PORT}/api/shortages/prices`, { headers: H(h) });
  assert.strictEqual((await get()).status, 403);
  const { prices } = await (await get({ 'x-owner-password': OWNER })).json();
  assert.deepStrictEqual(rows.map(r => prices[r.id]), [7.35, null, 4.1]);
  const staff = await (await fetch(`http://localhost:${PORT}/api/shortages`, { headers: H() })).json();
  assert.ok(!/cost|price/.test(Object.keys(staff.rows[0]).join()), 'the warehouse list carries no cost');
  await pool.query(`DELETE FROM inv_cost_history WHERE order_number='INV-T9'`); await pool.query(`DELETE FROM inv_invoice_items WHERE order_number='INV-T9'`); await pool.query(`DELETE FROM inv_invoices WHERE order_number='INV-T9'`);
});

test('an invoice with an unmapped line stops instead of silently dropping units', { skip }, async () => {
  await pool.query(`INSERT INTO inv_invoices(order_number, status) VALUES ('INV-T2','pending')`);
  await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, asin, qty_expected, qty_received) VALUES ('INV-T2','222','Mystery item',NULL,5,5)`);
  const r = await post('/api/invoices/INV-T2/complete', {});
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.error, 'unmapped_lines');
  assert.strictEqual((await one(`SELECT status FROM inv_invoices WHERE order_number='INV-T2'`)).status, 'pending');
});

test('a duo work order: two taps together make one order, not two', { skip }, async () => {
  const [a, b] = await Promise.all([
    post('/api/pending-prep/add', { asin: 'TSTA', qty: 5, isDuo: true, duoAsin: 'TSTDUO' }),
    post('/api/pending-prep/add', { asin: 'TSTA', qty: 5, isDuo: true, duoAsin: 'TSTDUO' }),
  ]);
  assert.strictEqual(a.status, 200); assert.strictEqual(b.status, 200);
  const rows = (await pool.query(`SELECT qty FROM inv_pending_prep WHERE asin='TSTDUO'`)).rows;
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].qty, 10);
  // A duo that doesn't contain the bottle is refused
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTA', qty: 1, isDuo: true, duoAsin: 'TSTB' })).status, 400);
});

test('finishing the same prep job twice at once moves it to Prepped once', { skip }, async () => {
  const job = await one(`SELECT id, qty FROM inv_pending_prep WHERE asin='TSTDUO'`);
  const before = await prepped('TSTDUO');
  const [a, b] = await Promise.all([
    post('/api/pending-prep/complete', { id: job.id, qty: job.qty, completedBy: 'Tester' }),
    post('/api/pending-prep/complete', { id: job.id, qty: job.qty, completedBy: 'Tester' }),
  ]);
  assert.deepStrictEqual([a.status, b.status].sort(), [200, 409]);
  assert.strictEqual(await prepped('TSTDUO'), before + job.qty);
  assert.strictEqual(await pending('TSTDUO'), 0);
});

test('a listing Amazon stopped gets no new prep jobs; only the owner marks or lifts it', { skip }, async () => {
  assert.strictEqual((await post('/api/stopped', { asin: 'TSTDUO', stop: true })).status, 403);
  assert.strictEqual((await post('/api/stopped', { asin: 'TSTDUO', stop: true, reason: 'test' }, { owner: true })).status, 200);
  const r = await post('/api/pending-prep/add', { asin: 'TSTA', qty: 1, isDuo: true, duoAsin: 'TSTDUO' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.stopped, true);
  const staged = await post('/api/pending-prep/add', { asin: 'TSTDUO', qty: 1, isDuo: true, staged: true });
  assert.strictEqual(staged.status, 400);
  assert.strictEqual(await pending('TSTDUO'), 0);
  // The singles it's built from are not stopped
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTA', qty: 1 })).status, 200);
  await pool.query(`DELETE FROM inv_pending_prep WHERE asin='TSTA' AND NOT is_duo`);
  assert.strictEqual((await post('/api/stopped', { asin: 'TSTDUO', stop: false }, { owner: true })).status, 200);
  assert.strictEqual((await one(`SELECT COUNT(*)::int AS n FROM inv_stopped_listings WHERE asin='TSTDUO'`)).n, 0);
});

// Needs attention (attention.js): reading only, but it sits on every screen,
// so what the floor may see is checked here: never the owner's items.
test('needs attention: an old unlinked invoice line shows for the floor; the owner\'s items only with the owner password', { skip }, async () => {
  const get = async (h) => { const r = await fetch(`http://localhost:${PORT}/api/attention?fresh=1`, { headers: H(h) }); return { status: r.status, body: await r.json() }; };
  await pool.query(`INSERT INTO inv_invoices(order_number, status, created_at) VALUES('TSTATT', 'pending', now() - interval '9 days')`);
  await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, asin, qty_expected) VALUES('TSTATT', '999001', 'Not linked yet', NULL, 6)`);
  try {
    const floor = await get();
    assert.strictEqual(floor.status, 200);
    assert.strictEqual(floor.body.owner, false);
    const u = floor.body.items.find(x => x.key === 'unlinked');
    assert.ok(u && u.level === 'bad', 'a line unlinked for 9 days is an exception');
    assert.ok(!floor.body.items.some(x => x.owner), 'no owner items for the floor');
    const wrong = await get({ 'x-owner-password': 'not-it' });
    assert.strictEqual(wrong.body.owner, false);
    assert.ok(!wrong.body.items.some(x => x.owner));
    const own = await get({ 'x-owner-password': OWNER });
    assert.strictEqual(own.body.owner, true);
    assert.ok(own.body.items.some(x => x.key === 'unlinked'), 'the owner sees the floor\'s items too');
    assert.strictEqual((await fetch(`http://localhost:${PORT}/api/attention`)).status, 401);
  } finally {
    await pool.query(`DELETE FROM inv_invoice_items WHERE order_number='TSTATT'`);
    await pool.query(`DELETE FROM inv_invoices WHERE order_number='TSTATT'`);
  }
});

test('a prep scan counts down its work order, and undo puts both back', { skip }, async () => {
  await post('/api/pending-prep/add', { asin: 'TSTB', qty: 6 });
  const p0 = await prepped('TSTB');
  const s = await post('/api/prep/scan', { code: 'TSTB', qty: 4 });
  assert.strictEqual(s.status, 200);
  assert.strictEqual(await prepped('TSTB'), p0 + 4);
  assert.strictEqual(await pending('TSTB'), 2);
  assert.strictEqual((await post('/api/undo/' + s.body.undoId, {})).status, 200);
  assert.strictEqual(await prepped('TSTB'), p0);
  assert.strictEqual(await pending('TSTB'), 6);
  // Undoing twice does nothing the second time
  assert.strictEqual((await post('/api/undo/' + s.body.undoId, {})).status, 409);
  assert.strictEqual(await prepped('TSTB'), p0);
});

test('a job over 200 is split in half; both halves finish into one Prepped card; a scan spills into part 2', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku, fnsku) VALUES ('TSTBIG','Test Liter','SKU-BIG','X00TESTBIG') ON CONFLICT (asin) DO NOTHING`);
  await post('/api/receive', { asin: 'TSTBIG', qty: 1000 });   // singles are checked against the shelf now
  const halves = async () => (await pool.query(`SELECT id, qty, split_group, split_part FROM inv_pending_prep WHERE asin='TSTBIG' ORDER BY split_part, id`)).rows;
  // 300 → 150 + 150, linked; the same tap again (same action id) adds nothing
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTBIG', qty: 300 }, { idem: 'big-1' })).status, 200);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTBIG', qty: 300 }, { idem: 'big-1' })).status, 200);
  let h = await halves();
  assert.deepStrictEqual(h.map(x => [x.qty, x.split_part]), [[150, 1], [150, 2]]);
  assert.strictEqual(h[0].split_group, h[1].split_group);
  // 101 more rebalances the free halves: 201 / 200
  await post('/api/pending-prep/add', { asin: 'TSTBIG', qty: 101 });
  h = await halves();
  assert.deepStrictEqual(h.map(x => x.qty), [201, 200]);
  // Each half finishes on its own; Prepped stays ONE row for the product
  const p0 = await prepped('TSTBIG');
  assert.strictEqual((await post('/api/pending-prep/complete', { id: h[0].id, qty: 201, completedBy: 'Tester' })).status, 200);
  const [a, b] = await Promise.all([
    post('/api/pending-prep/complete', { id: h[1].id, qty: 200, completedBy: 'Tester' }),
    post('/api/pending-prep/complete', { id: h[1].id, qty: 200, completedBy: 'Tester' }),
  ]);
  assert.deepStrictEqual([a.status, b.status].sort(), [200, 409]);
  assert.strictEqual(await prepped('TSTBIG'), p0 + 401);
  assert.strictEqual((await one(`SELECT COUNT(*)::int AS n FROM inv_prepped WHERE asin='TSTBIG'`)).n, 1);
  assert.strictEqual(await pending('TSTBIG'), 0);
  // A scan of 200 against 150 + 150 empties part 1 and takes 50 from part 2;
  // undo brings part 1 back, still linked
  await post('/api/pending-prep/add', { asin: 'TSTBIG', qty: 300 });
  const g = (await halves())[0].split_group;
  const s = await post('/api/prep/scan', { code: 'TSTBIG', qty: 200 });
  assert.strictEqual(s.status, 200);
  assert.deepStrictEqual((await halves()).map(x => [x.qty, x.split_part]), [[100, 2]]);
  assert.strictEqual((await post('/api/undo/' + s.body.undoId, {})).status, 200);
  h = await halves();
  assert.deepStrictEqual(h.map(x => [x.qty, x.split_part, x.split_group]), [[150, 1, g], [150, 2, g]]);
});

test('a single (not just a duo) takes a crew of up to 3; finishing credits everyone once', { skip }, async () => {
  await pool.query(`INSERT INTO inv_employees(display_name) VALUES ('Ann'),('Ben'),('Cal'),('Dee') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO inv_products(asin, name, sku, fnsku) VALUES ('TSTCREW','Test Crew Mask','SKU-CREW','X00TESTCRW') ON CONFLICT (asin) DO NOTHING`);
  await post('/api/receive', { asin: 'TSTCREW', qty: 100 });   // singles are checked against the shelf now
  await post('/api/pending-prep/add', { asin: 'TSTCREW', qty: 60 });
  const id = (await one(`SELECT id FROM inv_pending_prep WHERE asin='TSTCREW'`)).id;
  const onIt = async () => (await pool.query('SELECT employee FROM inv_prep_crew WHERE job_id=$1 AND left_at IS NULL ORDER BY employee', [id])).rows.map(r => r.employee);
  assert.strictEqual((await post('/api/pending-prep/claim', { id, name: 'Ann' })).body.ok, true);
  assert.strictEqual((await post('/api/pending-prep/crew/join', { id, name: 'Ben' })).body.ok, true);
  // Start on a job someone already has joins it too
  assert.strictEqual((await post('/api/pending-prep/claim', { id, name: 'Cal' })).body.ok, true);
  assert.strictEqual((await post('/api/pending-prep/crew/join', { id, name: 'Ben' })).body.already, true);
  assert.deepStrictEqual(await onIt(), ['Ann', 'Ben', 'Cal']);
  // A fourth is refused either way
  assert.strictEqual((await post('/api/pending-prep/crew/join', { id, name: 'Dee' })).status, 409);
  assert.strictEqual((await post('/api/pending-prep/claim', { id, name: 'Dee' })).status, 409);
  const p0 = await prepped('TSTCREW');
  assert.strictEqual((await post('/api/pending-prep/complete', { id, qty: 60, completedBy: 'Ann' })).status, 200);
  assert.strictEqual(await prepped('TSTCREW'), p0 + 60);
  const log = await one(`SELECT units, crew FROM inv_prep_log WHERE asin='TSTCREW' ORDER BY id DESC LIMIT 1`);
  assert.strictEqual(log.units, 60);
  assert.deepStrictEqual(log.crew.map(c => c.employee).sort(), ['Ann', 'Ben', 'Cal']);
  assert.strictEqual((await one('SELECT count(*)::int AS n FROM inv_prep_crew WHERE job_id=$1 AND left_at IS NULL', [id])).n, 0);
});

test('send back to On Hand: picked jobs are removed once, stock never moves, the crew is signed off', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku, fnsku) VALUES ('TSTBACK','Test Back Gel','SKU-BACK','X00TESTBAK') ON CONFLICT (asin) DO NOTHING`);
  await post('/api/receive', { asin: 'TSTBACK', qty: 50 });
  await post('/api/pending-prep/add', { asin: 'TSTBACK', qty: 20 });
  await post('/api/pending-prep/add', { asin: 'TSTBACK', qty: 10, prelabel: true });
  const jobs = (await pool.query(`SELECT id FROM inv_pending_prep WHERE asin='TSTBACK' ORDER BY id`)).rows.map(r => r.id);
  assert.strictEqual(jobs.length, 2);
  await pool.query(`INSERT INTO inv_employees(display_name) VALUES ('Eve') ON CONFLICT DO NOTHING`);
  assert.strictEqual((await post('/api/pending-prep/claim', { id: jobs[0], name: 'Eve' })).body.ok, true);
  const before = await stock('TSTBACK');
  // Two taps at once, plus a retry: removed once, nothing else touched
  const [a, b] = await Promise.all([post('/api/pending-prep/remove', { ids: jobs }), post('/api/pending-prep/remove', { ids: jobs })]);
  assert.strictEqual(a.status, 200); assert.strictEqual(b.status, 200);
  assert.strictEqual(a.body.removed + b.body.removed, 2);
  assert.strictEqual((await post('/api/pending-prep/remove', { ids: jobs })).body.removed, 0);
  assert.strictEqual(await pending('TSTBACK'), 0);
  assert.deepStrictEqual(await stock('TSTBACK'), before);
  assert.strictEqual((await one('SELECT count(*)::int AS n FROM inv_prep_crew WHERE job_id=$1 AND left_at IS NULL', [jobs[0]])).n, 0);
  const notes = (await pool.query(`SELECT qty, note FROM inv_activity WHERE asin='TSTBACK' AND note LIKE 'Pending Prep:%sent back%' ORDER BY id`)).rows;
  assert.strictEqual(notes.length, 2);
  assert.ok(notes.every(n => n.qty === 0));
  assert.match(notes.map(n => n.note).join(' | '), /20 units sent back to On Hand — it was being prepped by Eve/);
  // The freed units can be put on a job again
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTBACK', qty: 50 })).status, 200);
  assert.strictEqual((await post('/api/pending-prep/remove', { ids: [] })).status, 400);
});

test('next batch: held from the floor (no merge, claim, scan or finish), released once onto the list', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku, fnsku) VALUES ('TSTNXT','Test Next','SKU-NXT','X00TESTNXT') ON CONFLICT (asin) DO NOTHING`);
  await post('/api/receive', { asin: 'TSTNXT', qty: 400 });   // singles are checked against the shelf now
  await pool.query(`INSERT INTO inv_employees(display_name, active) VALUES ('Tester', true) ON CONFLICT DO NOTHING`);
  const rows = async () => (await pool.query(`SELECT id, qty, staged, split_part FROM inv_pending_prep WHERE asin='TSTNXT' ORDER BY staged, split_part NULLS FIRST, id`)).rows;
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTNXT', qty: 120 })).status, 200);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTNXT', qty: 100, staged: true })).status, 200);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTNXT', qty: 80, staged: true })).status, 200);
  let r = await rows();
  // the floor's job is still 120; the next batch is one held row of 180
  assert.deepStrictEqual(r.map(x => [x.qty, x.staged]), [[120, false], [180, true]]);
  assert.strictEqual(await pending('TSTNXT'), 300);   // both count as spoken for
  const held = r[1].id;
  // the floor's list doesn't show it as a job; it can't be claimed or finished
  const list = await (await fetch(`http://localhost:${PORT}/api/pending-prep/list`, { headers: H() })).json();
  assert.ok(!list.items.some(x => x.id === held));
  assert.deepStrictEqual([list.next.jobs, list.next.units], [1, 180]);
  assert.strictEqual((await post('/api/pending-prep/claim', { id: held, name: 'Tester' })).status, 409);
  assert.strictEqual((await post('/api/pending-prep/complete', { id: held, qty: 10, completedBy: 'Tester' })).status, 409);
  // a prep scan counts down the live job only
  assert.strictEqual((await post('/api/prep/scan', { code: 'TSTNXT', qty: 20 })).status, 200);
  r = await rows();
  assert.deepStrictEqual(r.map(x => [x.qty, x.staged]), [[100, false], [180, true]]);
  // release (double tap = one release): 100 + 180 = 280 on the floor, split in half
  const [a, b] = await Promise.all([post('/api/pending-prep/next/release', {}, { idem: 'rel-1' }), post('/api/pending-prep/next/release', {}, { idem: 'rel-1' })]);
  assert.ok([a.status, b.status].includes(200));
  r = await rows();
  assert.deepStrictEqual(r.map(x => [x.qty, x.staged, x.split_part]), [[140, false, 1], [140, false, 2]]);
  assert.strictEqual(await pending('TSTNXT'), 280);
  assert.strictEqual((await post('/api/pending-prep/next/release', {})).body.released, 0);
});

test('shipping a duo takes one of each bottle; posting the same shipment again is refused', { skip }, async () => {
  const A = await stock('TSTA'), B = await stock('TSTB'), duoPrepped = await prepped('TSTDUO');
  const r = await post('/api/bulk-ship', { shipmentId: 'FBATEST1', shipmentName: 'Test ship', items: [{ code: 'SKU-DUO', qty: 3 }, { code: 'TSTA', qty: 2 }] });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(await stock('TSTA'), { onhand: A.onhand - 5, transit: A.transit + 5 });
  assert.deepStrictEqual(await stock('TSTB'), { onhand: B.onhand - 3, transit: B.transit + 3 });
  assert.strictEqual(await prepped('TSTDUO'), Math.max(0, duoPrepped - 3));   // the prepped duos it used
  const again = await post('/api/bulk-ship', { shipmentId: 'FBATEST1', items: [{ code: 'SKU-DUO', qty: 3 }] });
  assert.strictEqual(again.status, 409);
  assert.deepStrictEqual(await stock('TSTA'), { onhand: A.onhand - 5, transit: A.transit + 5 });
});

test('marking a shipment received clears its transit once', { skip }, async () => {
  const A = await stock('TSTA');
  const [a, b] = await Promise.all([post('/api/receive-shipment', { shipmentId: 'FBATEST1' }), post('/api/receive-shipment', { shipmentId: 'FBATEST1' })]);
  assert.deepStrictEqual([a.status, b.status].sort(), [200, 409]);
  assert.strictEqual((await stock('TSTA')).transit, Math.max(0, A.transit - 5));
  assert.strictEqual((await post('/api/receive-shipment', { shipmentId: 'FBATEST1' })).status, 409);
  assert.strictEqual((await stock('TSTA')).transit, Math.max(0, A.transit - 5));
});

test('a cycle count sets on hand to what was counted plus what is prepped (bottles inside prepped duos too)', { skip }, async () => {
  await post('/api/prep/scan', { code: 'TSTB', qty: 2 });
  // Prepped bottles aren't on the shelf being counted, but they're still ours.
  const staged = await prepped('TSTB') + await prepped('TSTDUO');
  const r = await post('/api/count/apply', { location: 'A-1', countedBy: 'Tester', counts: [{ asin: 'TSTB', counted: 7 }] });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await stock('TSTB')).onhand, 7 + staged);
  assert.strictEqual((await post('/api/count/apply', { location: 'A-1', counts: [{ asin: 'TSTB', counted: -3 }] })).status, 400);
});

test('On Hand fix count: missing units come off once, are logged, can be undone, and never go below prepped', { skip }, async () => {
  await post('/api/receive', { asin: 'TSTA', qty: 30 });
  const before = (await stock('TSTA')).onhand;
  const a = await post('/api/onhand/adjust', { asin: 'TSTA', delta: -12 }, { idem: 'fix-1' });
  const b = await post('/api/onhand/adjust', { asin: 'TSTA', delta: -12 }, { idem: 'fix-1' });   // double tap
  assert.strictEqual(a.status, 200, JSON.stringify(a.body));
  assert.strictEqual(b.status, 200);
  assert.strictEqual((await stock('TSTA')).onhand, before - 12);
  assert.strictEqual((await one('SELECT COUNT(*)::int AS n FROM inv_shrink WHERE asin=$1', ['TSTA'])).n, 1);
  // Undo puts the units back and drops the log line.
  assert.strictEqual((await post('/api/undo/' + a.body.undoId, {})).status, 200);
  assert.strictEqual((await stock('TSTA')).onhand, before);
  assert.strictEqual((await one('SELECT COUNT(*)::int AS n FROM inv_shrink WHERE asin=$1', ['TSTA'])).n, 0);
  // Nonsense and too many are refused, nothing changes.
  assert.strictEqual((await post('/api/onhand/adjust', { asin: 'TSTA', delta: 0 })).status, 400);
  assert.strictEqual((await post('/api/onhand/adjust', { asin: 'TSTA', delta: -850000123456 })).status, 400);
  assert.strictEqual((await post('/api/onhand/adjust', { asin: 'TSTA', delta: -(before + 1) })).status, 400);
  assert.strictEqual((await post('/api/onhand/adjust', { asin: 'NOPE', delta: -1 })).status, 404);
  assert.strictEqual((await stock('TSTA')).onhand, before);
});

test('a duo work order is refused past the bottles on hand (adding or raising it)', { skip }, async () => {
  await post('/api/receive', { asin: 'TSTA', qty: 200 }); await post('/api/receive', { asin: 'TSTB', qty: 200 });
  const huge = await post('/api/pending-prep/add', { asin: 'TSTDUO', qty: 5000, isDuo: true });
  assert.strictEqual(huge.status, 400);
  assert.ok(huge.body.notEnough && huge.body.short.length, JSON.stringify(huge.body));
  const can = Math.min(...huge.body.short.map(x => x.canBuild));
  assert.ok(can > 0, 'expected some duos buildable after receiving');
  const before = await pending('TSTDUO');
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTDUO', qty: can + 1, isDuo: true })).status, 400);
  assert.strictEqual(await pending('TSTDUO'), before);
  // Asked from a bottle's card, same rule.
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTA', qty: can + 1, isDuo: true, duoAsin: 'TSTDUO' })).status, 400);
  const ok = await post('/api/pending-prep/add', { asin: 'TSTDUO', qty: can, isDuo: true });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  assert.strictEqual(await pending('TSTDUO'), before + can);
  // Nothing left: one more is refused, and so is raising the work order.
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTDUO', qty: 1, isDuo: true })).status, 400);
  const job = await one('SELECT id, qty FROM inv_pending_prep WHERE asin=$1 AND is_duo=true ORDER BY id LIMIT 1', ['TSTDUO']);
  assert.strictEqual((await post('/api/pending-prep/set', { id: job.id, qty: job.qty + 1 })).status, 400);
  assert.strictEqual((await post('/api/pending-prep/set', { id: job.id, qty: job.qty - 1 })).status, 200);   // lowering is fine
  // Leave the stock free for the tests after this one.
  await post('/api/pending-prep/set', { id: job.id, qty: 0 });
});

// No Amazon keys in tests, so the destination is entered by hand, as the
// floor would when Amazon's lookup can't give the street address.
async function confirmDest(SID) {
  const d = await post('/api/pack/destination', { shipmentId: SID, fc: 'MIT2',
    shipTo: { name: 'Amazon.com Services', line1: '5408 Express Avenue', city: 'Shafter', state: 'CA', zip: '93263', country: 'US' },
    shipFrom: { name: 'Test warehouse', line1: '1 Test Rd', city: 'Phoenix', state: 'AZ', zip: '85029', country: 'US' } });
  assert.strictEqual(d.status, 200, JSON.stringify(d.body));
  assert.strictEqual((await post('/api/pack/confirm', { shipmentId: SID })).status, 200);
}

test('pack boxes: scan, close (label text), finish deducts once; nothing changes after', { skip }, async () => {
  const SID = 'FBAPACKTEST1';
  assert.strictEqual((await post('/api/pack/start', { shipmentId: SID, name: 'Pack test' })).status, 200);
  await confirmDest(SID);
  await post('/api/receive', { asin: 'TSTA', qty: 50 }); await post('/api/receive', { asin: 'TSTB', qty: 50 });
  const A = await stock('TSTA'), B = await stock('TSTB');
  // Box 1: 4 singles of A (scanned by FNSKU) and 2 duos
  assert.strictEqual((await post('/api/pack/scan', { shipmentId: SID, boxNo: 1, code: 'X00TESTAAA', qty: 4 })).status, 200);
  assert.strictEqual((await post('/api/pack/scan', { shipmentId: SID, boxNo: 1, code: 'X00TESTDUO' })).status, 200);
  assert.strictEqual((await post('/api/pack/scan', { shipmentId: SID, boxNo: 1, code: 'X00TESTDUO' })).status, 200);
  // Box 2 left open: finishing is refused (its label isn't printed)
  await post('/api/pack/scan', { shipmentId: SID, boxNo: 2, code: 'TSTB', qty: 3 });
  const c1 = await post('/api/pack/box/close', { shipmentId: SID, boxNo: 1 });
  assert.strictEqual(c1.status, 200);
  assert.strictEqual(c1.body.barcode, 'AMZN,PO:FBAPACKTEST1,FNSKU:X00TESTAAA, QTY:4,FNSKU:X00TESTDUO, QTY:2,');
  assert.strictEqual((await post('/api/pack/finish', { shipmentId: SID })).status, 409);
  // A closed box can't be scanned into
  assert.strictEqual((await post('/api/pack/scan', { shipmentId: SID, boxNo: 1, code: 'TSTA' })).status, 409);
  assert.strictEqual((await post('/api/pack/box/close', { shipmentId: SID, boxNo: 2 })).status, 200);
  // Nothing deducted until Finish
  assert.deepStrictEqual(await stock('TSTA'), A);
  const [f1, f2] = await Promise.all([post('/api/pack/finish', { shipmentId: SID }), post('/api/pack/finish', { shipmentId: SID })]);
  assert.deepStrictEqual([f1.status, f2.status].sort(), [200, 409]);
  // A: 4 singles + 2 in duos; B: 3 singles + 2 in duos
  assert.deepStrictEqual(await stock('TSTA'), { onhand: A.onhand - 6, transit: A.transit + 6 });
  assert.deepStrictEqual(await stock('TSTB'), { onhand: B.onhand - 5, transit: B.transit + 5 });
  // Stored as bottles, but each line remembers what it shipped as (single or the duo)
  const rows = (await pool.query(`SELECT asin, shipped_as, SUM(qty)::int AS q FROM inv_shipment_items WHERE shipment_id=$1 GROUP BY 1,2 ORDER BY 1,2`, [SID])).rows;
  assert.deepStrictEqual(rows.map(r => [r.asin, r.shipped_as, r.q]), [['TSTA', 'TSTA', 4], ['TSTA', 'TSTDUO', 2], ['TSTB', 'TSTB', 3], ['TSTB', 'TSTDUO', 2]]);
  assert.strictEqual((await post('/api/pack/scan', { shipmentId: SID, boxNo: 3, code: 'TSTA' })).status, 409);
  assert.strictEqual((await post('/api/pack/finish', { shipmentId: SID })).status, 409);
  assert.deepStrictEqual(await stock('TSTA'), { onhand: A.onhand - 6, transit: A.transit + 6 });
});

test('pack boxes: a shipment already posted by pack slip is not deducted again', { skip }, async () => {
  const SID = 'FBAPACKTEST2';
  await post('/api/bulk-ship', { shipmentId: SID, items: [{ code: 'TSTA', qty: 1 }] });
  await post('/api/pack/start', { shipmentId: SID });
  await confirmDest(SID);
  await post('/api/pack/scan', { shipmentId: SID, boxNo: 1, code: 'TSTA', qty: 2 });
  await post('/api/pack/box/close', { shipmentId: SID, boxNo: 1 });
  const A = await stock('TSTA');
  const r = await post('/api/pack/finish', { shipmentId: SID });
  assert.strictEqual(r.status, 409);
  assert.deepStrictEqual(await stock('TSTA'), A);
});

test('2D production delete: removes only the packing record, never stock', { skip }, async () => {
  // A shipment already deducted by pack slip, tested in 2D Production, then deleted
  const SID = 'FBAPACKTEST2';
  const A = await stock('TSTA');
  const posted = (await one('SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_shipment_items WHERE shipment_id=$1', [SID])).n;
  const [d1, d2] = await Promise.all([post('/api/pack/delete', { shipmentId: SID }), post('/api/pack/delete', { shipmentId: SID })]);
  assert.deepStrictEqual([d1.status, d2.status].sort(), [200, 404]);
  assert.strictEqual((await one('SELECT COUNT(*)::int AS n FROM inv_pack_boxes WHERE shipment_id=$1', [SID])).n, 0);
  assert.strictEqual((await one('SELECT COUNT(*)::int AS n FROM inv_pack_shipments WHERE shipment_id=$1', [SID])).n, 0);
  assert.deepStrictEqual(await stock('TSTA'), A);
  assert.strictEqual((await one('SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_shipment_items WHERE shipment_id=$1', [SID])).n, posted);
  // A finished one: its deduction stays
  const S1 = 'FBAPACKTEST1', before = await stock('TSTA');
  const r = await post('/api/pack/delete', { shipmentId: S1 });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.wasFinished, true);
  assert.deepStrictEqual(await stock('TSTA'), before);
  // Loading the same ID again starts clean
  assert.strictEqual((await post('/api/pack/start', { shipmentId: SID })).status, 200);
  assert.strictEqual((await one('SELECT COUNT(*)::int AS n FROM inv_pack_boxes WHERE shipment_id=$1', [SID])).n, 0);
});

test('Amazon re-created a shipment under a new ID: the record moves, stock is not deducted twice', { skip }, async () => {
  const OLD = 'FBAREPLOLD01', NEW = 'FBAREPLNEW01';
  await post('/api/receive', { asin: 'TSTA', qty: 20 });
  assert.strictEqual((await post('/api/bulk-ship', { shipmentId: OLD, items: [{ code: 'TSTA', qty: 5 }] })).status, 200);
  await post('/api/pack/start', { shipmentId: OLD });
  await confirmDest(OLD);
  assert.strictEqual((await post('/api/pack/boxes', { shipmentId: OLD, asin: 'TSTA', qtyPerBox: 5, count: 1, pallet: 1, unitWeight: 1, len: 10, wid: 10, hgt: 10 })).status, 200);
  const A = await stock('TSTA');
  // Staff can't do it
  assert.notStrictEqual((await post('/api/shipments/replace-id', { from: OLD, to: NEW })).status, 200);
  const [r1, r2] = await Promise.all([post('/api/shipments/replace-id', { from: OLD, to: NEW }, { owner: true }), post('/api/shipments/replace-id', { from: OLD, to: NEW }, { owner: true })]);
  assert.deepStrictEqual([r1.status, r2.status].sort(), [200, 404]);
  assert.deepStrictEqual(await stock('TSTA'), A);   // no stock change
  assert.strictEqual((await one('SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_shipment_items WHERE shipment_id=$1', [NEW])).n, 5);
  assert.strictEqual((await one('SELECT COUNT(*)::int AS n FROM inv_shipments WHERE shipment_id=$1', [OLD])).n, 0);
  assert.strictEqual((await one("SELECT status FROM inv_shipments WHERE shipment_id=$1", [NEW])).status, 'in_transit');
  // 2D Production followed it; the destination must be confirmed again before labels
  assert.strictEqual((await one('SELECT COUNT(*)::int AS n FROM inv_pack_boxes WHERE shipment_id=$1', [NEW])).n, 1);
  assert.strictEqual((await one('SELECT dest_confirmed_at FROM inv_pack_shipments WHERE shipment_id=$1', [NEW])).dest_confirmed_at, null);
  // Posting the new ID's pack slip now is refused (already deducted)
  assert.strictEqual((await post('/api/bulk-ship', { shipmentId: NEW, items: [{ code: 'TSTA', qty: 5 }] })).status, 409);
  assert.deepStrictEqual(await stock('TSTA'), A);
});

test('a cancelled shipment with no replacement: deleted once, units back on hand', { skip }, async () => {
  const SID = 'FBACANCEL001';
  const A0 = await stock('TSTA'), B0 = await stock('TSTB');
  await post('/api/bulk-ship', { shipmentId: SID, items: [{ code: 'TSTA', qty: 2 }, { code: 'TSTDUO', qty: 1 }] });
  assert.deepStrictEqual(await stock('TSTA'), { onhand: A0.onhand - 3, transit: A0.transit + 3 });
  const [c1, c2] = await Promise.all([post('/api/shipments/cancel', { shipmentId: SID }, { owner: true }), post('/api/shipments/cancel', { shipmentId: SID }, { owner: true })]);
  assert.deepStrictEqual([c1.status, c2.status].sort(), [200, 404]);
  assert.deepStrictEqual(await stock('TSTA'), A0);
  assert.deepStrictEqual(await stock('TSTB'), B0);
  assert.strictEqual((await one('SELECT COUNT(*)::int AS n FROM inv_shipments WHERE shipment_id=$1', [SID])).n, 0);
});

test('shipment created from the app: boxes take Amazon\'s box numbers; two taps can\'t take the same boxes', { skip }, async () => {
  const SID = 'FBAAPPPLAN01';
  const plan = [1, 2, 3].map(n => ({ box_no: n, items: [{ msku: 'SKU-A', asin: 'TSTA', qty: 6 }] })).concat([{ box_no: 4, items: [{ msku: 'SKU-B', asin: 'TSTB', qty: 6 }] }]);
  await pool.query(`INSERT INTO inv_pack_shipments(shipment_id, name, dest_confirmed_at, amz_boxes) VALUES($1,'app plan',now(),$2)`, [SID, JSON.stringify(plan)]);
  const mk = (asin, per, count) => post('/api/pack/boxes', { shipmentId: SID, asin, qtyPerBox: per, count, pallet: 1, unitWeight: 1, len: 10, wid: 10, hgt: 10, override: true });
  const b = await mk('TSTB', 6, 1);
  assert.strictEqual(b.status, 200); assert.deepStrictEqual(b.body.boxes, [4]);
  // 3 boxes of A in the plan: two simultaneous requests for 2 each → one gets 2, the other is refused
  const [r1, r2] = await Promise.all([mk('TSTA', 6, 2), mk('TSTA', 6, 2)]);
  assert.deepStrictEqual([r1.status, r2.status].sort(), [200, 409]);
  assert.deepStrictEqual((r1.status === 200 ? r1 : r2).body.boxes, [1, 2]);
  assert.strictEqual((await mk('TSTA', 12, 1)).status, 409);   // not in Amazon's plan at 12 per box
  assert.deepStrictEqual((await mk('TSTA', 6, 1)).body.boxes, [3]);
  assert.strictEqual((await post('/api/pack/scan', { shipmentId: SID, boxNo: 9, code: 'TSTA' })).status, 409);   // no mixed boxes
  assert.strictEqual((await one('SELECT COUNT(*)::int AS n FROM inv_pack_boxes WHERE shipment_id=$1', [SID])).n, 4);
});

test('expiration on a box follows the date Amazon has for the product', { skip }, async () => {
  const SID = 'FBAEXPTEST1';
  await post('/api/pack/start', { shipmentId: SID });
  await confirmDest(SID);
  // Amazon's shipment says TSTA expires 2029-07-12 (the plan's date).
  await pool.query(`UPDATE inv_pack_shipments SET amz = $2 WHERE shipment_id=$1`,
    [SID, JSON.stringify({ items: [{ asin: 'TSTA', msku: 'SKU-A', fnsku: 'X00TESTAAA', qty: 20, expiration: '2029-07-12T00:00Z' }] })]);
  // The floor typed a different date: the box takes Amazon's.
  const r = await post('/api/pack/boxes', { shipmentId: SID, asin: 'TSTA', qtyPerBox: 10, count: 1, pallet: 1, unitWeight: 1, len: 10, wid: 10, hgt: 10, exp: '09/23/2029' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const b1 = await one('SELECT exp, items FROM inv_pack_boxes WHERE shipment_id=$1 AND box_no=1', [SID]);
  assert.strictEqual(b1.exp, '290712');
  assert.strictEqual(b1.items[0].exp, '290712');
});

test('2D production: N identical boxes, pallet limit refused unless overridden, numbers stay 1..N', { skip }, async () => {
  const SID = 'FBAPACKTEST3';
  await post('/api/pack/start', { shipmentId: SID });
  const mk = (count, extra) => post('/api/pack/boxes', Object.assign({ shipmentId: SID, asin: 'TSTDUO', qtyPerBox: 6, count, pallet: 1, unitWeight: 5, len: 12, wid: 12, hgt: 12 }, extra || {}));
  // No labels before the destination is confirmed
  assert.strictEqual((await mk(1)).status, 409);
  await confirmDest(SID);
  const a = await mk(10);
  assert.strictEqual(a.status, 200, JSON.stringify(a.body));
  assert.deepStrictEqual(a.body.boxes, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.strictEqual(a.body.weight, 30);   // 6 × 5 lb
  // Remembered for next time
  const p = await one(`SELECT case_qty, case_len::float AS l, unit_weight_lb::float AS w, unit_weight_src FROM inv_products WHERE asin='TSTDUO'`);
  assert.deepStrictEqual(p, { case_qty: 6, l: 12, w: 5, unit_weight_src: 'manual' });
  // One odd box of 5 (owner 10/28: a box of 11 turned a 12-case into 11 per case) leaves the case size alone
  assert.strictEqual((await mk(1, { qtyPerBox: 5 })).status, 200);
  assert.strictEqual((await one(`SELECT case_qty FROM inv_products WHERE asin='TSTDUO'`)).case_qty, 6);
  assert.strictEqual((await post('/api/pack/box/void', { shipmentId: SID, boxNo: 11 })).status, 200);
  // Pallet 1: 100 lb allowance + 10 × 30 = 400 lb. 60 more boxes (1,800 lb) won't fit.
  const big = await mk(60);
  assert.strictEqual(big.status, 409);
  assert.strictEqual(big.body.error, 'pallet_full');
  assert.ok(big.body.fits > 0 && big.body.fits < 60);
  assert.strictEqual((await one(`SELECT COUNT(*)::int AS n FROM inv_pack_boxes WHERE shipment_id=$1`, [SID])).n, 10);
  // Void box 4: the next box takes number 4, so Amazon's 1..N still lines up
  assert.strictEqual((await post('/api/pack/box/void', { shipmentId: SID, boxNo: 4 })).status, 200);
  assert.deepStrictEqual((await mk(2)).body.boxes, [4, 11]);
  // Going over on purpose, on a new pallet, is allowed
  const over = await mk(big.body.fits + 1, { pallet: 2, override: true });
  assert.strictEqual(over.status, 200);
});

test('Update from Amazon: with Amazon unreachable it reports the problem and changes nothing', { skip }, async () => {
  await pool.query(`INSERT INTO inv_shipments(shipment_id, shipment_name, status) VALUES ('FBAUPD1','Upd','in_transit') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO inv_shipment_items(shipment_id, asin, qty) VALUES ('FBAUPD1','TSTB',10)`);
  const t0 = (await stock('TSTB')).transit;
  const r = await post('/api/shipments/refresh', {});
  assert.strictEqual(r.status, 200);
  let st;
  for (let i = 0; i < 40; i++) {
    st = await (await fetch(`http://localhost:${PORT}/api/shipments/refresh/status`, { headers: H() })).json();
    if (!st.running) break;
    await new Promise(res => setTimeout(res, 250));
  }
  assert.strictEqual(st.running, false);
  assert.ok(st.error, 'the failure is reported, not read as "nothing there"');
  assert.strictEqual((await stock('TSTB')).transit, t0);
  assert.strictEqual((await one(`SELECT status FROM inv_shipments WHERE shipment_id='FBAUPD1'`)).status, 'in_transit');
});

test('staff cannot reach owner routes', { skip }, async () => {
  // Capacity room left is cubic feet only; the owner dropped the password there (#132)
  assert.notStrictEqual((await post('/api/capacity/limit', { standard: 1 })).status, 403);
  assert.strictEqual((await fetch(`http://localhost:${PORT}/api/backup/download`, { headers: H() })).status, 403);
  assert.strictEqual((await fetch(`http://localhost:${PORT}/api/plan/data`, { headers: H() })).status, 403);
  // Saved data: our sales and inventory value are owner-only; staff keep the FBA units
  assert.strictEqual((await fetch(`http://localhost:${PORT}/api/cache/velocity`, { headers: H() })).status, 403);
  assert.strictEqual((await fetch(`http://localhost:${PORT}/api/cache/inventory_value`, { headers: H() })).status, 403);
  assert.strictEqual((await fetch(`http://localhost:${PORT}/api/cache/fba_inventory`, { headers: H() })).status, 200);
  assert.strictEqual((await fetch(`http://localhost:${PORT}/api/cache/velocity`, { headers: H({ 'x-owner-password': OWNER }) })).status, 200);
});

test('prelabeling only: its own job, never ticked into a shipment; shipment jobs and ready units go first', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku, fnsku) VALUES ('TSTPRE','Test Pre-label','SKU-PRE','X00TESTPRE') ON CONFLICT (asin) DO NOTHING`);
  await post('/api/receive', { asin: 'TSTPRE', qty: 100 });
  const pre = async () => (await one(`SELECT COALESCE(qty,0)::int AS qty, COALESCE(prelabel_qty,0)::int AS pre FROM inv_prepped WHERE asin='TSTPRE'`)) || { qty: 0, pre: 0 };
  const jobs = async () => (await pool.query(`SELECT id, qty, prelabel FROM inv_pending_prep WHERE asin='TSTPRE' ORDER BY prelabel, id`)).rows;
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTPRE', qty: 10 })).status, 200);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTPRE', qty: 20, prelabel: true })).status, 200);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTPRE', qty: 5, prelabel: true })).status, 200);
  // two jobs: the shipment one, and one pre-label job (the second add merged into it)
  assert.deepStrictEqual((await jobs()).map(j => [j.qty, j.prelabel]), [[10, false], [25, true]]);
  const preJob = (await jobs())[1];
  assert.strictEqual((await post('/api/pending-prep/in-plan-many', { ids: [preJob.id], inPlan: true })).body.changed, 0);
  // a scan fills the shipment job first; the rest is pre-labelled
  const s = await post('/api/prep/scan', { code: 'TSTPRE', qty: 15 });
  assert.strictEqual(s.status, 200, JSON.stringify(s.body));
  assert.deepStrictEqual(await pre(), { qty: 15, pre: 5 });
  assert.deepStrictEqual((await jobs()).map(j => [j.qty, j.prelabel]), [[20, true]]);
  const list = (await fetch(`http://localhost:${PORT}/api/prep/list`, { headers: H() }).then(r => r.json()));
  assert.strictEqual(list.items.find(x => x.asin === 'TSTPRE').prepped, 10);
  assert.strictEqual(list.prelabeled.find(x => x.asin === 'TSTPRE').prepped, 5);
  // undo puts both jobs and both counts back
  assert.strictEqual((await post('/api/undo/' + s.body.undoId, {})).status, 200);
  assert.deepStrictEqual(await pre(), { qty: 0, pre: 0 });
  assert.deepStrictEqual((await jobs()).map(j => [j.qty, j.prelabel]).sort(), [[10, false], [25, true]]);
  // finishing the pre-label job lands it all under PRE-LABELED SKUS
  const pj = (await jobs()).find(j => j.prelabel);
  assert.strictEqual((await post('/api/pending-prep/complete', { id: pj.id, qty: 25, completedBy: 'Tester' })).status, 200);
  assert.deepStrictEqual(await pre(), { qty: 25, pre: 25 });
  await post('/api/prep/scan', { code: 'TSTPRE', qty: 10 });
  assert.deepStrictEqual(await pre(), { qty: 35, pre: 25 });
  // move 5 up to Prepped & Ready; a double tap with the same action id moves once
  const [m1, m2] = await Promise.all([post('/api/prep/prelabel-move', { asin: 'TSTPRE', qty: 5 }, { idem: 'pre-move-1' }), post('/api/prep/prelabel-move', { asin: 'TSTPRE', qty: 5 }, { idem: 'pre-move-1' })]);
  assert.ok([m1.status, m2.status].includes(200));   // the other is the replay, or 'still working on it' (409)
  assert.deepStrictEqual(await pre(), { qty: 35, pre: 20 });
  // shipping 20 uses the 15 ready first, then 5 pre-labelled
  const r = await post('/api/bulk-ship', { shipmentId: 'FBAPRE1', shipmentName: 'Pre test', items: [{ code: 'SKU-PRE', qty: 20 }] });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(await pre(), { qty: 15, pre: 15 });
  // a correction on PRE-LABELED SKUS sets only that part
  await post('/api/prep/set', { asin: 'TSTPRE', qty: 12, part: 'prelabel' });
  assert.deepStrictEqual(await pre(), { qty: 12, pre: 12 });
  await post('/api/prep/set', { asin: 'TSTPRE', qty: 4 });
  assert.deepStrictEqual(await pre(), { qty: 16, pre: 12 });
});

test('a split job counts as one SKU, and ticking one half puts both halves in the plan', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku, fnsku) VALUES ('TSTSKU','Test SKU count','SKU-SKU','X00TESTSKU') ON CONFLICT (asin) DO NOTHING`);
  await post('/api/receive', { asin: 'TSTSKU', qty: 500 });
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTSKU', qty: 480 })).status, 200);
  const halves = (await pool.query(`SELECT id, qty FROM inv_pending_prep WHERE asin='TSTSKU' ORDER BY split_part`)).rows;
  assert.deepStrictEqual(halves.map(h => h.qty), [240, 240]);
  const list = await fetch(`http://localhost:${PORT}/api/pending-prep/list`, { headers: H() }).then(r => r.json());
  const rows = list.items.filter(x => x.asin === 'TSTSKU');
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(list.totalRequests, new Set(list.items.filter(x => !x.prelabel).map(x => x.asin + '|' + (x.is_duo ? 1 : 0))).size);
  assert.strictEqual((await post('/api/pending-prep/in-plan', { id: halves[0].id, inPlan: true })).status, 200);
  assert.deepStrictEqual((await pool.query(`SELECT in_plan FROM inv_pending_prep WHERE asin='TSTSKU' ORDER BY split_part`)).rows.map(r => r.in_plan), [true, true]);
  await post('/api/pending-prep/in-plan-many', { ids: [halves[1].id], inPlan: false });
  assert.deepStrictEqual((await pool.query(`SELECT in_plan FROM inv_pending_prep WHERE asin='TSTSKU' ORDER BY split_part`)).rows.map(r => r.in_plan), [false, false]);
});

test('a single prep job past the free shelf count is refused (Detangler: 60 asked, 36 on the shelf)', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku, fnsku) VALUES ('TSTDET','Test Detangler','SKU-DET','X00TESTDET') ON CONFLICT (asin) DO NOTHING`);
  await post('/api/receive', { asin: 'TSTDET', qty: 36 });
  const pend = async () => (await one(`SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_pending_prep WHERE asin='TSTDET'`)).n;
  const over = await post('/api/pending-prep/add', { asin: 'TSTDET', qty: 60 });
  assert.strictEqual(over.status, 400);
  assert.strictEqual(over.body.notEnough, true);
  assert.match(over.body.error, /36 free/);
  assert.strictEqual(await pend(), 0);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTDET', qty: 30 })).status, 200);
  // what's already in Pending Prep is spoken for: only 6 more fit
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'TSTDET', qty: 7 })).status, 400);
  const id = (await one(`SELECT id FROM inv_pending_prep WHERE asin='TSTDET'`)).id;
  // raising the job counts its own units as free again: 36 is fine, 37 is not; lowering always works
  assert.strictEqual((await post('/api/pending-prep/set', { id, qty: 37 })).status, 400);
  assert.strictEqual((await post('/api/pending-prep/set', { id, qty: 36 })).status, 200);
  assert.strictEqual((await post('/api/pending-prep/set', { id, qty: 20 })).status, 200);
  assert.strictEqual(await pend(), 20);
});

test('a pack of 3: set up once, refused past the shelf (3 singles each), prepped and shipped as 3 singles', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku) VALUES ('B0TSTSING1','Test Lash Single','SKU-SING') ON CONFLICT (asin) DO NOTHING`);
  await pool.query(`INSERT INTO inv_stock(asin, onhand) VALUES ('B0TSTSING1', 10) ON CONFLICT (asin) DO UPDATE SET onhand=10`);
  // bad input, then the real one twice at once (one pack listing, one definition)
  assert.strictEqual((await post('/api/packs', { single_asin: 'B0TSTSING1', pack_asin: 'B0TSTSING1', n: 3 })).status, 400);
  assert.strictEqual((await post('/api/packs', { single_asin: 'B0TSTSING1', pack_asin: 'B0TSTPACK3', n: 1 })).status, 400);
  assert.strictEqual((await post('/api/packs', { single_asin: 'B0NOTTHERE', pack_asin: 'B0TSTPACK3', n: 3 })).status, 400);
  const [a, b] = await Promise.all([
    post('/api/packs', { single_asin: 'B0TSTSING1', pack_asin: 'b0tstpack3', n: 3 }),
    post('/api/packs', { single_asin: 'B0TSTSING1', pack_asin: 'B0TSTPACK3', n: 3 })]);
  assert.deepStrictEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]));
  const def = (await pool.query(`SELECT component_asin, qty FROM inv_bundles WHERE bundle_asin='B0TSTPACK3'`)).rows;
  assert.deepStrictEqual(def, [{ component_asin: 'B0TSTSING1', qty: 3 }]);
  assert.strictEqual((await one(`SELECT name FROM inv_products WHERE asin='B0TSTPACK3'`)).name, 'Test Lash Single (Pack of 3)');
  // a different count for the same listing is refused, never silently redefined
  assert.strictEqual((await post('/api/packs', { single_asin: 'B0TSTSING1', pack_asin: 'B0TSTPACK3', n: 2 })).status, 409);
  // 10 singles on the shelf: 4 packs (12) is refused, 3 packs (9) is fine, then 1 more single is all that's left
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'B0TSTSING1', qty: 4, isDuo: true, duoAsin: 'B0TSTPACK3' })).status, 400);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'B0TSTSING1', qty: 3, isDuo: true, duoAsin: 'B0TSTPACK3' })).status, 200);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'B0TSTSING1', qty: 2 })).status, 400);
  const job = await one(`SELECT id, qty FROM inv_pending_prep WHERE asin='B0TSTPACK3'`);
  assert.strictEqual((await post('/api/pending-prep/complete', { id: job.id, qty: job.qty, completedBy: 'Tester' })).status, 200);
  assert.strictEqual(await prepped('B0TSTPACK3'), 3);
  // shipping 3 packs takes 9 singles off the shelf into transit, once
  const r = await post('/api/bulk-ship', { shipmentId: 'FBAPACK1', shipmentName: 'Pack ship', items: [{ code: 'B0TSTPACK3', qty: 3 }] });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(await stock('B0TSTSING1'), { onhand: 1, transit: 9 });
  assert.strictEqual(await prepped('B0TSTPACK3'), 0);
  // bulk import takes a pack line too
  const bulk = await post('/api/bundles/bulk', { text: 'B0TSTPACK2, B0TSTSING1, 2' });
  assert.strictEqual(bulk.body.done, 1, JSON.stringify(bulk.body));
  assert.strictEqual((await one(`SELECT qty FROM inv_bundles WHERE bundle_asin='B0TSTPACK2'`)).qty, 2);
});

test('hold unlinked lines: linked ones check in, unlinked ones wait on <order>-HOLD and reach On Hand only when it is completed', { skip }, async () => {
  await pool.query(`INSERT INTO inv_invoices(order_number, status, supplier, invoice_date) VALUES ('AII-HOLD1','pending','Pro Beauty Shops','11/20/26')`);
  await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, qty_expected, qty_received, asin) VALUES
    ('AII-HOLD1','PROBEAUTYSHOPS:67867','HF COVERUPS',10,10,'TSTA'),
    ('AII-HOLD1','PROBEAUTYSHOPS:61010','ARD LASH 110',12,0,NULL),
    ('AII-HOLD1','PROBEAUTYSHOPS:61565','ARD LASH DEMI',6,0,NULL)`);
  const A0 = (await stock('TSTA')).onhand;
  // without hold or force: the hard stop still stands
  assert.strictEqual((await post('/api/invoices/AII-HOLD1/complete', {})).status, 409);
  // a practice run says where they'd go and changes nothing
  const dry = await post('/api/invoices/AII-HOLD1/complete', { hold: true, dryRun: true });
  assert.strictEqual(dry.body.heldTo, 'AII-HOLD1-HOLD');
  assert.strictEqual((await one(`SELECT COUNT(*)::int AS n FROM inv_invoices WHERE order_number='AII-HOLD1-HOLD'`)).n, 0);
  // hold, twice at once: one completes, the other is refused; the linked line lands once
  const [a, b] = await Promise.all([post('/api/invoices/AII-HOLD1/complete', { hold: true }), post('/api/invoices/AII-HOLD1/complete', { hold: true })]);
  assert.deepStrictEqual([a.status, b.status].sort(), [200, 409]);
  const ok = a.status === 200 ? a.body : b.body;
  assert.deepStrictEqual([ok.heldTo, ok.heldCount, ok.heldUnits, ok.unmappedCount], ['AII-HOLD1-HOLD', 2, 18, 0]);
  assert.strictEqual((await stock('TSTA')).onhand, A0 + 10);
  const held = await one(`SELECT status, held_from, supplier FROM inv_invoices WHERE order_number='AII-HOLD1-HOLD'`);
  assert.deepStrictEqual([held.status, held.held_from, held.supplier], ['pending', 'AII-HOLD1', 'Pro Beauty Shops']);
  assert.strictEqual((await one(`SELECT COUNT(*)::int AS n FROM inv_invoice_items WHERE order_number='AII-HOLD1-HOLD'`)).n, 2);
  assert.strictEqual((await one(`SELECT COUNT(*)::int AS n FROM inv_invoice_items WHERE order_number='AII-HOLD1'`)).n, 1);
  // approved later: link them, count them, complete the hold invoice
  await pool.query(`UPDATE inv_invoice_items SET asin='TSTB', qty_received=12 WHERE order_number='AII-HOLD1-HOLD' AND cosmo_num='PROBEAUTYSHOPS:61010'`);
  await pool.query(`UPDATE inv_invoice_items SET asin='TSTA', qty_received=6 WHERE order_number='AII-HOLD1-HOLD' AND cosmo_num='PROBEAUTYSHOPS:61565'`);
  const B0 = (await stock('TSTB')).onhand;
  assert.strictEqual((await post('/api/invoices/AII-HOLD1-HOLD/complete', {})).status, 200);
  assert.strictEqual((await stock('TSTB')).onhand, B0 + 12);
  assert.strictEqual((await stock('TSTA')).onhand, A0 + 16);
  assert.strictEqual((await post('/api/invoices/AII-HOLD1-HOLD/complete', {})).status, 409);
});

test('a part with 12 per invoice unit: added without an ASIN, checked in as 12 a box, late units too, cost per piece', { skip }, async () => {
  await pool.query(`INSERT INTO inv_invoices(order_number, status, invoice_date) VALUES ('INV-FILES','pending','12/01/26')`);
  await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, qty_expected, qty_received, unit_cost) VALUES ('INV-FILES','014353','BS 100/180 WASHABLE ZEBRA 12CT 12 CT',3,0,6.99)`);
  // a part: no ASIN typed, no Amazon; refused without a name, then added with 12 a box
  assert.strictEqual((await post('/api/invoices/new-product', { part: true, cosmo_num: '014353', name: '' })).status, 400);
  assert.strictEqual((await post('/api/invoices/new-product', { part: true, cosmo_num: '014353', name: 'Zebra file', units: 0 })).status, 400);
  const a = await post('/api/invoices/new-product', { part: true, cosmo_num: '014353', name: 'Beauty Secrets Washable Zebra File', units: 12 });
  assert.strictEqual(a.status, 200, JSON.stringify(a.body));
  assert.strictEqual(a.body.asin, 'PART-014353');
  assert.strictEqual((await one(`SELECT is_part FROM inv_products WHERE asin='PART-014353'`)).is_part, true);
  assert.strictEqual((await one(`SELECT units FROM inv_cosmo_map WHERE cosmo_num='014353'`)).units, 12);
  // 2 of the 3 boxes came: 24 files on the shelf, the line stays in boxes (1 owed)
  await pool.query(`UPDATE inv_invoice_items SET qty_received=2 WHERE order_number='INV-FILES'`);
  const c = await post('/api/invoices/INV-FILES/complete', {});
  assert.strictEqual(c.status, 200, JSON.stringify(c.body));
  assert.strictEqual(c.body.added, 24);
  assert.strictEqual((await stock('PART-014353')).onhand, 24);
  const line = await one(`SELECT id, qty_owed FROM inv_invoice_items WHERE order_number='INV-FILES'`);
  assert.strictEqual(line.qty_owed, 1);
  const lot = await one(`SELECT unit_cost::float AS c, qty FROM inv_cost_history WHERE order_number='INV-FILES'`);
  assert.deepStrictEqual([+lot.c.toFixed(4), lot.qty], [0.5825, 24]);
  // the late box: 12 more files, once
  const late = await post('/api/invoices/INV-FILES/receive-late', { id: line.id, qty: 1 });
  assert.strictEqual(late.status, 200, JSON.stringify(late.body));
  assert.strictEqual((await stock('PART-014353')).onhand, 36);
  assert.strictEqual((await post('/api/invoices/INV-FILES/receive-late', { id: line.id, qty: 1 })).status, 409);
  // the units can be changed on a link, and only on a link
  assert.strictEqual((await post('/api/cosmo-map/units', { cosmo_num: '014353', units: 6 })).body.units, 6);
  assert.strictEqual((await post('/api/cosmo-map/units', { cosmo_num: 'NOPE', units: 6 })).status, 404);
  assert.strictEqual((await post('/api/cosmo-map/units', { cosmo_num: '014353', units: 900 })).status, 400);
});

test('a kit of different items (glue + nail file part) set up from its ASIN; prep takes one of each', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku) VALUES ('B0TGLUEK01','Test Nail Glue','') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO inv_products(asin, name, sku, is_part) VALUES ('PART-T99001','Test Zebra File','',true) ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO inv_stock(asin, onhand) VALUES ('B0TGLUEK01',40),('PART-T99001',12) ON CONFLICT (asin) DO UPDATE SET onhand=EXCLUDED.onhand`);
  const comps = [{ asin: 'B0TGLUEK01', qty: 1 }, { asin: 'PART-T99001', qty: 1 }];
  assert.strictEqual((await post('/api/kits', { kit_asin: 'nope', components: comps })).status, 400);
  assert.strictEqual((await post('/api/kits', { kit_asin: 'B0TKITK001', components: [comps[0], comps[0]] })).status, 400);
  assert.strictEqual((await post('/api/kits', { kit_asin: 'B0TKITK001', components: [comps[0], { asin: 'B0NOTHERE1', qty: 1 }] })).status, 400);
  const [a, b] = await Promise.all([post('/api/kits', { kit_asin: 'b0tkitk001', components: comps }), post('/api/kits', { kit_asin: 'B0TKITK001', components: comps })]);
  assert.deepStrictEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]));
  assert.deepStrictEqual((await pool.query(`SELECT component_asin, qty FROM inv_bundles WHERE bundle_asin='B0TKITK001' ORDER BY component_asin`)).rows,
    [{ component_asin: 'B0TGLUEK01', qty: 1 }, { component_asin: 'PART-T99001', qty: 1 }]);
  assert.strictEqual((await one(`SELECT name FROM inv_products WHERE asin='B0TKITK001'`)).name, 'Test Nail Glue + Test Zebra File');
  // set up as something else: refused, never redefined
  assert.strictEqual((await post('/api/kits', { kit_asin: 'B0TKITK001', components: [comps[0], { asin: 'TSTA', qty: 1 }] })).status, 409);
  // 12 files and 40 glue: 13 kits refused (the file runs out), 12 fine
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'PART-T99001', qty: 13, isDuo: true, duoAsin: 'B0TKITK001' })).status, 400);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'PART-T99001', qty: 12, isDuo: true, duoAsin: 'B0TKITK001' })).status, 200);
  assert.strictEqual(await pending('B0TKITK001'), 12);
});

test('convert a listing counted as packs: 12 two-packs on the shelf become 24 sticks, the link checks in sticks, cost per stick', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku) VALUES ('B0TGLUE2PK','Test Glue 2 Pack','G2') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO inv_stock(asin, onhand) VALUES ('B0TGLUE2PK',12) ON CONFLICT (asin) DO UPDATE SET onhand=12`);
  await pool.query(`INSERT INTO inv_cosmo_map(cosmo_num, asin, verified, units) VALUES ('046764','B0TGLUE2PK',false,1) ON CONFLICT (cosmo_num) DO UPDATE SET asin='B0TGLUE2PK', units=1`);
  await pool.query(`INSERT INTO inv_invoices(order_number, status) VALUES ('INV-GLUE1','received'),('INV-GLUE2','pending')`);
  await pool.query(`INSERT INTO inv_cost_history(asin, order_number, unit_cost, qty) VALUES ('B0TGLUE2PK','INV-GLUE1',4.10,12)`);
  await pool.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, qty_expected, qty_received, asin) VALUES ('INV-GLUE2','046764','BS 2PK DRIP CLOG PROOF NAIL GL 2 PK',6,0,'B0TGLUE2PK')`);
  assert.strictEqual((await post('/api/convert-to-pack', { asin: 'B0TGLUE2PK', n: 1, part_name: 'x' })).status, 400);
  assert.strictEqual((await post('/api/convert-to-pack', { asin: 'B0TGLUE2PK', n: 2 })).status, 400);
  const [a, b] = await Promise.all([
    post('/api/convert-to-pack', { asin: 'B0TGLUE2PK', n: 2, part_name: 'Test Glue (1 stick)' }),
    post('/api/convert-to-pack', { asin: 'B0TGLUE2PK', n: 2, part_name: 'Test Glue (1 stick)' })]);
  assert.deepStrictEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.body, b.body]));
  const ok = a.status === 200 ? a.body : b.body;
  assert.deepStrictEqual([ok.single, ok.packs, ok.singles, ok.links], ['PART-046764', 12, 24, 1]);
  assert.strictEqual((await stock('PART-046764')).onhand, 24);
  assert.strictEqual((await stock('B0TGLUE2PK')).onhand, 0);
  assert.deepStrictEqual((await pool.query(`SELECT component_asin, qty FROM inv_bundles WHERE bundle_asin='B0TGLUE2PK'`)).rows, [{ component_asin: 'PART-046764', qty: 2 }]);
  const m = await one(`SELECT asin, units FROM inv_cosmo_map WHERE cosmo_num='046764'`);
  assert.deepStrictEqual([m.asin, m.units], ['PART-046764', 2]);
  assert.strictEqual((await one(`SELECT asin FROM inv_invoice_items WHERE order_number='INV-GLUE2'`)).asin, 'PART-046764');
  const lot = await one(`SELECT asin, unit_cost::float AS c, qty FROM inv_cost_history WHERE order_number='INV-GLUE1'`);
  assert.deepStrictEqual([lot.asin, +lot.c.toFixed(2), lot.qty], ['PART-046764', 2.05, 24]);
  // the pending invoice now checks in sticks: 6 cards = 12 sticks
  await pool.query(`UPDATE inv_invoice_items SET qty_received=6 WHERE order_number='INV-GLUE2'`);
  assert.strictEqual((await post('/api/invoices/INV-GLUE2/complete', {})).status, 200);
  assert.strictEqual((await stock('PART-046764')).onhand, 36);
  // and a Pack of 2 job takes 2 sticks each: 18 packs fit, 19 don't
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'PART-046764', qty: 19, isDuo: true, duoAsin: 'B0TGLUE2PK' })).status, 400);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'PART-046764', qty: 18, isDuo: true, duoAsin: 'B0TGLUE2PK' })).status, 200);
});

// owner 12/1: Ardell lashes received as single boxes but linked straight to
// their "Pack of TWO" listing: 112 on the card are 112 boxes = 56 packs.
test('convert a listing whose count is single items: the count stays, as singles; link and cost unchanged', { skip }, async () => {
  await pool.query(`INSERT INTO inv_products(asin, name, sku) VALUES ('B0TARD2PK1','Test Lashes 6 Pairs (Pack of TWO)','A2') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO inv_stock(asin, onhand) VALUES ('B0TARD2PK1',112) ON CONFLICT (asin) DO UPDATE SET onhand=112`);
  await pool.query(`INSERT INTO inv_cosmo_map(cosmo_num, asin, verified, units) VALUES ('AII:61565','B0TARD2PK1',false,1) ON CONFLICT (cosmo_num) DO UPDATE SET asin='B0TARD2PK1', units=1`);
  await pool.query(`INSERT INTO inv_invoices(order_number, status) VALUES ('AII-TEST-1','received') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO inv_cost_history(asin, order_number, unit_cost, qty) VALUES ('B0TARD2PK1','AII-TEST-1',3.50,112)`);
  const r = await post('/api/convert-to-pack', { asin: 'B0TARD2PK1', n: 2, counted: 'singles', part_name: 'Test Lashes 6 Pairs (1 box)' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual([r.body.single, r.body.singles, r.body.packs, r.body.counted], ['PART-AII-61565', 112, 56, 'singles']);
  assert.strictEqual((await stock('PART-AII-61565')).onhand, 112);
  assert.strictEqual((await stock('B0TARD2PK1')).onhand, 0);
  const m = await one(`SELECT asin, units FROM inv_cosmo_map WHERE cosmo_num='AII:61565'`);
  assert.deepStrictEqual([m.asin, m.units], ['PART-AII-61565', 1]);
  const lot = await one(`SELECT asin, unit_cost::float AS c, qty FROM inv_cost_history WHERE order_number='AII-TEST-1'`);
  assert.deepStrictEqual([lot.asin, +lot.c.toFixed(2), lot.qty], ['PART-AII-61565', 3.5, 112]);
  // 56 two-packs fit, 57 don't
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'PART-AII-61565', qty: 57, isDuo: true, duoAsin: 'B0TARD2PK1' })).status, 400);
  assert.strictEqual((await post('/api/pending-prep/add', { asin: 'PART-AII-61565', qty: 56, isDuo: true, duoAsin: 'B0TARD2PK1' })).status, 200);
});

// Owner 12/22: a UPS shipment of one hand-packed box showed pallets and asked for "17 boxes".
test('small parcel: one box packed in one tap with the size Amazon has, once; mixed boxes by hand; stock moves only at Finish', { skip }, async () => {
  const items = [{ msku: 'SKU-A', asin: 'TSTA', fnsku: 'X00TESTAAA', qty: 5, expiration: '2029-07-08' }, { msku: 'SKU-B', asin: 'TSTB', fnsku: 'X00TESTBBB', qty: 3 }];
  const group = (id, its) => ({ packingGroupId: id, items: its.map(i => ({ msku: i.msku, units: i.qty })) });
  const mk = async (sid, ship, packing, mode = 'spd') => {
    const plan = (await one(`INSERT INTO inv_inbound_plans(name, status, items, shipments, packing, ship_mode, placement_confirmed_at) VALUES ('UPS test','pallets','[]',$1,$2,$3, now()) RETURNING id`,
      [JSON.stringify([{ shipmentId: 's-' + sid, fba: sid, ...ship }]), JSON.stringify(packing), mode])).id;
    await pool.query('INSERT INTO inv_pack_shipments(shipment_id, amz, dest_confirmed_at) VALUES ($1,$2,now())', [sid, JSON.stringify({ source: 'app', planRow: plan, items })]);
  };
  const view = async (sid) => (await fetch(`http://localhost:${PORT}/api/pack/${sid}`, { headers: H() })).json();
  await post('/api/receive', { asin: 'TSTA', qty: 20 }); await post('/api/receive', { asin: 'TSTB', qty: 20 });
  // one box
  await mk('FBA1UPS00001', { packedFirst: true, boxes: 1, boxesSentAt: '2026-12-21' },
    { mixed: true, sentAt: '2026-12-21', ownBoxes: [{ len: 13, wid: 10, hgt: 9, weight: 10, group: 'g1' }, { len: 12, wid: 9, hgt: 6, weight: 4, group: 'g2' }], groupList: [group('g1', items), group('g2', [{ msku: 'SKU-DUO', qty: 2 }])] });
  let v = await view('FBA1UPS00001');
  assert.strictEqual(v.parcel, true); assert.strictEqual(v.boxesExpected, 1);
  assert.deepStrictEqual(v.parcelBoxes, [{ len: 13, wid: 10, hgt: 9, weight: 10 }]);
  // a half-filled open box is completed, not doubled; Amazon's date is on it
  assert.strictEqual((await post('/api/pack/scan', { shipmentId: 'FBA1UPS00001', boxNo: 1, code: 'TSTA', qty: 2 })).status, 200);
  assert.strictEqual((await one("SELECT items FROM inv_pack_boxes WHERE shipment_id='FBA1UPS00001'")).items[0].exp, '290708');
  const before = [await stock('TSTA'), await stock('TSTB')];
  const two = await Promise.all([post('/api/pack/parcel-box', { shipmentId: 'FBA1UPS00001' }), post('/api/pack/parcel-box', { shipmentId: 'FBA1UPS00001' })]);
  assert.deepStrictEqual(two.map(r => r.status).sort(), [200, 409]);
  v = await view('FBA1UPS00001');
  assert.strictEqual(v.boxes.length, 1); assert.strictEqual(v.boxes[0].units, 8); assert.strictEqual(v.boxes[0].weight_lb, 10); assert.strictEqual(v.boxes[0].status, 'closed');
  assert.deepStrictEqual([await stock('TSTA'), await stock('TSTB')], before, 'packing moves no stock');
  assert.strictEqual((await post('/api/pack/finish', { shipmentId: 'FBA1UPS00001' })).status, 200);
  assert.strictEqual((await stock('TSTA')).onhand, before[0].onhand - 5); assert.strictEqual((await stock('TSTB')).onhand, before[1].onhand - 3);
  assert.notStrictEqual((await post('/api/pack/parcel-box', { shipmentId: 'FBA1UPS00001' })).status, 200);
  // two boxes: no one-tap; a heavy box is stopped at UPS's limit, never at a pallet's
  await mk('FBA1UPS00002', { packedFirst: true, boxes: 2, boxesSentAt: '2026-12-21' }, { sentAt: '2026-12-21' });
  assert.strictEqual((await post('/api/pack/parcel-box', { shipmentId: 'FBA1UPS00002' })).status, 409);
  const big = { shipmentId: 'FBA1UPS00002', asin: 'TSTA', qtyPerBox: 5, count: 1, unitWeight: 12, len: 12, wid: 9, hgt: 10 };
  assert.strictEqual((await post('/api/pack/boxes', big)).body.error, 'over_ups');
  assert.strictEqual((await post('/api/pack/boxes', { ...big, unitWeight: 1 })).status, 200);
  // freight is not touched by any of it
  await mk('FBA1LTL00001', { boxesSentAt: '2026-12-21', boxes: 1 }, {}, 'ltl');
  assert.strictEqual((await view('FBA1LTL00001')).parcel, false);
  assert.strictEqual((await post('/api/pack/parcel-box', { shipmentId: 'FBA1LTL00001' })).status, 409);
});
