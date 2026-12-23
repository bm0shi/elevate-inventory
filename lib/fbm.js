// FBM orders off warehouse stock (owner 11/4: "is there a way to see what
// items I sell FBM and deduct it from my prelabeled items or on hand, or do I
// need to manually do that" → "go back one week and remove it from anywhere:
// pending prep, prelabeled, on hand or prepped and ready").
//
// Every unit we ship ourselves leaves the shelf, so it comes off On Hand.
// Prepped & Ready, pre-labeled and Pending Prep are parts of On Hand set aside
// for something, so the sold unit is taken where it disturbs the least:
//   1. free stock (on hand not set aside for anything),
//   2. pre-labeled (labelled, not part of any shipment),
//   3. Pending Prep jobs of that listing (not built yet: pre-label jobs, then
//      the next batch, then open jobs, a job someone is working last),
//   4. Prepped & Ready (set aside for a shipment).
// Whatever isn't found anywhere is NOT taken off (the count would go below
// zero); it's reported so the count can be fixed by hand.
//
// planTake(need, { free, prelabel, pending: [{ id, qty }] in order, ready })
// → { free, prelabel, pending: [{ id, take }], ready, taken, short }.
function planTake(need, have) {
  let left = Math.max(0, Math.floor(Number(need) || 0));
  const take = (avail) => { const t = Math.max(0, Math.min(left, Math.floor(Number(avail) || 0))); left -= t; return t; };
  const out = { free: take(have.free), prelabel: take(have.prelabel), pending: [], ready: 0 };
  for (const j of (have.pending || [])) { const t = take(j.qty); if (t > 0) out.pending.push({ id: j.id, take: t }); }
  out.ready = take(have.ready);
  out.short = left;
  out.taken = Math.max(0, Math.floor(Number(need) || 0)) - left;
  return out;
}

// Where it came from, in words for the Activity log.
function takenText(p) {
  const pend = (p.pending || []).reduce((n, j) => n + j.take, 0);
  const parts = [];
  if (p.free) parts.push(p.free + ' from the shelf');
  if (p.prelabel) parts.push(p.prelabel + ' pre-labeled');
  if (pend) parts.push(pend + ' from Pending Prep');
  if (p.ready) parts.push(p.ready + ' from Prepped & Ready');
  return parts.join(', ');
}

// Bottles held for FBM orders that haven't shipped (inv_fbm_holds), as SQL for a
// free-stock sum: every place that works out free stock subtracts it. A duo or
// pack holds its bottles. `asin` is a column or $n from our own code, never user text.
const heldSql = (asin) => `(COALESCE((SELECT SUM(fh.qty) FROM inv_fbm_holds fh WHERE fh.state='held' AND fh.product_asin=${asin} AND NOT EXISTS (SELECT 1 FROM inv_bundles fb WHERE fb.bundle_asin=fh.product_asin)),0)`
  + ` + COALESCE((SELECT SUM(fh.qty * COALESCE(fb.qty,1)) FROM inv_fbm_holds fh JOIN inv_bundles fb ON fb.bundle_asin=fh.product_asin WHERE fh.state='held' AND fb.component_asin=${asin}),0))`;

// Orders API (2026-01-01) orders → one line per order + SKU + ASIN:
// { order, sku, asin, qty, ts, shipBy, price (one unit, or null), state: 'open' | 'shipped' | 'cancelled' }.
// A part-shipped line stays open, for all of it, until the rest has left. A
// pending order (payment not cleared) is open too: Amazon already sold it.
function orderLines(orders) {
  const out = [];
  for (const o of orders || []) {
    const f = o.fulfillment || {}, st = String(f.fulfillmentStatus || '').toUpperCase(), ts = Date.parse(o.createdTime);
    if (!o.orderId || isNaN(ts) || !st || (f.fulfilledBy && f.fulfilledBy !== 'MERCHANT')) continue;
    const by = {};
    for (const i of o.orderItems || []) {
      const p = i.product || {}, sku = String(p.sellerSku || '').trim(), asin = String(p.asin || '').trim();
      if (!sku && !asin) continue;
      const x = by[sku + '|' + asin] = by[sku + '|' + asin] || { sku, asin, ordered: 0, sent: 0, left: 0, counted: true, price: null };
      const q = i.fulfillment || {};
      x.ordered += Number(i.quantityOrdered) || 0;
      const pr = Number(((p.price || {}).unitPrice || {}).amount); if (pr > 0) x.price = pr;
      if (q.quantityFulfilled == null || q.quantityUnfulfilled == null) x.counted = false;
      else { x.sent += Number(q.quantityFulfilled) || 0; x.left += Number(q.quantityUnfulfilled) || 0; }
    }
    for (const x of Object.values(by)) {
      let state = 'open', qty = x.ordered;
      if (st === 'CANCELLED' || st === 'UNFULFILLABLE' || x.ordered <= 0) state = 'cancelled';
      else if (st === 'SHIPPED' || (x.counted && x.sent > 0 && x.left === 0)) { state = 'shipped'; if (x.counted && x.sent > 0) qty = x.sent; }
      out.push({ order: o.orderId, sku: x.sku, asin: x.asin, qty, ts, shipBy: (f.shipByWindow && f.shipByWindow.latestDateTime) || null, state, price: x.price });
    }
  }
  return out;
}

module.exports = { planTake, takenText, heldSql, orderLines };
