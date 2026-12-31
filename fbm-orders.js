// FBM orders: held when they come in, taken off On Hand once when they ship, released when cancelled.
//
// The rules are lib/fbm.js; the sales pulls in server.js also hand their order
// lines to applyFbmOrders. Reads Amazon only; never changes a listing.
const fbmLib = require('./lib/fbm');
const listLib = require('./lib/fbm-listings');

module.exports = (app, { pool, auth, withTx, saveCache, sendAlert, spapi, getOrderRecords }) => {
  // ============================================================
  // FBM ORDERS OFF WAREHOUSE STOCK (owner 11/4). Orders we ship ourselves
  // (fulfillment-channel Merchant) leave our shelf, so each shipped FBM line
  // comes off On Hand once, taken where it disturbs the least (lib/fbm.js): free
  // stock, then pre-labeled, then Pending Prep, then Prepped & Ready. A unit
  // found nowhere is not taken (no count below zero) and is logged for a hand
  // fix. Runs on every orders pull (morning sync, Update today, the full pull)
  // and on the hourly check below, from fbm_since on. Shipped only: an
  // Unshipped order can still be cancelled, so it is HELD instead (below).
  // ============================================================
  async function bottleFree(db, asin) {
    const r = await db.query(
      `SELECT COALESCE((SELECT onhand FROM inv_stock WHERE asin=$1),0) AS onhand,
         COALESCE((SELECT qty FROM inv_prepped WHERE asin=$1),0)
         + COALESCE((SELECT SUM(pr.qty * b.qty) FROM inv_prepped pr JOIN inv_bundles b ON b.bundle_asin=pr.asin WHERE b.component_asin=$1),0)
         + COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=$1 AND is_duo=false),0)
         + COALESCE((SELECT SUM(pp.qty * b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=$1 AND pp.is_duo=true),0)
         + ${fbmLib.heldSql('$1')}
         AS used`, [asin]);
    return Math.max(0, Number(r.rows[0].onhand) - Number(r.rows[0].used));
  }
  const lockOrder = (db, order) => db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['fbm-order:' + order]);
  const productOf = async (db, r) => (await db.query(`SELECT asin, name FROM inv_products WHERE asin=$1 OR ($2<>'' AND UPPER(sku)=UPPER($2)) ORDER BY (asin=$1) DESC LIMIT 1`, [r.asin || '', r.sku || ''])).rows[0];
  async function applyFbmLine(db, r) {
    const key = [r.order, r.sku || '', r.asin || ''];
    // Two readers see each order now (the sales report and the hourly check):
    // one at a time per order, and the same SKU counts as the same line even if
    // one of them gives no ASIN, so it can never come off twice.
    await lockOrder(db, r.order);
    if ((await db.query(`SELECT 1 FROM inv_fbm_orders WHERE order_id=$1 AND CASE WHEN $2<>'' AND sku<>'' THEN UPPER(sku)=UPPER($2) ELSE asin=$3 END`, key)).rows.length) return null;
    const ins = await db.query(`INSERT INTO inv_fbm_orders(order_id, sku, asin, qty, ordered_at) VALUES($1,$2,$3,$4,to_timestamp($5/1000.0))
        ON CONFLICT DO NOTHING RETURNING order_id`, [...key, r.qty, r.ts]);
    if (!ins.rows.length) return null;   // already taken off
    // Its own hold ends here, so the unit it was keeping is free for it to take.
    await db.query(`UPDATE inv_fbm_holds SET state='shipped', updated_at=now() WHERE order_id=$1 AND state='held' AND CASE WHEN $2<>'' AND sku<>'' THEN UPPER(sku)=UPPER($2) ELSE asin=$3 END`, key);
    const p = await productOf(db, r);
    const done = async (taken, short, asin) => db.query('UPDATE inv_fbm_orders SET taken=$4, short=$5, product_asin=$6 WHERE order_id=$1 AND sku=$2 AND asin=$3', [...key, JSON.stringify(taken), short, asin || null]);
    if (!p) {
      await done({ why: 'not in the catalog' }, r.qty, null);
      await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
        ['note', r.asin || r.sku || '', r.sku || '', 0, `FBM order ${r.order}: ${r.qty} sold of a listing not in the catalog (${r.asin || r.sku}) — nothing taken off`]);
      return { short: r.qty, taken: 0 };
    }
    const A = p.asin;
    const comps = (await db.query('SELECT b.component_asin AS asin, COALESCE(b.qty,1) AS per, cp.name FROM inv_bundles b JOIN inv_products cp ON cp.asin=b.component_asin WHERE b.bundle_asin=$1 ORDER BY b.component_asin', [A])).rows;
    const bottles = comps.length ? comps.map(c => ({ asin: c.asin, per: Number(c.per) || 1, name: c.name })) : [{ asin: A, per: 1, name: p.name }];
    // Same per-bottle locks as Pending Prep, in the same (ASIN) order.
    for (const b of [...bottles].sort((x, y) => x.asin.localeCompare(y.asin))) await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['bottle:' + b.asin]);
    for (const b of bottles) await db.query('SELECT 1 FROM inv_stock WHERE asin=$1 FOR UPDATE', [b.asin]);
    let free = Infinity;
    for (const b of bottles) free = Math.min(free, Math.floor((await bottleFree(db, b.asin)) / b.per));
    const pr = (await db.query('SELECT qty, prelabel_qty FROM inv_prepped WHERE asin=$1 FOR UPDATE', [A])).rows[0] || { qty: 0, prelabel_qty: 0 };
    const jobs = (await db.query(`SELECT id, qty FROM inv_pending_prep WHERE asin=$1
        ORDER BY prelabel DESC, staged DESC, (claimed_by IS NULL) DESC, split_part DESC NULLS LAST, id DESC FOR UPDATE`, [A])).rows;
    const plan = fbmLib.planTake(r.qty, { free, prelabel: pr.prelabel_qty, pending: jobs, ready: pr.qty - pr.prelabel_qty });
    const fromPrepped = plan.prelabel + plan.ready;
    if (fromPrepped > 0) {
      await db.query('UPDATE inv_prepped SET qty=qty-$2, prelabel_qty=prelabel_qty-$3, updated_at=now() WHERE asin=$1', [A, fromPrepped, plan.prelabel]);
      await db.query('DELETE FROM inv_prepped WHERE asin=$1 AND qty<=0', [A]);
    }
    for (const j of plan.pending) {
      const was = jobs.find(x => x.id === j.id).qty;
      if (j.take >= was) await db.query('DELETE FROM inv_pending_prep WHERE id=$1', [j.id]);
      else await db.query('UPDATE inv_pending_prep SET qty=qty-$2 WHERE id=$1', [j.id, j.take]);
    }
    const where = fbmLib.takenText(plan);
    if (plan.taken > 0) for (const b of bottles) {
      await db.query('UPDATE inv_stock SET onhand=onhand-$2 WHERE asin=$1', [b.asin, plan.taken * b.per]);
      await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
        ['out', b.asin, b.name || '', plan.taken * b.per, `FBM order ${r.order}${comps.length ? ' (' + String(p.name || A).slice(0, 30) + ' duo)' : ''}: ${where}`]);
    }
    if (plan.short > 0) await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
      ['note', A, p.name || '', 0, `FBM order ${r.order}: ${plan.short} sold but not found in the warehouse — nothing taken off for ${plan.short === 1 ? 'it' : 'them'}; fix the count by hand if it was here`]);
    await done(plan, plan.short, A);
    return { taken: plan.taken, short: plan.short };
  }
  let fbmRun = Promise.resolve();
  // records: order lines from lib/velocity orderRecords (any pull). One at a
  // time, each line in its own transaction.
  function applyFbmOrders(records, why) {
    fbmRun = fbmRun.catch(() => {}).then(async () => {
      const c = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fbm_since'")).rows[0];
      const since = Date.parse((c && c.data && c.data.since) || '') || (Date.now() - 7 * 86400000);
      const lines = (records || []).filter(r => r.fbm && r.shipped && r.order && r.qty > 0 && r.ts >= since);
      const prev = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fbm_orders'")).rows[0] || {}).data || {};
      let applied = 0, units = 0, short = 0;
      try {
        for (const r of lines) {
          const x = await withTx(db => applyFbmLine(db, r));
          if (x) { applied++; units += x.taken; short += x.short; }
        }
        await saveCache('fbm_orders', { at: new Date().toISOString(), why, seen: lines.length, applied, units, short, since: new Date(since).toISOString(), lastApplied: applied ? new Date().toISOString() : prev.lastApplied || null });
        if (applied) console.log(`[FBM] ${why}: ${applied} new FBM line(s), ${units} unit(s) taken off${short ? ', ' + short + ' not found' : ''}.`);
      } catch (e) {
        console.error('[FBM] taking orders off stock failed:', e.message);
        await saveCache('fbm_orders', { ...prev, at: new Date().toISOString(), why, error: e.message });
      }
    });
    return fbmRun;
  }
  // Read FBM orders now: since fbm_since (at most 30 days back).
  async function checkFbmNow(why) {
    const c = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fbm_since'")).rows[0];
    const since = Math.max(Date.parse((c && c.data && c.data.since) || '') || 0, Date.now() - 30 * 86400000);
    const r = await getOrderRecords(since - 3600000);
    await applyFbmOrders(r.records, why);
    return r.failed.length ? r.failed : null;
  }
  // The first start with this: read the past week now, not at tomorrow's sync.
  setTimeout(async () => {
    try {
      const done = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fbm_orders'")).rows[0];
      if (!done && (process.env.AMAZON_REFRESH_TOKEN_FM || process.env.AMAZON_REFRESH_TOKEN)) await checkFbmNow('first run');
    } catch (e) { console.error('[FBM] first run failed:', e.message); }
  }, 3 * 60 * 1000).unref();
  // ============================================================
  // HELD WHEN ORDERED (owner 12/23: "Hold units when ordered, take them off On
  // Hand once when shipped, release them if canceled"). Every hour the FBM
  // orders changed since the last check are read from the Orders API. An order
  // not shipped yet holds its units (inv_fbm_holds): On Hand itself doesn't move,
  // but they stop being free, so prep can't take them (lib/fbm.js heldSql is in
  // every free-stock sum). Shipped: applyFbmLine, once. Cancelled: released.
  // Hourly since 12/31 (owner: every 5 minutes "that's too often"). A new order
  // can wait up to an hour to be held, so fbm-listings.js reads the orders first
  // whenever it is about to change a quantity on Amazon. Amazon allows about one
  // of these reads every 3 minutes, so never faster than that.
  // ============================================================
  const POLL_MS = 60 * 60 * 1000, OVERLAP_MS = 15 * 60 * 1000, DAY = 86400000;
  // Amazon lowers a listing's quantity itself on every order (and doesn't raise it
  // on a cancel), so what we last sent no longer stands: send it again.
  const resend = (db, sku) => db.query('UPDATE inv_fbm_listings SET sent_qty=NULL WHERE UPPER(fbm_sku)=UPPER($1)', [sku]);
  // 'held' | 'released' | 'shipped' (with what came off) | null = nothing to do
  async function syncLine(db, l, startedAt) {
    await lockOrder(db, l.order);
    const key = [l.order, l.sku, l.asin];
    const cur = (await db.query('SELECT state, qty FROM inv_fbm_holds WHERE order_id=$1 AND sku=$2 AND asin=$3 FOR UPDATE', key)).rows[0];
    if (l.state === 'shipped') {
      // Shipped before this check existed and never held: the sales report's job,
      // as before (the first run must not take a month of old orders off again).
      // Kept as a sold line either way (Admin → FBM's sales), which moves no stock.
      const sold = async () => db.query(`INSERT INTO inv_fbm_holds(order_id, sku, asin, product_asin, qty, state, ordered_at, ship_by, unit_price) VALUES($1,$2,$3,$4,$5,'shipped',to_timestamp($6/1000.0),$7,$8)
        ON CONFLICT (order_id, sku, asin) DO UPDATE SET unit_price=COALESCE(EXCLUDED.unit_price, inv_fbm_holds.unit_price), qty=EXCLUDED.qty`, [...key, ((await productOf(db, l)) || {}).asin || null, l.qty, l.ts, l.shipBy, l.price]);
      if (!(cur && cur.state === 'held') && l.ts < startedAt) { await sold(); return null; }
      const x = await applyFbmLine(db, l);
      await sold();
      if (!x && cur && cur.state === 'held') await db.query("UPDATE inv_fbm_holds SET state='shipped', updated_at=now() WHERE order_id=$1 AND sku=$2 AND asin=$3", key);
      return x ? { did: 'shipped', ...x } : null;
    }
    if (l.state === 'cancelled') {
      if (!cur || cur.state !== 'held') return null;
      await db.query("UPDATE inv_fbm_holds SET state='cancelled', updated_at=now() WHERE order_id=$1 AND sku=$2 AND asin=$3", key);
      await resend(db, l.sku);
      return { did: 'released' };
    }
    // Waiting to ship. Never reopens a line that already came off or was cancelled.
    if (cur && cur.state !== 'held') return null;
    if ((await db.query(`SELECT 1 FROM inv_fbm_orders WHERE order_id=$1 AND CASE WHEN $2<>'' AND sku<>'' THEN UPPER(sku)=UPPER($2) ELSE asin=$3 END`, key)).rows.length) return null;
    const p = await productOf(db, l);
    if (p) {
      // the same bottle locks as Pending Prep: a job being added now sees the hold, or the hold waits for it
      const bs = (await db.query('SELECT component_asin AS asin FROM inv_bundles WHERE bundle_asin=$1', [p.asin])).rows.map(b => b.asin);
      for (const b of (bs.length ? bs : [p.asin]).sort((x, y) => x.localeCompare(y))) await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['bottle:' + b]);
    }
    await db.query(`INSERT INTO inv_fbm_holds(order_id, sku, asin, product_asin, qty, state, ordered_at, ship_by, unit_price) VALUES($1,$2,$3,$4,$5,'held',to_timestamp($6/1000.0),$7,$8)
        ON CONFLICT (order_id, sku, asin) DO UPDATE SET product_asin=EXCLUDED.product_asin, qty=EXCLUDED.qty, ship_by=EXCLUDED.ship_by, unit_price=COALESCE(EXCLUDED.unit_price, inv_fbm_holds.unit_price), updated_at=now()`,
      [...key, p ? p.asin : null, l.qty, l.ts, l.shipBy, l.price]);
    if (!cur) await resend(db, l.sku);
    return cur ? null : { did: 'held' };
  }
  let pollRun = null, failingSince = 0, alerted = false;
  function pollFbmOrders() { return pollRun = pollRun || pollOnce().finally(() => { pollRun = null; }); }
  async function pollOnce() {
    const row = async k => ((await pool.query('SELECT data FROM inv_cache WHERE cache_key=$1', [k])).rows[0] || {}).data || null;
    const prev = await row('fbm_poll') || {}, now = Date.now();
    const startedAt = Date.parse(prev.startedAt || '') || now;
    try {
      // Once a day everything of the last 30 days again, in case an update was missed.
      const wide = !prev.cursor || prev.v !== 2 ||   // v2: sold lines with their price
        !(now - Date.parse(prev.wideAt || 0) < DAY);
      const from = wide ? now - 30 * DAY : Math.max(Date.parse(prev.cursor) - OVERLAP_MS, now - 30 * DAY);
      const since = Date.parse(((await row('fbm_since')) || {}).since || '') || 0;
      const orders = await spapi.getFbmOrders(from);
      const n = { held: 0, released: 0, shipped: 0 }, errs = [];
      for (const l of fbmLib.orderLines(orders)) {
        if (l.ts < since) continue;
        // one bad line must not keep the others from being held
        try { const x = await withTx(db => syncLine(db, l, startedAt)); if (x) n[x.did]++; } catch (e) { errs.push(l.order + ': ' + e.message); }
      }
      if (errs.length) throw new Error(`${errs.length} order line(s) not saved (${errs[0]})`);
      // cursor moves only when every line was saved; now − 2 min is as far as Amazon answers
      await saveCache('fbm_poll', { v: 2, startedAt: new Date(startedAt).toISOString(), cursor: new Date(now - 120000).toISOString(), wideAt: wide ? new Date(now).toISOString() : prev.wideAt, at: new Date().toISOString(), orders: orders.length, ...n });
      if (n.held || n.released || n.shipped) console.log(`[FBM] check: ${n.held} held, ${n.released} released, ${n.shipped} shipped.`);
      failingSince = 0; alerted = false;
      return n;
    } catch (e) {
      console.error('[FBM] order check failed:', e.message);
      failingSince = failingSince || now;
      if (!alerted && now - failingSince > 50 * 60000) { alerted = true; try { sendAlert('FBM orders are not being read', 'The hourly FBM order check has failed twice, so new FBM orders are not holding stock: ' + e.message, { tags: 'warning' }); } catch (_) {} }
      await saveCache('fbm_poll', { ...prev, startedAt: new Date(startedAt).toISOString(), error: e.message, errorAt: new Date().toISOString() }).catch(() => {});
      return { error: e.message };
    }
  }
  if (process.env.AMAZON_REFRESH_TOKEN_FM || process.env.AMAZON_REFRESH_TOKEN) {
    setTimeout(pollFbmOrders, 90 * 1000).unref();
    setInterval(pollFbmOrders, POLL_MS).unref();
  }
  let fbmJob = { running: false };
  // FBM orders taken off stock lately (units only, no money): the Activity box.
  app.get('/api/fbm/recent', auth, async (req, res) => {
    const rows = (await pool.query(`SELECT f.order_id, f.sku, f.asin, f.qty, f.ordered_at, f.applied_at, f.product_asin, f.taken, f.short, p.name
        FROM inv_fbm_orders f LEFT JOIN inv_products p ON p.asin = f.product_asin
       WHERE f.applied_at > now() - interval '14 days' ORDER BY f.ordered_at DESC LIMIT 200`)).rows;
    const st = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fbm_orders'")).rows[0] || {}).data || null;
    // Orders waiting to ship: their units are held.
    const held = (await pool.query(`SELECT h.order_id, h.sku, h.asin, h.qty, h.ordered_at, h.ship_by, h.product_asin, p.name
        FROM inv_fbm_holds h LEFT JOIN inv_products p ON p.asin = h.product_asin WHERE h.state='held' ORDER BY h.ship_by NULLS LAST, h.ordered_at`)).rows;
    const poll = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fbm_poll'")).rows[0] || {}).data || null;
    res.json({ ok: true, held, poll: poll && { at: poll.at || null, error: poll.error || null }, rows: rows.map(r => ({ ...r, where: r.taken && r.taken.why ? r.taken.why : fbmLib.takenText(r.taken || {}) })), status: st, running: fbmJob.running });
  });
  // Units taken off for FBM orders in the last 7 days, per ASIN, for On Hand's
  // "−3 FBM" marker (owner 11/4, "add a small marker"): bottles as On Hand
  // counts them (the Activity lines), and a duo sold FBM under the duo too.
  app.get('/api/fbm/marks', auth, async (req, res) => {
    const marks = {};
    for (const r of (await pool.query(`SELECT asin, SUM(qty)::int AS n FROM inv_activity
        WHERE direction='out' AND note LIKE 'FBM order %' AND ts > now() - interval '7 days' GROUP BY asin`)).rows) marks[r.asin] = r.n;
    for (const r of (await pool.query(`SELECT f.product_asin AS asin, SUM(f.qty - f.short)::int AS n FROM inv_fbm_orders f
        WHERE f.applied_at > now() - interval '7 days' AND f.product_asin IN (SELECT bundle_asin FROM inv_bundles) GROUP BY f.product_asin`)).rows) if (r.n > 0) marks[r.asin] = r.n;
    // which listings are on FBM, and how many are up (units only)
    const paused = !!(((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fbm_paused'")).rows[0] || {}).data || {}).on, listings = {};
    for (const r of (await pool.query("SELECT * FROM inv_fbm_listings WHERE state<>'removed'")).rows) { const s = listLib.stateOf(r, paused); listings[r.asin] = { state: s.key, text: s.text, qty: r.sent_qty != null ? r.sent_qty : r.want_qty }; }
    res.json({ ok: true, marks, listings });
  });
  app.post('/api/fbm/check', auth, async (req, res) => {
    if (fbmJob.running) return res.json({ ok: true, already: true });
    fbmJob = { running: true };
    pollFbmOrders().then(() => checkFbmNow('checked by hand')).then(f => { fbmJob = { running: false, failed: f }; })
      .catch(e => { fbmJob = { running: false, error: e.message }; console.error('[FBM] check failed:', e.message); });
    res.json({ ok: true, started: true });
  });
  return { applyFbmOrders, pollFbmOrders };
};
