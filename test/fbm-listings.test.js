// FBM listings rules (lib/fbm-listings.js): no bottle promised twice, price = FBA price, the right shipping template.
const test = require('node:test');
const assert = require('node:assert');
const L = require('../lib/fbm-listings');

const S = { asin: 'S', parts: [{ asin: 'S', per: 1 }] }, D = { asin: 'D', parts: [{ asin: 'S', per: 1 }, { asin: 'C', per: 1 }] }, P2 = { asin: 'P', parts: [{ asin: 'S', per: 2 }] };
test('everything available is listed (owner 12/23: "just copy whatever we show on hand")', () => {
  assert.deepStrictEqual(L.allocate([S], { S: 10 }), { S: 10 });
  assert.deepStrictEqual(L.allocate([D], { S: 10, C: 5 }), { D: 5 });
  assert.deepStrictEqual(L.allocate([P2], { S: 5 }), { P: 2 });
  assert.deepStrictEqual(L.allocate([S], {}), { S: 0 });
});
test('a single, its duo and its pack never add up to more bottles than are free', () => {
  for (let s = 0; s < 40; s++) for (const c of [0, 3, 50]) {
    const q = L.allocate([S, D, P2], { S: s, C: c }), used = q.S + q.D + 2 * q.P;
    assert.ok(used <= s, JSON.stringify({ s, c, q })); assert.ok(q.D <= c);
  }
  assert.deepStrictEqual(L.allocate([S, D], { S: 20, C: 100 }), { S: 10, D: 10 });   // shared, not all to one
  assert.deepStrictEqual(L.allocate([{ ...S, max: 3 }, D], { S: 20, C: 100 }), { S: 3, D: 17 });
});
test('the price is the FBA price, down with the night drop and back up with it', () => {
  const now = Date.now(), row = (st, x = {}) => ({ sku: 'SKU-SH', original_price: '34', drop_price: '33', restore_status: st, outcome: 'dropped', dropped_at: new Date(now - 60000), ...x });
  const f = (live, ...r) => L.matchPrice(live, 'SKU-SH', r, now);
  assert.strictEqual(f(34), 34);
  assert.strictEqual(f(33, row('pending')), 33);
  assert.strictEqual(f(34, row('pending')), 33);                                   // dropped, Amazon still showing the old price
  assert.strictEqual(f(34, row('pending', { outcome: 'drop_failed' })), 34);
  assert.strictEqual(f(34, row('pending', { dropped_at: new Date(now - 3600000) })), 34);   // set back by hand
  assert.strictEqual(f(33, row('restored')), 34);                                  // back up, Amazon still showing the low one
  assert.strictEqual(f(36, row('restored')), 36);
  assert.strictEqual(f(33, row('restored', { sku: 'OTHER' })), 33);
  assert.strictEqual(f(null, row('pending')), null);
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
test('SKUs say what the item is, in 40 characters (owner 12/23: workers ship by them)', () => {
  const one = [{ asin: 'x', per: 1 }], two = [{ asin: 'x', per: 1 }, { asin: 'y', per: 1 }], s = (name, parts = one, variant, n) => L.autoSku({ asin: 'B0X', name, parts, variant }, n);
  const pk = [{ asin: 'x', per: 3 }], ff = 'Paul Mitchell Freeze and Shine Super Spray 10 oz (Pack of 3)';
  assert.strictEqual(s('Paul Mitchell Awapuhi Shampoo, 33.8 fl. oz.'), 'FBM-33.8OZ-AWAPUHI-SHAMP');
  assert.strictEqual(s('Paul Mitchell Awapuhi Shampoo and Conditioner Duo, 33.8 fl oz', two), 'FBM-DUO-33.8OZ-AWAPUHI-SHAMP-COND');
  assert.strictEqual(s(ff, pk), 'FBM-10OZ-FREEZE-SHINE-SUPER-SPRAY');
  assert.strictEqual(s(ff, pk, null, 2), 'FBM-3PK-10OZ-FREEZE-SHINE-SUPER-SPRAY');      // the single has the plain one
  assert.strictEqual(s('Paul Mitchell Body Butter, 8 oz', one, 'Lavender'), 'FBM-8OZ-BODY-BUTTER-LAVENDER');
  assert.strictEqual(s('Paul Mitchell Awapuhi Shampoo, 33.8 fl. oz.', one, null, 2), 'FBM-33.8OZ-AWAPUHI-SHAMP-2');
  assert.strictEqual(s('Paul Mitchell Tea Tree Lavender Mint Conditioner, 33.8 fl oz'), 'FBM-33.8OZ-TEA-TREE-LAVENDER-MINT-COND');
  assert.strictEqual(s('Paul Mitchell Tea Tree Lavender Mint Shampoo and Conditioner Duo, 33.8 fl oz', two), 'FBM-DUO-33.8OZ-TEA-TREE-LAVENDER-MINT');
  const long = w => s(`Paul Mitchell Tea Tree Lavender Mint Moisturizing Deep Hydration ${w}, 33.8 fl oz`);
  assert.match(long('Shampoo'), /^FBM-33\.8OZ-TEA-TREE-LAV.*-SHAMP$/); assert.match(long('Conditioner'), /-COND$/);
  for (const x of [long('Shampoo'), long('Conditioner'), s('Pneumonoultramicroscopicsilicovolcanoconiosis Cleanser 5 oz'), s(''), s('Paul Mitchell Super Skinny Serum Anti-Frizz Blowout Primer with Heat Protectant 5.1 fl oz', two)]) { assert.ok(x.length <= 40, x); assert.strictEqual(L.cleanSku(x).error, undefined, x); }
  assert.strictEqual(L.cleanSku('awapuhi shampoo').sku, 'FBM-AWAPUHI-SHAMPOO');
  assert.match(L.cleanSku('FBM-' + 'A'.repeat(37)).error, /41/); assert.ok(L.cleanSku('FBM-A/B').error);
});
