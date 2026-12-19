// ============================================================
// REIMBURSEMENTS (Admin → Money → Reimbursements, /api/claims/*, ownerAuth):
// what Amazon owes for short shipments and refunds with nothing returned,
// what it already paid, and the case text. The rules are lib/claims.js; this
// file reads Amazon (reimbursement reports, what each shipment received),
// saves it, and serves the screen. The app prepares cases; it never files one.
//
// Moved out of server.js as it was (owner 12/19: "continue extracting route
// groups from server.js into modules"). Mounted from server.js:
//   const claimsRoutes = require('./claims')(app, deps)
// which also hands back pullReimbursements and pullInboundRecon for the
// morning sync.
// ============================================================
const claimsLib = require('./lib/claims');

module.exports = (app, { pool, ownerAuth, withTx, saveCache, salesDay, pullReturns, getReimbursementBodies, getShipmentReceivedItems }) => {
  // ---------- Reimbursement finder (Admin → Money → Reimbursements) ----------
  async function pullReimbursements(fromDay, onProgress) {
    const r = await getReimbursementBodies(Date.parse(fromDay + 'T00:00:00-07:00'), onProgress);
    const rows = claimsLib.parseReimbursements(r.bodies);
    if (rows.length) await pool.query(`INSERT INTO inv_reimbursements(key, reimbursement_id, approved, case_id, order_id, reason, sku, fnsku, asin, name,
        amount_per_unit, amount_total, qty_cash, qty_inv, qty_total)
        SELECT * FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[],
          $11::numeric[], $12::numeric[], $13::int[], $14::int[], $15::int[])
        ON CONFLICT (key) DO UPDATE SET amount_total=EXCLUDED.amount_total, qty_total=EXCLUDED.qty_total, case_id=EXCLUDED.case_id`,
      [rows.map(x => x.key), rows.map(x => x.id), rows.map(x => new Date(x.ts).toISOString()), rows.map(x => x.caseId), rows.map(x => x.order),
       rows.map(x => x.reason), rows.map(x => x.sku), rows.map(x => x.fnsku), rows.map(x => x.asin), rows.map(x => x.name),
       rows.map(x => x.perUnit), rows.map(x => x.total), rows.map(x => x.qtyCash), rows.map(x => x.qtyInv), rows.map(x => x.qty)]);
    return { n: rows.length, failed: r.failed.length };
  }
  // Shipped vs received per SKU, as Amazon counts it, for the app's own
  // shipments of the last year. Our check-in reads bottle lines, and a duo's
  // received count is under the duo's SKU, so duo shortages never showed there.
  // A shipment read after Amazon closed it is final and isn't asked again.
  async function pullInboundRecon(onStep) {
    const ships = (await pool.query(`
      SELECT s.shipment_id, upper(COALESCE(s.amz_status,'')) = 'CLOSED' AS closed FROM inv_shipments s
      WHERE s.created_at > now() - interval '365 days'
        AND NOT EXISTS (SELECT 1 FROM inv_inbound_recon r WHERE r.shipment_id = s.shipment_id AND r.closed)
        AND NOT EXISTS (SELECT 1 FROM inv_inbound_recon r WHERE r.shipment_id = s.shipment_id AND r.checked_at > now() - interval '20 hours')
      ORDER BY s.created_at`)).rows;
    let done = 0, failed = 0;
    for (const sh of ships) {
      if (onStep) onStep(`Reading what Amazon received: shipment ${done + 1} of ${ships.length}…`);
      try {
        const items = await getShipmentReceivedItems(sh.shipment_id);
        for (const it of items) {
          if (!it.sku) continue;
          await pool.query(`INSERT INTO inv_inbound_recon(shipment_id, sku, shipped, received, closed, checked_at) VALUES($1,$2,$3,$4,$5,now())
            ON CONFLICT (shipment_id, sku) DO UPDATE SET shipped=$3, received=$4, closed=$5, checked_at=now()`,
            [sh.shipment_id, it.sku, it.shipped || 0, it.received || 0, !!sh.closed]);
        }
      } catch (e) { failed++; console.error('[Claims] recon', sh.shipment_id, e.message); }
      done++;
    }
    return { shipments: ships.length, failed };
  }
  // The check, in the order that finds money fastest, each part saved as it
  // finishes so the screen fills in while the rest runs (phase counts up).
  // The first version read 18 months of every money event from Amazon, page
  // by page at Amazon's pace: it ran for well over 20 minutes with nothing to
  // show. Refunds now come from the settlement lines already in the app.
  let claimsJob = { running: false, step: '', done: false, error: null, result: null, phase: 0 };
  function startClaimsScan(full) {
    if (claimsJob.running) return false;
    claimsJob = { running: true, step: 'Starting…', done: false, error: null, result: null, phase: 0, startedAt: new Date().toISOString() };
    (async () => {
      const errors = [], step = t => { claimsJob.step = t; };
      // first time: Amazon's 18 months; after that the last 60 days
      const prev = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='claims_scan'")).rows[0] || {}).data || {};
      const deep = full || !prev.deepAt;
      const from = salesDay(Date.now() - (deep ? 540 : 60) * 86400000);
      try { await pullInboundRecon(t => step('1 of 3 · ' + t)); } catch (e) { errors.push('shipments: ' + e.message); }
      claimsJob.phase = 1;
      try { step('2 of 3 · Reading what Amazon already reimbursed…'); await pullReimbursements(from, t => step('2 of 3 · ' + t)); } catch (e) { errors.push('reimbursements: ' + e.message); }
      claimsJob.phase = 2;
      // Returns only for the part of the 18 months not already read (the sales
      // history pull reads them from January last year).
      if (deep) {
        try {
          const rf = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='returns_from'")).rows[0] || {}).data || {};
          if (!rf.from || rf.from > from) { step('3 of 3 · Reading customer returns…'); await pullReturns(from, t => step('3 of 3 · ' + t)); }
        } catch (e) { errors.push('returns: ' + e.message); }
      }
      claimsJob.phase = 3;
      claimsJob.result = { errors, deep };
      claimsJob.error = errors.length ? errors.join(' · ') : null;
      const at = new Date().toISOString();
      await saveCache('claims_scan', { at, deepAt: deep && !errors.length ? at : prev.deepAt || null, errors }).catch(() => {});
    })().catch(e => { claimsJob.error = e.message; })
      .finally(() => { claimsJob.running = false; claimsJob.done = true; claimsJob.step = claimsJob.error ? 'Finished with problems' : 'Done'; });
    return true;
  }
  app.post('/api/claims/scan/start', ownerAuth, (req, res) => {
    const started = startClaimsScan(!!(req.body && req.body.full));
    res.json({ ok: true, started, already: !started });
  });
  app.get('/api/claims/scan/status', ownerAuth, (req, res) => res.json(claimsJob));
  // Every claim the data shows, with what it's likely worth, the proof and the
  // case text. Owner only: money.
  app.get('/api/claims', ownerAuth, async (req, res) => {
    const now = Date.now();
    const [reimbQ, reconQ, refQ, retQ, markQ, prodQ, scanQ, winQ] = await Promise.all([
      pool.query('SELECT * FROM inv_reimbursements'),
      pool.query(`SELECT r.shipment_id, r.sku, r.shipped, r.received, r.closed, s.shipment_name AS name, s.created_at,
          COALESCE(s.received_at, s.amz_status_at, s.created_at) AS done_at
        FROM inv_inbound_recon r JOIN inv_shipments s ON s.shipment_id = r.shipment_id`),
      // refunds per order: the money events (recent) and the settlement lines
      // already imported (history); the same refund in both counts once
      pool.query(`SELECT order_id, sku, max(qty)::int AS qty, max(posted_at) AS posted_at, min(amount) AS amount FROM (
          SELECT order_id, sku, sum(qty)::int AS qty, max(posted_at) AS posted_at, sum(amount) AS amount FROM inv_refund_orders
            WHERE posted_at > now() - interval '560 days' GROUP BY order_id, sku
          UNION ALL
          SELECT order_id, sku, GREATEST(1, abs(sum(quantity)))::int, max(posted_date)::timestamptz, sum(amount)
            FROM inv_settlement_lines
            WHERE transaction_type ILIKE '%refund%' AND amount_type = 'ItemPrice' AND amount_description ILIKE 'principal'
              AND order_id IS NOT NULL AND posted_date > now() - interval '560 days'
            GROUP BY order_id, sku
        ) x GROUP BY order_id, sku`),
      pool.query("SELECT order_id, sku, qty FROM inv_returns WHERE day > now() - interval '620 days'"),
      pool.query('SELECT * FROM inv_claims'),
      pool.query('SELECT asin, sku, fnsku, name, avg_cost FROM inv_products'),
      pool.query("SELECT data FROM inv_cache WHERE cache_key='claims_scan'"),
      pool.query("SELECT data FROM inv_cache WHERE cache_key='claims_windows'"),
    ]);
    // Amazon's claim windows, the owner's to set (lib/claims.js DEFAULT_WINDOWS)
    const windows = claimsLib.windowsOf(winQ.rows[0] && winQ.rows[0].data);
    const reimb = reimbQ.rows.map(r => ({ ts: new Date(r.approved).getTime(), order: r.order_id, reason: r.reason, sku: r.sku, caseId: r.case_id,
      qty: r.qty_total || 0, perUnit: Number(r.amount_per_unit) || 0, total: Number(r.amount_total) || 0 }));
    const bySku = {}; prodQ.rows.forEach(p => { if (p.sku) bySku[p.sku] = p; });
    const recon = reconQ.rows.map(r => { const p = bySku[r.sku] || {}; return { ...r, asin: p.asin, fnsku: p.fnsku, product: p.name }; });
    const list = claimsLib.inboundClaims(recon, reimb, { now }).concat(claimsLib.refundClaims(
      refQ.rows.map(r => ({ order: r.order_id, sku: r.sku, qty: r.qty, ts: new Date(r.posted_at).getTime(), amount: Number(r.amount) || 0 })),
      retQ.rows.map(r => ({ order: r.order_id, sku: r.sku, qty: r.qty })), reimb, { now, graceDays: windows.refundFromDays })
      .map(c => { const p = bySku[c.sku] || {}; return { ...c, asin: p.asin, fnsku: p.fnsku, product: p.name }; }));
    const marks = {}; markQ.rows.forEach(m => { marks[m.key] = m; });
    const paidCases = {}; reimb.forEach(r => { if (r.caseId) paidCases[r.caseId] = (paidCases[r.caseId] || 0) + r.total; });
    // latest Cosmoprof invoice with the product, as proof of ownership
    const asins = [...new Set(list.map(c => c.asin).filter(Boolean))];
    const proof = {};
    const latestInvoice = async (list) => (await pool.query(`SELECT DISTINCT ON (it.asin) it.asin, COALESCE(i.base_order, i.order_number) AS order_number, i.invoice_date, it.qty_expected AS qty, i.supplier
        FROM inv_invoice_items it JOIN inv_invoices i ON i.order_number = it.order_number
        WHERE it.asin = ANY($1) ORDER BY it.asin, i.created_at DESC`, [list])).rows;
    if (asins.length) (await latestInvoice(asins)).forEach(r => { proof[r.asin] = r; });
    // A duo / pack / kit has no invoice of its own: its bottles' invoices are
    // the proof (owner 12/19, "any available proof (invoice references)").
    const sets = asins.filter(a => !proof[a]);
    if (sets.length) {
      const comps = (await pool.query(`SELECT b.bundle_asin, b.component_asin, p.name FROM inv_bundles b LEFT JOIN inv_products p ON p.asin = b.component_asin
        WHERE b.bundle_asin = ANY($1)`, [sets])).rows;
      if (comps.length) {
        const byPart = {}; (await latestInvoice([...new Set(comps.map(c => c.component_asin))])).forEach(r => { byPart[r.asin] = r; });
        for (const c of comps) {
          const inv = byPart[c.component_asin]; if (!inv) continue;
          (proof[c.bundle_asin] = proof[c.bundle_asin] || { parts: [] }).parts.push({ ...inv, name: c.name || c.component_asin });
        }
      }
    }
    const claims = list.map(c => {
      const p = bySku[c.sku] || {};
      const v = claimsLib.unitValue(c.sku, reimb, p.avg_cost != null ? Number(p.avg_cost) : null);
      const m = marks[c.key] || {};
      let status = m.status || 'open', paid = null;
      if (m.case_id && paidCases[m.case_id] != null) { status = 'paid'; paid = Math.round(paidCases[m.case_id] * 100) / 100; }
      const row = { ...c, status, caseId: m.case_id || null, note: m.note || null, paid, markedAt: m.updated_at || null,
        unitValue: v.value, valueBasis: v.basis, value: v.value != null ? Math.round(v.value * c.owed * 100) / 100 : null,
        proof: c.asin ? proof[c.asin] || null : null, text: claimsLib.caseText(c, c.asin ? proof[c.asin] : null) };
      row.assess = claimsLib.assess(row, { now, windows });
      return row;
    });
    // Filed / paid claims Amazon has since paid drop out of the list above
    // (nothing owed any more); show them from their snapshot as Paid.
    const listed = new Set(claims.map(c => c.key));
    for (const m of markQ.rows) {
      if (listed.has(m.key) || !m.snap || !['filed', 'paid'].includes(m.status)) continue;
      const paid = m.case_id && paidCases[m.case_id] != null ? Math.round(paidCases[m.case_id] * 100) / 100 : null;
      claims.push({ ...m.snap, key: m.key, status: 'paid', caseId: m.case_id || null, note: m.note || null, paid, text: m.snap.text || '' });
    }
    const open = claims.filter(c => c.status === 'open');
    const recovered90 = reimb.filter(r => now - r.ts <= 90 * 86400000).reduce((n, r) => n + r.total, 0);
    const groups = claimsLib.groupClaims(claims, proof);
    // A filed case with nothing paid after three weeks is worth a nudge in Seller Central.
    for (const g of groups) {
      const at = g.items.map(c => c.markedAt).filter(Boolean).map(x => new Date(x).getTime());
      g.filedDays = g.status === 'filed' && at.length ? Math.floor((now - Math.max(...at)) / 86400000) : null;
      g.followUp = g.filedDays != null && g.filedDays >= 21;
    }
    const og = groups.filter(g => g.status === 'open'), sumV = list => Math.round(list.reduce((n, g) => n + (g.value || 0), 0) * 100) / 100;
    const ready = og.filter(g => g.readiness === 'ready'), soon = og.filter(g => g.readiness !== 'late' && g.daysLeft != null && g.daysLeft <= 14), late = og.filter(g => g.readiness === 'late');
    res.json({ ok: true, claims, groups, windows, scan: scanQ.rows[0] ? scanQ.rows[0].data : null,
      totals: { open: open.length, owed: Math.round(open.reduce((n, c) => n + (c.value || 0), 0) * 100) / 100,
        unvalued: open.filter(c => c.value == null).length, recovered90: Math.round(recovered90 * 100) / 100,
        ready: ready.length, readyValue: sumV(ready), soon: soon.length, soonValue: sumV(soon), late: late.length, lateValue: sumV(late),
        followUp: groups.filter(g => g.followUp).length } });
  });
  // Amazon's claim windows as the owner reads them in Seller Central (the
  // policy has changed more than once; lib/claims.js DEFAULT_WINDOWS).
  app.post('/api/claims/windows', ownerAuth, async (req, res) => {
    const w = claimsLib.windowsOf(req.body || {});
    await saveCache('claims_windows', w);
    res.json({ ok: true, windows: w });
  });
  // Mark one claim, or a whole case at once (every claim in a shipment or an
  // order: keys + snaps), e.g. Filed with the case ID.
  app.post('/api/claims/mark', ownerAuth, async (req, res) => {
    const { status, caseId, note } = req.body || {};
    if (!['open', 'filed', 'paid', 'dismissed'].includes(status)) return res.status(400).json({ ok: false, error: 'a valid status is required' });
    if (Array.isArray(req.body.keys)) {
      const keys = req.body.keys.slice(0, 200).map(String), snaps = req.body.snaps || {};
      if (!keys.length) return res.status(400).json({ ok: false, error: 'keys required' });
      await withTx(async (db) => { for (const k of keys) await markClaim(db, k, status, caseId, note, snaps[k]); });
      return res.json({ ok: true, marked: keys.length });
    }
    if (!req.body.key) return res.status(400).json({ ok: false, error: 'key required' });
    await markClaim(pool, req.body.key, status, caseId, note, req.body.snap);
    res.json({ ok: true });
  });
  async function markClaim(db, key, status, caseId, note, snap) {
    // what the screen showed, kept small: shown again as Paid after Amazon pays
    const S = snap && typeof snap === 'object' ? JSON.stringify(Object.fromEntries(['type', 'shipment_id', 'shipment_name', 'order', 'sku', 'fnsku', 'asin', 'product',
      'shipped', 'received', 'refunded', 'returned', 'owed', 'value', 'valueBasis', 'since', 'created', 'refundAmount', 'text'].filter(k => snap[k] != null).map(k => [k, typeof snap[k] === 'string' ? snap[k].slice(0, 2000) : snap[k]]))) : null;
    await db.query(`INSERT INTO inv_claims(key, status, case_id, note, snap, updated_at) VALUES($1,$2,$3,$4,$5,now())
      ON CONFLICT (key) DO UPDATE SET status=$2, case_id=COALESCE($3, inv_claims.case_id), note=COALESCE($4, inv_claims.note), snap=COALESCE($5, inv_claims.snap), updated_at=now()`,
      [String(key).slice(0, 200), status, caseId ? String(caseId).trim().slice(0, 40) : null, note ? String(note).slice(0, 500) : null, S]);
  }

  return { pullReimbursements, pullInboundRecon };
};
