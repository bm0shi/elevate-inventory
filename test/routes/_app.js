// Starts the real server on a throwaway database with made-up products, for
// the route contract, workflow and browser tests. No Amazon, Keepa, email or
// Claude keys are passed, so nothing leaves the machine. The database is
// WIPED once _db-guard.js accepts it (docs/testing.md).
const { spawn } = require('node:child_process');
const path = require('node:path');
const { Pool } = require('pg');
const { verify, wipe: wipeDb } = require('./_db-guard');

const DB_URL = process.env.TEST_DATABASE_URL;
const APP_PW = 'app-pw', OWNER_PW = 'owner-pw';
// Skipped without a database, except where every suite is required (CI).
const skip = !DB_URL && !process.env.REQUIRE_ALL_TESTS ? 'TEST_DATABASE_URL not set' : false;

// Two single bottles, their duo, a third single, a pack of 2 of it.
const P = { shampoo: 'B0TEST0001', cond: 'B0TEST0002', duo: 'B0TEST0003', spray: 'B0TEST0004', pack: 'B0TEST0005', extra: 'B0TEST0006' };

async function seed(pool) {
  const q = (s, a) => pool.query(s, a);
  await q('DELETE FROM inv_bundles'); await q('DELETE FROM inv_stock'); await q('DELETE FROM inv_cosmo_map'); await q('DELETE FROM inv_products');
  const rows = [
    [P.shampoo, 'Test Brand Shampoo, 33.8 Fl Oz', 'SKU-SH', 'X00TEST001', '850000000011', 12.5, 240],
    [P.cond, 'Test Brand Conditioner, 33.8 Fl Oz', 'SKU-CO', 'X00TEST002', '850000000028', 13.25, 180],
    [P.duo, 'Test Brand Shampoo and Conditioner Duo, 33.8 Fl Oz', 'SKU-DUO', 'X00TEST003', null, null, 0],
    [P.spray, 'Test Brand Finishing Spray, 10 oz', 'SKU-SP', 'X00TEST004', '850000000042', 7.1, 96],
    [P.pack, 'Test Brand Finishing Spray, 10 oz (Pack of 2)', 'SKU-SP2', 'X00TEST005', null, null, 0],
    [P.extra, 'Test Brand Gel, 6.8 oz', 'SKU-GEL', 'X00TEST006', '850000000066', 5.4, 0],
  ];
  for (const [asin, name, sku, fnsku, upc, cost, onhand] of rows) {
    await q(`INSERT INTO inv_products(asin,name,sku,fnsku,upc,upc_norm,unit_cost,avg_cost,regular_cost,case_qty,cuft,unit_weight_lb,storage_type) VALUES($1,$2,$3,$4,$5,ltrim($5,'0'),$6,$6,$6,12,0.08,2.4,'Standard-size')`, [asin, name, sku, fnsku, upc, cost]);
    await q('INSERT INTO inv_stock(asin,onhand,transit) VALUES($1,$2,0) ON CONFLICT (asin) DO UPDATE SET onhand=$2, transit=0', [asin, onhand]);
    await q(`INSERT INTO inv_sku_map(sku,asin,source) VALUES($1,$2,'fba') ON CONFLICT DO NOTHING`, [sku, asin]);
    if (upc) await q(`INSERT INTO inv_upcs(upc_norm,upc_raw,asin) VALUES(ltrim($1,'0'),$1,$2) ON CONFLICT DO NOTHING`, [upc, asin]);
    if (cost) await q(`INSERT INTO inv_cost_history(asin,order_number,invoice_date,unit_cost,qty) VALUES($1,'INV-SEED','9/1/26',$2,240)`, [asin, cost]);
  }
  for (const [b, c, n] of [[P.duo, P.shampoo, 1], [P.duo, P.cond, 1], [P.pack, P.spray, 2]]) await q('INSERT INTO inv_bundles(bundle_asin,component_asin,qty) VALUES($1,$2,$3)', [b, c, n]);
  for (const [n, a] of [['570001', P.shampoo], ['570002', P.cond], ['570004', P.spray]]) await q('INSERT INTO inv_cosmo_map(cosmo_num,asin,verified) VALUES($1,$2,true)', [n, a]);
  const emp = await q(`INSERT INTO inv_employees(display_name,homebase_name,wage,active) VALUES('Alex','Alex Tester',18,true),('Sam','Sam Tester',19,true) RETURNING id, homebase_name, wage`);
  for (const e of emp.rows) for (let d = 1; d <= 10; d++) await q(`INSERT INTO inv_timecards(employee_id,homebase_name,work_date,clock_in,clock_out,wage,actual_hours,paid_hours,ot_hours,source)
    VALUES($1,$2,CURRENT_DATE-$3::int,(CURRENT_DATE-$3::int)+time '09:00',(CURRENT_DATE-$3::int)+time '17:00',$4,8,8,0,'test')`, [e.id, e.homebase_name, d, e.wage]);
  // Sales, settlements and what Amazon has, enough for every owner screen to draw.
  for (let d = 0; d < 60; d++) {
    await q(`INSERT INTO inv_sales_daily(day,units,sales,est,orders) VALUES(CURRENT_DATE-$1::int,$2,$3,0,$2)`, [d, 6 + d % 4, (6 + d % 4) * 31.5]);
    for (const [a, u, p] of [[P.shampoo, 3, 34], [P.duo, 2 + d % 3, 62], [P.spray, 1, 21]]) await q('INSERT INTO inv_sales_asin_daily(day,asin,units,sales) VALUES(CURRENT_DATE-$1::int,$2,$3,$4)', [d, a, u, u * p]);
  }
  for (let s = 0; s < 3; s++) {
    const sid = 'SETTLE' + s, dep = 10 + s * 14;
    await q(`INSERT INTO inv_settlements(settlement_id,start_date,end_date,deposit_date,total_amount,lines) VALUES($1,CURRENT_DATE-$2::int-14,CURRENT_DATE-$2::int,CURRENT_DATE-$2::int,$3,8)`, [sid, dep, 2400 + s * 100]);
    let i = 0;
    for (const [type, desc, sku, asin, amt, qty] of [['ItemPrice', 'Principal', 'SKU-SH', P.shampoo, 1020, 30], ['ItemFees', 'Commission', 'SKU-SH', P.shampoo, -153, null], ['ItemFees', 'FBAPerUnitFulfillmentFee', 'SKU-SH', P.shampoo, -165, null],
      ['ItemPrice', 'Principal', 'SKU-DUO', P.duo, 1860, 30], ['ItemFees', 'Commission', 'SKU-DUO', P.duo, -279, null], ['ItemFees', 'FBAPerUnitFulfillmentFee', 'SKU-DUO', P.duo, -210, null], ['ItemPrice', 'Tax', 'SKU-DUO', P.duo, 88, null], ['other-transaction', 'Storage Fee', null, null, -40, null]])
      await q(`INSERT INTO inv_settlement_lines(settlement_id,posted_date,transaction_type,order_id,sku,asin,amount_type,amount_description,amount,quantity,deposit_date,row_idx) VALUES($1,CURRENT_DATE-$2::int-3,'Order',$3,$4,$5,$6,$7,$8,$9,CURRENT_DATE-$2::int,$10)`, [sid, dep, '111-' + s + '-' + i, sku, asin, type, desc, amt, qty, i++]);
  }
  const fba = Object.values(P).map((asin, i) => ({ asin, sku: rows[i][2], fnsku: rows[i][3], name: rows[i][1], fba_onhand: 40 + i * 5, fba_fulfillable: 36 + i * 5, fba_inbound: 12, fba_reserved: 4, fba_unfulfillable: 0, skus: [rows[i][2]] }));
  const caches = { fba_inventory: fba, pack_settings: {}, velocity: Object.values(P).map((asin, i) => ({ asin, sku: rows[i][2], units30: 90 - i * 10, units: 90 - i * 10, perDay: 3 - i * 0.3 })) };
  for (const [k, v] of Object.entries(caches)) await q('INSERT INTO inv_cache(cache_key,data,updated_at) VALUES($1,$2,now()) ON CONFLICT (cache_key) DO UPDATE SET data=$2, updated_at=now()', [k, JSON.stringify(v)]);
  await q(`INSERT INTO inv_invoices(order_number,invoice_date,status) VALUES('261600001','12/1/26','pending')`);
  await q(`INSERT INTO inv_invoice_items(order_number,cosmo_num,description,asin,qty_expected,qty_received,unit_cost,qty_ordered) VALUES
    ('261600001','570001','TEST BRAND SHAMPOO 33.8OZ',$1,24,0,12.5,24),('261600001','570002','TEST BRAND COND 33.8OZ',$2,24,0,13.25,30),('261600001','579999','UNKNOWN MASK 6OZ',NULL,6,0,9,6)`, [P.shampoo, P.cond]);
}

// Node's fetch and browsers refuse some ports whatever is listening: 4045 and
// 4190 are in this range. A run that drew 4190 failed three tests with "fetch
// failed" while the server was fine (1/1). start() may also use the next port.
const REFUSED = [4045, 4190];
function freePort() { let p; do p = 3990 + Math.floor(Math.random() * 900); while (REFUSED.includes(p) || REFUSED.includes(p + 1)); return p; }

// dir: which checkout to run (the comparison harness runs an older one too).
async function start({ dir = path.join(__dirname, '..', '..'), db = DB_URL, port = freePort(), env = {}, wipe = true, withSeed = true, again = false } = {}) {
  // Even without a wipe the server and the seed write to it: always check.
  if (wipe) await wipeDb(db); else await verify(db);
  const pool = new Pool({ connectionString: db });
  const child = spawn(process.execPath, [path.join(dir, 'server.js')], {
    env: { PATH: process.env.PATH, DATABASE_URL: db, PORT: String(port), APP_PASSWORD: APP_PW, OWNER_PASSWORD: OWNER_PW, SALES_EVERY_MIN: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + log)), 60000);
    const on = d => { log += d; if (/Live on port/.test(log)) { clearTimeout(t); resolve(); } if (/DB init failed/.test(log)) { clearTimeout(t); reject(new Error(log)); } };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.on('exit', c => { clearTimeout(t); reject(new Error('server exited ' + c + ':\n' + log)); });
  });
  // finance.js and autorun.js create their tables just after the port opens. On
  // a brand-new database that sometimes fails on the first start and works on
  // the next (existing behaviour, new databases only), so start once more.
  const made = async () => (await pool.query("SELECT to_regclass('fin_overhead') IS NOT NULL AND to_regclass('fin_supplies') IS NOT NULL AND to_regclass('fin_snapshots') IS NOT NULL AS ok")).rows[0].ok;
  let ok = false;
  for (let i = 0; i < 40 && !(ok = await made()); i++) await new Promise(r => setTimeout(r, 50));
  if (!ok && !again) { child.removeAllListeners('exit'); child.kill(); await pool.end(); return start({ dir, db, port: port + 1, env, wipe: false, withSeed, again: true }); }
  await new Promise(r => setTimeout(r, 150));
  if (withSeed) await seed(pool);
  const base = 'http://localhost:' + port;
  // who: 'none' | 'staff' | 'owner' (owner sends both, as the page does)
  async function call(method, p, { body, who = 'staff', idem } = {}) {
    const h = { 'Content-Type': 'application/json' };
    if (who !== 'none') h['x-app-password'] = APP_PW;
    if (who === 'owner') h['x-owner-password'] = OWNER_PW;
    if (idem) h['x-idem-key'] = idem;
    const r = await fetch(base + p, { method, headers: h, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) {}
    return { status: r.status, body: json, text, headers: r.headers };
  }
  return { base, port, pool, call, log: () => log, get: (p, o) => call('GET', p, o), post: (p, body, o) => call('POST', p, { body, ...o }),
    stop: async () => { child.removeAllListeners('exit'); child.kill(); await pool.end(); } };
}
module.exports = { start, seed, skip, P, APP_PW, OWNER_PW };
