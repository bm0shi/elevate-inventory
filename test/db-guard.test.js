// The guard in front of the test wipe refuses anything not plainly a throwaway.
const test = require('node:test');
const assert = require('node:assert');
const { refusal, wipe, STAMP } = require('./routes/_db-guard');
const ok = { host: 'localhost', name: 'elevate_test', stamp: STAMP, allow: ['elevate_test'] };

test('only a local, named, allowed and stamped database may be wiped', () => {
  assert.strictEqual(refusal(ok), null);
  for (const [what, x] of Object.entries({
    'a remote server': { host: 'db.railway.internal' }, 'no host': { host: undefined }, 'a socket': { host: '/var/run/postgresql' },
    'a production name': { name: 'railway', allow: ['railway'] }, 'test in the middle': { name: 'latest_orders', allow: ['latest_orders'] },
    'nothing allowed': { allow: [] }, 'another name allowed': { allow: ['elevate_a_test'] }, 'allow list missing': { allow: undefined },
    'no stamp': { stamp: null }, 'a different comment': { stamp: 'default administrative connection database' } }))
    assert.ok(refusal({ ...ok, ...x }), what + ' was accepted');
});
test('with no connection string, nothing is wiped', async () => { await assert.rejects(wipe(''), /REFUSED/); });
