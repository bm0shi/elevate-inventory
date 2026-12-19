// The route modules server.js mounts (claims.js, research.js, attention.js,
// ...) are only loaded when the server starts, and the route tests don't call
// every one of them. A syntax slip in one would stop the deploy from
// starting, so each is parsed here on every push.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const mounted = [...new Set([...server.matchAll(/require\('\.\/([a-z0-9-]+)'\)\(app\b/g)].map(m => m[1]))];

test('every module server.js mounts exists and parses', () => {
  assert.ok(mounted.includes('claims') && mounted.includes('research') && mounted.includes('attention') && mounted.includes('finance'), mounted.join(', '));
  for (const m of mounted) {
    const src = fs.readFileSync(path.join(root, m + '.js'), 'utf8');
    assert.doesNotThrow(() => new vm.Script('(function (exports, require, module, __filename, __dirname) {' + src + '\n})', { filename: m + '.js' }), m + '.js');
  }
});

test('the moved route modules export a mount function', () => {
  for (const m of ['claims', 'research', 'attention']) assert.strictEqual(typeof require(path.join(root, m + '.js')), 'function', m);
});
