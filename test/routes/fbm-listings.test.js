// FBM listings against a fake Amazon: nothing live before Publish, quantity from free stock, price on the FBA price, pause.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const T = require('./_app');
const { P, skip } = T;
const K = { shampoo: 'FBM-33.8OZ-TEST-BRAND-SHAMPOO', duo: 'FBM-DUO-33.8OZ-TEST-BRAND-SHAMPOO-COND' };

const live = {}, writes = [];              // fake Amazon: sku → listing; every change sent
let app, fake, fbm, base, template = 'Something else', down = false, drop = false, orders = [], ordersDown = false;
const FBA = { 'SKU-SH': P.shampoo, 'SKU-CO': P.cond, 'SKU-DUO': P.duo, 'SKU-SP': P.spray, 'SKU-GEL': P.extra };
const seedFba = () => { for (const [sku, asin] of Object.entries(FBA)) live[sku] = { asin, price: 34, fba: true }; };
const show = (sku, l) => ({ sku, summaries: [{ marketplaceId: 'ATVPDKIKX0DER', asin: l.asin, productType: 'SHAMPOO', status: l.fba || l.qty > 0 ? ['BUYABLE'] : ['DISCOVERABLE'] }],
  attributes: { purchasable_offer: [{ audience: 'ALL', our_price: [{ schedule: [{ value_with_tax: l.price }] }] }] }, fulfillmentAvailability: [l.fba ? { fulfillmentChannelCode: 'AMAZON_NA' } : { fulfillmentChannelCode: 'DEFAULT', quantity: l.qty }] });
test.before(async () => {
  if (skip) return;
  seedFba();
  fake = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      const u = new URL(req.url, 'http://x'), send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/token') return send(200, { access_token: 't', expires_in: 3600 });
      if (u.pathname === '/sellers/v1/marketplaceParticipations') return send(200, { payload: [{ marketplace: { id: 'ATVPDKIKX0DER' }, storeName: 'Test Store' }] });
      if (u.pathname.startsWith('/definitions/')) return send(200, { schema: { link: { resource: base + '/schema' } } });
      if (u.pathname === '/schema') return send(200, { properties: { merchant_shipping_group: { items: { properties: { value: { enum: ['legacy', 'mt-1'], enumNames: ['Default', template] } } } } } });
      if (u.pathname === '/orders/2026-01-01/orders') return ordersDown ? send(400, { errors: [{ message: 'down' }] }) : send(200, { orders });
      const m = /^\/listings\/2021-08-01\/items\/ATESTSELLER(?:\/(.+))?$/.exec(u.pathname); if (!m) return send(404, { errors: [{ message: 'not in the fake' }] });
      if (!m[1]) return send(200, { items: Object.entries(live).filter(([, l]) => l.asin === u.searchParams.get('identifiers')).map(([s, l]) => show(s, l)) });
      const sku = decodeURIComponent(m[1]), b = body ? JSON.parse(body) : null, preview = u.searchParams.get('mode') === 'VALIDATION_PREVIEW';
      if (req.method === 'GET') return live[sku] ? send(200, show(sku, live[sku])) : send(404, { errors: [{ message: 'no' }] });
      if (preview) return send(200, { sku, status: 'VALID', submissionId: '1', issues: [] });
      if (down) return send(400, { errors: [{ message: 'down' }] });
      writes.push({ m: req.method, sku, b });
      if (drop) { req.socket.destroy(); return; }
      if (req.method === 'PUT') live[sku] = { asin: b.attributes.merchant_suggested_asin[0].value, price: b.attributes.purchasable_offer[0].our_price[0].schedule[0].value_with_tax, qty: b.attributes.fulfillment_availability[0].quantity, tpl: b.attributes.merchant_shipping_group[0].value };
      if (req.method === 'PATCH') for (const p of b.patches) { if (/fulfillment/.test(p.path)) live[sku].qty = p.value[0].quantity; else live[sku].price = p.value[0].our_price[0].schedule[0].value_with_tax; }
      if (req.method === 'DELETE') delete live[sku];
      send(200, { sku, status: 'ACCEPTED', submissionId: '1' });
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fake.address().port}`;
  const env = { SPAPI_BASE_URL: base, LWA_TOKEN_URL: base.replace('127.0.0.1', 'localhost') + '/token', AMAZON_CLIENT_ID: 'c', AMAZON_CLIENT_SECRET: 's', AMAZON_REFRESH_TOKEN: 'r', SELLER_ID: 'ATESTSELLER' };
  app = await T.start({ env });
  await ordersReadNow();
});
test.after(async () => { if (app) await app.stop(); if (fake) { fake.closeAllConnections(); fake.close(); } });
const q = (s, a) => app.pool.query(s, a);
const ordersReadNow = () => q(`INSERT INTO inv_cache(cache_key,data) VALUES('fbm_poll',$1) ON CONFLICT (cache_key) DO UPDATE SET data=$1`, [JSON.stringify({ v: 2, at: new Date().toISOString(), cursor: new Date().toISOString() })]);
const post = (p, b, who = 'owner') => app.call('POST', '/api/fbm/listings/' + p, { who, body: b });
const row = async a => (await q('SELECT * FROM inv_fbm_listings WHERE asin=$1', [a])).rows[0];
// The app's own check, now: "update" with nothing new runs it. Clocks are wound back so nothing is skipped as recent.
const sync = async a => { await ordersReadNow(); await q("UPDATE inv_fbm_listings SET status_at=now()-interval '1 hour', price_at=now()-interval '1 hour', retry_at=NULL"); const r = await row(a); const x = await post('update', { asin: a, maxQty: r.max_qty, shipCost: r.ship_cost }); assert.strictEqual(x.status, 200, x.text); };

test('nothing before the account is confirmed; staff may not list or see sales', { skip }, async () => {
  const r = await post('check', { asin: P.shampoo }); assert.strictEqual(r.status, 400);
  assert.strictEqual((await post('publish', { asin: P.shampoo, price: 34 })).status, 400);
  for (const p of ['check', 'publish', 'pause', 'pause-all', 'update', 'remove']) assert.ok([401, 403].includes((await post(p, {}, 'staff')).status), p);
  assert.ok([401, 403].includes((await app.call('GET', '/api/fbm/listings')).status));
  assert.strictEqual(writes.length, 0);
  await app.call('POST', '/api/fbm-access/check', { who: 'owner', body: {} });
  assert.strictEqual((await app.call('POST', '/api/fbm-access/confirm', { who: 'owner', body: { sellerId: 'ATESTSELLER' } })).status, 200);
});
test('without a template called Migrated Template it is not listed', { skip }, async () => {
  const r = await post('publish', { asin: P.shampoo, price: 34 });
  assert.strictEqual(r.status, 400); assert.match(r.body.error, /Migrated Template/); assert.match(r.body.error, /Something else/);
  template = 'Migrated Template';
  assert.strictEqual(writes.length, 0);
});
test('the check shows price and quantity and lists nothing; a price that moved is not published', { skip }, async () => {
  const r = await post('check', { asin: P.shampoo });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual([r.body.price, r.body.qty, r.body.sku, r.body.refused], [34, 240, K.shampoo, null]);
  assert.strictEqual((await post('publish', { asin: P.shampoo, price: 30 })).status, 409);
  assert.strictEqual(writes.length, 0); assert.strictEqual(await row(P.shampoo), undefined);
});
test('a SKU over 40 characters, or one that is already someone’s listing, is refused', { skip }, async () => {
  const pub = sku => post('publish', { asin: P.shampoo, price: 34, sku });
  assert.match((await pub('FBM-' + 'A'.repeat(37))).body.error, /41 characters/);
  live['FBM-MINE'] = { asin: P.cond, price: 50, qty: 0 };
  assert.match((await pub('fbm-mine')).body.error, /already have a listing/);
  assert.match((await post('check', { asin: P.shampoo, sku: 'FBM-MINE' })).body.skuError, /already have/);
  assert.strictEqual(live['FBM-MINE'].price, 50); delete live['FBM-MINE'];
  assert.strictEqual(writes.length, 0);
});
test('sent together, two alike get different SKUs before either is saved', { skip }, async () => {
  const r = await post('check', { asin: P.shampoo, avoid: [K.shampoo] });
  assert.strictEqual(r.body.sku, K.shampoo + '-2'); assert.strictEqual(r.body.skuError, null);
});
test('publish: own SKU, FBA price, Migrated Template; twice is one listing; the FBA listing is untouched', { skip }, async () => {
  const [a, b] = await Promise.all([post('publish', { asin: P.shampoo, price: 34, maxQty: 10, shipCost: 7 }), post('publish', { asin: P.shampoo, price: 34, maxQty: 10, shipCost: 7 })]);
  assert.deepStrictEqual([a.status, b.status].sort(), [200, 400]);
  assert.deepStrictEqual(live[K.shampoo], { asin: P.shampoo, price: 34, qty: 10, tpl: 'mt-1' });
  assert.strictEqual(writes.length, 1);
  assert.deepStrictEqual((await q('SELECT sku, fnsku FROM inv_products WHERE asin=$1', [P.shampoo])).rows[0], { sku: 'SKU-SH', fnsku: 'X00TEST001' });
  let m = (await app.call('GET', '/api/fbm/marks')).body.listings[P.shampoo];
  assert.strictEqual(m.state, 'waiting');                                         // not "live" until Amazon shows it
  await sync(P.shampoo);
  m = (await app.call('GET', '/api/fbm/marks')).body.listings[P.shampoo];
  assert.deepStrictEqual(m, { state: 'live', text: 'Live', qty: 10 });            // no price for staff
});
test('quantity follows free stock, and a duo shares the bottles', { skip }, async () => {
  assert.strictEqual((await post('publish', { asin: P.duo, price: 34 })).status, 200);
  await q('UPDATE inv_stock SET onhand=8 WHERE asin=$1', [P.shampoo]);
  await sync(P.duo);
  assert.strictEqual(live[K.shampoo].qty + live[K.duo].qty, 8);
  await q("INSERT INTO inv_fbm_holds(order_id,sku,asin,product_asin,qty,unit_price,ordered_at) VALUES('X-1',$1,$2,$2,4,34,now())", [K.shampoo, P.shampoo]);
  await sync(P.duo);
  assert.strictEqual(live[K.shampoo].qty + live[K.duo].qty, 4);
  await q('INSERT INTO inv_prepped(asin,qty) VALUES($1,4)', [P.shampoo]);         // prepped for FBA is never free
  await sync(P.duo);
  assert.strictEqual(live[K.shampoo].qty + live[K.duo].qty, 0);
  assert.strictEqual((await app.call('GET', '/api/fbm/marks')).body.listings[P.shampoo].state, 'out');
  await q('DELETE FROM inv_prepped'); await q('UPDATE inv_stock SET onhand=240 WHERE asin=$1', [P.shampoo]);
});
test('quantity goes down but never up while orders can’t be read', { skip }, async () => {
  await sync(P.shampoo); const was = live[K.shampoo].qty; assert.strictEqual(was, 10);
  await q("UPDATE inv_cache SET data=jsonb_set(data,'{at}',to_jsonb('2020-01-01T00:00:00Z'::text)) WHERE cache_key='fbm_poll'");
  ordersDown = true;
  await post('update', { asin: P.shampoo, maxQty: 20, shipCost: 7 }); assert.strictEqual(live[K.shampoo].qty, 10);
  await post('update', { asin: P.shampoo, maxQty: 5, shipCost: 7 }); assert.strictEqual(live[K.shampoo].qty, 5);
  ordersDown = false; await sync(P.shampoo);
});
// 12/31, when the check went from every 5 minutes to hourly: 4 sell, Amazon drops
// its own count to 6, then stock here falls to 9. Sending 9 would sell 3 again.
test('orders not read for an hour are read before a quantity changes', { skip }, async () => {
  await post('update', { asin: P.shampoo, maxQty: 10, shipCost: 7 }); await sync(P.shampoo); assert.strictEqual(live[K.shampoo].qty, 10);
  const old = new Date(Date.now() - 55 * 60000).toISOString();
  await q("UPDATE inv_cache SET data=$1 WHERE cache_key='fbm_poll'", [JSON.stringify({ v: 2, at: old, cursor: old, startedAt: old, wideAt: old })]);
  orders = [{ orderId: 'NEW-1', createdTime: new Date(Date.now() - 20 * 60000).toISOString(), fulfillment: { fulfillmentStatus: 'UNSHIPPED', fulfilledBy: 'MERCHANT' }, orderItems: [{ quantityOrdered: 4, product: { sellerSku: K.shampoo, asin: P.shampoo } }] }];
  live[K.shampoo].qty = 6;
  await q('UPDATE inv_stock SET onhand=9 WHERE asin=$1', [P.shampoo]);
  await post('update', { asin: P.shampoo, maxQty: 10, shipCost: 7 });
  assert.strictEqual((await q("SELECT qty FROM inv_fbm_holds WHERE order_id='NEW-1' AND state='held'")).rows[0].qty, 4);
  assert.ok(live[K.shampoo].qty + (live[K.duo] ? live[K.duo].qty : 0) <= 5, 'units already sold went back up for sale');
  orders = []; await q("DELETE FROM inv_fbm_holds WHERE order_id='NEW-1'"); await q('UPDATE inv_stock SET onhand=240 WHERE asin=$1', [P.shampoo]);
  await sync(P.shampoo);
});
test('price follows FBA, the night drop down and back up; a price changed in Seller Central goes back', { skip }, async () => {
  const fbm = () => live[K.shampoo].price;
  live['SKU-SH'].price = 36; await sync(P.shampoo); assert.strictEqual(fbm(), 36);
  await q("INSERT INTO inv_reprice(cycle,sku,asin,original_price,drop_price,outcome,restore_status,dropped_at) VALUES('n','SKU-SH',$1,36,35,'dropped','pending',now())", [P.shampoo]);
  live['SKU-SH'].price = 35;
  const soon = () => post('update', { asin: P.shampoo, maxQty: 10, shipCost: 7 });   // no clock wound back: the repricer's change alone must be enough
  await soon(); assert.strictEqual(fbm(), 35);
  await q("UPDATE inv_reprice SET restore_status='restored', updated_at=now()"); await soon(); assert.strictEqual(fbm(), 36);
  live['SKU-SH'].price = 36; live[K.shampoo].price = 20;
  await q("UPDATE inv_fbm_listings SET sent_at=now()-interval '1 hour'"); await sync(P.shampoo); assert.strictEqual(fbm(), 36);
  const saved = live['SKU-SH']; delete live['SKU-SH']; await sync(P.shampoo);      // FBA price unknown: left alone and said
  assert.strictEqual(fbm(), 36); assert.match((await row(P.shampoo)).error, /FBA price/);
  live['SKU-SH'] = saved; await sync(P.shampoo); assert.strictEqual((await row(P.shampoo)).error, null);
});
test('pause all goes to 0, and is not called paused when Amazon refuses', { skip }, async () => {
  down = true;
  assert.ok((await post('pause-all', { paused: true })).body.stillUp > 0);
  down = false; await q('UPDATE inv_fbm_listings SET retry_at=NULL');
  const r = await post('pause-all', { paused: true });
  assert.strictEqual(r.body.stillUp, 0);
  assert.deepStrictEqual([live[K.shampoo].qty, live[K.duo].qty], [0, 0]);
  await ordersReadNow(); await post('pause-all', { paused: false }); await sync(P.shampoo);
  assert.ok(live[K.shampoo].qty > 0);
  await post('pause', { asin: P.shampoo, paused: true }); await sync(P.duo);
  assert.strictEqual(live[K.shampoo].qty, 0); assert.ok(live[K.duo].qty > 0);
});
test('Admin → FBM: each ASIN with today, 7 and 30 days; cancelled orders are not sales', { skip }, async () => {
  const S = K.shampoo;
  await q(`INSERT INTO inv_fbm_holds(order_id,sku,asin,product_asin,qty,state,unit_price,ordered_at) VALUES('X-2',$1,$2,$2,1,'shipped',34,now()-interval '3 days'),('X-3',$1,$2,$2,2,'shipped',34,now()-interval '20 days'),
    ('X-4',$1,$2,$2,9,'cancelled',34,now()),('X-5',$1,$2,$2,7,'shipped',34,now()-interval '45 days'),('X-6','OLD-FBM',$3,$3,1,'shipped',20,now()-interval '2 days')`, [S, P.shampoo, P.spray]);
  const d = (await app.call('GET', '/api/fbm/listings', { who: 'owner' })).body, r = d.listings.find(x => x.asin === P.shampoo);
  assert.deepStrictEqual([r.d1, r.d7, r.d30, r.d1_usd, r.d30_usd, r.to_ship, r.state], [4, 5, 7, 136, 238, 4, 'paused']);
  assert.strictEqual(r.profit, Math.round((36 - 36 * 0.15 - 12.5 - 7) * 100) / 100);
  assert.deepStrictEqual(d.others.map(o => [o.sku, o.d30]), [['OLD-FBM', 1]]);
});
test('an answer lost on the way is not called failed or live', { skip }, async () => {
  drop = true; const r = await post('publish', { asin: P.extra, price: 34 });
  assert.strictEqual(r.status, 400); assert.match(r.body.error, /No free stock/);  // nothing on the shelf
  await q('UPDATE inv_stock SET onhand=12 WHERE asin=$1', [P.extra]);
  const u = await post('publish', { asin: P.extra, price: 34 }); drop = false;
  assert.strictEqual(u.body.unsure, true, u.text); assert.strictEqual((await app.call('GET', '/api/fbm/marks')).body.listings[P.extra].state, 'problem');
});
test('a second FBM listing of the same product is refused; remove takes only ours down', { skip }, async () => {
  live['MY-OWN'] = { asin: P.cond, price: 34, qty: 3 };
  const r = await post('publish', { asin: P.cond, price: 34 }); assert.strictEqual(r.status, 400); assert.match(r.body.error, /MY-OWN/);
  assert.strictEqual((await post('remove', { asin: P.shampoo })).status, 200);
  assert.ok(!live[K.shampoo] && live['SKU-SH'] && live['MY-OWN']);
  assert.ok(writes.every(w => w.sku.startsWith('FBM-')), 'only FBM SKUs were ever written');
});
