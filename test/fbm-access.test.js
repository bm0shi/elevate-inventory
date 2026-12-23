// FBM access check rules (lib/fbm-access.js): the right account, and what Amazon's answers mean.
const test = require('node:test');
const assert = require('node:assert');
const A = require('../lib/fbm-access');
const acc = { sellerId: 'AONE', fp: 'f1' };

test('nothing confirmed: FBM stays blocked', () => assert.strictEqual(A.lockState(null, null, 'f1').state, 'unconfirmed'));
test('locked only with the confirmed account and the checked logins', () => {
  assert.strictEqual(A.lockState(acc, { sellerId: 'AONE', verified: true, fp: 'f1' }, 'f1').state, 'locked');
  assert.strictEqual(A.lockState(acc, { sellerId: 'AONE', verified: true, fp: 'f1' }, 'f2').state, 'changed');
  assert.strictEqual(A.lockState(acc, null, null).state, 'changed');
});
test('logins of another account never pass (owner 12/23, more than one Amazon account)', () => {
  const other = { sellerId: 'ATWO', verified: true, fp: 'f2' };
  assert.deepStrictEqual(A.accountAfterCheck(acc, other), acc);
  assert.strictEqual(A.lockState(acc, other, 'f2').state, 'wrong');
});
test('new logins of the same account keep the lock once checked', () => {
  const c = { sellerId: 'AONE', verified: true, fp: 'f2' };
  assert.strictEqual(A.lockState(A.accountAfterCheck(acc, c), c, 'f2').state, 'locked');
  assert.strictEqual(A.accountAfterCheck(acc, { ...c, verified: false }).fp, 'f1');
});
test('refused is no; busy proves nothing; an INVALID preview still proves access', () => {
  assert.strictEqual(A.judgeError({ response: { status: 403, data: {} } }, 'x').state, 'no');
  assert.strictEqual(A.judgeError({ response: { status: 429 } }, 'x').state, 'unknown');
  assert.strictEqual(A.judgePreview({ status: 'VALID' }).state, 'ok');
  assert.match(A.judgePreview({ status: 'INVALID', issues: [{ severity: 'ERROR', message: 'needs approval' }] }).text, /needs approval/);
  assert.strictEqual(A.judgePreview({}).state, 'unknown');
});
