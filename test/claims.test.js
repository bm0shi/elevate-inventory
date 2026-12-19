const test = require('node:test');
const assert = require('node:assert');
const C = require('../lib/claims');

const DAY = 86400000, NOW = Date.UTC(2026, 9, 12);
const iso = d => new Date(NOW - d * DAY).toISOString();

test('reimbursements report: rows parsed, a repeated row counted once', () => {
  const h = 'approval-date\treimbursement-id\tcase-id\tamazon-order-id\treason\tsku\tfnsku\tasin\tproduct-name\tcondition\tcurrency-unit\tamount-per-unit\tamount-total\tquantity-reimbursed-cash\tquantity-reimbursed-inventory\tquantity-reimbursed-total';
  const row = '2026-09-01T10:00:00+00:00\t1234\t\t\tLost_Inbound\tSKU-A\tX001\tB001\tShampoo\tSellable\tUSD\t9.50\t19.00\t2\t0\t2';
  const r = C.parseReimbursements([h + '\n' + row + '\n' + row]);
  assert.strictEqual(r.length, 1);
  assert.deepStrictEqual([r[0].reason, r[0].sku, r[0].qty, r[0].perUnit, r[0].total], ['Lost_Inbound', 'SKU-A', 2, 9.5, 19]);
});

test('refund orders: item refunds only, by order and SKU', () => {
  const p = { FinancialEvents: { RefundEventList: [
    { AmazonOrderId: '111-1', PostedDate: iso(60), ShipmentItemAdjustmentList: [
      { SellerSKU: 'SKU-A', QuantityShipped: 1, ItemChargeAdjustmentList: [{ ChargeType: 'Principal', ChargeAmount: { CurrencyAmount: -21 } }, { ChargeType: 'Tax', ChargeAmount: { CurrencyAmount: -1.5 } }] }] },
    { AmazonOrderId: '111-2', PostedDate: iso(60), ShipmentItemAdjustmentList: [
      { SellerSKU: 'SKU-A', ItemChargeAdjustmentList: [{ ChargeType: 'ShippingCharge', ChargeAmount: { CurrencyAmount: -5 } }] }] },
  ] } };
  const r = C.refundOrders([p]);
  assert.strictEqual(r.length, 1);
  assert.deepStrictEqual([r[0].order, r[0].sku, r[0].qty, r[0].amount], ['111-1', 'SKU-A', 1, -21]);
});

test('inbound: a closed shipment short 5 is owed 5; what Amazon paid for the SKU later comes off', () => {
  const recon = [
    { shipment_id: 'FBA1', sku: 'SKU-A', shipped: 100, received: 95, closed: true, done_at: iso(20), created_at: iso(40) },
    { shipment_id: 'FBA2', sku: 'SKU-A', shipped: 50, received: 48, closed: true, done_at: iso(10), created_at: iso(25) },
    { shipment_id: 'FBA3', sku: 'SKU-B', shipped: 10, received: 4, closed: false, done_at: iso(10) },   // still receiving
    { shipment_id: 'FBA4', sku: 'SKU-B', shipped: 10, received: 9, closed: true, done_at: iso(2) },     // too fresh
  ];
  const reimb = [{ reason: 'Lost_Inbound', sku: 'SKU-A', qty: 3, ts: NOW - 5 * DAY }];
  const r = C.inboundClaims(recon, reimb, { now: NOW });
  assert.deepStrictEqual(r.map(x => [x.shipment_id, x.missing, x.reimbursed, x.owed]), [['FBA1', 5, 3, 2], ['FBA2', 2, 0, 2]]);
});

test('inbound: a payment from before the shipment existed is not counted against it', () => {
  const recon = [{ shipment_id: 'FBA9', sku: 'S', shipped: 10, received: 8, closed: true, done_at: iso(20), created_at: iso(30) }];
  const r = C.inboundClaims(recon, [{ reason: 'Lost_Inbound', sku: 'S', qty: 2, ts: NOW - 100 * DAY }], { now: NOW });
  assert.strictEqual(r[0].owed, 2);
});

test('refund: no return after 45 days is owed; a return or a reimbursement clears it; too recent waits', () => {
  const refunds = [
    { order: 'A', sku: 'S', qty: 1, ts: NOW - 60 * DAY, amount: -20 },
    { order: 'B', sku: 'S', qty: 1, ts: NOW - 60 * DAY, amount: -20 },
    { order: 'C', sku: 'S', qty: 1, ts: NOW - 60 * DAY, amount: -20 },
    { order: 'D', sku: 'S', qty: 1, ts: NOW - 10 * DAY, amount: -20 },
  ];
  const returns = [{ order: 'B', sku: 'S', qty: 1 }];
  const reimb = [{ order: 'C', reason: 'CustomerReturn', qty: 1 }];
  const r = C.refundClaims(refunds, returns, reimb, { now: NOW });
  assert.deepStrictEqual(r.map(x => [x.order, x.owed]), [['A', 1]]);
});

test('value: past reimbursements for the SKU first, else the unit cost', () => {
  assert.strictEqual(C.unitValue('S', [{ sku: 'S', qty: 1, perUnit: 8 }, { sku: 'S', qty: 2, perUnit: 10 }], 6).value, 9);
  assert.strictEqual(C.unitValue('S', [], 6).value, 6);
  assert.strictEqual(C.unitValue('S', [], null).value, null);
});

test('case text: names the shipment, SKU, counts and the invoice as proof', () => {
  const t = C.caseText({ type: 'inbound', shipment_id: 'FBA1', sku: 'SKU-A', fnsku: 'X001', asin: 'B001', shipped: 100, received: 95, missing: 5, reimbursed: 0, owed: 5 },
    { order_number: '262023702', invoice_date: '9/25/26', qty: 120 });
  assert.match(t, /FBA1/); assert.match(t, /Shipped: 100\s+Received: 95\s+Missing: 5/); assert.match(t, /invoice #262023702/);
  assert.match(C.caseText({ type: 'refund', order: '111-1', sku: 'S', refunded: 1, returned: 0, owed: 1, since: NOW }), /nothing came back/);
});

test('groups: one case per shipment and per order; status and totals add up; one-claim groups keep their text', () => {
  const claims = [
    { type: 'inbound', key: 'in:FBA1:A', shipment_id: 'FBA1', sku: 'A', shipped: 10, received: 8, missing: 2, owed: 2, value: 20, status: 'open', since: 5 },
    { type: 'inbound', key: 'in:FBA1:B', shipment_id: 'FBA1', sku: 'B', shipped: 5, received: 4, missing: 1, reimbursed: 0, owed: 1, value: 9, status: 'filed', caseId: '123', since: 5 },
    { type: 'refund', key: 'rf:111:A', order: '111', sku: 'A', refunded: 1, returned: 0, owed: 1, value: 10, status: 'open', since: 1 },
  ];
  const g = C.groupClaims(claims, { });
  assert.strictEqual(g.length, 2);
  const s = g.find(x => x.gkey === 'in:FBA1');
  assert.deepStrictEqual([s.owed, s.value, s.status, s.caseId, s.keys.length], [3, 29, 'open', '123', 2]);
  assert.match(s.text, /missing for 2 products/); assert.match(s.text, /Total: 3 units/);
  const r = g.find(x => x.gkey === 'rf:111');
  assert.strictEqual(r.text, C.caseText(claims[2], null));
});

// ---- which claim first (owner 12/19) ----
test('assess: a bigger, surer claim nearer its deadline ranks first; a late one last', () => {
  const W = { inboundDays: 60, refundFromDays: 45, refundToDays: 105 };
  const inb = (value, ageD, extra) => ({ type: 'inbound', shipped: 100, received: 95, missing: 5, owed: 5, reimbursed: 0, value, proof: { order_number: '1' }, since: NOW - ageD * DAY, ...extra });
  const fresh = C.assess(inb(100, 10), { now: NOW, windows: W });
  const mid = C.assess(inb(100, 30), { now: NOW, windows: W });
  const due = C.assess(inb(100, 55), { now: NOW, windows: W });
  const late = C.assess(inb(100, 90), { now: NOW, windows: W });
  assert.deepStrictEqual([fresh.daysLeft, mid.daysLeft, due.daysLeft, late.daysLeft], [50, 30, 5, -30]);
  assert.ok(fresh.confidence < mid.confidence, 'a count under two weeks old can still move');
  assert.ok(due.priority > mid.priority && mid.priority > fresh.priority, 'nearer the deadline ranks higher');
  assert.ok(late.late && late.readiness === 'late' && late.priority < fresh.priority);
  assert.strictEqual(mid.readiness, 'ready');
  // twice the money, same everything else, ranks first
  assert.ok(C.assess(inb(200, 30), { now: NOW, windows: W }).priority > mid.priority);
});

test('assess: no invoice or no cost means something to look up first; unvalued ranks under valued', () => {
  const c = { type: 'refund', owed: 1, refunded: 1, returned: 0, since: NOW - 60 * DAY, value: null, proof: null };
  const a = C.assess(c, { now: NOW });
  assert.strictEqual(a.readiness, 'needs');
  assert.deepStrictEqual(a.needs, ['no invoice found for proof', 'no cost on file: the value is unknown']);
  assert.ok(a.priority < C.assess({ ...c, value: 5, proof: { order_number: '9' } }, { now: NOW }).priority);
  assert.strictEqual(a.daysLeft, 45);   // default window: 105 days after the refund
});

test('windows: nonsense falls back to the defaults, and the refund window always has a length', () => {
  assert.deepStrictEqual(C.windowsOf(null), C.DEFAULT_WINDOWS);
  assert.deepStrictEqual(C.windowsOf({ inboundDays: 'x', refundFromDays: 60, refundToDays: 30 }), { inboundDays: 60, refundFromDays: 60, refundToDays: 90 });
  assert.strictEqual(C.windowsOf({ inboundDays: 270 }).inboundDays, 270);
});

test('cases: open ones sort by priority, carry the earliest deadline and say what they need', () => {
  const mk = (id, value, ageD, proof) => { const c = { type: 'inbound', key: 'in:' + id + ':S', shipment_id: id, sku: 'S', shipped: 60, received: 50, missing: 10, owed: 10, reimbursed: 0, value, proof, since: NOW - ageD * DAY, status: 'open' };
    c.assess = C.assess(c, { now: NOW }); return c; };
  const g = C.groupClaims([mk('A', 50, 20, { order_number: '1' }), mk('B', 400, 20, { order_number: '1' }), mk('C', 400, 50, null)], {});
  assert.deepStrictEqual(g.map(x => x.shipment_id), ['C', 'B', 'A']);
  assert.deepStrictEqual([g[0].daysLeft, g[0].readiness, g[0].needs], [10, 'needs', ['no invoice found for proof']]);
  assert.strictEqual(g[1].readiness, 'ready');
});

test('case text: shipment dates, the refund amount, and a set proved by its bottles', () => {
  const inb = { type: 'inbound', shipment_id: 'FBA9', sku: 'DUO-1', asin: 'B0DUO', shipped: 24, received: 20, missing: 4, owed: 4, created: Date.UTC(2026, 8, 1), since: Date.UTC(2026, 8, 20) };
  const t = C.caseText(inb, { parts: [{ name: 'Shampoo 33.8 oz', order_number: '262123863', invoice_date: '10/9/26', qty: 120 }, { name: 'Conditioner 33.8 oz', order_number: '262123863', invoice_date: '10/9/26', qty: 120 }] });
  assert.match(t, /Shipment FBA9, created 2026-09-01, receiving finished 2026-09-20, is closed/);
  assert.match(t, /this listing is a set of these items/);
  assert.match(t, /Cosmoprof invoice #262123863 dated 10\/9\/26: 120 units of Shampoo 33\.8 oz/);
  const rf = C.caseText({ type: 'refund', order: '111-2', sku: 'S', asin: 'B0X', refunded: 1, returned: 0, owed: 1, since: Date.UTC(2026, 7, 1), refundAmount: 34 }, { order_number: '77', invoice_date: '7/1/26', qty: 12, supplier: 'AII' });
  assert.match(t.length ? rf : '', /refunded \$34\.00 for 1 unit of SKU S \(ASIN B0X\) on 2026-08-01/);
  assert.match(rf, /AII invoice #77 dated 7\/1\/26 \(12 units of this item\)/);
});

test('case text: a bottle with its own invoice line is not repeated as a set\'s part', () => {
  const items = [
    { type: 'inbound', shipment_id: 'F1', sku: 'DUO', asin: 'B0DUO', shipped: 6, received: 5, missing: 1, owed: 1 },
    { type: 'inbound', shipment_id: 'F1', sku: 'SH', asin: 'B0SH', shipped: 12, received: 10, missing: 2, owed: 2 }];
  const proof = { B0SH: { order_number: '100', qty: 24 }, B0DUO: { parts: [{ asin: 'B0SH', name: 'Shampoo', order_number: '100', qty: 24 }, { asin: 'B0CO', name: 'Conditioner', order_number: '101', qty: 24 }] } };
  const t = C.groupCaseText({ type: 'inbound', shipment_id: 'F1', items, owed: 3 }, proof);
  assert.match(t, /invoice #100: 24 units of SKU SH/);
  assert.doesNotMatch(t, /Shampoo \(part of SKU DUO\)/);
  assert.match(t, /invoice #101: 24 units of Conditioner \(part of SKU DUO\)/);
});
