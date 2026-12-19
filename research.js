// ============================================================
// PLANNING RESEARCH (Admin → Planning, ownerAuth): Price List Check
// (/api/price-check/*, lib/price-list.js) and Brand Finder
// (/api/brand-finder/*, lib/brand-finder.js). Both read Keepa and Amazon's
// catalog / offers and keep one saved run in inv_cache. They research and
// recommend only: nothing here adds to the catalog or moves stock.
//
// Moved out of server.js as it was (owner 12/19: "continue extracting route
// groups from server.js into modules"). Mounted from server.js:
//   require('./research')(app, deps)
// ============================================================
const priceList = require('./lib/price-list');
const brandFinder = require('./lib/brand-finder');

module.exports = (app, { pool, ownerAuth, withTx, saveCache, upload, keepa, searchCatalogByCode, searchCatalogByKeywords, getOfferSellers }) => {
  // Price List Check (owner 11/20: an Ardell volume price list, "are you able to
  // use our brand finder to find some opportunity for us here after amazon
  // fees"). Admin → Planning. A distributor's price list (Excel or CSV) is read
  // (lib/price-list.js: its UPCs and every cost column), each UPC is matched to
  // its Amazon listings (Catalog Items search by UPC, no tokens), the listings
  // are read from Keepa as Brand Finder reads them (price, referral %, FBA fee,
  // monthly sales, sellers; about 1 token each) and every row gets profit per
  // unit after Amazon's fees for each cost column. One saved run (inv_cache
  // 'price_check'); costs and margins, so owner only.
  let priceJob = { running: false, step: '', done: 0, total: 0, error: null, startedAt: null, tokensLeft: null };
  app.post('/api/price-check/read', ownerAuth, upload.single('file'), async (req, res) => {
    let parsed;
    try {
      if (req.file) parsed = priceList.readPriceList(req.file.buffer, req.file.originalname);
      else if (req.body && req.body.text) parsed = priceList.readPriceList(Buffer.from(String(req.body.text), 'utf8'), 'pasted.txt');
      else return res.status(400).json({ ok: false, error: 'Pick a price list (Excel .xlsx or .csv), or paste it.' });
    } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
    if (!parsed.rows.length) return res.status(400).json({ ok: false, error: 'No items under the header (a UPC, or a name and a cost).' });
    if (parsed.rows.length > 2000) return res.status(400).json({ ok: false, error: 'Up to 2,000 items at a time (this list has ' + parsed.rows.length + ').' });
    res.json({ ok: true, ...parsed, name: String((req.file && req.file.originalname) || 'Pasted list').replace(/\.(xlsx|csv|txt)$/i, '').slice(0, 80) });
  });
  app.post('/api/price-check/start', ownerAuth, async (req, res) => {
    if (priceJob.running) return res.json({ ok: true, already: true });
    if (!keepa.keyOk()) return res.status(400).json({ ok: false, error: 'KEEPA_API_KEY is not set on the server.' });
    const b = req.body || {};
    const rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 2000).map(r => ({
      upc: priceList.normUpc(r.upc), name: String(r.name || '').slice(0, 160), item: String(r.item || '').slice(0, 40), section: String(r.section || '').slice(0, 120),
      casePack: parseInt(r.casePack, 10) || null, inner: parseInt(r.inner, 10) || null,
      costs: Object.fromEntries(Object.entries(r.costs || {}).slice(0, 8).map(([k, v]) => [String(k).slice(0, 40), Number(v)]).filter(([, v]) => isFinite(v) && v > 0)),
    })).filter(r => r.upc || r.name);
    if (!rows.length) return res.status(400).json({ ok: false, error: 'No items with a UPC or a name.' });
    // the brand typed for the list, added to name searches (rows with no UPC)
    const brand = String(b.brand || '').trim().slice(0, 60);
    const other = Math.max(0, Math.min(50, Number(b.other) || 0));
    const name = String(b.name || 'Price list').slice(0, 80), costCols = (Array.isArray(b.costCols) ? b.costCols : []).map(x => String(x).slice(0, 40)).slice(0, 8);
    priceJob = { running: true, step: 'Starting…', done: 0, total: rows.length, error: null, startedAt: new Date().toISOString(), tokensLeft: null };
    res.json({ ok: true, started: true, total: rows.length });
    (async () => {
      try {
        priceJob.step = 'Finding each UPC on Amazon…';
        const byCode = await searchCatalogByCode(rows.map(r => r.upc).filter(Boolean), t => { priceJob.step = t; });
        // No UPC, or a UPC Amazon doesn't know: find it by name (owner 12/2),
        // only listings that are the item (priceList.pickByName); 300 a run.
        const byName = {};
        const lost = rows.filter(r => !(r.upc && (byCode[r.upc] || []).length) && r.name).slice(0, 300);
        if (lost.length) {
          priceJob.step = `Finding ${lost.length} item${lost.length === 1 ? '' : 's'} by name…`;
          const found = await searchCatalogByKeywords(lost.map(r => priceList.nameQuery(r, brand)), t => { priceJob.step = t; });
          for (const r of lost) { const hit = priceList.pickByName(r, found[priceList.nameQuery(r, brand)] || []); if (hit.length) byName[r.upc || 'name:' + r.name] = hit; }
        }
        const listOf = r => (r.upc && (byCode[r.upc] || []).length) ? byCode[r.upc] : (byName[r.upc || 'name:' + r.name] || []);
        const asins = [...new Set([...Object.values(byCode), ...Object.values(byName)].flat().map(l => l.asin))];
        priceJob.step = `Reading ${asins.length} Amazon listings (price, fees, sales, sellers)…`;
        const k = asins.length ? await keepa.getProducts(asins, t => { priceJob.step = 'Keepa: ' + t; }, null, { buybox: false }) : { products: [], tokensLeft: null, failed: [] };
        priceJob.tokensLeft = k.tokensLeft;
        const kp = Object.fromEntries((k.products || []).map(p => [p.asin, p]));
        const out = rows.map(r => {
          const found = listOf(r), named = !!found.length && !(r.upc && (byCode[r.upc] || []).length);
          const listings = found.map(l => ({ ...l, k: kp[l.asin] }));
          // key: the line's id for Remove (its UPC, or its name when it has none)
          return { ...r, key: r.upc || 'name:' + r.name, ...priceList.scoreRow(r, listings, other), onAmazon: found.length, byName: named };
        });
        priceJob.done = rows.length;
        // Added to what's saved, not in place of it (owner 12/1: "when i add
        // stuff to the list it deletes the previous items"). A list checked
        // again under the same name replaces only its own lines.
        const at = new Date().toISOString();
        await withTx(async (db) => {
          const cur = (await db.query("SELECT data FROM inv_cache WHERE cache_key='price_check' FOR UPDATE")).rows[0];
          const next = priceList.checkAdd(cur && cur.data, { name, at, other, costCols, count: out.length, keepaFailed: (k.failed || []).length }, out);
          await db.query(`INSERT INTO inv_cache(cache_key, data, updated_at) VALUES('price_check', $1, now())
            ON CONFLICT (cache_key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [JSON.stringify(next)]);
        });
        priceJob.step = 'Done';
      } catch (e) { priceJob.error = e.message; priceJob.step = 'Stopped'; }
      finally { priceJob.running = false; }
    })();
  });
  const { checkLists: priceCheckLists, checkPack: priceCheckPack } = priceList;
  // Delete one list, one brand (Amazon's brand on the listing found) or all of it.
  app.post('/api/price-check/delete', ownerAuth, async (req, res) => {
    const b = req.body || {};
    if (priceJob.running) return res.status(409).json({ ok: false, error: 'A check is running. Delete when it finishes.' });
    if (!b.all && !b.list && !b.brand) return res.status(400).json({ ok: false, error: 'Pick a list or a brand.' });
    const removed = await withTx(async (db) => {
      const cur = (await db.query("SELECT data FROM inv_cache WHERE cache_key='price_check' FOR UPDATE")).rows[0];
      const old = priceCheckLists(cur && cur.data);
      const gone = r => b.all || (b.list && r.list === String(b.list)) || (b.brand && String(r.brand || '').toLowerCase() === String(b.brand).toLowerCase());
      const keep = old.rows.filter(r => !gone(r));
      if (keep.length === old.rows.length) return 0;
      await db.query("UPDATE inv_cache SET data=$1, updated_at=now() WHERE cache_key='price_check'", [JSON.stringify(priceCheckPack(old.lists, keep))]);
      return old.rows.length - keep.length;
    });
    res.json({ ok: true, removed });
  });
  app.get('/api/price-check', ownerAuth, async (req, res) => {
    const raw = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='price_check'")).rows[0] || {}).data || null;
    const d = raw && Array.isArray(raw.rows) ? Object.assign({}, raw, priceCheckPack(priceCheckLists(raw).lists, priceCheckLists(raw).rows)) : raw;
    // a listing whose title shares no word with the list's name is flagged
    // (owner 12/1: dog food on a shampoo's UPC); worked out on read, so a run
    // saved before this is flagged too
    if (d && Array.isArray(d.rows)) for (const r of d.rows) r.mismatch = !!r.found && priceList.nameMatch(r.name, r.title) === false;
    res.json({ ok: true, data: d, job: priceJob });
  });
  // Take wrong matches out of the saved run, or put them back (owner 12/1:
  // "need an option to delete some lines"). Marked, not deleted, so the screen
  // can list them and restore one; a new check starts clean.
  app.post('/api/price-check/remove', ownerAuth, async (req, res) => {
    const upcs = new Set((Array.isArray(req.body && req.body.upcs) ? req.body.upcs : []).map(String).slice(0, 2000));
    const removed = !(req.body && req.body.removed === false);
    if (!upcs.size) return res.status(400).json({ ok: false, error: 'Pick a line first.' });
    if (priceJob.running) return res.status(409).json({ ok: false, error: 'A check is running. Remove lines when it finishes.' });
    const n = await withTx(async (db) => {
      const row = (await db.query("SELECT data FROM inv_cache WHERE cache_key='price_check' FOR UPDATE")).rows[0];
      const d = row && row.data; if (!d || !Array.isArray(d.rows)) return 0;
      let n = 0;
      for (const r of d.rows) if (upcs.has(String(r.key || r.upc).replace(/'/g, '')) && !!r.removed !== removed) { r.removed = removed; n++; }
      if (n) await db.query("UPDATE inv_cache SET data=$1 WHERE cache_key='price_check'", [JSON.stringify(d)]);
      return n;
    });
    res.json({ ok: true, changed: n });
  });

  // Cosmoprof brands worth adding: listings open to 3+ third-party sellers,
  // 100+ a day between them (lib/brand-finder.js). The brand list is pasted
  // (Cosmoprof needs the owner's login; Claude in Chrome on their computer can
  // copy it). Per brand: Keepa's finder for its listings with enough sellers,
  // then the top ones read for sales and seller counts. Saved brand by brand
  // in inv_cache 'brand_finder', so a stop keeps what's done and a re-run
  // skips brands checked in the last 7 days unless asked.
  let brandJob = { running: false, step: '', done: 0, total: 0, error: null, startedAt: null };
  app.post('/api/brand-finder/start', ownerAuth, async (req, res) => {
    if (brandJob.running) return res.json({ ok: true, already: true });
    if (!keepa.keyOk()) return res.status(400).json({ ok: false, error: 'KEEPA_API_KEY is not set on the server.' });
    const b = req.body || {};
    const brands = brandFinder.parseBrands(b.text || (Array.isArray(b.brands) ? b.brands.join('\n') : ''));
    if (!brands.length) return res.status(400).json({ ok: false, error: 'Paste at least one brand name.' });
    if (brands.length > 500) return res.status(400).json({ ok: false, error: 'Up to 500 brands at a time.' });
    // The owner's three rules (12/19): the brand not selling, 2–3+ other
    // third-party sellers, Amazon's Buy Box share 75% or less; volume after.
    // bbRead: how many of a brand's candidate listings get Keepa's real 90-day
    // Buy Box % (3 tokens each instead of 1); the rest use the in-stock estimate.
    const opt = { minSellers: Math.max(1, Math.min(20, parseInt(b.minSellers, 10) || 3)), minPerDay: Math.max(1, Math.min(10000, Number(b.minPerDay) || 100)), perBrand: Math.max(10, Math.min(100, parseInt(b.perBrand, 10) || 30)),
      maxAmazonPct: Math.max(0, Math.min(100, b.maxAmazonPct === '' || b.maxAmazonPct == null || isNaN(Number(b.maxAmazonPct)) ? 75 : Number(b.maxAmazonPct))),
      bbRead: Math.max(0, Math.min(30, b.bbRead === '' || b.bbRead == null || isNaN(parseInt(b.bbRead, 10)) ? 10 : parseInt(b.bbRead, 10))) };
    const prev = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='brand_finder'")).rows[0] || {}).data || {};
    const results = prev.results || {};
    const fresh = r => r && r.at && Date.now() - new Date(r.at).getTime() < 7 * 86400000 && r.opt && r.opt.minSellers === opt.minSellers && r.opt.perBrand === opt.perBrand
      // checked before the spellings and real sellers (11/8) or retail prices
      // (11/9): checked again
      && Array.isArray(r.tried) && 'medianPrice' in r
      // checked before the three rules (12/19), or with another Amazon limit: checked again
      && 'passPerDay' in r && r.opt.maxAmazonPct === opt.maxAmazonPct && r.opt.bbRead === opt.bbRead;
    // Brands the owner removed (no potential) aren't checked again: no tokens spent on them.
    const marks = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='brand_finder_marks'")).rows[0] || {}).data || {};
    const removed = new Set(marks.removed || []), aliases = marks.aliases || {};
    // seller names already looked up (Keepa charges per seller): kept for good
    const sellerNames = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='seller_names'")).rows[0] || {}).data || {};
    const todo = (b.recheck ? brands : brands.filter(x => !fresh(results[x.toLowerCase()]))).filter(x => !removed.has(x.toLowerCase()));
    brandJob = { running: true, step: 'Starting…', done: 0, total: todo.length, skipped: brands.length - todo.length, error: null, startedAt: new Date().toISOString(), tokensLeft: null };
    res.json({ ok: true, started: true, total: todo.length, skipped: brands.length - todo.length });
    (async () => {
      const save = async () => saveCache('brand_finder', { at: new Date().toISOString(), opt, brands, results });
      try {
        for (const brand of todo) {
          brandJob.step = `${brand}: finding its listings on Amazon…`;
          try {
            // Every spelling at once (Cosmoprof's "John Paul Mitchell Systems" is
            // "Paul Mitchell" on Amazon), plus what the owner typed for it.
            const variants = brandFinder.brandVariants(brand, aliases[brand.toLowerCase()] || []);
            const f = await keepa.findAsins(brandFinder.finderSelection(brand, opt, variants), t => { brandJob.step = `${brand}: ${t}`; });
            brandJob.tokensLeft = f.tokensLeft;
            const top = f.asins.slice(0, opt.perBrand);
            let products = [];
            if (top.length) {
              brandJob.step = `${brand}: reading ${top.length} listings (sales, sellers)…`;
              const r = await keepa.getProducts(top, t => { if (/waiting/.test(t)) brandJob.step = `${brand}: ${t}`; }, null, { buybox: false });
              products = r.products; if (r.tokensLeft != null) brandJob.tokensLeft = r.tokensLeft;
            }
            // The real sellers on its 8 best listings (Amazon's offers, no
            // tokens): the exact reseller count and whether the brand itself
            // sells there (owner 11/8, "I meant the actual brand selling").
            let offers = {}, own = { sells: null, sellers: [], checked: 0 };
            const first = brandFinder.scoreBrand(brand, products, opt, { variants });
            // the open listings first: those are the ones the brand's own selling decides
            const look = first.listings.filter(l => l.open).concat(first.listings.filter(l => !l.open)).slice(0, 12).map(l => l.asin);
            if (look.length) {
              brandJob.step = `${brand}: reading who sells its top ${look.length} listings…`;
              try {
                offers = await getOfferSellers(look, t => { brandJob.step = `${brand}: ${t}`; });
                const ids = [...new Set(Object.values(offers).flatMap(o => (o.sellers || []).map(x => x.id)))].filter(id => id && !sellerNames[id] && id !== 'ATVPDKIKX0DER');
                if (ids.length) { Object.assign(sellerNames, await keepa.getSellerNames(ids)); await saveCache('seller_names', sellerNames); }
                own = brandFinder.brandSellers(offers, sellerNames, variants, 'ATVPDKIKX0DER');
              } catch (e2) { own.error = String(e2.message).slice(0, 150); }
            }
            const ctx = { variants, offers, brandSellerIds: own.sellers.map(x => x.id), brandSells: own.checked ? own.sells : null };
            let sc = brandFinder.scoreBrand(brand, products, opt, ctx);
            // Keepa's real 90-day Buy Box % for the listings it could decide
            // (open, selling, Amazon on them): the estimate from Amazon's
            // in-stock days is only the fallback, and is marked.
            const cand = brandFinder.bbCandidates(sc, opt.bbRead);
            if (cand.length) {
              brandJob.step = `${brand}: reading Amazon's Buy Box share on ${cand.length} listing${cand.length === 1 ? '' : 's'}…`;
              try {
                const r2 = await keepa.getProducts(cand, t => { if (/waiting/.test(t)) brandJob.step = `${brand}: ${t}`; }, null, {});
                if (r2.tokensLeft != null) brandJob.tokensLeft = r2.tokensLeft;
                const bb = {}; for (const x of r2.products) if (x.asin) bb[x.asin] = x;
                products = products.map(x => bb[x.asin] && bb[x.asin].amazonBuyBoxPct != null ? { ...x, amazonBuyBoxPct: bb[x.asin].amazonBuyBoxPct, buyBoxWinners3P: bb[x.asin].buyBoxWinners3P } : x);
                sc = brandFinder.scoreBrand(brand, products, opt, ctx);
              } catch (e3) { sc.bbError = String(e3.message).slice(0, 150); }
            }
            results[brand.toLowerCase()] = { ...sc, found: f.total, tried: variants, brandSells: own.sells, brandStores: own.sellers, sellersChecked: own.checked, sellersError: own.error || null, at: new Date().toISOString(), opt };
          } catch (e) {
            results[brand.toLowerCase()] = { brand, error: String(e.message).slice(0, 200), at: new Date().toISOString(), opt };
            if (/KEEPA_API_KEY|invalid|unauthor/i.test(e.message)) throw e;
          }
          brandJob.done++;
          await save();
        }
        brandJob.step = 'Done';
      } catch (e) { brandJob.error = e.message; brandJob.step = 'Stopped'; await save().catch(() => {}); }
      finally { brandJob.running = false; }
    })();
  });
  app.get('/api/brand-finder/status', ownerAuth, (req, res) => res.json(brandJob));
  app.get('/api/brand-finder', ownerAuth, async (req, res) => {
    const d = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='brand_finder'")).rows[0] || {}).data || null;
    // Brands we already sell: from the catalog's own Keepa brand names
    const mine = new Set();
    try {
      const md = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='market_data'")).rows[0] || {}).data;
      const list = Array.isArray(md) ? md : (md && (md.products || md.items)) || [];
      for (const p of list) if (p && p.brand) mine.add(String(p.brand).toLowerCase());
    } catch (e) {}
    const marks = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='brand_finder_marks'")).rows[0] || {}).data || {};
    res.json({ ok: true, data: d, ourBrands: [...mine], job: brandJob, marks: { potential: marks.potential || [], removed: marks.removed || [], aliases: marks.aliases || {} } });
  });
  // The owner's calls on brands (owner 11/8): ✓ potential (its own section at
  // the top) or ✕ no potential (hidden, kept in a Removed list to restore, and
  // not checked again). { brand, mark: 'potential' | 'removed' | null }.
  app.post('/api/brand-finder/mark', ownerAuth, async (req, res) => {
    const k = String((req.body && req.body.brand) || '').trim().toLowerCase().slice(0, 60);
    const mark = req.body && req.body.mark;
    if (!k) return res.status(400).json({ ok: false, error: 'brand required' });
    if (mark != null && !['potential', 'removed'].includes(mark)) return res.status(400).json({ ok: false, error: 'mark must be potential, removed or null' });
    const cur = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='brand_finder_marks'")).rows[0] || {}).data || {};
    const pot = new Set(cur.potential || []), rem = new Set(cur.removed || []), aliases = cur.aliases || {};
    // The Amazon name(s) for a brand the spellings didn't find: { brand, alias: "Paul Mitchell, Tea Tree" }
    if (req.body && req.body.alias != null) {
      const list = String(req.body.alias).split(',').map(x => x.trim()).filter(Boolean).slice(0, 8).map(x => x.slice(0, 60));
      if (list.length) aliases[k] = list; else delete aliases[k];
      const data = { potential: [...pot], removed: [...rem], aliases };
      await saveCache('brand_finder_marks', data);
      return res.json({ ok: true, marks: data });
    }
    pot.delete(k); rem.delete(k);
    if (mark === 'potential') pot.add(k); else if (mark === 'removed') rem.add(k);
    const data = { potential: [...pot], removed: [...rem], aliases };
    await saveCache('brand_finder_marks', data);
    res.json({ ok: true, marks: data });
  });
};
