const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const L = require('../lib/price-list');

// A made-up list laid out like the Ardell volume price list (owner 11/20):
// title rows, a header with Dealer / Salon / Volume columns and a Retail one,
// section rows, dashed UPCs, a "$" cost and a UPC listed twice.
test('reads an .xlsx price list: UPCs, names, case packs and every cost column (not retail)', () => {
  const r = L.readPriceList(fs.readFileSync(path.join(__dirname, 'fixtures', 'price-list-sample.xlsx')), 'sample.xlsx');
  assert.deepEqual(r.costCols, ['Dealer Cost', 'Salon Cost', 'Volume Price']);
  // the duplicate UPC is left out; a row with no code but a name and a cost is
  // kept, to be found on Amazon by name (owner 12/2: "sometimes there is no upc")
  assert.equal(r.rows.length, 4, 'the duplicate UPC is left out');
  assert.deepEqual([r.rows[3].upc, r.rows[3].name], [null, 'No code here']);
  assert.deepEqual(r.rows[0], { upc: '074764383693', name: 'Sample Lashes 750', item: '38369', section: 'SAMPLE LASHES', casePack: 72, inner: 4, costs: { 'Dealer Cost': 3.59, 'Salon Cost': 5.99, 'Volume Price': 2.8 } });
  assert.equal(r.rows[1].name, 'Sample Lashes 751');
  assert.equal(r.rows[2].upc, '074764680235');                 // 13-digit EAN with a leading 0 = the UPC
  assert.equal(r.rows[2].costs['Dealer Cost'], 3.3);           // "$3.30"
  assert.equal(r.rows[2].section, 'SAMPLE GLUE & TOOLS');
  assert.equal(r.rows[2].name, 'Sample Remover & Co');
});

test('reads the same list pasted from Excel (tabs) or as CSV', () => {
  const tsv = 'Item #\tDescription\tUPC Code\tCase Pack\tDealer Cost\tMSRP\n38369\tSample Lashes 750\t0-7476438369-3\t72\t3.59\t9.99\n';
  const a = L.parseTable(L.readDelimited(tsv));
  assert.deepEqual(a.costCols, ['Dealer Cost']);
  assert.equal(a.rows[0].upc, '074764383693');
  const csv = 'Description,UPC,Wholesale\n"Lashes, Natural 110",074764615671,"$1,234.50"\n';
  const b = L.parseTable(L.readDelimited(csv));
  assert.equal(b.rows[0].name, 'Lashes, Natural 110');
  assert.equal(b.rows[0].costs.Wholesale, 1234.5);
});

test('a list with no UPC or no cost column says so', () => {
  assert.throws(() => L.parseTable([['Foo', 'Bar'], ['x', 1]]), /No UPC column/);
  // no barcodes but a name and a price: read by name (owner 12/2, the pallet deal sheet)
  assert.deepStrictEqual(L.parseTable([['Name', 'Price'], ['Some Gel 6oz', 4]]).rows.map(r => [r.upc, r.name, r.costs.Price]), [[null, 'Some Gel 6oz', 4]]);
  assert.throws(() => L.parseTable([['Name', 'UPC', 'Retail'], ['x', '074764383693', 9]]), /No cost column/);
});

test('profit after Amazon fees: referral % (15% when unknown, $0.30 minimum) + FBA fee + extra cost', () => {
  const k = { newFbaPrice: 10, referralPct: 15, pickPackFee: 3.5 };
  const p = L.profitFor(2.8, k, 0.5);
  assert.equal(p.price, 10);
  assert.equal(+p.referral.toFixed(2), 1.5);
  assert.equal(+p.profit.toFixed(2), 1.7);                     // 10 − 1.50 − 3.50 − 2.80 − 0.50
  assert.equal(+p.roi.toFixed(3), +(1.7 / 3.3).toFixed(3));
  assert.equal(L.profitFor(1, { buyBoxPrice: 1.5, pickPackFee: 1 }).referral, 0.30);
  assert.equal(L.profitFor(1, { newFbaPrice: 9 }).profit, undefined, 'no FBA fee: no profit figure, never a guess');
  assert.equal(L.profitFor(1, {}).price, null);
});

test('a row is scored against its best-selling listing, per cost column; a pack costs the price × the pack', () => {
  const row = { upc: '074764383693', name: 'Nourish Lashes 750', costs: { Dealer: 3.59, Volume: 2.8 } };
  const listings = [
    { asin: 'B0SLOW', k: { asin: 'B0SLOW', title: 'Lashes 750', newFbaPrice: 9, referralPct: 15, pickPackFee: 3, monthlySold: 50, offerCount: 4 } },
    { asin: 'B0FAST', k: { asin: 'B0FAST', title: 'Lashes 750, Pack of 4', newFbaPrice: 12, referralPct: 15, pickPackFee: 3.2, monthlySold: 300, offerCount: 5 } },
  ];
  const s = L.scoreRow(row, listings, 0);
  assert.equal(s.asin, 'B0FAST');
  assert.equal(s.others, 1);
  assert.equal(s.pack, 4);
  assert.equal(s.mult, 4);
  // owner 12/1: a Pack of 4 costs 4 × the single's price
  assert.equal(+s.byCost.Volume.cost.toFixed(2), 11.2);
  assert.equal(+s.byCost.Volume.profit.toFixed(2), +(12 - 1.8 - 3.2 - 4 * 2.8).toFixed(2));
  assert.equal(+s.ourMo.toFixed(1), 50);                       // 300 a month ÷ (5 sellers + us)
  assert.equal(L.scoreRow(row, [], 0).found, false);
  assert.equal(L.packOf('Ardell Naked Lashes 420, 4 Pairs'), 1);
  assert.equal(L.packOf('Clubman Powder 4 oz (2 Pack)'), 2);
  // pieces in one box are not packs (Ardell Press On … 30 ct)
  assert.equal(L.packOf('Ardell Press On Naked 420, 30 Count'), 1);
  assert.equal(L.packOf('Press On Wispies 30 ct'), 1);
  // the row's own pack: a 2 Pk item on a 2 Pack listing is the same box; on a 4 Pack, two of them
  assert.deepEqual(L.packMult('Lash Contour 371 2 Pk Elongate', 'Ardell Lash Contour 371, 2 Pack'), { pack: 2, rowPack: 2, mult: 1, odd: false });
  assert.deepEqual(L.packMult('Lash Contour 371 2 Pk Elongate', 'Ardell Lash Contour 371 (4 Pack)'), { pack: 4, rowPack: 2, mult: 2, odd: false });
  assert.deepEqual(L.packMult('Lash Contour 371 2 Pk Elongate', 'Ardell Lash Contour 371, Pack of 3'), { pack: 3, rowPack: 2, mult: 1, odd: true });
  assert.deepEqual(L.packMult('Nourish Lashes 750', 'Ardell Nourish Lashes 750'), { pack: 1, rowPack: 1, mult: 1, odd: false });
});

test('a pasted list with no header, one value per line, is read item by item from its UPC (owner 12/1, Woody\'s)', () => {
  const text = ['92285', "Woody's 2 N 1 Thickening Shampoo and Conditioner 1", 'American International Industries', '672153922852', 'AMER92285', '12', '$ 8.99', '0', '$ 0.00',
    '92041', "Woody's 3-N-1 Mini (Shampoo, Conditioner, Body Was", 'American International Industries', '672153920414', 'AMER92041', '12', '$ 2.39', '0', '$ 0.00',
    '90576', "Woody's Liter Pump", 'American International Industries', '859999905762', 'AMER90576', '12', '$ 1.05', '0', '$ 0.00',
    '90677', "Woody's Woody’s Cologne – 3.4 fl oz", 'American International Industries', '672153906777', 'AMER90677', '12', '$ 14.97', '0'].join('\n');
  const r = L.readPriceList(Buffer.from(text), 'pasted.txt');
  assert.equal(r.guessed, true);
  assert.deepEqual(r.costCols, ['Price']);
  assert.equal(r.rows.length, 4);
  assert.deepEqual([r.rows[0].upc, r.rows[0].item, r.rows[0].name, r.rows[0].costs.Price], ['672153922852', '92285', "Woody's 2 N 1 Thickening Shampoo and Conditioner 1", 8.99]);
  // a name with commas stays whole; the supplier on every item is never the name
  assert.equal(r.rows[1].name, "Woody's 3-N-1 Mini (Shampoo, Conditioner, Body Was");
  assert.equal(r.rows[2].name, "Woody's Liter Pump");
  assert.equal(r.rows[3].costs.Price, 14.97);   // the last item, cut short, still reads
  // a list with a real header still reads by its header
  const csv = 'UPC,Description,Cost\n672153922852,Thickening Shampoo,8.99\n';
  assert.equal(L.readPriceList(Buffer.from(csv), 'x.csv').guessed, undefined);
  assert.throws(() => L.readPriceList(Buffer.from('hello\nworld\n'), 'x.txt'), /No UPC column/);
});

test('a listing that shares no word with the price list\'s name is a mismatch (owner 12/1: dog food on a shampoo UPC)', () => {
  assert.equal(L.nameMatch("Woody's Daily Shampoo – 12 fl oz", 'Purina Dog Chow Complete Adult Dry Dog Food, 18.5 lb'), false);
  assert.equal(L.nameMatch("Woody's Daily Shampoo – 12 fl oz", "Woody's Daily Shampoo for Men, 12 Fl Oz"), true);
  assert.equal(L.nameMatch('Nourish Lashes 750', 'Ardell Nourish Lash 750, 1 Pair'), true);     // plural and model number
  assert.equal(L.nameMatch('Corset 505', 'Ardell Strip Lashes Corset #505'), true);
  assert.equal(L.nameMatch('Corset 505', 'Pack of 4, 12 oz'), null);                          // nothing to compare: no verdict
  assert.equal(L.nameMatch('', 'Anything'), null);
});

test('price checks are kept side by side; a list checked again replaces only its own lines (owner 12/1)', () => {
  // a save from before lists were kept together reads as one list
  const old = { at: '2026-11-20T10:00:00Z', name: 'Ardell Volume', costCols: ['Volume Price'], other: 0, rows: [{ upc: '1', brand: 'Ardell' }, { upc: '2', brand: 'Purina' }] };
  const a = L.checkLists(old);
  assert.deepEqual(a.lists.map(l => [l.name, l.count]), [['Ardell Volume', 2]]);
  assert.ok(a.rows.every(r => r.list === 'Ardell Volume'));
  // adding a pasted list keeps the Ardell lines
  let d = L.checkAdd(old, { name: "Woody's (pasted Dec 1)", at: '2026-12-01T10:00:00Z', costCols: ['Price'] }, [{ upc: '3', brand: "Woody's" }]);
  assert.deepEqual(d.lists.map(l => [l.name, l.count]), [['Ardell Volume', 2], ["Woody's (pasted Dec 1)", 1]]);
  assert.deepEqual(d.costCols, ['Volume Price', 'Price']);
  assert.equal(d.at, '2026-12-01T10:00:00Z');
  // the same list checked again replaces its own lines only
  d = L.checkAdd(d, { name: 'Ardell Volume', at: '2026-12-02T10:00:00Z', costCols: ['Volume Price'] }, [{ upc: '1', brand: 'Ardell' }]);
  assert.deepEqual(d.lists.map(l => [l.name, l.count]), [["Woody's (pasted Dec 1)", 1], ['Ardell Volume', 1]]);
  assert.deepEqual(d.rows.map(r => r.upc).sort(), ['1', '3']);
  // a list whose lines are all gone drops out
  const left = L.checkPack(d.lists, d.rows.filter(r => r.list !== 'Ardell Volume'));
  assert.deepEqual(left.lists.map(l => l.name), ["Woody's (pasted Dec 1)"]);
  assert.deepEqual(L.checkLists(null), { lists: [], rows: [] });
});

// owner 12/2: a re-distributor's spec sheet pasted in: UPCs that lost their
// leading 0 in Excel, and an item with no UPC
test('price list: an 11-digit UPC gets its 0 back (check digit), a line with no UPC is kept by name', () => {
  const pl = require('../lib/price-list');
  assert.strictEqual(pl.normUpc('11313033609'), '011313033609');
  assert.strictEqual(pl.normUpc('11313033608'), null);   // wrong check digit: not a UPC
  const text = '  RE-DISTRIBUTOR PRICING\t\t\n\t\t\nItem No.\tDESCRIPTION\tMSRP\tRE-DIST. PRICE\tUNIT PRICE\tUnits per Case\tUPC \tUCC\nCARROT\t\t\t\t\t\t\t\n'
    + '333360\tCarrot Oil Sheen Spray 14oz \t$8.99 \t$57.00\t$4.75 \t12\t11313033609\t10011313033606\n'
    + '\t\t\t\t\t\t\t\n3306\tCoconut Oil Mist  6oz \t$12.12 \t$38.46\t$6.41 \t6\t11313033067\t10011313033064\n'
    + '1016\tMega Hold Spritz 2oz YELLOW (COMING SOON)\t$3.09 \t$78.24\t$1.63 \t48\t\t\n';
  const r = pl.readPriceList(Buffer.from(text), 'pasted.txt');
  // RE-DIST. PRICE ($57) is above the MSRP ($8.99): a case of 12, read per unit
  assert.deepStrictEqual(r.costCols, ['RE-DIST. PRICE (per unit)', 'UNIT PRICE']);
  assert.strictEqual(r.rows[0].costs['RE-DIST. PRICE (per unit)'], 4.75);
  assert.deepStrictEqual(r.rows.map(x => [x.upc, x.name, x.section]), [
    ['011313033609', 'Carrot Oil Sheen Spray 14oz', 'CARROT'],
    ['011313033067', 'Coconut Oil Mist 6oz', ''],
    [null, 'Mega Hold Spritz 2oz YELLOW (COMING SOON)', '']]);
  assert.strictEqual(r.rows[2].costs['UNIT PRICE'], 1.63);
});

test('price list: found by name only when it is the item (words and size)', () => {
  const pl = require('../lib/price-list');
  const row = { name: 'Carrot Oil Sheen Spray 14oz' };
  assert.strictEqual(pl.nameQuery({ name: 'Mega Hold Spritz 2oz YELLOW (COMING SOON)' }, 'Hair Polisher'), 'Hair Polisher Mega Hold Spritz 2oz YELLOW');
  const items = [
    { asin: 'B0A', title: 'Hair Polisher Carrot Oil Sheen Spray, 14 oz' },
    { asin: 'B0B', title: 'Hair Polisher Carrot Oil Sheen Spray 14 Ounce (Pack of 2)' },
    { asin: 'B0C', title: 'Carrot Oil Moisturizer 12 oz' },
    { asin: 'B0D', title: 'Carrot Oil Sheen Spray 8 oz' },
    { asin: 'B0E', title: 'Dog Food Carrot Flavor' },
  ];
  assert.deepStrictEqual(pl.pickByName(row, items).map(x => x.asin), ['B0A', 'B0B']);
  assert.deepStrictEqual(pl.pickByName({ name: 'Gel' }, items), []);
});

// owner 12/2: "REDISTRIBUTOR PALLET DEAL" sheet: no barcodes, case prices, a list (retail) price each,
// "Case Qty." left blank for the order and the real case size in "Units per Case"
test('price list: no barcodes, case prices ÷ units per case, list price left out', () => {
  const rows = [[null, '  REDISTRIBUTOR PRICING - 7 PALLET DEAL 2024'], [], ['1290 DOZEN TO QUALIFY'], [],
    ['Case Qty.', 'Item No.', 'DESCRIPTION', 'LIST PRICE EA.', 'ORIGINAL PRICE', 'LESS 8.33%+5% PALLET DEAL', 'Units per Case', 'Amount'],
    ['CARROT'], [null, 413060, 'HP Carrot Serum 6oz ', 12.12, 38.46, 33.49, 6, 0],
    ['COCONUT'], [null, 3306, 'Coconut Oil Mist 6oz     ', 12.12, 38.46, 33.49, 6, 0], [null, 3300, 'Coconut Polisher  6oz', 12.12, 38.46, 33.49, 6, 0],
    ['BRAZILIAN'], [null, 6100, 'Brazilian Hair Oil Spray Treatment 6oz', 12.12, 76.92, 66.99, 12, 0]];
  const r = L.parseTable(rows);
  assert.deepStrictEqual(r.costCols, ['ORIGINAL PRICE (per unit)', 'LESS 8.33%+5% PALLET DEAL (per unit)']);
  assert.deepStrictEqual(r.rows.map(x => [x.upc, x.name, x.item, x.section, x.casePack, x.costs['LESS 8.33%+5% PALLET DEAL (per unit)']]), [
    [null, 'HP Carrot Serum 6oz', '413060', 'CARROT', 6, 5.58],
    [null, 'Coconut Oil Mist 6oz', '3306', 'COCONUT', 6, 5.58],
    [null, 'Coconut Polisher 6oz', '3300', 'COCONUT', 6, 5.58],
    [null, 'Brazilian Hair Oil Spray Treatment 6oz', '6100', 'BRAZILIAN', 12, 5.58]]);
});
