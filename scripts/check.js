// Runs every check that can run here and prints one line each, plus only the
// failures (whole logs are long, and assistants pay to read them).
//   -- --browser      the browser tests too
//   -- --require-all  everything must run; a skipped test is a failure (for CI)
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const list = dir => fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.test.js')).map(f => dir + '/' + f);
const suite = dir => ['--test', '--test-reporter=tap', '--test-concurrency=1', ...list(dir)];
const count = (out, k) => { const m = out.match(new RegExp('^# ' + k + ' (\\d+)', 'm')); return m ? Number(m[1]) : null; };

// Why a finished subprocess is a failure, or null. Only a clean exit with the
// expected totals passes: a killed or never-started process has status null.
function problem(r, { tests = false, requireAll = false } = {}) {
  if (r.error) return r.error.code === 'ETIMEDOUT' ? 'timed out' : 'could not run: ' + r.error.message;
  if (r.signal) return 'stopped by ' + r.signal;
  if (r.status !== 0) return 'exit code ' + r.status;
  if (!tests) return null;
  const n = k => count(String(r.stdout || ''), k);
  if (['pass', 'fail', 'cancelled', 'skipped'].some(k => n(k) === null)) return 'no test totals were printed';
  if (n('fail') || n('cancelled')) return `${n('fail')} failed, ${n('cancelled')} cancelled`;
  if (requireAll && (n('skipped') || n('todo'))) return `${n('skipped')} skipped, but every test is required here`;
  if (!n('pass') && (requireAll || !n('skipped'))) return 'no test ran';
  return null;
}

function failures(out) {
  const L = out.split('\n'), fails = L.map((l, i) => (/^\s*not ok/.test(l) ? i : -1)).filter(i => i >= 0).slice(0, 8);
  // the same error behind many tests (no database, say) is shown once
  const seen = new Map();
  for (const i of fails) {
    const d = L.slice(i + 1, i + 24).filter((l, j, a) => (/error:|expected:|actual:|\.js:\d+/.test(l) || /error: \|-/.test(a[j - 1] || '')) && !/location:/.test(l)).slice(0, 6).join('\n'), k = (d.match(/error:[^]*?\n.*/) || [d])[0];
    if (seen.has(k)) seen.get(k).n++; else seen.set(k, { t: L[i].trim(), d, n: 0 });
  }
  return (seen.size ? [...seen.values()].map(x => x.t + (x.n ? ` (+${x.n} more with this error)` : '') + '\n' + x.d).join('\n') : L.slice(-15).join('\n')).slice(0, 2000);
}

function main(argv) {
  const requireAll = argv.includes('--require-all'), db = process.env.TEST_DATABASE_URL;
  const steps = [['syntax', ['scripts/check-syntax.js'], false], ['unit', suite('test'), true]];
  if (db || requireAll) steps.push(['routes', suite('test/routes'), true]);
  if (requireAll || (db && argv.includes('--browser'))) steps.push(['browser', suite('test/browser'), true]);
  let bad = 0;
  for (const [name, args, tests] of steps) {
    const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 15 * 60 * 1000, env: { ...process.env, ...(requireAll ? { REQUIRE_ALL_TESTS: '1' } : {}) } });
    const out = String(r.stdout || '') + String(r.stderr || ''), why = problem(r, { tests, requireAll });
    const totals = tests && count(out, 'pass') !== null ? `: ${count(out, 'pass')} passed, ${count(out, 'fail')} failed, ${count(out, 'skipped')} skipped` : '';
    console.log(`${why ? 'FAIL' : 'ok  '} ${name}${totals}${why ? ' (' + why + ')' : ''}`);
    if (why) { bad = 1; console.log(failures(out)); }
  }
  if (!db && !requireAll) console.log('not run: routes, browser (TEST_DATABASE_URL is not set)');
  return bad;
}
module.exports = { problem };
if (require.main === module) process.exit(main(process.argv.slice(2)));
