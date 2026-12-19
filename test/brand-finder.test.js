const test = require('node:test');
const assert = require('node:assert');
const B = require('../lib/brand-finder');

test('brands from a pasted Cosmoprof list: counts, bullets and repeats dropped (owner 11/8)', () => {
  const t = 'Brands\nPaul Mitchell (312)\n• Redken\nredken\n- Joico, Pureology; Matrix\nShop All\n  Olaplex  (1,204)\nA';
  assert.deepStrictEqual(B.parseBrands(t), ['Paul Mitchell', 'Redken', 'Joico', 'Pureology', 'Matrix', 'Olaplex']);
});

test('spellings to try: Cosmoprof company names → Amazon brand names (owner 11/8, John Paul Mitchell Systems found nothing)', () => {
  const v = n => B.brandVariants(n);
  assert.ok(v('John Paul Mitchell Systems').includes('Paul Mitchell'));
  assert.ok(v('Kenra Professional').includes('Kenra'));
  assert.ok(v('Wella Professionals').includes('Wella'));
  assert.ok(v('K18 Biomimetic Hairscience').includes('K18'));
  assert.ok(v('ACTIIV Hair Science').includes('ACTIIV'));
  assert.ok(v('The GelBottle Inc').includes('GelBottle'));
  assert.ok(v('Johnny B. Hair Care').includes('Johnny B.'));
  assert.ok(v('Mehaz Professional').includes('Mehaz'));
  assert.deepStrictEqual(v('Joico'), ['Joico']);
  assert.ok(B.brandVariants('Zotos Professional', ['Zotos Pro']).includes('Zotos Pro'));
  assert.ok(B.matchesBrand('Paul Mitchell', v('John Paul Mitchell Systems')));
  assert.ok(B.matchesBrand('JOHN PAUL MITCHELL SYSTEMS', ['Paul Mitchell']));
  assert.ok(!B.matchesBrand('Redken', v('John Paul Mitchell Systems')));
});

test('units a day: the badge, else rank drops (marked estimate), else 0', () => {
  assert.deepStrictEqual(B.unitsPerDay({ monthlySold: 300, rankDrops30: 90 }), { perDay: 10, est: false });
  assert.deepStrictEqual(B.unitsPerDay({ monthlySold: null, rankDrops30: 60 }), { perDay: 2, est: true });
  assert.deepStrictEqual(B.unitsPerDay({}), { perDay: 0, est: false });
});

test('the brand selling itself, from the real offers and seller names (owner 11/8)', () => {
  const offers = { A1: { sellers: [{ id: 'PMS', bb: true }, { id: 'S1' }, { id: 'ATVPDKIKX0DER' }] }, A2: { sellers: [{ id: 'PMS' }, { id: 'S2' }] }, A3: { error: 'x' } };
  const names = { PMS: 'John Paul Mitchell Systems', S1: 'Beauty Deals LLC', S2: 'Salon Direct' };
  const r = B.brandSellers(offers, names, B.brandVariants('John Paul Mitchell Systems'), 'ATVPDKIKX0DER');
  assert.strictEqual(r.sells, true); assert.strictEqual(r.checked, 2);
  assert.deepStrictEqual(r.sellers, [{ id: 'PMS', name: 'John Paul Mitchell Systems', listings: 2, buyBox: 1 }]);
  assert.strictEqual(B.brandSellers(offers, { S1: 'x' }, ['Joico'], 'ATVPDKIKX0DER').sells, false);
});

test('scoring: open = 3+ sellers other than Amazon and the brand; real offers when read; brands matched by any spelling', () => {
  const p = (asin, offers, amazon, monthly, brand = 'Paul Mitchell', drops) => ({ asin, brand, offerCount: offers, amazonSelling: amazon, monthlySold: monthly, rankDrops30: drops, buyBoxPrice: 20, salesRank: 100 });
  const ctx = { variants: B.brandVariants('John Paul Mitchell Systems'), brandSellerIds: ['PMS'],
    offers: { A1: { sellers: [{ id: 'PMS' }, { id: 'S1' }, { id: 'S2' }, { id: 'S3' }] }, A2: { sellers: [{ id: 'PMS' }, { id: 'S1' }, { id: 'S2' }] } } };
  const s = B.scoreBrand('John Paul Mitchell Systems', [
    p('A1', 4, false, 1500),             // real: 3 resellers besides the brand → open, 50/day
    p('A2', 9, false, 3000),             // real: only 2 besides the brand → not open
    p('A3', 6, true, null, 'Tea Tree', 90), // Keepa: 5 3P → open, ~3/day estimated
    p('A4', 6, false, 900, 'Redken'),    // another brand: left out
  ], { minSellers: 3, minPerDay: 50 }, ctx);
  assert.strictEqual(s.checked, 3); assert.strictEqual(s.open, 2);
  assert.strictEqual(s.openPerDay, 53); assert.strictEqual(s.estimated, 1);
  // the brand's own store is on its listings: nothing passes the three rules (owner 12/19)
  assert.strictEqual(s.pass, 0); assert.strictEqual(s.qualifies, false);
  assert.strictEqual(s.listings.find(l => l.asin === 'A1').fails, 'the brand sells it itself');
  assert.deepStrictEqual(s.amazonBrands.sort(), ['Paul Mitchell', 'Tea Tree']);
  assert.strictEqual(s.listings.find(l => l.asin === 'A1').brandSells, true);
  assert.strictEqual(s.listings.find(l => l.asin === 'A3').brandSells, null);
});

test('finder selection: every spelling at once', () => {
  assert.deepStrictEqual(B.finderSelection('Redken', { minSellers: 3, perBrand: 30 }, ['Redken', 'Redken 5th Avenue']),
    { brand: ['Redken', 'Redken 5th Avenue'], current_COUNT_NEW_gte: 3, current_SALES_gte: 1, sort: [['current_SALES', 'asc']], perPage: 50, page: 0 });
});

test('retail price: Amazon offers Buy Box, else Keepa Buy Box, lowest FBA, lowest new (owner 11/9)', () => {
  assert.strictEqual(B.retailPrice({ buyBoxPrice: 20, newFbaPrice: 18 }, { bbPrice: 22.5 }), 22.5);
  assert.strictEqual(B.retailPrice({ buyBoxPrice: null, newFbaPrice: 18, newPrice: 15 }), 18);
  assert.strictEqual(B.retailPrice({ newPrice: 15, amazonPrice: 16 }), 15);
  assert.strictEqual(B.retailPrice({}), null);
});

test('price floor: a brand recounted without its cheap listings stops qualifying (owner 11/9)', () => {
  const p = (asin, price, monthly) => ({ asin, brand: 'Joico', offerCount: 5, monthlySold: monthly, newFbaPrice: price, salesRank: 100, amazonSelling: false });
  const s = B.scoreBrand('Joico', [p('A1', 8, 2400), p('A2', 30, 900), p('A3', null, 300)], { minSellers: 3, minPerDay: 100 }, { brandSells: false });
  assert.strictEqual(s.qualifies, true); assert.strictEqual(s.openPerDay, 120); assert.strictEqual(s.passPerDay, 120);
  assert.strictEqual(s.medianPrice, 19); assert.strictEqual(s.minPrice, 8); assert.strictEqual(s.maxPrice, 30);
  const c = B.priceCut(s, 10, { minPerDay: 100 });
  assert.strictEqual(c.open, 2); assert.strictEqual(c.openPerDay, 40); assert.strictEqual(c.passPerDay, 40); assert.strictEqual(c.qualifies, false);
  assert.strictEqual(c.cheapOut, 1); assert.strictEqual(c.medianPrice, 30);
  assert.strictEqual(B.priceCut(s, 0), s);
});

test('an all-caps brand from Cosmoprof is also searched the way Amazon writes it (REDAVID, owner 11/17)', () => {
  const v = B.brandVariants('REDAVID');
  assert.ok(v.includes('REDAVID') && v.includes('Redavid'), v.join(' | '));
  const j = B.brandVariants('JOHN PAUL MITCHELL SYSTEMS');
  assert.equal(j[1], 'John Paul Mitchell Systems');
  assert.ok(j.includes('Paul Mitchell') && !j.includes('JOHN'), j.join(' | '));
  assert.ok(B.brandVariants('ACTIIV Recovery').includes('ACTIIV'));
  // a coded name keeps its capitals and gets no title-case twin
  assert.ok(!B.brandVariants('K18').includes('K18'.toLowerCase()));
  assert.deepEqual(B.brandVariants('Redken'), ['Redken']);
});

// ---- the owner's three rules (12/19) ----
test('Amazon share: Keepa\'s 90-day figure, else none, else an estimate from in-stock days, else unknown', () => {
  assert.deepStrictEqual(B.amazonShare({ amazonBuyBoxPct: 61.4, amazonOOS: 5 }), { pct: 61, src: 'keepa' });
  assert.deepStrictEqual(B.amazonShare({ amazonOOS: 100, amazonSelling: false }), { pct: 0, src: 'none' });
  assert.deepStrictEqual(B.amazonShare({ amazonOOS: 40, amazonSelling: true }), { pct: 57, src: 'instock' });
  assert.deepStrictEqual(B.amazonShare({ amazonSelling: false }), { pct: 0, src: 'none' });
  assert.deepStrictEqual(B.amazonShare({ amazonSelling: true }), { pct: null, src: 'unknown' });
});

test('three rules: brand not selling, enough 3P sellers, Amazon at 75% or less; volume after', () => {
  const p = (asin, offers, monthly, extra) => ({ asin, brand: 'Joico', offerCount: offers, monthlySold: monthly, buyBoxPrice: 25, salesRank: 500, amazonSelling: false, ...extra });
  const offers = { OWN: { sellers: [{ id: 'JOICO' }, { id: 'S1' }, { id: 'S2' }, { id: 'S3' }] }, OK1: { sellers: [{ id: 'S1' }, { id: 'S2' }] } };
  const products = [
    p('OK1', 2, 3000),                                                   // 2 sellers read, no Amazon → passes at min 2
    p('OK2', 5, 1500, { amazonSelling: true, amazonBuyBoxPct: 60 }),     // Amazon 60% → passes
    p('AMZ', 5, 9000, { amazonSelling: true, amazonBuyBoxPct: 90 }),     // Amazon 90% → out
    p('EST', 5, 600, { amazonSelling: true, amazonOOS: 10 }),            // estimate 86% → out, marked
    p('OWN', 6, 6000),                                                   // the brand's store is on it → out
    p('FEW', 1, 3000),                                                   // 1 seller → out
  ];
  const s = B.scoreBrand('Joico', products, { minSellers: 2, minPerDay: 100, maxAmazonPct: 75 }, { offers, brandSellerIds: ['JOICO'], brandSells: true });
  const by = Object.fromEntries(s.listings.map(l => [l.asin, l]));
  // the brand was seen selling: a listing whose own offers weren't read can't be called clean
  assert.strictEqual(by.OK2.fails, 'the brand\'s own selling wasn\'t read');
  assert.strictEqual(by.OK1.pass, true);
  assert.strictEqual(by.OWN.fails, 'the brand sells it itself');
  assert.strictEqual(by.FEW.fails, 'under 2 third-party sellers');
  // a clean read of the brand (its store nowhere): unread listings take "not selling"
  const c = B.scoreBrand('Joico', products.filter(x => x.asin !== 'OWN'), { minSellers: 2, minPerDay: 100, maxAmazonPct: 75 }, { offers: { OK1: offers.OK1 }, brandSells: false });
  const cb = Object.fromEntries(c.listings.map(l => [l.asin, l]));
  assert.deepStrictEqual([cb.OK1.pass, cb.OK2.pass, cb.AMZ.pass, cb.EST.pass], [true, true, false, false]);
  assert.strictEqual(cb.AMZ.fails, 'Amazon has 90% of the Buy Box');
  assert.strictEqual(cb.EST.fails, 'Amazon has 86% of the Buy Box (estimate)');
  assert.deepStrictEqual([c.pass, c.passPerDay, c.qualifies, c.passAmazonPct], [2, 150, true, 30]);
  // the volume threshold is on the passing listings only
  assert.strictEqual(B.scoreBrand('Joico', products.filter(x => x.asin !== 'OWN'), { minSellers: 2, minPerDay: 200 }, { brandSells: false }).qualifies, false);
  // which listings are worth a real Buy Box read: open, selling, Amazon on them, no Keepa figure yet
  assert.deepStrictEqual(B.bbCandidates(c, 5), ['EST']);
});

test('export: passing listings with the key numbers, best sellers first, as CSV', () => {
  const p = (asin, monthly, extra) => ({ asin, title: 'Shine, "Gloss" 8 oz', brand: 'Joico', offerCount: 4, monthlySold: monthly, buyBoxPrice: 25, salesRank: 500, amazonSelling: false, ...extra });
  const s = { ...B.scoreBrand('Joico', [p('A1', 300), p('A2', 900, { amazonSelling: true, amazonBuyBoxPct: 40 }), p('A3', 600, { amazonSelling: true, amazonBuyBoxPct: 99 })], { minSellers: 3 }, { brandSells: false }), at: '2026-12-19T10:00:00Z' };
  const rows = B.exportRows([s]);
  assert.deepStrictEqual(rows.map(r => [r.asin, r.unitsMonth, r.amazonPct, r.amazonSrc, r.brandSells]), [['A2', 900, 40, 'keepa', 'no (from its other listings)'], ['A1', 300, 0, 'none', 'no (from its other listings)']]);
  const csv = B.exportCsv(rows).split('\n');
  assert.strictEqual(csv.length, 3);
  assert.match(csv[1], /^Joico,A2,"Shine, ""Gloss"" 8 oz",900,,3,,40,Keepa 90-day,25,no \(from its other listings\),500,2026-12-19$/);
  assert.strictEqual(B.exportRows([s], 30).length, 0);   // a price floor leaves them out
});
