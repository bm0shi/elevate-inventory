const test = require('node:test');
const assert = require('node:assert');
const v = require('../lib/variant');

test('look-alike listings: same name before the comma, size ignored', () => {
  const rows = [
    { asin: 'B08F7HCCBZ', name: 'GLIMMER GODDESS Whipped Body Butter For Women, Organic, 8oz' },
    { asin: 'B0774YTXTQ', name: 'GLIMMER GODDESS Whipped Body Butter For Women 8 oz' },
    { asin: 'B00090MNR0', name: 'Paul Mitchell Baby Don\'t Cry Shampoo, 10.14 fl oz' },
  ];
  assert.deepStrictEqual(v.lookAlikes(rows).sort(), ['B0774YTXTQ', 'B08F7HCCBZ']);
});

test('tag from Amazon: one value, scent first, junk and sizes skipped', () => {
  const item = { attributes: { scent: [{ value: 'Lavender Lemon' }], color: [{ value: 'White' }], style: [{ value: '8 oz' }] }, summaries: [{ color: 'white', size: '8 Ounce' }] };
  assert.strictEqual(v.variantFromCatalog(item), 'Lavender Lemon');
  assert.strictEqual(v.variantFromCatalog({ attributes: { scent: [{ value: 'Fragrance-Free' }], color: [{ value: 'N/A' }] } }), 'Fragrance-Free');
  assert.strictEqual(v.variantFromCatalog({ summaries: [{ color: 'Multicolor' }] }), '');
  assert.strictEqual(v.variantFromCatalog({ attributes: { style: [{ value: '8 oz' }] }, summaries: [{ style: 'Size 2' }] }), 'Size 2');
  assert.strictEqual(v.variantFromCatalog(null), '');
  assert.strictEqual(v.variantFromCatalog({ attributes: { color: [{ value: 'Clear' }] } }), '');
});

test('hand tag is cleaned and capped', () => {
  assert.strictEqual(v.cleanTag('  Lemon   Lavender <b>'), 'Lemon Lavender b');
  assert.strictEqual(v.cleanTag(''), '');
  assert.strictEqual(v.cleanTag('x'.repeat(60)).length, 40);
});
