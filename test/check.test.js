// scripts/check.js passes a suite only on a clean finish. A killed process has
// status null, which once read as success.
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { problem } = require('../scripts/check');
const node = (code, opts) => spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', ...opts });
const tap = (pass, fail, cancelled, skipped) => ({ status: 0, signal: null, stdout: `# pass ${pass}\n# fail ${fail}\n# cancelled ${cancelled}\n# skipped ${skipped}\n# todo 0\n` });

test('failed, killed, timed-out and missing processes are failures', () => {
  assert.strictEqual(problem(node('process.exit(0)')), null);
  assert.match(problem(node('process.exit(3)')), /exit code 3/);
  for (const s of ['SIGTERM', 'SIGKILL', 'SIGINT']) assert.match(problem(node(`process.kill(process.pid,'${s}');setTimeout(()=>{},5000)`)), new RegExp(s));
  assert.match(problem(node('setTimeout(()=>{},9000)', { timeout: 200 })), /timed out/);
  assert.match(problem(spawnSync('/no/such/program')), /could not run/);
});
test('a suite must report its totals, and skips fail where everything is required', () => {
  assert.strictEqual(problem(tap(5, 0, 0, 0), { tests: true, requireAll: true }), null);
  assert.strictEqual(problem(tap(5, 0, 0, 2), { tests: true }), null);
  assert.match(problem(tap(5, 0, 0, 2), { tests: true, requireAll: true }), /skipped/);
  assert.match(problem(tap(5, 0, 1, 0), { tests: true }), /cancelled/);
  assert.match(problem(tap(0, 0, 0, 0), { tests: true }), /no test ran/);
  assert.match(problem({ status: 0, signal: null, stdout: '' }, { tests: true }), /no test totals/);
});
