// Scent / variant tags (owner 12/1: two Glimmer Goddess body butters both read
// "Whipped Body Butter For Women 8oz" on Pending Prep, one Lavender Lemon and
// one Fragrance-Free: "sometimes the items dont include scent names or sizes
// which is important"). Each listing can carry a short tag shown beside its
// name everywhere: typed by hand (inv_products.variant), else what Amazon's
// listing says (variant_amz, from the catalog's scent / color / style).

// The part of a name that look-alike listings share: before the first comma,
// without its size, lower case. Two listings with the same base and no tag are
// the ones that can't be told apart on a card.
const SIZE_RE = /(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|oz|ounces?|ml|liters?|litres?|l|gal(?:lons?)?)\b\.?/gi;
function baseName(name) {
  return String(name || '').split(',')[0].replace(SIZE_RE, ' ').replace(/[^a-z0-9]+/gi, ' ').trim().toLowerCase();
}

// Listings whose base name matches another listing's (→ [asin]).
function lookAlikes(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const b = baseName(r.name);
    if (b.length < 4) continue;
    if (!by.has(b)) by.set(b, []);
    by.get(b).push(r.asin);
  }
  return [...by.values()].filter(a => a.length > 1).flat();
}

// Values Amazon gave nothing useful in
const JUNK = /^(n\/?a|none|no|null|other|multi|multicolou?r|multi-colou?r|assorted|as shown|see (?:image|description)|standard|default|one size|regular|clear|white|transparent|colou?rless|1|0)$/i;   // a shampoo's "color" is Clear / White: noise

// The tag from a Catalog Items reply (includedData=summaries,attributes): one
// value, scent first, else color, else style ("Lavender Lemon · White" on a
// body butter is noise). Junk and bare sizes are skipped (cards show sizes
// already). '' when Amazon has nothing.
function variantFromCatalog(item) {
  const attrs = (item && item.attributes) || {};
  const sum = ((item && item.summaries) || [])[0] || {};
  const vals = k => (Array.isArray(attrs[k]) ? attrs[k] : []).map(a => a && a.value).filter(x => typeof x === 'string');
  for (let x of [...vals('scent'), ...vals('scent_name'), ...vals('color'), sum.color, ...vals('style'), sum.style, ...vals('flavor')]) {
    x = String(x || '').replace(/\s+/g, ' ').trim();
    if (!x || x.length > 40 || JUNK.test(x)) continue;
    if (/^\d+(?:\.\d+)?\s*(fl\.?\s*oz|oz|ounces?|ml|l|gal)\.?$/i.test(x)) continue;
    return x;
  }
  return '';
}

// What a hand-typed tag is stored as ('' clears it, Amazon's shows again)
function cleanTag(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
}

module.exports = { baseName, lookAlikes, variantFromCatalog, cleanTag };
