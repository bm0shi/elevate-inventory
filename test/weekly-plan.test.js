// The Monday buying plan and its urgent alerts (lib/weekly-plan.js). Every
// figure here is made up: these tests find bugs, they don't score the plan.
const test = require('node:test');
const assert = require('node:assert');
const wp = require('../lib/weekly-plan');

const ASOF = '2026-06-30';
const dayAgo = (n) => new Date(Date.parse(ASOF + 'T00:00:00Z') - n * 86400000).toISOString().slice(0, 10);
// n days back from today: units(age) sold, stock(age) sellable at Amazon.
const hist = (n, units, stock) => {
  const sales = {}, st = {};
  for (let i = 0; i < n; i++) { sales[dayAgo(i)] = units(i); if (stock) st[dayAgo(i)] = stock(i); }
  return { sales, stock: st };
};
const near = (a, b, tol = 0.05) => assert.ok(Math.abs(a - b) <= tol, `${a} is not near ${b}`);

test('sell rate: days with an empty shelf do not count as slow sales', () => {
  const h = hist(56, i => (i % 2 ? 4 : 0), i => (i % 2 ? 50 : 0));
  const r = wp.sellRate({ ...h, asOf: ASOF });
  near(r.perDay, 4); assert.equal(r.src, 'own'); assert.equal(r.days, 28);
});
test('sell rate: our own sales win over smaller sellers when we have the days to show it', () => {
  const r = wp.sellRate({ ...hist(56, () => 9, () => 100), asOf: ASOF, peerAvg: 120 });
  near(r.perDay, 9); assert.equal(r.src, 'own');
});
test('sell rate: barely stocked, so 75% of the other sellers stands in', () => {
  const r = wp.sellRate({ ...hist(56, i => (i < 5 ? 1 : 0), i => (i < 5 ? 10 : 0)), asOf: ASOF, peerAvg: 120 });
  near(r.perDay, 3); assert.equal(r.src, 'others');
});
test('sell rate: recent weeks weigh more than old ones', () => {
  const r = wp.sellRate({ ...hist(56, i => (i < 28 ? 2 : 8), () => 100), asOf: ASOF });
  assert.ok(r.perDay > 2 && r.perDay < 4.5, String(r.perDay));
});
test('sell rate: with no stock record, a long silent stretch reads as out of stock', () => {
  const r = wp.sellRate({ sales: hist(56, i => (i >= 10 && i < 30 ? 0 : 5)).sales, stock: {}, asOf: ASOF });
  near(r.perDay, 5);
});
test('sell rate: nothing known gives no number, never zero demand', () => {
  const r = wp.sellRate({ sales: {}, stock: {}, asOf: ASOF });
  assert.equal(r.perDay, null); assert.equal(r.src, null);
});

const listing = (o) => ({ asin: 'L1', name: 'Liter', components: [{ asin: 'B1', per: 1 }], atAmazon: 0, onTheWay: 0, queued: 0, rate: { perDay: 10, sd: 0, src: 'own', days: 56 }, ...o });
const bottle = (o) => ({ asin: 'B1', name: 'Liter', onhand: 0, onOrder: 0, unitCost: 10, ...o });
const plan = (listings, bottles, opt) => wp.buildPlan({ asOf: ASOF, listings, bottles, opt: { z: 0, ...opt } });

test('plan: a slow bottle with years of stock is a stop, with the cash it ties up', () => {
  const p = plan([listing({ rate: { perDay: 1, sd: 0, src: 'own', days: 56 }, atAmazon: 200 })], [bottle({ onhand: 1000 })]);
  assert.equal(p.stop.length, 1); assert.equal(p.buy.length, 0);
  assert.equal(p.stop[0].extra, 1200 - 180); assert.equal(p.stop[0].cash, 10200);
});
test('plan: a fast bottle below lead time plus the order cycle is bought up to target', () => {
  const p = plan([listing({ atAmazon: 100 })], [bottle({ onhand: 50 })]);
  // 24 days lead + 30 days cycle = 540 needed, 150 held
  assert.equal(p.buy.length, 1); assert.equal(p.buy[0].qty, 390); assert.equal(p.buy[0].cost, 3900);
});
test('plan: a bottle with enough, but not too much, is left alone and says so', () => {
  const p = plan([listing({ atAmazon: 600 })], [bottle({ onhand: 200 })]);
  assert.equal(p.buy.length + p.stop.length, 0); assert.deepEqual(p.hold.map(h => [h.asin, h.coverDays]), [['B1', 80]]);
});
test('plan: bottles already ordered from Cosmoprof are not ordered twice', () => {
  const p = plan([listing({ atAmazon: 100 })], [bottle({ onhand: 50, onOrder: 390 })]);
  assert.equal(p.buy.length, 0); assert.equal(p.stop.length, 0);
});
test('plan: a duo uses its bottles, and its stock at Amazon counts as bottles', () => {
  const duo = listing({ asin: 'D1', components: [{ asin: 'B1', per: 1 }, { asin: 'B2', per: 2 }], atAmazon: 10, rate: { perDay: 1, sd: 0, src: 'own', days: 56 } });
  const p = plan([duo], [bottle(), bottle({ asin: 'B2' })]);
  const q = Object.fromEntries(p.buy.map(b => [b.asin, b.qty]));
  assert.equal(q.B1, 54 - 10); assert.equal(q.B2, 108 - 20);
});
test('plan: send fills Amazon to the send lead time plus the week, from bottles on the shelf only', () => {
  const p = plan([listing({ atAmazon: 100, queued: 20 })], [bottle({ onhand: 100 })]);
  // 17 days to reach Amazon + 30 = 470 needed; 120 covered; 80 free bottles
  assert.equal(p.send.length, 1); assert.equal(p.send[0].qty, 80); assert.equal(p.send[0].short, 270);
});
test('plan: two listings share the same free bottles, the emptier one first', () => {
  const a = listing({ asin: 'L1', atAmazon: 400 }), b = listing({ asin: 'L2', atAmazon: 0 });
  const p = plan([a, b], [bottle({ onhand: 100 })]);
  assert.deepEqual(p.send.map(s => [s.asin, s.qty]), [['L2', 100]]);
});
test('plan: no number for a listing means it is listed as unknown, never as a stop', () => {
  const p = plan([listing({ rate: { perDay: null, src: null, days: 0 } })], [bottle({ onhand: 500 })]);
  assert.equal(p.stop.length, 0); assert.equal(p.unknown.length, 1);
});
test('plan: a listing known to sell nothing while stocked is a stop', () => {
  const p = plan([listing({ rate: { perDay: 0, sd: 0, src: 'own', days: 56 }, atAmazon: 359 })], [bottle()]);
  assert.equal(p.stop.length, 1); assert.equal(p.stop[0].coverDays, null); assert.equal(p.stop[0].cash, 3590);
});
test('plan: a cash limit keeps what runs out first and says what it left out', () => {
  const ls = [listing({ asin: 'L1', atAmazon: 300 }), listing({ asin: 'L2', components: [{ asin: 'B2', per: 1 }], atAmazon: 0 })];
  const p = plan(ls, [bottle(), bottle({ asin: 'B2' })], { cashLimit: 5400 });
  assert.deepEqual(p.buy.map(b => b.asin), ['B2']); assert.equal(p.leftOut.length, 1); assert.equal(p.totals.buy, 5400);
});

test('sale: how deep to buy is the discount against the cost of holding, with a cap', () => {
  near(wp.saleMonths(0.2, 0.05, 12), 5, 1e-9);      // 0.2 / (0.8 * 0.05)
  assert.equal(wp.saleMonths(0.2, 0.01, 6), 6);       // capped
  assert.equal(wp.saleMonths(0, 0.02, 6), 0);
});
test('sale: before one, buy only what is needed to reach it', () => {
  // Sale in 20 days: cover 20 + 24 days lead = 440, holding 150.
  const p = plan([listing({ atAmazon: 100 })], [bottle({ onhand: 50 })], { sale: { start: '2026-07-20', discount: 0.2 } });
  assert.equal(p.buy[0].qty, 290); assert.equal(p.buy[0].waitForSale, true);
  // At the sale: 6 months = 1800, less the 240 left by then (440 - 200 sold)
  assert.equal(p.saleOrder[0].qty, 1800 - 240); assert.equal(p.saleOrder[0].cost, 1560 * 8);
});
test('sale: one that starts today is bought today, once', () => {
  const p = plan([listing({ atAmazon: 100 })], [bottle({ onhand: 50 })], { sale: { start: ASOF, discount: 0.2 } });
  assert.equal(p.buy.length, 0); assert.equal(p.saleOrder[0].qty, 1650);
});

const watch = (o) => ({ asin: 'L1', name: 'Duo', atAmazon: 500, onTheWay: 0, queued: 0, free: 0, rate: { perDay: 6, sd: 2, src: 'own', days: 56 }, ...hist(63, () => 6, () => 500), ...o });
const fire = (ls, o) => wp.alerts({ asOf: ASOF, listings: ls, sent: [], ...o });

test('alert: a steady seller that drops to almost nothing is caught on the third day', () => {
  const a = fire([watch(hist(63, i => (i < 3 ? 1 : 6), () => 500))]);
  assert.equal(a.length, 1); assert.equal(a[0].kind, 'stopped');
  assert.equal(fire([watch(hist(63, i => (i < 1 ? 1 : 6), () => 500))]).length, 0);
});
test('alert: an empty shelf is not a listing that stopped selling', () => {
  const a = fire([watch({ ...hist(63, i => (i < 3 ? 0 : 6), i => (i < 3 ? 0 : 500)), atAmazon: 0 })]);
  assert.ok(!a.some(x => x.kind === 'stopped'));
});
test('alert: a slow week for the whole store is not a stopped listing', () => {
  const slow = (asin) => watch({ asin, ...hist(63, i => (i < 5 ? 1 : 6), () => 500) });
  assert.equal(fire([slow('A'), slow('B'), slow('C'), slow('D')]).length, 0);
});
test('alert: a slow seller having a quiet week stays quiet', () => {
  assert.equal(fire([watch({ rate: { perDay: 0.3, sd: 0.5, src: 'own', days: 56 }, ...hist(63, i => (i > 7 && i % 3 === 0 ? 1 : 0), () => 50) })]).length, 0);
});
test('alert: running out before next Monday could fix it, with bottles on the shelf', () => {
  const a = fire([watch({ atAmazon: 100, free: 300 })]);       // 17 days left, 17 to arrive + 7 to wait
  assert.equal(a[0].kind, 'runout'); assert.equal(a[0].daysLeft, 16);
});
test('alert: not when it is already in this week\'s plan or on the way', () => {
  assert.equal(fire([watch({ atAmazon: 100, free: 300 })], { inPlan: ['L1'] }).length, 0);
  assert.equal(fire([watch({ atAmazon: 100, onTheWay: 400, free: 300 })]).length, 0);
});
test('alert: Amazon just ran out of something we have', () => {
  const a = fire([watch({ amazonSelling: false, amazonWasSelling: true })]);
  assert.equal(a[0].kind, 'amazonout');
  assert.equal(fire([watch({ amazonSelling: false, amazonWasSelling: false })]).length, 0);
  assert.equal(fire([watch({ amazonSelling: null, amazonWasSelling: true })]).length, 0);
});
test('alert: the same one is not sent again for two weeks', () => {
  const l = watch(hist(63, i => (i < 3 ? 1 : 6), () => 500));
  assert.equal(fire([l], { sent: [{ key: 'stopped:L1', day: dayAgo(5) }] }).length, 0);
  assert.equal(fire([l], { sent: [{ key: 'stopped:L1', day: dayAgo(15) }] }).length, 1);
});
test('alert: a stopped listing is never pushed out by busier warnings', () => {
  const busy = ['A', 'B', 'C'].map(asin => watch({ asin, atAmazon: 100, free: 300, rate: { perDay: 20, sd: 2, src: 'own', days: 56 } }));
  const a = fire([...busy, watch(hist(63, i => (i < 3 ? 1 : 6), () => 500))]);
  assert.equal(a.length, 3); assert.equal(a[0].kind, 'stopped');
});
test('sale: the cash limit covers the sale order too', () => {
  const ls = [listing({ atAmazon: 300 }), listing({ asin: 'L2', components: [{ asin: 'B2', per: 1 }] })];
  const p = plan(ls, [bottle(), bottle({ asin: 'B2' })], { sale: { start: ASOF, discount: 0.2 }, cashLimit: 15000 });
  assert.deepEqual(p.saleOrder.map(b => b.asin), ['B2']); assert.deepEqual(p.saleLeftOut.map(b => b.asin), ['B1']); assert.equal(p.totals.sale, 14400);
});
test('sell rate: a new listing with one day of stock on record is not "no demand"', () => {
  const r = wp.sellRate({ sales: {}, stock: { [dayAgo(0)]: 40 }, asOf: ASOF, peerAvg: 120 });
  near(r.perDay, 3); assert.equal(r.src, 'others');
});
test('sell rate: in stock for weeks and nothing sold is a real zero', () => {
  const r = wp.sellRate({ ...hist(56, () => 0, () => 40), asOf: ASOF, peerAvg: 120 });
  assert.equal(r.perDay, 0); assert.equal(r.src, 'own');
});
test('plan: bottles promised to a customer order are not sent or counted as stock', () => {
  const ls = [listing({ atAmazon: 100, queued: 10 })];
  const p = plan(ls, [bottle({ onhand: 50, free: 15 })]);   // 10 in prep, 25 promised
  assert.equal(p.send[0].qty, 15); assert.equal(p.buy[0].held, 125); assert.equal(p.buy[0].qty, 415);
  assert.equal(plan(ls, [bottle({ onhand: 20, free: 0 })]).send.length, 0);
});
test('plan: a bottle that sells inside a duo is still bought when it has no sales of its own', () => {
  const none = { perDay: null, sd: null, src: null, days: 0 };
  const ls = [listing({ rate: none }), listing({ asin: 'D1', components: [{ asin: 'B1', per: 1 }] })];
  const p = plan(ls, [bottle({ onhand: 50 })]);
  assert.equal(p.buy[0].qty, 490);
  // what it sells alone is not known, so a lot of it is never called too much
  assert.equal(plan(ls, [bottle({ onhand: 9000 })]).stop.length, 0);
});
test('sell rate: days whose sales were never read are left out, not taken as zero', () => {
  const h = hist(63, i => (i < 7 ? 0 : 10), () => 500), read = new Set(Object.keys(h.sales).filter(d => d <= dayAgo(7)));
  near(wp.sellRate({ ...h, read, asOf: ASOF }).perDay, 10);
  assert.equal(fire([watch({ ...h, read })]).length, 0);
  assert.equal(fire([watch(h)])[0].kind, 'stopped');   // the same days, read and really zero
});
test('sale: a purchase the cash limit left out does not shrink the sale order', () => {
  const p = plan([listing()], [bottle()], { sale: { start: '2026-07-30', discount: 0.8 }, cashLimit: 4000 });
  assert.equal(p.buy.length, 0); assert.equal(p.leftOut.length, 1); assert.equal(p.saleOrder[0].qty, 1800);
});
test('plan: a listing Amazon stopped gets no bottles and no alerts, and its stock still counts', () => {
  const ls = [listing({ asin: 'D1', stopped: true, atAmazon: 30 }), listing({ atAmazon: 100 })];
  const p = plan(ls, [bottle({ onhand: 60 })]);
  assert.deepEqual(p.send.map(s => [s.asin, s.qty]), [['L1', 60]]);
  assert.equal(p.buy[0].perDay, 10); assert.equal(p.buy[0].held, 190); assert.equal(p.unknown.length, 0);
  assert.equal(fire([watch({ ...hist(63, i => (i < 3 ? 0 : 6), () => 500), stopped: true })]).length, 0);
});
test('sale: sales are read through yesterday, but a sale is counted from today', () => {
  const sale = { start: '2026-07-01', discount: 0.2 };   // today; ASOF is yesterday
  const p = wp.buildPlan({ asOf: ASOF, today: '2026-07-01', listings: [listing()], bottles: [bottle()], opt: { z: 0, sale } });
  assert.equal(p.buy.length, 0); assert.equal(p.saleOrder[0].qty, 1800);
});
test('plan: what we ship ourselves is bought for, not sent to Amazon', () => {
  const p = plan([listing({ rate: { perDay: 0, sd: 0, src: 'own', days: 56 }, fbmPerDay: 5 })], [bottle({ onhand: 100 })]);
  assert.equal(p.send.length, 0); assert.equal(p.buy[0].perDay, 5); assert.equal(p.buy[0].qty, 5 * 54 - 100);
});

// The morning run itself, on a made-up database that only keeps the day claimed.
function desk({ on = true, fail = 0 } = {}) {
  let day = null, left = fail; const sent = [], saved = [];
  const pool = { query: async (sql, a) => {
    if (/INSERT INTO inv_cache/.test(sql)) { if (day === a[0]) return { rowCount: 0, rows: [] }; day = a[0]; return { rowCount: 1, rows: [{}] }; }
    if (/DELETE FROM inv_cache/.test(sql)) { day = null; return { rowCount: 1, rows: [] }; }
    if (/INSERT INTO inv_weekly_plans/.test(sql)) saved.push(a[0]);
    return { rowCount: 0, rows: /SELECT data FROM inv_cache/.test(sql) && a[0] === 'weekly_plan_settings' ? [{ data: { on } }] : [] };
  } };
  const { morning } = require('../weekly-plan')({ get() {}, post() {} }, { pool, ownerAuth() {}, saveCache: async () => {}, syncing: () => false, transitSplit: async () => ({}),
    sendAlert: async t => { sent.push(t); }, salesDay: ms => new Date(ms - 8 * 3600000).toISOString().slice(0, 10),
    buildPlanData: async () => { if (left-- > 0) throw new Error('database busy'); return { listings: [], bottles: [] }; } });
  return { morning, sent, saved };
}
test('morning: a run that fails is tried again the same morning, then done once', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2026-06-29T15:00:00Z') });   // Monday 8 AM in Phoenix
  const d = desk({ fail: 1 });
  await assert.rejects(d.morning()); assert.equal(d.saved.length, 0);
  await d.morning(); await d.morning();
  assert.deepEqual(d.saved, ['2026-06-29']); assert.equal(d.sent.length, 1);
});
test('morning: switched off, nothing is saved or sent', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2026-06-29T15:00:00Z') });
  const d = desk({ on: false }); await d.morning();
  assert.equal(d.saved.length + d.sent.length, 0);
});
test('plan: bottles labeled early are not on their way: they are sent first', () => {
  // 10 a day, 10 at Amazon: 470 to send
  const p = plan([listing({ atAmazon: 10, labeled: 300 })], [bottle({ onhand: 400, free: 100 })]);
  assert.equal(p.send[0].qty, 400); assert.equal(p.send[0].labeled, 300); assert.equal(p.send[0].have, 10);
  assert.equal(p.buy[0].held, 410);
  // another listing of the same bottle can't use them
  const q = plan([listing({ labeled: 300, rate: { perDay: 0, sd: 0, src: 'own', days: 56 } }), listing({ asin: 'L2' })], [bottle({ onhand: 400, free: 100 })]);
  assert.deepEqual(q.send.map(r => [r.asin, r.qty]), [['L2', 100]]);
});
