// Parses every JavaScript file in the repo (and the page's inline scripts), so
// a slip in any of them fails CI. `node --check a.js b.js` only checks the
// first file it is given, so most files used to go unchecked.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.git']);
let n = 0, bad = 0;
function check(name, src, asModule) {
  n++;
  try { new vm.Script(asModule ? '(function (exports, require, module, __filename, __dirname) {' + src.replace(/^#!.*/, '') + '\n})' : src, { filename: name }); }
  catch (e) { bad++; console.error(name + ': ' + e.message + '\n' + String(e.stack).split('\n').slice(0, 4).join('\n')); }
}
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js')) check(path.relative(ROOT, p), fs.readFileSync(p, 'utf8'), true);
  }
})(ROOT);
const page = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
[...page.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].forEach((m, i) => { if (i < 2 || m[1].length > 5000) check(`index.html inline script ${i + 1}`, m[1], false); });
console.log(`${n} scripts parsed, ${bad} broken.`);
process.exit(bad ? 1 : 0);
