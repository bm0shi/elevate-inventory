// The owner screens that live in screens/*.js are fetched only when one is
// opened (index.html needScreen), so a mistake in one would not show until
// the owner opens that screen. These checks run on every push instead.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const files = fs.readdirSync(path.join(root, 'screens')).filter(f => f.endsWith('.js'));
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('every screens/*.js parses as a plain script', () => {
  assert.ok(files.length > 0);
  for (const f of files) assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(root, 'screens', f), 'utf8'), { filename: f }), f);
});

test('the other front-end files parse too', () => {
  for (const f of ['attention-ui.js', 'palette.js', 'tablet.js', 'dash2.js', 'onhand2.js', 'theme3.js'])
    assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(root, f), 'utf8'), { filename: f }), f);
});

test('every screen the page asks for exists, and every screen file is asked for', () => {
  const asked = new Set([...page.matchAll(/(?:needScreen|withScreen)\('([a-z0-9-]+)'/g)].map(m => m[1]));
  assert.ok(asked.size > 0);
  for (const name of asked) assert.ok(files.includes(name + '.js'), 'screens/' + name + '.js is missing');
  for (const f of files) assert.ok(asked.has(f.replace(/\.js$/, '')), f + ' is never loaded');
});

test('the home-screen app saves every screen file (sw.js)', () => {
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  for (const f of files) assert.ok(sw.includes("'/screens/" + f + "'"), f + ' is not in sw.js SHELL');
});

// A screen file's functions are globals, like the page's own. The same name
// declared in both would stop the file from loading ("already declared").
test('no screen file redeclares a let / const of the page or of another screen', () => {
  const decl = src => new Set([...src.matchAll(/^(?:let|const)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]));
  const inline = [...page.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');
  const seen = new Map([...decl(inline)].map(n => [n, 'index.html']));
  for (const f of files) for (const n of decl(fs.readFileSync(path.join(root, 'screens', f), 'utf8'))) {
    assert.ok(!seen.has(n), n + ' is declared in ' + f + ' and in ' + seen.get(n));
    seen.set(n, f);
  }
});
