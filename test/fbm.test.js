const test = require('node:test');
const assert = require('node:assert');
const { planTake, takenText, orderLines } = require('../lib/fbm');

test('FBM: free shelf stock first, then pre-labeled, Pending Prep, Prepped & Ready (owner 11/4)', () => {
  const p = planTake(10, { free: 2, prelabel: 3, pending: [{ id: 7, qty: 1 }, { id: 8, qty: 2 }], ready: 5 });
  assert.deepStrictEqual(p, { free: 2, prelabel: 3, pending: [{ id: 7, take: 1 }, { id: 8, take: 2 }], ready: 2, short: 0, taken: 10 });
  assert.strictEqual(takenText(p), '2 from the shelf, 3 pre-labeled, 3 from Pending Prep, 2 from Prepped & Ready');
});

test('FBM: enough on the shelf leaves everything set aside alone', () => {
  const p = planTake(2, { free: 5, prelabel: 3, pending: [{ id: 1, qty: 4 }], ready: 9 });
  assert.deepStrictEqual(p, { free: 2, prelabel: 0, pending: [], ready: 0, short: 0, taken: 2 });
});

test('FBM: what isn\'t anywhere is reported short, never taken below zero', () => {
  const p = planTake(4, { free: 0, prelabel: 1, pending: [], ready: 0 });
  assert.strictEqual(p.taken, 1); assert.strictEqual(p.short, 3);
  assert.deepStrictEqual(planTake(3, { free: -2, prelabel: null, pending: [], ready: undefined }), { free: 0, prelabel: 0, pending: [], ready: 0, short: 3, taken: 0 });
});

test('FBM: Orders API orders become one line per order and SKU, with what to do with it (owner 12/23)', () => {
  const o = (st, items, by = 'MERCHANT') => ({ orderId: 'A', createdTime: '2026-12-23T10:00:00Z', fulfillment: { fulfillmentStatus: st, fulfilledBy: by, shipByWindow: { latestDateTime: '2026-12-25T07:59:59Z' } },
    orderItems: items.map(([q, sent, left]) => ({ quantityOrdered: q, product: { asin: 'B1', sellerSku: 'S1' }, fulfillment: { quantityFulfilled: sent, quantityUnfulfilled: left } })) });
  const f = (...a) => orderLines([o(...a)]).map(l => [l.state, l.qty]);
  assert.deepStrictEqual(f('UNSHIPPED', [[1, 0, 1], [2, 0, 2]]), [['open', 3]]);        // the same SKU twice is one line
  assert.deepStrictEqual(f('PENDING', [[1, undefined, undefined]]), [['open', 1]]);
  assert.deepStrictEqual(f('PARTIALLY_SHIPPED', [[3, 1, 2]]), [['open', 3]]);            // held until all of it left
  assert.deepStrictEqual(f('SHIPPED', [[3, 2, 0]]), [['shipped', 2]]);                   // one of the three was cancelled
  assert.deepStrictEqual(f('CANCELLED', [[1, 0, 0]]), [['cancelled', 1]]);
  assert.deepStrictEqual(f('UNSHIPPED', [[1, 0, 1]], 'AMAZON'), []);
  assert.strictEqual(orderLines([o('UNSHIPPED', [[1, 0, 1]])])[0].shipBy, '2026-12-25T07:59:59Z');
});
