// AUTH_DISABLED=true opens the warehouse without a password and nothing else:
// every owner route must still refuse a caller with no password, the staff
// password or a made-up device key.
const test = require('node:test');
const assert = require('node:assert');
const { start, skip, P } = require('./_app');
const contract = require('../fixtures/route-contract.json').map(l => { const [method, path, gate] = l.split(' '); return { method, path, gate }; });
const fill = p => p.replace(/:[A-Za-z]+/g, 'x1');
let app;
test.before(async () => { if (!skip) app = await start({ env: { AUTH_DISABLED: 'true' } }); });
test.after(async () => { if (app) await app.stop(); });

test('warehouse routes work with no password, including one that moves stock', { skip }, async () => {
  assert.deepStrictEqual((await app.get('/api/auth-status', { who: 'none' })).body, { disabled: true });
  for (const r of contract.filter(r => r.gate === 'staff' && r.method === 'GET')) {
    const got = await app.get(fill(r.path), { who: 'none' });
    // /api/cache/:key is staff only for the keys the floor needs, else owner
    if (r.path === '/api/cache/:key') { assert.strictEqual(got.status, 403); continue; }
    assert.ok(got.status !== 401 && got.status !== 403 && got.status < 500, `${r.path} answered ${got.status}`);
  }
  const onhand = async () => (await app.pool.query('SELECT onhand FROM inv_stock WHERE asin=$1', [P.spray])).rows[0].onhand;
  const before = await onhand();
  assert.strictEqual((await app.post('/api/receive', { asin: P.spray, qty: 3 }, { who: 'none' })).status, 200);
  assert.strictEqual(await onhand(), before + 3);
});
test('every owner route still refuses no password, the staff password and a fake key', { skip }, async () => {
  const owner = contract.filter(r => r.gate === 'owner');
  assert.ok(owner.length > 100);
  for (const r of owner) {
    for (const who of ['none', 'staff']) assert.strictEqual((await app.call(r.method, fill(r.path), { who })).status, 403, `${r.method} ${r.path} (${who})`);
    const f = await fetch(app.base + fill(r.path), { method: r.method, headers: { 'Content-Type': 'application/json', 'x-owner-password': 'ot_madeup' }, body: r.method === 'GET' ? undefined : '{}' });
    assert.strictEqual(f.status, 403, `${r.method} ${r.path} (fake key)`);
  }
  assert.notStrictEqual((await app.post('/api/owner-login', { password: 'app-pw' }, { who: 'none' })).status, 200);
});
test('the owner password still opens owner routes', { skip }, async () => {
  assert.strictEqual((await app.get('/api/stock-costs', { who: 'owner' })).status, 200);
});
