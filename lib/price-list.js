// Price List Check (owner 11/20: an Ardell volume price list, "are you able to
// use our brand finder to find some opportunity for us here after amazon
// fees"). A distributor's price list (Excel or CSV) → its rows with a UPC and
// every cost column → once the server has matched each UPC to its Amazon
// listing (Catalog Items search by UPC) and read the listing from Keepa, the
// profit per unit after Amazon's fees for each cost column, so switching
// between dealer / salon / volume pricing needs no new run.
// No database or network here.
'use strict';
const zlib = require('zlib');

// ---------- a small .xlsx reader (zip + the first worksheet's XML) ----------
// The app has no spreadsheet library; an .xlsx is a zip of XML files, and a
// price list only needs the first sheet's cell values.
function unzip(buf) {
  const files = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not an Excel (.xlsx) file.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(local + 26), lExtraLen = buf.readUInt16LE(local + 28);
    const start = local + 30 + lNameLen + lExtraLen, data = buf.slice(start, start + csize);
    if (method === 0) files[name] = data;
    else if (method === 8) files[name] = zlib.inflateRawSync(data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}
const unxml = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(+d)).replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/&amp;/g, '&');
const colIndex = ref => { const m = /^([A-Z]+)/.exec(ref || ''); if (!m) return null; let n = 0; for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
function readXlsx(buf) {
  const f = unzip(buf);
  const shared = [];
  const ss = f['xl/sharedStrings.xml'];
  if (ss) for (const si of ss.toString('utf8').match(/<si>[\s\S]*?<\/si>/g) || []) shared.push(unxml((si.match(/<t[^>]*>[\s\S]*?<\/t>/g) || []).map(t => t.replace(/<[^>]+>/g, '')).join('')));
  // the first sheet in the workbook's order (its relationship target), else sheet1
  let sheetPath = 'xl/worksheets/sheet1.xml';
  try {
    const wb = f['xl/workbook.xml'].toString('utf8'), rid = (/<sheet\b[^>]*r:id="([^"]+)"/.exec(wb) || [])[1];
    const rels = f['xl/_rels/workbook.xml.rels'].toString('utf8');
    const t = rid && (new RegExp('<Relationship\\b[^>]*Id="' + rid + '"[^>]*Target="([^"]+)"').exec(rels) || new RegExp('<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="' + rid + '"').exec(rels) || [])[1];
    if (t) sheetPath = t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, '');
  } catch (e) { /* keep sheet1 */ }
  const sheet = f[sheetPath] || Object.entries(f).find(([k]) => /^xl\/worksheets\/[^/]+\.xml$/.test(k))?.[1];
  if (!sheet) throw new Error('No worksheet found in the file.');
  const rows = [];
  for (const rm of sheet.toString('utf8').match(/<row\b[\s\S]*?<\/row>/g) || []) {
    const row = [];
    for (const cm of rm.match(/<c\b[^>]*\/>|<c\b[\s\S]*?<\/c>/g) || []) {
      const attrs = /<c\b([^>]*)/.exec(cm)[1];
      const ref = (/\br="([A-Z]+\d+)"/.exec(attrs) || [])[1], t = (/\bt="([^"]+)"/.exec(attrs) || [])[1];
      const ci = colIndex(ref) != null ? colIndex(ref) : row.length;
      let v = null;
      if (t === 'inlineStr') v = unxml((cm.match(/<t[^>]*>[\s\S]*?<\/t>/g) || []).map(x => x.replace(/<[^>]+>/g, '')).join(''));
      else {
        const raw = (/<v>([\s\S]*?)<\/v>/.exec(cm) || [])[1];
        if (raw != null) v = t === 's' ? shared[+raw] : t === 'str' || t === 'e' ? unxml(raw) : t === 'b' ? raw === '1' : (isFinite(+raw) ? +raw : unxml(raw));
      }
      row[ci] = v;
    }
    rows.push(row);
  }
  return rows;
}

// ---------- CSV / pasted text (Excel copy is tab-separated) ----------
function readDelimited(text) {
  const s = String(text || '').replace(/\r\n?/g, '\n');
  const first = s.split('\n').find(l => l.trim()) || '';
  const sep = first.includes('\t') ? '\t' : ',';
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"' && cell === '') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ---------- the price list's columns and rows ----------
const clean = v => String(v == null ? '' : v).replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
// UPC / EAN digits; a 12-digit UPC, a 13-digit EAN (a UPC with a leading 0 is
// the same code), 8 or 14 digits. "0-7476438369-3" → 074764383693.
// A UPC-A's check digit (the last of 12) is right.
function upcCheckOk(d) {
  if (!/^\d{12}$/.test(d)) return false;
  let t = 0; for (let i = 0; i < 11; i++) t += (+d[i]) * (i % 2 ? 1 : 3);
  return (10 - t % 10) % 10 === +d[11];
}
function normUpc(v) {
  let d = clean(v).replace(/[^0-9]/g, '');
  // Excel drops a UPC's leading zeros (owner 12/2: "it says cant find upc. upc
  // is there": 11313033609 is 0-11313-03360-9): put them back when the check
  // digit says that's the code.
  if (d.length === 11 && upcCheckOk('0' + d)) d = '0' + d;
  else if (d.length === 10 && upcCheckOk('00' + d)) d = '00' + d;
  if (d.length === 13 && d[0] === '0') d = d.slice(1);
  if (d.length === 14 && d.startsWith('00')) d = d.slice(2);
  return [8, 12, 13, 14].includes(d.length) ? d : null;
}
const money = v => { if (v == null || v === '') return null; const n = typeof v === 'number' ? v : Number(clean(v).replace(/[$,]/g, '')); return isFinite(n) && n > 0 ? n : null; };
// No header row (owner 12/1: a supplier's web order form pasted in, one value
// per line: item #, name, supplier, UPC, code, case, "$ 8.99", qty, "$ 0.00",
// then the next item). Each item is found by its UPC, a line that is only a
// 12- or 13-digit code; one value per line is cut into items by the distance
// between UPCs. In each item: the name is the longest text with a space that
// isn't the same on every item (the supplier), the price the first amount
// above $0, the item # the first short code. Rows with several cells (an
// Excel copy without its header) are read the same way, a row at a time.
const isUpcCell = v => /^[\d\s-]{8,17}$/.test(clean(v)) && !!normUpc(v) && normUpc(v).length >= 12;
function guessTable(rows) {
  const cells = r => (r || []).map(clean).filter(Boolean);
  const nonEmpty = rows.map(cells).filter(r => r.length);
  if (!nonEmpty.length) return null;
  let recs;
  if (nonEmpty.filter(r => r.length === 1).length >= nonEmpty.length * 0.8) {
    const lines = nonEmpty.map(r => r[0]);
    const at = lines.map((v, i) => isUpcCell(v) ? i : -1).filter(i => i >= 0);
    if (at.length < 2) return null;
    const gaps = {}; for (let i = 1; i < at.length; i++) gaps[at[i] - at[i - 1]] = (gaps[at[i] - at[i - 1]] || 0) + 1;
    const period = +Object.entries(gaps).sort((a, b) => b[1] - a[1])[0][0];
    if (period < 3) return null;
    const off = at[0] % period;
    recs = at.map(u => lines.slice(Math.max(0, u - off), u - off + period));
  } else recs = nonEmpty.filter(r => r.some(isUpcCell));
  if (!recs.length) return null;
  const seen = {}; for (const r of recs) for (const v of new Set(r)) seen[v] = (seen[v] || 0) + 1;
  const everywhere = v => recs.length > 2 && seen[v] >= recs.length * 0.6;
  const isMoney = v => /\$|^\d+\.\d{2}$/.test(v);
  const out = [];
  for (const r of recs) {
    const upcCell = r.find(isUpcCell); if (!upcCell) continue;
    const texts = r.filter(v => /[a-z]/i.test(v) && /\s/.test(v) && !isMoney(v) && !everywhere(v)).sort((a, b) => b.length - a.length);
    const price = r.filter(isMoney).map(money).find(x => x != null);
    const item = r.find(v => v !== upcCell && /^[A-Z0-9-]{3,12}$/i.test(v) && !isMoney(v) && !/^\d{1,3}$/.test(v));
    out.push({ upc: normUpc(upcCell), name: texts[0] || '', item: item || '', section: '', casePack: null, inner: null, costs: price != null ? { Price: price } : {} });
  }
  if (!out.length) return null;
  const seenUpc = new Set();
  return { costCols: ['Price'], guessed: true, rows: out.filter(r => !seenUpc.has(r.upc) && seenUpc.add(r.upc)) };
}
// Finds the header row (the one naming a UPC / EAN / barcode column) and reads
// every row under it that has a valid code. Cost columns: any header that
// reads like a price (cost, price, net, wholesale, dealer, salon, volume…)
// and isn't retail / MSRP / SRP (those are what the customer pays).
const COST_RE = /cost|price|net\b|wholesale|dealer|salon|volume|distributor|each|\bdeal\b/i;
const NAME_RE = /descr|product|item name|^name$|title/i;
function parseTable(rows) {
  let h = -1;
  for (let i = 0; i < Math.min(rows.length, 60); i++) if ((rows[i] || []).some(c => /\b(upc|ean|gtin|barcode)\b/i.test(clean(c)))) { h = i; break; }
  if (h < 0) {
    const g = guessTable(rows);
    if (g) return g;
    // No barcodes at all (owner 12/2, a "pallet deal" sheet: Item No.,
    // Description, prices): a header row with a name and a price column; every
    // line is found on Amazon by its name.
    for (let i = 0; i < Math.min(rows.length, 60); i++) { const hd = (rows[i] || []).map(clean); if (hd.some(x => NAME_RE.test(x)) && hd.some(x => COST_RE.test(x))) { h = i; break; } }
    if (h < 0) throw new Error('No UPC column found, and no Description and price columns either. The price list needs a column headed UPC (or EAN / barcode), or a description and a price.');
  }
  const head = (rows[h] || []).map(clean);
  const find = re => head.findIndex(x => re.test(x));
  const upcCol = find(/\b(upc|ean|gtin|barcode)\b/i);
  const nameCol = find(NAME_RE);
  const itemCol = find(/^\s*(item|sku|style|part)\s*(#|no\.?|number|code)?\s*$/i);
  // units in a case: "Units per Case" first ("Case Qty." can be the order's own column, blank)
  let caseCol = find(/units?\s*(per|\/)\s*case|per\s*case|pack\s*size/i);
  if (caseCol < 0) caseCol = find(/case\s*pack|case\s*qty|^case$/i);
  const innerCol = find(/inner|min\.?\s*&|min(imum)?\s*qty/i);
  let costCols = [];
  head.forEach((x, i) => { if (i !== upcCol && COST_RE.test(x) && !/retail|msrp|srp|suggested|\bmap\b/i.test(x)) costCols.push({ i, name: x }); });
  // "List price" is the retail price beside the real costs (the pallet deal sheet)
  if (costCols.some(c => !/\blist\b/i.test(c.name))) costCols = costCols.filter(c => !/\blist\b/i.test(c.name));
  if (!costCols.length) throw new Error('No cost column found (a column headed cost, price, dealer, salon, volume…).');
  // Prices for a whole case (owner 12/2: "ORIGINAL PRICE" $38.46 for a case of
  // 6, retail $12.12 each): a cost column that is above the line's own retail
  // price (MSRP / retail / list) on most lines is a case price, so it is read
  // ÷ the units per case. Nobody pays more than retail for one; a per-unit
  // dealer cost (Ardell's $3.59, case of 72) stays as it is.
  const retailCol = find(/retail|msrp|srp|\blist\b/i);
  if (caseCol >= 0 && retailCol >= 0) for (const c of costCols) {
    let both = 0, above = 0;
    for (let r = h + 1; r < rows.length; r++) { const v = money((rows[r] || [])[c.i]), rt = money((rows[r] || [])[retailCol]); if (v != null && rt != null) { both++; if (v > rt * 1.05) above++; } }
    if (both >= 3 && above >= both * 0.7) { c.perCase = true; c.name = c.name + ' (per unit)'; }
  }
  const out = [];
  let section = '';
  for (let r = h + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const upc = normUpc(row[upcCol]);
    const t = row.map(clean).filter(Boolean);
    if (!t.length) { section = ''; continue; }   // a blank line ends a section
    if (!upc && t.length === 1 && t[0].length < 80) { section = t[0]; continue; }
    const costs = {};
    const cp = caseCol >= 0 ? (parseInt(clean(row[caseCol]), 10) || null) : null;
    for (const c of costCols) { const m = money(row[c.i]); if (m == null) continue; if (!c.perCase) costs[c.name] = m; else if (cp > 1) costs[c.name] = Math.round(m / cp * 100) / 100; }
    // no UPC (owner 12/2: "sometimes there is no upc"): kept when it has a
    // name and a cost; the check finds it on Amazon by its name instead
    if (!upc && !(nameCol >= 0 && clean(row[nameCol]) && Object.keys(costs).length)) continue;
    out.push({ upc, name: nameCol >= 0 ? clean(row[nameCol]) : '', item: itemCol >= 0 ? clean(row[itemCol]) : '', section,
      casePack: cp, inner: innerCol >= 0 ? (parseInt(clean(row[innerCol]), 10) || null) : null, costs });
  }
  // a UPC listed twice keeps its first row (rows with no UPC: the first of each name)
  const seen = new Set();
  return { costCols: costCols.map(c => c.name), rows: out.filter(r => { const k = r.upc || 'name:' + r.name.toLowerCase(); return !seen.has(k) && seen.add(k); }) };
}
function readPriceList(buf, filename) {
  const isZip = buf && buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (isZip) return parseTable(readXlsx(buf));
  if (/\.xls$/i.test(filename || '')) throw new Error('Old .xls files can\'t be read: save it as .xlsx or .csv first.');
  const text = buf.toString('utf8'), rows = readDelimited(text);
  // one value per line with no header: read each line whole (a name like
  // "Mini (Shampoo, Conditioner, Body Wash" was cut at its first comma)
  const header = rows.slice(0, 60).some(r => (r || []).some(c => /\b(upc|ean|gtin|barcode)\b/i.test(clean(c))));
  if (!header && !text.includes('\t')) { const g = guessTable(text.replace(/\r\n?/g, '\n').split('\n').map(l => [l])); if (g) return g; }
  return parseTable(rows);
}

// ---------- profit after Amazon's fees ----------
// price: what a buyer pays now — the lowest FBA offer, else the Buy Box, the
// lowest new offer or Amazon's own. Referral = the listing's % (15% if Keepa
// has none; at least $0.30, Amazon's minimum). FBA = Keepa's pick & pack fee;
// with none, profit isn't worked out (said, never guessed). other = the
// owner's own per-unit add-on (prep, labels, shipping in), 0 by default.
// Sales: Amazon's "bought in past month" (a floor), else 30-day rank drops (≈).
// Our share: an even split with the sellers already there plus us.
function listingPrice(k) { return k.newFbaPrice || k.buyBoxPrice || k.newPrice || k.amazonPrice || null; }
function fees(k, price) {
  if (!price) return null;
  const pct = k.referralPct > 0 ? k.referralPct : 15;
  const referral = Math.max(0.30, price * pct / 100);
  return { pct, referral, fba: k.pickPackFee != null ? k.pickPackFee : null, estPct: !(k.referralPct > 0) };
}
function profitFor(cost, k, other = 0) {
  const price = listingPrice(k), f = fees(k, price);
  if (!price || !f) return { price: null };
  const base = { price, referral: f.referral, referralPct: f.pct, refEst: f.estPct, fba: f.fba };
  if (f.fba == null || cost == null) return base;
  const amazon = f.referral + f.fba, profit = price - amazon - cost - (other || 0);
  return Object.assign(base, { amazon, profit, margin: profit / price, roi: profit / (cost + (other || 0)) });
}
function demandOf(k) {
  const perMo = k.monthlySold != null ? k.monthlySold : k.rankDrops30 != null ? k.rankDrops30 : null;
  const sellers = k.offerCount != null ? k.offerCount : null;
  return { perMo, perMoEst: k.monthlySold == null && k.rankDrops30 != null, sellers, ourMo: perMo != null ? perMo / ((sellers || 0) + 1) : null };
}
// How many of the item a title holds: "Pack of 4", "4 Pack", "(2 Pk)". Not
// "30 Count" / "30 ct" (pieces in one box: Ardell's press-on lashes) and not
// "4 Pairs" (one box of lashes).
function packOf(title) {
  const m = /\b(?:pack|set|bundle|lot) of (\d{1,2})\b|\b(\d{1,2})[ -]?(?:pack|pk)\b/i.exec(String(title || ''));
  const n = m ? +(m[1] || m[2]) : 1;
  return n > 1 && n <= 48 ? n : 1;
}
// A multipack listing costs the price-list price × how many of the row's item
// it holds (owner 12/1: "if it's pack of 2 or 4 then the price needs to be
// multiplied for a single times 2 or 4"). The row's own pack counts: Ardell's
// "Lash Contour 371 2 Pk" on a "2 Pack" listing is the same box (×1), on a
// "4 Pack" listing two of them (×2). A listing that doesn't hold a whole number
// of the row's item isn't multiplied, and says so (packOdd).
function packMult(rowName, title) {
  const list = packOf(title), row = packOf(rowName);
  if (list <= row) return { pack: list, rowPack: row, mult: 1, odd: false };
  if (list % row) return { pack: list, rowPack: row, mult: 1, odd: true };
  return { pack: list, rowPack: row, mult: list / row, odd: false };
}
// One price-list row against its Amazon listing(s): the best seller of them
// (most a month, then best rank) is the one shown; the others are counted.
function scoreRow(row, listings, other) {
  const ok = (listings || []).filter(l => l && l.k);
  if (!ok.length) return { found: false };
  const best = ok.slice().sort((a, b) => ((demandOf(b.k).perMo || 0) - (demandOf(a.k).perMo || 0)) || ((a.k.salesRank || 1e9) - (b.k.salesRank || 1e9)))[0];
  const k = best.k, d = demandOf(k), byCost = {};
  const pm = packMult(row.name, k.title || best.title);
  for (const [col, cost0] of Object.entries(row.costs || {})) {
    const cost = cost0 != null ? cost0 * pm.mult : cost0;
    const p = profitFor(cost, k, other);
    byCost[col] = p.profit != null ? { cost, profit: p.profit, margin: p.margin, roi: p.roi, profitMo: d.ourMo != null ? p.profit * d.ourMo : null } : null;
  }
  const p0 = profitFor(null, k, other);
  return { found: true, asin: best.asin, title: k.title || best.title || '', brand: k.brand || best.brand || '', image: k.image || null,
    others: ok.length - 1, otherAsins: ok.filter(l => l !== best).map(l => l.asin),
    price: p0.price, referral: p0.referral, referralPct: p0.referralPct, refEst: p0.refEst, fba: p0.fba,
    perMo: d.perMo, perMoEst: d.perMoEst, sellers: d.sellers, ourMo: d.ourMo,
    amazonSelling: !!k.amazonSelling, rank: k.salesRank, pack: pm.pack, rowPack: pm.rowPack, mult: pm.mult, packOdd: pm.odd, byCost };
}

// Does the Amazon listing found for a UPC look like the price-list item?
// (owner 12/1: "it's linking to weird random stuff, like dog food"): Amazon's
// catalog has listings carrying the wrong barcode. A match shares at least one
// real word or model number with the list's name (brand, product word, "750");
// sizes, units and filler words don't count. No title or no name: no verdict.
const NM_SKIP = new Set(['oz', 'fl', 'ml', 'pc', 'pcs', 'pk', 'ct', 'count', 'pack', 'of', 'and', 'the', 'for', 'with', 'in', 'by', 'set', 'new', 'size', 'each', 'piece', 'pieces', 'value', 'mini', 'large', 'small', 'one']);
const nmWords = t => String(t || '').toLowerCase().replace(/[’'`]/g, '').split(/[^a-z0-9]+/)
  .filter(w => w && !NM_SKIP.has(w) && (/^\d{3,}$/.test(w) || (/[a-z]/.test(w) && w.length >= 3)))
  .map(w => w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w);
function nameMatch(listName, title) {
  const a = nmWords(listName), b = new Set(nmWords(title));
  if (!a.length || !b.size) return null;
  return a.some(w => b.has(w));
}

// FOUND BY NAME (owner 12/2: "sometimes there is no upc. is there a way it
// can find using brand name and item name on amz"): a row with no UPC, or one
// Amazon's UPC search doesn't know, is searched by its words (+ the brand typed
// for the list). A listing found that way only counts when it is the item: most
// of the row's name words in its title (2 at least) and, when the row names a
// size, the same size. Several can pass (a single and its packs, like a UPC).
const nmSize = t => { const m = /(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|oz|ounces?|ml|lb|g)\b/i.exec(String(t || '')); if (!m) return null; const u = m[2].toLowerCase().replace(/[^a-z]/g, ''); return { n: +m[1], u: /ml/.test(u) ? 'ml' : /lb/.test(u) ? 'lb' : u === 'g' ? 'g' : 'oz' }; };
function nameQuery(row, brand) {
  const n = clean(row && row.name).replace(/\((coming soon|new)\)/ig, '').replace(/\bnew\b\s*$/i, '').trim();
  const b = clean(brand);
  return ((b && !n.toLowerCase().includes(b.toLowerCase()) ? b + ' ' : '') + n).slice(0, 120);
}
function pickByName(row, items) {
  // the size is checked on its own, and "(COMING SOON)" / "NEW" aren't the item
  const words = nameQuery(row, '').replace(/(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|oz|ounces?|ml|lb|g)\b/ig, ' ');
  const want = [...new Set(nmWords(words))];
  const size = nmSize(row && row.name);
  if (want.length < 2) return [];
  return (items || []).filter(it => {
    const have = new Set(nmWords(it.title)), hits = want.filter(w => have.has(w)).length;
    if (hits < 2 || hits / want.length < 0.6) return false;
    if (size) { const s2 = nmSize(it.title); if (!s2 || s2.u !== size.u || Math.abs(s2.n - size.n) > 0.05 * size.n) return false; }
    return true;
  });
}

// The saved price checks: several lists side by side (lists: name, when, its
// own extra cost and cost columns; rows: each tagged with its list). A save
// from before lists were kept together reads as one list.
function checkLists(d) {
  if (!d || !Array.isArray(d.rows)) return { lists: [], rows: [] };
  if (Array.isArray(d.lists)) return { lists: d.lists, rows: d.rows };
  const name = d.name || 'Price list';
  return { lists: [{ name, at: d.at, other: d.other || 0, costCols: d.costCols || [], count: d.rows.length, keepaFailed: d.keepaFailed || 0 }], rows: d.rows.map(r => ({ ...r, list: r.list || name })) };
}
function checkPack(lists, rows) {
  const costCols = [...new Set(lists.flatMap(l => l.costCols || []))];
  const latest = lists.reduce((t, l) => (l.at && l.at > t ? l.at : t), '');
  for (const l of lists) l.count = rows.filter(r => r.list === l.name).length;
  return { at: latest || null, lists: lists.filter(l => l.count > 0), costCols, rows };
}
// One finished check added to what's saved: its lines replace only the
// lines of a list with the same name.
function checkAdd(saved, list, rows) {
  const old = checkLists(saved);
  return checkPack(old.lists.filter(l => l.name !== list.name).concat([list]), old.rows.filter(r => r.list !== list.name).concat(rows.map(r => Object.assign({}, r, { list: list.name }))));
}

module.exports = { upcCheckOk, nameQuery, pickByName, checkLists, checkPack, checkAdd, nameMatch, readXlsx, readDelimited, parseTable, readPriceList, guessTable, normUpc, listingPrice, fees, profitFor, demandOf, packOf, packMult, scoreRow };
