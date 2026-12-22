// Runs every check that can run here and prints one line each, plus only the
// failures (whole logs are long, and assistants pay to read them).
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const db = process.env.TEST_DATABASE_URL;
const list = dir => fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.test.js')).map(f => dir + '/' + f);
const tap = ['--test', '--test-reporter=tap', '--test-concurrency=1'];
const steps = [['syntax', ['scripts/check-syntax.js']], ['unit', ['--test', '--test-reporter=tap', ...list('test')]]];
if (db) steps.push(['routes', [...tap, ...list('test/routes')]]);
if (db && process.argv.includes('--browser')) steps.push(['browser', [...tap, ...list('test/browser')]]);
let bad = 0;
for (const [name, args] of steps) {
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  const out = r.stdout + r.stderr, n = k => (out.match(new RegExp('^# ' + k + ' (\\d+)', 'm')) || [])[1];
  console.log(`${r.status ? 'FAIL' : 'ok  '} ${name}${n('pass') ? `: ${n('pass')} passed, ${n('fail')} failed, ${n('skipped')} skipped` : ''}`);
  if (!r.status) continue;
  bad = 1;
  const L = out.split('\n'), fails = L.map((l, i) => (/^\s*not ok/.test(l) ? i : -1)).filter(i => i >= 0).slice(0, 8);
  // the same error behind many tests (no database, say) is shown once
  const seen = new Map();
  for (const i of fails) {
    const d = L.slice(i + 1, i + 24).filter((l, j, a) => (/error:|expected:|actual:|\.js:\d+/.test(l) || /error: \|-/.test(a[j - 1] || '')) && !/location:/.test(l)).slice(0, 6).join('\n'), k = (d.match(/error:[^]*?\n.*/) || [d])[0];
    if (seen.has(k)) seen.get(k).n++; else seen.set(k, { t: L[i].trim(), d, n: 0 });
  }
  console.log((seen.size ? [...seen.values()].map(x => x.t + (x.n ? ` (+${x.n} more with this error)` : '') + '\n' + x.d).join('\n') : L.slice(0, 12).join('\n')).slice(0, 2000));
}
if (!db) console.log('skip routes, browser: TEST_DATABASE_URL is not set');
process.exit(bad);
