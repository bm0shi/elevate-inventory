const test = require('node:test');
const assert = require('node:assert');
const { findConflicts, resolvePins, mergeListings } = require('../lib/fnsku-pick');

// The real case: Extra-Body Sculpting Gel, old SKU kept by the app, new listing made Oct 16.
const gel = { asin: 'B0FPJH8RZL', sku: 'BS-47MN-GI3G', fnsku: 'X00565HNWX' };
const fbaGel = {
  'BS-47MN-GI3G': { sku: 'BS-47MN-GI3G', asin: 'B0FPJH8RZL', fnSku: 'X00565HNWX', total: 0, lastUpdated: '2026-09-01T00:00:00Z' },
  'Extra Body Sculpt Gel - 5.1oz': { sku: 'Extra Body Sculpt Gel - 5.1oz', asin: 'B0FPJH8RZL', fnSku: 'X005DIWTZ9', total: 60, inbound: 60, lastUpdated: '2026-10-16T10:13:00Z' },
};

test('an ASIN with two listings and different FNSKUs is flagged, newest listing first', () => {
  const r = findConflicts([gel], fbaGel, {});
  assert.strictEqual(r.conflicts.length, 1);
  const c = r.conflicts[0];
  assert.deepStrictEqual(c.current, { sku: 'BS-47MN-GI3G', fnsku: 'X00565HNWX' });
  assert.deepStrictEqual(c.options.map(o => o.fnsku), ['X005DIWTZ9', 'X00565HNWX']);
  assert.strictEqual(c.options[1].current, true);
  assert.deepStrictEqual(r.autoSwitch, []);
});

test('once the owner picked among exactly these listings it stays quiet; a new listing asks again', () => {
  assert.strictEqual(findConflicts([gel], fbaGel, { B0FPJH8RZL: ['BS-47MN-GI3G', 'Extra Body Sculpt Gel - 5.1oz'] }).conflicts.length, 0);
  const third = Object.assign({}, fbaGel, { 'GEL-3': { sku: 'GEL-3', asin: 'B0FPJH8RZL', fnSku: 'X009', total: 0 } });
  assert.strictEqual(findConflicts([gel], third, { B0FPJH8RZL: ['BS-47MN-GI3G', 'Extra Body Sculpt Gel - 5.1oz'] }).conflicts.length, 1);
});

test('the saved listing gone from Amazon with one other left: switch without asking', () => {
  const pom = { asin: 'B09XW2PPM5', sku: 'OLD-POM', fnsku: 'X003GXM269' };
  const fba = { 'MITCH Original Pomade Med/Low - 3oz': { sku: 'MITCH Original Pomade Med/Low - 3oz', asin: 'B09XW2PPM5', fnSku: 'X005DIWY59', total: 0 } };
  const r = findConflicts([pom], fba, {});
  assert.deepStrictEqual(r.autoSwitch, [{ asin: 'B09XW2PPM5', sku: 'MITCH Original Pomade Med/Low - 3oz', fnsku: 'X005DIWY59', from: { sku: 'OLD-POM', fnsku: 'X003GXM269' } }]);
  assert.strictEqual(r.conflicts.length, 0);
});

test('nothing to do: one listing, same FNSKU twice, or a SKU that belongs to another product', () => {
  assert.deepStrictEqual(findConflicts([gel], { a: fbaGel['BS-47MN-GI3G'] }, {}), { conflicts: [], autoSwitch: [] });
  const dup = { a: fbaGel['BS-47MN-GI3G'], b: Object.assign({}, fbaGel['BS-47MN-GI3G'], { sku: 'B2' }) };
  assert.strictEqual(findConflicts([gel], dup, {}).conflicts.length, 0);
  const other = { asin: 'B0OTHER', sku: 'Extra Body Sculpt Gel - 5.1oz', fnsku: 'X005DIWTZ9' };
  assert.strictEqual(findConflicts([gel, other], fbaGel, {}).conflicts.length, 0);
});

test('a hand fix holds over the sync until Amazon shows that FNSKU, then moves the product onto that listing', () => {
  assert.deepStrictEqual(resolvePins({ B0FPJH8RZL: 'x005diwtz9' }, fbaGel), [{ asin: 'B0FPJH8RZL', fnsku: 'X005DIWTZ9', sku: 'Extra Body Sculpt Gel - 5.1oz', release: true, skus: ['BS-47MN-GI3G', 'Extra Body Sculpt Gel - 5.1oz'] }]);
  // the new listing not in Amazon's stock list yet: keep the hand fix
  assert.deepStrictEqual(resolvePins({ B0FPJH8RZL: 'X005DIWTZ9' }, { a: fbaGel['BS-47MN-GI3G'] }), [{ asin: 'B0FPJH8RZL', fnsku: 'X005DIWTZ9', sku: null, release: false, skus: ['BS-47MN-GI3G'] }]);
});

// owner 12/1: a new listing with no stock yet isn't in the FBA Inventory API,
// only in the Manage FBA Inventory report, so the check never saw it.
test('a new zero-stock listing from the Manage FBA Inventory report is checked too', () => {
  const p = { asin: 'B0GGTEST01', sku: 'OLD-SKU', fnsku: 'X00OLDFNSK' };
  const api = { 'OLD-SKU': { sku: 'OLD-SKU', asin: 'B0GGTEST01', fnSku: 'X00OLDFNSK', total: 0 } };
  assert.strictEqual(findConflicts([p], api, {}).conflicts.length, 0);
  const merged = mergeListings(api, [{ sku: 'NEW-SKU', asin: 'B0GGTEST01', fnsku: 'X00NEWFNSK' }, { sku: 'OLD-SKU', asin: 'B0GGTEST01', fnsku: 'X00OLDFNSK' }]);
  assert.strictEqual(Object.keys(merged).length, 2);
  assert.strictEqual(merged['OLD-SKU'], api['OLD-SKU']);   // the API's own row is kept
  const r = findConflicts([p], merged, {});
  assert.strictEqual(r.conflicts.length, 1);
  assert.deepStrictEqual(r.conflicts[0].options.map(o => o.fnsku).sort(), ['X00NEWFNSK', 'X00OLDFNSK']);
  // the old listing deleted at Amazon: the report's new one is switched to by itself
  const gone = mergeListings({}, [{ sku: 'NEW-SKU', asin: 'B0GGTEST01', fnsku: 'X00NEWFNSK' }]);
  assert.deepStrictEqual(findConflicts([p], gone, {}).autoSwitch.map(a => a.fnsku), ['X00NEWFNSK']);
});

test('no saved SKU and one listing with another FNSKU: switched to it', () => {
  const p = { asin: 'B0GGTEST02', sku: '', fnsku: 'X00SEEDOLD' };
  const r = findConflicts([p], { S1: { sku: 'S1', asin: 'B0GGTEST02', fnSku: 'X00LIVE001' } }, {});
  assert.deepStrictEqual(r.autoSwitch.map(a => [a.sku, a.fnsku, a.from.sku]), [['S1', 'X00LIVE001', null]]);
  assert.strictEqual(findConflicts([{ ...p, fnsku: 'X00LIVE001' }], { S1: { sku: 'S1', asin: 'B0GGTEST02', fnSku: 'X00LIVE001' } }, {}).autoSwitch.length, 0);
});
