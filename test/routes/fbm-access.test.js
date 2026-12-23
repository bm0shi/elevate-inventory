// FBM access check against a fake Amazon: the one write is a preview with quantity 0, and the lock holds.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { start, skip } = require('./_app');
let app, fake, puts = [], deny = false;
test.before(async () => {
  if (skip) return;
  fake = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      const u = new URL(req.url, 'http://x'), send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/token') return send(200, { access_token: 't', expires_in: 3600 });
      if (u.pathname === '/sellers/v1/marketplaceParticipations') return send(200, { payload: [{ marketplace: { id: 'ATVPDKIKX0DER' }, storeName: 'Test Store' }] });
      if (u.pathname.startsWith('/listings/')) {
        if (req.method !== 'GET') { puts.push({ method: req.method, mode: u.searchParams.get('mode'), body: JSON.parse(body) }); return deny ? send(403, { errors: [{ message: 'Access denied' }] }) : send(200, { sku: 's', status: 'VALID', submissionId: '1' }); }
        return send(200, { summaries: [{ marketplaceId: 'ATVPDKIKX0DER', asin: 'B0TEST0001', productType: 'SHAMPOO', status: ['BUYABLE'] }], attributes: { purchasable_offer: [{ our_price: [{ schedule: [{ value_with_tax: 34 }] }] }] } });
      }
      if (u.pathname === '/orders/2026-01-01/orders') return send(200, { orders: [] });
      send(404, { errors: [{ message: 'not in the fake' }] });
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const p = fake.address().port;
  app = await start({ env: { SPAPI_BASE_URL: `http://127.0.0.1:${p}`, LWA_TOKEN_URL: `http://localhost:${p}/token`, AMAZON_CLIENT_ID: 'c', AMAZON_CLIENT_SECRET: 's', AMAZON_REFRESH_TOKEN: 'r', SELLER_ID: 'ATESTSELLER' } });
});
test.after(async () => { if (app) await app.stop(); if (fake) { fake.closeAllConnections(); fake.close(); } });
const post = (p, b) => app.call('POST', p, { who: 'owner', body: b || {} });

test('can’t confirm before a check', { skip }, async () => assert.strictEqual((await post('/api/fbm-access/confirm', { sellerId: 'ATESTSELLER' })).status, 400));
test('the check names the account and writes nothing but a preview with quantity 0', { skip }, async () => {
  const r = JSON.parse((await post('/api/fbm-access/check')).text);
  assert.deepStrictEqual(r.check.steps.map(s => [s.key, s.state]), [['store', 'ok'], ['account', 'ok'], ['create', 'ok'], ['orders', 'ok']]);
  assert.strictEqual(r.check.sellerId, 'ATESTSELLER'); assert.strictEqual(r.check.storeName, 'Test Store');
  assert.ok(!('fp' in r.check)); assert.strictEqual(r.lock.state, 'unconfirmed');
  assert.strictEqual(puts.length, 1); assert.strictEqual(puts[0].mode, 'VALIDATION_PREVIEW');
  assert.strictEqual(puts[0].body.attributes.fulfillment_availability[0].quantity, 0);
});
test('only the connected account can be confirmed', { skip }, async () => {
  assert.strictEqual((await post('/api/fbm-access/confirm', { sellerId: 'AOTHER' })).status, 400);
  assert.strictEqual(JSON.parse((await post('/api/fbm-access/confirm', { sellerId: 'ATESTSELLER' })).text).lock.state, 'locked');
});
test('a refusal is shown as No', { skip }, async () => {
  deny = true;
  const r = JSON.parse((await post('/api/fbm-access/check')).text);
  assert.strictEqual(r.check.steps.find(s => s.key === 'create').state, 'no');
});
