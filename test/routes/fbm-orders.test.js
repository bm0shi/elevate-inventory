// FBM orders against a fake Amazon: held when ordered, off On Hand once when
// shipped whichever reader sees it first, released when cancelled (owner 12/23).
const test = require('node:test');
const assert = require('node:assert');
const T = require('./_app');
const { P, skip } = T;

let app, fbm, orders = [];
const NOW = Date.now() + 5 * 60000;   // ordered after the first check, however long the server takes to start
const order = (id, status, items, extra = {}) => ({ orderId: id, createdTime: new Date(extra.ts || NOW + 1000).toISOString(),
  fulfillment: { fulfillmentStatus: status, fulfilledBy: 'MERCHANT', shipByWindow: { latestDateTime: '2030-01-02T07:59:59Z' } },
  orderItems: items.map(([asin, sku, qty, sent]) => ({ orderItemId: id + asin, quantityOrdered: qty, product: { asin, sellerSku: sku },
    fulfillment: { quantityFulfilled: sent != null ? sent : status === 'SHIPPED' ? qty : 0, quantityUnfulfilled: sent != null ? qty - sent : status === 'SHIPPED' ? 0 : qty } })) });
const onhand = async a => (await app.pool.query('SELECT onhand FROM inv_stock WHERE asin=$1', [a])).rows[0].onhand;
const card = async a => { const r = await app.call('GET', '/api/products'); return (Array.isArray(r.body) ? r.body : r.body.products).find(x => x.asin === a); };
const report = (id, asin, sku, qty) => ({ fbm: true, shipped: true, order: id, asin, sku, qty, ts: NOW + 1000 });

test.before(async () => {
  if (skip) return;
  app = await T.start();
  const pool = app.pool, routes = { get() {}, post() {} };
  const withTx = async fn => { const c = await pool.connect(); try { await c.query('BEGIN'); const x = await fn(c); await c.query('COMMIT'); return x; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } };
  const saveCache = (k, d) => pool.query('INSERT INTO inv_cache(cache_key,data,updated_at) VALUES($1,$2,now()) ON CONFLICT (cache_key) DO UPDATE SET data=$2, updated_at=now()', [k, JSON.stringify(d)]);
  fbm = require('../../fbm-orders')(routes, { pool, withTx, saveCache, sendAlert() {}, spapi: { getFbmOrders: async () => { if (orders instanceof Error) throw orders; return orders; } } });
});
test.after(async () => { if (app) await app.stop(); });

test('ordered: held, not free, On Hand unchanged; a second check holds nothing more', { skip }, async () => {
  const was = await onhand(P.shampoo);
  orders = [order('O-1', 'UNSHIPPED', [[P.shampoo, 'FBM-SH', 3]]), order('O-OLD', 'SHIPPED', [[P.cond, 'FBM-CO', 5]], { ts: NOW - 3 * 86400000 })];
  assert.deepStrictEqual(await fbm.pollFbmOrders(), { held: 1, released: 0, shipped: 0 });
  assert.deepStrictEqual(await fbm.pollFbmOrders(), { held: 0, released: 0, shipped: 0 });
  assert.strictEqual(await onhand(P.shampoo), was);
  assert.strictEqual((await card(P.shampoo)).fbm_held, 3);
  assert.strictEqual(await onhand(P.cond), 180);   // shipped before the check existed: the sales report's job
});

test('prep cannot take held bottles, as a single or in a duo', { skip }, async () => {
  const free = (await onhand(P.shampoo)) - 3;
  await app.pool.query('UPDATE inv_stock SET onhand=500 WHERE asin=$1', [P.cond]);   // so the shampoo is the duo's limit
  for (const [asin, duo] of [[P.shampoo, false], [P.duo, true]]) {
    const add = qty => app.call('POST', '/api/pending-prep/add', { body: { asin, qty, isDuo: duo, is_duo: duo } });
    const no = await add(free + 1);
    assert.match(JSON.stringify(no.body), new RegExp('\\b' + free + ' free'));
    const yes = await add(free);                                                      // exactly what is free still goes in
    assert.notStrictEqual(yes.body.ok, false, JSON.stringify(yes.body).slice(0, 200)); assert.strictEqual(yes.status, 200);
    await app.pool.query('DELETE FROM inv_pending_prep');
  }
  await app.pool.query('UPDATE inv_stock SET onhand=180 WHERE asin=$1', [P.cond]);
});

test('shipped: off On Hand once, whichever of the two readers comes first', { skip }, async () => {
  const was = await onhand(P.shampoo);
  await fbm.applyFbmOrders([report('O-1', P.shampoo, 'FBM-SH', 3)], 'test');   // the sales report first
  assert.strictEqual(await onhand(P.shampoo), was - 3);
  assert.strictEqual((await card(P.shampoo)).fbm_held, 0);
  await fbm.pollFbmOrders();                                                     // Amazon's other list still says unshipped
  assert.strictEqual((await card(P.shampoo)).fbm_held, 0);
  orders = [order('O-1', 'SHIPPED', [[P.shampoo, 'FBM-SH', 3]]), order('O-2', 'SHIPPED', [[P.shampoo, 'FBM-SH', 2]])];
  assert.strictEqual((await fbm.pollFbmOrders()).shipped, 1);                    // O-2 only
  await fbm.applyFbmOrders([report('O-2', '', 'fbm-sh', 2), report('O-1', P.shampoo, 'FBM-SH', 3)], 'test');
  await Promise.all([fbm.pollFbmOrders(), fbm.applyFbmOrders([report('O-2', P.shampoo, 'FBM-SH', 2)], 'test')]);
  assert.strictEqual(await onhand(P.shampoo), was - 5);
});

test('a duo holds its bottles; cancelled frees them and On Hand never moved', { skip }, async () => {
  const s = await onhand(P.shampoo), c = await onhand(P.cond);
  orders = [order('O-3', 'PENDING', [[P.duo, 'FBM-DUO', 4]]), order('O-4', 'UNSHIPPED', [[P.pack, 'FBM-P2', 2]])];
  assert.strictEqual((await fbm.pollFbmOrders()).held, 2);
  assert.deepStrictEqual([(await card(P.shampoo)).fbm_held, (await card(P.cond)).fbm_held, (await card(P.spray)).fbm_held], [4, 4, 4]);
  orders = [order('O-3', 'CANCELLED', [[P.duo, 'FBM-DUO', 4]])];
  assert.strictEqual((await fbm.pollFbmOrders()).released, 1);
  assert.deepStrictEqual([(await card(P.shampoo)).fbm_held, (await card(P.spray)).fbm_held], [0, 4]);
  assert.deepStrictEqual([await onhand(P.shampoo), await onhand(P.cond)], [s, c]);
});

test('shipping an order takes its own held units from the shelf, not from Prepped', { skip }, async () => {
  await app.pool.query('UPDATE inv_stock SET onhand=10 WHERE asin=$1', [P.extra]);
  await app.pool.query('INSERT INTO inv_prepped(asin, qty) VALUES($1, 6)', [P.extra]);
  orders = [order('O-5', 'UNSHIPPED', [[P.extra, 'FBM-GEL', 4]])];
  await fbm.pollFbmOrders();
  orders = [order('O-5', 'SHIPPED', [[P.extra, 'FBM-GEL', 4]])];
  await fbm.pollFbmOrders();
  assert.strictEqual(await onhand(P.extra), 6);
  assert.strictEqual((await app.pool.query('SELECT qty FROM inv_prepped WHERE asin=$1', [P.extra])).rows[0].qty, 6);
});

test('Amazon not answering changes nothing and is reported', { skip }, async () => {
  const cursor = async () => (await app.pool.query("SELECT data FROM inv_cache WHERE cache_key='fbm_poll'")).rows[0].data;
  const before = await cursor();
  orders = new Error('busy');
  assert.strictEqual((await fbm.pollFbmOrders()).error, 'busy');
  const after = await cursor();
  assert.strictEqual(after.cursor, before.cursor); assert.strictEqual(after.error, 'busy');
  const r = await app.call('GET', '/api/fbm/recent');
  assert.strictEqual(r.body.poll.error, 'busy');
  assert.deepStrictEqual(r.body.held.map(h => [h.order_id, h.qty]), [['O-4', 2]]);
});
