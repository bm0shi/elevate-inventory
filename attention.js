// ============================================================
// NEEDS ATTENTION (owner 12/19: "a persistent Needs attention / Action
// Center … it should only show actionable items"; and "centralize
// data-quality checks (missing costs, blank / mismatched FNSKUs, old unlinked
// lines) into one place instead of repeating them across screens").
//
// GET /api/attention gathers the numbers and lib/attention.js decides what
// counts as an exception. Read-only: nothing here moves stock or money.
//
// Auth: `auth` (the floor sees the floor's items). The owner's items (claims,
// costs, freight, app status) are added ONLY when the same request also
// passes ownerAuth, and they are read through the app's own owner routes
// with the caller's own header, so this route can never show a figure the
// caller couldn't already open.
//
// Mounted from server.js: require('./attention')(app, deps).
// ============================================================
const axios = require('axios');
const rules = require('./lib/attention');

module.exports = (app, { pool, auth, ownerAuth, port }) => {
  // ownerAuth itself is the test (password, device key, Face ID key): one
  // gate, not a copy of it.
  const isOwner = req => new Promise(resolve => {
    try { ownerAuth(req, { status: () => ({ json: () => resolve(false) }) }, () => resolve(true)); }
    catch (e) { resolve(false); }
  });
  const days = d => (d == null ? 0 : Math.floor(Number(d)));

  // The floor's numbers: three small queries.
  async function floorFacts() {
    const inv = (await pool.query(`
      SELECT COUNT(*) FILTER (WHERE i.held_from IS NULL)::int AS unlinked_lines,
             COUNT(DISTINCT i.order_number) FILTER (WHERE i.held_from IS NULL)::int AS unlinked_invoices,
             EXTRACT(EPOCH FROM now() - MIN(i.created_at) FILTER (WHERE i.held_from IS NULL)) / 86400 AS unlinked_age,
             COUNT(*) FILTER (WHERE i.held_from IS NOT NULL)::int AS held_lines,
             COUNT(DISTINCT i.order_number) FILTER (WHERE i.held_from IS NOT NULL)::int AS held_invoices,
             EXTRACT(EPOCH FROM now() - MIN(i.created_at) FILTER (WHERE i.held_from IS NOT NULL)) / 86400 AS held_age
        FROM inv_invoice_items ii JOIN inv_invoices i ON i.order_number = ii.order_number
       WHERE i.status = 'pending' AND ii.asin IS NULL`)).rows[0];
    // Same list the "pick the FNSKU" box reads: picks and pins already made are out.
    const get = async key => { const r = (await pool.query('SELECT data FROM inv_cache WHERE cache_key=$1', [key])).rows[0]; return (r && r.data) || null; };
    const fc = (await get('fnsku_conflicts')) || { conflicts: [] }, ack = (await get('fnsku_ack')) || {}, pins = (await get('fnsku_pin')) || {};
    const conflicts = (fc.conflicts || []).filter(c => !pins[c.asin] && !(c.options || []).every(o => (ack[c.asin] || []).includes(o.sku))).length;
    // No FNSKU on something being labelled now (in Pending Prep or Prepped):
    // a blank on a product nobody is prepping isn't today's problem.
    const blank = (await pool.query(`
      SELECT COUNT(*)::int AS n FROM inv_products p
       WHERE COALESCE(p.fnsku, '') = '' AND COALESCE(p.is_part, false) = false
         AND (EXISTS (SELECT 1 FROM inv_pending_prep pp WHERE pp.asin = p.asin AND pp.qty > 0)
           OR EXISTS (SELECT 1 FROM inv_prepped pr WHERE pr.asin = p.asin AND pr.qty > 0))`)).rows[0].n;
    return {
      invoices: { unlinkedLines: inv.unlinked_lines, unlinkedInvoices: inv.unlinked_invoices, oldestUnlinkedDays: days(inv.unlinked_age),
                  heldLines: inv.held_lines, heldInvoices: inv.held_invoices, oldestHeldDays: days(inv.held_age) },
      fnsku: { conflicts, blank },
    };
  }

  // The owner's numbers, from the screens that already work them out, so the
  // strip and the screen can never disagree. A source that fails is named
  // (`unchecked`), never read as "nothing there".
  async function ownerFacts(req) {
    const headers = { 'x-owner-password': req.headers['x-owner-password'] };
    const call = path => axios.get('http://127.0.0.1:' + port + path, { headers, timeout: 45000 }).then(r => r.data);
    const out = {}, unchecked = [];
    const part = async (name, fn) => { try { await fn(); } catch (e) { unchecked.push(name); console.error('[Attention] ' + name + ':', (e.response && e.response.status) || e.message); } };
    await Promise.all([
      part('reimbursements', async () => { out.claims = (await call('/api/claims')).totals || {}; }),
      part('app status', async () => { out.status = (await call('/api/status')).checks || []; }),
      part('costs', async () => {
        const items = ((await call('/api/finance/missing-costs')).items || []).filter(x => x.cost == null && x.sales90 > 0);
        out.missingCosts = { count: items.length, sales: items.reduce((n, x) => n + x.sales90, 0) };
      }),
      part('freight', async () => {
        // Sent 3 weeks to 6 months ago and still no settled or typed freight:
        // the booked / estimated figure is all the P&L has. Older ones are
        // history the settlements will never fill, so they don't nag.
        const r = (await pool.query(`
          SELECT COUNT(*)::int AS n, EXTRACT(EPOCH FROM now() - MIN(s.created_at)) / 86400 AS age
            FROM inv_shipments s
           WHERE s.status <> 'cancelled'
             AND s.created_at < now() - ($1 || ' days')::interval AND s.created_at > now() - interval '180 days'
             AND NOT EXISTS (SELECT 1 FROM inv_shipment_costs c WHERE c.shipment_id = s.shipment_id AND c.kind = 'freight' AND c.source IN ('actual', 'entered'))`,
          [String(rules.LIMITS.freightDays)])).rows[0];
        out.freight = { count: r.n, oldestDays: days(r.age) };
      }),
    ]);
    return { facts: out, unchecked };
  }

  // Kept briefly: the strip asks on every screen change, and the owner's part
  // reads four screens' worth of data.
  const cache = { floor: null, owner: null };
  const fresh = (c, ms) => c && Date.now() - c.at < ms;

  app.get('/api/attention', auth, async (req, res) => {
    const owner = await isOwner(req), force = req.query.fresh === '1';
    if (force || !fresh(cache.floor, 30000)) cache.floor = { at: Date.now(), facts: await floorFacts() };
    let facts = cache.floor.facts, unchecked = [];
    if (owner) {
      if (force || !fresh(cache.owner, 300000)) cache.owner = Object.assign({ at: Date.now() }, await ownerFacts(req));
      facts = Object.assign({}, facts, cache.owner.facts); unchecked = cache.owner.unchecked;
    }
    res.json({ ok: true, owner, items: rules.build(facts, { owner }), unchecked, at: new Date().toISOString() });
  });
};
