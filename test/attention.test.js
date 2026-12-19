const test = require('node:test');
const assert = require('node:assert');
const A = require('../lib/attention');

test('nothing wrong shows nothing', () => {
  assert.deepStrictEqual(A.build({}, { owner: true }), []);
  assert.deepStrictEqual(A.build({ invoices: { unlinkedLines: 0 }, fnsku: { conflicts: 0, blank: 0 }, claims: { ready: 0 }, status: [{ key: 'db', state: 'good' }, { key: 'x', state: 'warn' }] }, { owner: true }), []);
});

test('an invoice line read today is not an exception yet; a week old is a red one', () => {
  const inv = d => ({ invoices: { unlinkedLines: 3, unlinkedInvoices: 2, oldestUnlinkedDays: d } });
  assert.deepStrictEqual(A.build(inv(0)), []);
  assert.strictEqual(A.build(inv(3))[0].level, 'warn');
  const b = A.build(inv(9))[0];
  assert.deepStrictEqual([b.key, b.level, b.go.tab], ['unlinked', 'bad', 'reconcile']);
  assert.match(b.title, /^3 invoice lines not linked/);
});

test('the floor never sees the owner\'s items; the owner sees both, broken first', () => {
  const x = { invoices: { heldInvoices: 1, heldLines: 4, oldestHeldDays: 20 }, fnsku: { conflicts: 1, blank: 2 },
    claims: { soon: 2, soonValue: 461.6, ready: 4, readyValue: 490.9, followUp: 1 }, missingCosts: { count: 3, sales: 1200 }, freight: { count: 2, oldestDays: 40 },
    status: [{ key: 'amazon', label: 'Amazon connection', state: 'bad', detail: 'Amazon refused the login', fix: 'Re-authorize' }] };
  const floor = A.build(x);
  assert.deepStrictEqual(floor.map(i => i.key), ['fnsku-pick', 'held', 'fnsku-blank']);
  assert.ok(floor.every(i => !i.owner));
  const own = A.build(x, { owner: true });
  assert.deepStrictEqual(own.map(i => i.key), ['fnsku-pick', 'claims-soon', 'status-amazon', 'held', 'fnsku-blank', 'claims-follow', 'costs', 'freight']);
  assert.match(own.find(i => i.key === 'claims-soon').title, /2 reimbursement cases due within 14 days \(\$462\)/);
  assert.match(own.find(i => i.key === 'costs').title, /3 sold products with no cost \(\$1,200 of sales\)/);
});

test('claims: a small ready amount is not worth a line; a real one is', () => {
  assert.deepStrictEqual(A.build({ claims: { ready: 1, readyValue: 12 } }, { owner: true }), []);
  assert.strictEqual(A.build({ claims: { ready: 2, readyValue: 300 } }, { owner: true })[0].key, 'claims-ready');
});
