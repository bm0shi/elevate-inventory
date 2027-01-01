// ============================================================
// THE MONDAY BUYING PLAN (owner 1/1: "lets do weekly"): what to buy from
// Cosmoprof, what to send to Amazon and what to stop buying, made every
// Monday morning, plus an alert between Mondays only when waiting would cost
// money. This file reads the numbers; lib/weekly-plan.js decides.
//
// OFF until the owner turns it on (Admin → Planning → Weekly Plan): the screen
// works either way, but no plan is saved and nothing is sent by itself.
// Read-only for stock and money: it never orders, ships or changes a price.
//
// Owner only (ownerAuth): costs and sales. Mounted from server.js.
// ============================================================
const wp = require('./lib/weekly-plan');

module.exports = (app, { pool, ownerAuth, buildPlanData, saveCache, sendAlert, salesDay, transitSplit, syncing }) => {
  const cache = async k => { const r = (await pool.query('SELECT data FROM inv_cache WHERE cache_key=$1', [k])).rows[0]; return r ? r.data : null; };
  const DEFAULTS = { on: false, cashLimit: null, sale: null };
  const settings = async () => Object.assign({}, DEFAULTS, await cache('weekly_plan_settings'));
  const group = (rows, v) => { const o = {}; for (const r of rows) (o[r.asin] = o[r.asin] || {})[r.day] = v(r); return o; };

  // Units that left here in the last few days and aren't in Amazon's count of
  // what's coming yet (it is read once a day): by listing. Never more than our
  // own in-transit figure holds beyond Amazon's, so nothing counts twice once
  // Amazon catches up, and an old shipment left open here isn't trusted.
  const LAG_DAYS = 3;
  async function notYetListed(listings) {
    const [all, recent, loose] = await Promise.all([transitSplit(), transitSplit(LAG_DAYS),
      // sent one product at a time from the Ship screen: no shipment to read
      pool.query(`SELECT s.asin, LEAST(a.n, GREATEST(0, s.transit - COALESCE(t.n, 0)))::int AS n FROM inv_stock s
        JOIN (SELECT asin, SUM(qty) AS n FROM inv_activity WHERE direction = 'out' AND note IS NULL AND ts > now() - make_interval(days => $1::int) GROUP BY asin) a ON a.asin = s.asin
        LEFT JOIN (SELECT si.asin, SUM(si.qty) AS n FROM inv_shipment_items si JOIN inv_shipments sh ON sh.shipment_id = si.shipment_id
          WHERE sh.status = 'in_transit' GROUP BY si.asin) t ON t.asin = s.asin`, [LAG_DAYS])]);
    const alone = {}; for (const r of loose.rows) alone[r.asin] = r.n;
    const out = {};
    for (const l of listings) {
      const n = x => (x[l.asin] ? (l.isDuo ? x[l.asin].asDuo || 0 : x[l.asin].single) : 0) + (alone[l.asin] || 0);
      out[l.asin] = Math.min(n(recent), Math.max(0, n(all) - l.onTheWay));
    }
    return out;
  }

  async function gather() {
    // Yesterday: today isn't over, and half a day reads as a slow one.
    const asOf = salesDay(Date.now() - 86400000), back = wp.CFG.window * 2 + 14;
    const [d, sales, stock, due, mkt, watch, partRows, stoppedRows, readRows, fbmRows, labelRows] = await Promise.all([
      buildPlanData(),
      pool.query(`SELECT asin, to_char(day,'YYYY-MM-DD') AS day, units FROM inv_sales_asin_daily WHERE day > $1::date - $2::int AND day <= $1::date`, [asOf, back]),
      pool.query(`SELECT asin, to_char(day,'YYYY-MM-DD') AS day, fulfillable FROM inv_fba_daily WHERE day > $1::date - $2::int AND day <= $1::date`, [asOf, back]),
      // Bought and not on the shelf yet: invoices still to check in (stock is
      // added when the whole invoice is finished) and what Cosmoprof still owes.
      // A later delivery of the same invoice fills what the earlier one was
      // short (owedTakeoff, on check-in), so the larger of the two, not both.
      pool.query(`SELECT asin, SUM(GREATEST(coming, owed) * units)::int AS n FROM (
          SELECT ii.asin, COALESCE(m.units, 1) AS units,
            COALESCE(SUM(ii.qty_expected) FILTER (WHERE i.status = 'pending'), 0) AS coming,
            COALESCE(SUM(ii.qty_owed) FILTER (WHERE i.status <> 'pending'), 0) AS owed
          FROM inv_invoice_items ii JOIN inv_invoices i ON i.order_number = ii.order_number
          LEFT JOIN inv_cosmo_map m ON m.cosmo_num = ii.cosmo_num
          WHERE ii.asin IS NOT NULL AND (i.status = 'pending' OR ii.qty_owed > 0)
          GROUP BY COALESCE(i.base_order, i.order_number), ii.cosmo_num, ii.asin, m.units) x GROUP BY asin`),
      cache('market_data'), cache('weekly_plan_watch'),
      pool.query('SELECT asin FROM inv_products WHERE is_part'),
      pool.query('SELECT asin FROM inv_stopped_listings'),
      // The days whose sales we really have. A day Amazon couldn't report has
      // no row (saveSalesDays), a day last pulled before it ended is half a
      // day, and a day with units but no listing rows predates the split.
      pool.query(`SELECT to_char(d.day,'YYYY-MM-DD') AS day FROM inv_sales_daily d
        WHERE d.day > $1::date - $2::int AND d.day <= $1::date
          AND (d.updated_at IS NULL OR d.updated_at >= ((d.day + 1)::timestamp AT TIME ZONE 'America/Los_Angeles'))
          AND (d.units = 0 OR EXISTS (SELECT 1 FROM inv_sales_asin_daily a WHERE a.day = d.day))`, [asOf, back]),
      // Orders we ship ourselves (FBM) are in the sales rows too. Waiting ones
      // are in inv_fbm_holds and shipped ones in both tables, so each order
      // counts once.
      pool.query(`SELECT asin, to_char(day,'YYYY-MM-DD') AS day, SUM(n)::int AS n FROM (
          SELECT asin, order_id, MIN(day) AS day, MAX(n) AS n FROM (
            SELECT 'h' AS src, COALESCE(NULLIF(asin,''), product_asin) AS asin, order_id, MIN((ordered_at AT TIME ZONE 'America/Los_Angeles')::date) AS day, SUM(qty) AS n
              FROM inv_fbm_holds WHERE state IN ('held','shipped') GROUP BY 2, 3
            UNION ALL
            SELECT 'o', COALESCE(NULLIF(asin,''), product_asin), order_id, MIN((ordered_at AT TIME ZONE 'America/Los_Angeles')::date), SUM(qty)
              FROM inv_fbm_orders GROUP BY 2, 3) t GROUP BY asin, order_id) x
        WHERE day > $1::date - $2::int AND day <= $1::date GROUP BY asin, day`, [asOf, back]),
      // Pre-labeled: set aside for its listing but for no shipment, so it isn't
      // going anywhere yet (buildPlanData's queued counts it with the rest).
      pool.query(`SELECT asin, SUM(n)::int AS n FROM (SELECT asin, prelabel_qty AS n FROM inv_prepped
        UNION ALL SELECT asin, qty FROM inv_pending_prep WHERE prelabel) x GROUP BY asin HAVING SUM(n) > 0`),
    ]);
    const ours = group(fbmRows.rows, r => r.n), sold = group(sales.rows, r => Math.max(0, r.units - ((ours[r.asin] || {})[r.day] || 0))), had = group(stock.rows, r => r.fulfillable || 0);
    const onOrder = {}; for (const r of due.rows) onOrder[r.asin] = r.n;
    const sellsNow = {}; for (const m of (mkt || [])) if (m.asin && typeof m.amazonSelling === 'boolean') sellsNow[m.asin] = m.amazonSelling;
    const was = (watch && watch.amazon) || {};
    const free = {}; for (const b of d.bottles) free[b.asin] = b.free;
    // A part (a nail file inside a kit) has no listing of its own: it is bought
    // for what its kits sell.
    const parts = new Set(partRows.rows.map(r => r.asin));
    const left = await notYetListed(d.listings);
    const labeled = {}; for (const r of labelRows.rows) labeled[r.asin] = r.n;
    const stopped = new Set(stoppedRows.rows.map(r => r.asin)), read = new Set(readRows.rows.map(r => r.day));
    // The days we read in the window, for what we ship ourselves a day.
    const winFrom = new Date(Date.parse(asOf + 'T00:00:00Z') - (wp.CFG.window - 1) * 86400000).toISOString().slice(0, 10);
    const win = [...read].filter(x => x >= winFrom);
    const fbmPerDay = asin => (ours[asin] && win.length ? win.reduce((n, x) => n + (ours[asin][x] || 0), 0) / win.length : 0);
    const listings = d.listings.filter(l => !parts.has(l.asin)).map(l => {
      const s = sold[l.asin] || {}, k = had[l.asin] || {}, dm = l.demand || {};
      return { asin: l.asin, name: l.name, image: l.image, components: l.components, atAmazon: l.atAmazon, onTheWay: l.onTheWay + left[l.asin], queued: Math.max(0, l.queued - (labeled[l.asin] || 0)), labeled: labeled[l.asin] || 0,
        stopped: stopped.has(l.asin), fbmPerDay: fbmPerDay(l.asin), sales: s, stock: k, read, rate: wp.sellRate({ sales: s, stock: k, read, asOf, peerAvg: dm.peerAvg, fallbackMonthly: dm.blend ?? dm.monthly }),
        ruleMonthly: dm.monthly ?? null,       // what Suggested Orders plans on, to show beside ours
        free: (labeled[l.asin] || 0) + Math.min(...l.components.map(c => Math.floor((free[c.asin] || 0) / c.per))),
        amazonSelling: sellsNow[l.asin] ?? null, amazonWasSelling: was[l.asin] ?? null };
    });
    const bottles = d.bottles.map(b => ({ asin: b.asin, name: b.name, image: b.image, cosmo: b.cosmo, onhand: b.onhand, free: b.free, onOrder: onOrder[b.asin] || 0, unitCost: b.unitCost }));
    return { asOf, listings, bottles, sellsNow, watch: watch || {}, amazonDays: d.checkIn && d.checkIn.typical };
  }
  const options = (g, st) => Object.assign({ cashLimit: st.cashLimit, sale: st.sale ? { start: st.sale.start, discount: st.sale.discount / 100 } : null },
    g.amazonDays > 0 ? { amazonDays: Math.round(g.amazonDays) } : {});
  const build = (g, st) => wp.buildPlan({ asOf: g.asOf, today: salesDay(Date.now()), listings: g.listings, bottles: g.bottles, opt: options(g, st) });
  const monday = day => { const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); return d.toISOString().slice(0, 10); };
  const lastPlan = async () => (await pool.query(`SELECT to_char(week,'YYYY-MM-DD') AS week, plan FROM inv_weekly_plans ORDER BY week DESC LIMIT 1`)).rows[0] || null;
  // `showing`: the plan on the screen; otherwise the one saved this week.
  const urgent = async (g, st, showing) => {
    const last = showing ? null : await lastPlan(), plan = showing || (last && last.week === monday(salesDay(Date.now())) ? last.plan : null);
    const inPlan = ((plan && plan.send) || []).map(s => s.asin);
    return wp.alerts({ asOf: g.asOf, listings: g.listings, sent: g.watch.sent || [], inPlan, opt: options(g, st) });
  };

  app.get('/api/weekly-plan', ownerAuth, async (req, res) => {
    const st = await settings(), g = await gather(), { hold, ...plan } = build(g, st);
    const info = {}; for (const l of g.listings) info[l.asin] = { ruleMonthly: l.ruleMonthly, image: l.image };
    for (const b of g.bottles) info[b.asin] = Object.assign(info[b.asin] || {}, { image: b.image, cosmo: b.cosmo });
    const saved = (await pool.query(`SELECT to_char(week,'YYYY-MM-DD') AS week, made_at, plan->'totals' AS totals FROM inv_weekly_plans ORDER BY week DESC LIMIT 12`)).rows;
    const { on, ...rest } = st;
    res.json({ ok: true, on, settings: rest, asOf: g.asOf, plan, hold, info, alerts: await urgent(g, st, plan), saved });
  });

  app.post('/api/weekly-plan/settings', ownerAuth, async (req, res) => {
    const b = req.body || {}, st = await settings(), bad = error => res.status(400).json({ ok: false, error });
    if ('on' in b) st.on = b.on === true;
    if ('cashLimit' in b) {
      const n = b.cashLimit === null || b.cashLimit === '' ? null : Number(b.cashLimit);
      if (n !== null && !(n > 0 && n < 1e7)) return bad('Enter the most to spend in dollars, or leave it blank.');
      st.cashLimit = n;
    }
    if ('sale' in b) {
      if (b.sale === null) st.sale = null;
      else {
        const start = String(b.sale.start || ''), discount = Number(b.sale.discount);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || isNaN(Date.parse(start))) return bad('Pick the day the sale starts.');
        if (!(discount > 0 && discount <= 80)) return bad('Enter the discount as a percent, 1 to 80.');
        st.sale = { start, discount };
      }
    }
    await saveCache('weekly_plan_settings', st);
    res.json({ ok: true, settings: st });
  });

  // One plan a week: making it again on the same week replaces it.
  async function make(g, st) {
    const plan = build(g, st), week = monday(salesDay(Date.now()));
    await pool.query(`INSERT INTO inv_weekly_plans(week, plan) VALUES($1,$2) ON CONFLICT (week) DO UPDATE SET plan=$2, made_at=now()`, [week, JSON.stringify(plan)]);
    return { week, plan };
  }
  app.post('/api/weekly-plan/make', ownerAuth, async (req, res) => {
    const { week, plan } = await make(await gather(), await settings());
    res.json({ ok: true, week, totals: plan.totals });
  });

  const WORDS = {
    stopped: a => [`${a.name}: almost stopped selling`, `Sold ${a.sold} in ${a.days} days, when about ${a.due} was normal, with ${a.held} in stock at Amazon. Check the listing in Seller Central.`],
    runout: a => [`${a.name}: send more now`, `About ${a.daysLeft} days left at Amazon, and a shipment takes about ${a.sendDays}. You have ${a.free} ready to send.`],
    amazonout: a => [`Amazon ran out: ${a.name}`, `You have ${a.held} at Amazon, so those sales can come to you.`],
  };
  // Each morning after the Amazon sync: Monday's plan, then anything urgent.
  // The day is claimed first, so two copies of the server can't both send.
  async function morning() {
    const phx = new Date(Date.now() - 7 * 3600 * 1000), day = phx.toISOString().slice(0, 10), hour = phx.getUTCHours();
    if (hour < 7 || hour >= 12 || syncing()) return;
    const st = await settings();
    if (!st.on) return;
    const claim = await pool.query(`INSERT INTO inv_cache(cache_key, data, updated_at) VALUES('weekly_plan_day', to_jsonb($1::text), now())
      ON CONFLICT (cache_key) DO UPDATE SET data = to_jsonb($1::text), updated_at = now() WHERE inv_cache.data IS DISTINCT FROM to_jsonb($1::text) RETURNING 1`, [day]);
    if (!claim.rowCount) return;
    // All the reading and saving first. If it fails nothing has been sent, so
    // the day is given back and the next tick tries again.
    let g, plan = null, list;
    try {
      g = await gather();
      if (phx.getUTCDay() === 1) plan = (await make(g, st)).plan;
      list = await urgent(g, st);
    } catch (e) { await pool.query(`DELETE FROM inv_cache WHERE cache_key='weekly_plan_day'`); throw e; }
    if (plan) await sendAlert('This week\'s buying plan is ready', `${plan.buy.length} to buy, ${plan.send.length} to send to Amazon, ${plan.stop.length} to stop buying.\nAdmin → Planning → Weekly Plan.`, { tags: 'package' });
    for (const a of list) { const [title, text] = WORDS[a.kind](a); await sendAlert(title, text, { tags: 'warning' }); }
    await saveCache('weekly_plan_watch', { amazon: Object.assign({}, g.watch.amazon, g.sellsNow), sent: (g.watch.sent || []).concat(list.map(a => ({ key: a.key, day: g.asOf }))).slice(-300) });
  }
  setInterval(() => morning().catch(e => console.error('[WeeklyPlan] morning run failed:', e.message)), 10 * 60 * 1000).unref();
  return { morning };   // for the tests
};
