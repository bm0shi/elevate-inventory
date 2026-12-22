// Every route's login gate, checked on the running server: no password is
// refused, and a staff password is refused on owner routes. The list is
// test/fixtures/route-contract.json (`npm run map -- --contract` rewrites it
// when a route is added on purpose).
const test = require('node:test');
const assert = require('node:assert');
const { start, skip } = require('./_app');
const contract = require('../fixtures/route-contract.json').map(l => { const [method, path, gate] = l.split(' '); return { method, path, gate }; });
const fill = p => p.replace(/:[A-Za-z]+/g, 'x1');
let app;
test.before(async () => { if (!skip) app = await start(); });
test.after(async () => { if (app) await app.stop(); });

test('routes with a login refuse a caller with none', { skip }, async () => {
  for (const r of contract.filter(r => r.gate !== 'open')) {
    const got = await app.call(r.method, fill(r.path), { who: 'none' });
    assert.ok(got.status === (r.gate === 'owner' ? 403 : 401), `${r.method} ${r.path} (${r.gate}) answered ${got.status}`);
  }
});
test('owner routes refuse the staff password', { skip }, async () => {
  for (const r of contract.filter(r => r.gate === 'owner')) {
    const got = await app.call(r.method, fill(r.path), { who: 'staff' });
    assert.strictEqual(got.status, 403, `${r.method} ${r.path}`);
  }
});
test('AUTH_DISABLED never opens an owner route (it is not set here), and login works', { skip }, async () => {
  assert.strictEqual((await app.post('/api/login', { password: 'app-pw' }, { who: 'none' })).status, 200);
  assert.strictEqual((await app.post('/api/login', { password: 'nope' }, { who: 'none' })).status, 401);
  assert.strictEqual((await app.post('/api/owner-login', { password: 'owner-pw' }, { who: 'none' })).status, 200);
  assert.notStrictEqual((await app.post('/api/owner-login', { password: 'app-pw' }, { who: 'none' })).status, 200);
});
test('every read-only route answers without a server error', { skip }, async () => {
  const bad = [];
  for (const r of contract.filter(r => r.method === 'GET')) {
    const got = await app.get(fill(r.path), { who: 'owner' });
    if (got.status >= 500) bad.push(`${r.path} → ${got.status} ${got.text.slice(0, 160)}`);
  }
  assert.deepStrictEqual(bad, []);
});
