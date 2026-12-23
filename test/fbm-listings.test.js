// FBM listings rules (lib/fbm-listings.js): no bottle promised twice, price = FBA price, the right shipping template.
const test = require('node:test');
const assert = require('node:assert');
const L = require('../lib/fbm-listings');

const S = { asin: 'S', parts: [{ asin: 'S', per: 1 }] }, D = { asin: 'D', parts: [{ asin: 'S', per: 1 }, { asin: 'C', per: 1 }] }, P2 = { asin: 'P', parts: [{ asin: 'S', per: 2 }] };
test('2 of each bottle are held back, also inside a duo', () => {
  assert.deepStrictEqual(L.allocate([S], { S: 10 }), { S: 8 });
  assert.deepStrictEqual(L.allocate([D], { S: 10, C: 5 }), { D: 3 });
  assert.deepStrictEqual(L.allocate([S], { S: 2 }), { S: 0 });
  assert.deepStrictEqual(L.allocate([S], {}), { S: 0 });
});
test('a single, its duo and its pack never add up to more bottles than are free', () => {
  for (let s = 0; s < 40; s++) for (const c of [0, 3, 50]) {
    const q = L.allocate([S, D, P2], { S: s, C: c }), used = q.S + q.D + 2 * q.P;
    assert.ok(used <= Math.max(0, s - 2), JSON.stringify({ s, c, q })); assert.ok(q.D <= Math.max(0, c - 2));
  }
  const q = L.allocate([S, D], { S: 22, C: 100 });
  assert.deepStrictEqual(q, { S: 10, D: 10 });                          // shared, not all to one
  assert.deepStrictEqual(L.allocate([{ ...S, max: 3 }, D], { S: 22, C: 100 }), { S: 3, D: 17 });
});
test('the price is the FBA price, and stays there during and just after the night drop (owner 12/23: MAP)', () => {
  const row = (st, o = 34, d = 33, sku = 'SKU-SH') => ({ sku, original_price: String(o), drop_price: String(d), restore_status: st });
  assert.strictEqual(L.matchPrice(34, 'SKU-SH', []), 34);
  assert.strictEqual(L.matchPrice(33, 'SKU-SH', [row('pending')]), 34);
  assert.strictEqual(L.matchPrice(33, 'SKU-SH', [row('restored')]), 34);      // Amazon still showing the old one
  assert.strictEqual(L.matchPrice(36, 'SKU-SH', [row('restored')]), 36);      // a real change
  assert.strictEqual(L.matchPrice(33, 'SKU-SH', [row('pending', 34, 33, 'OTHER')]), 33);
  assert.strictEqual(L.matchPrice(null, 'SKU-SH', []), null);
});
test('the template is found by name, never guessed', () => {
  const sch = v => ({ properties: { merchant_shipping_group: { items: { properties: { value: v } } } } });
  const e = { enum: ['legacy-template-id', 'aa-1'], enumNames: ['Default Amazon Template', 'Migrated Template'] };
  assert.strictEqual(L.templateId(sch(e)).id, 'aa-1');
  assert.strictEqual(L.templateId(sch({ anyOf: [{ type: 'string' }, e] })).id, 'aa-1');
  const no = L.templateId(sch({ enum: ['x'], enumNames: ['Other'] })); assert.strictEqual(no.id, null); assert.deepStrictEqual(no.names, ['Other']);
  assert.strictEqual(L.templateId({}).id, null);
});
test('Live only when Amazon says it can be bought', () => {
  const r = { state: 'on', on_amazon: true, buyable: true, want_qty: 5, sent_qty: 5 };
  assert.strictEqual(L.stateOf(r).key, 'live');
  assert.strictEqual(L.stateOf({ ...r, buyable: false }).key, 'waiting');
  assert.strictEqual(L.stateOf({ ...r, on_amazon: false }).key, 'waiting');
  assert.strictEqual(L.stateOf({ ...r, want_qty: 0 }).key, 'out');
  assert.strictEqual(L.stateOf(r, true).text, 'Pausing…');                    // not "Paused" before Amazon took it
  assert.strictEqual(L.stateOf({ ...r, sent_qty: 0, state: 'paused' }).text, 'Paused');
});
test('only our own FBM SKUs may be written to', async () => {
  const sp = require('../spapi');
  for (const f of [() => sp.setFbmQuantity('A', 'SKU-SH', 'SHAMPOO', 1), () => sp.setFbmPrice('A', 'SKU-SH', 'SHAMPOO', 9), () => sp.deleteFbmListing('A', 'SKU-SH'), () => sp.putFbmListing('A', 'SKU-SH', {})]) await assert.rejects(f(), /not an FBM SKU/);
});
test('profit: price less referral, cost and shipping', () => {
  assert.strictEqual(L.profit({ price: 34, referralPct: 15, cost: 12.5, ship: 7 }), 9.4);
  assert.strictEqual(L.profit({ price: 34, cost: 12.5, ship: null }), null);
});
