// BRAND FINDER (owner 11/8): brands Cosmoprof carries that are worth adding
// on Amazon. The owner's rule: the brand's listings let 3+ third-party
// sellers on, and the brand sells at least 100 a day. The brand list comes
// from Cosmoprof (pasted, or copied by Claude in Chrome on the owner's
// computer, since the site needs their login); Keepa and Amazon's offers
// answer the rest. Pure: no database or network here.

// Pasted text → brand names: one per line or comma-separated, counts and
// bullets stripped ("Paul Mitchell (312)", "• Redken"), duplicates dropped
// case-insensitively, first spelling kept.
function parseBrands(text) {
  const seen = new Set(), out = [];
  // counts first: "(1,204)" holds a comma that would split the line
  for (let raw of String(text || '').replace(/\(\s*\d[\d,]*\s*\)/g, '').split(/[\n\r,;]+/)) {
    let b = raw.replace(/^[\s•\-–*·\d.)]+(?=[A-Za-z])/, '').replace(/\s*\(\s*\d[\d,]*\s*\)\s*$/, '').replace(/\s+/g, ' ').trim();
    if (b.length < 2 || b.length > 60) continue;
    if (/^(brands?|shop all|view all|all brands|a-z|new|sale)$/i.test(b)) continue;
    const k = b.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k); out.push(b);
  }
  return out;
}

// SPELLINGS TO TRY (owner 11/8: "John Paul Mitchell Systems" found nothing —
// Amazon's brand is "Paul Mitchell"; Keepa's brand filter is an exact
// match). Cosmoprof's company names → the names Amazon listings carry:
// company suffixes dropped ("Professional(s)", "Systems", "Inc", "Hair
// Care"…), a leading "The" dropped, a coded first word kept alone ("K18",
// "ACTIIV"), the last two words of a 3+ word name ("Paul Mitchell"), plus a
// few known families and whatever the owner typed for the brand.
const SUFFIX = /\s+(professionals?|pro|systems?|inc\.?|co\.?|company|corp\.?|corporation|llc|ltd\.?|international|intl|usa|us|group|brands?|labs?|laboratories|products|cosmetics|beauty|salon|hair\s*care|haircare|hair\s*science|hairscience|hair|biomimetic|by\s+.+)$/i;
const KNOWN = {
  'john paul mitchell systems': ['Paul Mitchell', 'Tea Tree', 'Awapuhi Wild Ginger', 'MITCH', 'Paul Mitchell Neon', 'Paul Mitchell Clean Beauty'],
  'paul mitchell': ['Paul Mitchell', 'Tea Tree', 'Awapuhi Wild Ginger', 'MITCH'],
  'wella professionals': ['Wella', 'Wella Professionals', 'Wella Professional'],
  'loreal professionnel': ['L\'Oreal Professionnel', 'L\'Oreal Paris', 'L\'Oréal Professionnel'],
  "l'oreal professionnel": ['L\'Oreal Professionnel', 'L\'Oréal Professionnel'],
  'sebastian professional': ['Sebastian', 'Sebastian Professional'],
  'kenra professional': ['Kenra', 'Kenra Professional'],
  'k18 biomimetic hairscience': ['K18', 'K18 Biomimetic Hairscience'],
};
function brandVariants(name, extra) {
  const out = [], seen = new Set();
  const add = v => { v = String(v || '').replace(/\s+/g, ' ').trim(); const k = v.toLowerCase(); if (v.length >= 2 && !seen.has(k)) { seen.add(k); out.push(v); } };
  const base = String(name || '').trim();
  add(base);
  for (const x of (extra || [])) add(x);
  for (const x of (KNOWN[base.toLowerCase()] || [])) add(x);
  let s = base.replace(/^the\s+/i, '');
  add(s);
  for (let i = 0; i < 3 && SUFFIX.test(s); i++) { s = s.replace(SUFFIX, '').trim(); add(s); }
  const w = s.split(' ');
  if (w.length >= 3) add(w.slice(-2).join(' '));
  // A coded first word alone (K18, ACTIIV) — but not when the whole name is in
  // capitals, where every word looks coded ("JOHN" from JOHN PAUL MITCHELL).
  const allCaps = /[A-Z]{3,}/.test(base) && base === base.toUpperCase();
  if (w.length >= 2 && (/\d/.test(w[0]) || (!allCaps && /^[A-Z]{3,}$/.test(w[0])))) add(w[0]);
  // Cosmoprof's list writes some brands in capitals ("REDAVID", owner 11/17);
  // Amazon's brand is "Redavid". Keepa's brand filter is an exact match, so
  // also send the name as Amazon usually writes it (the spellings above are
  // only told apart ignoring case, which would drop this one).
  // Placed right after the name itself, so Keepa's 12-spelling cap never cuts it.
  if (allCaps && !/\d/.test(base)) {
    const t = base.toLowerCase().replace(/(^|[\s\-&/])([a-z])/g, (m, a, b) => a + b.toUpperCase());
    if (!out.includes(t)) out.splice(1, 0, t);
  }
  return out;
}
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Does a listing's (or seller's) name belong to the brand? Normalized
// containment either way against any spelling of 4+ characters.
function matchesBrand(name, variants) {
  const n = norm(name); if (!n) return false;
  return (variants || []).some(v => { const x = norm(v); return x.length >= 4 ? (n.includes(x) || x.includes(n) && n.length >= 4) : n === x; });
}

// Third-party sellers on one listing from Keepa's new-offer count, less
// Amazon when Amazon has an offer of its own (when the real offers weren't read).
function thirdPartySellers(p) {
  if (!p || p.offerCount == null) return null;
  return Math.max(0, p.offerCount - (p.amazonSelling ? 1 : 0));
}

// One listing's units a day: Amazon's "bought in past month" ÷ 30, else
// Keepa's count of sales-rank drops in 30 days ÷ 30 (each drop is at least
// one sale, so it's a floor too; owner 11/8: listings without the badge
// counted as 0, Medicool read 29 of 30 at 0). → { perDay, est }.
function unitsPerDay(p) {
  if (p && p.monthlySold > 0) return { perDay: p.monthlySold / 30, est: false };
  if (p && p.rankDrops30 > 0) return { perDay: p.rankDrops30 / 30, est: true };
  return { perDay: 0, est: false };
}

// The brand selling on its own listings (owner 11/8: "I meant the actual
// brand selling on there"): from each read listing's real offers
// ({ asin: { sellers: [{ id, bb }] } }, Amazon's getItemOffers) and the
// sellers' names (Keepa), a seller whose name matches the brand. → { sells,
// sellers: [{ id, name, listings, buyBox }], checked }.
function brandSellers(offers, names, variants, amazonId) {
  const by = {}; let checked = 0;
  for (const o of Object.values(offers || {})) {
    if (!o || !Array.isArray(o.sellers)) continue;
    checked++;
    for (const s of o.sellers) {
      if (!s.id || s.id === amazonId) continue;
      const nm = (names || {})[s.id];
      if (!nm || !matchesBrand(nm, variants)) continue;
      const x = by[s.id] = by[s.id] || { id: s.id, name: nm, listings: 0, buyBox: 0 };
      x.listings++; if (s.bb) x.buyBox++;
    }
  }
  const sellers = Object.values(by).sort((a, b) => b.listings - a.listings);
  return { sells: sellers.length > 0, sellers, checked };
}

// A listing's retail price (owner 11/9, "add retail prices so I can filter
// out low cost ones"): the Buy Box from Amazon's offers when they were read,
// else Keepa's Buy Box, lowest FBA offer, lowest new offer, Amazon's own.
function retailPrice(p, real) {
  for (const v of [real && real.bbPrice, p && p.buyBoxPrice, p && p.newFbaPrice, p && p.newPrice, p && p.amazonPrice]) if (v > 0) return v;
  return null;
}
const median = list => { const a = list.filter(x => x > 0).sort((x, y) => x - y); if (!a.length) return null; const m = Math.floor(a.length / 2); return Math.round((a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2) * 100) / 100; };

// Amazon's share of a listing's Buy Box (owner 12/19: "Amazon's Buy Box
// share is 75% or less"). Keepa's 90-day figure when the listing was read
// with it ('keepa'); else none when Amazon has no offer and hasn't had one;
// else an ESTIMATE from how much of the last 90 days Amazon was in stock
// (it wins about 95% of the time it is, lib/smartscout.js), marked 'instock';
// else unknown. → { pct (0..100 or null), src }.
const AMAZON_WIN_WHEN_IN_STOCK = 0.95;
function amazonShare(p) {
  if (!p) return { pct: null, src: 'unknown' };
  if (p.amazonBuyBoxPct != null) return { pct: Math.round(Number(p.amazonBuyBoxPct)), src: 'keepa' };
  if (p.amazonOOS != null) {
    if (p.amazonOOS >= 99 && !p.amazonSelling) return { pct: 0, src: 'none' };
    return { pct: Math.round((100 - Math.min(100, Math.max(0, p.amazonOOS))) * AMAZON_WIN_WHEN_IN_STOCK), src: 'instock' };
  }
  if (p.amazonSelling === false) return { pct: 0, src: 'none' };
  return { pct: null, src: 'unknown' };
}

// THE OWNER'S THREE RULES for a new brand's listing (12/19: "we only want
// listings where the manufacturer/brand itself is not selling, there are at
// least 2–3 other third-party sellers, and Amazon's Buy Box share is 75% or
// less"), each a hard filter; the volume threshold comes after, on the
// listings that pass. l: a scored listing row. → null when it passes, else
// the first rule it fails, in words.
function failsRule(l, o) {
  if (!l.open) return l.thirdParty == null ? 'sellers not read' : 'under ' + o.minSellers + ' third-party sellers';
  if (l.brandSells === true) return 'the brand sells it itself';
  if (l.brandSells !== false) return 'the brand\'s own selling wasn\'t read';
  if (l.amazonPct == null) return 'Amazon\'s Buy Box share not known';
  if (l.amazonPct > o.maxAmazonPct) return 'Amazon has ' + l.amazonPct + '% of the Buy Box' + (l.amazonSrc === 'instock' ? ' (estimate)' : '');
  return null;
}
// A brand's totals over the listings that pass (also used by priceCut).
function passTotals(rows, o) {
  const pass = rows.filter(r => r.pass), sum = list => Math.round(list.reduce((n, r) => n + (r.perDay || 0), 0) * 10) / 10;
  const az = pass.map(r => r.amazonPct).filter(x => x != null);
  return { pass: pass.length, passPerDay: sum(pass), passRevenuePerDay: Math.round(pass.reduce((n, r) => n + (r.perDay || 0) * (r.price || 0), 0)),
    passAmazonPct: az.length ? Math.round(az.reduce((n, x) => n + x, 0) / az.length) : null, passEst: pass.filter(r => r.amazonSrc === 'instock').length,
    qualifies: pass.length > 0 && sum(pass) >= o.minPerDay };
}

// One brand's listings (Keepa products, keepa.js simplify) → its score.
// A listing is OPEN with minSellers+ third-party sellers: from its real
// offers when read (sellers other than Amazon and the brand's own store),
// else Keepa's count. A listing PASSES when it is open, the brand isn't
// selling on it and Amazon's Buy Box share is maxAmazonPct or less
// (failsRule). The brand qualifies when its passing listings sell
// minPerDay+ a day together. ctx.brandSells: whether the brand's store was
// seen on the listings whose real offers were read (null = not read); a
// listing not read takes "not selling" only from a clean read of the others.
function scoreBrand(brand, products, opt, ctx) {
  const o = Object.assign({ minSellers: 3, minPerDay: 100, maxAmazonPct: 75 }, opt || {});
  const c = ctx || {}, variants = c.variants || [brand], offers = c.offers || {}, own = new Set(c.brandSellerIds || []), amazonId = c.amazonId || 'ATVPDKIKX0DER';
  const mine = (products || []).filter(p => p && (!p.brand || matchesBrand(p.brand, variants)));
  const rows = mine.map(p => {
    const real = offers[p.asin] && Array.isArray(offers[p.asin].sellers) ? offers[p.asin] : null;
    const tp = real ? real.sellers.filter(s => s.id !== amazonId && !own.has(s.id)).length : thirdPartySellers(p);
    const u = unitsPerDay(p), az = amazonShare(p);
    const row = { asin: p.asin, title: p.title, brandOnAmazon: p.brand || null, image: p.image, price: retailPrice(p, real), rank: p.salesRank, monthlySold: p.monthlySold,
      perDay: Math.round(u.perDay * 10) / 10, est: u.est, thirdParty: tp, sellersRead: !!real,
      amazonSelling: real ? real.sellers.some(s => s.id === amazonId) : !!p.amazonSelling,
      amazonPct: az.pct, amazonSrc: az.src,
      // read on this listing, else what a clean read of the brand's other listings showed
      brandSells: real ? real.sellers.some(s => own.has(s.id)) : (c.brandSells === false ? false : null),
      brandSellsRead: !!real, open: tp != null && tp >= o.minSellers };
    row.fails = failsRule(row, o); row.pass = !row.fails;
    return row;
  }).sort((a, b) => b.perDay - a.perDay || (a.rank || 1e9) - (b.rank || 1e9));
  const open = rows.filter(r => r.open);
  const sum = list => Math.round(list.reduce((n, r) => n + r.perDay, 0) * 10) / 10;
  const tps = open.map(r => r.thirdParty);
  const prices = rows.map(r => r.price).filter(x => x > 0);
  return {
    brand, checked: rows.length, open: open.length, openPerDay: sum(open), allPerDay: sum(rows),
    estimated: rows.filter(r => r.est).length, noFigure: rows.filter(r => !(r.perDay > 0)).length,
    avgSellers: tps.length ? Math.round(tps.reduce((n, x) => n + x, 0) / tps.length * 10) / 10 : null,
    amazonOn: rows.filter(r => r.amazonSelling).length,
    amazonBrands: [...new Set(rows.map(r => r.brandOnAmazon).filter(Boolean))].slice(0, 6),
    openRevenuePerDay: Math.round(open.reduce((n, r) => n + r.perDay * (r.price || 0), 0)),
    // the three rules, then volume (pass, passPerDay, passRevenuePerDay, passAmazonPct, qualifies)
    ...passTotals(rows, o),
    // retail price: the passing listings' median (else the open ones', else every listing read's), and the range
    medianPrice: median((rows.some(r => r.pass) ? rows.filter(r => r.pass) : open.length ? open : rows).map(r => r.price)),
    minPrice: prices.length ? Math.min(...prices) : null, maxPrice: prices.length ? Math.max(...prices) : null,
    // every listing read (up to 100), so a price floor can recount the brand
    listings: rows.slice(0, 100),
  };
}

// The brand counted again without its listings under a price (the "Listings
// $X and up" filter on the page does the same in the browser, bfPriceCut):
// a listing with no price is kept, since it can't be told cheap.
function priceCut(s, minPrice, opt) {
  if (!(minPrice > 0) || !s || !Array.isArray(s.listings)) return s;
  const o = Object.assign({ minPerDay: 100, maxAmazonPct: 75 }, opt || {});
  const keep = s.listings.filter(l => !(l.price > 0) || l.price >= minPrice), open = keep.filter(l => l.open);
  const sum = list => Math.round(list.reduce((n, r) => n + (r.perDay || 0), 0) * 10) / 10;
  const tps = open.map(r => r.thirdParty).filter(x => x != null);
  return Object.assign({}, s, { checked: keep.length, open: open.length, openPerDay: sum(open), allPerDay: sum(keep),
    estimated: keep.filter(r => r.est).length, noFigure: keep.filter(r => !(r.perDay > 0)).length,
    avgSellers: tps.length ? Math.round(tps.reduce((n, x) => n + x, 0) / tps.length * 10) / 10 : null,
    amazonOn: keep.filter(r => r.amazonSelling).length,
    openRevenuePerDay: Math.round(open.reduce((n, r) => n + r.perDay * (r.price || 0), 0)),
    // a result saved before the three rules has no pass flags: open stands in
    ...passTotals('pass' in (s.listings[0] || {}) ? keep : keep.map(l => ({ ...l, pass: l.open })), o),
    medianPrice: median((keep.some(l => l.pass) ? keep.filter(l => l.pass) : open.length ? open : keep).map(r => r.price)), cheapOut: s.listings.length - keep.length });
}

// Keepa Product Finder selection for one brand: any of its spellings,
// listings with enough new offers, best sellers first.
function finderSelection(brand, opt, variants) {
  const o = Object.assign({ minSellers: 3, perBrand: 30 }, opt || {});
  return { brand: (variants && variants.length ? variants : [brand]).slice(0, 12), current_COUNT_NEW_gte: o.minSellers, current_SALES_gte: 1, sort: [['current_SALES', 'asc']], perPage: Math.max(50, o.perBrand), page: 0 };
}

// The listings worth a real Buy Box read (Keepa charges extra for it): open,
// selling, Amazon on the listing, and not already known to be the brand's
// own; best sellers first. An Amazon-free listing needs no read (0%).
function bbCandidates(score, max) {
  return ((score && score.listings) || []).filter(l => l.open && l.perDay > 0 && l.brandSells !== true && l.amazonSrc !== 'keepa' && l.amazonSrc !== 'none')
    .slice(0, Math.max(0, max || 0)).map(l => l.asin);
}
// Passing listings as rows for the CSV / copy (owner 12/19: "ASIN list + key
// numbers: Amazon BB %, monthly units, 3P sellers, price, whether brand is
// selling"). results: brand scores; minPrice: the page's price floor.
function exportRows(results, minPrice) {
  const out = [];
  for (const r of results || []) for (const l of (r && r.listings) || []) {
    if (!l.pass || (minPrice > 0 && l.price > 0 && l.price < minPrice)) continue;
    out.push({ brand: r.brand, asin: l.asin, title: l.title || '', unitsMonth: Math.round((l.perDay || 0) * 30), unitsEstimated: !!l.est, thirdParty: l.thirdParty,
      sellersRead: !!l.sellersRead, amazonPct: l.amazonPct, amazonSrc: l.amazonSrc, price: l.price, brandSells: l.brandSells === true ? 'yes' : l.brandSells === false ? (l.brandSellsRead ? 'no' : 'no (from its other listings)') : 'not read',
      rank: l.rank, checked: r.at || null });
  }
  return out.sort((a, b) => b.unitsMonth - a.unitsMonth);
}
const csvCell = v => { const t = v == null ? '' : String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
function exportCsv(rows) {
  const H = ['Brand', 'ASIN', 'Title', 'Units / month', 'Units estimated', '3P sellers', 'Sellers read from Amazon', 'Amazon Buy Box %', 'Amazon % source', 'Price', 'Brand selling', 'Sales rank', 'Checked'];
  return [H.join(',')].concat((rows || []).map(r => [r.brand, r.asin, r.title, r.unitsMonth, r.unitsEstimated ? 'yes' : '', r.thirdParty, r.sellersRead ? 'yes' : '', r.amazonPct,
    { keepa: 'Keepa 90-day', instock: 'estimate (Amazon in-stock days)', none: 'Amazon not selling', unknown: '' }[r.amazonSrc] || '', r.price, r.brandSells, r.rank, r.checked ? String(r.checked).slice(0, 10) : ''].map(csvCell).join(','))).join('\n');
}

module.exports = { amazonShare, failsRule, passTotals, bbCandidates, exportRows, exportCsv, parseBrands, brandVariants, matchesBrand, thirdPartySellers, unitsPerDay, brandSellers, retailPrice, scoreBrand, priceCut, finderSelection };
