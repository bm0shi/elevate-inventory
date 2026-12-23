// FBM listings rules: how many each may show, the price that matches FBA, the shipping template, and what state a listing is in.
//
// Owner 12/23: "it must always match our FBA price (we have to follow map
// always) other than our repricing mechanism overnight" and "the shipping
// template we must use is called Migrated Template". No database, no Amazon.
const { skuKey, samePrice } = require('./reprice');

const HOLD_BACK = 2;                       // bottles of each item never listed
const TEMPLATE = 'Migrated Template';
const PREFIX = 'FBM-';                     // our FBM SKUs; nothing else is ever written to
const fbmSku = (asin) => PREFIX + asin;
const isFbmSku = (sku) => String(sku || '').toUpperCase().startsWith(PREFIX);

// Units each listing may show. A bottle is never promised twice: listings that
// share bottles (a single, its duos and packs) take one unit each in turn until
// their own most (`max`, null = no limit) or the bottles run out.
// listings: [{ asin, parts: [{ asin, per }], max }], free: { asin: bottles }.
function allocate(listings, free, holdBack = HOLD_BACK) {
  const left = {}, out = {};
  for (const l of listings) { out[l.asin] = 0; for (const p of l.parts) left[p.asin] = Math.max(0, (Number(free[p.asin]) || 0) - holdBack); }
  let open = listings.filter(l => l.parts.length);
  while (open.length) {
    open = open.filter(l => {
      if (l.max != null && out[l.asin] >= l.max) return false;
      if (!l.parts.every(p => left[p.asin] >= p.per)) return false;
      for (const p of l.parts) left[p.asin] -= p.per;
      out[l.asin]++;
      return true;
    });
  }
  return out;
}

// The price FBM must carry: our FBA price, except while the night repricer has
// it lowered; then the saved normal price. Right after the prices go back
// Amazon can still show the low one, so that is not believed either.
// rows: this night's inv_reprice rows, { sku, original_price, drop_price, restore_status }, newest first.
function matchPrice(live, fbaSku, rows) {
  const mine = (rows || []).filter(r => skuKey(r.sku) === skuKey(fbaSku));
  const down = mine.find(r => r.restore_status === 'pending');
  if (down && Number(down.original_price) > 0) return Number(down.original_price);
  const back = mine.find(r => ['restored', 'cleared'].includes(r.restore_status) && samePrice(live, Number(r.drop_price)));
  if (back && Number(back.original_price) > 0) return Number(back.original_price);
  return live > 0 ? live : null;
}

// Amazon wants a template's id, not its name; the product type schema has both.
function templateId(schema, name = TEMPLATE) {
  const v = (((((schema || {}).properties || {}).merchant_shipping_group || {}).items || {}).properties || {}).value || {};
  const lists = [v, ...(v.anyOf || []), ...(v.oneOf || [])].filter(x => Array.isArray(x.enum));
  const names = [];
  for (const x of lists) for (let i = 0; i < x.enum.length; i++) {
    const n = String((x.enumNames || [])[i] || '').trim();
    if (n) names.push(n);
    if (n.toLowerCase() === name.toLowerCase()) return { id: x.enum[i], names };
  }
  return { id: null, names };
}

// Per unit, before returns: price less Amazon's referral, our cost and the label.
function profit({ price, referralPct, cost, ship }) {
  if (!(price > 0) || cost == null || ship == null) return null;
  const fee = Math.max(0.3, price * (referralPct || 15) / 100);
  return Math.round((price - fee - cost - ship) * 100) / 100;
}

// What to call a listing on the screens.
function stateOf(r, pausedAll) {
  if (r.state === 'removed') return { key: 'none', text: '' };
  if (r.error && !r.on_amazon) return { key: 'problem', text: 'Problem' };
  if (pausedAll || r.state === 'paused') return { key: 'paused', text: r.sent_qty === 0 ? 'Paused' : 'Pausing…' };
  if (!r.on_amazon) return { key: 'waiting', text: 'Waiting for Amazon' };
  if (r.want_qty === 0) return { key: 'out', text: 'Out of stock' };
  if (r.buyable) return { key: 'live', text: 'Live' };
  return { key: 'waiting', text: 'Not live yet' };
}

module.exports = { HOLD_BACK, TEMPLATE, PREFIX, fbmSku, isFbmSku, allocate, matchPrice, templateId, profit, stateOf };
