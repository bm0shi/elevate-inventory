// docs/file-map.md and docs/api-routes.md are written from the code. When one
// is stale, or a route appeared, vanished or changed its login gate, this
// says so. Fix: npm run map   (new or changed route: npm run map -- --contract)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { routes, OUT, ROOT } = require('../scripts/repo-map');

test('the file map and route list match the code', () => {
  for (const [f, make] of Object.entries(OUT)) assert.ok(fs.readFileSync(path.join(ROOT, f), 'utf8') === make(), f + ' is stale: run npm run map');
});
test('no route was lost, added or re-gated by accident', () => {
  const now = routes().map(r => `${r.method} ${r.path} ${r.gate}`).sort();
  assert.deepStrictEqual(now, require('./fixtures/route-contract.json'));
});
