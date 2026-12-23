// FBM listings rules: how many each may show, the price that matches FBA, the shipping template, and what state a listing is in.
//
// Owner 12/23: "it must always match our FBA price", the night drop too; "qty
// just copy whatever we show on hand" (Available, nothing held back); "the shipping
// template we must use is called Migrated Template". No database, no Amazon.
const { skuKey, samePrice } = require('./reprice');

const TEMPLATE = 'Migrated Template';
const PREFIX = 'FBM-';                     // our FBM SKUs; nothing else is ever written to
const SKU_MAX = 40;                        // Amazon's limit, prefix included (owner 12/23)
// The SKU a new listing gets. Workers read it to see what they are shipping, so
// every one has the same order (owner 12/23): FBM - DUO if it is one - size - name.
// FBM-33.8OZ-AWAPUHI-SHAMP, FBM-DUO-33.8OZ-AWAPUHI-SHAMP-COND. No count for a
// single or a pack ("duo is all thats important there"). Full words while they
// fit ("use most of the 40 characters"); too long: shorter words, then plain
// words go. Size, scent and what it is (shampoo or conditioner) stay.
const ALWAYS = { shampoo: 'SHAMP', conditioner: 'COND' };
const SHORTER = { lavender: 'LAV', moisturizing: 'MOIST', hydrating: 'HYDR', hydration: 'HYDR', volumizing: 'VOL', treatment: 'TREAT', strengthening: 'STRENGTH', smoothing: 'SMOOTH', protective: 'PROTECT', protection: 'PROTECT', protectant: 'PROTECT', clarifying: 'CLARIFY', detangler: 'DETANG', lightweight: 'LITE', invisiblewear: 'INVWEAR', original: 'ORIG', professional: 'PRO', repairing: 'REPAIR', thickening: 'THICK', eucalyptus: 'EUCA', peppermint: 'PEPMINT' };
const SKIP = new Set('a an and the with for of by in to from new duo pack bundle'.split(' '));
const WHAT = new Set('shampoo conditioner hairspray spray serum mask masque gel cream creme oil treatment lotion foam mousse wax paste pomade clay primer polish balm wash scrub butter detangler rinse color'.split(' '));
const words = s => String(s || '').toLowerCase().replace(/['’®™]/g, '').replace(/\banti[- ]/g, 'anti').split(/[^a-z0-9]+/).filter(w => w && !SKIP.has(w));
function sizeOf(name) {
  const m = [...String(name || '').matchAll(/(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|oz|ounces?|ml|liters?|litres?|l|gal(?:lons?)?)\b/gi)].pop();
  if (m) { const u = m[2].toLowerCase(); return m[1] + (/oz|ounce/.test(u) ? 'OZ' : u === 'ml' ? 'ML' : u[0] === 'g' ? 'GAL' : 'L'); }
  return /\b(liter|litre)\b/i.test(name) ? '1L' : /\bgallon\b/i.test(name) ? '1GAL' : '';
}
// parts: [{ asin, per }] as in allocate; n: 2, 3… when the plain one is taken.
function autoSku({ asin, name, variant, parts = [] }, n = 1) {
  const duo = parts.length === 2, pack = parts.length === 1 && parts[0].per > 1 ? parts[0].per : 0;
  const size = sizeOf(name), clean = String(name || '').replace(/\b(john )?paul mitchell( systems)?\b/gi, ' ');
  let title = clean.split(',')[0]; if (!words(title).length) title = clean;
  title = title.replace(/\b\d+(\.\d+)?\s*(fl\.?\s*oz|oz|ounces?|ml|liters?|litres?|l|gal(lons?)?)\b\.?/gi, ' ').replace(/\(?\b(pack of \w+|\d+[- ]?(pack|pk|count|ct))\b\)?/gi, ' ');
  let w = [...new Set(words(title))].filter(x => !(duo && x === 'set')).map(x => ({ x, s: ALWAYS[x] || x.toUpperCase(), keep: WHAT.has(x) }));
  for (const v of words(variant)) if (!w.some(y => y.x === v) && !size.toLowerCase().includes(v) && !/^(\d+|oz|fl|ml)$/.test(v)) w.push({ x: v, s: ALWAYS[v] || v.toUpperCase(), keep: true });
  // Two listings can't share a SKU: a pack whose single has it gets 3PK, anything else a number.
  const head = [duo ? 'DUO' : pack && n > 1 ? pack + 'PK' : '', size].filter(Boolean), num = pack ? n - 1 : n, tail = num > 1 ? [String(num)] : [];
  const make = () => PREFIX + [...head, ...w.map(y => y.s), ...tail].join('-'), over = () => make().length > SKU_MAX;
  // a shampoo + conditioner duo: DUO already says it, the line's name matters more
  if (over() && duo && w.some(y => y.x === 'shampoo') && w.some(y => y.x === 'conditioner')) w = w.filter(y => !ALWAYS[y.x]);
  for (let i = w.length - 1; i >= 0 && over(); i--) if (SHORTER[w[i].x]) w[i].s = SHORTER[w[i].x];
  while (over() && w.length > 1) {
    let i = w.length - 1; while (i > 0 && w[i].keep) i--;       // the first word names the line: last to go
    w.splice(i > 0 ? i : w.length - 1, 1);
  }
  if (w.length && over()) w[0].s = w[0].s.slice(0, w[0].s.length - (make().length - SKU_MAX));
  return w.length ? make() : PREFIX + [...head, asin, ...tail].join('-').slice(0, SKU_MAX - PREFIX.length);
}
// One typed by the owner. { sku } or { error }.
function cleanSku(v) {
  let s = String(v == null ? '' : v).trim().toUpperCase().replace(/\s+/g, '-');
  if (s && !s.startsWith(PREFIX)) s = PREFIX + s;
  if (s.length > SKU_MAX) return { sku: s, error: `The SKU is ${s.length} characters; Amazon allows ${SKU_MAX}, FBM- included.` };
  if (!/^FBM-[A-Z0-9][A-Z0-9._-]*$/.test(s)) return { sku: s, error: 'The SKU can only have letters, numbers, dots and dashes.' };
  return { sku: s };
}
const isFbmSku = (sku) => String(sku || '').toUpperCase().startsWith(PREFIX);

// Units each listing may show. A bottle is never promised twice: listings that
// share bottles (a single, its duos and packs) take one unit each in turn until
// their own most (`max`, null = no limit) or the bottles run out.
// listings: [{ asin, parts: [{ asin, per }], max }], free: { asin: bottles }.
function allocate(listings, free) {
  const left = {}, out = {};
  for (const l of listings) { out[l.asin] = 0; for (const p of l.parts) left[p.asin] = Math.max(0, (Number(free[p.asin]) || 0)); }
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

// The price FBM carries: our FBA price, night drop included (owner 12/23: "our
// repricer that is active nightly can adjust fbm prices also … just keep same
// as fba listings"). Amazon can show the old price for a while after a change,
// so the repricer's own row settles it: just dropped = the low price, just put
// back = the normal one (FBM must not stay low past the slot: MAP).
// rows: recent inv_reprice rows, { sku, original_price, drop_price, outcome, restore_status, dropped_at }, newest first.
function matchPrice(live, fbaSku, rows, now = Date.now()) {
  if (!(live > 0)) return null;
  const r = (rows || []).find(x => skuKey(x.sku) === skuKey(fbaSku));
  if (r) {
    const orig = Number(r.original_price), low = Number(r.drop_price);
    if (r.restore_status === 'pending' && r.outcome === 'dropped' && samePrice(live, orig) && low > 0 && now - new Date(r.dropped_at).getTime() < 15 * 60000) return low;
    if (['restored', 'cleared'].includes(r.restore_status) && samePrice(live, low) && orig > 0) return orig;
  }
  return live;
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

module.exports = { TEMPLATE, PREFIX, SKU_MAX, autoSku, cleanSku, isFbmSku, allocate, matchPrice, templateId, profit, stateOf };
