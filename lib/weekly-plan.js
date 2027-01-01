// ============================================================
// THE MONDAY BUYING PLAN and the urgent alerts between plans (owner 1/1:
// "lets do weekly"). What to buy, what to send to Amazon, what to stop
// buying, and how deep to go at a Cosmoprof sale. Pure: weekly-plan.js reads
// the database and passes the numbers here. Nothing here orders or moves stock.
//
// Different from Suggested Orders on purpose: that plans on 75% of the OTHER
// sellers' average even when we sell more (lib/forecast.js peerRate), so the
// fastest bottles run out. This plans on what we sold per day WHILE WE HAD
// STOCK, and uses the other sellers only when we haven't been in stock long
// enough to know. Suggested Orders is unchanged; the screen shows both.
// ============================================================

const CFG = {
  window: 56, halfLife: 28,     // days of our own sales read, newest weighing most
  minDays: 14,                  // in-stock days needed before our own sales are trusted
  silentRun: 7,                 // no stock record + this many days of nothing = taken as out of stock
  peerSafety: 0.75,             // the owner's rule for the other sellers' average
  supplierDays: 7, prepDays: 3, amazonDays: 14,   // order to shelf; amazonDays is the real check-in time when known
  cycleDays: 30,                // stock to hold on top of the lead time
  z: 1,                         // spare stock, in spreads of demand over the lead time
  stopDays: 180,                // more than this is money sitting still
  saleCapMonths: 6, holdingPerMonth: 0.02, saleSoonDays: 45,
  alert: { windows: [3, 5, 7, 14], minExpected: 8, share: 0.35, chance: 1e-4, waitDays: 7, quietDays: 14, minPerDay: 1, max: 3 },
};
const DAY = 86400000;
const dayAt = (asOf, back) => new Date(Date.parse(asOf + 'T00:00:00Z') - back * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);

// The days we could have sold, newest first: [{ back, units }]. A day with
// sales counts whatever the snapshot says (stock sold out before it was taken).
// `read`: the days whose sales we have (a Set; absent = all). A day Amazon's
// report never covered is left out: it is not a day with no sales.
function openDays({ sales, stock, read, asOf }, from, to) {
  const all = [];
  for (let b = from; b < to; b++) { const d = dayAt(asOf, b); if (!read || read.has(d)) all.push({ back: b, units: (sales && sales[d]) || 0, stock: stock ? stock[d] : undefined }); }
  for (let i = 0; i < all.length;) {
    let j = i; while (j < all.length && !all[j].units && all[j].stock === undefined) j++;
    // Also when nothing ever sold: days we know nothing about can't show that
    // a new listing has no demand.
    if (j - i >= CFG.silentRun) for (let k = i; k < j; k++) all[k].out = true;
    i = Math.max(j, i + 1);
  }
  return all.filter(x => x.units > 0 || (x.stock !== undefined ? x.stock > 0 : !x.out));
}

// Units a day we sell of a listing while it's in stock.
function sellRate({ sales, stock, read, asOf, peerAvg, fallbackMonthly }, cfg = CFG) {
  const known = (sales && Object.keys(sales).length) || (stock && Object.keys(stock).length);
  const days = known ? openDays({ sales, stock, read, asOf }, 0, cfg.window) : [];
  if (days.length >= cfg.minDays) {
    let w = 0, s = 0;
    for (const d of days) { const k = Math.pow(0.5, d.back / cfg.halfLife); w += k; s += k * d.units; }
    const perDay = s / w;
    let v = 0; for (const d of days) v += Math.pow(0.5, d.back / cfg.halfLife) * (d.units - perDay) ** 2;
    return { perDay, sd: Math.sqrt(v / w), src: 'own', days: days.length };
  }
  const guess = (m, src) => ({ perDay: m / 30, sd: Math.sqrt(m / 30), src, days: days.length });
  if (peerAvg > 0) return guess(peerAvg * cfg.peerSafety, 'others');
  if (fallbackMonthly > 0) return guess(fallbackMonthly, 'estimate');
  return { perDay: null, sd: null, src: null, days: days.length };
}

// Months worth buying at a sale: the saving on a bottle bought early against
// what it costs to hold it, never past the cap.
function saleMonths(discount, holdingPerMonth, cap) {
  if (!(discount > 0) || discount >= 1) return 0;
  return Math.min(cap, holdingPerMonth > 0 ? discount / ((1 - discount) * holdingPerMonth) : cap);
}

// listings: { asin, name, components: [{ asin, per }], atAmazon, onTheWay, queued, rate,
//             queued (in prep for a shipment), labeled (pre-labeled for this listing,
//             no shipment yet: here to send, first),
//             stopped (Amazon won't let us sell it: its stock counts, its sales don't),
//             fbmPerDay (sold but shipped by us: bought for, never sent; not in rate) }
// bottles:  { asin, name, onhand (queued for prep included), free (not in prep or
//             promised to an FBM order; worked out from prep alone when absent), onOrder, unitCost }
// asOf: the last day of sales read. today: what a sale date is counted from.
// opt: any CFG value, plus cashLimit and sale: { start, discount }.
function buildPlan({ asOf, today = asOf, listings, bottles, opt }) {
  const c = Object.assign({}, CFG, opt || {});
  const sendLead = c.prepDays + c.amazonDays, lead = c.supplierDays + sendLead;
  const need = (perDay, sd, days) => perDay * days + c.z * sd * Math.sqrt(days);
  const byBottle = {};
  for (const b of bottles) byBottle[b.asin] = { b, perDay: 0, varDay: 0, atAmazon: 0, queued: 0, unknown: false, listings: [] };
  const unknown = [];
  for (const l of listings) {
    if (l.rate.perDay == null && !l.stopped) unknown.push({ asin: l.asin, name: l.name, held: l.atAmazon + l.onTheWay });
    for (const k of l.components) {
      const x = byBottle[k.asin]; if (!x) continue;
      x.listings.push(l.asin); x.atAmazon += (l.atAmazon + l.onTheWay) * k.per; x.queued += (l.queued + (l.labeled || 0)) * k.per;
      if (l.stopped) continue;
      if (l.fbmPerDay > 0) { x.perDay += l.fbmPerDay * k.per; x.varDay += l.fbmPerDay * k.per ** 2; }
      if (l.rate.perDay == null) x.unknown = true;
      else { x.perDay += l.rate.perDay * k.per; x.varDay += (l.rate.sd * k.per) ** 2; }
    }
  }

  // Send: what Amazon needs to last until next month's shipment lands, out of
  // bottles on the shelf that aren't already in prep or promised. Emptiest listing first.
  const free = {}; for (const a in byBottle) { const x = byBottle[a]; free[a] = x.b.free ?? Math.max(0, x.b.onhand - x.queued); }
  const send = [];
  const wants = listings.filter(l => l.rate.perDay > 0 && !l.stopped).map(l => {
    const have = l.atAmazon + l.onTheWay + l.queued;
    return { l, have, cover: have / l.rate.perDay, want: Math.ceil(need(l.rate.perDay, l.rate.sd, sendLead + c.cycleDays) - have - 1e-9) };
  }).filter(x => x.want > 0).sort((a, b) => a.cover - b.cover);
  for (const { l, have, cover, want } of wants) {
    const ready = l.labeled || 0, can = ready + Math.min(...l.components.map(k => Math.floor((free[k.asin] || 0) / k.per)));
    const qty = Math.min(want, can);
    if (!(qty > 0)) continue;
    const labeled = Math.min(ready, qty);
    for (const k of l.components) free[k.asin] -= (qty - labeled) * k.per;
    send.push({ asin: l.asin, name: l.name, qty, labeled, short: want - qty, have, coverDays: cover, perDay: l.rate.perDay, src: l.rate.src });
  }

  const buy = [], stop = [], hold = [], saleOrder = [], sale = c.sale && c.sale.start ? c.sale : null;
  const toSale = sale ? daysBetween(today, sale.start) : null;
  const saleNear = sale != null && toSale >= 0 && toSale <= c.saleSoonDays;
  const soonest = (p, q) => (p.coverDays ?? Infinity) - (q.coverDays ?? Infinity);
  // A cash limit keeps whole lines, what runs out first, and names the rest.
  const fit = rows => {
    rows.sort(soonest);
    if (!(c.cashLimit > 0)) return [rows, []];
    let left = c.cashLimit; const yes = [], no = [];
    for (const r of rows) { if ((r.cost || 0) <= left) { yes.push(r); left -= r.cost || 0; } else no.push(r); }
    return [yes, no];
  };
  const moving = [];
  for (const a in byBottle) {
    // Bottles promised to an FBM order are as good as sold: not stock we hold.
    const x = byBottle[a], b = x.b, shelf = b.free == null ? b.onhand : Math.min(b.onhand, b.free + x.queued);
    const held = shelf + b.onOrder + x.atAmazon, cost = b.unitCost;
    // No honest number at all: never a buy or a stop. When only some of its
    // listings are unknown, what the others sell is the least it needs: enough
    // to buy on, never enough to call it overstocked.
    if (!x.listings.length || (x.unknown && !(x.perDay > 0))) continue;
    const row = { asin: a, name: b.name, held, perDay: x.perDay, coverDays: x.perDay > 0 ? held / x.perDay : null, unitCost: cost };
    const extra = Math.floor(held - x.perDay * c.stopDays);
    if (extra > 0 && !x.unknown) { stop.push({ ...row, extra, cash: cost != null ? extra * cost : null }); continue; }
    moving.push(row);
    const qty = saleNear && toSale <= 0 ? 0
      : Math.ceil(need(x.perDay, Math.sqrt(x.varDay), lead + (saleNear ? Math.min(toSale, c.cycleDays) : c.cycleDays)) - held - 1e-9);
    if (qty > 0) buy.push({ ...row, qty, cost: cost != null ? qty * cost : null, waitForSale: saleNear });
    else hold.push(row);
  }
  const [kept, leftOut] = fit(buy);
  // The sale order comes second: only what is really bought now is there by then.
  if (saleNear) {
    const bought = {}; for (const r of kept) bought[r.asin] = r.qty;
    const months = saleMonths(sale.discount, c.holdingPerMonth, c.saleCapMonths);
    for (const row of moving) {
      const qty = Math.ceil(row.perDay * 30 * months - Math.max(0, row.held + (bought[row.asin] || 0) - row.perDay * toSale) - 1e-9);
      if (qty > 0) saleOrder.push({ ...row, qty, months, cost: row.unitCost != null ? qty * row.unitCost * (1 - sale.discount) : null });
    }
  }
  const [saleKept, saleLeftOut] = fit(saleOrder);
  hold.sort(soonest); stop.sort((p, q) => (q.cash || 0) - (p.cash || 0));
  const sum = (rows, k) => rows.reduce((n, r) => n + (r[k] || 0), 0);
  return { asOf, buy: kept, leftOut, send, stop, hold, saleOrder: saleKept, saleLeftOut, unknown, lead, sendLead,
    totals: { buy: sum(kept, 'cost'), stuck: sum(stop, 'cash'), sale: sum(saleKept, 'cost'), sendUnits: sum(send, 'qty') } };
}

// Chance of selling this few or fewer when `mean` were due (Poisson).
function chanceOfSoFew(n, mean) {
  let term = Math.exp(-mean), sum = term;
  for (let i = 1; i <= n; i++) { term *= mean / i; sum += term; }
  return Math.min(1, sum);
}

// Sold and due over the last `k` days, or null unless it was in stock on all of them.
function lately(l, asOf, k) {
  const now = openDays({ sales: l.sales, stock: l.stock, read: l.read, asOf }, 0, k);
  if (now.length < k) return null;
  const before = openDays({ sales: l.sales, stock: l.stock, read: l.read, asOf }, k, k + CFG.window);
  if (before.length < CFG.minDays) return null;
  const sum = a => a.reduce((n, d) => n + d.units, 0);
  return { sold: sum(now), due: sum(before) / before.length * k };
}
const median = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Only what waiting for Monday would cost money on. listings as for
// buildPlan plus { sales, stock, free, amazonSelling, amazonWasSelling };
// inPlan: listings Monday's plan already sends; sent: [{ key, day }].
function alerts({ asOf, listings, sent, inPlan, opt }) {
  const c = Object.assign({}, CFG, opt || {}), A = c.alert, sendLead = c.prepDays + c.amazonDays, out = [];
  const planned = new Set(inPlan || []);
  const recent = new Set((sent || []).filter(s => daysBetween(s.day, asOf) < A.quietDays).map(s => s.key));
  const add = (kind, l, x) => { const key = kind + ':' + l.asin; if (!recent.has(key)) out.push({ key, kind, asin: l.asin, name: l.name, ...x }); };
  const seen = {};
  for (const k of A.windows) seen[k] = listings.map(l => lately(l, asOf, k));
  for (let i = 0; i < listings.length; i++) {
    const l = listings[i], r = l.rate.perDay || 0;
    if (l.stopped) continue;
    for (const k of A.windows) {
      const x = seen[k][i]; if (!x) continue;
      // The whole store slowing down isn't this listing's problem.
      const others = seen[k].filter((y, j) => j !== i && y && y.due >= 3).map(y => y.sold / y.due);
      const due = x.due * (others.length >= 3 ? Math.min(1, median(others)) : 1);
      if (due >= A.minExpected && x.sold <= due * A.share && chanceOfSoFew(x.sold, due) < A.chance) {
        add('stopped', l, { days: k, sold: x.sold, due: Math.round(due), held: l.atAmazon, weight: due / k }); break;
      }
    }
    const left = r > 0 ? (l.atAmazon + l.onTheWay + l.queued) / r : Infinity;
    if (r >= A.minPerDay && l.free > 0 && left < sendLead + A.waitDays && !planned.has(l.asin))
      add('runout', l, { daysLeft: Math.floor(left), sendDays: sendLead, free: l.free, weight: r });
    if (l.amazonWasSelling === true && l.amazonSelling === false && l.atAmazon > 0)
      add('amazonout', l, { held: l.atAmazon, free: l.free, weight: r });
  }
  const first = { stopped: 0, runout: 1, amazonout: 2 };
  return out.sort((a, b) => first[a.kind] - first[b.kind] || b.weight - a.weight).slice(0, A.max);
}

module.exports = { CFG, sellRate, saleMonths, buildPlan, alerts };
