// ============================================================
// SMARTSCOUT CSV EXPORTS — the owner uploads them in Admin → Smart Scout.
//   brand:  "SmartScout - Products" export for a brand (Paul Mitchell, Tea
//           Tree, MITCH): one row per listing with the listing's estimated
//           monthly units, Buy Box price, FBA seller count and how often
//           Amazon is in stock.
//   seller: SmartScout's "Offers" export for one seller (a competitor, or
//           us): per product, the seller's Buy Box %, their monthly revenue
//           and their offer price. It has no units column, so the seller's
//           units are revenue ÷ offer price. The seller's name is in the file
//           name ("SmartScout - <seller> - Offers <date>").
// Columns are found by header name, not position, so a reordered or trimmed
// export still reads. Pure: text in, rows out.
//
// THE PIE. A listing's monthly units are split between Amazon and the
// third-party sellers. What Amazon leaves is the pie the third-party FBA
// sellers (us included) fight over:
//   pie  = listing units × (1 − Amazon's Buy Box share)
//   fair = pie ÷ third-party FBA sellers
// Amazon's share is Keepa's 90-day Buy Box % when we have it; otherwise
// SmartScout's Amazon in-stock rate × AMAZON_WIN_WHEN_IN_STOCK (Amazon wins
// nearly every Buy Box it's in stock for on these listings).
// ============================================================

const AMAZON_WIN_WHEN_IN_STOCK = 95;

// Full CSV parse: quoted fields may hold commas, quotes ("") and newlines.
function parseCsv(text) {
  text = String(text || '').replace(/^﻿/, '');
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some(x => x.trim() !== '')) rows.push(row.map(x => x.trim()));
      row = [];
    } else cur += c;
  }
  row.push(cur);
  if (row.some(x => x.trim() !== '')) rows.push(row.map(x => x.trim()));
  return rows;
}

const norm = (h) => String(h || '').toLowerCase().replace(/[^a-z0-9%]/g, '');

// field → header names (normalized) it may appear under, best first.
const FIELDS = {
  asin:           ['asin'],
  title:          ['title', 'producttitle', 'productname', 'name'],
  brand:          ['brand'],
  units:          ['estmonthlyunitssold', 'monthlyunitssold', 'estmonthlyunits', 'monthlyunits', 'unitssold', 'units'],
  revenue:        ['estmonthlyrevenue', 'monthlyrevenue', 'revenue'],
  price:          ['buyboxprice', 'offerprice', 'price'],
  fba:            ['fba'],
  fbaSellers:     ['fbasellers'],
  allSellers:     ['allsellers', 'numberofsellers', 'sellers'],
  amazonInStock:  ['amazoninstockrate', 'amazoninstock'],
  bought:         ['boughtinpastmonth'],
  newSellerShare: ['estnewsellershare'],
  parentAsin:     ['parentasin'],
  growth1m:       ['1monthgrowth'],
  subcategory:    ['primarysubcategoryname'],
  subRank:        ['primarysubcategoryrank'],
  refreshed:      ['lastrefreshed'],
  // Seller-level columns, if a seller export has them.
  sellerUnits:    ['estsellermonthlyunits', 'estsellerunits', 'sellermonthlyunits', 'sellerunits'],
  sellerRevenue:  ['estsellermonthlyrevenue', 'estsellerrevenue', 'sellermonthlyrevenue', 'sellerrevenue'],
  buyBoxPct:      ['buyboxshare', 'buyboxpercentage', 'buybox%', 'buyboxpct', 'buyboxownership', 'buyboxownership%'],
};
const TEXT_FIELDS = new Set(['asin', 'title', 'brand', 'parentAsin', 'subcategory', 'refreshed', 'fba']);

function num(v) {
  if (v == null) return null;
  const s = String(v).replace(/[$,%\s]/g, '');
  if (s === '' || s === '-' || /^n\/?a$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// Returns { kind, columns, mapped: {field: header}, rows: [...], skipped }.
// kind: 'brand' when the file has listing units (Products export), 'seller'
// when it has a seller's Buy Box % / revenue but no units (Offers export).
// Throws when there's no ASIN column — the upload is then refused with the
// headers it did find, so a wrong file is obvious.
function parseSmartScout(text) {
  const all = parseCsv(text);
  const hi = all.findIndex(r => r.some(c => norm(c) === 'asin'));
  if (hi < 0) throw new Error('No ASIN column found. First line: ' + (all[0] || []).slice(0, 8).join(', '));
  const header = all[hi], nh = header.map(norm);
  const col = {}, mapped = {};
  for (const [f, names] of Object.entries(FIELDS)) {
    for (const n of names) {
      const i = nh.indexOf(n);
      if (i >= 0 && !Object.values(col).includes(i)) { col[f] = i; mapped[f] = header[i]; break; }
    }
  }
  const kind = col.units != null ? 'brand' : (col.buyBoxPct != null || col.sellerRevenue != null || col.revenue != null) ? 'seller' : 'brand';
  const rows = []; let skipped = 0;
  for (const r of all.slice(hi + 1)) {
    const asin = String(r[col.asin] || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(asin)) { skipped++; continue; }
    const o = { asin };
    for (const f of Object.keys(col)) {
      if (f === 'asin') continue;
      o[f] = TEXT_FIELDS.has(f) ? (r[col[f]] || '') : num(r[col[f]]);
    }
    // Amazon in-stock rate comes as 0..1; accept 0..100 too.
    if (o.amazonInStock != null && o.amazonInStock > 1) o.amazonInStock = o.amazonInStock / 100;
    if (o.fba != null) o.fba = /^(true|yes|1|y)$/i.test(o.fba);
    if (kind === 'seller') {
      // An Offers export's revenue is the seller's own, not the listing's.
      if (o.sellerRevenue == null && o.revenue != null) o.sellerRevenue = o.revenue;
      delete o.revenue;
      if (o.sellerUnits == null && o.sellerRevenue != null && o.price > 0) o.sellerUnits = Math.round(o.sellerRevenue / o.price * 10) / 10;
    }
    rows.push(o);
  }
  // Buy Box % may come as 0..1 or 0..100 — decide for the whole column (a
  // single 0.5 could be either), store 0..100.
  if (col.buyBoxPct != null && rows.length && rows.every(o => o.buyBoxPct == null || o.buyBoxPct <= 1)) {
    rows.forEach(o => { if (o.buyBoxPct != null) o.buyBoxPct = o.buyBoxPct * 100; });
  }
  return { kind, columns: header, mapped, rows, skipped };
}

// "SmartScout - Beauty is...Urban Bliss Salon - Offers 2026-09-24 10_46.csv"
// → "Beauty is...Urban Bliss Salon". Downloads sometimes swap spaces for _.
function sellerFromFilename(fn) {
  const s = String(fn || '').replace(/\.csv$/i, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  const m = s.match(/^SmartScout\s*-\s*(.+?)\s*-\s*(Offers|Products)\b/i);
  return m ? m[1].trim() : null;
}

// Seller names compared loosely ("Beauty is... Urban Bliss Salon" = "Beauty is...Urban Bliss Salon").
const sellerKey = (n) => String(n || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// The pie for one listing. ss: SmartScout row; k: cached Keepa entry (may be
// empty). Returns null when SmartScout has no unit estimate.
// opt.bbSum: the Buy Box % the third-party sellers with a file hold on this
// listing, added up. Amazon can't hold more than they leave, so it caps
// Amazon's share — the in-stock estimate put Amazon at ~95% on Tea Tree
// Lemon Sage while two sellers alone held most of the Buy Box, shrinking
// the pie to 882/mo against their 1,356/mo.
// opt.sellersSeen: third-party sellers known on the listing (seller files,
// plus us if we carry it) — the split is never fewer ways than that.
function pieFor(ss, k, opt) {
  if (!ss || ss.units == null) return null;
  k = k || {}; opt = opt || {};
  let amazonPct, amazonSrc;
  if (k.amazonBuyBoxPct != null) { amazonPct = Number(k.amazonBuyBoxPct); amazonSrc = 'keepa'; }
  else if (ss.amazonInStock != null) { amazonPct = ss.amazonInStock * AMAZON_WIN_WHEN_IN_STOCK; amazonSrc = 'instock'; }
  else { amazonPct = 0; amazonSrc = 'none'; }
  amazonPct = Math.min(100, Math.max(0, amazonPct));
  if (opt.bbSum > 0 && amazonPct > 100 - opt.bbSum) { amazonPct = Math.max(0, 100 - opt.bbSum); amazonSrc = 'sellers'; }
  // FBA Sellers counts Amazon too when Amazon sells the listing.
  const amazonOn = amazonPct > 0 || (ss.amazonInStock || 0) > 0;
  const sellers3P = Math.max(1, (ss.fbaSellers != null ? ss.fbaSellers : 1) - (amazonOn && ss.fbaSellers ? 1 : 0), opt.sellersSeen || 0);
  const pie = ss.units * (1 - amazonPct / 100);
  return { units: ss.units, amazonPct, amazonSrc, amazonUnits: ss.units - pie, pie, sellers3P, fair: pie / sellers3P };
}

// Merge uploads into one row per ASIN; later uploads win. uploads: oldest
// first, each { rows }.
function mergeRows(uploads) {
  const by = {};
  for (const u of uploads) for (const r of (u.rows || [])) by[r.asin] = Object.assign({}, r, { uploadId: u.id, uploadedAt: u.uploaded_at });
  return by;
}

// Short column labels for the Smart Scout Orders table. The owner's names
// for the three other Paul Mitchell sellers first; anyone else gets initials.
const INITIALS_ABBR = { SOA: 'SD' };
const SELLER_ABBR = [[/hypnotic/i, 'Hyp'], [/\bsd\s*school/i, 'SD'], [/salon\s*blissful/i, 'SB']];
function sellerAbbr(name, isUs) {
  if (isUs) return 'US';
  for (const [re, a] of SELLER_ABBR) if (re.test(name || '')) return a;
  const words = String(name || '').replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const initials = (words.map(w => w[0]).join('').slice(0, 3) || '?').toUpperCase();
  // The SD School storefront's name reads as "SOA" by initials; the owner calls it SD.
  return INITIALS_ABBR[initials] || initials;
}

// A seller's units on a listing: listing units × their Buy Box % (so every
// seller is measured against the same listing total), else their revenue ÷
// offer price.
function sellerUnitsOn(listingUnits, row) {
  if (row.buyBoxPct != null && listingUnits != null) return listingUnits * row.buyBoxPct / 100;
  return row.sellerUnits ?? null;
}

// What one third-party seller sells a month on a listing, counting ALL of
// them (owner 11/4: "this is the 3P avg for all 3P sellers", not just the
// few sellers we have SmartScout files for, which left most listings at — or
// ~0 when a file listed an offer that doesn't move): the pie (listing units
// less Amazon's share) ÷ the number of third-party sellers. SmartScout's
// listing units and FBA seller count when the brand file has the listing,
// else Keepa's units bought last month with its count of third-party Buy Box
// winners (else its offer count, less Amazon). Null when neither knows.
function allSellersAvg(ss, k, opt) {
  const p = pieFor(ss, k, opt);
  if (p) return { avg: p.fair, sellers: p.sellers3P, pie: p.pie, units: p.units, src: 'smartscout' };
  k = k || {}; opt = opt || {};
  const units = Number(k.monthlySold);
  if (!(units > 0)) return null;
  const amazonPct = Math.min(100, Math.max(0, k.amazonBuyBoxPct != null ? Number(k.amazonBuyBoxPct) : 0));
  let n = k.buyBoxWinners3P > 0 ? Number(k.buyBoxWinners3P) : null;
  if (n == null && k.offerCount > 0) n = Math.max(1, Number(k.offerCount) - (amazonPct > 0 ? 1 : 0));
  if (n == null) return null;
  n = Math.max(1, n, opt.sellersSeen || 0);
  const pie = units * (1 - amazonPct / 100);
  return { avg: pie / n, sellers: n, pie, units, src: 'keepa' };
}

// Why a listing has no 3P avg (owner 11/30: "how come some don't have 3P avg
// … Amazon says 400 sold per month, hard to believe the 3P avg is ZERO"). A
// blank used to say nothing; this names the reason so the cell can:
//   nodata    no Keepa pull and no Smart Scout row for it
//   nosales   Keepa / Smart Scout have no monthly sales figure
//   amazon    Amazon itself wins the Buy Box (pct %), so 3P sellers share ~0
//   nosellers sales known, but no 3P seller / offer count to divide them by
function whyNo3P(ss, k) {
  if (!ss && !k) return { k: 'nodata' };
  k = k || {};
  const units = ss && ss.units != null ? Number(ss.units) : Number(k.monthlySold);
  if (!(units > 0)) return { k: 'nosales' };
  const pct = k.amazonBuyBoxPct != null ? Number(k.amazonBuyBoxPct) : null;
  if (pct != null && pct >= 95) return { k: 'amazon', pct: Math.round(pct), units: Math.round(units) };
  return { k: 'nosellers', units: Math.round(units), pct: pct != null ? Math.round(pct) : null };
}

// Paul Mitchell (JPMS) listings, where the 3P avg means something: Smart
// Scout's brand file and the other sellers' files are all JPMS. Every other
// brand (owner 12/2: "for the non jpms items, it needs to be the overall keepa
// stats. like total sold per month … since the jpms sellers dont sell these
// items. like ardell, beauty secrets") shows the whole listing's sales instead.
// inSmartScout: the ASIN is in the brand file; brand: Keepa's; name: ours.
const JPMS_RE = /paul\s*mitchell|\bjpms\b|\btea\s*tree\b|\bmitch\b|awapuhi/i;
function isJpms(inSmartScout, brand, name) {
  return !!inSmartScout || JPMS_RE.test(String(brand || '')) || JPMS_RE.test(String(name || ''));
}
// The whole listing's monthly sales from a Keepa row: Amazon's "bought in
// past month" (a floor Amazon rounds, e.g. 400+), else the 30-day sales-rank
// drops (each at least one sale, so a low estimate). null when neither.
function listingSales(k) {
  if (!k) return null;
  if (Number(k.monthlySold) > 0) return { units: Number(k.monthlySold), src: 'bought' };
  if (Number(k.rankDrops30) > 0) return { units: Number(k.rankDrops30), src: 'drops' };
  return null;
}

module.exports = { isJpms, listingSales, whyNo3P, allSellersAvg, parseCsv, parseSmartScout, pieFor, mergeRows, sellerFromFilename, sellerKey, sellerAbbr, sellerUnitsOn, AMAZON_WIN_WHEN_IN_STOCK };
