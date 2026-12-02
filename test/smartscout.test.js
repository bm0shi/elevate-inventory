const test = require('node:test');
const assert = require('node:assert');
const { parseCsv, parseSmartScout, pieFor, mergeRows, sellerFromFilename, sellerKey } = require('../lib/smartscout');

// Header and one row exactly as SmartScout's "Products" export writes them.
const HEADER = '﻿Product Image,ASIN,Page Score,Title,Brand,Est. Monthly Revenue,Est. 12 Month Revenue,Est. Monthly Units Sold,Est. 12 Month Units Sold,Main Category Rank,Main Category Name,Primary Subcategory Rank,Primary Subcategory Name,1 Month Growth,12 Month Growth,Opportunity Score,Est. New Seller Share,Buy Box Price,Item Count,FBA Sellers,All Sellers,Amazon In-Stock Rate,12-24 Month Revenue,Child Review Count,Listing Review Count,Rating,Bought in Past Month,Parent ASIN,Is Variation,Return Rate,Last Refreshed,TTM Start Date,TTM End Date,TTM Revenue Change';
const TEA = '31vlbaJzOtL.jpg,B000MD65FO,10,"Tea Tree Special Shampoo, Deep Cleans, Refreshes Scalp, For All Hair Types, Especially Oily Hair, 33.8 fl. oz.",Tea Tree,459558.94,6246740.34,9454,135585,530,Beauty & Personal Care,9,Hair Shampoo,-0.21,0.023,4,9454,48.61,1,5,8,1,6105653.94,2726,61602,4.6,9000,B0CXXXJ49Q,TRUE,,09/24/2026,08/17/2025,08/16/2026,"$141,086.40"';

test('reads a SmartScout Products export by header name', () => {
  const r = parseSmartScout(HEADER + '\r\n' + TEA + '\r\n');
  assert.strictEqual(r.rows.length, 1);
  const t = r.rows[0];
  assert.strictEqual(t.asin, 'B000MD65FO');
  assert.strictEqual(t.title, 'Tea Tree Special Shampoo, Deep Cleans, Refreshes Scalp, For All Hair Types, Especially Oily Hair, 33.8 fl. oz.');
  assert.strictEqual(t.units, 9454);
  assert.strictEqual(t.price, 48.61);
  assert.strictEqual(t.fbaSellers, 5);
  assert.strictEqual(t.amazonInStock, 1);
  // "Est. 12 Month Units Sold" must not be read as the monthly figure.
  assert.strictEqual(r.mapped.units, 'Est. Monthly Units Sold');
});

test('a file with no ASIN column is refused', () => {
  assert.throws(() => parseSmartScout('Name,Units\nfoo,3\n'), /No ASIN column/);
});

test('quoted fields keep commas, quotes and newlines', () => {
  assert.deepStrictEqual(parseCsv('a,"b, ""c""\nd",e\n1,2,3'), [['a', 'b, "c"\nd', 'e'], ['1', '2', '3']]);
});

test('pie: Amazon in stock all month, 5 FBA sellers incl. Amazon → 4-way split of 5%', () => {
  const p = pieFor({ units: 9454, fbaSellers: 5, amazonInStock: 1 }, {});
  assert.strictEqual(p.amazonSrc, 'instock');
  assert.strictEqual(p.sellers3P, 4);
  assert.ok(Math.abs(p.pie - 472.7) < 0.01);
  assert.ok(Math.abs(p.fair - 118.175) < 0.01);
});

test('pie: Keepa 90-day Amazon Buy Box % wins over the in-stock estimate', () => {
  const p = pieFor({ units: 1000, fbaSellers: 4, amazonInStock: 1 }, { amazonBuyBoxPct: 70 });
  assert.strictEqual(p.amazonSrc, 'keepa');
  assert.ok(Math.abs(p.pie - 300) < 1e-9);
  assert.strictEqual(p.sellers3P, 3);
});

test('pie: Amazon not selling → every FBA seller is third-party', () => {
  const p = pieFor({ units: 300, fbaSellers: 3, amazonInStock: 0 }, {});
  assert.strictEqual(p.pie, 300);
  assert.strictEqual(p.sellers3P, 3);
});

test('newer upload wins per ASIN', () => {
  const m = mergeRows([{ id: 1, rows: [{ asin: 'A', units: 1 }, { asin: 'B', units: 5 }] }, { id: 2, rows: [{ asin: 'A', units: 9 }] }]);
  assert.strictEqual(m.A.units, 9);
  assert.strictEqual(m.B.units, 5);
});

// Header and rows as SmartScout's seller "Offers" export writes them.
const OFFERS = '"","Image","ASIN","Monthly Revenue","Buy Box Percentage","Brand","Category","Rank","Subcategory","FBA","Offer Price"\n'
  + '"","31vlbaJzOtL.jpg","B000MD65FO","14338.24","3.11","Tea Tree","Beauty & Personal Care","530","Hair Shampoo","true","50"\n'
  + '"","31P2+uwlsrL.jpg","B09B1PRHKR","485.74","0.5","Tea Tree","Beauty & Personal Care","95754","Hair Shampoo","false","25"\n';

test('seller Offers export: detected, revenue is the seller\'s, units = revenue ÷ price', () => {
  const r = parseSmartScout(OFFERS);
  assert.strictEqual(r.kind, 'seller');
  const t = r.rows[0];
  assert.strictEqual(t.buyBoxPct, 3.11);
  assert.strictEqual(t.sellerRevenue, 14338.24);
  assert.strictEqual(t.revenue, undefined);
  assert.strictEqual(t.price, 50);
  assert.strictEqual(t.fba, true);
  assert.ok(Math.abs(t.sellerUnits - 286.8) < 0.01);
  // 0.5 in a column of percentages stays 0.5%, not 50%.
  assert.strictEqual(r.rows[1].buyBoxPct, 0.5);
  assert.strictEqual(r.rows[1].fba, false);
});

test('brand Products export is detected as brand', () => {
  assert.strictEqual(parseSmartScout(HEADER + '\n' + TEA).kind, 'brand');
});

test('seller name from the export file name', () => {
  assert.strictEqual(sellerFromFilename('SmartScout - Beauty is...Urban Bliss Salon - Offers 2026-09-24 10_46.csv'), 'Beauty is...Urban Bliss Salon');
  assert.strictEqual(sellerFromFilename('SmartScout_-_Beauty_is...Urban_Bliss_Salon_-_Offers_2026-09-24_10_46'), 'Beauty is...Urban Bliss Salon');
  assert.strictEqual(sellerFromFilename('export.csv'), null);
  assert.strictEqual(sellerKey('Beauty is... Urban Bliss Salon'), sellerKey('Beauty is...Urban Bliss Salon'));
});

test('seller column labels: the owner\'s names for the other sellers, US for us', () => {
  const { sellerAbbr, sellerUnitsOn } = require('../lib/smartscout');
  assert.strictEqual(sellerAbbr('Beauty is...Urban Bliss Salon', true), 'US');
  assert.strictEqual(sellerAbbr('Hypnotic Hair Co', false), 'Hyp');
  assert.strictEqual(sellerAbbr('SD School Supply', false), 'SD');
  assert.strictEqual(sellerAbbr('Salon Blissful', false), 'SB');
  assert.strictEqual(sellerAbbr('Rival Beauty Co', false), 'RBC');
  assert.strictEqual(sellerAbbr('School of Awesome', false), 'SD');  // "SOA" by initials
  // Units: listing sales × Buy Box % when both are known, else revenue ÷ price.
  assert.strictEqual(sellerUnitsOn(9454, { buyBoxPct: 10, sellerUnits: 5 }), 945.4);
  assert.strictEqual(sellerUnitsOn(null, { buyBoxPct: 10, sellerUnits: 5 }), 5);
});

test('pie: sellers\' Buy Box % caps Amazon\'s share (Tea Tree Lemon Sage)', () => {
  // Estimate says Amazon ~95%, but SB and SOA together hold 90% of the Buy Box.
  const p = pieFor({ units: 1500, fbaSellers: 3, amazonInStock: 1 }, {}, { bbSum: 90, sellersSeen: 3 });
  assert.strictEqual(p.amazonSrc, 'sellers');
  assert.ok(Math.abs(p.amazonPct - 10) < 1e-9);
  assert.ok(Math.abs(p.pie - 1350) < 1e-9);
  assert.strictEqual(p.sellers3P, 3);
  assert.ok(Math.abs(p.fair - 450) < 1e-9);
  // A low Keepa figure isn't raised by the cap.
  assert.strictEqual(pieFor({ units: 100, fbaSellers: 3 }, { amazonBuyBoxPct: 5 }, { bbSum: 50 }).amazonPct, 5);
});

test('allSellersAvg: the pie split over every 3P seller, not just the ones with files (owner 11/4)', () => {
  const { allSellersAvg } = require('../lib/smartscout');
  // SmartScout brand row: 600/mo, 4 FBA sellers incl. Amazon at 50% → 300 pie over 3 sellers.
  const a = allSellersAvg({ units: 600, fbaSellers: 4, amazonInStock: 0 }, { amazonBuyBoxPct: 50 });
  assert.equal(a.src, 'smartscout'); assert.equal(a.sellers, 3); assert.equal(Math.round(a.avg), 100);
  // No brand row: Keepa's monthly sold and 3P Buy Box winners.
  const k = allSellersAvg(null, { monthlySold: 400, amazonBuyBoxPct: 0, buyBoxWinners3P: 4 });
  assert.equal(k.src, 'keepa'); assert.equal(k.avg, 100);
  // Offer count when winners aren't known (Amazon on it takes one off).
  assert.equal(allSellersAvg(null, { monthlySold: 300, amazonBuyBoxPct: 25, offerCount: 4 }).avg, 75);
  // Sellers we know of raise the count.
  assert.equal(allSellersAvg(null, { monthlySold: 300, buyBoxWinners3P: 1 }, { sellersSeen: 3 }).avg, 100);
  // Nothing known → null, never 0.
  assert.equal(allSellersAvg(null, { monthlySold: 0, buyBoxWinners3P: 2 }), null);
  assert.equal(allSellersAvg(null, {}), null);
});

test('whyNo3P names why a listing has no 3P avg (owner 11/30: 400 sold/mo, 3P avg blank)', () => {
  const { whyNo3P, allSellersAvg } = require('../lib/smartscout');
  // Amazon holds the Buy Box: 400/mo, but third-party sellers share none of it
  const k = { monthlySold: 400, amazonBuyBoxPct: 100, offerCount: 6 };
  assert.ok(!(allSellersAvg(null, k) && allSellersAvg(null, k).avg > 0));
  assert.deepStrictEqual(whyNo3P(null, k), { k: 'amazon', pct: 100, units: 400 });
  // sales known, no seller or offer count to divide by
  assert.strictEqual(allSellersAvg(null, { monthlySold: 400 }), null);
  assert.deepStrictEqual(whyNo3P(null, { monthlySold: 400 }), { k: 'nosellers', units: 400, pct: null });
  // Keepa pulled it but has no monthly sales; nothing pulled at all
  assert.deepStrictEqual(whyNo3P(null, { monthlySold: null, offerCount: 3 }), { k: 'nosales' });
  assert.deepStrictEqual(whyNo3P(undefined, undefined), { k: 'nodata' });
});

// owner 12/2: non-Paul Mitchell listings show the whole listing's Keepa sales, not a 3P avg
test('JPMS or not, and the whole listing\'s monthly sales from Keepa', () => {
  const ss = require('../lib/smartscout');
  assert.strictEqual(ss.isJpms(true, '', 'anything'), true);
  assert.strictEqual(ss.isJpms(false, 'Paul Mitchell', 'Shampoo One'), true);
  assert.strictEqual(ss.isJpms(false, '', 'Tea Tree Special Shampoo, 16.9 oz'), true);
  assert.strictEqual(ss.isJpms(false, 'MITCH', 'Clean Cut'), true);
  assert.strictEqual(ss.isJpms(false, 'Ardell', 'Ardell Naked Lashes 420'), false);
  assert.strictEqual(ss.isJpms(false, 'Beauty Secrets', 'Drip & Clog Proof Nail Glue'), false);
  assert.deepStrictEqual(ss.listingSales({ monthlySold: 400, rankDrops30: 90 }), { units: 400, src: 'bought' });
  assert.deepStrictEqual(ss.listingSales({ monthlySold: null, rankDrops30: 37 }), { units: 37, src: 'drops' });
  assert.strictEqual(ss.listingSales({ monthlySold: 0, rankDrops30: 0 }), null);
  assert.strictEqual(ss.listingSales(null), null);
});
