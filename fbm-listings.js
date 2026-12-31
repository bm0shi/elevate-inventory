// FBM listings: send a product to FBM, keep its quantity on free stock and its price on the FBA price, pause, remove, and its sales.
//
// Owner 12/23: "select it and click send to fbm … show its active … track
// whats in fbm … its sales for the day, 7 day and 30 day" and "it must always
// match our FBA price", the night drop included. Rules: lib/fbm-listings.js. Orders: fbm-orders.js.
// Every write calls requireAccount() first and goes only to an FBM- SKU.
const L = require('./lib/fbm-listings');
const { heldSql } = require('./lib/fbm');
const { skuKey } = require('./lib/reprice');

const PRICE_MS = 10 * 60000, STATUS_MS = 10 * 60000, FRESH_ORDERS_MS = 12 * 60000, READ_FIRST_MS = 5 * 60000;
const money = n => '$' + Number(n).toFixed(2);

module.exports = (app, { pool, ownerAuth, spapi, requireAccount, saveCache, sendAlert, badQty, pollFbmOrders }) => {
  const cache = async k => ((await pool.query('SELECT data FROM inv_cache WHERE cache_key=$1', [k])).rows[0] || {}).data || null;
  const pausedAll = async () => !!((await cache('fbm_paused')) || {}).on;
  // One job at a time talks to Amazon about FBM (the minute's check, a publish, a pause).
  let chain = Promise.resolve();
  const exclusive = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const say = (code, msg) => Object.assign(new Error(msg), { say: code });
  const route = fn => async (req, res) => {
    try { res.json({ ok: true, ...(await fn(req.body || {}, req)) }); }
    catch (e) { if (!e.say) console.error('[FBM]', e.message); res.status(e.say || 502).json({ ok: false, error: e.message }); }
  };

  // ---------- Stock ----------
  async function partsOf(asins) {
    const by = {};
    for (const a of asins) by[a] = [];
    for (const r of (await pool.query('SELECT bundle_asin, component_asin, COALESCE(qty,1) AS per FROM inv_bundles WHERE bundle_asin = ANY($1)', [asins])).rows) by[r.bundle_asin].push({ asin: r.component_asin, per: Number(r.per) || 1 });
    for (const a of asins) if (!by[a].length) by[a] = [{ asin: a, per: 1 }];
    return by;
  }
  // Free bottles, as everywhere: on the shelf, less prepped (pre-labeled included), Pending Prep and FBM orders waiting.
  async function freeOf(asins) {
    const out = {};
    for (const r of (await pool.query(`SELECT s.asin, s.onhand
        - COALESCE((SELECT qty FROM inv_prepped WHERE asin=s.asin),0)
        - COALESCE((SELECT SUM(pr.qty * b.qty) FROM inv_prepped pr JOIN inv_bundles b ON b.bundle_asin=pr.asin WHERE b.component_asin=s.asin),0)
        - COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=s.asin AND is_duo=false),0)
        - COALESCE((SELECT SUM(pp.qty * b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=s.asin),0)
        - ${heldSql('s.asin')} AS free FROM inv_stock s WHERE s.asin = ANY($1)`, [asins])).rows) out[r.asin] = Math.max(0, Number(r.free));
    return out;
  }
  // What every listing may show now. extra: one about to be added.
  async function wanted(extra) {
    const rows = (await pool.query("SELECT asin, max_qty FROM inv_fbm_listings WHERE state='on'")).rows.filter(r => !extra || r.asin !== extra.asin);
    if (extra) rows.push({ asin: extra.asin, max_qty: extra.max });
    rows.sort((a, b) => a.asin.localeCompare(b.asin));
    const parts = await partsOf(rows.map(r => r.asin));
    const free = await freeOf([...new Set(Object.values(parts).flat().map(p => p.asin))]);
    return { qty: L.allocate(rows.map(r => ({ asin: r.asin, parts: parts[r.asin], max: r.max_qty })), free), parts, free };
  }

  // ---------- Price ----------
  // Amazon first, the repricer's rows second: it saves a row before it lowers a price.
  async function targetPrice(sid, fbaSku) {
    const l = await spapi.getListingPrice(sid, fbaSku);
    if (!l.found) return { price: null, why: `the FBA listing ${fbaSku} is not on Amazon` };
    const rows = (await pool.query(`SELECT sku, original_price, drop_price, outcome, restore_status, dropped_at FROM inv_reprice
      WHERE restore_status='pending' OR (restore_status IN ('restored','cleared') AND updated_at > now() - interval '3 hours') ORDER BY dropped_at DESC NULLS LAST`)).rows;
    const price = L.matchPrice(l.price, fbaSku, rows);
    return { price, asin: l.asin, productType: l.productType, why: price ? null : 'the FBA listing has no price' };
  }
  const templates = {};
  async function templateFor(sid, type) {
    const k = sid + '|' + type;
    if (!templates[k] || Date.now() - templates[k].at > 3600000) templates[k] = { at: Date.now(), ...L.templateId(await spapi.getOfferSchema(sid, type)) };
    const t = templates[k];
    if (!t.id) { delete templates[k]; throw say(400, `Amazon doesn't show a shipping template called “${L.TEMPLATE}” for this product, so it was not listed.${t.names.length ? ' It shows: ' + t.names.slice(0, 8).join(', ') + '.' : ''}`); }
    return t.id;
  }

  // Everything a new listing needs, or why it can't be one.
  // Someone else's SKU here, or a listing already on Amazon under it: a PUT would overwrite that one.
  const skuTaken = async (sku, asin) => (await pool.query(`SELECT 1 FROM inv_fbm_listings WHERE UPPER(fbm_sku)=$1 AND asin<>$2
    UNION ALL SELECT 1 FROM inv_products WHERE UPPER(sku)=$1 UNION ALL SELECT 1 FROM inv_sku_map WHERE UPPER(sku)=$1 AND asin IS DISTINCT FROM $2 LIMIT 1`, [sku, asin])).rows.length > 0;
  async function skuFor(sid, p, parts, typed, avoid = []) {
    const before = ((await pool.query('SELECT fbm_sku FROM inv_fbm_listings WHERE asin=$1', [p.asin])).rows[0] || {}).fbm_sku;
    let sku = before, error = null;
    if (typed != null && String(typed).trim() !== '') ({ sku, error = null } = L.cleanSku(typed));
    else if (!sku) for (let n = 1; n < 50; n++) { sku = L.autoSku({ ...p, parts }, n); if (!avoid.includes(sku) && !(await skuTaken(sku, p.asin))) break; }
    if (!error && await skuTaken(sku, p.asin)) error = `The SKU ${sku} is already used by another product. Type a different one.`;
    if (!error && sku !== before && (await spapi.getFbmListing(sid, sku)).found) error = `You already have a listing on Amazon with the SKU ${sku}. Type a different one.`;
    return { sku, skuError: error };
  }
  async function plan(asin, max, typedSku, avoid) {
    let sid; try { sid = await requireAccount(); } catch (e) { throw say(400, e.message + ' Go to Admin → FBM.'); }
    const p = (await pool.query('SELECT asin, name, COALESCE(NULLIF(variant,\'\'), variant_amz) AS variant, sku, avg_cost::float AS cost, hazmat, COALESCE(is_part,false) AS is_part FROM inv_products WHERE asin=$1', [asin])).rows[0];
    if (!p) throw say(404, 'That product is not in the catalog.');
    if (p.is_part) throw say(400, 'This is a part: it has no Amazon listing of its own.');
    if (!p.sku) throw say(400, 'This product has no FBA SKU in the app yet, so there is no FBA price to match.');
    if (L.isFbmSku(p.sku)) throw say(400, 'The app has an FBM SKU saved as this product’s FBA SKU. Fix the SKU first.');
    if ((await pool.query('SELECT 1 FROM inv_stopped_listings WHERE asin=$1', [asin])).rows.length) throw say(400, 'Amazon stopped this listing, so it can’t go on FBM.');
    const cur = (await pool.query("SELECT * FROM inv_fbm_listings WHERE asin=$1 AND state<>'removed'", [asin])).rows[0];
    if (cur) throw say(400, 'This is already on FBM.');
    const w = await wanted({ asin, max }), qty = w.qty[asin];
    const t = await targetPrice(sid, p.sku);
    if (!t.price) throw say(400, `Can't match the FBA price: ${t.why}.`);
    if (t.asin && t.asin !== asin) throw say(400, `Amazon has the FBA SKU ${p.sku} under ${t.asin}, not ${asin}. Not listed.`);
    if (!t.productType) throw say(400, 'Amazon gave no product type for the FBA listing. Try again later.');
    const { sku, skuError } = await skuFor(sid, p, w.parts[asin], typedSku, avoid), other = (await spapi.findOwnFbm(sid, asin)).filter(x => x.sku !== sku && x.qty > 0);
    if (other.length) throw say(400, `You already have an FBM listing of this, SKU ${other[0].sku} with ${other[0].qty} up. Close it in Seller Central first: two would sell the same bottles twice.`);
    return { sid, sku, skuError, p, qty, price: t.price, productType: t.productType, templateId: await templateFor(sid, t.productType),
      parts: w.parts[asin].map(x => ({ ...x, free: w.free[x.asin] || 0 })) };
  }
  async function referral(asin) { const m = ((await cache('market_data')) || []).find(x => x.asin === asin); return m && m.referralPct > 0 ? Number(m.referralPct) : 15; }
  const readMax = v => { if (v == null || v === '') return null; const n = Number(v); if (!Number.isInteger(n) || badQty(n)) throw say(400, 'The most to list must be a whole number of 1 or more, or empty.'); return n; };
  const readShip = v => { if (v == null || v === '') return null; const n = Number(v); if (!(n >= 0 && n < 1000)) throw say(400, 'The shipping cost must be a dollar amount.'); return Math.round(n * 100) / 100; };

  app.post('/api/fbm/listings/check', ownerAuth, route(b => exclusive(async () => {
    // avoid: SKUs already given to others in the same batch, not saved yet
    const x = await plan(String(b.asin || ''), readMax(b.maxQty), b.sku, (Array.isArray(b.avoid) ? b.avoid : []).slice(0, 300).map(String));
    let refused = null;
    if (x.qty > 0 && !x.skuError) try { await spapi.putFbmListing(x.sid, x.sku, { asin: x.p.asin, ...x }, true); } catch (e) { refused = e.message; }
    return { asin: x.p.asin, name: x.p.name, sku: x.sku, skuError: x.skuError, skuMax: L.SKU_MAX, price: x.price, qty: x.qty, parts: x.parts, template: L.TEMPLATE, cost: x.p.cost, referralPct: await referral(x.p.asin), hazmat: x.p.hazmat === true, pausedAll: await pausedAll(), refused };
  })));
  app.post('/api/fbm/listings/publish', ownerAuth, route(b => exclusive(async () => {
    const asin = String(b.asin || ''), max = readMax(b.maxQty), ship = readShip(b.shipCost);
    const x = await plan(asin, max, b.sku);
    if (x.skuError) throw say(400, x.skuError);
    if (!(x.qty > 0)) throw say(400, `No free stock to list.`);
    if (Math.abs(Number(b.price) - x.price) > 0.005) throw say(409, `The FBA price is now ${money(x.price)}. Open it again to see it before publishing.`);
    const qty = (await pausedAll()) ? 0 : x.qty;
    // Saved first: if Amazon takes it but the answer is lost, the minute's check still looks after it.
    await pool.query(`INSERT INTO inv_fbm_listings(asin, fbm_sku, fba_sku, product_type, max_qty, ship_cost, want_qty, sent_at) VALUES($1,$2,$3,$4,$5,$6,$7,now())
      ON CONFLICT (asin) DO UPDATE SET fbm_sku=$2, fba_sku=$3, product_type=$4, max_qty=$5, ship_cost=$6, want_qty=$7, state='on', sent_qty=NULL, sent_price=NULL, sent_at=now(), on_amazon=false, buyable=false,
        live_qty=NULL, live_price=NULL, price_at=NULL, status_at=NULL, error=NULL, fails=0, retry_at=NULL, published_at=now()`, [asin, x.sku, x.p.sku, x.productType, max, ship, qty]);
    try { await spapi.putFbmListing(x.sid, x.sku, { asin, ...x, qty }); }
    catch (e) {
      if (e.refused || (e.status >= 400 && e.status < 500)) { await pool.query("UPDATE inv_fbm_listings SET state='removed', error=$2 WHERE asin=$1", [asin, e.message.slice(0, 500)]); throw say(400, e.message); }
      await pool.query('UPDATE inv_fbm_listings SET error=$2 WHERE asin=$1', [asin, 'Not sure Amazon got it: ' + e.message.slice(0, 400)]);
      return { sku: x.sku, qty, price: x.price, unsure: true };
    }
    await pool.query('UPDATE inv_fbm_listings SET sent_qty=$2, sent_price=$3, price_at=now() WHERE asin=$1', [asin, qty, x.price]);
    // so settlements and P&L know which product this SKU is
    await pool.query(`INSERT INTO inv_sku_map(sku, asin, source, updated_at) VALUES($1,$2,'fbm',now()) ON CONFLICT (sku) DO UPDATE SET asin=$2, source='fbm', updated_at=now()`, [x.sku, asin]);
    console.log(`[FBM] ${x.sku} published: ${qty} at ${money(x.price)}.`);
    return { sku: x.sku, qty, price: x.price };
  })));

  // ---------- Keeping them right (every minute) ----------
  // Compares instead of listening: receiving, counts, prep, sales and undo all
  // change free stock, and a missed hook would be an oversold order.
  let lockAlerted = false;
  async function syncAll() {
    const all = await pausedAll();
    let rows = (await pool.query("SELECT * FROM inv_fbm_listings WHERE state<>'removed' ORDER BY asin")).rows;
    if (!rows.length) return { n: 0 };
    let sid;
    try { sid = await requireAccount(); lockAlerted = false; }
    catch (e) {
      await saveCache('fbm_sync', { at: new Date().toISOString(), error: e.message });
      if (!lockAlerted) { lockAlerted = true; sendAlert('FBM listings are not being updated', e.message + '\n\nAdmin → FBM.', { tags: 'warning' }); }
      return { n: rows.length, failed: rows.length, error: e.message };
    }
    let poll = (await cache('fbm_poll')) || {}, want = (await wanted()).qty;
    const old = (t, ms) => !t || Date.now() - new Date(t).getTime() > ms;
    // The orders are read hourly (12/31), and Amazon lowers a listing itself on
    // each sale: a quantity worked out without the newest orders would put units
    // already sold back up. So when one is about to change, read them first (at
    // most every 5 minutes), then work the quantities out again.
    const changing = r => { const q = all || r.state === 'paused' ? 0 : want[r.asin] || 0; return q > 0 && r.on_amazon && q !== r.sent_qty && !(r.retry_at && new Date(r.retry_at) > new Date()); };
    if (pollFbmOrders && old(poll.at, READ_FIRST_MS) && old(poll.errorAt, READ_FIRST_MS) && rows.some(changing)) {
      await pollFbmOrders();
      poll = (await cache('fbm_poll')) || {}; want = (await wanted()).qty;
      rows = (await pool.query("SELECT * FROM inv_fbm_listings WHERE state<>'removed' ORDER BY asin")).rows;
    }
    const ordersFresh = Date.now() - Date.parse(poll.at || 0) < FRESH_ORDERS_MS;
    let failed = 0;
    // When the repricer last touched each FBA SKU: FBM follows on the next minute, down and back up.
    const moved = {};
    for (const x of (await pool.query("SELECT sku, MAX(updated_at) AS at FROM inv_reprice WHERE restore_status IS NOT NULL AND updated_at > now() - interval '1 day' GROUP BY sku")).rows) moved[skuKey(x.sku)] = x.at;
    for (const r of rows) {
      const set = (sql, args) => pool.query(`UPDATE inv_fbm_listings SET ${sql} WHERE asin=$1`, [r.asin, ...args]);
      const q = all || r.state === 'paused' ? 0 : want[r.asin] || 0;
      if (q !== r.want_qty) await set('want_qty=$2', [q]);
      if (r.retry_at && new Date(r.retry_at) > new Date() && q !== 0) { failed++; continue; }
      try {
        // Is it there? Amazon takes a few minutes to show a new one.
        if (old(r.status_at, r.on_amazon && r.buyable ? STATUS_MS : 55000)) {
          const a = await spapi.getFbmListing(sid, r.fbm_sku);
          const settled = old(r.sent_at, 15 * 60000);
          if (!a.found && old(r.published_at, 30 * 60000)) throw new Error('Amazon has no listing with this SKU. Remove it here and send it again.');
          // Changed outside the app (Seller Central) or lost on the way: send ours again.
          const lost = a.found && settled;
          if (lost && a.qty != null && r.sent_qty != null && a.qty !== r.sent_qty) r.sent_qty = null;
          if (lost && a.price != null && r.sent_price != null && Math.abs(a.price - Number(r.sent_price)) > 0.005) { r.sent_price = null; r.price_at = null; }
          await set('on_amazon=$2, buyable=$3, live_qty=$4, live_price=$5, status_at=now(), product_type=COALESCE($6, product_type), sent_qty=$7, sent_price=$8, price_at=$9',
            [a.found, !!a.buyable, a.qty ?? null, a.price ?? null, a.productType || null, r.sent_qty, r.sent_price, r.price_at]);
          Object.assign(r, { on_amazon: a.found, product_type: a.productType || r.product_type });
          r.issue = a.found && !a.buyable && q > 0 && old(r.published_at, 30 * 60000) && a.issues.length ? a.issues.join('; ').slice(0, 400) : null;
        } else r.issue = r.error && /^Amazon says: /.test(r.error) ? r.error.slice(13) : null;
        if (!r.on_amazon) continue;
        // Price before quantity: more units never go up at an old price.
        const rp = moved[skuKey(r.fba_sku)];
        if (old(r.price_at, PRICE_MS) || r.sent_price == null || (rp && new Date(rp) > new Date(r.price_at))) {
          const readAt = new Date();
          const t = await targetPrice(sid, r.fba_sku);
          if (!t.price) throw new Error(`Can't match the FBA price: ${t.why}.`);
          if (r.sent_price == null || Math.abs(t.price - Number(r.sent_price)) > 0.005) {
            await spapi.setFbmPrice(sid, r.fbm_sku, r.product_type, t.price);
            console.log(`[FBM] ${r.fbm_sku}: price ${r.sent_price == null ? '?' : money(r.sent_price)} → ${money(t.price)} (FBA)`);
            await set('sent_price=$2, sent_at=now()', [t.price]);
          }
          await set('price_at=$2', [readAt]);
        }
        await sendQty(sid, r, q, ordersFresh, set);
        const err = r.issue ? 'Amazon says: ' + r.issue : null;
        if ((r.error || null) !== err || r.fails) await set('error=$2, fails=0, retry_at=NULL', [err]);
      } catch (e) {
        failed++;
        // Whatever went wrong, going to 0 or down must not wait for it.
        if (r.on_amazon && (r.sent_qty == null || q < r.sent_qty)) await sendQty(sid, r, q, false, set).catch(() => {});
        const n = r.fails + 1;
        await set("error=$2, fails=$3, retry_at=now() + LEAST($3::int, 15) * interval '1 minute'", [e.message.slice(0, 500), n]);
        console.error('[FBM]', r.fbm_sku, e.message);
        if (n === 3) sendAlert('FBM listing needs a look', `${r.fbm_sku}: ${e.message}\n\nThe app keeps trying. Admin → FBM.`, { tags: 'warning' });
      }
    }
    await saveCache('fbm_sync', { at: new Date().toISOString(), n: rows.length, failed, ordersFresh });
    return { n: rows.length, failed };
  }
  // Down at once; up only when the FBM orders were read lately, or units already sold would go back up.
  async function sendQty(sid, r, q, ordersFresh, set) {
    if (r.sent_qty === q) return;
    const unknown = r.sent_qty == null, base = unknown ? r.live_qty : r.sent_qty;
    if (!ordersFresh && q > 0 && (base == null || q > base)) return;
    await spapi.setFbmQuantity(sid, r.fbm_sku, r.product_type, q);
    // An order read while this was being sent cleared sent_qty: leave it cleared, so it goes again.
    await pool.query('UPDATE inv_fbm_listings SET sent_qty=$2, sent_at=now() WHERE asin=$1 AND sent_qty IS NOT DISTINCT FROM $3', [r.asin, q, r.sent_qty]);
    r.sent_qty = q;
  }
  let ticking = false;
  const tick = () => { if (ticking) return; ticking = true; exclusive(syncAll).catch(e => console.error('[FBM] listings check failed:', e.message)).finally(() => { ticking = false; }); };
  setInterval(tick, 60000).unref();
  setTimeout(tick, 45000).unref();

  // ---------- Pause, change, remove ----------
  const one = async asin => { const r = (await pool.query("SELECT * FROM inv_fbm_listings WHERE asin=$1 AND state<>'removed'", [String(asin || '')])).rows[0]; if (!r) throw say(404, 'That is not on FBM.'); return r; };
  // How many still show units on Amazon after a pause: only 0 of them means it worked.
  const notDown = async where => Number((await pool.query(`SELECT COUNT(*) AS n FROM inv_fbm_listings WHERE state<>'removed' AND sent_qty IS DISTINCT FROM 0 AND ${where}`)).rows[0].n);
  app.post('/api/fbm/listings/pause-all', ownerAuth, route(async b => {
    await saveCache('fbm_paused', { on: b.paused === true, at: new Date().toISOString() });
    await exclusive(syncAll);
    return { paused: b.paused === true, stillUp: b.paused === true ? await notDown('true') : 0 };
  }));
  app.post('/api/fbm/listings/pause', ownerAuth, route(async b => {
    const r = await one(b.asin);
    await pool.query('UPDATE inv_fbm_listings SET state=$2 WHERE asin=$1', [r.asin, b.paused === true ? 'paused' : 'on']);
    await exclusive(syncAll);
    const now = await one(r.asin);
    return { paused: b.paused === true, stillUp: b.paused === true && now.sent_qty !== 0 ? 1 : 0 };
  }));
  app.post('/api/fbm/listings/update', ownerAuth, route(async b => {
    const r = await one(b.asin);
    await pool.query('UPDATE inv_fbm_listings SET max_qty=$2, ship_cost=$3 WHERE asin=$1', [r.asin, readMax(b.maxQty), readShip(b.shipCost)]);
    await exclusive(syncAll);
    return {};
  }));
  app.post('/api/fbm/listings/remove', ownerAuth, route(b => exclusive(async () => {
    const r = await one(b.asin);
    let sid; try { sid = await requireAccount(); } catch (e) { throw say(400, e.message); }
    await spapi.deleteFbmListing(sid, r.fbm_sku);
    await pool.query("UPDATE inv_fbm_listings SET state='removed', want_qty=0, sent_qty=0, on_amazon=false, buyable=false, error=NULL WHERE asin=$1", [r.asin]);
    return {};
  })));

  // ---------- Admin → FBM ----------
  app.get('/api/fbm/listings', ownerAuth, route(async () => {
    const all = await pausedAll();
    const rows = (await pool.query(`SELECT l.*, p.name, p.avg_cost::float AS cost FROM inv_fbm_listings l LEFT JOIN inv_products p ON p.asin=l.asin WHERE l.state<>'removed' ORDER BY p.name`)).rows;
    // Sales by Pacific day, as everywhere: sold when ordered, cancelled ones out.
    const D = "(ordered_at AT TIME ZONE 'America/Los_Angeles')::date", T = "(now() AT TIME ZONE 'America/Los_Angeles')::date";
    const sales = (await pool.query(`SELECT UPPER(sku) AS sku, MAX(sku) AS shown, MAX(product_asin) AS asin, MAX(ordered_at) AS last,
        ${[['d1', 0], ['d7', 6], ['d30', 29]].map(([k, n]) => `COALESCE(SUM(qty) FILTER (WHERE ${D} >= ${T} - ${n}),0)::int AS ${k}, COALESCE(SUM(qty*unit_price) FILTER (WHERE ${D} >= ${T} - ${n}),0)::float AS ${k}_usd`).join(', ')},
        COALESCE(SUM(qty) FILTER (WHERE unit_price IS NULL AND ${D} >= ${T} - 29),0)::int AS unpriced, COALESCE(SUM(qty) FILTER (WHERE state='held'),0)::int AS to_ship
      FROM inv_fbm_holds WHERE state<>'cancelled' GROUP BY UPPER(sku)`)).rows;
    const by = Object.fromEntries(sales.map(s => [s.sku, s])), none = { d1: 0, d7: 0, d30: 0, d1_usd: 0, d7_usd: 0, d30_usd: 0, unpriced: 0, to_ship: 0, last: null };
    const parts = await partsOf(rows.map(r => r.asin)), free = await freeOf([...new Set(Object.values(parts).flat().map(p => p.asin))]);
    const mk = Object.fromEntries(((await cache('market_data')) || []).map(m => [m.asin, m]));
    const out = rows.map(r => {
      const { sku, shown, asin, ...s } = by[r.fbm_sku.toUpperCase()] || none, st = L.stateOf(r, all), price = r.sent_price != null ? Number(r.sent_price) : r.live_price != null ? Number(r.live_price) : null;
      const ship = r.ship_cost != null ? Number(r.ship_cost) : null;
      return { asin: r.asin, name: r.name, sku: r.fbm_sku, state: st.key, text: st.text, paused: r.state === 'paused', qty: r.sent_qty, want: r.want_qty, max: r.max_qty, shipCost: ship, price, error: r.error, since: r.published_at,
        free: Math.min(...parts[r.asin].map(p => Math.floor((free[p.asin] || 0) / p.per))), profit: L.profit({ price, referralPct: (mk[r.asin] || {}).referralPct, cost: r.cost, ship }), ...s };
    });
    const mine = new Set(rows.map(r => r.fbm_sku.toUpperCase()));
    const names = Object.fromEntries((await pool.query('SELECT asin, name FROM inv_products WHERE asin = ANY($1)', [sales.map(s => s.asin).filter(Boolean)])).rows.map(r => [r.asin, r.name]));
    return { listings: out, others: sales.filter(s => !mine.has(s.sku) && s.d30 + s.to_ship > 0).map(s => ({ ...s, sku: s.shown, name: names[s.asin] || null })), pausedAll: all, sync: await cache('fbm_sync'), orders: ((x) => x && { at: x.at, error: x.error || null })(await cache('fbm_poll')) };
  }));
  return { syncAll: () => exclusive(syncAll) };
};
