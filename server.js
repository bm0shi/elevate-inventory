// ============================================================
// ELEVATE INVENTORY — server.js
// Scan receiving + on-hand + FBA deduction, Postgres-backed.
// Deploys on Railway alongside your bot.
// ============================================================
const express = require('express');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const { searchCatalogByCode, searchCatalogByKeywords, getInboundPipeline, getInboundFees, listSettlementReports, downloadReportDocument, getHazmatStatus, getReceivedShipments, getShipmentReceivedItems, getFbaInventory, getSalesVelocity, getOrderRecords, getReturnRecords, getReimbursementBodies, getSnapshotReport, getFinancialEvents, getRestockReport, getMyPrices, getCatalogImages, getCatalogItems, getItemDimensions, getLiveOffers, findInboundShipment, getShipmentStatuses, getShipmentsInfo, getListingPrice, getOfferSellers, inbound: amzInbound } = require('./spapi');
const keepa = require('./keepa');
const multer = require('multer');
const pdfParse = require('pdf-parse');
// Pure helpers (parsers, matching, cost blending, codes) live in lib/ so they
// can be unit-tested; see test/.
const { findInvoiceDate, parseInvoiceText, parseCosmoInvoice, parseXstoreOrder } = require('./lib/invoice-parse');
const invoicePhoto = require('./lib/invoice-photo');
const invoiceParts = require('./lib/invoice-parts');
const fnskuPick = require('./lib/fnsku-pick');
const { MATCH_STOPWORDS, normalizeSizeTerms, matchTokens, coverage, productHead, matchScore, PRODUCT_TYPES, KNOWN_SIZES, detectTypes, detectSizes, inter, crossCheck, SUGGEST_MIN_SCORE, SUGGEST_MIN_GAP, suggestProducts } = require('./lib/matching');
const { parseSettlementFlatFile, isPassThroughTax, INBOUND_FEE_PATTERNS } = require('./lib/settlement-parse');
const { splitCsvLine, HB_MONTHS, hbDate, hbMinutes, mkTs, parseHomebaseCsv, laborRates, overlapSec, weekStart, crewShares } = require('./lib/homebase');
const { SALE_THRESHOLD, blendCosts } = require('./lib/costs');
const { estimateShare, measuredShare, joinRate, sellerAverage } = require('./lib/demand');
const { splitPlan, SPLIT_OVER } = require('./lib/prep-split');
const smartscout = require('./lib/smartscout');
const velocity = require('./lib/velocity');
const finEvents = require('./lib/finevents');
const forecast = require('./lib/forecast');
const { parseRestockReport } = require('./lib/restock');
const capacity = require('./lib/capacity');
const { checkinDays, checkinStats, reconcileLookbackDays } = require('./lib/checkin');
const { sendAlert, sendEmail, channels: alertChannels } = require('./lib/notify');
const pack = require('./lib/pack');
const pallet = require('./lib/pallet');
const search = require('./lib/search');
const health = require('./lib/health');
const claimsLib = require('./lib/claims');
const stuckLib = require('./lib/stuck');
const variantLib = require('./lib/variant');
const { normCode, LOC_ROWS, LOCATION_SLOTS, normLoc, setRackLayout, slotKey, MAX_QTY, badQty } = require('./lib/codes');
const { planLocations } = require('./lib/locations');
const fbmLib = require('./lib/fbm');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

// Parse + persist.
// Write (or re-write) an invoice's lines. Shared by the PDF/paste importers.
//
// Re-importing used to DELETE every line and insert it again with
// qty_received = 0, so re-uploading a PDF (to fix the date, say) threw away a
// half-scanned pallet's counts. Now:
//   - a received invoice is refused outright (its stock is already on hand);
//   - on a pending invoice, counts already scanned carry over by Cosmo #, and
//     a line a scan bound to an ASIN keeps that ASIN;
//   - it all happens in one transaction, so a crash mid-loop can't leave the
//     invoice with half its lines.
// Counts on a checked-in invoice are history: its stock was added when it was
// completed. Scanning into it afterwards changed the numbers without moving
// stock, and the counts drifted from what was actually on the shelf.
async function pendingInvoiceOnly(req, res, next) {
  const r = await pool.query('SELECT status FROM inv_invoices WHERE order_number=$1', [req.params.orderNumber]);
  if (r.rows[0] && r.rows[0].status === 'received') {
    return res.status(409).json({ ok: false, error: 'already_completed',
      message: `Invoice ${req.params.orderNumber} is already checked in. Use Receiving for extra units.` });
  }
  next();
}

// ---- Undo ----
// A scanner action records how to reverse itself; the browser shows an Undo
// button for 10 seconds. Safer than asking staff to fix counts by hand.
// ops: { t:'stock', asin, onhand, transit } adds the deltas;
//      { t:'prepped', asin, qty } adds to Prepped & Ready;
//      { t:'pending', id, asin, is_duo, qty } puts qty back on a work order;
//      { t:'shrink', id } removes an On Hand correction's log row.
const UNDO_WINDOW_MIN = 10;
async function recordUndo(db, kind, label, ops) {
  const r = await db.query('INSERT INTO inv_undo(kind, label, ops) VALUES($1,$2,$3) RETURNING id', [kind, label, JSON.stringify(ops)]);
  return r.rows[0].id;
}
async function applyUndo(db, id) {
  const r = await db.query('SELECT * FROM inv_undo WHERE id=$1 FOR UPDATE', [id]);
  const u = r.rows[0];
  if (!u) return { status: 404, body: { ok: false, error: 'Nothing to undo.' } };
  if (u.undone_at) return { status: 409, body: { ok: false, error: 'Already undone.' } };
  if (Date.now() - new Date(u.created_at).getTime() > UNDO_WINDOW_MIN * 60000) {
    return { status: 409, body: { ok: false, error: `Too late to undo (over ${UNDO_WINDOW_MIN} minutes). Correct it by hand.` } };
  }
  for (const op of u.ops || []) {
    if (op.t === 'stock') {
      await db.query('UPDATE inv_stock SET onhand = onhand + $2, transit = GREATEST(0, transit + $3) WHERE asin=$1', [op.asin, op.onhand || 0, op.transit || 0]);
    } else if (op.t === 'prepped') {
      // op.pre: the pre-labelled part of a prep scan comes off the pre-labelled count
      await db.query('UPDATE inv_prepped SET qty = GREATEST(0, qty + $2), prelabel_qty = GREATEST(0, prelabel_qty + $3), updated_at=now() WHERE asin=$1', [op.asin, op.qty, op.pre || 0]);
      await db.query('DELETE FROM inv_prepped WHERE qty <= 0');
    } else if (op.t === 'shrink') {
      await db.query('DELETE FROM inv_shrink WHERE id=$1', [op.id]);
    } else if (op.t === 'pending' && op.qty > 0) {
      const up = await db.query('UPDATE inv_pending_prep SET qty = qty + $2 WHERE id=$1', [op.id, op.qty]);
      // A half that was scanned out comes back still linked to its partner
      if (!up.rowCount) await db.query('INSERT INTO inv_pending_prep(asin, qty, is_duo, split_group, split_part, prelabel) VALUES($1,$2,$3,$4,$5,$6)', [op.asin, op.qty, !!op.is_duo, op.group ?? null, op.part ?? null, !!op.prelabel]);
    }
  }
  await db.query('UPDATE inv_undo SET undone_at=now() WHERE id=$1', [id]);
  await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
    ['undo', (u.ops && u.ops[0] && u.ops[0].asin) || '', u.label || u.kind, 0, 'Undone: ' + (u.label || u.kind)]);
  return { status: 200, body: { ok: true, undone: u.label || u.kind } };
}

// What the app has for an invoice number: the invoice and its later
// deliveries, with their slip numbers and lines (lib/invoice-parts.js input).
async function invoicePartsOf(db, base, lock) {
  const parts = (await db.query(
    'SELECT order_number, status, photo_slips FROM inv_invoices WHERE order_number=$1 OR base_order=$1' + (lock ? ' FOR UPDATE' : ''), [String(base)])).rows;
  const lines = parts.length ? (await db.query(
    'SELECT order_number, cosmo_num, qty_expected FROM inv_invoice_items WHERE order_number = ANY($1)', [parts.map(p => p.order_number)])).rows : [];
  return parts.map(p => ({ order_number: p.order_number, status: p.status, slips: p.photo_slips,
    sig: invoiceParts.lineSig(lines.filter(l => l.order_number === p.order_number)) }));
}

// Saves one delivery's lines. `base` is the invoice number on the paper; the
// delivery lands on the invoice itself or on a later part (base-2, base-3 …)
// as lib/invoice-parts.js decides: a split shipment is checked in one
// delivery at a time, for what came (owner, 10/14). opts.key is the slip's
// SHP#, '' when unknown (opts.keys: several). → { orderNumber, mode, mapped, unmapped, carried } or { refused }
async function writeInvoiceLines(base, date, items, opts = {}) {
  return withTx(async (c) => {
    // two slips of the same invoice at once must not both become "-2"
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['invoice:' + base]);
    const keys = (opts.keys && opts.keys.length) ? opts.keys : (opts.key ? [opts.key] : []);
    const key = keys.join(', ');
    const plan = invoiceParts.planInvoiceWrite({ base, keys, sig: invoiceParts.lineSig(items),
      parts: await invoicePartsOf(c, base, true) });
    if (!plan.write) return { refused: invoiceParts.refusalText(plan, base, key), orderNumber: plan.orderNumber };
    const orderNumber = plan.orderNumber;

    await c.query(`INSERT INTO inv_invoices(order_number, invoice_date, status, base_order) VALUES($1,NULLIF($2,''),'pending',$3)
      ON CONFLICT (order_number) DO UPDATE SET invoice_date=COALESCE(NULLIF($2,''), inv_invoices.invoice_date)`,
      [orderNumber, date || '', orderNumber === String(base) ? null : String(base)]);
    if (keys.length) await c.query('UPDATE inv_invoices SET photo_slips=$2 WHERE order_number=$1', [orderNumber, keys]);
    if (opts.oms) await c.query('UPDATE inv_invoices SET oms_id=$2 WHERE order_number=$1', [orderNumber, opts.oms]);
    if (opts.supplier) await c.query('UPDATE inv_invoices SET supplier=$2 WHERE order_number=$1', [orderNumber, String(opts.supplier).slice(0, 60)]);

    const prev = new Map();
    const old = await c.query('SELECT cosmo_num, asin, qty_received FROM inv_invoice_items WHERE order_number=$1', [orderNumber]);
    for (const r of old.rows) {
      const p = prev.get(r.cosmo_num) || { received: 0, asin: null };
      p.received += r.qty_received || 0;
      if (r.qty_received > 0 && r.asin) p.asin = r.asin;
      prev.set(r.cosmo_num, p);
    }
    await c.query('DELETE FROM inv_invoice_items WHERE order_number=$1', [orderNumber]);

    let mapped = 0, carried = 0; const unmapped = [];
    for (const it of items) {
      const c6 = (it.cosmo_num.length === 7 && it.cosmo_num[0] === '1') ? it.cosmo_num.slice(1) : it.cosmo_num;
      const mm = await c.query('SELECT asin FROM inv_cosmo_map WHERE cosmo_num=$1 OR cosmo_num=$2', [it.cosmo_num, c6]);
      const p = prev.get(it.cosmo_num);
      let asin = (p && p.asin) || mm.rows[0]?.asin || null;
      // Another supplier's document may print the UPC: a code the catalog
      // knows links the line by itself (still checked by the barcode scan).
      if (!asin && it.upc) asin = (await c.query('SELECT asin FROM inv_upcs WHERE upc_norm=$1 LIMIT 1', [normCode(it.upc)])).rows[0]?.asin || null;
      const received = p ? p.received : 0;
      if (p) p.received = 0;   // a Cosmo # listed twice carries its count once
      if (received) carried++;
      if (asin) mapped++; else unmapped.push(it.cosmo_num + ' (' + it.description + ')');
      await c.query(`INSERT INTO inv_invoice_items(order_number, cosmo_num, description, asin, qty_expected, qty_received, unit_cost, qty_ordered) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [orderNumber, it.cosmo_num, it.description, asin, it.qty_shipped, received, it.unit_cost || null, Number.isInteger(it.qty_ordered) ? it.qty_ordered : null]);
      // NOTE: deliberately NOT overwriting inv_products.unit_cost here. A sale
      // invoice would overwrite the regular cost permanently. Cost is recorded
      // as a lot at check-in completion and blended in recomputeCosts().
      if (opts.seedUnitCost && asin && it.unit_cost) {
        await c.query('UPDATE inv_products SET unit_cost=$1 WHERE asin=$2 AND unit_cost IS NULL', [it.unit_cost, asin]);
      }
    }
    return { orderNumber, mode: plan.mode, mapped, unmapped, carried };
  });
}

async function processInvoiceText(text) {
  const orders = parseInvoiceText(text);
  const created = [], errors = [];

  const empties = [];
  for (const [orderNumber, o] of orders) {
    const date = o.date;

    // Same item appearing on two pages (split shipment) becomes ONE line with
    // quantities summed. The merge count is reported back so it is never silent.
    const mergedMap = new Map();
    let mergedCount = 0;
    for (const it of o.items) {
      const prev = mergedMap.get(it.cosmo_num);
      if (prev) { prev.qty_shipped += it.qty_shipped; prev.qty_ordered = Number.isInteger(prev.qty_ordered) && Number.isInteger(it.qty_ordered) ? prev.qty_ordered + it.qty_ordered : null; mergedCount++; }
      else mergedMap.set(it.cosmo_num, Object.assign({}, it));
    }
    const items = [...mergedMap.values()];

    if (!items.length) { empties.push(orderNumber); continue; }
    if (o.rejected.length) {
      errors.push(`Order ${orderNumber}: ${o.rejected.length} line(s) looked like items but did NOT parse — ${o.rejected.join(' | ')}`);
    }

    const w = await writeInvoiceLines(orderNumber, date, items, { oms: o.oms, keys: o.shps || [], seedUnitCost: true });
    if (w.refused) { errors.push(w.refused); continue; }
    const mapped = w.mapped, unmapped = w.unmapped.length;
    console.log(`[Invoice] ${w.orderNumber}: ${items.length} items from ${o.pages} page segment(s), ${mapped} mapped, ${unmapped} unmapped.`);
    created.push({ orderNumber: w.orderNumber, base: orderNumber, laterDelivery: w.orderNumber !== orderNumber,
                   items: items.length, mapped, unmapped, date,
                   pages: o.pages, merged: mergedCount, rejected: o.rejected.length });
  }
  // Only complain about empty segments if NOTHING parsed — a header with no
  // line items is normal in these screen captures.
  if (empties.length && !created.length) {
    errors.push(`Found order header(s) ${empties.join(', ')} but no line items parsed.`);
  }
  return { created, errors };
}

const app = express();
app.set('trust proxy', 1); // Railway sits behind a proxy — needed for a real req.ip
// Compress what the server sends (owner 11/4: the app felt slower as a
// home-screen app). index.html alone is ~1 MB and went out uncompressed on
// every open; most data lists shrink 70-85%. Ask Elevate streams its progress
// line by line, so it is left out (compressing would hold the lines back).
app.use(require('compression')({ filter: (req, res) => !String(res.getHeader('Content-Type') || '').includes('ndjson') && req.path !== '/api/ask' && require('compression').filter(req, res) }));
app.use(express.json({ limit: '2mb' }));

// Express 4 does not catch errors thrown inside async route handlers, and on
// Node 15+ an uncaught promise rejection kills the process. One bad request
// (a typo'd number, a missing field, a DB hiccup) used to take the whole app
// down for everyone on the floor. Wrap every handler so its errors go to the
// error middleware below instead.
function wrapAsync(fn) {
  return function (req, res, next) {
    try {
      const r = fn(req, res, next);
      if (r && typeof r.catch === 'function') r.catch(next);
    } catch (e) { next(e); }
  };
}
for (const m of ['get', 'post', 'put', 'delete', 'patch']) {
  const orig = app[m].bind(app);
  // app.get('setting') with one argument reads a setting — leave that alone.
  app[m] = (path, ...handlers) => orig(path, ...handlers.map(h =>
    (typeof h === 'function' && h.length < 4) ? wrapAsync(h) : h));
}

// Registered last (after finance/autorun mount) — see the bottom of this file.
// The last server errors, for Admin → App status (since the last restart).
// Only real failures (500s), not a bad request.
const recentErrors = [];
let lastErrorAlert = 0;
function noteError(req, err) {
  const now = Date.now();
  recentErrors.push({ at: now, method: req.method, path: req.path, message: String((err && err.message) || 'server error').slice(0, 300) });
  if (recentErrors.length > 50) recentErrors.shift();
  // several close together = something broken: one alert, then quiet for 2 hours
  if (now - lastErrorAlert > 2 * 3600 * 1000 && health.errorBurst(recentErrors.map(e => e.at), now)) {
    lastErrorAlert = now;
    const last = recentErrors.slice(-5).map(e => `${e.method} ${e.path}: ${e.message}`).join('\n');
    sendAlert('Elevate Inventory: errors on the server', 'Several requests failed in the last 15 minutes:\n' + last + '\n\nAdmin → App status has the list.', { tags: 'warning' });
  }
}
function errorHandler(err, req, res, next) {
  console.error(`[Inventory] ${req.method} ${req.path} failed:`, err && err.message);
  if (res.headersSent || res.locals.replyPending) return next(err);   // replyPending: a reply waiting on its idempotency save
  // 22P02 invalid text, 22003 out of range, 23502 missing value, 23503 unknown
  // reference, 23505 duplicate: the request was bad, not the server.
  const bad = err && ['22P02', '22003', '22007', '22008', '23502', '23503', '23505'].includes(err.code);
  if (!bad) noteError(req, err);
  res.status(bad ? 400 : 500).json({ ok: false, error: (err && err.message) || 'server error' });
}

// Same action, sent twice, applied once. The browser gives each stock action
// (a receive, a ship, a check-in scan) an id and sends it as x-idem-key. A
// double tap, a retry after a dropped connection, or a replayed offline scan
// arrives with the same id and gets the first reply back instead of moving
// stock again. Requests without the header behave exactly as before.
async function idempotency(req, res, next) {
  const key = req.get('x-idem-key');
  if (!key || req.method !== 'POST') return next();
  if (key.length > 100) return res.status(400).json({ ok: false, error: 'bad x-idem-key' });
  // The id includes a hash of the credentials sent, so a stored reply is only
  // replayed to a caller who could have made the original request (this runs
  // before the auth checks).
  const who = crypto.createHash('sha256').update(String(req.get('x-app-password') || '') + '|' + String(req.get('x-owner-password') || '')).digest('hex').slice(0, 16);
  const id = req.path + '|' + key + '|' + who;
  // A row with no reply after a minute was left by a request that died (a
  // restart mid-request): its transaction rolled back, so let this retry run.
  await pool.query("DELETE FROM inv_idempotency WHERE key=$1 AND body IS NULL AND created_at < now() - interval '60 seconds'", [id]);
  const ins = await pool.query('INSERT INTO inv_idempotency(key) VALUES($1) ON CONFLICT DO NOTHING RETURNING 1', [id]);
  if (!ins.rowCount) {
    const r = await pool.query('SELECT status, body FROM inv_idempotency WHERE key=$1', [id]);
    const row = r.rows[0];
    if (row && row.body) { res.set('x-idem-replay', '1'); return res.status(row.status).json(row.body); }
    return res.status(409).json({ ok: false, error: 'in_progress', message: 'Still working on the first try — wait a few seconds, then try again (it will not double-count).' });
  }
  const send = res.json.bind(res);
  res.json = (body) => {
    // Keep successful replies; forget failures so the action can be retried.
    // The reply goes out only once it's saved: sent first, a repeat arriving
    // right after it found no saved reply yet and got 409 "still working"
    // (the On Hand fix-count route test caught it on CI, 12/1).
    const q = res.statusCode < 400
      ? pool.query('UPDATE inv_idempotency SET status=$2, body=$3 WHERE key=$1', [id, res.statusCode, JSON.stringify(body === undefined ? null : body)])
      : pool.query('DELETE FROM inv_idempotency WHERE key=$1', [id]);
    res.locals.replyPending = true;
    q.catch(e => console.error('[Idempotency] save failed:', e.message)).then(() => { if (!res.headersSent) send(body); });
    return res;
  };
  next();
}
app.use(wrapAsync(idempotency));
setInterval(() => {
  pool.query("DELETE FROM inv_idempotency WHERE created_at < now() - interval '2 days'").catch(() => {});
}, 6 * 3600 * 1000).unref();

// Last line of defence for background jobs (timers, fire-and-forget pulls).
process.on('unhandledRejection', (err) => {
  console.error('[Inventory] unhandled rejection:', err && err.stack || err);
});

// ============================================================
// PASSWORD GATES
// ------------------------------------------------------------
// Two independent gates:
//
//   APP_PASSWORD   - warehouse floor. Scan, receive, prep, ship.
//   OWNER_PASSWORD - admin/analytics. Margin, velocity, value,
//                    restock plan, market data, MFN scan.
//
// AUTH_DISABLED=true opens the WAREHOUSE gate only. It no longer
// opens the owner gate — business data stays protected even while
// the floor runs password-free. Set OWNER_PASSWORD and it is
// enforced regardless of AUTH_DISABLED.
// ============================================================
const crypto = require('crypto');

const APP_PASSWORD   = process.env.APP_PASSWORD   || '';
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || '';
const AUTH_DISABLED  = String(process.env.AUTH_DISABLED || '').toLowerCase() === 'true';

if (AUTH_DISABLED) {
  console.warn('[Auth] AUTH_DISABLED=true — warehouse routes are OPEN to anyone with the URL.');
  console.warn('[Auth] Owner/admin routes are still gated by OWNER_PASSWORD.');
} else if (!APP_PASSWORD) {
  console.error('[Auth] APP_PASSWORD not set and AUTH_DISABLED not set — every route will reject.');
}
if (!OWNER_PASSWORD) {
  console.error('[Auth] OWNER_PASSWORD not set — all owner/admin routes will reject. Set it in Railway.');
}

// Constant-time compare. False on empty or length-mismatched input.
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ---- Brute-force brake ----
// Only FAILED attempts count, so the "remember this device" re-check on
// page load never trips the limit for a whole warehouse behind one IP.
const loginHits = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 20;

function loginKey(req) { return req.ip || req.socket.remoteAddress || 'unknown'; }

function loginLimiter(req, res, next) {
  const rec = loginHits.get(loginKey(req));
  if (rec && Date.now() < rec.reset && rec.n >= LOGIN_MAX_FAILS) {
    return res.status(429).json({ ok: false, error: 'too many failed attempts — wait 15 minutes' });
  }
  next();
}

function noteLoginFail(req) {
  const k = loginKey(req), now = Date.now();
  const rec = loginHits.get(k);
  if (!rec || now > rec.reset) loginHits.set(k, { n: 1, reset: now + LOGIN_WINDOW_MS });
  else rec.n++;
}

function clearLoginFails(req) { loginHits.delete(loginKey(req)); }


// Build location context for a set of ASINs: what they have now, and what to
// suggest if they have nothing. Suggestion rules:
//   1. Already has a location -> keep it (this is the "you already have this
//      item in A-1, put these there too" case).
//   2. Duo component whose partner is already placed -> take the neighbouring
//      slot so shampoo/conditioner sit side by side.
//   3. Otherwise -> first free slot in the right row (A if it is a duo
//      component, B if it is singles-only).
async function buildLocationContext(asins) {
  // On-hand is the RAW warehouse figure — it is never reduced when units are
  // committed to a work order, boxed, or consumed building a duo. Showing it at
  // check-in overstates what is physically free on the pallet, so compute the
  // available figure the same way the rest of the app does, duos included.
  const all = await pool.query(
    `SELECT p.asin, p.name, p.location, COALESCE(s.onhand,0)::int AS onhand,
       (
         COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=p.asin AND is_duo=false),0)
       + COALESCE((SELECT SUM(pp.qty*b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=p.asin),0)
       )::int AS pending_prep,
       (
         COALESCE((SELECT qty FROM inv_prepped WHERE asin=p.asin),0)
       + COALESCE((SELECT SUM(pr.qty*bc.qty) FROM inv_prepped pr JOIN inv_bundles bc ON bc.bundle_asin=pr.asin WHERE bc.component_asin=p.asin),0)
       )::int AS prepped,
       COALESCE(s.transit,0)::int AS transit,
       EXISTS(SELECT 1 FROM inv_bundles WHERE component_asin=p.asin) AS is_component
     FROM inv_products p LEFT JOIN inv_stock s ON s.asin = p.asin`);

  const byAsin = {}, used = new Set();
  for (const r of all.rows) {
    byAsin[r.asin] = r;
    if (r.location) used.add(r.location);
  }

  const pm = await pool.query(
    `SELECT b1.component_asin AS asin, b2.component_asin AS partner
     FROM inv_bundles b1
     JOIN inv_bundles b2 ON b2.bundle_asin = b1.bundle_asin
                        AND b2.component_asin <> b1.component_asin`);
  const partners = {};
  for (const r of pm.rows) (partners[r.asin] = partners[r.asin] || []).push(r.partner);

  const out = {};
  for (const asin of asins) {
    const p = byAsin[asin];
    if (!p) continue;
    const isComp = !!p.is_component;

    const pend = p.pending_prep || 0, prep = p.prepped || 0;
    const avail = Math.max(0, (p.onhand || 0) - pend - prep);

    if (p.location) {
      out[asin] = {
        location: p.location, suggested: p.location,
        onhand: p.onhand, pendingPrep: pend, prepped: prep,
        transit: p.transit || 0, available: avail,
        is_component: isComp,
        // "empty" now means nothing FREE on the pallet, not merely zero on-hand
        status: avail > 0 ? 'existing' : 'existing_empty'
      };
      continue;
    }

    const row = isComp ? 'A' : 'B';
    let sug = null;

    for (const pa of (partners[asin] || [])) {
      const pl = byAsin[pa] && byAsin[pa].location;
      if (!pl) continue;
      const m = pl.match(/^([A-Z])-(\d+)$/);
      if (!m) continue;
      const n = parseInt(m[2], 10);
      for (const cand of [m[1] + '-' + (n + 1), m[1] + '-' + (n - 1)]) {
        if (LOCATION_SLOTS.includes(cand) && !used.has(cand)) { sug = cand; break; }
      }
      if (sug) break;
    }

    if (!sug) sug = LOCATION_SLOTS.find(sl => sl.startsWith(row + '-') && !used.has(sl)) || null;
    if (sug) used.add(sug);

    out[asin] = {
      location: null, suggested: sug,
      onhand: p.onhand, pendingPrep: pend, prepped: prep,
      transit: p.transit || 0, available: avail,
      is_component: isComp, status: 'new'
    };
  }
  return out;
}

// Stamped at build time so the running code can be identified from the log
// and from the UI — 'is my deploy actually live' should never be a guess.
const BUILD_ID = 'screens-1234';

// ---- Postgres ----
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('railway')
    ? { rejectUnauthorized: false } : false
});

// Run several queries as one all-or-nothing unit. Stock moves touch several
// tables; if the server dies halfway, a retry used to apply the first half
// twice. fn gets a client — use client.query, not pool.query, inside it.
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ---- DB setup: create tables + seed products on first boot ----
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inv_products (
      asin TEXT PRIMARY KEY,
      sku TEXT,
      name TEXT,
      upc TEXT,
      upc_norm TEXT
    );
    CREATE TABLE IF NOT EXISTS inv_stock (
      asin TEXT PRIMARY KEY REFERENCES inv_products(asin),
      onhand INTEGER NOT NULL DEFAULT 0,
      transit INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS inv_activity (
      id SERIAL PRIMARY KEY,
      ts TIMESTAMPTZ DEFAULT now(),
      direction TEXT,
      asin TEXT,
      name TEXT,
      qty INTEGER,
      note TEXT
    );
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS upc_norm TEXT;
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS unit_cost NUMERIC;
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS fnsku TEXT;
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS image TEXT;
    CREATE INDEX IF NOT EXISTS idx_fnsku ON inv_products(fnsku);
    -- prepped/staging counts per product (persists across sessions)
    -- Prep work orders: what the owner wants prepped (worker's to-do list)
    CREATE TABLE IF NOT EXISTS inv_pending_prep (
      id SERIAL PRIMARY KEY,
      asin TEXT NOT NULL,          -- the item as requested (duo asin if duo, else the single)
      qty INTEGER NOT NULL,        -- units requested (duos = number of duos)
      is_duo BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE inv_pending_prep ADD COLUMN IF NOT EXISTS claimed_by TEXT;
    -- completed prep jobs with timing (productivity metrics)
    CREATE TABLE IF NOT EXISTS inv_prep_log (
      id SERIAL PRIMARY KEY,
      asin TEXT,
      name TEXT,
      qty INTEGER,
      is_duo BOOLEAN DEFAULT false,
      units INTEGER,             -- actual units handled (duos = qty*2)
      worker TEXT,
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ DEFAULT now(),
      duration_sec INTEGER
    );
    ALTER TABLE inv_pending_prep ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
    ALTER TABLE inv_pending_prep ADD COLUMN IF NOT EXISTS in_plan BOOLEAN DEFAULT false;
    -- A job over 200 is two linked halves (lib/prep-split.js): same split_group, part 1 / 2
    ALTER TABLE inv_pending_prep ADD COLUMN IF NOT EXISTS split_group INTEGER;
    ALTER TABLE inv_pending_prep ADD COLUMN IF NOT EXISTS split_part SMALLINT;
    ALTER TABLE inv_pending_prep ADD COLUMN IF NOT EXISTS in_plan_at TIMESTAMPTZ;
    -- Next batch: planned while the floor is still on the current list. Held
    -- back from the floor (can't be claimed, scanned or completed) until
    -- released, but its units count as spoken for like any pending prep.
    ALTER TABLE inv_pending_prep ADD COLUMN IF NOT EXISTS staged BOOLEAN NOT NULL DEFAULT false;
    -- Bottles per Cosmoprof case (On Hand shows stock in cases; Prep takes a
    -- number of cases). NULL = the usual 12.
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS case_qty INTEGER;
    CREATE TABLE IF NOT EXISTS inv_prepped (
      asin TEXT PRIMARY KEY REFERENCES inv_products(asin),
      qty INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- Ticked on Prepped & Ready to go into the next shipment (with Pending
    -- Prep's ticked jobs). Only a tick: no stock moves.
    ALTER TABLE inv_prepped ADD COLUMN IF NOT EXISTS in_plan BOOLEAN DEFAULT false;
    -- PRELABELING ONLY (owner 10/20: "pre labeling so theyre ready and it
    -- gives workers something to do while we wait for inbound shipments"):
    -- labelled now, not for any shipment yet. A work order with prelabel=true
    -- is its own job, never merged with a shipment job, and can't be ticked
    -- into a shipment. What it makes is still prepped stock, so it stays in
    -- inv_prepped (one row per product, as scanned); prelabel_qty says how
    -- many of that row's qty are the pre-labelled ones. Prepped & Ready lists
    -- qty − prelabel_qty, and PRE-LABELED SKUS lists prelabel_qty.
    ALTER TABLE inv_pending_prep ADD COLUMN IF NOT EXISTS prelabel BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE inv_prepped ADD COLUMN IF NOT EXISTS prelabel_qty INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS idx_upc ON inv_products(upc);
    CREATE INDEX IF NOT EXISTS idx_upc_norm ON inv_products(upc_norm);
    -- Many UPCs can map to one product (bottle redesigns, multipacks, etc.)
    CREATE TABLE IF NOT EXISTS inv_upcs (
      upc_norm TEXT PRIMARY KEY,
      upc_raw TEXT,
      asin TEXT REFERENCES inv_products(asin)
    );
    CREATE INDEX IF NOT EXISTS idx_upcs_asin ON inv_upcs(asin);
    -- Bundles: a duo/kit ASIN maps to component single ASINs (with qty each)
    CREATE TABLE IF NOT EXISTS inv_bundles (
      bundle_asin TEXT,
      component_asin TEXT,
      qty INTEGER DEFAULT 1,
      PRIMARY KEY (bundle_asin, component_asin)
    );
    -- Cosmoprof item number -> our ASIN
    CREATE TABLE IF NOT EXISTS inv_cosmo_map (
      cosmo_num TEXT PRIMARY KEY,
      asin TEXT
    );
    -- Cache for expensive data pulls (velocity, fba inventory) so they survive page refresh
    CREATE TABLE IF NOT EXISTS inv_cache (
      cache_key TEXT PRIMARY KEY,
      data JSONB,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- The empty pallet is 6" (owner measured it); the old default was 5, and
    -- saving Pallet limits stored it. Moved to 6 once (deck6 marks it done),
    -- so a later deliberate 5 isn't overwritten.
    UPDATE inv_cache SET data = data || '{"deckIn": 6, "deck6": true}'::jsonb
      WHERE cache_key='pack_settings' AND NOT (data ? 'deck6') AND COALESCE(data->>'deckIn','5') = '5';
    UPDATE inv_cache SET data = data || '{"deck6": true}'::jsonb
      WHERE cache_key='pack_settings' AND NOT (data ? 'deck6');
    -- Listings Amazon has stopped (owner 12/11: "Amazon wants to shut down the
    -- duos … let's go with the duos Amazon said we can't sell"): Pending Prep
    -- refuses new jobs for them, the screens mark them, Order Watch shows
    -- whether what's left sells through by the deadline. Seeded once with the
    -- four duos Account Health flagged on 12/2 (ASIN creation policy); the
    -- owner adds or lifts others from Admin → Planning → Invoices for Amazon.
    CREATE TABLE IF NOT EXISTS inv_stopped_listings (
      asin TEXT PRIMARY KEY,
      reason TEXT,
      deadline DATE,
      stopped_at TIMESTAMPTZ DEFAULT now()
    );
    INSERT INTO inv_stopped_listings(asin, reason, deadline)
      SELECT a, 'Amazon listing policy violation (12/2): not an original manufacturer configuration', DATE '2027-01-01'
      FROM unnest(ARRAY['B07N63LGXJ','B07Q9H8NHP','B07T3N1KVS','B08HZW772P']) a
      WHERE NOT EXISTS (SELECT 1 FROM inv_cache WHERE cache_key='stopped_seed_1211')
      ON CONFLICT (asin) DO NOTHING;
    INSERT INTO inv_cache(cache_key, data) VALUES ('stopped_seed_1211', '{"done": true}'::jsonb) ON CONFLICT (cache_key) DO NOTHING;
    -- Pending/received Cosmoprof invoices
    CREATE TABLE IF NOT EXISTS inv_invoices (
      order_number TEXT PRIMARY KEY,
      invoice_date TEXT,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT now(),
      completed_at TIMESTAMPTZ
    );
    -- Invoice line items: expected (from invoice) vs received (scanned)
    CREATE TABLE IF NOT EXISTS inv_invoice_items (
      id SERIAL PRIMARY KEY,
      order_number TEXT REFERENCES inv_invoices(order_number),
      cosmo_num TEXT,
      description TEXT,
      asin TEXT,
      qty_expected INTEGER,
      qty_received INTEGER DEFAULT 0
    );
    -- These ALTERs must come after the CREATEs above: on an empty database the
    -- tables don't exist yet, and one failed statement rolls back the batch.
    ALTER TABLE inv_invoice_items ADD COLUMN IF NOT EXISTS unit_cost NUMERIC;
    ALTER TABLE inv_invoices ADD COLUMN IF NOT EXISTS oms_id TEXT;
    -- The slip (SHP#, shipment) on this invoice row, from a photo or the text,
    -- so a slip is never added twice. NULL = not known (older rows, text
    -- without a SHP#). Name kept from when only photos set it.
    ALTER TABLE inv_invoices ADD COLUMN IF NOT EXISTS photo_slips TEXT[];
    -- A later delivery of a split invoice is its own row (262106088-2, lib/invoice-parts.js);
    -- base_order is the invoice number on the paper. NULL on the invoice itself.
    ALTER TABLE inv_invoices ADD COLUMN IF NOT EXISTS base_order TEXT;
    CREATE INDEX IF NOT EXISTS inv_invoices_base_order ON inv_invoices(base_order);
    -- Units Cosmoprof still owes on a checked-in invoice: set at complete for a
    -- line that came in short, counted down when the late units are received
    -- on the same invoice (or cleared when Cosmoprof credits them instead).
    ALTER TABLE inv_invoice_items ADD COLUMN IF NOT EXISTS qty_owed INTEGER NOT NULL DEFAULT 0;
    -- What Cosmoprof credited instead of sending, kept for the Shortages history.
    ALTER TABLE inv_invoice_items ADD COLUMN IF NOT EXISTS credited_qty INTEGER NOT NULL DEFAULT 0;
    -- What was ORDERED, for reference only (owner 11/17: "we only get charged
    -- for shipped qty … for credit purposes it needs to go off shipped qty").
    -- qty_expected stays the invoice's SHIPPED (billed) quantity, which is what
    -- check-in counts against and what Shortages asks credit for; a backorder
    -- (ordered, not shipped) is never owed. NULL = the invoice didn't say.
    ALTER TABLE inv_invoice_items ADD COLUMN IF NOT EXISTS qty_ordered INTEGER;
    -- Who the invoice is from (owner 11/23, other suppliers): NULL = Cosmoprof.
    -- Another supplier's item and order numbers carry its key (lib/invoice-photo.js).
    ALTER TABLE inv_invoices ADD COLUMN IF NOT EXISTS supplier TEXT;
    -- an invoice made of the lines held back when another was checked in (owner 12/1: not approved to sell Ardell yet)
    ALTER TABLE inv_invoices ADD COLUMN IF NOT EXISTS held_from TEXT;
    -- Parts and units per invoice unit (owner 12/1: Beauty Secrets nail files
    -- come 12 to a Cosmoprof item and have no Amazon listing of their own; each
    -- goes into a "glue + file" listing). is_part: in the catalog to be counted
    -- and bundled, never sent to Amazon or Keepa (id PART-…). units: how many
    -- of the product one invoice unit holds (a 12-Count = 12 files).
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS is_part BOOLEAN DEFAULT false;
    ALTER TABLE inv_cosmo_map ADD COLUMN IF NOT EXISTS units INTEGER DEFAULT 1;
    -- On Hand cards hidden by hand (owner 12/1: the nail file parts "are going to be in my way there on the onhand"). Display only: stock still counts everywhere.
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS hidden_onhand BOOLEAN DEFAULT false;
    -- a single whose packs get On Hand cards of their own (owner 12/1, the glue); off = packs are rows on its card (Hollywood)
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS pack_cards BOOLEAN DEFAULT false;
    -- scent / variant tag shown beside the name (owner 12/1: two body butters
    -- read the same, one Lavender Lemon, one Fragrance-Free). variant: typed by
    -- hand, wins; variant_amz: Amazon's scent/color/style ('' = asked, none;
    -- NULL = never asked). lib/variant.js.
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS variant TEXT;
    ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS variant_amz TEXT;
    ALTER TABLE inv_invoice_items ADD COLUMN IF NOT EXISTS credited_at TIMESTAMPTZ;
    -- Replies to stock-changing requests, keyed by the client's action id, so
    -- a retried or double-sent action is answered from here instead of
    -- being applied twice. Pruned after two days.
    CREATE TABLE IF NOT EXISTS inv_idempotency (
      key TEXT PRIMARY KEY,
      status INTEGER,
      body JSONB,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    -- What it takes to reverse a recent scanner action (receive, ship, prep
    -- scan), for the Undo button. Each row can be used once, for 10 minutes.
    CREATE TABLE IF NOT EXISTS inv_undo (
      id SERIAL PRIMARY KEY,
      kind TEXT,
      label TEXT,
      ops JSONB,
      created_at TIMESTAMPTZ DEFAULT now(),
      undone_at TIMESTAMPTZ
    );
    -- On Hand corrected by hand (units missing on the floor, or found again).
    -- Kept per product so its card can show the dates and a running tally.
    CREATE TABLE IF NOT EXISTS inv_shrink (
      id SERIAL PRIMARY KEY,
      asin TEXT NOT NULL,
      delta INTEGER NOT NULL,
      before_qty INTEGER,
      after_qty INTEGER,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_shrink_asin ON inv_shrink(asin);
    -- Cycle counts: what was counted at a rack location, and the adjustments made.
    CREATE TABLE IF NOT EXISTS inv_counts (
      id SERIAL PRIMARY KEY,
      location TEXT,
      counted_by TEXT,
      lines JSONB,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    -- SmartScout CSV exports uploaded in Admin → Smart Scout (lib/smartscout.js).
    -- kind 'brand' = a brand's product list; 'seller' = one seller's (is_us
    -- marks our own). Parsed rows are kept, so the latest upload per ASIN wins.
    CREATE TABLE IF NOT EXISTS inv_ss_uploads (
      id SERIAL PRIMARY KEY,
      kind TEXT NOT NULL,
      seller TEXT,
      is_us BOOLEAN DEFAULT false,
      filename TEXT,
      row_count INTEGER,
      mapped JSONB,
      rows JSONB,
      uploaded_at TIMESTAMPTZ DEFAULT now()
    );
    -- Products the owner ticked on Smart Scout Orders, so On Hand can filter
    -- to them ("Smart Scout selections") for prepping. Just a list of ASINs.
    -- When each pallet spot went empty / last held stock, for "this spot has
    -- been empty 30 days" on Admin → Item Locations (trackLocationUsage).
    CREATE TABLE IF NOT EXISTS inv_location_usage (
      location TEXT PRIMARY KEY,
      empty_since TIMESTAMPTZ,
      last_stocked_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- Daily log of each demand signal per listing (lib/forecast.js). Thirty
    -- days on, the logged 'ours' figure is what we really sold, so earlier
    -- predictions can be scored and the Rec. Order blend learns its weights.
    CREATE TABLE IF NOT EXISTS inv_forecast_log (
      asin TEXT NOT NULL,
      signal TEXT NOT NULL,
      taken_on DATE NOT NULL DEFAULT CURRENT_DATE,
      monthly NUMERIC,
      PRIMARY KEY (asin, signal, taken_on)
    );
    -- One row per listing per day from each Amazon stock pull: lets our
    -- sales be judged per day IN STOCK (lib/forecast.js inStockMonthly),
    -- since raw sales undercount after a stockout.
    CREATE TABLE IF NOT EXISTS inv_fba_daily (
      asin TEXT NOT NULL,
      day DATE NOT NULL DEFAULT CURRENT_DATE,
      onhand INTEGER, fulfillable INTEGER, inbound INTEGER,
      updated_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (asin, day)
    );
    -- Pack boxes (Ship to FBA): each box scanned as it's packed, its 2D
    -- label printed when it's closed (lib/pack.js). Finishing the shipment
    -- deducts the boxed units once, like a pasted pack slip.
    CREATE TABLE IF NOT EXISTS inv_pack_shipments (
      shipment_id TEXT PRIMARY KEY,
      name TEXT,
      status TEXT NOT NULL DEFAULT 'packing',
      created_at TIMESTAMPTZ DEFAULT now(),
      shipped_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS inv_pack_boxes (
      id SERIAL PRIMARY KEY,
      shipment_id TEXT NOT NULL,
      box_no INTEGER NOT NULL,
      pallet_no INTEGER,
      weight_lb NUMERIC, len NUMERIC, wid NUMERIC, hgt NUMERIC,
      items JSONB NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open',
      closed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE (shipment_id, box_no)
    );
    CREATE TABLE IF NOT EXISTS inv_ss_picks (
      asin TEXT PRIMARY KEY,
      picked_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS inv_processed_shipments (
      shipment_id TEXT PRIMARY KEY,
      processed_at TIMESTAMPTZ DEFAULT now(),
      units_cleared INTEGER DEFAULT 0
    );
    -- Shipments the app created (only these can be auto-cleared)
    CREATE TABLE IF NOT EXISTS inv_shipments (
      shipment_id TEXT PRIMARY KEY,
      shipment_name TEXT,
      created_at TIMESTAMPTZ DEFAULT now(),
      status TEXT DEFAULT 'in_transit',
      received_at TIMESTAMPTZ,
      has_discrepancy BOOLEAN DEFAULT false
    );
    ALTER TABLE inv_shipments ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ;
    ALTER TABLE inv_shipments ADD COLUMN IF NOT EXISTS has_discrepancy BOOLEAN DEFAULT false;
    -- Amazon's own status for the shipment (SHIPPED, DELIVERED, CHECKED_IN,
    -- RECEIVING, CLOSED…), shown on Admin → Shipments next to ours.
    ALTER TABLE inv_shipments ADD COLUMN IF NOT EXISTS amz_status TEXT;
    ALTER TABLE inv_shipments ADD COLUMN IF NOT EXISTS amz_status_at TIMESTAMPTZ;
    -- Shipments sent to Amazon from somewhere else (the owner's old location),
    -- kept in the system for their status and counts only. Deliberately a
    -- separate table: nothing that moves stock (check-ins, Mark Received,
    -- cancel, transit split) reads it, so they can never touch On Hand or
    -- "on the way" here.
    CREATE TABLE IF NOT EXISTS inv_other_shipments (
      shipment_id TEXT PRIMARY KEY,
      shipment_name TEXT,
      origin TEXT,
      fc TEXT,
      amz_status TEXT,
      items JSONB NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ
    );
    -- Per-shipment line items (what we sent, tagged to a shipment)
    CREATE TABLE IF NOT EXISTS inv_shipment_items (
      id SERIAL PRIMARY KEY,
      shipment_id TEXT REFERENCES inv_shipments(shipment_id),
      asin TEXT,
      qty INTEGER,
      qty_received INTEGER
    );
    ALTER TABLE inv_shipment_items ADD COLUMN IF NOT EXISTS qty_received INTEGER;
    -- What the line shipped as (the duo ASIN for a bottle that went out inside
    -- a duo, else the bottle's own ASIN). Rows are stored as bottles so On Hand
    -- and In Transit stay right; this keeps singles and duos apart on the card.
    ALTER TABLE inv_shipment_items ADD COLUMN IF NOT EXISTS shipped_as TEXT;
  `);

  // Seed products once (only if table empty)
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM inv_products');
  if (rows[0].n === 0) {
    const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'products.json'), 'utf8'));
    for (const p of seed) {
      await pool.query(
        'INSERT INTO inv_products(asin, sku, name, upc) VALUES($1,$2,$3,$4) ON CONFLICT (asin) DO NOTHING',
        [p.asin, p.sku || '', p.name || '', '']
      );
      await pool.query('INSERT INTO inv_stock(asin) VALUES($1) ON CONFLICT (asin) DO NOTHING', [p.asin]);
    }
    console.log(`[Inventory] Seeded ${seed.length} products.`);
  }
  // migrate existing single-UPC assignments into the multi-UPC table
  await pool.query(`INSERT INTO inv_upcs(upc_norm, upc_raw, asin)
    SELECT upc_norm, upc, asin FROM inv_products
    WHERE upc_norm IS NOT NULL AND upc_norm <> ''
    ON CONFLICT (upc_norm) DO NOTHING`);
  // seed Cosmoprof# -> ASIN map (only if empty)
  const cm = await pool.query('SELECT COUNT(*)::int AS n FROM inv_cosmo_map');
  if (cm.rows[0].n === 0) {
    try {
      const seedMap = JSON.parse(fs.readFileSync(path.join(__dirname, 'cosmo_map.json'), 'utf8'));
      for (const [cnum, asin] of Object.entries(seedMap)) {
        await pool.query('INSERT INTO inv_cosmo_map(cosmo_num, asin) VALUES($1,$2) ON CONFLICT (cosmo_num) DO NOTHING', [cnum, asin]);
      }
      console.log(`[Inventory] Seeded ${Object.keys(seedMap).length} Cosmoprof mappings.`);
    } catch(e) { console.error('cosmo_map seed skipped:', e.message); }
  }
  // seed FNSKUs from shipment plans (fills blanks only)
  try {
    const seedFn = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed_fnskus.json'), 'utf8'));
    let fnCount = 0;
    for (const [asin, fnsku] of Object.entries(seedFn)) {
      const r = await pool.query("UPDATE inv_products SET fnsku=$1 WHERE asin=$2 AND (fnsku IS NULL OR fnsku='')", [fnsku, asin]);
      if (r.rowCount) fnCount++;
    }
    console.log(`[Inventory] Seeded ${fnCount} FNSKUs from shipment plans.`);
  } catch(e) { console.error('fnsku seed skipped:', e.message); }

  // seed unit costs from historical invoices (only fills blanks)
  try {
    const seedCosts = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed_costs.json'), 'utf8'));
    for (const [asin, cost] of Object.entries(seedCosts)) {
      await pool.query('UPDATE inv_products SET unit_cost=$1 WHERE asin=$2 AND unit_cost IS NULL', [cost, asin]);
    }
    console.log(`[Inventory] Seeded costs for ${Object.keys(seedCosts).length} products (blanks only).`);
  } catch(e) { console.error('cost seed skipped:', e.message); }
  // ---- Pallet location column (idempotent) ----
  try {
    await pool.query('ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS location TEXT');
    console.log('[Inventory] Location column ready.');
  } catch(e) { console.error('location migration skipped:', e.message); }

  // ---- Cost history (idempotent) ----
  // One row per ASIN per invoice — a purchase LOT. Previously the importer did
  // UPDATE inv_products SET unit_cost, so a twice-yearly sale permanently
  // overwrote the regular cost. Lots preserve what was actually paid, when,
  // and how many, which is the only way to get a true blended cost.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inv_cost_history (
        id SERIAL PRIMARY KEY,
        asin TEXT NOT NULL,
        order_number TEXT NOT NULL,
        invoice_date TEXT,
        unit_cost NUMERIC NOT NULL,
        qty INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT now(),
        UNIQUE (order_number, asin)
      );
      CREATE INDEX IF NOT EXISTS idx_cost_hist_asin ON inv_cost_history(asin);
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS avg_cost NUMERIC;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS regular_cost NUMERIC;
      -- The owner's own non-sale price for a product; beats regular_cost.
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS regular_cost_manual NUMERIC;
    `);
    console.log('[Inventory] Cost history ready.');
    // regular_cost changed meaning (highest price in 12 months, not the price
    // with the most units): re-blend once so stored values follow the new rule.
    try {
      const done = await pool.query("SELECT 1 FROM inv_cache WHERE cache_key='regular_cost_rule_v2'");
      if (!done.rows.length) {
        const n = await recomputeCosts();
        await pool.query("INSERT INTO inv_cache(cache_key, data, updated_at) VALUES('regular_cost_rule_v2', 'true'::jsonb, now()) ON CONFLICT (cache_key) DO NOTHING");
        console.log(`[Costs] regular cost re-blended under the non-sale rule (${n} products).`);
      }
    } catch (e) { console.error('[Costs] regular cost re-blend failed (non-fatal):', e.message); }
  } catch(e) { console.error('cost history migration skipped:', e.message); }

  // One-time repair (owner 10/28): put back case sizes an odd box overwrote,
  // using the size most of the product's built boxes had (pack.usualCaseQty).
  try {
    const done = await pool.query("SELECT 1 FROM inv_cache WHERE cache_key='case_qty_repair_1028'");
    if (!done.rows.length) {
      const qtys = {};
      for (const r of (await pool.query('SELECT items FROM inv_pack_boxes')).rows) {
        const it = Array.isArray(r.items) ? r.items : [];
        if (it.length === 1 && it[0] && it[0].asin) (qtys[it[0].asin] = qtys[it[0].asin] || []).push(Number(it[0].qty) || 0);
      }
      const changed = [];
      for (const p of (await pool.query('SELECT asin, case_qty FROM inv_products WHERE asin = ANY($1)', [Object.keys(qtys)])).rows) {
        const fix = pack.usualCaseQty(qtys[p.asin], p.case_qty);
        if (fix) { await pool.query('UPDATE inv_products SET case_qty=$2 WHERE asin=$1', [p.asin, fix]); changed.push({ asin: p.asin, from: p.case_qty, to: fix }); }
      }
      await pool.query("INSERT INTO inv_cache(cache_key, data, updated_at) VALUES('case_qty_repair_1028', $1, now()) ON CONFLICT (cache_key) DO NOTHING", [JSON.stringify(changed)]);
      console.log('[Pack] case sizes put back from built boxes:', JSON.stringify(changed));
    }
  } catch (e) { console.error('[Pack] case size repair failed (non-fatal):', e.message); }

  // ---- Per-shipment inbound costs (idempotent) ----
  // Amazon shows freight and placement fees when you BUILD a shipment, then
  // charges them again weeks later in the settlement. Both are the same money.
  // One row per (shipment, fee kind) with a source ranking prevents a double
  // count: 'actual' from the settlement always supersedes a manual 'estimate'.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inv_shipment_costs (
        id SERIAL PRIMARY KEY,
        shipment_id TEXT NOT NULL,
        kind TEXT NOT NULL,                -- freight | placement | prep | other
        amount NUMERIC NOT NULL,
        source TEXT NOT NULL DEFAULT 'estimate',   -- estimate | actual
        settlement_id TEXT,
        note TEXT,
        updated_at TIMESTAMPTZ DEFAULT now(),
        entered_amount NUMERIC,        -- what the owner typed, kept for comparison
        variance NUMERIC,              -- settled minus entered, when they disagree
        UNIQUE (shipment_id, kind)
      );
      ALTER TABLE inv_shipment_costs ADD COLUMN IF NOT EXISTS entered_amount NUMERIC;
      ALTER TABLE inv_shipment_costs ADD COLUMN IF NOT EXISTS variance NUMERIC;
      CREATE INDEX IF NOT EXISTS idx_shipcost_ship ON inv_shipment_costs(shipment_id);
      -- Inbound fees found in settlements that we could not tie to a shipment yet
      CREATE TABLE IF NOT EXISTS inv_unlinked_fees (
        id SERIAL PRIMARY KEY,
        settlement_id TEXT,
        posted_date DATE,
        description TEXT,
        amount NUMERIC,
        raw_shipment_id TEXT,
        linked_shipment_id TEXT,
        UNIQUE (settlement_id, description, amount, posted_date)
      );
    `);
    // Unlinked fees were de-duplicated on (settlement, description, amount,
    // date), so two shipments charged the same placement fee on the same day
    // collapsed into one row. Key on the settlement row instead.
    await pool.query(`
      ALTER TABLE inv_unlinked_fees ADD COLUMN IF NOT EXISTS row_idx INTEGER;
      DO $$ DECLARE c text; BEGIN
        SELECT conname INTO c FROM pg_constraint
         WHERE conrelid = 'inv_unlinked_fees'::regclass AND contype = 'u' AND array_length(conkey, 1) = 4;
        IF c IS NOT NULL THEN EXECUTE 'ALTER TABLE inv_unlinked_fees DROP CONSTRAINT ' || quote_ident(c); END IF;
      END $$;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_unlinked_fee_row ON inv_unlinked_fees(settlement_id, row_idx);
    `);
    console.log('[Inventory] Shipment cost tables ready.');
  } catch(e) { console.error('shipment cost migration skipped:', e.message); }

  // ---- Settlement lines (idempotent) ----
  // One row per money movement Amazon reported: principal, each named fee,
  // refunds, refund commissions, adjustments. This is the real deposit, not an
  // estimate, and it is what true net profit has to be built on.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inv_settlement_lines (
        id SERIAL PRIMARY KEY,
        settlement_id TEXT,
        posted_date DATE,
        transaction_type TEXT,
        order_id TEXT,
        sku TEXT,
        asin TEXT,
        amount_type TEXT,
        amount_description TEXT,
        amount NUMERIC,
        quantity INTEGER,
        deposit_date DATE,
        UNIQUE (settlement_id, order_id, sku, amount_type, amount_description, amount, posted_date)
      );
      CREATE INDEX IF NOT EXISTS idx_settle_sku  ON inv_settlement_lines(sku);
      CREATE INDEX IF NOT EXISTS idx_settle_date ON inv_settlement_lines(posted_date);
      CREATE TABLE IF NOT EXISTS inv_settlements (
        settlement_id TEXT PRIMARY KEY,
        start_date DATE, end_date DATE, deposit_date DATE,
        total_amount NUMERIC, lines INTEGER, imported_at TIMESTAMPTZ DEFAULT now()
      );
      ALTER TABLE inv_settlements ADD COLUMN IF NOT EXISTS report_id TEXT;
      CREATE TABLE IF NOT EXISTS inv_settlement_reports (
        report_id TEXT PRIMARY KEY,
        settlement_id TEXT,
        status TEXT,
        seen_at TIMESTAMPTZ DEFAULT now()
      );
    `);
    // The original unique key was (settlement_id, order_id, sku, amount_type,
    // amount_description, amount, posted_date). In the wide flat file dozens of
    // separate sales share all of those — same SKU, same price, same day — so
    // ON CONFLICT DO NOTHING discarded them as duplicates. The row's position in
    // the source file is the only honest identity, and it is stable across
    // re-imports because the same file always parses in the same order.
    await pool.query('ALTER TABLE inv_settlement_lines ADD COLUMN IF NOT EXISTS row_idx INT');
    // Shipment the line belongs to (inbound placement / carrier charges carry it).
    await pool.query('ALTER TABLE inv_settlement_lines ADD COLUMN IF NOT EXISTS shipment_id TEXT');
    await pool.query(`DO $$
      DECLARE c RECORD;
      BEGIN
        FOR c IN SELECT conname FROM pg_constraint
                 WHERE conrelid = 'inv_settlement_lines'::regclass AND contype = 'u'
                   AND conname <> 'inv_settlement_lines_settlement_row'
        LOOP EXECUTE 'ALTER TABLE inv_settlement_lines DROP CONSTRAINT ' || quote_ident(c.conname); END LOOP;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inv_settlement_lines_settlement_row') THEN
          BEGIN
            ALTER TABLE inv_settlement_lines
              ADD CONSTRAINT inv_settlement_lines_settlement_row UNIQUE (settlement_id, row_idx);
          EXCEPTION WHEN others THEN NULL;
          END;
        END IF;
      END $$;`);
    // Every seller SKU that has ever pointed at an ASIN. inv_products holds one
    // SKU per ASIN, but a single ASIN commonly has several seller SKUs — the
    // same thing that caused the FBA double-count. Settlement lines arrive with
    // whichever SKU sold, so without the full map most lines resolve to no ASIN
    // and can never be costed.
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_sku_map (
      sku TEXT PRIMARY KEY,
      asin TEXT,
      source TEXT,
      updated_at TIMESTAMPTZ DEFAULT now()
    )`);
    await pool.query(`INSERT INTO inv_sku_map(sku, asin, source)
      SELECT sku, asin, 'products' FROM inv_products WHERE sku IS NOT NULL AND asin IS NOT NULL
      ON CONFLICT (sku) DO NOTHING`);
    console.log('[Inventory] SKU map ready.');
    console.log('[Inventory] Settlement tables ready.');
  } catch(e) { console.error('settlement migration skipped:', e.message); }

  // ---- Preppers on a job (idempotent) ----
  // One row per person per job, each with their own join/leave time. That is
  // what lets two or three work the same SKU, someone join late, and someone
  // leave early — and still get honest elapsed vs labour minutes.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inv_prep_crew (
        id SERIAL PRIMARY KEY,
        job_id INTEGER NOT NULL,
        employee TEXT NOT NULL,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        left_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_prep_crew_job ON inv_prep_crew(job_id);
      CREATE INDEX IF NOT EXISTS idx_prep_crew_open ON inv_prep_crew(employee) WHERE left_at IS NULL;
    `);
    // Everyone who worked a finished job, so the units can be split between
    // them (crewShares). Only the claimer used to be credited: Zaia showed no
    // labeling on a day she and Samantha worked the same jobs together.
    // Backfill: a job's crew rows close in the same transaction that writes
    // its prep log row, so left_at = finished_at finds the job; then every
    // crew row of that job that overlapped the log row's claim → finish.
    await pool.query(`
      ALTER TABLE inv_prep_log ADD COLUMN IF NOT EXISTS crew JSONB;
      UPDATE inv_prep_log l SET crew = sub.crew FROM (
        SELECT l2.id, jsonb_agg(jsonb_build_object('employee', c.employee, 'joined_at', c.joined_at, 'left_at', c.left_at) ORDER BY c.joined_at) AS crew
        FROM inv_prep_log l2
        JOIN LATERAL (SELECT DISTINCT job_id FROM inv_prep_crew k WHERE k.left_at = l2.finished_at) j ON true
        JOIN inv_prep_crew c ON c.job_id = j.job_id AND c.joined_at <= l2.finished_at AND (l2.started_at IS NULL OR c.left_at >= l2.started_at)
        WHERE l2.crew IS NULL GROUP BY l2.id) sub
      WHERE l.id = sub.id;
    `);
    console.log('[Inventory] Prep crew ready.');
  } catch(e) { console.error('prep crew migration skipped:', e.message); }

  // ---- Employees + timecards (idempotent) ----
  // display_name is what the floor picks from a dropdown; homebase_name is the
  // exact string Homebase exports, used to match rows on import.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inv_employees (
        id SERIAL PRIMARY KEY,
        display_name TEXT NOT NULL UNIQUE,
        homebase_name TEXT,
        wage NUMERIC,
        active BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS inv_timecards (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER REFERENCES inv_employees(id) ON DELETE CASCADE,
        homebase_name TEXT,
        work_date DATE NOT NULL,
        clock_in TIMESTAMPTZ NOT NULL,
        clock_out TIMESTAMPTZ NOT NULL,
        break_minutes INTEGER DEFAULT 0,
        wage NUMERIC,
        actual_hours NUMERIC,
        paid_hours NUMERIC,
        ot_hours NUMERIC,
        source TEXT DEFAULT 'homebase-csv',
        created_at TIMESTAMPTZ DEFAULT now(),
        UNIQUE (employee_id, clock_in)
      );
      CREATE INDEX IF NOT EXISTS idx_timecards_emp_date ON inv_timecards(employee_id, work_date);
    `);
    const seed = [['Zaia','ZAIA JELOW'],['Samantha','Samantha Rodriguez'],['Nasser','Nasser Shaba']];
    for (const [disp, hb] of seed) {
      await pool.query(
        `INSERT INTO inv_employees(display_name, homebase_name) VALUES($1,$2)
         ON CONFLICT (display_name) DO UPDATE SET homebase_name=COALESCE(inv_employees.homebase_name,$2)`,
        [disp, hb]);
    }
    console.log('[Inventory] Employees + timecards ready.');
    // Pre-labelled can never be more than the row holds. Every path that takes
    // prepped units off (shipping, a pack slip, reconcile, undo, a correction)
    // only lowers qty, so this clamp makes them take the ready-for-shipment
    // units first and the pre-labelled ones only after those are gone.
    try {
      await pool.query(`CREATE OR REPLACE FUNCTION inv_prepped_clamp() RETURNS trigger AS $$
        BEGIN NEW.prelabel_qty := LEAST(GREATEST(COALESCE(NEW.prelabel_qty, 0), 0), GREATEST(NEW.qty, 0)); RETURN NEW; END
        $$ LANGUAGE plpgsql`);
      await pool.query(`DROP TRIGGER IF EXISTS inv_prepped_clamp ON inv_prepped;
        CREATE TRIGGER inv_prepped_clamp BEFORE INSERT OR UPDATE ON inv_prepped FOR EACH ROW EXECUTE PROCEDURE inv_prepped_clamp()`);
    } catch (e) { console.error('[Inventory] pre-label clamp skipped:', e.message); }
    // Jobs already over 200 when splitting arrived: split the unclaimed ones
    // into linked halves (same rule as adding, lib/prep-split.js). A job
    // someone is working is left alone. The total to prep doesn't change.
    try {
      await withTx(async (db) => {
        const big = (await db.query(`SELECT id, qty FROM inv_pending_prep WHERE split_group IS NULL AND claimed_by IS NULL AND NOT staged AND qty > $1 FOR UPDATE SKIP LOCKED`, [SPLIT_OVER])).rows;
        for (const r of big) {
          await db.query('UPDATE inv_pending_prep SET qty=$2, split_group=$1, split_part=1 WHERE id=$1', [r.id, Math.ceil(r.qty / 2)]);
          await db.query(`INSERT INTO inv_pending_prep(asin, qty, is_duo, in_plan, in_plan_at, split_group, split_part, prelabel)
            SELECT asin, $2, is_duo, in_plan, in_plan_at, id, 2, prelabel FROM inv_pending_prep WHERE id=$1`, [r.id, Math.floor(r.qty / 2)]);
        }
        if (big.length) console.log(`[Inventory] Split ${big.length} large prep job(s) in half.`);
      });
    } catch (e) { console.error('[Inventory] splitting large prep jobs failed:', e.message); }
    // One-time: punches imported before the Arizona fix in mkTs were saved 7
    // hours early (server time zone UTC). Shift them once; the marker row in
    // inv_cache makes sure it never runs twice. Same transaction, so a crash
    // can't leave the marker without the shift.
    try {
      await withTx(async (db) => {
        const m = await db.query(`INSERT INTO inv_cache(cache_key, data) VALUES('timecards_az_fixed', '{}'::jsonb) ON CONFLICT (cache_key) DO NOTHING RETURNING cache_key`);
        if (!m.rows.length) return;
        const r = await db.query(`UPDATE inv_timecards SET clock_in = clock_in + interval '7 hours', clock_out = clock_out + interval '7 hours' WHERE source = 'homebase-csv'`);
        console.log(`[Inventory] Timecards moved to Arizona time: ${r.rowCount} punches.`);
      });
    } catch (e) { console.error('[Inventory] timecard time-zone fix failed:', e.message); }
    // Ship-from written exactly as in Seller Central's address book (company,
    // full name, "Suite B (BACK)"), in the hope Amazon links our API shipments
    // to that saved address and its equipment profile (box truck with tail
    // lift, no 53 ft trailer). Our pilot got a truck with no liftgate.
    // One-time: only an entry still without a company is rewritten.
    try {
      const ps = await pool.query("SELECT data FROM inv_cache WHERE cache_key='pack_settings'");
      const d = ps.rows[0] && ps.rows[0].data;
      if (d && Array.isArray(d.inboundAddresses)) {
        let changed = false;
        d.inboundAddresses = d.inboundAddresses.map(a => {
          if (a.company || !/5115\s+w(est)?\.?\s+bell/i.test(a.line1 || '')) return a;
          changed = true;
          return { ...a, company: 'Beauty is...(Urban Bliss Salon)', name: 'Elevate Commerce', line2: 'Suite B (BACK)' };
        });
        if (changed) { await pool.query("UPDATE inv_cache SET data=$1 WHERE cache_key='pack_settings'", [JSON.stringify(d)]); console.log('[Inventory] Ship-from matched to Seller Central.'); }
      }
    } catch (e) { console.error('[Inventory] ship-from match failed:', e.message); }
  } catch(e) { console.error('employee migration skipped:', e.message); }

  // ---- Hazmat flags (idempotent) ----
  // hazmat: true / false / NULL(unknown). hazmat_source records who decided —
  // a manual call by the owner always outranks Amazon's declaration.
  try {
    await pool.query(`
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS hazmat BOOLEAN;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS hazmat_source TEXT;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS hazmat_detail TEXT;
      -- Which capacity bucket a listing counts in (owner 11/5, the aerosol
      -- refusal): storage_type is the owner's own call ('standard' |
      -- 'hazmat' | 'aerosol'), storage_type_amz Amazon's words from the
      -- inventory planning report; lib/capacity.js kindOf picks.
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS storage_type TEXT;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS storage_type_amz TEXT;
    `);
    console.log('[Inventory] Hazmat columns ready.');
  } catch(e) { console.error('hazmat migration skipped:', e.message); }

  // ---- Package size per listing, for FBA capacity (lib/capacity.js) ----
  try {
    await pool.query(`
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS cuft NUMERIC;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS cuft_at TIMESTAMPTZ;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS cuft_error TEXT;
      -- when Amazon was last asked (found or not): the morning sync asks a
      -- listing with no size again only after a week (owner 11/8, "package
      -- sizes: 4 failed" alerted every morning for the same 4 listings)
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS cuft_checked_at TIMESTAMPTZ;
      -- listings at Amazon with no catalog row (owner 10/30: four of them sat
      -- under "no package size" for good, since the lookup only read the catalog)
      CREATE TABLE IF NOT EXISTS inv_asin_sizes (asin TEXT PRIMARY KEY, cuft NUMERIC, error TEXT,
        manual BOOLEAN NOT NULL DEFAULT false, at TIMESTAMPTZ DEFAULT now());
    `);
  } catch(e) { console.error('cuft migration skipped:', e.message); }

  // ---- Owner devices: "Remember me" keys and Face ID passkeys (owner 11/4) ----
  // Only a hash of each device key is kept; pw_fp ties it to the current
  // OWNER_PASSWORD, so changing the password in Railway signs every device out.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inv_owner_devices (
        id SERIAL PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, label TEXT, pw_fp TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT now(), last_used_at TIMESTAMPTZ, expires_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ);
      CREATE TABLE IF NOT EXISTS inv_owner_passkeys (
        id SERIAL PRIMARY KEY, cred_id TEXT UNIQUE NOT NULL, public_key TEXT NOT NULL, label TEXT, pw_fp TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT now(), last_used_at TIMESTAMPTZ);
    `);
  } catch(e) { console.error('owner devices migration skipped:', e.message); }

  // ---- 2D Production: per-product packing defaults, remembered so they're
  // entered once (unit weight from Amazon unless typed; case qty and case box
  // size typed once), and what each packed shipment pulled from Amazon. ----
  try {
    await pool.query(`
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS unit_weight_lb NUMERIC;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS unit_weight_src TEXT;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS case_qty INTEGER;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS case_len NUMERIC;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS case_wid NUMERIC;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS case_hgt NUMERIC;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS amz JSONB;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS amz_error TEXT;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS amz_at TIMESTAMPTZ;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS fc TEXT;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS ship_to JSONB;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS ship_from JSONB;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS dest_confirmed_at TIMESTAMPTZ;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS current_pallet INTEGER DEFAULT 1;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS pallets JSONB DEFAULT '{}';
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS amz_status TEXT;
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS amz_boxes JSONB;   -- Amazon's box plan (created from the app)
      -- Shipments created from the app (lib/inbound.js): one row per Amazon inbound plan.
      CREATE TABLE IF NOT EXISTS inv_inbound_plans (
        id SERIAL PRIMARY KEY,
        name TEXT,
        status TEXT NOT NULL DEFAULT 'new',   -- new, working, placement, cancelled, error
        step TEXT, error TEXT,
        plan_id TEXT,                          -- Amazon inboundPlanId
        items JSONB NOT NULL DEFAULT '[]',     -- [{asin,msku,fnsku,name,qty,perBox,len,wid,hgt,unitLb,exp}]
        prep_owner TEXT DEFAULT 'NONE',
        boxes JSONB, packing_option_id TEXT, packing_groups JSONB, placement JSONB,
        created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now()
      );
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS ship_from JSONB;          -- the ship-from picked for this plan (with its contact)
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS stage TEXT;              -- which job Retry reruns
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS stage_args JSONB;
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS placement_id TEXT;
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS ship_mode TEXT;        -- 'spd' = small parcel (UPS), else freight; picked on the plan page (owner 12/18)
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS shipments JSONB;         -- [{shipmentId, fc, boxes, units, pallets}]
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS freight JSONB;           -- {readyDate, stackable, quotes:{shipmentId:[..]}}
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS placement_confirmed_at TIMESTAMPTZ;
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS transport_confirmed_at TIMESTAMPTZ;
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS confirmed JSONB;
      ALTER TABLE inv_inbound_plans ADD COLUMN IF NOT EXISTS amz_warnings JSONB;   -- Amazon's WARNING problems on the plan (e.g. address not verified)
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS amz_prep_owner TEXT;    -- prep owner Amazon requires for this product (learned from a refused plan)
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS amz_label_owner TEXT;
      ALTER TABLE inv_products ADD COLUMN IF NOT EXISTS amz_needs_exp BOOLEAN;   -- Amazon requires an expiration date on inbound plans         -- what was bought: fee, freight, total, FBA IDs
      ALTER TABLE inv_pack_shipments ADD COLUMN IF NOT EXISTS amz_status_at TIMESTAMPTZ;
      ALTER TABLE inv_pack_boxes ADD COLUMN IF NOT EXISTS exp TEXT;
    `);
  } catch(e) { console.error('2D production migration skipped:', e.message); }

  // ---- Hazmat, keyed by ASIN (idempotent) ----
  // Originally stored on inv_products, which only holds the ~111 products we
  // actually carry. Products to Add is about the ~469 Keepa ASINs we DON'T
  // carry, so those could never hold a flag and every one fell into "unknown".
  // A standalone table lets any ASIN be tagged.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inv_hazmat (
        asin TEXT PRIMARY KEY,
        hazmat BOOLEAN,
        source TEXT,
        detail TEXT,
        updated_at TIMESTAMPTZ DEFAULT now()
      );
    `);
    // carry across anything already tagged on inv_products
    await pool.query(`
      INSERT INTO inv_hazmat(asin, hazmat, source, detail)
      SELECT asin, hazmat, COALESCE(hazmat_source,'manual'), hazmat_detail
      FROM inv_products WHERE hazmat IS NOT NULL
      ON CONFLICT (asin) DO NOTHING`);
    // When each ASIN was last asked, whatever the answer (unknown included),
    // so a re-run skips what was checked lately and a run cut off by a
    // restart picks up where it stopped.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inv_hazmat_checks (
        asin TEXT PRIMARY KEY,
        hazmat BOOLEAN,
        detail TEXT,
        error TEXT,
        checked_at TIMESTAMPTZ DEFAULT now()
      );
    `);
    console.log('[Inventory] Hazmat table ready.');
    // Gross sales per day (Pacific, like Amazon's app): ordered product sales
    // from the orders report, pending orders included at their price (est =
    // the part priced from the ASIN's average because Amazon hadn't yet).
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_sales_daily (
      day DATE PRIMARY KEY, units INTEGER NOT NULL DEFAULT 0, sales NUMERIC NOT NULL DEFAULT 0,
      est NUMERIC NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT now())`);
    // Orders per day (distinct order ids). NULL on days saved before this
    // was counted, so averages never divide by a missing count.
    await pool.query(`ALTER TABLE inv_sales_daily ADD COLUMN IF NOT EXISTS orders INTEGER`);
    // The same orders per listing per day, for the dashboard's "Top 10
    // sellers" by period (owner). Written with inv_sales_daily from the same
    // pull; a listing with no sales that day has no row.
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_sales_asin_daily (
      day DATE NOT NULL, asin TEXT NOT NULL, units INTEGER NOT NULL DEFAULT 0, sales NUMERIC NOT NULL DEFAULT 0,
      PRIMARY KEY (day, asin))`);
    // Customer returns (FBA returns report), one row per returned line.
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_returns (
      key TEXT PRIMARY KEY, day DATE NOT NULL, ts TIMESTAMPTZ, order_id TEXT, sku TEXT, asin TEXT,
      qty INTEGER NOT NULL DEFAULT 0, reason TEXT, disposition TEXT, status TEXT)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_returns_day ON inv_returns(day)`);
    // Refunds and Amazon fees per Pacific day from financial events (post
    // within hours; settlements lag two weeks). Every day in a pull is written.
    // Reimbursement finder (lib/claims.js): what Amazon already paid, each
    // shipment's shipped vs received per SKU as Amazon counts it, refunds per
    // order, and what the owner did about each claim.
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_reimbursements (
      key TEXT PRIMARY KEY, reimbursement_id TEXT, approved TIMESTAMPTZ, case_id TEXT, order_id TEXT, reason TEXT,
      sku TEXT, fnsku TEXT, asin TEXT, name TEXT, amount_per_unit NUMERIC, amount_total NUMERIC,
      qty_cash INTEGER, qty_inv INTEGER, qty_total INTEGER)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_inbound_recon (
      shipment_id TEXT NOT NULL, sku TEXT NOT NULL, shipped INTEGER NOT NULL DEFAULT 0, received INTEGER NOT NULL DEFAULT 0,
      closed BOOLEAN NOT NULL DEFAULT false, checked_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (shipment_id, sku))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_refund_orders (
      key TEXT PRIMARY KEY, order_id TEXT NOT NULL, sku TEXT, qty INTEGER NOT NULL DEFAULT 1, posted_at TIMESTAMPTZ, amount NUMERIC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_refund_orders_order ON inv_refund_orders(order_id)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_claims (
      key TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'open', case_id TEXT, note TEXT, updated_at TIMESTAMPTZ DEFAULT now())`);
    // the claim as it was when marked, so a paid one still shows once nothing is owed
    await pool.query(`ALTER TABLE inv_claims ADD COLUMN IF NOT EXISTS snap JSONB`);
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_fin_daily (
      day DATE PRIMARY KEY, refunds NUMERIC NOT NULL DEFAULT 0, refund_units INTEGER NOT NULL DEFAULT 0,
      fees NUMERIC NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT now())`);
    // The same events line by line, settlement-style (lib/finevents.js
    // eventLines), so the P&L fills what Amazon hasn't settled yet. Only the
    // last ~90 days are kept: once an order settles its lines stop counting.
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_fin_event_lines (
      id BIGSERIAL PRIMARY KEY, day DATE NOT NULL, posted TIMESTAMPTZ NOT NULL, kind TEXT NOT NULL, transaction_type TEXT,
      order_id TEXT, sku TEXT, asin TEXT, amount_type TEXT, amount_description TEXT, amount NUMERIC NOT NULL, quantity INTEGER NOT NULL DEFAULT 0)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_fin_event_lines_day ON inv_fin_event_lines(day)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_fin_event_lines_posted ON inv_fin_event_lines(posted)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_settle_order ON inv_settlement_lines(order_id)`);
  } catch(e) { console.error('hazmat table migration skipped:', e.message); }
  // FBM orders taken off warehouse stock (lib/fbm.js, applyFbmLine): one row
  // per order line, written in the same transaction as the deduction, so a
  // line comes off once however many pulls see it. fbm_since: the first order
  // date counted (owner 11/4: "go back one week"), set once.
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS inv_fbm_orders (
      order_id TEXT NOT NULL, sku TEXT NOT NULL DEFAULT '', asin TEXT NOT NULL DEFAULT '', qty INTEGER NOT NULL,
      ordered_at TIMESTAMPTZ, applied_at TIMESTAMPTZ DEFAULT now(), product_asin TEXT, taken JSONB, short INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (order_id, sku, asin))`);
    await pool.query(`INSERT INTO inv_cache(cache_key, data, updated_at) VALUES('fbm_since', $1, now()) ON CONFLICT (cache_key) DO NOTHING`,
      [JSON.stringify({ since: new Date(Date.now() - 7 * 86400000).toISOString() })]);
  } catch (e) { console.error('[FBM] table migration skipped:', e.message); }

  // ---- Cosmo-map verification columns (idempotent) ----
  // A mapping is only TRUSTED once a physical barcode scan has confirmed it.
  // Everything seeded or hand-picked starts unverified.
  try {
    await pool.query(`
      ALTER TABLE inv_cosmo_map ADD COLUMN IF NOT EXISTS verified BOOLEAN DEFAULT false;
      ALTER TABLE inv_cosmo_map ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
      ALTER TABLE inv_cosmo_map ADD COLUMN IF NOT EXISTS verified_upc TEXT;
      ALTER TABLE inv_cosmo_map ADD COLUMN IF NOT EXISTS source TEXT;
    `);
    console.log('[Inventory] Cosmo-map verification columns ready.');
  } catch(e) { console.error('cosmo verification migration skipped:', e.message); }

  // The owner's rack layout (Admin → Item Locations), if one was saved.
  try {
    const rl = await pool.query("SELECT data FROM inv_cache WHERE cache_key='rack_layout'");
    if (rl.rows.length && rl.rows[0].data) console.log('[Inventory] rack layout:', JSON.stringify(setRackLayout(rl.rows[0].data)));
  } catch (e) { console.error('[Inventory] rack layout load failed (using default):', e.message); }
  try { await trackLocationUsage(); } catch (e) { console.error('[Locations] usage tracking failed:', e.message); }
  console.log('[Inventory] DB ready.');
}

// ---- Auth middleware ----

// Warehouse gate. Honors AUTH_DISABLED.
function auth(req, res, next) {
  if (AUTH_DISABLED) return next();
  if (safeEq(req.headers['x-app-password'], APP_PASSWORD)) return next();
  return res.status(401).json({ error: 'unauthorized' });
}

// Owner/admin gate. Does NOT honor AUTH_DISABLED, and deliberately does NOT
// accept the app password — warehouse staff hold APP_PASSWORD and must not
// see velocity, margin, or inventory value.
function ownerAuth(req, res, next) {
  const h = req.headers['x-owner-password'];
  if (safeEq(h, OWNER_PASSWORD)) return next();
  // A remembered device or a Face ID unlock sends its own key in the same
  // header ("ot_…"); it is checked against the hashes kept for live devices.
  const deny = () => res.status(403).json({ error: 'owner access required' });
  if (typeof h === 'string' && h.startsWith('ot_')) {
    // Right after a restart the device list may still be loading: wait for it
    // rather than refuse, or every phone would be signed out by a deploy.
    if (ownerKeysLoaded) return ownerKeyValid(h) ? next() : deny();
    return ownerKeysReady.then(() => (ownerKeyValid(h) ? next() : deny()), deny);
  }
  return deny();
}

// ============================================================
// OWNER DEVICES (owner 11/4: "remember me … so I don't have to fill it in
// every time, and maybe Face ID"). The Admin password used to live only in
// the tab's session, so a home-screen app asked for it on every open.
//  - Remember me: after a password unlock the server issues this device a
//    random key (180 days); the device keeps the key, never the password.
//  - Face ID: a passkey (WebAuthn) made on the phone; each unlock signs a
//    fresh challenge with it, the server checks the signature with the public
//    key it kept, and issues a key for 12 hours.
// Keys are stored hashed and bound to the current OWNER_PASSWORD (pw_fp):
// changing the password signs out every device and retires every passkey.
// ============================================================
const ownerFp = () => crypto.createHash('sha256').update('elevate-owner:' + (OWNER_PASSWORD || '')).digest('hex');
const keyHash = k => crypto.createHash('sha256').update(String(k)).digest('hex');
let ownerKeys = new Map();          // token_hash → { id, exp }
let ownerKeysLoaded = false, ownerKeysDone;
const ownerKeysReady = new Promise(r => { ownerKeysDone = r; setTimeout(r, 30000); });
async function loadOwnerKeys() {
  try {
    const r = await pool.query('SELECT id, token_hash, expires_at FROM inv_owner_devices WHERE revoked_at IS NULL AND expires_at > now() AND pw_fp=$1', [ownerFp()]);
    ownerKeys = new Map(r.rows.map(x => [x.token_hash, { id: x.id, exp: new Date(x.expires_at).getTime() }]));
    ownerKeysLoaded = true;
  } catch (e) { console.error('[Owner] device keys:', e.message); }
  ownerKeysDone();
}
function ownerKeyValid(k) {
  if (!OWNER_PASSWORD) return false;
  const row = ownerKeys.get(keyHash(k));
  if (!row || row.exp < Date.now()) return false;
  if (!row.seen || Date.now() - row.seen > 3600000) {   // last used, at most hourly
    row.seen = Date.now();
    pool.query('UPDATE inv_owner_devices SET last_used_at=now() WHERE id=$1', [row.id]).catch(() => {});
  }
  return true;
}
async function issueOwnerKey(kind, label, days) {
  const key = 'ot_' + crypto.randomBytes(32).toString('hex');
  const exp = new Date(Date.now() + days * 86400000);
  const r = await pool.query('INSERT INTO inv_owner_devices(token_hash, kind, label, pw_fp, expires_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [keyHash(key), kind, String(label || '').slice(0, 80) || null, ownerFp(), exp]);
  ownerKeys.set(keyHash(key), { id: r.rows[0].id, exp: exp.getTime() });
  return { key, expires: exp.toISOString() };
}
const ownerLabel = req => String((req.body && req.body.label) || req.headers['user-agent'] || '').slice(0, 80);
// Remember this device (called right after a password unlock).
app.post('/api/owner-device/remember', ownerAuth, async (req, res) => {
  if (!safeEq(req.headers['x-owner-password'], OWNER_PASSWORD)) return res.status(403).json({ ok: false, error: 'Unlock with the password first.' });
  res.json({ ok: true, ...(await issueOwnerKey('remember', ownerLabel(req), 180)) });
});
// Is this device's key still good (page load)? 403 from ownerAuth if not.
app.get('/api/owner-device/check', ownerAuth, (req, res) => res.json({ ok: true }));
// Lock on this device: its key stops working.
app.post('/api/owner-device/forget', async (req, res) => {
  const k = req.headers['x-owner-password'];
  if (typeof k === 'string' && k.startsWith('ot_')) {
    await pool.query('UPDATE inv_owner_devices SET revoked_at=now() WHERE token_hash=$1', [keyHash(k)]);
    ownerKeys.delete(keyHash(k));
  }
  res.json({ ok: true });
});

// ---- Face ID (passkeys) ----
const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const pkChallenges = new Map();     // challenge → { purpose, exp }
function newChallenge(purpose) {
  const c = b64u(crypto.randomBytes(32));
  pkChallenges.set(c, { purpose, exp: Date.now() + 5 * 60000 });
  for (const [k, v] of pkChallenges) if (v.exp < Date.now()) pkChallenges.delete(k);
  return c;
}
// The site's name for passkeys is the host the app is opened on.
const rpIdOf = req => req.hostname;
function checkClientData(req, clientDataB64, type, purpose) {
  let cd; try { cd = JSON.parse(unb64u(clientDataB64).toString('utf8')); } catch (e) { return 'unreadable answer from the phone'; }
  if (cd.type !== type) return 'wrong kind of answer';
  const ch = pkChallenges.get(cd.challenge);
  if (!ch || ch.purpose !== purpose || ch.exp < Date.now()) return 'that request expired — try again';
  pkChallenges.delete(cd.challenge);
  let o; try { o = new URL(cd.origin); } catch (e) { return 'bad origin'; }
  if (o.hostname !== rpIdOf(req) || !(o.protocol === 'https:' || o.hostname === 'localhost')) return 'answer is for another site';
  return null;
}
app.post('/api/owner-passkey/register-options', ownerAuth, async (req, res) => {
  const have = (await pool.query('SELECT cred_id FROM inv_owner_passkeys WHERE pw_fp=$1', [ownerFp()])).rows.map(r => r.cred_id);
  res.json({ ok: true, challenge: newChallenge('register'), rp: { id: rpIdOf(req), name: 'Elevate Inventory' },
    user: { id: b64u(Buffer.from('elevate-owner')), name: 'owner', displayName: 'Elevate owner' }, exclude: have });
});
app.post('/api/owner-passkey/register', ownerAuth, async (req, res) => {
  const b = req.body || {};
  const why = checkClientData(req, b.clientDataJSON, 'webauthn.create', 'register');
  if (why) return res.status(400).json({ ok: false, error: why });
  if (!b.id || !b.publicKey || Number(b.alg) !== -7) return res.status(400).json({ ok: false, error: 'This device made a kind of key the app can\'t check (needs Face ID / Touch ID / a fingerprint).' });
  try { crypto.createPublicKey({ key: unb64u(b.publicKey), format: 'der', type: 'spki' }); }
  catch (e) { return res.status(400).json({ ok: false, error: 'The key from this device could not be read.' }); }
  await pool.query(`INSERT INTO inv_owner_passkeys(cred_id, public_key, label, pw_fp) VALUES($1,$2,$3,$4)
    ON CONFLICT (cred_id) DO UPDATE SET public_key=$2, label=$3, pw_fp=$4`, [String(b.id), String(b.publicKey), ownerLabel(req), ownerFp()]);
  res.json({ ok: true });
});
app.post('/api/owner-passkey/login-options', loginLimiter, async (req, res) => {
  const ids = (await pool.query('SELECT cred_id FROM inv_owner_passkeys WHERE pw_fp=$1', [ownerFp()])).rows.map(r => r.cred_id);
  if (!ids.length) return res.status(404).json({ ok: false, error: 'Face ID isn\'t set up — unlock with the password, then tap "Set up Face ID".' });
  res.json({ ok: true, challenge: newChallenge('login'), rpId: rpIdOf(req), allow: ids });
});
app.post('/api/owner-passkey/login', loginLimiter, async (req, res) => {
  const b = req.body || {};
  const fail = (msg) => { noteLoginFail(req); return res.status(401).json({ ok: false, error: msg }); };
  if (!OWNER_PASSWORD) return fail('The owner password isn\'t set on the server.');
  const why = checkClientData(req, b.clientDataJSON, 'webauthn.get', 'login');
  if (why) return fail(why);
  const pk = (await pool.query('SELECT id, public_key FROM inv_owner_passkeys WHERE cred_id=$1 AND pw_fp=$2', [String(b.id || ''), ownerFp()])).rows[0];
  if (!pk) return fail('This Face ID key isn\'t on file any more — unlock with the password and set it up again.');
  const auth = unb64u(b.authenticatorData);
  if (auth.length < 37) return fail('unreadable answer from the phone');
  const rpHash = crypto.createHash('sha256').update(rpIdOf(req)).digest();
  if (!auth.subarray(0, 32).equals(rpHash)) return fail('answer is for another site');
  const flags = auth[32];
  if (!(flags & 0x01) || !(flags & 0x04)) return fail('Face ID didn\'t confirm it was you');   // user present + verified
  const signed = Buffer.concat([auth, crypto.createHash('sha256').update(unb64u(b.clientDataJSON)).digest()]);
  let ok = false;
  try { ok = crypto.verify('sha256', signed, { key: unb64u(pk.public_key), format: 'der', type: 'spki' }, unb64u(b.signature)); } catch (e) { ok = false; }
  if (!ok) return fail('Face ID check failed');
  clearLoginFails(req);
  await pool.query('UPDATE inv_owner_passkeys SET last_used_at=now() WHERE id=$1', [pk.id]);
  res.json({ ok: true, ...(await issueOwnerKey('faceid', ownerLabel(req), 0.5)) });
});

app.post('/api/owner-login', loginLimiter, (req, res) => {
  const pw = req.body && req.body.password;
  if (safeEq(pw, OWNER_PASSWORD)) { clearLoginFails(req); return res.json({ ok: true }); }
  noteLoginFail(req);
  return res.status(401).json({ ok: false });
});

// ---- API ROUTES ----

// login check
app.post('/api/login', loginLimiter, (req, res) => {
  if (AUTH_DISABLED) return res.json({ ok: true, disabled: true });
  const pw = req.body && req.body.password;
  if (safeEq(pw, APP_PASSWORD)) { clearLoginFails(req); return res.json({ ok: true }); }
  noteLoginFail(req);
  return res.status(401).json({ ok: false });
});

// Tell the UI whether the warehouse gate is off (so it can skip the login screen)
app.get('/api/auth-status', (req, res) => {
  res.json({ disabled: AUTH_DISABLED });
});

// find product by scanned code (UPC, ASIN, or SKU)
app.get('/api/find/:code', auth, async (req, res) => {
  const raw = req.params.code.trim();
  const norm = normCode(raw);
  // 1) check the multi-UPC table (a product can have many barcodes)
  let { rows } = await pool.query(
    `SELECT p.asin, p.sku, p.name, p.upc, s.onhand, s.transit
     FROM inv_upcs u JOIN inv_products p ON p.asin = u.asin
     LEFT JOIN inv_stock s ON s.asin = p.asin
     WHERE u.upc_norm = $1 LIMIT 1`, [norm]);
  if (rows.length) return res.json({ found: true, product: rows[0], scanned: raw });
  // 2) fall back to ASIN / SKU / FNSKU direct match
  ({ rows } = await pool.query(
    `SELECT p.asin, p.sku, p.name, p.upc, p.fnsku, s.onhand, s.transit
     FROM inv_products p LEFT JOIN inv_stock s ON s.asin = p.asin
     WHERE UPPER(p.asin) = UPPER($1) OR UPPER(p.sku) = UPPER($1) OR UPPER(p.fnsku) = UPPER($1) LIMIT 1`, [raw]));
  if (rows.length) return res.json({ found: true, product: rows[0], scanned: raw });
  res.json({ found: false, scanned: raw });
});

// full product list (for the "which product?" picker + on-hand view)
// Bottles per case for one product (default 12 when never set).
app.post('/api/products/:asin/case-qty', auth, async (req, res) => {
  const n = parseInt(req.body && req.body.caseQty, 10);
  if (!(n >= 1 && n <= 500)) return res.status(400).json({ ok: false, error: 'Bottles per case must be 1–500.' });
  const r = await pool.query('UPDATE inv_products SET case_qty=$2 WHERE asin=$1', [req.params.asin, n]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: 'Product not found' });
  res.json({ ok: true, caseQty: n });
});

// Search everything (the ⌘K box). Warehouse login: products (name, ASIN,
// SKU, FNSKU, a scanned barcode), FBA shipments, app-made shipment plans and
// Cosmoprof invoices (order #, item #, description). Nothing about money:
// on-hand counts and locations only, like the On Hand screen.
app.get('/api/search', auth, async (req, res) => {
  const t = search.terms(req.query.q);
  if (t.raw.length < 2) return res.json({ ok: true, products: [], shipments: [], plans: [], invoices: [] });
  const upc = normCode(t.raw);
  const words = t.words.length ? t.words : [t.any];
  const [prods, ships, packs, plans, invs] = await Promise.all([
    pool.query(
      `SELECT p.asin, p.name, p.sku, p.fnsku, p.upc_norm, p.location, p.image, COALESCE(s.onhand,0)::int AS onhand
       FROM inv_products p LEFT JOIN inv_stock s ON s.asin = p.asin
       WHERE upper(p.asin) = $1 OR upper(p.fnsku) = $1 OR upper(p.sku) = $1 OR ($2 <> '' AND p.upc_norm = $2)
          OR p.asin ILIKE $3 OR p.sku ILIKE $3 OR p.fnsku ILIKE $3 OR p.name ILIKE ALL($4::text[])
       -- a broad word ("tea tree") matches most of the catalog: keep the ones on the shelf
       ORDER BY (upper(p.asin) = $1 OR upper(p.fnsku) = $1 OR upper(p.sku) = $1) DESC, COALESCE(s.onhand,0) > 0 DESC, length(p.name)
       LIMIT 80`, [t.upper, upc || '', t.any, words]),
    pool.query(
      `SELECT shipment_id, shipment_name AS name, status, created_at FROM inv_shipments
       WHERE shipment_id ILIKE $1 OR shipment_name ILIKE $1 ORDER BY created_at DESC LIMIT 6`, [t.any]),
    pool.query(
      `SELECT shipment_id, name, status, created_at FROM inv_pack_shipments
       WHERE shipment_id ILIKE $1 OR name ILIKE $1 ORDER BY created_at DESC LIMIT 6`, [t.any]),
    pool.query(
      `SELECT id, name, status, created_at FROM inv_inbound_plans
       WHERE status <> 'cancelled' AND name ILIKE $1 ORDER BY created_at DESC LIMIT 4`, [t.any]).catch(() => ({ rows: [] })),
    pool.query(
      `SELECT i.order_number, i.invoice_date, i.status, i.created_at FROM inv_invoices i
       WHERE i.order_number ILIKE $1 OR EXISTS (SELECT 1 FROM inv_invoice_items it WHERE it.order_number = i.order_number
             AND (it.cosmo_num = $2 OR it.description ILIKE ALL($3::text[])))
       ORDER BY i.created_at DESC LIMIT 5`, [t.any, t.raw, words]),
  ]);
  const products = prods.rows
    .map(p => ({ p, r: search.rankProduct(p, t.raw, upc) }))
    .filter(x => x.r > 0).sort((a, b) => b.r - a.r).slice(0, 8)
    .map(({ p }) => ({ asin: p.asin, name: p.name, sku: p.sku, fnsku: p.fnsku, location: p.location, image: p.image, onhand: p.onhand }));
  // One row per shipment: the packing record (Shipment Production) wins.
  const seen = new Set(), shipments = [];
  packs.rows.forEach(r => { seen.add(r.shipment_id); shipments.push({ id: r.shipment_id, name: r.name, status: r.status, pack: true, created_at: r.created_at }); });
  ships.rows.forEach(r => { if (!seen.has(r.shipment_id)) shipments.push({ id: r.shipment_id, name: r.name, status: r.status, pack: false, created_at: r.created_at }); });
  shipments.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  res.json({ ok: true, products, shipments: shipments.slice(0, 6), plans: plans.rows, invoices: invs.rows });
});

// App status (Admin → App status): every background job and connection in
// one place, green / amber / red (lib/health.js). Owner only.
app.get('/api/status', ownerAuth, async (req, res) => {
  const t0 = Date.now();
  let db = { ok: false };
  try {
    const r = await pool.query('SELECT pg_database_size(current_database()) AS b');
    db = { ok: true, ms: Date.now() - t0, mb: Math.round(Number(r.rows[0].b) / 1048576) };
  } catch (e) { db = { ok: false, error: e.message }; }
  const cache = {};
  try {
    const r = await pool.query(`SELECT cache_key, data, updated_at FROM inv_cache WHERE cache_key = ANY($1)`,
      [['amazon_sync_last', 'daily_sync_last', 'daily_sync_day', 'backup_last', 'shipments_checked']]);
    r.rows.forEach(x => { cache[x.cache_key] = x; });
  } catch (e) {}
  let autoRun = null, autoEnabled = null;
  try {
    autoRun = (await pool.query('SELECT trigger, started_at, finished_at, ok, steps FROM fin_auto_runs ORDER BY id DESC LIMIT 1')).rows[0] || null;
    const s = (await pool.query("SELECT value FROM fin_settings WHERE key='auto_enabled'")).rows[0];
    autoEnabled = s ? s.value !== 'false' : true;
  } catch (e) {}
  const now = Date.now();
  const errors24h = recentErrors.filter(e => now - e.at < 86400000).length;
  const ch = alertChannels();
  const out = health.checks({
    now, build: BUILD_ID, uptimeMs: process.uptime() * 1000, db,
    amazonCreds: !!((process.env.AMAZON_REFRESH_TOKEN_FM || process.env.AMAZON_REFRESH_TOKEN) && (process.env.AMAZON_CLIENT_ID_FM || process.env.AMAZON_CLIENT_ID)),
    amazonSyncLast: cache.amazon_sync_last ? cache.amazon_sync_last.data : null,
    lastDailySync: cache.daily_sync_last ? cache.daily_sync_last.data : null,
    amazonSyncRunning: amazonSync.running, amazonSyncTrigger: amazonSync.trigger,
    dailySyncDay: cache.daily_sync_day ? cache.daily_sync_day.data : null,
    checkinsAt: cache.shipments_checked ? cache.shipments_checked.updated_at : null,
    autoRun, autoEnabled,
    smtp: !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
    backupLast: cache.backup_last ? cache.backup_last.data : null,
    alerts: { ntfy: !!ch.ntfy, email: !!ch.email }, errors24h,
  });
  res.json({ ok: true, ...out, at: new Date(now).toISOString(), errors: recentErrors.slice(-20).reverse() });
});
// Proves the phone / email alerts reach the owner.
app.post('/api/status/test-alert', ownerAuth, async (req, res) => {
  const ch = alertChannels();
  if (!ch.ntfy && !ch.email) return res.json({ ok: false, error: 'No alert channel set: add NTFY_TOPIC and/or ALERT_EMAIL_TO in Railway.' });
  const r = await sendAlert('Elevate Inventory: test alert', 'If you can read this, alerts reach you. Sent from Admin → App status.', { tags: 'white_check_mark' });
  res.json({ ok: true, result: r });
});

app.get('/api/products', auth, async (req, res) => {
  // "prepped" here = units of THIS asin committed to prep, counting:
  //  - direct prepped of this asin (singles), PLUS
  //  - prepped bundles that consume this asin as a component
  const { rows } = await pool.query(
    `SELECT p.asin, p.sku, p.name, p.upc, p.fnsku, p.image, p.location, p.hazmat, p.hazmat_source, p.case_qty, s.onhand, s.transit,
      (
        COALESCE((SELECT qty FROM inv_prepped WHERE asin=p.asin),0)
        + COALESCE((SELECT SUM(pr.qty * b.qty) FROM inv_prepped pr JOIN inv_bundles b ON b.bundle_asin=pr.asin WHERE b.component_asin=p.asin),0)
      )::int AS prepped,
      (
        COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=p.asin AND is_duo=false),0)
        + COALESCE((SELECT SUM(pp.qty * b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=p.asin),0)
      )::int AS pending_prep,
      -- The same two numbers split by how the bottles are going out: as this
      -- single, or inside duos (owner: "did I add it as a duo or a single?").
      COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=p.asin AND is_duo=false),0)::int AS pending_single,
      COALESCE((SELECT SUM(pp.qty * b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=p.asin),0)::int AS pending_duo,
      COALESCE((SELECT qty FROM inv_prepped WHERE asin=p.asin),0)::int AS prepped_single,
      -- On a duo's own row: duos waiting for prep, counted as duos (FBA
      -- Inventory lists each duo once instead of as two loose bottles).
      COALESCE((SELECT SUM(pp.qty) FROM inv_pending_prep pp WHERE pp.asin=p.asin AND EXISTS(SELECT 1 FROM inv_bundles b WHERE b.bundle_asin=p.asin)),0)::int AS pending_as_duo,
      COALESCE((SELECT SUM(pr.qty * b.qty) FROM inv_prepped pr JOIN inv_bundles b ON b.bundle_asin=pr.asin WHERE b.component_asin=p.asin),0)::int AS prepped_duo,
      EXISTS(SELECT 1 FROM inv_bundles WHERE component_asin=p.asin) AS is_component,
      EXISTS(SELECT 1 FROM inv_bundles WHERE bundle_asin=p.asin) AS is_bundle,
      -- packs (owner 12/1): a bundle of ONE item × n. pack_of on the pack's own
      -- row (On Hand shows it on its single's card, not a card of its own);
      -- packs on the single: each pack listing made from it, for its card and
      -- the Prep window's "PACK OF 2" choice.
      (SELECT MAX(b.qty)::int FROM inv_bundles b WHERE b.bundle_asin=p.asin HAVING COUNT(*) = 1) AS pack_of,
      COALESCE(p.is_part,false) AS is_part,
      COALESCE(p.hidden_onhand,false) AS hidden_onhand,
      COALESCE(p.pack_cards,false) AS pack_cards,
      p.variant, p.variant_amz,
      (SELECT json_agg(json_build_object('bundle_asin', b.bundle_asin, 'qty', b.qty, 'name', bp.name, 'fnsku', bp.fnsku, 'image', bp.image) ORDER BY b.qty)
         FROM inv_bundles b LEFT JOIN inv_products bp ON bp.asin=b.bundle_asin
        WHERE b.component_asin=p.asin AND (SELECT COUNT(*) FROM inv_bundles c WHERE c.bundle_asin=b.bundle_asin) = 1) AS packs,
      (SELECT json_agg(json_build_object('at', x.created_at, 'delta', x.delta) ORDER BY x.id) FROM inv_shrink x WHERE x.asin=p.asin) AS shrink
     FROM inv_products p LEFT JOIN inv_stock s ON s.asin = p.asin
     ORDER BY p.name`);

  // For each component, find its PARTNER components (the other items in the same duos) + their on-hand
  const partnerRows = await pool.query(`
    SELECT b1.component_asin AS asin,
           b1.bundle_asin AS bundle_asin,
           b2.component_asin AS partner_asin,
           p2.name AS partner_name,
           GREATEST(0,
             COALESCE(s2.onhand,0)
             - (
                 COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=b2.component_asin AND is_duo=false),0)
               + COALESCE((SELECT SUM(pp.qty*bb.qty) FROM inv_pending_prep pp JOIN inv_bundles bb ON bb.bundle_asin=pp.asin WHERE bb.component_asin=b2.component_asin),0)
               )
             - (
                 COALESCE((SELECT qty FROM inv_prepped WHERE asin=b2.component_asin),0)
               + COALESCE((SELECT SUM(pr.qty*bc.qty) FROM inv_prepped pr JOIN inv_bundles bc ON bc.bundle_asin=pr.asin WHERE bc.component_asin=b2.component_asin),0)
               )
           )::int AS partner_onhand
    FROM inv_bundles b1
    JOIN inv_bundles b2 ON b1.bundle_asin = b2.bundle_asin AND b1.component_asin <> b2.component_asin
    JOIN inv_products p2 ON p2.asin = b2.component_asin
    LEFT JOIN inv_stock s2 ON s2.asin = b2.component_asin
  `);
  const partnersByAsin = {};
  for (const r of partnerRows.rows) {
    if (!partnersByAsin[r.asin]) partnersByAsin[r.asin] = [];
    // dedupe by partner+bundle combo
    if (!partnersByAsin[r.asin].some(x=>x.asin===r.partner_asin && x.bundle_asin===r.bundle_asin)) {
      partnersByAsin[r.asin].push({ asin: r.partner_asin, name: r.partner_name, onhand: r.partner_onhand, bundle_asin: r.bundle_asin });
    }
  }
  // layer in the last FBA inventory pull (what's already at Amazon)
  let fbaByAsin = {}, fbaAsOf = null;
  try {
    const fc = await pool.query("SELECT data, updated_at FROM inv_cache WHERE cache_key='fba_inventory'");
    if (fc.rows.length) {
      fbaAsOf = fc.rows[0].updated_at;
      for (const f of (fc.rows[0].data||[])) {
        fbaByAsin[f.asin] = {
          fulfillable: f.fba_fulfillable||0,
          inbound: f.fba_inbound||0,
          total: f.fba_total||0,
          onhand: f.fba_onhand != null ? f.fba_onhand : (f.fba_fulfillable||0),
          shipments: f.fba_inbound_shipments || []
        };
      }
    }
  } catch(e) {}

  // Amazon's per-SKU figures, for products whose SKU Amazon files under a
  // different ASIN than ours (see pullFbaInventory).
  let fbaSku = {};
  try {
    const fs2 = await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_by_sku'");
    if (fs2.rows.length) fbaSku = (fs2.rows[0].data && fs2.rows[0].data.bySku) || {};
  } catch(e) {}
  const catalogAsins = new Set(rows.map(r => r.asin));

  // layer in cached Keepa market data (sales rank + monthly sold) for prioritization
  let mByAsin = {};
  try {
    const mkt = await pool.query("SELECT data FROM inv_cache WHERE cache_key='market_data'");
    if (mkt.rows.length) for (const m of (mkt.rows[0].data||[])) mByAsin[m.asin] = m;
  } catch(e) {}

  const out = rows.map(p => {
    const m = mByAsin[p.asin] || {};
    let f = fbaByAsin[p.asin] || {};
    const viaSku = p.sku && fbaSku[p.sku];
    let fbaAsinNote = null;
    if (viaSku && viaSku.asin && viaSku.asin !== p.asin && !catalogAsins.has(viaSku.asin)
        && !(f.total || f.fulfillable || f.inbound)) {
      f = { fulfillable: viaSku.fulfillable, inbound: viaSku.inbound, total: viaSku.total, onhand: viaSku.onHand, shipments: [] };
      fbaAsinNote = viaSku.asin;
    }
    return {
      ...p,
      // Amazon's side, from the last FBA inventory pull. These were computed
      // but never sent, so every On Hand card read "0 AT FBA".
      fba_fulfillable: f.fulfillable || 0,
      fba_inbound: f.inbound || 0,
      fba_total: f.total || 0,
      fba_inbound_shipments: f.shipments || [],
      fba_onhand: f.onhand || 0,
      fba_amazon_asin: fbaAsinNote,   // set when Amazon files our SKU under another ASIN
      fba_as_of: fbaAsOf,
      partners: partnersByAsin[p.asin] || [],
      packs: p.packs || [],
      salesRank: m.salesRank != null ? m.salesRank : null,
      monthlySold: m.monthlySold != null ? m.monthlySold : null,
      buyBoxPrice: m.buyBoxPrice != null ? m.buyBoxPrice : null,
      sellers: m.offerCount != null ? m.offerCount : null,
      pickPackFee: m.pickPackFee != null ? m.pickPackFee : null,
      referralPct: m.referralPct != null ? m.referralPct : null,
    };
  });
  // On the way from here, split like the "At Amazon by listing" table:
  // bottles shipped as singles vs inside duos (owner: duos mustn't blur the
  // single count). Shipments made in Shipment Production are split from their
  // boxes; others from shipped_as (recorded from now on); older lines that
  // can't be split stay "other".
  try {
    const split = await transitSplit();
    for (const o of out) if (split[o.asin]) o.transit_split = split[o.asin];
  } catch (e) { console.error('[Products] transit split:', e.message); }
  res.json(out);
});
async function transitSplit() {
  const rows = (await pool.query(`SELECT si.shipment_id, si.asin, si.qty, si.shipped_as
    FROM inv_shipment_items si JOIN inv_shipments s ON s.shipment_id = si.shipment_id
    WHERE s.status = 'in_transit' AND si.qty > 0`)).rows;
  if (!rows.length) return {};
  const ids = [...new Set(rows.map(r => r.shipment_id))];
  const boxes = (await pool.query(`SELECT shipment_id, items FROM inv_pack_boxes
    WHERE shipment_id = ANY($1) AND status = 'closed' AND jsonb_array_length(items) > 0`, [ids])).rows;
  const bundles = (await pool.query('SELECT bundle_asin, component_asin, COALESCE(qty,1) AS qty FROM inv_bundles')).rows;
  const comps = {}; for (const b of bundles) (comps[b.bundle_asin] = comps[b.bundle_asin] || []).push(b);
  const out = {};
  const add = (asin, kind, n) => { const x = out[asin] = out[asin] || { single: 0, duo: 0, other: 0 }; x[kind] += n; };
  // asDuo, on the duo's own key: how many DUOS are on the way (FBA Inventory
  // shows each duo as one unit on its own row).
  const asDuo = (duo, n) => { const x = out[duo] = out[duo] || { single: 0, duo: 0, other: 0 }; x.asDuo = (x.asDuo || 0) + n; };
  const duoBottles = {};
  const fromBoxes = new Set(boxes.map(b => b.shipment_id));
  for (const b of boxes) for (const i of b.items) {
    const q = Number(i.qty) || 0;
    if (comps[i.asin]) { for (const c of comps[i.asin]) add(c.component_asin, 'duo', q * c.qty); asDuo(i.asin, q); }
    else add(i.asin, 'single', q);
  }
  for (const r of rows) {
    if (fromBoxes.has(r.shipment_id)) continue;
    add(r.asin, !r.shipped_as ? 'other' : r.shipped_as === r.asin ? 'single' : 'duo', r.qty);
    if (r.shipped_as && r.shipped_as !== r.asin && comps[r.shipped_as]) duoBottles[r.shipped_as] = (duoBottles[r.shipped_as] || 0) + r.qty;
  }
  // bottle lines → duos: a duo is one of each component (× its qty)
  for (const d in duoBottles) {
    const per = comps[d].reduce((t, c) => t + (c.qty || 1), 0);
    if (per) asDuo(d, Math.floor(duoBottles[d] / per));
  }
  return out;
}

// assign a UPC to a product (learn-as-you-scan)
app.post('/api/assign-upc', auth, async (req, res) => {
  const { asin, upc } = req.body;
  const raw = (upc||'').trim();
  const norm = normCode(raw);
  // add to the multi-UPC table (a product can have several barcodes)
  await pool.query('INSERT INTO inv_upcs(upc_norm, upc_raw, asin) VALUES($1,$2,$3) ON CONFLICT (upc_norm) DO UPDATE SET asin=$3, upc_raw=$2', [norm, raw, asin]);
  // also keep the primary upc field populated (first/most-recent) for display
  await pool.query('UPDATE inv_products SET upc=COALESCE(NULLIF(upc,\'\'),$1), upc_norm=COALESCE(NULLIF(upc_norm,\'\'),$2) WHERE asin=$3', [raw, norm, asin]);
  res.json({ ok: true });
});

// receive stock in
app.post('/api/receive', auth, async (req, res) => {
  const { asin, qty } = req.body;
  const q = parseInt(qty);
  if (!asin || badQty(q)) return res.status(400).json({ ok: false, error: `Scan a product and enter a quantity from 1 to ${MAX_QTY}.` });
  const name = await withTx(async (db) => {
    const p = await db.query('SELECT name FROM inv_products WHERE asin=$1', [asin]);
    if (!p.rows.length) return null;
    await db.query('INSERT INTO inv_stock(asin, onhand) VALUES($1,$2) ON CONFLICT (asin) DO UPDATE SET onhand = inv_stock.onhand + $2', [asin, q]);
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty) VALUES($1,$2,$3,$4)', ['in', asin, p.rows[0].name || '', q]);
    const undoId = await recordUndo(db, 'receive', `Received ${q} × ${(p.rows[0].name || asin).slice(0, 40)}`, [{ t: 'stock', asin, onhand: -q }]);
    return { name: p.rows[0].name || '', undoId };
  });
  if (name === null) return res.status(404).json({ ok: false, error: 'Unknown product ' + asin });
  res.json({ ok: true, asin, qty: q, undoId: name.undoId });
});

// ship out (single)
app.post('/api/ship', auth, async (req, res) => {
  const { asin, qty } = req.body;
  const q = parseInt(qty);
  if (!asin || badQty(q)) return res.status(400).json({ ok: false, error: `Scan a product and enter a quantity from 1 to ${MAX_QTY}.` });
  const name = await withTx(async (db) => {
    const p = await db.query('SELECT name FROM inv_products WHERE asin=$1', [asin]);
    if (!p.rows.length) return null;
    await db.query('INSERT INTO inv_stock(asin, onhand, transit) VALUES($1, -($2::int), $2::int) ON CONFLICT (asin) DO UPDATE SET onhand = inv_stock.onhand - $2::int, transit = inv_stock.transit + $2::int', [asin, q]);
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty) VALUES($1,$2,$3,$4)', ['out', asin, p.rows[0].name || '', q]);
    const undoId = await recordUndo(db, 'ship', `Shipped ${q} × ${(p.rows[0].name || asin).slice(0, 40)}`, [{ t: 'stock', asin, onhand: q, transit: -q }]);
    return { name: p.rows[0].name || '', undoId };
  });
  if (name === null) return res.status(404).json({ ok: false, error: 'Unknown product ' + asin });
  res.json({ ok: true, asin, qty: q, undoId: name.undoId });
});

// bulk ship (paste pack slip) — requires a shipment ID; tags units to it
app.post('/api/bulk-ship', auth, async (req, res) => {
  const items = req.body.items || [];
  const shipmentId = (req.body.shipmentId || '').trim();
  const shipmentName = (req.body.shipmentName || '').trim();
  const allowAppend = !!req.body.allowAppend;
  if (!shipmentId) return res.status(400).json({ error: 'Shipment ID required' });
  for (const it of items) {
    const q = parseInt(it.qty);
    if (q > MAX_QTY) return res.status(400).json({ ok: false, error: `${it.code}: quantity ${q} is too large (max ${MAX_QTY}).` });
  }

  const out = await withTx(async (db) => {
    const already = await lockShipment(db, shipmentId, shipmentName);
    if (already > 0 && !allowAppend) {
      return { status: 409, body: { ok: false, error: 'shipment_exists', units: already,
        message: `Shipment ${shipmentId} already has ${already} units recorded. Posting again would deduct them a second time.` } };
    }
    const r = await applyShipItems(db, shipmentId, items);
    return { status: 200, body: { ok: true, done: r.done, notfound: r.notfound, shipmentId, expanded: r.expanded } };
  });
  res.status(out.status).json(out.body);
});

// Deduct shipped items from On Hand into transit, tagged to the shipment.
// Shared by the pasted pack slip (/api/bulk-ship) and Pack boxes (/api/pack/
// finish). Call inside withTx AFTER lockShipment has checked the shipment
// hasn't been posted already. items: [{ code (ASIN/SKU/UPC), qty }].
async function applyShipItems(db, shipmentId, items) {
    let done = 0; const notfound = [], expandedNote = [];
    for (const it of items) {
      const code = String(it.code).trim();
      const q = parseInt(it.qty);
      if (!q || q < 1) continue;
      const { rows } = await db.query(
        `SELECT p.asin, p.name FROM inv_products p
         WHERE p.asin IN (SELECT asin FROM inv_upcs WHERE upc_norm=$1)
            OR UPPER(p.asin)=UPPER($2) OR UPPER(p.sku)=UPPER($2)
            OR p.upc_norm=$1 LIMIT 1`, [normCode(code), code]);
      if (!rows.length) { notfound.push(code); continue; }
      const matchedAsin = rows[0].asin;
      // expand bundles -> component singles (or itself if not a bundle)
      const parts = await expandToComponents(matchedAsin, q);
      for (const part of parts) {
        await db.query('UPDATE inv_stock SET onhand = onhand - $1, transit = transit + $1 WHERE asin=$2', [part.qty, part.asin]);
        await db.query('INSERT INTO inv_shipment_items(shipment_id, asin, qty, shipped_as) VALUES($1,$2,$3,$4)', [shipmentId, part.asin, part.qty, matchedAsin]);
        const note = part.fromBundle ? ('Shipment ' + shipmentId + ' (from ' + rows[0].name.slice(0,20) + ' duo)') : ('Shipment ' + shipmentId);
        await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
          ['out', part.asin, part.name, part.qty, note]);
      }
      if (parts.length > 1 || parts[0].fromBundle) expandedNote.push(`${code} → ${parts.length} singles`);
      // clear prepped ONLY for the specific items that actually shipped (not everything)
      await consumePrepped(db, matchedAsin, q, parts);
      done++;
    }
    await db.query('DELETE FROM inv_prepped WHERE qty <= 0');
    return { done, notfound, expanded: expandedNote };
}

// ============================================================
// PACK BOXES (Ship to FBA → Pack boxes & print 2D labels). The floor scans
// each unit into the open box; "Close box" validates the contents and hands
// back the 2D barcode text (lib/pack.js) to print right away, so the label
// goes on before the box goes on the pallet. "Finish shipment" deducts every
// boxed unit once (applyShipItems, same as a pasted pack slip). Changes are
// refused once the shipment is finished; each mutation locks the shipment row.
// ============================================================
async function packLock(db, sid) {
  const r = await db.query('SELECT status, name FROM inv_pack_shipments WHERE shipment_id=$1 FOR UPDATE', [sid]);
  if (!r.rows.length) return { status: 404, body: { ok: false, error: `Shipment ${sid} isn't being packed. Start it first.` } };
  if (r.rows[0].status !== 'packing') return { status: 409, body: { ok: false, error: `Shipment ${sid} is finished — its stock was already deducted. Nothing changed.` } };
  return null;
}
const packNum = (v, max) => { const n = Number(v); return v === '' || v == null || !isFinite(n) ? null : (n > 0 && n <= max ? Math.round(n * 100) / 100 : undefined); };
async function packBox(db, sid, boxNo, lock) {
  await db.query('INSERT INTO inv_pack_boxes(shipment_id, box_no) VALUES($1,$2) ON CONFLICT (shipment_id, box_no) DO NOTHING', [sid, boxNo]);
  return (await db.query(`SELECT * FROM inv_pack_boxes WHERE shipment_id=$1 AND box_no=$2${lock ? ' FOR UPDATE' : ''}`, [sid, boxNo])).rows[0];
}
async function packSettings() {
  const r = await pool.query("SELECT data FROM inv_cache WHERE cache_key='pack_settings'");
  const d = (r.rows[0] && r.rows[0].data) || {};
  return { ...pallet.settings(d), shipFrom: d.shipFrom || null };
}
const boxWeightOf = (unitLb, qty) => unitLb > 0 && qty > 0 ? Math.round(unitLb * qty * 100) / 100 : null;
async function packView(sid, opts = {}) {
  const sh = (await pool.query('SELECT * FROM inv_pack_shipments WHERE shipment_id=$1', [sid])).rows[0];
  if (!sh) return null;
  const S = await packSettings();
  const boxes = (await pool.query('SELECT * FROM inv_pack_boxes WHERE shipment_id=$1 ORDER BY box_no', [sid])).rows;
  // Products: everything in the boxes and everything in Amazon's shipment.
  const planItems = (sh.amz && sh.amz.items) || [];
  const codes = [...new Set(boxes.flatMap(b => (b.items || []).map(i => i.asin)))];
  const P = {};
  const prodCols = 'asin, name, image, sku, fnsku, unit_weight_lb::float AS unit_weight_lb, unit_weight_src, case_qty, case_len::float AS case_len, case_wid::float AS case_wid, case_hgt::float AS case_hgt';
  if (codes.length) for (const r of (await pool.query(`SELECT ${prodCols} FROM inv_products WHERE asin = ANY($1)`, [codes])).rows) P[r.asin] = r;
  const fnskus = planItems.map(i => i.fnsku).filter(Boolean), skus = planItems.map(i => i.msku).filter(Boolean);
  const byFn = {}, bySku = {};
  if (fnskus.length || skus.length) for (const r of (await pool.query(`SELECT ${prodCols} FROM inv_products WHERE UPPER(fnsku) = ANY($1) OR sku = ANY($2)`, [fnskus.map(x => x.toUpperCase()), skus])).rows) {
    P[r.asin] = r; if (r.fnsku) byFn[r.fnsku.toUpperCase()] = r; if (r.sku) bySku[r.sku] = r;
  }
  for (const b of boxes) {
    b.items = (b.items || []).map(i => ({ ...i, name: P[i.asin] ? P[i.asin].name : i.asin, image: P[i.asin] ? P[i.asin].image : null }));
    for (const k of ['weight_lb', 'len', 'wid', 'hgt']) b[k] = b[k] == null ? null : Number(b[k]);
    const bc = pack.boxBarcode(sid, b.items);
    b.barcode = bc.text || null; b.barcodeError = bc.error || null;
    b.boxId = pack.boxId(sid, b.box_no);
    b.units = b.items.reduce((n, i) => n + i.qty, 0);
    b.warnings = pack.boxWarnings(b);
  }
  // Plan vs produced, per product (Source Correct's Produced / Left)
  const produced = {};
  for (const b of boxes) if (b.status === 'closed') for (const i of b.items) produced[i.asin] = (produced[i.asin] || 0) + i.qty;
  const plan = [], inPlan = new Set();
  for (const it of planItems) {
    const p = (it.fnsku && byFn[it.fnsku.toUpperCase()]) || (it.msku && bySku[it.msku]) || null;
    const asin = p ? p.asin : (it.asin || null);
    if (asin) inPlan.add(asin);
    const made = asin ? (produced[asin] || 0) : 0;
    plan.push({ asin, known: !!p, fnsku: it.fnsku || (p && p.fnsku), msku: it.msku, name: p ? p.name : (it.msku || it.fnsku), image: p ? p.image : null,
      planned: it.qty, produced: made, left: Math.max(0, it.qty - made), over: Math.max(0, made - it.qty), expiration: it.expiration || null,
      unitWeight: p ? p.unit_weight_lb : null, weightSrc: p ? p.unit_weight_src : null, caseQty: p ? p.case_qty : null,
      len: p ? p.case_len : null, wid: p ? p.case_wid : null, hgt: p ? p.case_hgt : null });
  }
  // Duos (bundles) get a tint in the shipment list, like the rest of the app.
  const planAsins = plan.map(r => r.asin).filter(Boolean);
  if (planAsins.length) {
    const duo = new Set((await pool.query('SELECT DISTINCT bundle_asin FROM inv_bundles WHERE bundle_asin = ANY($1)', [planAsins])).rows.map(r => r.bundle_asin));
    for (const r of plan) r.isDuo = !!(r.asin && duo.has(r.asin));
  }
  // Packed but NOT in Amazon's shipment: a mistake to catch before it ships.
  for (const a of Object.keys(produced)) if (planItems.length && !inPlan.has(a)) plan.push({ asin: a, known: true, notInShipment: true, name: P[a] ? P[a].name : a, fnsku: P[a] && P[a].fnsku, planned: 0, produced: produced[a], left: 0, over: produced[a] });
  // Pallets, in packing order (box id), with measured heights
  const measured = sh.pallets || {};
  const byPallet = {};
  for (const b of [...boxes].sort((x, y) => x.id - y.id)) if (b.status === 'closed' && b.items.length) (byPallet[b.pallet_no || 1] = byPallet[b.pallet_no || 1] || []).push(b);
  const cur = Math.max(1, sh.current_pallet || 1);
  const pallets = {};
  for (const n of new Set([...Object.keys(byPallet).map(Number), cur])) {
    pallets[n] = pallet.palletStats(byPallet[n] || [], S, measured[n] || null);
    pallets[n].measuredAt = measured[n] || null;
  }
  // What fits next on the current pallet
  const candidates = plan.filter(r => r.asin && r.left > 0 && r.caseQty > 0 && r.unitWeight > 0 && r.len > 0 && r.wid > 0 && r.hgt > 0)
    .map(r => ({ asin: r.asin, name: r.name, perBox: r.caseQty, boxesLeft: Math.ceil(r.left / r.caseQty),
                 box: { weight_lb: boxWeightOf(r.unitWeight, r.caseQty), units: r.caseQty, len: r.len, wid: r.wid, hgt: r.hgt } }));
  const nums = new Set(boxes.map(b => b.box_no));
  let nextBoxNo = 1; while (nums.has(nextBoxNo)) nextBoxNo++;
  // Where the app-made plan behind this shipment is, so the finished page
  // shows the real next step (it kept saying "send box info" after the
  // freight was booked).
  let planStage = null, liftgate = null, boxesExpected = null, parcel = false;
  if (sh.amz && sh.amz.planRow) {
    const pr = (await pool.query('SELECT status, shipments, confirmed, ship_from FROM inv_inbound_plans WHERE id=$1', [sh.amz.planRow])).rows[0];
    if (pr) {
      const me = (pr.shipments || []).find(x => x.fba === sid) || {};
      // Per shipment (owner 11/5): a plan's shipments ship on their own, so
      // one can be booked while another is still being built.
      planStage = (me.booked || pr.status === 'confirmed') ? 'booked' : me.boxesSentAt ? 'freight' : 'boxes';
      // Sent to Amazon as an estimate while still being built: the floor has to end at this many boxes.
      if (me.estimated) boxesExpected = me.estimated.boxes;
      const c = pr.confirmed || {};
      // Booked before the setting existed: go by the address (liftgate unless turned off)
      const need = c.liftgate != null ? c.liftgate : (pr.ship_from || {}).liftgate !== false;
      if (planStage === 'booked' && need) liftgate = { ok: !!c.liftgateOkAt, carrier: ((c.carriers || []).find(x => x.fba === sid) || {}).carrier || '' };
      parcel = !!(me.booked && me.booked.mode === 'spd');
    }
  }
  return { ok: true, shipment: sh, boxes, plan, pallets, currentPallet: cur, settings: S, nextBoxNo, planStage, liftgate, boxesExpected, parcel,
           recommend: pallet.recommend(pallets[cur], candidates, S) };
}
// The 2D Production start page: every shipment built in the app (deleted
// ones are gone), still-packing first, then newest first, with Amazon's
// live status. Only shipments started here — never older Amazon history.
async function packList() {
  const r = await pool.query(`SELECT s.shipment_id, s.name, s.status, s.created_at, s.shipped_at, s.fc, s.amz_status, s.amz_status_at,
      COALESCE((SELECT SUM((i->>'qty')::int) FROM jsonb_array_elements(COALESCE(s.amz->'items','[]'::jsonb)) i),0)::int AS planned,
      COUNT(b.id) FILTER (WHERE b.status='closed' AND jsonb_array_length(b.items) > 0)::int AS boxes,
      COALESCE(SUM(bu.u) FILTER (WHERE b.status='closed'),0)::int AS built,
      COUNT(DISTINCT COALESCE(b.pallet_no,1)) FILTER (WHERE b.status='closed' AND jsonb_array_length(b.items) > 0)::int AS pallets,
      sh.status AS ship_status, sh.has_discrepancy, sh.received_at,
      EXISTS(SELECT 1 FROM inv_processed_shipments ps WHERE ps.shipment_id=s.shipment_id) AS processed
    FROM inv_pack_shipments s
    LEFT JOIN inv_pack_boxes b ON b.shipment_id = s.shipment_id
    LEFT JOIN LATERAL (SELECT COALESCE(SUM((i->>'qty')::int),0) AS u FROM jsonb_array_elements(b.items) i) bu ON true
    LEFT JOIN inv_shipments sh ON sh.shipment_id = s.shipment_id
    GROUP BY s.shipment_id, sh.status, sh.has_discrepancy, sh.received_at
    ORDER BY (s.status = 'packing') DESC, s.created_at DESC LIMIT 500`);
  const last = (await pool.query('SELECT MAX(amz_status_at) AS t FROM inv_pack_shipments')).rows[0].t;
  return { ok: true, shipments: r.rows, statusAt: last };
}
// Ask Amazon for the status of every app shipment not yet closed. At most
// every 10 minutes unless forced; one call covers up to 50 shipments.
let packStatusRun = 0;
async function packRefreshStatuses(force) {
  if (!force && Date.now() - packStatusRun < 10 * 60 * 1000) return { skipped: true };
  packStatusRun = Date.now();
  const ids = (await pool.query(`SELECT shipment_id FROM inv_pack_shipments
    WHERE COALESCE(amz_status,'') NOT IN ('CLOSED','CANCELLED','DELETED')`)).rows.map(r => r.shipment_id);
  if (!ids.length) return { updated: 0 };
  const st = await getShipmentStatuses(ids);
  let n = 0;
  for (const id of ids) if (st[id]) { await pool.query('UPDATE inv_pack_shipments SET amz_status=$2, amz_status_at=now() WHERE shipment_id=$1', [id, st[id]]); n++; }
  return { updated: n };
}
// ---- Live view: two computers on one shipment (owner 10/20: "if two people
// are on the same page at different computers, theyre not seeing the
// updates"). Every change that goes through /api/pack for a shipment bumps
// its counter once the reply has gone out; an open Build boxes screen asks
// for the counter every 1.5 s (/api/pack/:sid/rev, a memory read) and
// reloads only when it moved. The boot id makes a restart count as a change.
// One server (Railway runs a single instance), so memory is enough.
const packRevs = new Map(), PACK_BOOT = Date.now().toString(36);
const packRev = (sid) => PACK_BOOT + '.' + (packRevs.get(sid) || 0);
app.use('/api/pack', (req, res, next) => {
  const sid = req.method === 'POST' && pack.normShipmentId(req.body && req.body.shipmentId);
  if (sid) res.on('finish', () => { if (res.statusCode < 400) packRevs.set(sid, (packRevs.get(sid) || 0) + 1); });
  next();
});
app.get('/api/pack/:sid/rev', auth, (req, res) => {
  const sid = pack.normShipmentId(req.params.sid);
  if (!sid) return res.status(400).json({ ok: false, error: 'Bad shipment ID' });
  res.json({ ok: true, rev: packRev(sid) });
});
app.get('/api/pack/list', auth, async (req, res) => { res.json(await packList()); });
app.post('/api/pack/list/refresh', auth, async (req, res) => {
  let error = null;
  try { await packRefreshStatuses(!!(req.body && req.body.force)); } catch (e) { error = e.message; }
  res.json({ ...(await packList()), statusError: error });
});
app.get('/api/pack/settings', auth, async (req, res) => { res.json({ ok: true, settings: await packSettings() }); });
app.post('/api/pack/settings', auth, async (req, res) => {
  const b = req.body || {}, keep = {};
  for (const k of Object.keys(pallet.DEFAULTS)) if (b[k] != null && b[k] !== '') { const n = Number(b[k]); if (!((n > 0 || (n === 0 && (k === 'safetyLb' || k === 'unitPackLb'))) && n < 100000)) return res.status(400).json({ ok: false, error: `Bad value for ${k}` }); keep[k] = n; }
  const prev = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='pack_settings'")).rows[0];
  const data = Object.assign({}, prev ? prev.data : {}, keep);
  if (b.shipFrom && typeof b.shipFrom === 'object') data.shipFrom = packAddr(b.shipFrom);
  await saveCache('pack_settings', data);
  res.json({ ok: true, settings: await packSettings() });
});
app.get('/api/pack/:sid', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.params.sid);
  const rev = sid && packRev(sid);   // read before the view, so a change during it still shows as new
  const v = sid && await packView(sid);
  if (!v) return res.status(404).json({ ok: false, error: 'Not found' });
  res.json(Object.assign(v, { rev }));
});
const packAddr = (a) => a ? { name: String(a.name || '').slice(0, 80), line1: String(a.line1 || '').slice(0, 120), line2: String(a.line2 || '').slice(0, 120),
  city: String(a.city || '').slice(0, 60), state: String(a.state || '').slice(0, 20), zip: String(a.zip || '').slice(0, 20), country: String(a.country || 'US').slice(0, 3) } : null;
// Pull the shipment from Amazon: name, destination warehouse + address,
// ship-from, items. A fresh pull clears the destination confirmation if the
// destination changed. Remembers each warehouse's address, so the older API
// (code only) can still fill it next time.
async function packPull(sid) {
  let amz = null, err = null;
  try { amz = await findInboundShipment(sid); } catch (e) { err = e.message; }
  const cur = (await pool.query('SELECT fc, ship_to, ship_from FROM inv_pack_shipments WHERE shipment_id=$1', [sid])).rows[0] || {};
  if (!amz) {
    await pool.query('UPDATE inv_pack_shipments SET amz_error=$2, amz_at=now() WHERE shipment_id=$1', [sid, err]);
    return;
  }
  const mem = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fc_addresses'")).rows[0];
  const fcMem = (mem && mem.data) || {};
  const shipTo = amz.shipTo && amz.shipTo.line1 ? amz.shipTo : (amz.fc && fcMem[amz.fc]) || null;
  const S = await packSettings();
  const shipFrom = amz.shipFrom && amz.shipFrom.line1 ? amz.shipFrom : S.shipFrom;
  if (amz.fc && amz.shipTo && amz.shipTo.line1) { fcMem[amz.fc] = amz.shipTo; await saveCache('fc_addresses', fcMem); }
  const changed = JSON.stringify([cur.fc, cur.ship_to]) !== JSON.stringify([amz.fc || null, shipTo]);
  if (amz.status) await pool.query('UPDATE inv_pack_shipments SET amz_status=$2, amz_status_at=now() WHERE shipment_id=$1', [sid, String(amz.status).toUpperCase()]);
  await pool.query(`UPDATE inv_pack_shipments SET amz=$2, amz_error=NULL, amz_at=now(), name=COALESCE(NULLIF(name,''), $3),
      fc=$4, ship_to=$5, ship_from=COALESCE(ship_from, $6), dest_confirmed_at=CASE WHEN $7 THEN NULL ELSE dest_confirmed_at END WHERE shipment_id=$1`,
    [sid, JSON.stringify(amz), amz.name || '', amz.fc || null, shipTo ? JSON.stringify(shipTo) : null, shipFrom ? JSON.stringify(shipFrom) : null, changed]);
}
app.post('/api/pack/start', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId);
  if (!sid) return res.status(400).json({ ok: false, error: 'Enter the shipment ID from Send to Amazon (it looks like FBA18XRL8GV5).' });
  const posted = await pool.query('SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_shipment_items WHERE shipment_id=$1', [sid]);
  const ins = await pool.query(`INSERT INTO inv_pack_shipments(shipment_id, name) VALUES($1,$2)
    ON CONFLICT (shipment_id) DO UPDATE SET name = COALESCE(NULLIF($2,''), inv_pack_shipments.name) RETURNING amz`, [sid, String(req.body.name || '').trim().slice(0, 120)]);
  if (!ins.rows[0].amz || req.body.refresh) await packPull(sid);
  const v = await packView(sid);
  res.json({ ...v, alreadyPosted: posted.rows[0].n });
});
// Destination typed or corrected by hand (when Amazon's older API gave only
// the warehouse code). Any change needs confirming again before labels print.
app.post('/api/pack/destination', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId);
  const fc = String(req.body.fc || '').trim().toUpperCase().slice(0, 10), to = packAddr(req.body.shipTo), from = packAddr(req.body.shipFrom);
  if (!sid || !fc || !to || !to.line1 || !to.city || !to.zip || !from || !from.line1) return res.status(400).json({ ok: false, error: 'Warehouse code, ship-to street/city/ZIP and ship-from street are required.' });
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    await db.query('UPDATE inv_pack_shipments SET fc=$2, ship_to=$3, ship_from=$4, dest_confirmed_at=NULL WHERE shipment_id=$1', [sid, fc, JSON.stringify(to), JSON.stringify(from)]);
    return { status: 200, body: { ok: true } };
  });
  if (out.status === 200) {
    const mem = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fc_addresses'")).rows[0];
    await saveCache('fc_addresses', Object.assign({}, mem ? mem.data : {}, { [fc]: to }));
  }
  res.status(out.status).json(out.body);
});
app.post('/api/pack/confirm', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId);
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    const r = (await db.query('SELECT fc, ship_to, ship_from FROM inv_pack_shipments WHERE shipment_id=$1', [sid])).rows[0];
    if (!r.fc || !r.ship_to || !r.ship_to.line1 || !r.ship_from || !r.ship_from.line1) return { status: 400, body: { ok: false, error: 'Destination and ship-from address are needed first.' } };
    await db.query('UPDATE inv_pack_shipments SET dest_confirmed_at=now() WHERE shipment_id=$1', [sid]);
    return { status: 200, body: { ok: true } };
  });
  res.status(out.status).json(out.body);
});
// A product's packing defaults, looked up by any code the floor scans. If
// Amazon's weight isn't on file yet it's fetched now (one catalog call).
app.get('/api/pack/product/:code', auth, async (req, res) => {
  const prod = await resolveCode(req.params.code || '');
  if (!prod) return res.status(404).json({ ok: false, error: `Unknown barcode ${String(req.params.code || '').slice(0, 30)}` });
  let p = (await pool.query('SELECT asin, name, image, sku, fnsku, unit_weight_lb::float AS unit_weight_lb, unit_weight_src, case_qty, case_len::float AS case_len, case_wid::float AS case_wid, case_hgt::float AS case_hgt, amz_needs_exp FROM inv_products WHERE asin=$1', [prod.asin])).rows[0];
  if (!(p.unit_weight_lb > 0)) {
    try {
      const d = (await getItemDimensions([p.asin]))[p.asin] || {};
      const lb = d.error ? null : capacity.unitWeightLb(d.dimensions);
      if (lb) { await pool.query("UPDATE inv_products SET unit_weight_lb=$2, unit_weight_src='amazon' WHERE asin=$1 AND COALESCE(unit_weight_src,'') <> 'manual'", [p.asin, lb]); p.unit_weight_lb = lb; p.unit_weight_src = 'amazon'; }
    } catch (e) { p.weightLookupError = e.message; }
  }
  res.json({ ok: true, product: p });
});
// Remember a product's case qty, case box size and (typed) unit weight.
app.post('/api/pack/product', auth, async (req, res) => {
  const b = req.body || {};
  const num = (v, max) => v === '' || v == null ? null : (Number(v) > 0 && Number(v) <= max ? Number(v) : undefined);
  const w = num(b.unitWeight, 200), q = b.caseQty === '' || b.caseQty == null ? null : parseInt(b.caseQty, 10), l = num(b.len, 72), wd = num(b.wid, 72), h = num(b.hgt, 72);
  if (!b.asin || [w, l, wd, h].includes(undefined) || (q != null && !(q >= 1 && q <= 1000))) return res.status(400).json({ ok: false, error: 'Check the weight, case qty and box size.' });
  const r = await pool.query(`UPDATE inv_products SET
      unit_weight_lb = CASE WHEN $2::numeric IS NULL THEN unit_weight_lb ELSE $2 END,
      unit_weight_src = CASE WHEN $2::numeric IS NULL OR $2 = unit_weight_lb THEN unit_weight_src ELSE 'manual' END,
      case_qty = COALESCE($3, case_qty), case_len = COALESCE($4, case_len), case_wid = COALESCE($5, case_wid), case_hgt = COALESCE($6, case_hgt)
    WHERE asin=$1`, [b.asin, w, q, l, wd, h]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: 'Product not found' });
  res.json({ ok: true });
});
// Current pallet, and a tape-measured height for a pallet (optional).
app.post('/api/pack/pallet', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId), n = parseInt(req.body.pallet, 10);
  if (!sid || !(n >= 1 && n <= 99)) return res.status(400).json({ ok: false, error: 'bad pallet' });
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    if (req.body.current) await db.query('UPDATE inv_pack_shipments SET current_pallet=$2 WHERE shipment_id=$1', [sid, n]);
    if (req.body.measuredHeight !== undefined) {
      const h = req.body.measuredHeight === '' || req.body.measuredHeight == null ? null : Number(req.body.measuredHeight);
      if (h != null && !(h > 0 && h < 120)) return { status: 400, body: { ok: false, error: 'Height in inches, 1–120.' } };
      const cnt = (await db.query("SELECT COUNT(*)::int AS c FROM inv_pack_boxes WHERE shipment_id=$1 AND COALESCE(pallet_no,1)=$2 AND status='closed' AND jsonb_array_length(items) > 0", [sid, n])).rows[0].c;
      await db.query(`UPDATE inv_pack_shipments SET pallets = CASE WHEN $3::numeric IS NULL THEN COALESCE(pallets,'{}'::jsonb) - $2::text
        ELSE jsonb_set(COALESCE(pallets,'{}'::jsonb), ARRAY[$2::text], jsonb_build_object('h', $3::numeric, 'count', $4::int)) END WHERE shipment_id=$1`, [sid, String(n), h, cnt]);
    }
    return { status: 200, body: { ok: true } };
  });
  res.status(out.status).json(out.body);
});
// Make `count` identical single-product boxes (the usual case: 10 cases of
// 6), closed and ready to print. Box numbers fill any gap first so they stay
// 1..N (Amazon numbers boxes that way). Refused if the destination isn't
// confirmed, or if the boxes would take the pallet over its weight or height
// limit — unless `override` (the floor saw the warning and chose to).
app.post('/api/pack/boxes', auth, async (req, res) => {
  const b = req.body || {};
  const sid = pack.normShipmentId(b.shipmentId), per = parseInt(b.qtyPerBox, 10), count = parseInt(b.count, 10), pal = parseInt(b.pallet, 10) || 1;
  const w = Number(b.unitWeight), L = Number(b.len), W = Number(b.wid), H = Number(b.hgt);
  let exp = b.exp ? pack.normExp(b.exp) : null;
  if (!sid || !b.asin || badQty(per) || !(count >= 1 && count <= 200)) return res.status(400).json({ ok: false, error: 'Units per box and number of boxes are needed.' });
  if (!(w > 0 && L > 0 && W > 0 && H > 0)) return res.status(400).json({ ok: false, error: 'Unit weight and box size (L × W × H) are needed for the label and the pallet limits.' });
  if (b.exp && !exp) return res.status(400).json({ ok: false, error: 'Expiration date isn\'t a real date.' });
  const p = (await pool.query('SELECT asin, name, fnsku FROM inv_products WHERE asin=$1', [b.asin])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Product not found' });
  if (!p.fnsku) return res.status(400).json({ ok: false, error: `${p.name || p.asin} has no FNSKU on file — the label needs it.` });
  // The shipment's own date wins: the label must match what Amazon expects.
  { const shr = (await pool.query('SELECT amz FROM inv_pack_shipments WHERE shipment_id=$1', [sid])).rows[0];
    const e = amzExpByAsin(shr && shr.amz && shr.amz.items)[b.asin]; if (e) exp = e; }
  const boxW = boxWeightOf(w, per);
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    const sh = (await db.query('SELECT dest_confirmed_at, pallets, amz_boxes FROM inv_pack_shipments WHERE shipment_id=$1', [sid])).rows[0];
    if (!sh.dest_confirmed_at) return { status: 409, body: { ok: false, error: 'Confirm the destination first — the label prints the ship-to address.' } };
    // A shipment created from the app: Amazon already numbered every box and
    // knows what's in it, so these boxes take the numbers Amazon gave this
    // product at this many units per box (inboundLib.pickAmazonBoxes).
    let amzNos = null;
    if (sh.amz_boxes) {
      const usedNow = (await db.query('SELECT box_no FROM inv_pack_boxes WHERE shipment_id=$1', [sid])).rows.map(r => r.box_no);
      const pick = inboundLib.pickAmazonBoxes(sh.amz_boxes, p.asin, per, count, usedNow);
      if (pick.short) {
        const left = sh.amz_boxes.filter(x => !usedNow.includes(x.box_no) && x.items.length === 1 && x.items[0].asin === p.asin);
        return { status: 409, body: { ok: false, error: `Amazon's plan for this shipment has ${pick.boxes.length} more box${pick.boxes.length === 1 ? '' : 'es'} of this product at ${per} per box`
          + (left.length ? ` (left in the plan: ${left.map(x => x.items[0].qty).join(', ')} per box)` : ' — its boxes are all built') + `. Nothing was made.` } };
      }
      amzNos = pick.boxes;
    }
    const S = await packSettings();
    const onPallet = (await db.query("SELECT weight_lb::float AS weight_lb, len::float AS len, wid::float AS wid, hgt::float AS hgt, (SELECT COALESCE(SUM((i->>'qty')::int),0) FROM jsonb_array_elements(items) i)::int AS units FROM inv_pack_boxes WHERE shipment_id=$1 AND COALESCE(pallet_no,1)=$2 AND status='closed' AND jsonb_array_length(items) > 0 ORDER BY id", [sid, pal])).rows;
    const meas = (sh.pallets || {})[pal] || null;
    const before = pallet.palletStats(onPallet, S, meas);
    const fit = pallet.boxesThatFit(before, { weight_lb: boxW, units: per, len: L, wid: W, hgt: H }, S);
    if (fit.n != null && count > fit.n && !b.override) {
      return { status: 409, body: { ok: false, error: 'pallet_full', fits: fit.n, limitedBy: fit.limitedBy,
        message: `Pallet ${pal} only has room for ${fit.n} more of these (${fit.limitedBy}).` } };
    }
    const used = new Set((await db.query('SELECT box_no FROM inv_pack_boxes WHERE shipment_id=$1', [sid])).rows.map(r => r.box_no));
    const made = [];
    let n = 1;
    for (let i = 0; i < count; i++) {
      if (amzNos) n = amzNos[i];
      else { while (used.has(n)) n++; used.add(n); }
      await db.query(`INSERT INTO inv_pack_boxes(shipment_id, box_no, pallet_no, weight_lb, len, wid, hgt, items, status, closed_at, exp)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'closed',now(),$9)`,
        [sid, n, pal, boxW, L, W, H, JSON.stringify([{ asin: p.asin, fnsku: p.fnsku, qty: per, exp }]), exp]);
      made.push(n);
    }
    return { status: 200, body: { ok: true, boxes: made, units: per * count, weight: boxW } };
  });
  // Remember this product's case qty, size and weight for next time. The case
  // qty and box size only fill a blank: one odd box (11 in a 12-case) used to
  // overwrite them, and every card then read "11 per case" (owner 10/28).
  // Change a case size on purpose with On Hand's "per case ✎".
  if (out.status === 200 && b.remember !== false) {
    await pool.query(`UPDATE inv_products SET case_qty=COALESCE(case_qty,$2), case_len=COALESCE(case_len,$3), case_wid=COALESCE(case_wid,$4), case_hgt=COALESCE(case_hgt,$5),
        unit_weight_src = CASE WHEN unit_weight_lb IS DISTINCT FROM $6::numeric THEN 'manual' ELSE unit_weight_src END, unit_weight_lb=$6 WHERE asin=$1`,
      [p.asin, per, L, W, H, w]);
  }
  res.status(out.status).json(out.body);
});
// Remove a box (a label printed by mistake). Its number is reused by the
// next box, so the numbers stay 1..N.
app.post('/api/pack/box/void', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId), boxNo = parseInt(req.body.boxNo, 10);
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    const r = await db.query('DELETE FROM inv_pack_boxes WHERE shipment_id=$1 AND box_no=$2', [sid, boxNo]);
    return r.rowCount ? { status: 200, body: { ok: true } } : { status: 404, body: { ok: false, error: 'No such box' } };
  });
  res.status(out.status).json(out.body);
});
app.post('/api/pack/scan', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId), boxNo = parseInt(req.body.boxNo, 10);
  const q = req.body.qty == null || req.body.qty === '' ? 1 : parseInt(req.body.qty, 10);
  if (!sid || !(boxNo >= 1 && boxNo <= 999)) return res.status(400).json({ ok: false, error: 'shipment + box number required' });
  if (badQty(q)) return res.status(400).json({ ok: false, error: `Quantity must be 1–${MAX_QTY}.` });
  const prod = await resolveCode(req.body.code || '');
  if (!prod) return res.status(404).json({ ok: false, error: `Unknown barcode ${String(req.body.code || '').slice(0, 30)}` });
  if (!prod.fnsku) return res.status(400).json({ ok: false, error: `${(prod.name || prod.asin).slice(0, 50)} has no FNSKU on file — the box label needs it. Add it on its On Hand card.` });
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    const planned = (await db.query('SELECT amz_boxes IS NOT NULL AS p FROM inv_pack_shipments WHERE shipment_id=$1', [sid])).rows[0];
    if (planned && planned.p) return { status: 409, body: { ok: false, error: 'This shipment was created from the app: Amazon already has its box plan, so mixed boxes can\'t be added. Use Build boxes.' } };
    const box = await packBox(db, sid, boxNo, true);
    if (box.status !== 'open') return { status: 409, body: { ok: false, error: `Box ${boxNo} is closed and labelled. Reopen it to change it (then reprint its label).` } };
    const items = box.items || [];
    const line = items.find(i => i.asin === prod.asin);
    if (line) line.qty += q; else items.push({ asin: prod.asin, fnsku: prod.fnsku, qty: q });
    if (pack.mergeItems(items).length > pack.MAX_SKUS_LABEL) return { status: 400, body: { ok: false, error: `Box ${boxNo} already has ${pack.MAX_SKUS_LABEL} different products — start a new box.` } };
    await db.query('UPDATE inv_pack_boxes SET items=$3 WHERE shipment_id=$1 AND box_no=$2', [sid, boxNo, JSON.stringify(items)]);
    return { status: 200, body: { ok: true, product: { asin: prod.asin, name: prod.name, fnsku: prod.fnsku }, qty: q, boxQty: (line ? line.qty : q) } };
  });
  res.status(out.status).json(out.body);
});
// Set a line's quantity in an open box (0 removes it).
app.post('/api/pack/box/line', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId), boxNo = parseInt(req.body.boxNo, 10), q = parseInt(req.body.qty, 10);
  if (!sid || !(boxNo >= 1) || !req.body.asin || !(q >= 0 && q <= MAX_QTY)) return res.status(400).json({ ok: false, error: 'bad request' });
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    const box = await packBox(db, sid, boxNo, true);
    if (box.status !== 'open') return { status: 409, body: { ok: false, error: `Box ${boxNo} is closed. Reopen it first.` } };
    const items = (box.items || []).map(i => i.asin === req.body.asin ? { ...i, qty: q } : i).filter(i => i.qty > 0);
    await db.query('UPDATE inv_pack_boxes SET items=$3 WHERE shipment_id=$1 AND box_no=$2', [sid, boxNo, JSON.stringify(items)]);
    return { status: 200, body: { ok: true } };
  });
  res.status(out.status).json(out.body);
});
// Pallet, weight and size — editable on open and closed boxes.
app.post('/api/pack/box/meta', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId), boxNo = parseInt(req.body.boxNo, 10);
  const pallet = req.body.pallet == null || req.body.pallet === '' ? null : parseInt(req.body.pallet, 10);
  const w = packNum(req.body.weight, 150), l = packNum(req.body.len, 72), wd = packNum(req.body.wid, 72), h = packNum(req.body.hgt, 72);
  if (!sid || !(boxNo >= 1) || [w, l, wd, h].includes(undefined) || (pallet != null && !(pallet >= 1 && pallet <= 99))) return res.status(400).json({ ok: false, error: 'Check the weight (lb), size (in) and pallet number.' });
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    await packBox(db, sid, boxNo, true);
    await db.query('UPDATE inv_pack_boxes SET pallet_no=$3, weight_lb=$4, len=$5, wid=$6, hgt=$7 WHERE shipment_id=$1 AND box_no=$2', [sid, boxNo, pallet, w, l, wd, h]);
    return { status: 200, body: { ok: true } };
  });
  res.status(out.status).json(out.body);
});
app.post('/api/pack/box/close', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId), boxNo = parseInt(req.body.boxNo, 10);
  if (!sid || !(boxNo >= 1)) return res.status(400).json({ ok: false, error: 'bad request' });
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    const box = await packBox(db, sid, boxNo, true);
    const dc = (await db.query('SELECT dest_confirmed_at FROM inv_pack_shipments WHERE shipment_id=$1', [sid])).rows[0];
    if (!dc.dest_confirmed_at) return { status: 409, body: { ok: false, error: 'Confirm the destination first — the label prints the ship-to address.' } };
    const bc = pack.boxBarcode(sid, box.items);
    if (bc.error) return { status: 400, body: { ok: false, error: bc.error } };
    await db.query("UPDATE inv_pack_boxes SET status='closed', closed_at=COALESCE(closed_at, now()) WHERE shipment_id=$1 AND box_no=$2", [sid, boxNo]);
    return { status: 200, body: { ok: true, barcode: bc.text, units: bc.units, skus: bc.skus } };
  });
  res.status(out.status).json(out.body);
});
app.post('/api/pack/box/reopen', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId), boxNo = parseInt(req.body.boxNo, 10);
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    await db.query("UPDATE inv_pack_boxes SET status='open', closed_at=NULL WHERE shipment_id=$1 AND box_no=$2", [sid, boxNo]);
    return { status: 200, body: { ok: true } };
  });
  res.status(out.status).json(out.body);
});
// Deduct everything boxed, once. Refused while a box with units is still
// open (its label hasn't been printed), or if this shipment was already
// posted another way (pack slip / plan file).
app.post('/api/pack/finish', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId);
  if (!sid) return res.status(400).json({ ok: false, error: 'bad shipment id' });
  const out = await withTx(async (db) => {
    const bad = await packLock(db, sid); if (bad) return bad;
    const boxes = (await db.query('SELECT box_no, status, items FROM inv_pack_boxes WHERE shipment_id=$1 ORDER BY box_no', [sid])).rows.filter(b => (b.items || []).length);
    if (!boxes.length) return { status: 400, body: { ok: false, error: 'No boxes packed yet.' } };
    const open = boxes.filter(b => b.status !== 'closed').map(b => b.box_no);
    if (open.length) return { status: 409, body: { ok: false, error: `Box ${open.join(', ')} still open — close it and print its label first.` } };
    const name = (await db.query('SELECT name FROM inv_pack_shipments WHERE shipment_id=$1', [sid])).rows[0].name;
    const already = await lockShipment(db, sid, name);
    if (already > 0) return { status: 409, body: { ok: false, error: 'shipment_exists', message: `Shipment ${sid} already has ${already} units deducted (pack slip or plan file). Nothing changed.` } };
    const tot = {}; for (const b of boxes) for (const i of b.items) tot[i.asin] = (tot[i.asin] || 0) + i.qty;
    const r = await applyShipItems(db, sid, Object.entries(tot).map(([code, qty]) => ({ code, qty })));
    if (r.notfound.length) throw new Error('Products no longer in the catalog: ' + r.notfound.join(', '));
    await db.query("UPDATE inv_pack_shipments SET status='shipped', shipped_at=now() WHERE shipment_id=$1", [sid]);
    return { status: 200, body: { ok: true, boxes: boxes.length, units: Object.values(tot).reduce((n, x) => n + x, 0), expanded: r.expanded } };
  });
  res.status(out.status).json(out.body);
});

// Delete a shipment from 2D Production (a test run, or a start that went
// wrong). Removes only the 2D Production record: its boxes, pallets and
// labels. Stock is never touched — a shipment deducted by Finish or a pack
// slip stays deducted and stays on Ship to FBA. Loading the same ID again
// starts clean from Amazon.
app.post('/api/pack/delete', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId);
  if (!sid) return res.status(400).json({ ok: false, error: 'bad shipment id' });
  const out = await withTx(async (db) => {
    const r = await db.query('SELECT status FROM inv_pack_shipments WHERE shipment_id=$1 FOR UPDATE', [sid]);
    if (!r.rows.length) return { status: 404, body: { ok: false, error: `${sid} isn't in Shipment Production (already deleted?).` } };
    const b = await db.query('DELETE FROM inv_pack_boxes WHERE shipment_id=$1', [sid]);
    await db.query('DELETE FROM inv_pack_shipments WHERE shipment_id=$1', [sid]);
    return { status: 200, body: { ok: true, boxes: b.rowCount, wasFinished: r.rows[0].status !== 'packing' } };
  });
  res.status(out.status).json(out.body);
});

// List shipments currently in transit (with their items)
app.get('/api/shipments', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT s.shipment_id, s.shipment_name, s.status, s.created_at,
            COALESCE(SUM(i.qty),0)::int AS units
     FROM inv_shipments s LEFT JOIN inv_shipment_items i ON i.shipment_id = s.shipment_id
     WHERE s.status = 'in_transit'
     GROUP BY s.shipment_id, s.shipment_name, s.status, s.created_at
     ORDER BY s.created_at DESC`);
  res.json(rows);
});

// SKU -> product (catalog SKU first, then SKUs Amazon reported), the same
// lookups the stock pull uses.
async function skuProductMap() {
  const m = {};
  for (const r of (await pool.query(`SELECT p.sku, p.asin, p.name FROM inv_products p WHERE p.sku IS NOT NULL
      UNION ALL SELECT m.sku, m.asin, p.name FROM inv_sku_map m LEFT JOIN inv_products p ON p.asin=m.asin WHERE m.asin IS NOT NULL`)).rows)
    if (!m[r.sku]) m[r.sku] = { asin: r.asin, name: r.name };
  return m;
}
// Read one or more "other location" shipments from Amazon and save their
// status and shipped / received per product. No stock is touched.
async function refreshOtherShipments(ids) {
  if (!ids.length) return 0;
  const info = await getShipmentsInfo(ids);
  const skus = await skuProductMap();
  let n = 0;
  for (const id of ids) {
    const i = info[String(id).toUpperCase()];
    if (!i) continue;
    const items = (await getShipmentReceivedItems(id)).map(it => ({ sku: it.sku, asin: (skus[it.sku] || {}).asin || null,
      name: (skus[it.sku] || {}).name || it.sku, shipped: it.shipped || 0, received: it.received || 0 }));
    await pool.query(`UPDATE inv_other_shipments SET amz_status=$2, fc=COALESCE(NULLIF($3,''), fc), shipment_name=COALESCE(NULLIF(shipment_name,''), $4),
      items=$5, updated_at=now() WHERE shipment_id=$1`, [id, i.status, i.fc, i.name, JSON.stringify(items)]);
    n++;
  }
  return n;
}
// Keep a shipment from another location in the system (status and counts
// only). Refused for a shipment the app already recorded with stock.
app.post('/api/other-shipments', auth, async (req, res) => {
  const sid = shipIdOk(req.body && req.body.shipmentId);
  if (!sid) return res.status(400).json({ ok: false, error: 'Enter the FBA shipment ID (e.g. FBA19ABC1234).' });
  const origin = String((req.body && req.body.origin) || 'Old location').trim().slice(0, 40) || 'Old location';
  if ((await pool.query('SELECT 1 FROM inv_shipments WHERE upper(shipment_id)=$1', [sid])).rows.length)
    return res.status(409).json({ ok: false, error: `${sid} is already in the app as a shipment from this warehouse. Nothing changed.` });
  const info = await getShipmentsInfo([sid]);
  if (!info[sid]) return res.status(404).json({ ok: false, error: `Amazon has no shipment ${sid}. Check the ID.` });
  await pool.query(`INSERT INTO inv_other_shipments(shipment_id, shipment_name, origin, fc, amz_status) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT (shipment_id) DO UPDATE SET origin=$3`, [sid, info[sid].name, origin, info[sid].fc, info[sid].status]);
  await refreshOtherShipments([sid]);
  res.json({ ok: true, shipmentId: sid, status: info[sid].status });
});
app.post('/api/other-shipments/remove', auth, async (req, res) => {
  const sid = shipIdOk(req.body && req.body.shipmentId);
  if (!sid) return res.status(400).json({ ok: false, error: 'bad shipment id' });
  const r = await pool.query('DELETE FROM inv_other_shipments WHERE shipment_id=$1', [sid]);
  res.json({ ok: true, removed: r.rowCount });
});

// Admin → In Transit: the app's in-transit shipments merged with every
// shipment Amazon has open (from the last update), with Amazon's status and
// shipped / received per product. Units only. Shipments the app never
// recorded are listed (marked) but move no stock: they were never deducted.
app.get('/api/transit-view', auth, async (req, res) => {
  const app_ = (await pool.query(
    `SELECT s.shipment_id, s.shipment_name, s.status, s.created_at, s.amz_status, s.amz_status_at,
            COALESCE(SUM(i.qty),0)::int AS units
     FROM inv_shipments s LEFT JOIN inv_shipment_items i ON i.shipment_id = s.shipment_id
     GROUP BY s.shipment_id`)).rows;
  const byId = {}; for (const r of app_) byId[String(r.shipment_id).toUpperCase()] = r;
  const cache = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='inbound_open'")).rows[0];
  const open = (cache && cache.data && cache.data.shipments) || [];
  const others = {};
  for (const o of (await pool.query('SELECT shipment_id, origin FROM inv_other_shipments')).rows) others[String(o.shipment_id).toUpperCase()] = o.origin || 'Other location';
  const skuMap = await skuProductMap();
  const rows = [], seen = new Set();
  for (const sh of open) {
    const key = String(sh.id).toUpperCase(); seen.add(key);
    const a = byId[key];
    const items = (sh.items || []).map(it => ({ sku: it.sku, asin: (skuMap[it.sku] || {}).asin || null, name: (skuMap[it.sku] || {}).name || it.sku,
                                                shipped: it.shipped || 0, received: it.received || 0 }));
    rows.push({ id: sh.id, name: sh.name || (a && a.shipment_name) || '', amzStatus: sh.status || (a && a.amz_status) || null, fc: sh.fc || '',
                inApp: !!a, appStatus: a ? a.status : null, sentAt: a ? a.created_at : null, other: others[key] || null,
                shipped: items.reduce((n, x) => n + x.shipped, 0), received: items.reduce((n, x) => n + x.received, 0), appUnits: a ? a.units : null, items });
  }
  // App shipments still in transit that Amazon's open list doesn't have
  // (closed, cancelled, or not read yet): shown so nothing silently drops.
  for (const a of app_) {
    if (a.status !== 'in_transit' || seen.has(String(a.shipment_id).toUpperCase())) continue;
    rows.push({ id: a.shipment_id, name: a.shipment_name || '', amzStatus: a.amz_status || null, fc: '', inApp: true, appStatus: a.status,
                sentAt: a.created_at, shipped: a.units, received: null, appUnits: a.units, items: null, notOnAmazonList: true });
  }
  rows.sort((x, y) => (y.sentAt ? Date.parse(y.sentAt) : 0) - (x.sentAt ? Date.parse(x.sentAt) : 0) || String(y.id).localeCompare(String(x.id)));
  res.json({ ok: true, at: cache && cache.data ? cache.data.at : null, rows });
});

// Delete an invoice (and its line items)
// Deleting a checked-in invoice erases the record of stock already added, so
// it needs the owner. Staff can still delete a pending (bad) import.
async function ownerIfReceived(req, res, next) {
  const r = await pool.query('SELECT status FROM inv_invoices WHERE order_number=$1', [req.params.orderNumber]);
  if (r.rows[0] && r.rows[0].status === 'received') return ownerAuth(req, res, next);
  next();
}
app.post('/api/invoices/:orderNumber/delete', auth, ownerIfReceived, async (req, res) => {
  await pool.query('DELETE FROM inv_invoice_items WHERE order_number=$1', [req.params.orderNumber]);
  await pool.query('DELETE FROM inv_invoices WHERE order_number=$1', [req.params.orderNumber]);
  res.json({ ok: true });
});

// All shipments with their line items (for the Shipments page)
app.get('/api/all-shipments', auth, async (req, res) => {
  const ships = await pool.query(
    `SELECT shipment_id, shipment_name, status, created_at, received_at, has_discrepancy, amz_status, amz_status_at
     FROM inv_shipments ORDER BY created_at DESC LIMIT 200`);
  const items = await pool.query(
    `SELECT si.shipment_id, si.asin, si.qty, si.qty_received, p.name, p.sku, p.fnsku, p.image
     FROM inv_shipment_items si JOIN inv_products p ON p.asin = si.asin`);
  const byShip = {};
  for (const it of items.rows) {
    (byShip[it.shipment_id] = byShip[it.shipment_id] || []).push(it);
  }
  const out = ships.rows.map(s => ({ ...s, items: byShip[s.shipment_id] || [] }));
  // Shipments from another location: listed with their Amazon counts, marked,
  // and never offered the stock buttons (cancel / replace / costs).
  const prods = {};
  for (const p of (await pool.query('SELECT asin, name, sku, fnsku, image FROM inv_products')).rows) prods[p.asin] = p;
  for (const o of (await pool.query('SELECT * FROM inv_other_shipments ORDER BY created_at DESC')).rows) {
    const st = String(o.amz_status || '').toUpperCase();
    const recvd = ['CHECKED_IN', 'RECEIVING', 'CLOSED'].includes(st);
    const items = (o.items || []).map(it => ({ shipment_id: o.shipment_id, asin: it.asin, qty: it.shipped, qty_received: recvd ? it.received : null,
      name: (prods[it.asin] || {}).name || it.name || it.sku, sku: it.sku, fnsku: (prods[it.asin] || {}).fnsku || null, image: (prods[it.asin] || {}).image || null }));
    out.push({ shipment_id: o.shipment_id, shipment_name: o.shipment_name, status: recvd ? 'received' : 'in_transit', created_at: o.created_at,
      received_at: null, has_discrepancy: st === 'CLOSED' && items.some(i => i.qty_received != null && i.qty_received < i.qty),
      amz_status: o.amz_status, amz_status_at: o.updated_at, other: o.origin || 'Other location', items });
  }
  out.sort((x, y) => new Date(y.created_at) - new Date(x.created_at));
  res.json(out);
});

// ============================================================
// NEW SHIPMENT FROM THE APP (no Send to Amazon). lib/inbound.js has the
// order of steps ("pack later", like Source Correct): create the plan with
// just products + quantities, fetch the placement options with their fees,
// confirm one (→ FBA ID, the floor builds and labels as usual), then send
// the built boxes, then freight quotes and booking at the very end. The
// plan can be cancelled free until the destination is confirmed.
// Each Amazon step is an operation that can take a minute, so it runs in
// the background and the screen polls the plan row (status / step / error).
// Warehouse login, by the owner's choice (it used to be owner only, since it
// leads to placement and freight charges; the owner found the extra password
// unnecessary). The charges still need the amount typed and re-checked.
// ============================================================
const inboundLib = require('./lib/inbound');
const freightEst = require('./lib/freight-est');
const planJobs = new Set();
function runPlanJob(id, label, fn, stage, args) {
  if (planJobs.has(id)) return false;
  planJobs.add(id);
  (async () => {
    const step = async (t) => { await pool.query('UPDATE inv_inbound_plans SET step=$2, updated_at=now() WHERE id=$1', [id, t]); };
    try {
      await pool.query("UPDATE inv_inbound_plans SET status='working', error=NULL, step=$2, stage=$3, stage_args=$4, updated_at=now() WHERE id=$1", [id, label, stage || 'part1', args ? JSON.stringify(args) : null]);
      await fn(step);
    } catch (e) {
      console.error(`[Inbound] plan ${id} ${label} failed:`, e.message);
      await pool.query("UPDATE inv_inbound_plans SET status='error', error=$2, updated_at=now() WHERE id=$1", [id, String(e.message).slice(0, 2000)]).catch(() => {});
    } finally { planJobs.delete(id); }
  })();
  return true;
}
// Ship-from addresses for new shipments, each with its contact (Amazon needs
// a phone; freight quotes send the contact to the carrier). Picked from a
// dropdown per plan. The first one is the owner's (their words).
const SHIP_FROM_DEFAULT = [{ id: 'bell', company: 'Beauty is...(Urban Bliss Salon)', name: 'Elevate Commerce', line1: '5115 W Bell Rd', line2: 'Suite B (BACK)', city: 'Glendale', state: 'AZ', zip: '85308', country: 'US', contactName: 'Z Jelow', phone: '408-420-4040', email: 'elevatecommercegroup67@gmail.com' }];
const cleanShipFrom = (a, i) => ({ id: String(a.id || ('addr' + (i + 1))).replace(/[^\w-]/g, '').slice(0, 30) || ('addr' + (i + 1)),
  company: String(a.company || '').slice(0, 50), name: String(a.name || '').slice(0, 50), line1: String(a.line1 || '').slice(0, 120), line2: String(a.line2 || '').slice(0, 60), city: String(a.city || '').slice(0, 30),
  state: String(a.state || '').slice(0, 20), zip: String(a.zip || '').slice(0, 12), country: String(a.country || 'US').slice(0, 2).toUpperCase(),
  contactName: String(a.contactName || '').slice(0, 80), phone: String(a.phone || '').slice(0, 30), email: String(a.email || '').slice(0, 120),
  // No loading dock: the carrier must send a liftgate truck. Amazon's API has
  // no liftgate field, so the app reminds us to call the carrier after
  // booking (the pilot's truck came without one). On unless turned off.
  liftgate: a.liftgate !== false });
async function inboundSetup() {
  const r = await pool.query("SELECT data FROM inv_cache WHERE cache_key='pack_settings'");
  const d = (r.rows[0] && r.rows[0].data) || {};
  return { addresses: (d.inboundAddresses && d.inboundAddresses.length) ? d.inboundAddresses : SHIP_FROM_DEFAULT };
}
// The whole part-1 run, resuming from whatever is already done (so Retry
// after an error continues instead of creating a second plan).
async function planPart1(id, step) {
  let p = (await pool.query('SELECT * FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  const S = await packSettings();
  if (!p.plan_id) {
    const src = inboundLib.sourceAddress(p.ship_from, p.ship_from);
    if (src.error) throw new Error(src.error);
    // Ask Amazon which products need prep (we do it all, so: prep needed →
    // SELLER, none → NONE). If Amazon's lookup fails, the refusal fix below
    // still catches any product that needed it.
    if (!p.items.some(i => i.prepChecked)) {
      await step('Checking which products need prep…');
      try {
        const mp = process.env.AMAZON_MARKETPLACE_ID || 'ATVPDKIKX0DER', det = [];
        const mskus = [...new Set(p.items.map(i => i.msku))];
        for (let k = 0; k < mskus.length; k += 100) det.push(...((await amzInbound.listPrepDetails(mp, mskus.slice(k, k + 100))).mskuPrepDetails || []));
        const own = inboundLib.ownersFromPrepDetails(det);
        // Only fills an owner the product doesn't have yet: one Amazon insisted
        // on before (remembered on the product, amz_prep_owner) is not undone
        // by this guess — it put NONE back on the same products every plan
        // (owner 11/5, HAZ plan refused for 3 products).
        for (const i of p.items) {
          i.prepChecked = true;
          for (const [k, v] of Object.entries(own[i.msku] || {})) if (i[k] == null) i[k] = v;
        }
        await pool.query('UPDATE inv_inbound_plans SET items=$2 WHERE id=$1', [id, JSON.stringify(p.items)]);
      } catch (e) { console.error(`[Inbound] plan ${id} prep lookup failed:`, e.message); }
    }
    // A prep category the owner picked on the stopped plan (FBA_INB_0182, the
    // SKU had none at Amazon) is set at Amazon first — the "Choose the prep
    // category" step of Send to Amazon — then the plan is sent. Recorded per
    // item the moment Amazon accepts it, so Retry doesn't set it twice.
    const picks = {}; for (const i of p.items) if (i.prepCategory && !i.prepCatSent) picks[i.msku] = i.prepCategory;
    if (Object.keys(picks).length) {
      const mp = process.env.AMAZON_MARKETPLACE_ID || 'ATVPDKIKX0DER';
      const sug = (p.items.find(i => i.prepSuggest) || {}).prepSuggest || null;
      const pd = inboundLib.prepDetailsBody(mp, picks, sug);
      if (pd.error) throw new Error(pd.error);
      await step('Setting the prep category at Amazon…');
      // Amazon refusing the steps names the lists it takes (owner 12/1, SET
      // with the sticker only): send its list once, for the SKUs it named.
      let r;
      try { r = await amzInbound.setPrepDetails(pd.body); }
      catch (e) {
        const fix = inboundLib.prepTypesFromRefusal(e.message);
        const fixed = pd.body.mskuPrepDetails.map(d => fix[d.msku] ? { ...d, prepTypes: fix[d.msku] } : d);
        if (!Object.keys(fix).length || !fixed.some(d => fix[d.msku])) throw e;
        console.log(`[Inbound] plan ${id}: prep steps refused, sending Amazon's own: ${JSON.stringify(fix)}`);
        r = await amzInbound.setPrepDetails({ ...pd.body, mskuPrepDetails: fixed });
      }
      if (r && r.operationId) await amzInbound.waitOperation(r.operationId, { onProgress: step });
      for (const i of p.items) if (picks[i.msku]) {
        i.prepCatSent = true; i.needsPrepCat = false;
        // we do all prep: a real category needs an owner, NONE needs none
        i.prepOwner = i.prepCategory === 'NONE' ? 'NONE' : 'SELLER';
      }
      await pool.query('UPDATE inv_inbound_plans SET items=$2 WHERE id=$1', [id, JSON.stringify(p.items)]);
    }
    // Amazon names each product whose prep/label owner it won't accept
    // (inboundLib.ownerFixes); those are corrected, remembered on the product
    // for next time, and the plan is sent again — as long as each round fixes
    // something new (up to 8). It used to stop after 3 without saving the last
    // round's fixes, so with 12 products Retry hit the same refusal again.
    for (let attempt = 1; ; attempt++) {
      const pb = inboundLib.planBody({ name: p.name, items: p.items.map(i => ({ msku: i.msku, qty: i.qty, prepOwner: i.prepOwner, labelOwner: i.labelOwner, expiration: i.exp ? '20' + i.exp.slice(0, 2) + '-' + i.exp.slice(2, 4) + '-' + i.exp.slice(4, 6) : null })),
        source: src.address, marketplaceId: process.env.AMAZON_MARKETPLACE_ID || 'ATVPDKIKX0DER', prepOwner: p.prep_owner });
      if (pb.error) throw new Error(pb.error);
      await step(attempt > 1 ? 'Sending the plan again with the prep Amazon asked for…' : 'Creating the shipment plan at Amazon…');
      try {
        const r = await amzInbound.createPlan(pb.body);
        await pool.query('UPDATE inv_inbound_plans SET plan_id=$2 WHERE id=$1', [id, r.inboundPlanId]);
        // A plan Amazon refused at creation is dead: forget it so Retry makes a new one.
        let op;
        try { op = await amzInbound.waitOperation(r.operationId, { onProgress: step }); }
        catch (e) { await pool.query('UPDATE inv_inbound_plans SET plan_id=NULL WHERE id=$1', [id]); throw e; }
        // Warnings don't stop the plan (Amazon couldn't verify the address, …): keep them to show.
        const warn = inboundLib.opProblems(op).warnings;
        await pool.query('UPDATE inv_inbound_plans SET amz_warnings=$2 WHERE id=$1', [id, warn.length ? JSON.stringify(warn) : null]);
        p.plan_id = r.inboundPlanId;
        break;
      } catch (e) {
        // Expiration dates only the owner can give: mark the products (here and
        // on the product, so the New shipment screen asks next time) and stop.
        const needExp = inboundLib.expiryNeeded(e.message, p.items.map(i => i.msku));
        if (needExp.length) {
          const miss = p.items.filter(i => needExp.includes(i.msku));
          for (const i of miss) { i.needsExp = true; await pool.query('UPDATE inv_products SET amz_needs_exp=true WHERE asin=$1', [i.asin]); }
          await pool.query('UPDATE inv_inbound_plans SET items=$2 WHERE id=$1', [id, JSON.stringify(p.items)]);
          throw new Error('Amazon needs the expiration date for: ' + miss.map(i => (i.name || i.msku).slice(0, 60) + ' (' + i.msku + ')').join(', ') + '. Type it below and press Save & retry.');
        }
        // No prep category at Amazon for a SKU (FBA_INB_0182; owner 11/5, two
        // Awapuhi 5.1 oz): only the owner can choose, since the category sets
        // what the floor does to each unit. Marked here, pre-filled with the
        // category most of our other SKUs carry, and the plan stops; Save &
        // retry sets it at Amazon (above) and sends the plan again.
        // Over Amazon's room for a storage type (FBA_INB_0132): the app's
        // pre-check didn't catch it, so its room-left figure is older than what
        // Amazon counts now (or was never entered). Remembered on the capacity
        // settings so the bar says so until the room is re-entered; the plan
        // stops with its lines editable (quantities & retry) and the bucket's
        // numbers (/api/inbound/plans/:id/fit).
        const overKind = inboundLib.capacityRefused(e.message);
        if (overKind) {
          try {
            const prev = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_capacity'")).rows[0] || {}).data || {};
            await saveCache('fba_capacity', Object.assign({}, prev, { refused: { kind: overKind, at: new Date().toISOString(), plan: id } }));
          } catch (e2) { console.error('[Inbound] capacity refusal not saved:', e2.message); }
          const said = (e.message.match(/exceeds the allowed volume for [A-Z _-]+ storage\.?/i) || [''])[0];
          throw new Error(`Amazon says this plan is over your room for ${capacity.KIND_LABEL[overKind].toUpperCase()} storage${said ? ' (FBA_INB_0132: ' + said + ')' : ''}. The app's room-left figure for it is out of date, since the check here passed: read Seller Central → Capacity Monitor → Maximum shipment, tap Set room left, then cut the lines below and press Save quantities & retry.`);
        }
        const noCat = inboundLib.prepCategoryMissing(e.message, p.items.map(i => i.msku));
        if (noCat.length) {
          let sug = null;
          try {
            const mp = process.env.AMAZON_MARKETPLACE_ID || 'ATVPDKIKX0DER', det = [];
            const all = (await pool.query("SELECT DISTINCT sku FROM inv_products WHERE sku IS NOT NULL AND sku <> ''")).rows.map(r => r.sku);
            for (let k = 0; k < all.length && k < 400; k += 100) det.push(...((await amzInbound.listPrepDetails(mp, all.slice(k, k + 100))).mskuPrepDetails || []));
            sug = inboundLib.prepCategorySuggest(det);
          } catch (e2) { console.error(`[Inbound] plan ${id} prep suggestion skipped:`, e2.message); }
          const miss = p.items.filter(i => noCat.includes(i.msku));
          for (const i of miss) { i.needsPrepCat = true; i.prepCategory = null; i.prepCatSent = false; if (sug) i.prepSuggest = sug; }
          await pool.query('UPDATE inv_inbound_plans SET items=$2 WHERE id=$1', [id, JSON.stringify(p.items)]);
          throw new Error('Amazon has no prep category for: ' + miss.map(i => (i.name || i.msku).slice(0, 60) + ' (' + i.msku + ')').join(', ') + '. Pick one below and press Save & retry — the app sets it at Amazon and sends the plan again.');
        }
        const fix = inboundLib.ownerFixes(e.message, p.items.map(i => i.msku));
        const hit = p.items.filter(i => fix[i.msku] && Object.entries(fix[i.msku]).some(([k, v]) => i[k] !== v));
        if (!hit.length) throw e;
        for (const i of hit) {
          Object.assign(i, fix[i.msku]);
          await pool.query('UPDATE inv_products SET amz_prep_owner=COALESCE($2, amz_prep_owner), amz_label_owner=COALESCE($3, amz_label_owner) WHERE asin=$1', [i.asin, fix[i.msku].prepOwner || null, fix[i.msku].labelOwner || null]);
        }
        await pool.query('UPDATE inv_inbound_plans SET items=$2 WHERE id=$1', [id, JSON.stringify(p.items)]);
        if (attempt >= 8) throw e;
      }
    }
  }
  if (!p.placement) {
    await step('Getting destination options and fees from Amazon…');
    const gp = await amzInbound.generatePlacementOptions(p.plan_id);
    await amzInbound.waitOperation(gp.operationId, { onProgress: step });
    const opts = inboundLib.placementSummary(await amzInbound.listPlacementOptions(p.plan_id));
    if (!opts.length) throw new Error('Amazon offered no destination option for this plan.');
    // Where each option sends the boxes (warehouse codes) — one read per shipment.
    for (const o of opts) {
      // Warehouse code plus its city/state (the owner can't place "IAH3"),
      // remembered with the other warehouse addresses for next time.
      o.destinations = []; o.places = [];
      for (const shId of o.shipmentIds.slice(0, 8)) {
        try {
          const sh = await amzInbound.getShipment(p.plan_id, shId);
          const d = sh.destination || {}, a = d.address || {};
          o.destinations.push(d.warehouseId || '?');
          o.places.push({ fc: d.warehouseId || '?', city: a.city || '', state: a.stateOrProvinceCode || '' });
          if (d.warehouseId && a.addressLine1) {
            const mem = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fc_addresses'")).rows[0];
            const m = (mem && mem.data) || {};
            if (!m[d.warehouseId]) await saveCache('fc_addresses', Object.assign(m, { [d.warehouseId]: { name: a.name || '', line1: a.addressLine1, line2: a.addressLine2 || '', city: a.city || '', state: a.stateOrProvinceCode || '', zip: a.postalCode || '', country: a.countryCode || 'US' } }));
          }
        } catch (e) { o.destinations.push('?'); o.places.push({ fc: '?', city: '', state: '' }); }
      }
    }
    await pool.query('UPDATE inv_inbound_plans SET placement=$2 WHERE id=$1', [id, JSON.stringify(opts)]);
    p.placement = opts;
  }
  if (p.placement.some(o => !o.guess || o.guess.freight === undefined)) await guessPallets(id, step);
  await pool.query("UPDATE inv_inbound_plans SET status='placement', step=NULL, updated_at=now() WHERE id=$1", [id]);
}
// Pallet GUESS for each destination option, so a 5-warehouse split can be
// seen as 5+ small pallets next to one big shipment before confirming. Our
// own math only (inboundLib.estimatePallets: each product's saved case or
// Amazon package size + unit weight, the floor's pallet limits); nothing is
// sent to Amazon. The real pallets come from the floor at the end.
async function guessPallets(id, step) {
  const p = (await pool.query('SELECT * FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  const S = await packSettings();
  const cols = 'asin, sku, unit_weight_lb::float AS unit_lb, cuft::float AS cuft, case_qty, case_len::float AS len, case_wid::float AS wid, case_hgt::float AS hgt';
  const load = async () => (await pool.query(`SELECT ${cols} FROM inv_products WHERE asin = ANY($1)`, [p.items.map(i => i.asin)])).rows;
  let prods = await load();
  const need = prods.filter(r => !(r.unit_lb > 0) || !(r.cuft > 0 || (r.case_qty > 0 && r.len > 0))).map(r => r.asin);
  if (need.length) {
    await step('Getting product sizes from Amazon…');
    try {
      const dims = await getItemDimensions(need);
      for (const a of need) {
        const r = dims[a] || {}; if (r.error) continue;
        const cf = capacity.cubicFeet(r.dimensions), lb = capacity.unitWeightLb(r.dimensions);
        if (cf) await pool.query('UPDATE inv_products SET cuft=$2, cuft_at=now(), cuft_error=NULL WHERE asin=$1', [a, cf]);
        if (lb) await pool.query("UPDATE inv_products SET unit_weight_lb=$2, unit_weight_src='amazon' WHERE asin=$1 AND COALESCE(unit_weight_src,'') <> 'manual'", [a, lb]);
      }
      prods = await load();
    } catch (e) { console.error(`[Inbound] plan ${id} sizes:`, e.message); }
  }
  const bySku = {}; for (const i of p.items) { const r = prods.find(x => x.asin === i.asin); if (r) bySku[i.msku] = r; }
  const cal = await freightCalibration(S);
  const from = { city: (p.ship_from || {}).city, state: (p.ship_from || {}).state };
  const opts = p.placement || [];
  for (let k = 0; k < opts.length; k++) {
    const o = opts[k];
    await step(`Working out pallets for option ${k + 1} of ${opts.length}…`);
    try {
      const ships = [];
      for (let j = 0; j < o.shipmentIds.length; j++) {
        const items = await amzInbound.listShipmentItems(p.plan_id, o.shipmentIds[j]);
        const lines = items.map(it => { const r = bySku[it.msku] || {}; return { msku: it.msku, units: Number(it.quantity) || 0, unitLb: r.unit_lb, cuft: r.cuft, perBox: r.case_qty, len: r.len, wid: r.wid, hgt: r.hgt }; });
        const est = inboundLib.estimatePallets(lines, S);
        const fr = freightEst.estimate(est.pallets, from, (o.places || [])[j] || {}, cal.k);
        ships.push({ units: lines.reduce((t, l) => t + l.units, 0), pallets: est.pallets.length, weight: est.pallets.reduce((t, x) => t + x.weight, 0), missing: est.missing,
          freight: fr ? fr.cost : null, miles: fr ? fr.miles : null });
      }
      o.guess = { ships, pallets: ships.reduce((t, x) => t + x.pallets, 0), weight: ships.reduce((t, x) => t + x.weight, 0), missing: [...new Set(ships.flatMap(x => x.missing))],
        freight: ships.every(x => x.freight != null) ? ships.reduce((t, x) => t + x.freight, 0) : null, calibratedOn: cal.n };
    } catch (e) { o.guess = { error: String(e.message).slice(0, 200) }; }
    await pool.query('UPDATE inv_inbound_plans SET placement=$2 WHERE id=$1', [id, JSON.stringify(opts)]);
  }
}
// Our own shipments' real freight (settlement, per shipment) against the
// rough rate model, so the estimate leans on what we actually pay: 2D
// Production shipments with a known warehouse, their boxes on pallets.
async function freightCalibration(S) {
  try {
    const rows = (await pool.query(`SELECT ps.shipment_id, ps.ship_to, ps.ship_from, ps.pallets AS measured, c.amount::float AS actual
      FROM inv_pack_shipments ps JOIN inv_shipment_costs c ON c.shipment_id = ps.shipment_id AND c.kind = 'freight' AND c.amount > 0
      WHERE ps.ship_to IS NOT NULL
        -- UPS small parcel is priced per box, not per pallet: it would skew the LTL model
        AND NOT EXISTS (SELECT 1 FROM inv_inbound_plans ip, jsonb_array_elements(COALESCE(ip.shipments, '[]'::jsonb)) e
                        WHERE e->>'fba' = ps.shipment_id AND e->'booked'->>'mode' = 'spd')
      ORDER BY ps.created_at DESC LIMIT 60`)).rows;
    const samples = [];
    for (const r of rows) {
      const boxes = (await pool.query("SELECT pallet_no, weight_lb::float AS weight_lb, len::float AS len, wid::float AS wid, hgt::float AS hgt, items FROM inv_pack_boxes WHERE shipment_id=$1 AND jsonb_array_length(items) > 0", [r.shipment_id])).rows;
      if (!boxes.length) continue;
      const mi = freightEst.miles({ city: (r.ship_from || {}).city, state: (r.ship_from || {}).state }, { city: r.ship_to.city, state: r.ship_to.state });
      if (mi == null) continue;
      samples.push({ actual: r.actual, miles: mi, pallets: inboundLib.floorPallets(boxes, S, r.measured) });
    }
    return freightEst.calibrate(samples);
  } catch (e) { console.error('[Inbound] freight calibration:', e.message); return { k: 1, n: 0 }; }
}
app.post('/api/inbound/plans/:id/guess', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const p = (await pool.query('SELECT status FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  if (p.status !== 'placement') return res.status(409).json({ ok: false, error: 'Only while picking a destination.' });
  res.json({ ok: true, started: runPlanJob(id, 'Working out pallets…', (step) => planPart1(id, step), 'part1') });
});
// No freight estimate per destination option: Amazon only quotes freight
// after a placement option is confirmed (FBA_INB_0344 "No placement option
// was confirmed" on the owner's first real plan), and confirming locks the
// destination. Freight is quoted at the end, from the floor's pallets.
app.get('/api/inbound/setup', auth, async (req, res) => { res.json({ ok: true, ...(await inboundSetup()) }); });
app.post('/api/inbound/setup', auth, async (req, res) => {
  const b = req.body || {};
  if (!Array.isArray(b.addresses) || !b.addresses.length || b.addresses.length > 20) return res.status(400).json({ ok: false, error: 'Send the list of ship-from addresses.' });
  const list = b.addresses.map(cleanShipFrom);
  const bad = list.find(a => inboundLib.sourceAddress(a, a).error);
  if (bad) return res.status(400).json({ ok: false, error: (bad.name || 'An address') + ': ' + inboundLib.sourceAddress(bad, bad).error });
  const prev = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='pack_settings'")).rows[0];
  await saveCache('pack_settings', Object.assign({}, prev ? prev.data : {}, { inboundAddresses: list }));
  res.json({ ok: true, ...(await inboundSetup()) });
});
app.get('/api/inbound/plans', auth, async (req, res) => {
  // asins: what each plan holds, so New shipment can warn before the same
  // prepped units are pulled into a second open plan.
  const r = await pool.query(`SELECT id, name, status, step, error, plan_id, created_at, updated_at,
      (SELECT COALESCE(SUM((i->>'qty')::int),0) FROM jsonb_array_elements(items) i)::int AS units, jsonb_array_length(items) AS skus,
      (SELECT COALESCE(jsonb_agg(i->>'asin'),'[]'::jsonb) FROM jsonb_array_elements(items) i) AS asins,
      -- Every shipment Finished on the floor: the next step is sending the
      -- box info (the owner finished one and couldn't tell what came next).
      (status = 'building' AND jsonb_array_length(COALESCE(shipments,'[]'::jsonb)) > 0 AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(shipments) x LEFT JOIN inv_pack_shipments ps ON ps.shipment_id = x->>'fba'
         WHERE ps.shipment_id IS NULL OR ps.status = 'packing')) AS floor_done
    FROM inv_inbound_plans WHERE status <> 'cancelled' ORDER BY created_at DESC LIMIT 100`);
  res.json({ ok: true, plans: r.rows });
});
// FREIGHT LOG (owner 11/8, "are you keeping track of our freight costs with
// each shipment so we can improve the estimates … split and save on
// placement fees, or pay the fee and ship to the closest FC?"). The
// bookkeeping was there (saveBookedCost per shipment, the settlement's
// billed amount on top, freightCalibration's median over the last 60) but
// nothing showed it. Per confirmed plan: the option taken (warehouses,
// placement fee, estimate → booked → billed per shipment, pallets, miles)
// and the cheapest estimated single-warehouse and split options it was
// chosen over, so the owner can see which way has been paying off.
app.get('/api/inbound/freight-log', auth, async (req, res) => {
  const S = await packSettings();
  const cal = await freightCalibration(S);
  const plans = (await pool.query(`SELECT id, name, created_at, placement, placement_id, shipments, confirmed, items FROM inv_inbound_plans
    WHERE placement_confirmed_at IS NOT NULL AND status <> 'cancelled' AND jsonb_typeof(shipments) = 'array' ORDER BY created_at DESC LIMIT 60`)).rows;
  const fbas = plans.flatMap(p => (p.shipments || []).map(s => s.fba)).filter(Boolean);
  const costs = {};
  for (const r of (await pool.query("SELECT shipment_id, kind, amount::float AS amount, source FROM inv_shipment_costs WHERE shipment_id = ANY($1) AND kind IN ('freight','placement')", [fbas])).rows)
    (costs[r.shipment_id] = costs[r.shipment_id] || {})[r.kind] = { amount: r.amount, source: r.source };
  const fcMem = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fc_addresses'")).rows[0] || {}).data || {};
  const out = [];
  for (const p of plans) {
    const opts = p.placement || [], chosen = opts.find(o => o.placementOptionId === p.placement_id) || {};
    const units = (p.items || []).reduce((n, i) => n + (Number(i.qty) || 0), 0);
    const tot = o => o.guess && o.guess.freight != null ? (o.fee || 0) + o.guess.freight : null;
    const single = opts.filter(o => o.shipments === 1 && tot(o) != null).sort((a, b) => tot(a) - tot(b))[0] || null;
    const split = opts.filter(o => o.shipments > 1 && tot(o) != null).sort((a, b) => tot(a) - tot(b))[0] || null;
    const ships = (p.shipments || []).map((sh, j) => {
      const g = (chosen.guess && chosen.guess.ships && chosen.guess.ships[j]) || {};
      const c = costs[sh.fba] || {};
      const billed = c.freight && c.freight.source === 'actual' ? c.freight.amount : null;
      const booked = sh.booked && sh.booked.cost > 0 ? sh.booked.cost : (c.freight && c.freight.source === 'amazon' ? c.freight.amount : null);
      const real = (sh.pallets || []).length || null;
      return { fba: sh.fba, fc: sh.fc, city: (fcMem[sh.fc] || {}).city || sh.city || '', state: (fcMem[sh.fc] || {}).state || sh.state || '',
        units: sh.units || g.units || null, palletsEst: g.pallets || null, palletsReal: real, miles: g.miles || null,
        est: g.freight != null ? g.freight : null, booked, billed, carrier: sh.booked ? sh.booked.carrier : null };
    });
    const freightReal = ships.every(s => s.billed != null || s.booked != null) ? ships.reduce((n, s) => n + (s.billed != null ? s.billed : s.booked), 0) : null;
    out.push({ id: p.id, name: p.name, at: p.created_at, units, warehouses: ships.length, fee: chosen.fee || 0,
      est: chosen.guess && chosen.guess.freight != null ? chosen.guess.freight : null, freight: freightReal, booked: !!(p.confirmed && p.confirmed.shipments && p.confirmed.shipments.length),
      total: freightReal != null ? Math.round(((chosen.fee || 0) + freightReal) * 100) / 100 : null, ships,
      single: single ? { fee: single.fee || 0, est: single.guess.freight, total: tot(single), fc: (single.destinations || [])[0] || null } : null,
      split: split ? { fee: split.fee || 0, est: split.guess.freight, total: tot(split), warehouses: split.shipments } : null });
  }
  res.json({ ok: true, cal, plans: out });
});
app.get('/api/inbound/plans/:id', auth, async (req, res) => {
  const p = (await pool.query('SELECT * FROM inv_inbound_plans WHERE id=$1', [parseInt(req.params.id, 10) || 0])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  // City/state for each warehouse code (plans made before it was stored, and
  // the confirmed shipments), from the remembered warehouse addresses.
  const fcMem = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fc_addresses'")).rows[0] || {}).data || {};
  const place = (fc) => ({ fc, city: (fcMem[fc] || {}).city || '', state: (fcMem[fc] || {}).state || '' });
  for (const o of p.placement || []) if (!o.places || o.places.some(x => !x.city)) o.places = (o.destinations || []).map((fc, k) => (o.places && o.places[k] && o.places[k].city) ? o.places[k] : place(fc));
  for (const sh of p.shipments || []) if (sh.fc) { const x = place(sh.fc); sh.city = x.city; sh.state = x.state; }
  // While the floor builds: each shipment's progress in 2D Production.
  if (p.status === 'building' || (p.status === 'error' && p.stage === 'boxes')) {
    for (const sh of p.shipments || []) {
      const ps = (await pool.query('SELECT status, amz FROM inv_pack_shipments WHERE shipment_id=$1', [sh.fba])).rows[0];
      if (!ps) { sh.floor = { missing: true }; continue; }
      const boxes = await floorBoxes(sh.fba, (ps.amz && ps.amz.items) || []);
      sh.floor = { finished: ps.status !== 'packing', boxes: boxes.length, rows: builtVsShipment((ps.amz && ps.amz.items) || [], boxes).rows };
    }
  }
  res.json({ ok: true, plan: { ...p, running: planJobs.has(p.id) } });
});
// Fill blank seller SKUs from Amazon's FBA inventory rows (sku, asin,
// fnSku). The sync saved FNSKUs from these rows but never the SKU, so a
// product could have its FNSKU and still read "no seller SKU on file" and
// block a new shipment (Tea Tree Special Color Conditioner, X005APN7H9).
// Only blanks are filled; the FNSKU match wins when an ASIN has several SKUs.
async function fillBlankSkus(fba) {
  let n = 0;
  for (const sku in fba) {
    const f = fba[sku]; if (!sku) continue;
    let r = f.fnSku ? await pool.query("UPDATE inv_products SET sku=$1 WHERE (sku IS NULL OR sku='') AND UPPER(fnsku)=UPPER($2) RETURNING asin", [sku, f.fnSku]) : { rowCount: 0 };
    if (!r.rowCount && f.asin) r = await pool.query("UPDATE inv_products SET sku=$1 WHERE (sku IS NULL OR sku='') AND asin=$2 AND NOT EXISTS (SELECT 1 FROM inv_products WHERE sku=$1) RETURNING asin", [sku, f.asin]);
    n += r.rowCount;
  }
  return n;
}
// items: [{ asin, qty, exp? }]; each product needs a seller SKU.
app.post('/api/inbound/plans', auth, async (req, res) => {
  const b = req.body || {};
  const want = (Array.isArray(b.items) ? b.items : []).filter(i => i && i.asin && parseInt(i.qty, 10) > 0);
  if (!want.length) return res.status(400).json({ ok: false, error: 'Add at least one product with a quantity.' });
  for (const i of want) if (badQty(parseInt(i.qty, 10))) return res.status(400).json({ ok: false, error: `${i.asin}: quantity ${i.qty} isn't valid.` });
  const setup = await inboundSetup();
  const from = setup.addresses.find(a => a.id === b.addressId) || setup.addresses[0];
  const src = inboundLib.sourceAddress(from, from);
  if (src.error) return res.status(400).json({ ok: false, error: src.error });
  const prods = (await pool.query(`SELECT asin, name, sku, fnsku, amz_prep_owner, amz_label_owner, amz_needs_exp FROM inv_products WHERE asin = ANY($1)`, [want.map(i => i.asin)])).rows;
  // A product without a seller SKU: ask Amazon for it once before refusing.
  if (prods.some(p => !p.sku)) {
    try {
      if (await fillBlankSkus(await getFbaInventory())) {
        const again = (await pool.query(`SELECT asin, sku FROM inv_products WHERE asin = ANY($1)`, [prods.map(p => p.asin)])).rows;
        for (const p of prods) { const x = again.find(y => y.asin === p.asin); if (x && x.sku) p.sku = x.sku; }
      }
    } catch (e) { console.error('[Inbound] SKU lookup failed:', e.message); }
  }
  const by = {}; prods.forEach(p => by[p.asin] = p);
  const items = [], problems = [];
  for (const i of want) {
    const p = by[i.asin];
    if (!p) { problems.push(`${i.asin} isn't in the catalog.`); continue; }
    if (!p.sku) { problems.push(`${p.name || p.asin}: no seller SKU on file, and Amazon's FBA inventory doesn't list one for it. Add the SKU on its On Hand card (or check the listing exists in Seller Central).`); continue; }
    // Boxes are built later (pack later), so only the product and quantity are needed here.
    const exp = i.exp ? pack.normExp(i.exp) : null;
    if (i.exp && !exp) { problems.push(`${p.name || p.asin}: expiration isn't a real date.`); continue; }
    if (!exp && p.amz_needs_exp) { problems.push(`${p.name || p.asin}: Amazon requires an expiration date for this product.`); continue; }
    // Prep/label owner Amazon insisted on last time for this product (see planPart1).
    items.push({ asin: p.asin, msku: p.sku, fnsku: p.fnsku, name: p.name, qty: parseInt(i.qty, 10), exp,
      ...(p.amz_prep_owner ? { prepOwner: p.amz_prep_owner } : {}), ...(p.amz_label_owner ? { labelOwner: p.amz_label_owner } : {}) });
  }
  if (problems.length) return res.status(400).json({ ok: false, error: problems.join(' ') });
  // The checks Source Correct runs before "Submit plan" (inboundLib.planChecks):
  // a stranded SKU (no active offer) makes Amazon refuse the whole plan, after
  // a wait. Stranded = Amazon's own list, refreshed each morning; a SKU Amazon
  // answers 404 for isn't a listing at all. A failed lookup never blocks.
  const stuck = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='stuck_stock'")).rows[0] || {}).data || {};
  const missing = [];
  try {
    const seller = await ourSellerId();
    if (seller) for (const i of items) { const l = await getListingPrice(seller, i.msku).catch(() => null); if (l && l.found === false) missing.push(i.msku); }
  } catch (e) { console.error('[Inbound] listing check skipped:', e.message); }
  // The stranded list is the morning's: once a stranded listing is fixed in
  // Seller Central, "Send anyway" (skipStranded) sends it (Amazon decides).
  const pre = inboundLib.planChecks(items, b.skipStranded ? [] : (stuck.stranded || []), missing);
  if (pre.length) return res.status(400).json({ ok: false, error: pre.join(' '), problems: pre,
    canSkipStranded: !b.skipStranded && !inboundLib.planChecks(items, [], missing).length, strandedAt: stuck.at || null });
  // Capacity (owner 11/5: Amazon refused a plan with FBA_INB_0132, aerosol
  // volume over the limit, after every other step had run): each bucket's
  // cubic feet against the room left, aerosol apart from flammable. Refused
  // with the lines to cut; "Send anyway" (force) skips it when Seller
  // Central shows more room than the app thinks. lib/capacity.js planFit.
  if (!b.force) {
    try {
      const fit = capacity.planFit(items, await capacityNow());
      if (fit.problems.length) return res.status(400).json({ ok: false, error: fit.problems.join(' '), problems: fit.problems, capacity: true, fit: { over: fit.over, noLimit: fit.noLimit } });
    } catch (e) { console.error('[Inbound] capacity check skipped:', e.message); }
  }
  // Prep owner is worked out per product (Amazon's prep data, planPart1); NONE is only the default.
  const prep = b.prepOwner === 'SELLER' ? 'SELLER' : 'NONE';
  const r = await pool.query('INSERT INTO inv_inbound_plans(name, items, prep_owner, ship_from) VALUES($1,$2,$3,$4) RETURNING id', [String(b.name || '').trim().slice(0, 40) || await defaultPlanName(), JSON.stringify(items), prep, JSON.stringify(from)]);
  const id = r.rows[0].id;
  runPlanJob(id, 'Starting…', (step) => planPart1(id, step));
  res.json({ ok: true, id });
});
// Expiration dates Amazon asked for on a plan that stopped before it was
// created; saved, then the plan is sent again.
app.post('/api/inbound/plans/:id/exp', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  if (planJobs.has(id)) return res.status(409).json({ ok: false, error: 'Amazon is still working on this plan.' });
  const p = (await pool.query('SELECT status, plan_id, items FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  if (p.status !== 'error' || p.plan_id) return res.status(409).json({ ok: false, error: 'Expiration dates can only be changed before Amazon accepts the plan.' });
  const given = (req.body && req.body.exp) || {};
  for (const i of p.items) {
    if (given[i.msku] == null || given[i.msku] === '') continue;
    const e = pack.normExp(given[i.msku]);
    if (!e) return res.status(400).json({ ok: false, error: `${i.name || i.msku}: "${String(given[i.msku]).slice(0, 20)}" isn't a real date (use MM/DD/YYYY).` });
    i.exp = e;
  }
  const still = p.items.filter(i => i.needsExp && !i.exp);
  if (still.length) return res.status(400).json({ ok: false, error: 'Still needs a date: ' + still.map(i => i.name || i.msku).join(', ') });
  await pool.query('UPDATE inv_inbound_plans SET items=$2 WHERE id=$1', [id, JSON.stringify(p.items)]);
  runPlanJob(id, 'Sending the plan again…', (step) => planPart1(id, step), 'part1');
  res.json({ ok: true });
});
// Prep categories the owner picked for SKUs Amazon has none for (FBA_INB_0182);
// saved on the plan's items, then part 1 runs again: it sets them at Amazon
// and sends the plan. { cat: { msku: 'LIQUID' | 'NONE' | ... } }
// What goes to one warehouse of a destination option (owner 12/2: "one of
// the shipments is for 9 units. how do i find out what the 9 units are").
// Amazon's own list for that shipment, named from the plan; hazmat marked
// (a small separate shipment to the same FC is usually the dangerous goods).
app.get('/api/inbound/plans/:id/shipment-items/:sid', auth, async (req, res) => {
  const p = (await pool.query('SELECT plan_id, placement, items FROM inv_inbound_plans WHERE id=$1', [parseInt(req.params.id, 10) || 0])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'No such plan.' });
  const sid = String(req.params.sid || '');
  if (!(p.placement || []).some(o => (o.shipmentIds || []).includes(sid))) return res.status(404).json({ ok: false, error: 'That shipment isn\'t one of this plan\'s options.' });
  const got = await amzInbound.listShipmentItems(p.plan_id, sid);
  const byMsku = {}; for (const i of p.items || []) byMsku[i.msku] = i;
  const asins = [...new Set(got.map(it => it.asin || (byMsku[it.msku] || {}).asin).filter(Boolean))];
  const prod = {}; if (asins.length) (await pool.query('SELECT asin, name, hazmat FROM inv_products WHERE asin = ANY($1)', [asins])).rows.forEach(r => { prod[r.asin] = r; });
  const items = got.map(it => { const asin = it.asin || (byMsku[it.msku] || {}).asin || null, pr = prod[asin] || {};
    return { msku: it.msku, asin, name: pr.name || (byMsku[it.msku] || {}).name || it.msku, qty: Number(it.quantity) || 0, hazmat: !!pr.hazmat }; })
    .sort((a, b) => b.qty - a.qty);
  res.json({ ok: true, items });
});
app.post('/api/inbound/plans/:id/prepcat', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  if (planJobs.has(id)) return res.status(409).json({ ok: false, error: 'Amazon is still working on this plan.' });
  const p = (await pool.query('SELECT status, plan_id, items FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  if (p.status !== 'error' || p.plan_id) return res.status(409).json({ ok: false, error: 'Prep categories can only be set before Amazon accepts the plan.' });
  const given = (req.body && req.body.cat) || {};
  for (const i of p.items) {
    if (!given[i.msku]) continue;
    const c = inboundLib.PREP_CATEGORIES.find(x => x.id === String(given[i.msku]).toUpperCase());
    if (!c) return res.status(400).json({ ok: false, error: `${i.name || i.msku}: "${String(given[i.msku]).slice(0, 20)}" isn't a prep category.` });
    i.prepCategory = c.id; i.prepCatSent = false;
  }
  const still = p.items.filter(i => i.needsPrepCat && !i.prepCategory);
  if (still.length) return res.status(400).json({ ok: false, error: 'Still needs a prep category: ' + still.map(i => i.name || i.msku).join(', ') });
  await pool.query('UPDATE inv_inbound_plans SET items=$2 WHERE id=$1', [id, JSON.stringify(p.items)]);
  runPlanJob(id, 'Setting the prep category at Amazon…', (step) => planPart1(id, step), 'part1');
  res.json({ ok: true });
});
// The stopped plan's lines against the capacity the app knows (planFit):
// per line its bucket, cu ft and how many would fit alone, per bucket the
// room left — so the owner cuts the right line without leaving the plan.
app.get('/api/inbound/plans/:id/fit', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const p = (await pool.query('SELECT items FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  const c = await capacityNow();
  const fit = capacity.planFit(p.items, c);
  const lines = p.items.map(i => ({ msku: i.msku, asin: i.asin, name: i.name, qty: i.qty, kind: c.kind[i.asin] || 'standard', kindSrc: c.kindSrc[i.asin] || 'none', cuft: c.cuft[i.asin] || null }));
  const buckets = {};
  for (const k of capacity.KINDS) buckets[k] = { limit: c.limit[k] || null, used: c.used[k] || 0, room: c.limit[k] ? c.limit[k] - (c.used[k] || 0) : null, add: lines.filter(l => l.kind === k && l.cuft).reduce((n, l) => n + l.cuft * l.qty, 0) };
  res.json({ ok: true, lines, buckets, over: fit.over, noLimit: fit.noLimit, setAt: c.limit.setAt || null, refused: c.limit.refused || null });
});
// New quantities for a plan that stopped before Amazon accepted it (over
// capacity, or any other refusal): { qty: { msku: n } }, 0 removes the line;
// then part 1 runs again. Nothing at Amazon yet, so nothing to cancel.
app.post('/api/inbound/plans/:id/items', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  if (planJobs.has(id)) return res.status(409).json({ ok: false, error: 'Amazon is still working on this plan.' });
  const p = (await pool.query('SELECT status, plan_id, items FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  if (p.status !== 'error' || p.plan_id) return res.status(409).json({ ok: false, error: 'Quantities can only be changed before Amazon accepts the plan.' });
  const given = (req.body && req.body.qty) || {};
  const items = [];
  for (const i of p.items) {
    if (given[i.msku] == null || given[i.msku] === '') { items.push(i); continue; }
    const q = parseInt(given[i.msku], 10);
    if (q === 0) continue;
    if (badQty(q)) return res.status(400).json({ ok: false, error: `${i.name || i.msku}: quantity ${String(given[i.msku]).slice(0, 12)} isn't valid.` });
    items.push(Object.assign({}, i, { qty: q }));
  }
  if (!items.length) return res.status(400).json({ ok: false, error: 'Every line was removed — cancel the plan instead.' });
  await pool.query('UPDATE inv_inbound_plans SET items=$2 WHERE id=$1', [id, JSON.stringify(items)]);
  runPlanJob(id, 'Sending the plan again…', (step) => planPart1(id, step), 'part1');
  res.json({ ok: true, lines: items.length, units: items.reduce((n, i) => n + i.qty, 0) });
});
// The categories for the picker, with what each means on the floor.
app.get('/api/inbound/prep-categories', auth, (req, res) => res.json({ ok: true, categories: inboundLib.PREP_CATEGORIES }));
// Remove a plan from the app only: for one already cancelled or deleted in
// Seller Central after its destination was confirmed (Cancel here refuses
// then, since it would call Amazon). No Amazon call, no stock change; its
// shipments stay in 2D Production (delete them there if wanted).
// Plan names (owner 11/18: "the names are funky, shipment 28?"): a plan
// created with no name showed as "Plan <id>" (the database row number) and
// its shipments as "App shipment (1/2)". A blank name now becomes the day it
// was made, in Arizona, the way the owner names them by hand ("11/5/2026"),
// with " #2", " #3" for a second plan that day; any plan can be renamed (✎),
// and its shipments in Shipment Production take the new name, keeping their
// "(1/2)". Plans saved before this get their date once at start.
const azDay = t => new Date(t || Date.now()).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric', timeZone: 'America/Phoenix' });
async function defaultPlanName(at, db = pool) {
  const day = azDay(at);
  const { rows } = await db.query("SELECT name FROM inv_inbound_plans WHERE name = $1 OR name LIKE $2", [day, day + ' #%']);
  const used = new Set(rows.map(r => r.name));
  if (!used.has(day)) return day;
  let n = 2;
  while (used.has(day + ' #' + n)) n++;
  return day + ' #' + n;
}
async function renamePlanShipments(db, planId, name) {
  // the " (1/2)" a split plan's shipments carry stays on the end
  await db.query(`UPDATE inv_pack_shipments SET name = $2 || COALESCE(substring(name from $3), '')
    WHERE amz->>'planRow' = $1::text`, [String(planId), name, ' \\(\\d+/\\d+\\)$']);
}
async function nameUnnamedPlans() {
  try {
    const { rows } = await pool.query("SELECT id, created_at FROM inv_inbound_plans WHERE name IS NULL OR btrim(name) = '' ORDER BY id");
    for (const p of rows) {
      await withTx(async (db) => {
        const name = await defaultPlanName(p.created_at, db);
        await db.query('UPDATE inv_inbound_plans SET name=$2 WHERE id=$1', [p.id, name]);
        await renamePlanShipments(db, p.id, name);
      });
    }
    if (rows.length) console.log('[Inbound] named ' + rows.length + ' unnamed plan(s) by date');
  } catch (e) { console.error('[Inbound] naming plans failed (non-fatal):', e.message); }
}
app.post('/api/inbound/plans/:id/name', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const name = String((req.body && req.body.name) || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!name) return res.status(400).json({ ok: false, error: 'Type a name.' });
  const out = await withTx(async (db) => {
    const r = await db.query('UPDATE inv_inbound_plans SET name=$2, updated_at=now() WHERE id=$1 RETURNING id', [id, name]);
    if (!r.rowCount) return null;
    await renamePlanShipments(db, id, name);
    return true;
  });
  if (!out) return res.status(404).json({ ok: false, error: 'Plan not found.' });
  res.json({ ok: true, name });
});
app.post('/api/inbound/plans/:id/remove', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  if (planJobs.has(id)) return res.status(409).json({ ok: false, error: 'Amazon is still working on this plan — wait for it to finish.' });
  const r = await pool.query("UPDATE inv_inbound_plans SET status='cancelled', step=NULL, error=COALESCE(error,'') || ' [removed from the app by the owner]', updated_at=now() WHERE id=$1 AND status <> 'cancelled' RETURNING id", [id]);
  res.json({ ok: true, removed: r.rowCount });
});
app.post('/api/inbound/plans/:id/retry', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const p = (await pool.query('SELECT status FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  if (p.status !== 'error') return res.status(409).json({ ok: false, error: 'Nothing to retry.' });
  const row = (await pool.query('SELECT stage, stage_args FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  const stage = row.stage || 'part1', args = row.stage_args || {};
  const fn = { part1: (step) => planPart1(id, step), place: (step) => planPlace(id, args, step), boxes: (step) => planSendBoxes(id, args, step),
    quote: (step) => planQuote(id, args, step), confirm: (step) => planConfirm(id, args, step) }[stage];
  if (!fn) return res.status(409).json({ ok: false, error: 'This step can\'t be retried — start a new plan.' });
  const started = runPlanJob(id, 'Retrying…', fn, stage, args);
  res.json({ ok: true, started });
});
// Cancel: free until the destination is confirmed. Amazon's copy is cancelled too.
app.post('/api/inbound/plans/:id/cancel', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  if (planJobs.has(id)) return res.status(409).json({ ok: false, error: 'Amazon is still working on this plan — wait for it to finish, then cancel.' });
  const p = (await pool.query('SELECT plan_id, status FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  if (p.status === 'cancelled') return res.json({ ok: true, already: true });
  const pc = (await pool.query('SELECT placement_confirmed_at FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (pc && pc.placement_confirmed_at) return res.status(409).json({ ok: false, error: 'The destination is already confirmed with Amazon, so this has an FBA ID. Cancel the shipment in Seller Central if needed.' });
  if (p.plan_id) {
    try { const c = await amzInbound.cancelPlan(p.plan_id); if (c && c.operationId) await amzInbound.waitOperation(c.operationId); }
    catch (e) { return res.status(502).json({ ok: false, error: 'Amazon didn\'t cancel it: ' + e.message }); }
  }
  await pool.query("UPDATE inv_inbound_plans SET status='cancelled', step=NULL, updated_at=now() WHERE id=$1", [id]);
  res.json({ ok: true });
});

// ---- Part 2: confirm destination → floor builds → boxes → freight ----
// Confirm the picked destination. Amazon then gives each shipment its FBA ID
// and warehouse, and each one lands in 2D Production ready to build and
// label, numbered 1..N like a Send to Amazon shipment. Resumable: the
// confirmation is recorded the moment Amazon accepts it.
async function planPlace(id, args, step) {
  let p = (await pool.query('SELECT * FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  const opt = (p.placement || []).find(o => o.placementOptionId === args.placementOptionId);
  if (!opt) throw new Error('That destination option is gone — cancel and start a new plan.');
  if (!p.placement_confirmed_at) {
    await step('Confirming the destination with Amazon…');
    const c = await amzInbound.confirmPlacementOption(p.plan_id, opt.placementOptionId);
    await amzInbound.waitOperation(c.operationId, { onProgress: step });
    await pool.query('UPDATE inv_inbound_plans SET placement_id=$2, placement_confirmed_at=now() WHERE id=$1', [id, opt.placementOptionId]);
  }
  const S = await packSettings();
  const mskuToAsin = {}, fnskuOf = {}; p.items.forEach(i => { mskuToAsin[i.msku] = i.asin; fnskuOf[i.msku] = i.fnsku; });
  const ships = [];
  for (const shId of opt.shipmentIds) {
    await step(`Bringing shipment ${ships.length + 1} of ${opt.shipmentIds.length} into Shipment Production…`);
    const full = await amzInbound.getShipment(p.plan_id, shId);
    const fba = String(full.shipmentConfirmationId || '').toUpperCase();
    if (!pack.normShipmentId(fba)) throw new Error(`Amazon hasn't given shipment ${shId} its FBA ID yet — Retry in a minute.`);
    const items = (await amzInbound.listShipmentItems(p.plan_id, shId)).map(it => ({ msku: it.msku, fnsku: it.fnsku || fnskuOf[it.msku] || null, asin: it.asin || mskuToAsin[it.msku] || null, qty: Number(it.quantity) || 0, expiration: it.expiration || null }));
    const dst = full.destination || {}, a = dst.address || {};
    const shipTo = a.addressLine1 ? { name: a.name || '', line1: a.addressLine1, line2: a.addressLine2 || '', city: a.city || '', state: a.stateOrProvinceCode || '', zip: a.postalCode || '', country: a.countryCode || 'US' } : null;
    const name = (p.name || 'App shipment') + (opt.shipmentIds.length > 1 ? ` (${ships.length + 1}/${opt.shipmentIds.length})` : '');
    // Amazon picked the destination and we confirmed it, so the floor can print right away.
    await pool.query(`INSERT INTO inv_pack_shipments(shipment_id, name, fc, ship_to, ship_from, dest_confirmed_at, amz, amz_at, amz_status, amz_status_at)
        VALUES($1,$2,$3,$4,$5,now(),$6,now(),'WORKING',now())
      ON CONFLICT (shipment_id) DO UPDATE SET amz=$6, fc=$3, ship_to=$4`,
      [fba, name, dst.warehouseId || null, shipTo ? JSON.stringify(shipTo) : null, JSON.stringify(p.ship_from ? packAddr(p.ship_from) : (S.shipFrom || null)),
       JSON.stringify({ source: 'app', inboundPlanId: p.plan_id, shipmentId: shId, fc: dst.warehouseId || null, items, planRow: id })]);
    ships.push({ shipmentId: shId, fba, fc: dst.warehouseId || null, units: items.reduce((t, i) => t + i.qty, 0) });
  }
  await pool.query("UPDATE inv_inbound_plans SET shipments=$2, status='building', step=NULL, updated_at=now() WHERE id=$1", [id, JSON.stringify(ships)]);
  await saveBookedCost(ships, 'placement', splitByUnits(ships, opt.fee || 0), 'Placement fee confirmed in the app');
}
// The fees the app itself confirmed with Amazon, saved on the shipment's
// inbound cost (owner 11/1: the last two app shipments showed blank freight
// and placement until "Pull fees" or a settlement filled them, though the app
// knew both). Source 'amazon': a typed figure or a settlement ('actual') is
// never overwritten, and the settlement's charge replaces this when it posts.
function splitByUnits(ships, total) {
  const all = ships.reduce((t, s) => t + (Number(s.units) || 0), 0), out = {};
  ships.forEach(s => { out[s.fba] = all ? Math.round(total * (Number(s.units) || 0) / all * 100) / 100 : Math.round(total / ships.length * 100) / 100; });
  return out;
}
async function saveBookedCost(ships, kind, byFba, note) {
  for (const sh of ships || []) {
    const amt = byFba[sh.fba];
    if (!sh.fba || !(amt > 0)) continue;
    await pool.query(`INSERT INTO inv_shipment_costs(shipment_id, kind, amount, source, note, updated_at) VALUES($1,$2,$3,'amazon',$4,now())
      ON CONFLICT (shipment_id, kind) DO UPDATE SET amount=$3, source='amazon', note=$4, updated_at=now()
      WHERE inv_shipment_costs.source IN ('amazon','estimate')`, [sh.fba, kind, amt, note]);
  }
}
// Once at start: plans confirmed before the fees were saved this way.
async function backfillBookedCosts() {
  try {
    const plans = (await pool.query("SELECT * FROM inv_inbound_plans WHERE placement_confirmed_at IS NOT NULL AND jsonb_typeof(shipments) = 'array'")).rows;
    let n = 0;
    for (const p of plans) {
      const ships = (p.shipments || []).filter(s => s.fba);
      if (!ships.length) continue;
      const have = new Set((await pool.query('SELECT shipment_id, kind FROM inv_shipment_costs WHERE shipment_id = ANY($1)', [ships.map(s => s.fba)])).rows.map(r => r.shipment_id + '|' + r.kind));
      const fee = ((p.placement || []).find(o => o.placementOptionId === p.placement_id) || {}).fee || 0;
      const pl = splitByUnits(ships, fee), fr = p.status === 'confirmed' ? bookedFreightByFba(p, ships) : {};
      for (const sh of ships) {
        if (!have.has(sh.fba + '|placement') && pl[sh.fba] > 0) { await saveBookedCost([sh], 'placement', pl, 'Placement fee confirmed in the app'); n++; }
        if (!have.has(sh.fba + '|freight') && fr[sh.fba] > 0) { await saveBookedCost([sh], 'freight', fr, 'Freight booked in the app'); n++; }
      }
    }
    if (n) console.log(`[Inbound] saved ${n} placement/freight cost(s) from plans confirmed in the app.`);
  } catch (e) { console.error('[Inbound] booked-cost backfill:', e.message); }
}
// Freight per shipment from the booked selections (the quote picked for each);
// without them, the booked total split by units.
function bookedFreightByFba(p, ships, selections) {
  const sel = selections || ((p.confirmed || {}).selections) || null, out = {};
  if (sel) for (const sh of ships) {
    const o = (((p.freight || {}).quotes || {})[sh.shipmentId] || []).find(q => q.transportationOptionId === sel[sh.shipmentId]);
    if (o && o.cost > 0) out[sh.fba] = o.cost;
  }
  if (!Object.keys(out).length && p.confirmed && p.confirmed.freight > 0) return splitByUnits(ships, Number(p.confirmed.freight));
  return out;
}
// The floor's boxes for one app shipment, in Amazon's terms (seller SKUs).
// Amazon's expiration per product on a shipment (YYMMDD), from its items.
// Amazon refuses the box info unless each box's date matches the plan's
// ("did not contain expected items": expected 2029-07-12, provided
// 2029-09-23 — the floor's form had reused one typed date for every product).
function amzExpByAsin(items) {
  const o = {};
  for (const i of items || []) if (i.asin && i.expiration) { const e = pack.normExp(String(i.expiration).slice(0, 10)); if (e) o[i.asin] = e; }
  return o;
}
async function floorBoxes(fba, items) {
  const skuOf = {}; for (const i of items || []) if (i.asin) skuOf[i.asin] = i.msku;
  const expOf = amzExpByAsin(items);
  const rows = (await pool.query("SELECT box_no, pallet_no, status, weight_lb::float AS weight_lb, len::float AS len, wid::float AS wid, hgt::float AS hgt, items FROM inv_pack_boxes WHERE shipment_id=$1 AND jsonb_array_length(items) > 0 ORDER BY box_no", [fba])).rows;
  if (rows.some(b => b.items.some(i => !skuOf[i.asin]))) {
    const need = [...new Set(rows.flatMap(b => b.items.map(i => i.asin)).filter(a => !skuOf[a]))];
    for (const r of (await pool.query('SELECT asin, sku FROM inv_products WHERE asin = ANY($1)', [need])).rows) if (r.sku) skuOf[r.asin] = r.sku;
  }
  return rows.map(b => ({ ...b, items: b.items.map(i => ({ ...i, msku: skuOf[i.asin] || null, exp: expOf[i.asin] || i.exp })) }));
}
// Built vs Amazon's shipment, per SKU, for the screen and the send check.
function builtVsShipment(items, boxes) {
  return inboundLib.boxedVsPlan((items || []).map(i => ({ msku: i.msku, qty: i.qty })), boxes);
}
// A shipment not finished on the floor, when Amazon wants the box info for
// EVERY shipment of the plan in one call (owner 11/5: "Provided package
// grouping ids are incorrect. Expected all of [sh…, sh…]" — a two-warehouse
// plan, one shipment built and the other not prepped until next week): the
// boxes built so far plus full cases for the rest, from each product's case
// size, box size and unit weight — the same numbers 2D Production's BOXES
// LEFT shows, so the floor then builds exactly this. Box numbers carry on
// after the last built box. With 2D barcode labels Amazon reads each box's
// contents off the label, so only the count, sizes and weights go here.
// → { boxes, built, planned, problems, lines: [{ msku, units, perBox }] }
async function estimateShipmentBoxes(fba, items, S) {
  const built = await floorBoxes(fba, items);
  const boxed = {}; for (const b of built) for (const i of b.items) boxed[i.asin] = (boxed[i.asin] || 0) + (Number(i.qty) || 0);
  const asins = (items || []).map(i => i.asin).filter(Boolean);
  const P = {}; for (const r of (await pool.query('SELECT asin, case_qty, case_len, case_wid, case_hgt, unit_weight_lb FROM inv_products WHERE asin = ANY($1)', [asins])).rows) P[r.asin] = r;
  const duos = new Set((await pool.query('SELECT DISTINCT bundle_asin FROM inv_bundles WHERE bundle_asin = ANY($1)', [asins])).rows.map(r => r.bundle_asin));
  const lines = [], problems = [];
  for (const it of items || []) {
    const left = (Number(it.qty) || 0) - (boxed[it.asin] || 0); if (left <= 0) continue;
    const p = P[it.asin] || {};
    const per = p.case_qty > 0 ? Number(p.case_qty) : (duos.has(it.asin) ? 6 : 12);   // the usual case when none is saved (prodPerBox)
    const size = p.case_len > 0 && p.case_wid > 0 && p.case_hgt > 0 ? { len: Number(p.case_len), wid: Number(p.case_wid), hgt: Number(p.case_hgt) } : null;
    if (!size || !(p.unit_weight_lb > 0)) { problems.push(`${it.msku}: no ${!size ? 'box size' : 'unit weight'} on file — build one box of it in Shipment Production (or set its size there) first.`); continue; }
    lines.push({ msku: it.msku, asin: it.asin, qty: left, units: left, perBox: per, ...size, unitLb: Number(p.unit_weight_lb), exp: it.expiration || null });
  }
  const plan = inboundLib.planBoxes(lines, S);
  problems.push(...plan.problems);
  const start = built.reduce((n, b) => Math.max(n, b.box_no), 0);
  const planned = plan.boxes.map(b => ({ ...b, box_no: b.box_no + start, estimated: true, items: b.items.map(i => ({ ...i, asin: (lines.find(l => l.msku === i.msku) || {}).asin || null })) }));
  return { boxes: built.concat(planned), built: built.length, planned: planned.length, problems, lines };
}
// Send each finished shipment's boxes to Amazon as 2D barcode (size and
// weight; Amazon reads the contents off each label), then check Amazon has
// the same number of boxes. Then the floor's pallets become the starting
// point for freight.
async function planSendBoxes(id, args, step) {
  const p = (await pool.query('SELECT * FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  const S = await packSettings();
  const ships = p.shipments || [];
  // Every shipment's boxes in ONE call (Amazon refuses a call that leaves a
  // shipment out: "Expected all of [...]"). A shipment not finished on the
  // floor goes as an estimate when the owner said so (args.estimate).
  const groupings = [], boxesOf = {}, estOf = {};
  for (const sh of ships) {
    const ps = (await pool.query('SELECT status, amz, pallets FROM inv_pack_shipments WHERE shipment_id=$1', [sh.fba])).rows[0];
    const items = (ps && ps.amz && ps.amz.items) || [];
    let boxes;
    if (ps && ps.status === 'packing' && !sh.boxesSentAt) {
      if (!args || !args.estimate) throw new Error(`${sh.fba} isn't finished — Amazon needs every shipment's box info at once. Finish it, or send it as an estimate.`);
      const est = await estimateShipmentBoxes(sh.fba, items, S);
      if (est.problems.length) throw new Error(sh.fba + ': ' + est.problems.join(' '));
      boxes = est.boxes; estOf[sh.fba] = { built: est.built, planned: est.planned, boxes: est.boxes.length, at: new Date().toISOString(), lines: est.lines.map(l => ({ msku: l.msku, units: l.units, perBox: l.perBox })) };
    } else boxes = await floorBoxes(sh.fba, items);
    boxesOf[sh.fba] = { boxes, pallets: ps && ps.pallets };
    if (!sh.boxesSentAt) {
      const body = inboundLib.shipmentBoxesBody(sh.shipmentId, boxes, S);
      if (body.problems.length) throw new Error(sh.fba + ': ' + body.problems.join(' '));
      groupings.push(...body.body.packageGroupings);
    }
  }
  if (groupings.length) {
    await step(`Sending ${groupings.reduce((n, g) => n + g.boxes.length, 0)} boxes for ${groupings.length} shipment${groupings.length === 1 ? '' : 's'} to Amazon…`);
    const r = await amzInbound.setPackingInformation(p.plan_id, { packageGroupings: groupings });
    await amzInbound.waitOperation(r.operationId, { onProgress: step });
    const at = new Date().toISOString();
    for (const sh of ships) if (!sh.boxesSentAt) { sh.boxesSentAt = at; if (estOf[sh.fba]) sh.estimated = estOf[sh.fba]; }
    // Recorded straight away so Retry doesn't send it twice.
    await pool.query('UPDATE inv_inbound_plans SET shipments=$2 WHERE id=$1', [id, JSON.stringify(ships)]);
  }
  for (const sh of ships) {
    if (sh.booked) continue;
    const { boxes, pallets } = boxesOf[sh.fba];
    await step(`Checking Amazon's box numbers for ${sh.fba}…`);
    const amzBoxes = await amzInbound.listShipmentBoxes(p.plan_id, sh.shipmentId);
    // 2D barcode: Amazon reads each box's contents off its label, so only the
    // number of boxes has to agree, not which number holds what.
    sh.boxCheck = inboundLib.checkBoxIds(boxes, amzBoxes);
    sh.boxCheck = { ...sh.boxCheck, wrong: [], ok: !sh.boxCheck.missing.length && !sh.boxCheck.extra.length };
    sh.boxes = boxes.length; sh.units = boxes.reduce((t, b) => t + b.items.reduce((u, i) => u + i.qty, 0), 0);
    // An estimated shipment's planned boxes have no pallet yet: stacked as the placement guess does.
    const real = boxes.filter(b => !b.estimated), est = boxes.filter(b => b.estimated);
    sh.pallets = inboundLib.floorPallets(real, S, pallets);
    if (est.length) { const more = inboundLib.palletize(est, S); const n0 = sh.pallets.length; sh.pallets = sh.pallets.concat(more.map((x, k) => ({ ...x, pallet: n0 + k + 1, estimated: true }))); }
  }
  await pool.query("UPDATE inv_inbound_plans SET shipments=$2, freight=NULL, status='pallets', step=NULL, updated_at=now() WHERE id=$1", [id, JSON.stringify(ships)]);
}
async function planQuote(id, args, step) {
  const p = (await pool.query('SELECT * FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  const c = p.ship_from || {};
  const spd = args.mode === 'spd';
  if (!c.contactName || !c.phone) throw new Error((spd ? 'UPS quotes' : 'Freight quotes') + ' need a contact name and phone on the ship-from address.');
  // 9 AM Arizona on the ready day; for today after 9 AM, from now (Amazon
  // refuses a ready time in the past).
  const startOf = (day) => new Date(Math.max(new Date(day + 'T09:00:00-07:00').getTime(), Date.now() + 5 * 60000));
  const conf = inFlight(p).map(sh => {
    const edited = (args.pallets || {})[sh.shipmentId] || sh.pallets;
    const start = startOf(((args.readyDates || {})[sh.shipmentId]) || args.readyDate);
    const base = { shipmentId: sh.shipmentId, readyToShipWindow: { start: start.toISOString() },
      contactInformation: { name: c.contactName, phoneNumber: String(c.phone).replace(/[^\d+]/g, ''), ...(c.email ? { email: c.email } : {}) } };
    // Small parcel (owner 12/18): no pallets or freight class; Amazon quotes
    // UPS from the boxes already sent.
    if (spd) return base;
    return { ...base,
      pallets: inboundLib.palletsBody(edited, !!args.stackable),
      // Freight class 70 on every quote (owner's standard for our shampoo/
      // conditioner pallets, 85 until 10/31); without it Amazon picks its own class.
      freightInformation: { freightClass: 'FC_70' } };
  });
  if (!spd && conf.some(x => !x.pallets.length)) throw new Error('Every shipment needs at least one pallet with a weight and height.');
  await step(spd ? 'Asking Amazon for UPS quotes…' : 'Asking Amazon for freight quotes…');
  const g = await amzInbound.generateTransportationOptions(p.plan_id, { placementOptionId: p.placement_id, shipmentTransportationConfigurations: conf });
  await amzInbound.waitOperation(g.operationId, { onProgress: step });
  const all = inboundLib.transportSummary(await amzInbound.listTransportationOptions(p.plan_id, p.placement_id));
  const quotes = {};
  // Amazon answers with freight and small-parcel options together: keep the kind asked for.
  for (const o of all) if (inboundLib.isSmallParcel(o) === spd) (quotes[o.shipmentId] = quotes[o.shipmentId] || []).push(o);
  const ships = (p.shipments || []).map(sh => ({ ...sh, pallets: (args.pallets || {})[sh.shipmentId] || sh.pallets }));
  await pool.query("UPDATE inv_inbound_plans SET shipments=$2, freight=$3, status='quotes', step=NULL, updated_at=now() WHERE id=$1",
    [id, JSON.stringify(ships), JSON.stringify({ mode: spd ? 'spd' : 'ltl', readyDate: args.readyDate, readyDates: args.readyDates || {}, stackable: !!args.stackable, quotes, at: new Date().toISOString() })]);
}
// The purchase: book the freight (the destination was confirmed earlier).
// Resumable: recorded the moment Amazon accepts it, so Retry never buys twice.
// The shipments of a plan between "boxes sent" and "freight booked": the
// ones the pallets, quotes and booking steps are about right now.
function inFlight(p) { return (p.shipments || []).filter(s => s.boxesSentAt && !s.booked); }
async function planConfirm(id, args, step) {
  const p = (await pool.query('SELECT * FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  const quotes = (p.freight || {}).quotes || {}, sel = args.selections || {};
  const option = sh => (quotes[sh.shipmentId] || []).find(o => o.transportationOptionId === sel[sh.shipmentId]);
  // Only the shipments picked now and not booked yet: a Retry after the
  // booking went through books nothing twice.
  const wave = (p.shipments || []).filter(sh => sel[sh.shipmentId] && !sh.booked);
  if (wave.length) {
    await step('Booking the freight with Amazon…');
    const c = await amzInbound.confirmTransportationOptions(p.plan_id, wave.map(sh => ({ shipmentId: sh.shipmentId, transportationOptionId: sel[sh.shipmentId] })));
    await amzInbound.waitOperation(c.operationId, { onProgress: step });
    const at = new Date().toISOString();
    const mode = ((p.freight || {}).mode) === 'spd' ? 'spd' : 'ltl';
    for (const sh of wave) { const o = option(sh) || {}; sh.booked = { at, mode, carrier: o.carrier || '', cost: o.cost || 0, pickup: o.pickup || null, transportationOptionId: sel[sh.shipmentId] }; }
    await pool.query('UPDATE inv_inbound_plans SET transport_confirmed_at=COALESCE(transport_confirmed_at, now()), shipments=$2 WHERE id=$1', [id, JSON.stringify(p.shipments)]);
  }
  // The plan's booked summary covers every shipment booked so far (one wave
  // or several); the plan is confirmed once the last one is booked, else it
  // goes back to building for the rest (owner 11/5: the second shipment of a
  // two-warehouse plan isn't prepped until next week).
  const booked = (p.shipments || []).filter(s => s.booked), allBooked = booked.length === (p.shipments || []).length;
  const fee = ((p.placement || []).find(o => o.placementOptionId === p.placement_id) || {}).fee || 0;
  const freight = Math.round(booked.reduce((n, s) => n + (s.booked.cost || 0), 0) * 100) / 100;
  const prev = p.confirmed || {};
  const conf = { placementFee: fee, freight, total: freight, shipments: booked.map(s => s.fba),
    // Earliest pickup among the booked options, shown on the booked banner
    pickup: booked.map(s => s.booked.pickup).filter(Boolean).sort((x, y) => x.start < y.start ? -1 : 1)[0] || null,
    carriers: booked.map(s => ({ fba: s.fba, carrier: s.booked.carrier || '' })),
    selections: Object.assign({}, prev.selections || {}, sel),
    // small parcel: UPS picks up boxes, no truck, no liftgate
    liftgate: booked.every(s => s.booked.mode === 'spd') ? false : (p.ship_from || {}).liftgate !== false,
    mode: booked.every(s => s.booked.mode === 'spd') ? 'spd' : 'ltl',
    // a new carrier to call for a liftgate: the earlier tick doesn't cover it
    liftgateOkAt: wave.length ? null : (prev.liftgateOkAt || null) };
  await pool.query("UPDATE inv_inbound_plans SET status=$3, step=NULL, confirmed=$2, freight=CASE WHEN $3='confirmed' THEN freight ELSE NULL END, updated_at=now() WHERE id=$1",
    [id, JSON.stringify(conf), allBooked ? 'confirmed' : 'building']);
  if (wave.length) {
    const by = {}; for (const sh of wave) { const o = option(sh); if (o && o.cost > 0) by[sh.fba] = o.cost; }
    await saveBookedCost(wave, 'freight', Object.keys(by).length ? by : splitByUnits(wave, args.freight || 0), 'Freight booked in the app');
  }
}
// Freight or small parcel (UPS), picked on the plan page from the destination
// step on (owner 12/18: "when I send ticked to production it gives me options
// for freight only"). Only a preference: the quotes step sends the mode again.
app.post('/api/inbound/plans/:id/mode', auth, async (req, res) => {
  const mode = req.body && req.body.mode === 'spd' ? 'spd' : 'ltl';
  const r = await pool.query('UPDATE inv_inbound_plans SET ship_mode=$2 WHERE id=$1 RETURNING id', [parseInt(req.params.id, 10) || 0, mode]);
  if (!r.rows.length) return res.status(404).json({ ok: false, error: 'Not found' });
  res.json({ ok: true, mode });
});
// Confirm a destination. The owner saw its fee; it must still be the fee on file.
app.post('/api/inbound/plans/:id/place', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const out = await withTx(async (db) => {
    const p = (await db.query('SELECT status, stage, placement, placement_confirmed_at FROM inv_inbound_plans WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!p) return { status: 404, body: { ok: false, error: 'Not found' } };
    if (planJobs.has(id)) return { status: 409, body: { ok: false, error: 'Amazon is still working on this plan.' } };
    if (p.placement_confirmed_at || p.stage === 'place') return { status: 409, body: { ok: false, error: 'The destination is already confirmed (or confirming).' } };
    if (p.status !== 'placement') return { status: 409, body: { ok: false, error: 'Wait for Amazon\'s destination options first.' } };
    const opt = (p.placement || []).find(o => o.placementOptionId === String(req.body.placementOptionId || ''));
    if (!opt) return { status: 400, body: { ok: false, error: 'Pick one of the options shown.' } };
    if (Math.abs(Number(req.body.fee) - (opt.fee || 0)) > 0.009) return { status: 409, body: { ok: false, error: `That option's fee is $${(opt.fee || 0).toFixed(2)} — reload and check it. Nothing was confirmed.` } };
    if (opt.expiration && new Date(opt.expiration) < new Date()) return { status: 409, body: { ok: false, error: 'That option expired — cancel and start a new plan.' } };
    await db.query("UPDATE inv_inbound_plans SET stage='place' WHERE id=$1", [id]);
    return { status: 200, body: { ok: true, args: { placementOptionId: opt.placementOptionId } } };
  });
  if (out.status !== 200) return res.status(out.status).json(out.body);
  const args = out.body.args;
  runPlanJob(id, 'Confirming the destination…', (step) => planPlace(id, args, step), 'place', args);
  res.json({ ok: true });
});
// Send the built boxes (every shipment of the plan must be finished in 2D
// Production). Built units that differ from Amazon's shipment need `force`.
app.post('/api/inbound/plans/:id/boxes', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const p = (await pool.query('SELECT * FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  if (planJobs.has(id)) return res.status(409).json({ ok: false, error: 'Amazon is still working on this plan.' });
  if (p.status !== 'building') return res.status(409).json({ ok: false, error: 'The boxes were already sent (or the destination isn\'t confirmed yet).' });
  // Amazon takes the box info for EVERY shipment of a plan in one call
  // (owner 11/5, "Expected all of [sh…, sh…]": a two-warehouse plan with one
  // shipment built and the other not prepped until next week). A shipment
  // still being built can go as an estimate (estimateShipmentBoxes: built
  // boxes + full cases for the rest), with the owner's say-so (estimate:
  // true); the answer `needs_estimate` lists what that would send.
  const diffs = [], waiting = [], S = await packSettings();
  let finished = 0;
  for (const sh of p.shipments || []) {
    if (sh.boxesSentAt || sh.booked) continue;
    const ps = (await pool.query('SELECT status, amz FROM inv_pack_shipments WHERE shipment_id=$1', [sh.fba])).rows[0];
    if (!ps) return res.status(409).json({ ok: false, error: `${sh.fba} isn't in Shipment Production any more.` });
    const items = (ps.amz && ps.amz.items) || [];
    if (ps.status === 'packing') {
      const est = await estimateShipmentBoxes(sh.fba, items, S);
      waiting.push({ fba: sh.fba, fc: sh.fc, built: est.built, planned: est.planned, boxes: est.boxes.length, problems: est.problems,
        lines: est.lines.map(l => ({ msku: l.msku, units: l.units, perBox: l.perBox, boxes: Math.ceil(l.units / l.perBox) })) });
      continue;
    }
    finished++;
    const cmp = builtVsShipment(items, await floorBoxes(sh.fba, items));
    for (const r of cmp.rows) if (r.planned !== r.boxed) diffs.push(`${sh.fba} ${r.msku}: built ${r.boxed}, Amazon expects ${r.planned}`);
  }
  if (!finished && !waiting.length) return res.status(409).json({ ok: false, error: 'Every shipment was already sent.' });
  if (!finished) return res.status(409).json({ ok: false, error: `Nothing is finished yet — build the boxes and press Finish in Shipment Production first (${waiting.map(w => w.fba).join(', ')}).` });
  if (waiting.length && !req.body.estimate) return res.status(409).json({ ok: false, error: 'needs_estimate', waiting });
  if (waiting.some(w => w.problems.length)) return res.status(409).json({ ok: false, error: waiting.flatMap(w => w.problems.map(t => w.fba + ': ' + t)).join(' ') });
  if (diffs.length && !req.body.force) return res.status(409).json({ ok: false, error: 'built_differs', diffs });
  const args = { force: !!req.body.force, estimate: !!req.body.estimate };
  runPlanJob(id, 'Sending the boxes to Amazon…', (step) => planSendBoxes(id, args, step), 'boxes', args);
  res.json({ ok: true });
});
app.post('/api/inbound/plans/:id/quote', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const p = (await pool.query('SELECT status, shipments FROM inv_inbound_plans WHERE id=$1', [id])).rows[0];
  if (!p) return res.status(404).json({ ok: false, error: 'Not found' });
  if (planJobs.has(id)) return res.status(409).json({ ok: false, error: 'Amazon is still working on this plan.' });
  const p2 = (await pool.query('SELECT stage FROM inv_inbound_plans WHERE id=$1', [id])).rows[0] || {};
  if (!(['pallets', 'quotes'].includes(p.status) || (p.status === 'error' && ['quote', 'confirm'].includes(p2.stage)))) return res.status(409).json({ ok: false, error: 'Send the boxes to Amazon first.' });
  const b = req.body || {};
  const spd = b.mode === 'spd';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.readyDate || '')) return res.status(400).json({ ok: false, error: spd ? 'Pick the day the boxes are ready for UPS.' : 'Pick the date the pallets are ready.' });
  // One ready day per shipment (owner 11/5: the second shipment of a plan is
  // built next week; Amazon's readyToShipWindow is per shipment).
  const readyDates = {};
  for (const [sid, d] of Object.entries(b.readyDates || {})) { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) return res.status(400).json({ ok: false, error: 'Pick a ready date for each shipment.' }); readyDates[sid] = d; }
  if (spd) {
    // Small parcel: every box within UPS's limits (50 lb, 25 in a side), from
    // the same boxes that were sent to Amazon; `force` when the owner knows better.
    const S = await packSettings(), problems = [];
    for (const sh of inFlight(p)) {
      if (sh.estimated) continue;   // its boxes aren't all built yet
      const ps = (await pool.query('SELECT amz FROM inv_pack_shipments WHERE shipment_id=$1', [sh.fba])).rows[0];
      const body = inboundLib.shipmentBoxesBody(sh.shipmentId, await floorBoxes(sh.fba, (ps && ps.amz && ps.amz.items) || []), S);
      const boxes = body.body ? body.body.packageGroupings[0].boxes.map((x, k) => ({ ...x, box_no: k + 1 })) : [];
      for (const t of inboundLib.spdProblems(boxes)) problems.push(sh.fba + ' ' + t);
    }
    if (problems.length && !b.force) return res.status(409).json({ ok: false, error: 'too_big_for_parcel', problems });
    const args = { mode: 'spd', readyDate: b.readyDate, readyDates, stackable: false, pallets: {} };
    runPlanJob(id, 'Asking Amazon for UPS quotes…', (step) => planQuote(id, args, step), 'quote', args);
    return res.json({ ok: true });
  }
  const pallets = {};
  for (const sh of inFlight(p)) {
    const list = ((b.pallets || {})[sh.shipmentId] || sh.pallets).map(x => ({ boxes: parseInt(x.boxes, 10) || null, weight: Number(x.weight), height: Number(x.height) }));
    if (!list.length || list.some(x => !(x.weight > 0 && x.weight <= 5000 && x.height > 0 && x.height <= 110))) return res.status(400).json({ ok: false, error: 'Every pallet needs a real weight (lb) and height (in).' });
    pallets[sh.shipmentId] = list;
  }
  const args = { readyDate: b.readyDate, readyDates, stackable: !!b.stackable, pallets };
  runPlanJob(id, 'Asking Amazon for freight quotes…', (step) => planQuote(id, args, step), 'quote', args);
  res.json({ ok: true });
});
// Booking the freight: the owner saw (and typed) the total; it must still
// match the quotes on file, and every shipment needs one of its quoted options.
app.post('/api/inbound/plans/:id/confirm', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const out = await withTx(async (db) => {
    const p = (await db.query('SELECT * FROM inv_inbound_plans WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!p) return { status: 404, body: { ok: false, error: 'Not found' } };
    if (planJobs.has(id)) return { status: 409, body: { ok: false, error: 'Amazon is still working on this plan.' } };
    if (p.status === 'confirmed' || (p.stage === 'confirm' && p.status !== 'error')) return { status: 409, body: { ok: false, error: 'Already confirmed (or confirming) — nothing was bought twice.' } };
    // 'error' at the booking step (Amazon refused the picks, FBA_INB_0354): new picks are fine, nothing was bought.
    if (!(p.status === 'quotes' || (p.status === 'error' && p.stage === 'confirm')) || !p.freight) return { status: 409, body: { ok: false, error: 'Get freight quotes first.' } };
    const sel = req.body.selections || {};
    let freight = 0;
    for (const sh of inFlight(p)) {
      const o = (p.freight.quotes[sh.shipmentId] || []).find(q => q.transportationOptionId === sel[sh.shipmentId]);
      if (!o) return { status: 400, body: { ok: false, error: `Pick a freight option for the shipment to ${sh.fc || sh.shipmentId}.` } };
      if (inboundLib.isSmallParcel(o) !== (p.freight.mode === 'spd')) return { status: 409, body: { ok: false, error: 'Those quotes are for a different kind of shipment — get new quotes. Nothing was bought.' } };
      if (o.expiration && new Date(o.expiration) < new Date()) return { status: 409, body: { ok: false, error: 'A freight quote expired — get new quotes.' } };
      freight += o.cost || 0;
    }
    // Amazon books every shipment of a plan with the same carrier (owner
    // 11/7, FBA_INB_0354 after each shipment's own cheapest option was picked).
    const names = new Set(inFlight(p).map(sh => ((p.freight.quotes[sh.shipmentId] || []).find(q => q.transportationOptionId === sel[sh.shipmentId]) || {}).carrier || ''));
    if (names.size > 1) return { status: 400, body: { ok: false, error: 'Amazon books every shipment of a plan with the same carrier — pick one carrier for all of them (' + [...names].join(' / ') + ' were picked). Nothing was bought.' } };
    const total = Math.round(freight * 100) / 100;   // the placement fee was confirmed with the destination
    if (Math.abs(Number(req.body.total) - total) > 0.009) return { status: 409, body: { ok: false, error: `The total is $${total.toFixed(2)}, not what was confirmed — nothing was bought. Check it and confirm again.` } };
    await db.query("UPDATE inv_inbound_plans SET stage='confirm' WHERE id=$1", [id]);
    return { status: 200, body: { ok: true, args: { selections: sel, freight: Math.round(freight * 100) / 100, total } } };
  });
  if (out.status !== 200) return res.status(out.status).json(out.body);
  const args = out.body.args;
  runPlanJob(id, 'Confirming with Amazon…', (step) => planConfirm(id, args, step), 'confirm', args);
  res.json({ ok: true, total: args.total });
});
// The carrier said yes to a liftgate truck (we called them; Amazon's API
// can't ask). Clears the red step on the plan and in Shipment Production.
app.post('/api/inbound/plans/:id/liftgate', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const r = await pool.query(`UPDATE inv_inbound_plans SET confirmed = confirmed || jsonb_build_object('liftgateOkAt', now()::text), updated_at=now()
    WHERE id=$1 AND confirmed IS NOT NULL AND confirmed->>'shipments' IS NOT NULL RETURNING confirmed`, [id]);
  if (!r.rows.length) return res.status(409).json({ ok: false, error: 'Book the freight first.' });
  res.json({ ok: true, confirmed: r.rows[0].confirmed });
});
// Amazon's pallet labels and bill of lading for an FBA shipment (download links).
app.post('/api/inbound/paperwork', auth, async (req, res) => {
  const sid = pack.normShipmentId(req.body.shipmentId);
  if (!sid) return res.status(400).json({ ok: false, error: 'bad shipment id' });
  try {
    if (req.body.kind === 'bol') return res.json({ ok: true, url: await amzInbound.billOfLading(sid) });
    if (req.body.kind === 'boxes') {
      // Small parcel: the UPS label for every box, by Amazon's box IDs.
      const ps = (await pool.query('SELECT amz FROM inv_pack_shipments WHERE shipment_id=$1', [sid])).rows[0];
      const pr = ps && ps.amz && ps.amz.planRow ? (await pool.query('SELECT plan_id, shipments FROM inv_inbound_plans WHERE id=$1', [ps.amz.planRow])).rows[0] : null;
      const me = pr && (pr.shipments || []).find(x => x.fba === sid);
      if (!me || !me.booked) return res.status(409).json({ ok: false, error: 'Book UPS for this shipment in the app first.' });
      const ids = (await amzInbound.listShipmentBoxes(pr.plan_id, me.shipmentId)).map(x => x.boxId).filter(Boolean);
      if (!ids.length) return res.status(502).json({ ok: false, error: 'Amazon has no boxes on this shipment yet.' });
      const bl = await amzInbound.boxLabels(sid, ids);
      return res.json({ ok: true, url: bl.url, pageType: bl.pageType, boxes: ids.length });
    }
    const n = parseInt(req.body.pallets, 10);
    if (!(n >= 1 && n <= 60)) return res.status(400).json({ ok: false, error: 'How many pallets?' });
    const pl = await amzInbound.palletLabels(sid, n);
    res.json({ ok: true, url: pl.url, pageType: pl.pageType });
  } catch (e) {
    res.status(502).json({ ok: false, error: /not.*(available|found|ready)|NotFound|No bill/i.test(e.message) && req.body.kind === 'bol' ? 'Amazon hasn\'t issued the bill of lading yet — it comes once the carrier is assigned (usually within a day of booking). ' + e.message : e.message });
  }
});

// ---- Amazon cancelled a shipment ----
// Amazon sometimes cancels a shipment on its side and re-creates the same
// units under a NEW shipment ID (FBA19PXHJ001 → FBA19R908TWY). Stock was
// deducted once under the old ID; posting the new one would deduct it
// again. "Replace ID" moves the whole record (units, costs, 2D Production
// boxes) onto the new ID with no stock change. Only while in transit.
const shipIdOk = (v) => /^[A-Z0-9]{8,20}$/.test(String(v || '').trim().toUpperCase()) ? String(v).trim().toUpperCase() : null;
app.post('/api/shipments/replace-id', ownerAuth, async (req, res) => {
  const from = shipIdOk(req.body.from), to = shipIdOk(req.body.to);
  if (!from || !to || from === to) return res.status(400).json({ ok: false, error: 'Enter the cancelled shipment ID and the new one Amazon created.' });
  const out = await withTx(async (db) => {
    const s = (await db.query('SELECT * FROM inv_shipments WHERE shipment_id=$1 FOR UPDATE', [from])).rows[0];
    if (!s) return { status: 404, body: { ok: false, error: `${from} isn't in the app (already replaced?). Nothing changed.` } };
    if (s.status !== 'in_transit') return { status: 409, body: { ok: false, error: `${from} was already checked in by Amazon — it can't be swapped. Nothing changed.` } };
    const taken = (await db.query('SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_shipment_items WHERE shipment_id=$1', [to])).rows[0].n;
    if (taken > 0) return { status: 409, body: { ok: false, error: `${to} already has ${taken} units in the app — it was posted separately. Nothing changed.` } };
    const packTo = (await db.query("SELECT (SELECT COUNT(*) FROM inv_pack_boxes WHERE shipment_id=$1 AND jsonb_array_length(items) > 0)::int AS n", [to])).rows[0].n;
    if (packTo > 0) return { status: 409, body: { ok: false, error: `${to} already has boxes in Shipment Production. Nothing changed.` } };
    // New row first (items point at it), then move everything, then drop the old row.
    await db.query('DELETE FROM inv_shipments WHERE shipment_id=$1', [to]);
    await db.query(`INSERT INTO inv_shipments(shipment_id, shipment_name, created_at, status, received_at, has_discrepancy)
      VALUES($1,$2,$3,'in_transit',NULL,false)`, [to, s.shipment_name, s.created_at]);
    const items = await db.query('UPDATE inv_shipment_items SET shipment_id=$2 WHERE shipment_id=$1', [from, to]);
    await db.query('DELETE FROM inv_shipment_costs WHERE shipment_id=$1', [to]);
    await db.query('UPDATE inv_shipment_costs SET shipment_id=$2 WHERE shipment_id=$1', [from, to]);
    await db.query('UPDATE inv_unlinked_fees SET linked_shipment_id=$2 WHERE linked_shipment_id=$1', [from, to]);
    await db.query('DELETE FROM inv_shipments WHERE shipment_id=$1', [from]);
    // 2D Production: same boxes and pallets under the new ID. Amazon may send
    // the new one to a different warehouse, so the destination is pulled and
    // confirmed again before any label prints (every box label carries the ID).
    await db.query('DELETE FROM inv_pack_boxes WHERE shipment_id=$1', [to]);
    await db.query('DELETE FROM inv_pack_shipments WHERE shipment_id=$1', [to]);
    const pk = await db.query(`UPDATE inv_pack_shipments SET shipment_id=$2, amz=NULL, amz_error=NULL, amz_at=NULL, fc=NULL, ship_to=NULL,
        dest_confirmed_at=NULL, amz_status=NULL, amz_status_at=NULL WHERE shipment_id=$1`, [from, to]);
    await db.query('UPDATE inv_pack_boxes SET shipment_id=$2 WHERE shipment_id=$1', [from, to]);
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
      ['checkin', '', 'Shipment ' + from + ' → ' + to, 0, 'Amazon cancelled ' + from + ' and re-created it as ' + to + ' — same units, no stock change']);
    return { status: 200, body: { ok: true, from, to, items: items.rowCount, pack: pk.rowCount > 0 } };
  });
  res.status(out.status).json(out.body);
});
// Cancelled with no replacement: the units never left, so they go back from
// In Transit to On Hand (as singles; duos were recorded as their bottles and
// come back as bottles, not as prepped duos) and the shipment is removed.
app.post('/api/shipments/cancel', ownerAuth, async (req, res) => {
  const sid = shipIdOk(req.body.shipmentId);
  if (!sid) return res.status(400).json({ ok: false, error: 'bad shipment id' });
  const out = await withTx(async (db) => {
    const s = (await db.query('SELECT status FROM inv_shipments WHERE shipment_id=$1 FOR UPDATE', [sid])).rows[0];
    if (!s) return { status: 404, body: { ok: false, error: `${sid} isn't in the app (already deleted?). Nothing changed.` } };
    if (s.status !== 'in_transit') return { status: 409, body: { ok: false, error: `${sid} was already checked in by Amazon — its units are at Amazon. Nothing changed.` } };
    const items = (await db.query(`SELECT si.asin, SUM(si.qty)::int AS qty, MAX(p.name) AS name FROM inv_shipment_items si
      LEFT JOIN inv_products p ON p.asin = si.asin WHERE si.shipment_id=$1 AND si.asin IS NOT NULL GROUP BY si.asin`, [sid])).rows;
    let units = 0;
    for (const it of items) {
      await db.query('UPDATE inv_stock SET onhand = onhand + $1, transit = GREATEST(0, transit - $1) WHERE asin=$2', [it.qty, it.asin]);
      await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
        ['in', it.asin, it.name || it.asin, it.qty, 'Shipment ' + sid + ' cancelled — back on hand']);
      units += it.qty;
    }
    await db.query('DELETE FROM inv_shipment_items WHERE shipment_id=$1', [sid]);
    await db.query('DELETE FROM inv_shipment_costs WHERE shipment_id=$1', [sid]);
    await db.query('UPDATE inv_unlinked_fees SET linked_shipment_id=NULL WHERE linked_shipment_id=$1', [sid]);
    await db.query('DELETE FROM inv_shipments WHERE shipment_id=$1', [sid]);
    await db.query('DELETE FROM inv_pack_boxes WHERE shipment_id=$1', [sid]);
    await db.query('DELETE FROM inv_pack_shipments WHERE shipment_id=$1', [sid]);
    return { status: 200, body: { ok: true, units } };
  });
  res.status(out.status).json(out.body);
});

// How long Amazon takes to start receiving our shipments (lib/checkin.js).
async function checkinNow() {
  const r = await pool.query('SELECT created_at, received_at FROM inv_shipments WHERE received_at IS NOT NULL ORDER BY received_at DESC LIMIT 10');
  return checkinStats(r.rows);
}
app.get('/api/checkin-stats', auth, async (req, res) => { res.json({ ok: true, ...(await checkinNow()) }); });
// Alerts: which channels are set, and a test message.
app.get('/api/alerts/status', ownerAuth, async (req, res) => { res.json({ ok: true, channels: alertChannels() }); });
app.post('/api/alerts/test', ownerAuth, async (req, res) => {
  const ch = alertChannels();
  if (!ch.ntfy && !ch.email) return res.status(400).json({ ok: false, error: 'No alert channel set. Add NTFY_TOPIC (and/or ALERT_EMAIL_TO with the SMTP settings) in Railway.' });
  const out = await sendAlert('Elevate Inventory test alert', '✅ Alerts work. You will get one when Amazon checks in a shipment, and when it closes one.', { tags: 'white_check_mark' });
  res.json({ ok: true, result: out });
});

// Manually mark a shipment received (clear its units from transit)
app.post('/api/receive-shipment', auth, async (req, res) => {
  const shipmentId = (req.body.shipmentId || '').trim();
  if (!shipmentId) return res.status(400).json({ error: 'shipmentId required' });
  // Only an in-transit shipment can be marked received. Doing it twice (or
  // after the Amazon check-in sync already cleared it) used to subtract its
  // units from transit again, eating units that belong to other shipments.
  const out = await withTx(async (db) => {
    const st = await db.query("UPDATE inv_shipments SET status='received', received_at=COALESCE(received_at, now()) WHERE shipment_id=$1 AND status='in_transit' RETURNING 1", [shipmentId]);
    if (!st.rowCount) return { status: 409, body: { ok: false, error: `Shipment ${shipmentId} is not in transit (already received, or not found). Nothing changed.` } };
    const items = await db.query('SELECT asin, qty FROM inv_shipment_items WHERE shipment_id=$1', [shipmentId]);
    let cleared = 0;
    for (const it of items.rows) {
      await db.query('UPDATE inv_stock SET transit = GREATEST(0, transit - $1) WHERE asin=$2', [it.qty, it.asin]);
      cleared += it.qty;
    }
    await db.query('INSERT INTO inv_processed_shipments(shipment_id, units_cleared) VALUES($1,$2) ON CONFLICT (shipment_id) DO NOTHING', [shipmentId, cleared]);
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
      ['checkin', '', 'Shipment ' + shipmentId, cleared, 'manually marked received']);
    return { status: 200, body: { ok: true, cleared } };
  });
  res.status(out.status).json(out.body);
});

// The app shipments holding one product's "On the way" units (owner 11/30:
// the card's On the way didn't match Amazon's inbound). Units only, no money.
// Each with what Amazon last said about it (amz_status), so a shipment Amazon
// already received but the app never cleared shows up and can be marked
// received (/api/receive-shipment) from On Hand.
app.get('/api/transit-shipments/:asin', auth, async (req, res) => {
  const asin = String(req.params.asin || '').trim();
  const rows = (await pool.query(`SELECT s.shipment_id, s.shipment_name, s.created_at, s.amz_status, s.amz_status_at,
      SUM(si.qty)::int AS qty, MAX(si.shipped_as) AS shipped_as,
      (SELECT COALESCE(SUM(x.qty),0)::int FROM inv_shipment_items x WHERE x.shipment_id = s.shipment_id) AS units
    FROM inv_shipments s JOIN inv_shipment_items si ON si.shipment_id = s.shipment_id
    WHERE s.status = 'in_transit' AND si.asin = $1 AND si.qty > 0
    GROUP BY s.shipment_id ORDER BY s.created_at`, [asin])).rows;
  const st = (await pool.query('SELECT COALESCE(transit,0)::int AS transit FROM inv_stock WHERE asin=$1', [asin])).rows[0];
  res.json({ ok: true, asin, transit: st ? st.transit : 0, shipments: rows });
});

// mark transit as received at FBA (clears transit) — optional housekeeping
app.post('/api/clear-transit', auth, async (req, res) => {
  const { asin, qty } = req.body;
  const q = parseInt(qty);
  if (!asin || badQty(q)) return res.status(400).json({ ok: false, error: `asin + qty (1–${MAX_QTY}) required` });
  await pool.query('UPDATE inv_stock SET transit = GREATEST(0, transit - $1) WHERE asin=$2', [q, asin]);
  await pool.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)', ['checkin', asin, '', q, 'On the way cleared by hand (not in any open shipment)']);
  res.json({ ok: true });
});

// recent activity
// ?q= an ASIN or part of a name: that product's whole history (owner 10/31:
// both Tea Tree 33.8 bottles showed 999 on hand and the log, last 100 rows
// with no notes, couldn't say who set it or how).
app.get('/api/activity', auth, async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  const { rows } = q
    ? await pool.query(`SELECT * FROM inv_activity WHERE asin ILIKE $1 OR name ILIKE $2 OR note ILIKE $2 ORDER BY ts DESC LIMIT 300`, [q, '%' + q + '%'])
    : await pool.query('SELECT * FROM inv_activity ORDER BY ts DESC LIMIT 100');
  res.json(rows);
});

// manual product add
app.post('/api/add-product', auth, async (req, res) => {
  const { asin, name, sku, upc } = req.body;
  if (!asin) return res.status(400).json({ error: 'asin required' });
  // Re-adding a product already in the catalog only fills in what was typed:
  // an empty box used to blank its SKU and barcode.
  await pool.query(`INSERT INTO inv_products(asin,name,sku,upc,upc_norm) VALUES($1,$2,$3,$4,$5) ON CONFLICT (asin) DO UPDATE SET
      name=COALESCE(NULLIF($2,''), inv_products.name), sku=COALESCE(NULLIF($3,''), inv_products.sku),
      upc=COALESCE(NULLIF($4,''), inv_products.upc), upc_norm=COALESCE(NULLIF($5,''), inv_products.upc_norm)`,
    [asin.trim(), name || '', sku || '', upc || '', normCode(upc||'')]);
  await pool.query('INSERT INTO inv_stock(asin) VALUES($1) ON CONFLICT (asin) DO NOTHING', [asin.trim()]);
  if (upc && upc.trim()) {
    await pool.query('INSERT INTO inv_upcs(upc_norm, upc_raw, asin) VALUES($1,$2,$3) ON CONFLICT (upc_norm) DO UPDATE SET asin=$3',
      [normCode(upc), upc.trim(), asin.trim()]);
  }
  res.json({ ok: true });
});

// ============================================================
// SP-API AUTO-CLEAR: when Amazon checks in a shipment, clear
// those units from in-transit. Matches by SKU.
// ============================================================
async function reconcileInTransit() {
  console.log('[SP-API] Starting in-transit reconcile...');
  let shipments;
  try {
    // Only shipments the app itself recorded are processed (matched by ID
    // below), so the window just has to reach the oldest one Amazon hasn't
    // closed yet. RECONCILE_LOOKBACK_DAYS (default 2) is the minimum.
    const oldest = (await pool.query(`SELECT MIN(s.created_at) AS t FROM inv_shipments s
      WHERE s.status IN ('in_transit','received')
        AND NOT EXISTS (SELECT 1 FROM inv_processed_shipments p WHERE p.shipment_id = s.shipment_id)`)).rows[0].t;
    const lookback = reconcileLookbackDays(oldest, Date.now(), parseInt(process.env.RECONCILE_LOOKBACK_DAYS, 10) || 2);
    shipments = await getReceivedShipments(lookback);
    // Also every app shipment Amazon has checked in, is receiving or has
    // closed by its own ID (amz_status, read per shipment in
    // refreshShipmentStatuses), whether or not the date-range list above
    // returned it (owner 11/30: Detangler Comb showed 418 on the way in the
    // app while Amazon had 0 inbound and 343 at Amazon). A shipment the list
    // missed used to stay "on the way" for good.
    const listed = new Set(shipments.map(s => String(s.ShipmentId || '').toUpperCase()));
    const byId = (await pool.query(`SELECT s.shipment_id, upper(s.amz_status) AS st FROM inv_shipments s
      WHERE s.status IN ('in_transit','received') AND upper(COALESCE(s.amz_status,'')) IN ('CHECKED_IN','RECEIVING','CLOSED')
        AND NOT EXISTS (SELECT 1 FROM inv_processed_shipments p WHERE p.shipment_id = s.shipment_id)`)).rows;
    for (const r of byId) if (!listed.has(String(r.shipment_id).toUpperCase())) shipments.push({ ShipmentId: r.shipment_id, ShipmentStatus: r.st, byId: true });
  } catch (err) {
    console.error('[SP-API] reconcile aborted:', err.message);
    return { ok: false, error: err.message };
  }
  console.log(`[SP-API] Found ${shipments.length} checked-in/receiving/closed shipments updated recently.`);

  let clearedTotal = 0;
  let shipmentsDone = 0;

  let failed = 0;
  for (const s of shipments) {
    const sid = s.ShipmentId;
    // ONLY process shipments the app itself created (matched by ID).
    // This ignores all legacy / externally-created shipments entirely.
    const known = await pool.query('SELECT status FROM inv_shipments WHERE shipment_id=$1', [sid]);
    if (!known.rows.length) continue;
    const firstTime = known.rows[0].status === 'in_transit';

    // skip if already processed (finalised once Amazon CLOSED it)
    const seen = await pool.query('SELECT 1 FROM inv_processed_shipments WHERE shipment_id=$1', [sid]);
    if (seen.rows.length) continue;
    if (!firstTime && known.rows[0].status !== 'received') continue;

    // CHECKED_IN / RECEIVING mean Amazon has it and is still counting. The units have left our
    // transit either way, but the received counts are partial: finalising
    // then flagged shortages that weren't real and never looked again. Keep
    // re-reading until CLOSED; only then judge discrepancies.
    const closed = String(s.ShipmentStatus || '').toUpperCase() === 'CLOSED';

    // Pull Amazon's actual per-SKU received quantities. A failed call is
    // skipped for this run rather than read as "all received".
    let amazonItems;
    try { amazonItems = await getShipmentReceivedItems(sid); }
    catch (e) { failed++; console.error(`[SP-API] Shipment ${sid}: items call failed, will retry next run —`, e.message); continue; }

    // Our recorded items for this shipment
    const ourItems = await pool.query(
      `SELECT si.asin, si.qty, p.sku, p.name FROM inv_shipment_items si
       JOIN inv_products p ON p.asin = si.asin WHERE si.shipment_id=$1`, [sid]);
    if (!amazonItems.length && ourItems.rows.length) {
      console.log(`[SP-API] Shipment ${sid}: Amazon returned no items yet — will retry next run.`);
      continue;
    }
    // Map SKU -> received qty from Amazon
    const recvBySku = {};
    for (const ai of amazonItems) { recvBySku[ai.sku] = (recvBySku[ai.sku]||0) + (ai.received||0); }

    const r = await withTx(async (db) => {
      // Re-check inside the transaction: the Amazon call above is slow, and a
      // manual "mark received" or an overlapping run may have finished it.
      const cur = await db.query('SELECT status FROM inv_shipments WHERE shipment_id=$1 FOR UPDATE', [sid]);
      if (!cur.rows.length || (firstTime && cur.rows[0].status !== 'in_transit')) return { clearedThis: 0, flag: false, skipped: true };
      let clearedThis = 0, anyDiscrepancy = false;
      for (const it of ourItems.rows) {
        // match Amazon's received by this product's SKU
        const received = recvBySku[it.sku] != null ? recvBySku[it.sku] : it.qty; // SKU not on Amazon's list: assume all received
        // clear what we sent from transit (transit reflects what left our warehouse) — once
        if (firstTime) await db.query('UPDATE inv_stock SET transit = GREATEST(0, transit - $1) WHERE asin=$2', [it.qty, it.asin]);
        // record what Amazon received on the line
        await db.query('UPDATE inv_shipment_items SET qty_received=$1 WHERE shipment_id=$2 AND asin=$3', [received, sid, it.asin]);
        if (received < it.qty) anyDiscrepancy = true;
        clearedThis += it.qty;
      }
      const flag = closed && anyDiscrepancy;
      if (firstTime) {
        await db.query("UPDATE inv_shipments SET status='received', received_at=now(), has_discrepancy=$2 WHERE shipment_id=$1", [sid, flag]);
        await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
          ['checkin', '', 'Shipment ' + sid, clearedThis, !closed ? 'Checked in — Amazon still receiving' : flag ? 'Checked in — DISCREPANCY' : 'Checked in — all received']);
      } else {
        await db.query('UPDATE inv_shipments SET has_discrepancy=$2 WHERE shipment_id=$1', [sid, flag]);
        if (closed) await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
          ['checkin', '', 'Shipment ' + sid, 0, flag ? 'Amazon closed — DISCREPANCY' : 'Amazon closed — all received']);
      }
      if (closed) await db.query('INSERT INTO inv_processed_shipments(shipment_id, units_cleared) VALUES($1,$2) ON CONFLICT (shipment_id) DO NOTHING', [sid, clearedThis]);
      return { clearedThis: firstTime ? clearedThis : 0, flag };
    });
    if (r.skipped) continue;
    // Phone/email alert: once when Amazon starts receiving, once when it
    // closes the shipment (with any shortfall — that's a reimbursement claim).
    try {
      const meta = (await pool.query('SELECT shipment_name, created_at, received_at FROM inv_shipments WHERE shipment_id=$1', [sid])).rows[0] || {};
      // The longer look-back can catch up on old shipments in one go; don't
      // send a burst of phone alerts for ones sent more than 45 days ago
      // (the activity log still records them).
      if (meta.created_at && Date.now() - new Date(meta.created_at).getTime() > 45 * 86400000) throw new Error('old shipment, no alert');
      const label = meta.shipment_name ? `${meta.shipment_name} (${sid})` : sid;
      const units = ourItems.rows.reduce((n, it) => n + (it.qty || 0), 0);
      const days = checkinDays(meta.created_at, meta.received_at);
      const sent = meta.created_at ? new Date(meta.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Phoenix' }) : '?';
      const shorts = ourItems.rows.filter(it => recvBySku[it.sku] != null && recvBySku[it.sku] < it.qty)
        .map(it => `${it.name || it.asin}: ${recvBySku[it.sku]} of ${it.qty} (short ${it.qty - recvBySku[it.sku]})`);
      const closedLine = !closed ? '' : shorts.length
        ? `\nAmazon CLOSED it SHORT — file a claim:\n• ${shorts.join('\n• ')}` : '\nAmazon closed it: all units received.';
      if (firstTime) sendAlert(`Shipment ${label} checked in`,
        `📦 Amazon ${String(s.ShipmentStatus || '').toUpperCase() === 'CHECKED_IN' ? 'checked in' : 'started receiving'} ${label}: ${units} units, ${days != null ? Math.round(days) + ' days' : '?'} after it was sent (${sent}).${closedLine}`, { tags: 'package' });
      else if (closed) sendAlert(`Shipment ${label} closed${shorts.length ? ' SHORT' : ''}`,
        `${shorts.length ? '⚠' : '✅'} ${label}${closedLine}`, { tags: shorts.length ? 'warning' : 'white_check_mark' });
    } catch (e) { console.error('[Alert] check-in alert skipped:', e.message); }
    clearedTotal += r.clearedThis;
    if (firstTime) shipmentsDone++;
    console.log(`[SP-API] Shipment ${sid}: ${firstTime ? 'cleared ' + r.clearedThis + ' units' : 'counts refreshed'}, ${closed ? 'closed' : 'still receiving'}, discrepancy=${r.flag}.`);
  }

  console.log(`[SP-API] Reconcile done. ${shipmentsDone} new shipments, ${clearedTotal} units cleared.`);
  if (failed) return { ok: false, error: `${failed} shipment(s) could not be read from Amazon — will retry next run`, shipments: shipmentsDone, cleared: clearedTotal };
  return { ok: true, shipments: shipmentsDone, cleared: clearedTotal };
}

// Manual trigger from the UI
app.post('/api/sync-fba', auth, async (req, res) => {
  const result = await reconcileInTransit();
  res.json(result);
});

// Amazon's own status for every app shipment it hasn't finished with, so
// Admin → Shipments can show "Delivered" / "Receiving" like Seller Central
// instead of just our "In transit" / "Received".
async function refreshShipmentStatuses() {
  const ids = (await pool.query(`SELECT shipment_id FROM inv_shipments
    WHERE COALESCE(amz_status,'') NOT IN ('CLOSED','CANCELLED','DELETED')
      AND created_at > now() - interval '180 days'`)).rows.map(r => r.shipment_id);
  if (!ids.length) return 0;
  const st = await getShipmentStatuses(ids);
  let n = 0;
  for (const id of ids) {
    const v = st[String(id).toUpperCase()];
    if (v) { await pool.query('UPDATE inv_shipments SET amz_status=$2, amz_status_at=now() WHERE shipment_id=$1', [id, v]); n++; }
  }
  return n;
}
// Statuses, then check-ins / received counts. Used by the Shipments page's
// "Update from Amazon" button (and on opening the page), the 2-hourly check
// and the morning sync. One at a time: a second request joins the running one.
let shipRefresh = { running: false, startedAt: null, finishedAt: null, step: '', result: null, error: null };
let shipRefreshPromise = null;
function refreshShipmentsFromAmazon(trigger) {
  if (shipRefreshPromise) return shipRefreshPromise;
  shipRefresh = { running: true, startedAt: new Date().toISOString(), finishedAt: null, step: 'Reading shipment statuses…', result: null, error: null, trigger };
  shipRefreshPromise = (async () => {
    const result = { statuses: 0, checkedIn: 0 }, errors = [];
    try { result.statuses = await refreshShipmentStatuses(); } catch (e) { errors.push('statuses: ' + e.message); }
    shipRefresh.step = 'Checking received counts…';
    try {
      const r = await reconcileInTransit();
      if (r && r.ok === false) errors.push(r.error); else result.checkedIn = (r && r.shipments) || 0;
    } catch (e) { errors.push(e.message); }
    // Shipments from another location: status and counts only, until closed.
    try {
      const ids = (await pool.query(`SELECT shipment_id FROM inv_other_shipments
        WHERE COALESCE(amz_status,'') NOT IN ('CLOSED','CANCELLED','DELETED')`)).rows.map(r => r.shipment_id);
      if (ids.length) { shipRefresh.step = 'Reading shipments from other locations…'; result.other = await refreshOtherShipments(ids); }
    } catch (e) { errors.push('other-location shipments: ' + e.message); }
    // Every shipment Amazon has open, with shipped / received per SKU, for
    // Admin → In Transit (it used to list only what the app recorded, so a
    // shipment made in Send to Amazon and never posted here was missing).
    shipRefresh.step = 'Reading every open shipment at Amazon…';
    try {
      const pipe = await Promise.race([
        getInboundPipeline(180, t => { shipRefresh.step = t; }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('open shipments took over 4 minutes — skipped this time')), 4 * 60000)),
      ]);
      await saveCache('inbound_open', { at: new Date().toISOString(), shipments: pipe.shipments || [] });
      result.open = (pipe.shipments || []).length;
    } catch (e) { errors.push('open shipments: ' + e.message); }
    shipRefresh.result = result; shipRefresh.error = errors.length ? errors.join(' · ') : null;
    shipRefresh.finishedAt = new Date().toISOString(); shipRefresh.step = shipRefresh.error ? 'Finished with problems' : 'Done';
    if (!shipRefresh.error || result.statuses) { try { await saveCache('shipments_checked', { at: shipRefresh.finishedAt, trigger, result, error: shipRefresh.error }); } catch (e) {} }
    return shipRefresh;
  })().finally(() => { shipRefresh.running = false; shipRefreshPromise = null; });
  return shipRefreshPromise;
}
app.post('/api/shipments/refresh', auth, (req, res) => {
  const already = !!shipRefreshPromise;
  refreshShipmentsFromAmazon('manual').catch(e => console.error('[Shipments] refresh failed:', e.message));
  res.json({ ok: true, already });
});
app.get('/api/shipments/refresh/status', auth, async (req, res) => {
  const last = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='shipments_checked'")).rows[0];
  res.json({ ok: true, ...shipRefresh, last: last ? last.data : null });
});

// Auto-run every 3 hours
const RECONCILE_INTERVAL_MS = 3 * 60 * 60 * 1000;
setInterval(() => {
  refreshShipmentsFromAmazon('3-hourly').catch(e => console.error('[SP-API] scheduled reconcile error:', e.message));
  packRefreshStatuses(true).catch(e => console.error('[2D] status refresh failed:', e.message));
}, RECONCILE_INTERVAL_MS).unref();

// Given a product ASIN + quantity, expand into actual stock deductions.
// If it's a bundle, return component singles; else return itself.
// Take shipped units off the Prepped & Ready list.
//
// Prepped is stored as scanned: a single under its own ASIN, a duo under the
// DUO's ASIN. Shipping used to subtract the single's row twice (ship 10 of 20
// prepped and it showed 0), and for a duo it also ate the components' own
// single-prepped rows. Now the scanned ASIN comes off first; only if a duo
// ships beyond what was prepped as duos (e.g. it was prepped as two singles)
// does the shortfall come off the component singles.
async function consumePrepped(db, matchedAsin, qty, parts) {
  const cur = await db.query('SELECT qty FROM inv_prepped WHERE asin=$1 FOR UPDATE', [matchedAsin]);
  const have = cur.rows[0] ? cur.rows[0].qty : 0;
  const take = Math.min(have, qty);
  if (take > 0) await db.query('UPDATE inv_prepped SET qty = qty - $1, updated_at=now() WHERE asin=$2', [take, matchedAsin]);
  const short = qty - take;
  if (short > 0 && parts.length && parts[0].fromBundle) {
    for (const part of parts) {
      const per = part.qty / qty;
      await db.query('UPDATE inv_prepped SET qty = GREATEST(0, qty - $1), updated_at=now() WHERE asin=$2', [short * per, part.asin]);
    }
  }
}

// A shipment's units should be deducted once. Re-uploading the same plan or
// re-posting the same pack slip used to deduct On Hand again and double the
// transit count. Locks the shipment row (so two uploads at once queue up) and
// reports how many units are already recorded against it.
async function lockShipment(db, shipmentId, shipmentName) {
  await db.query(
    `INSERT INTO inv_shipments(shipment_id, shipment_name) VALUES($1,$2)
     ON CONFLICT (shipment_id) DO UPDATE SET shipment_name = COALESCE(NULLIF($2,''), inv_shipments.shipment_name)`,
    [shipmentId, shipmentName || '']);
  await db.query('SELECT 1 FROM inv_shipments WHERE shipment_id=$1 FOR UPDATE', [shipmentId]);
  const r = await db.query('SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_shipment_items WHERE shipment_id=$1', [shipmentId]);
  return r.rows[0].n;
}

async function expandToComponents(asin, qty) {
  const comps = await pool.query(
    `SELECT b.component_asin AS asin, b.qty AS per, p.name
     FROM inv_bundles b JOIN inv_products p ON p.asin = b.component_asin
     WHERE b.bundle_asin = $1`, [asin]);
  if (comps.rows.length) {
    return comps.rows.map(c => ({ asin: c.asin, qty: qty * c.per, name: c.name, fromBundle: true }));
  }
  const self = await pool.query('SELECT name FROM inv_products WHERE asin=$1', [asin]);
  return [{ asin, qty, name: self.rows[0]?.name || '', fromBundle: false }];
}

// ---- Bundle management endpoints ----
// Every duo, its listing in the catalog or not (owner 11/5: "Duo items shows
// a few items, Duos I can build shows only one — not matching"). This used
// to JOIN the duo's own listing, so a duo whose listing isn't in the catalog
// dropped out of Duos I can build while the bottle cards (partners, from
// /api/products) still listed it. Such a duo is named from the last FBA
// inventory pull, else by its ASIN.
app.get('/api/bundles', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT b.bundle_asin, bp.name AS bundle_name, (bp.asin IS NOT NULL) AS in_catalog, b.component_asin, cp.name AS component_name, b.qty
     FROM inv_bundles b
     LEFT JOIN inv_products bp ON bp.asin = b.bundle_asin
     JOIN inv_products cp ON cp.asin = b.component_asin
     ORDER BY bp.name NULLS LAST, b.bundle_asin`);
  if (rows.some(r => !r.bundle_name)) {
    const fc = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_inventory'")).rows[0];
    const fbaName = {}; for (const f of ((fc && fc.data) || [])) if (f && f.asin && f.name) fbaName[f.asin] = f.name;
    for (const r of rows) if (!r.bundle_name) r.bundle_name = fbaName[r.bundle_asin] || ('Duo ' + r.bundle_asin);
  }
  // group by bundle
  const map = {};
  for (const r of rows) {
    (map[r.bundle_asin] = map[r.bundle_asin] || { bundle_asin: r.bundle_asin, bundle_name: r.bundle_name, components: [] })
      .components.push({ asin: r.component_asin, name: r.component_name, qty: r.qty });
  }
  res.json(Object.values(map));
});

app.post('/api/bundles', auth, async (req, res) => {
  // { bundle_asin, components: [{asin, qty}] }  — replaces existing definition
  const { bundle_asin, components } = req.body;
  if (!bundle_asin || !Array.isArray(components) || !components.length)
    return res.status(400).json({ error: 'bundle_asin and components required' });
  await pool.query('DELETE FROM inv_bundles WHERE bundle_asin=$1', [bundle_asin]);
  for (const c of components) {
    await pool.query('INSERT INTO inv_bundles(bundle_asin, component_asin, qty) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [bundle_asin, c.asin, parseInt(c.qty) || 1]);
  }
  res.json({ ok: true });
});

// Bulk import bundles: lines of "duoAsin, singleAsin1, singleAsin2"
app.post('/api/bundles/bulk', auth, async (req, res) => {
  const lines = (req.body.text || '').split('\n');
  let done = 0, errors = [];
  for (const line of lines) {
    const parts = line.split(/[,\t]+/).map(x => x.trim()).filter(Boolean);
    // a pack: "packASIN, singleASIN, 3" (owner 11/24)
    if (parts.length >= 3 && /^\d+$/.test(parts[2])) {
      const r = await definePack(parts[1], parts[0], parseInt(parts[2], 10));
      if (r.status === 200) done++; else errors.push(line.trim() + ' — ' + r.body.error);
      continue;
    }
    if (parts.length < 3) { if(line.trim()) errors.push(line.trim() + ' (need 3 ASINs)'); continue; }
    const [dASIN, c1, c2] = parts;
    // verify all three exist
    const check = await pool.query('SELECT asin FROM inv_products WHERE asin IN ($1,$2,$3)', [dASIN, c1, c2]);
    const found = check.rows.map(r => r.asin);
    const missing = [dASIN, c1, c2].filter(a => !found.includes(a));
    if (missing.length) { errors.push(line.trim() + ' — not in catalog: ' + missing.join(', ')); continue; }
    await pool.query('DELETE FROM inv_bundles WHERE bundle_asin=$1', [dASIN]);
    await pool.query('INSERT INTO inv_bundles(bundle_asin, component_asin, qty) VALUES($1,$2,1),($1,$3,1) ON CONFLICT DO NOTHING', [dASIN, c1, c2]);
    done++;
  }
  if (done) { try { await recomputeCosts(); } catch (e) { console.error('[Costs] reblend after bundles failed (non-fatal):', e.message); } }
  res.json({ ok: true, done, errors });
});

app.post('/api/bundles/delete', auth, async (req, res) => {
  await pool.query('DELETE FROM inv_bundles WHERE bundle_asin=$1', [req.body.bundle_asin]);
  res.json({ ok: true });
});

// Packs (owner 11/24: "some of these new items are coming in as singles from
// distributor however when i list them on amazon a lot of them will be packs of
// 2, pack of 3"). A pack listing is a bundle of ONE item × n, so everything that
// already counts a duo by its bottles (Pending Prep's shelf check, Duos I can
// build, prep scans, shipping, On the way, cost, freight) counts a pack as n of
// the single. The single is what's received and counted on the shelf; the pack
// is only ever built, prepped and shipped. Adds the pack listing to the catalog
// when it isn't there (Amazon's title and picture when Amazon answers) and never
// redefines a listing that is already a bundle of something else.
async function definePack(singleIn, packIn, nIn, nameIn) {
  const single = String(singleIn || '').trim().toUpperCase(), pack = String(packIn || '').trim().toUpperCase();
  const n = Number(nIn), bad = error => ({ status: 400, body: { ok: false, error } });
  if (!/^[A-Z0-9]{10}$/.test(pack)) return bad('The pack\'s ASIN is 10 letters and numbers, like B07DXL29H6 (from the pack\'s Amazon listing).');
  if (pack === single) return bad('The pack has its own Amazon listing with its own ASIN, different from the single\'s.');
  if (!Number.isInteger(n) || n < 2 || n > 24) return bad('A pack holds 2 to 24 of the item.');
  const sp = (await pool.query('SELECT asin, name FROM inv_products WHERE asin=$1', [single])).rows[0];
  if (!sp) return bad('Add the single to the catalog first.');
  let name = String(nameIn || '').trim().slice(0, 300), image = null, amazon = 'not_checked';
  const creds = (process.env.AMAZON_REFRESH_TOKEN_FM || process.env.AMAZON_REFRESH_TOKEN) && (process.env.AMAZON_CLIENT_ID_FM || process.env.AMAZON_CLIENT_ID);
  const known = (await pool.query('SELECT 1 FROM inv_products WHERE asin=$1', [pack])).rows.length > 0;
  if (creds && !known) {
    try {
      const live = (await getCatalogItems([pack]))[pack];
      if (live && live.name) { name = live.name; image = live.image || null; amazon = 'found'; }
      else if (live && live.error && /not found|NOT_FOUND|404|invalid/i.test(live.error)) return bad(`Amazon has no product ${pack}. Check the ASIN on the pack's listing.`);
      else amazon = 'unreachable';
    } catch (e) { amazon = 'unreachable'; }
  }
  if (!name) name = `${sp.name || single} (Pack of ${n})`;
  return withTx(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['bundle:' + pack]);
    if ((await db.query('SELECT 1 FROM inv_bundles WHERE bundle_asin=$1 LIMIT 1', [single])).rows.length)
      return { status: 400, body: { ok: false, error: `${single} is itself a duo or pack. Pick the single item.` } };
    if ((await db.query('SELECT 1 FROM inv_bundles WHERE component_asin=$1 LIMIT 1', [pack])).rows.length)
      return { status: 400, body: { ok: false, error: `${pack} is a bottle inside a duo, so it can't also be a pack.` } };
    const cur = (await db.query(`SELECT b.component_asin, b.qty, p.name FROM inv_bundles b LEFT JOIN inv_products p ON p.asin=b.component_asin WHERE b.bundle_asin=$1`, [pack])).rows;
    if (cur.length) {
      const same = cur.length === 1 && cur[0].component_asin === single && Number(cur[0].qty) === n;
      if (same) return { status: 200, body: { ok: true, already: true, pack, name, n } };
      return { status: 409, body: { ok: false, error: `${pack} is already set up as ${cur.map(c => (c.qty || 1) + '× ' + String(c.name || c.component_asin).slice(0, 50)).join(' + ')}. Remove it in Admin → Bundles first if that's wrong.` } };
    }
    await db.query('INSERT INTO inv_products(asin, name, sku, image) VALUES($1,$2,$3,$4) ON CONFLICT (asin) DO NOTHING', [pack, name, '', image]);
    await db.query('INSERT INTO inv_stock(asin) VALUES($1) ON CONFLICT (asin) DO NOTHING', [pack]);
    await db.query('INSERT INTO inv_bundles(bundle_asin, component_asin, qty) VALUES($1,$2,$3)', [pack, single, n]);
    const nm = (await db.query('SELECT name FROM inv_products WHERE asin=$1', [pack])).rows[0];
    return { status: 200, body: { ok: true, pack, name: (nm && nm.name) || name, n, amazon } };
  });
}
// A kit / duo of DIFFERENT items, set up from its own ASIN (owner 12/1: "im not
// understanding how to make the single nail glue and 1 nail file into a
// bundle/duo on the admin page"; the old box needed the kit's listing already
// in the catalog). Like definePack: the listing is added when it's missing
// (Amazon's title when it answers, else "glue + file"), and a listing already
// set up as something else is refused, never silently redefined.
async function defineKit(kitIn, compsIn) {
  const kit = String(kitIn || '').trim().toUpperCase(), bad = error => ({ status: 400, body: { ok: false, error } });
  if (!/^[A-Z0-9]{10}$/.test(kit)) return bad('The kit\'s ASIN is 10 letters and numbers, like B0DV2252GB (from its Amazon listing).');
  const comps = (Array.isArray(compsIn) ? compsIn : []).map(c => ({ asin: String((c && c.asin) || '').trim(), qty: parseInt(c && c.qty, 10) || 1 })).filter(c => c.asin);
  if (comps.length < 2 || comps.length > 4) return bad('Pick the 2 items that go in it (up to 4).');
  if (new Set(comps.map(c => c.asin)).size !== comps.length) return bad('Pick different items. For the same item twice, use "Pack of the same item".');
  if (comps.some(c => c.asin === kit)) return bad('The kit has its own ASIN, different from its items.');
  if (comps.some(c => c.qty < 1 || c.qty > 24)) return bad('Each item goes in 1 to 24 times.');
  const have = {}; for (const r of (await pool.query('SELECT asin, name FROM inv_products WHERE asin = ANY($1)', [comps.map(c => c.asin)])).rows) have[r.asin] = r;
  const missing = comps.filter(c => !have[c.asin]); if (missing.length) return bad('Not in the catalog yet: ' + missing.map(c => c.asin).join(', ') + '. Add it first (Order Check-In, + Add product to catalog).');
  let name = '', image = null, amazon = 'not_checked';
  const creds = (process.env.AMAZON_REFRESH_TOKEN_FM || process.env.AMAZON_REFRESH_TOKEN) && (process.env.AMAZON_CLIENT_ID_FM || process.env.AMAZON_CLIENT_ID);
  const known = (await pool.query('SELECT 1 FROM inv_products WHERE asin=$1', [kit])).rows.length > 0;
  if (creds && !known) {
    try {
      const live = (await getCatalogItems([kit]))[kit];
      if (live && live.name) { name = live.name; image = live.image || null; amazon = 'found'; }
      else if (live && live.error && /not found|NOT_FOUND|404|invalid/i.test(live.error)) return bad(`Amazon has no product ${kit}. Check the ASIN on the kit's listing.`);
      else amazon = 'unreachable';
    } catch (e) { amazon = 'unreachable'; }
  }
  if (!name) name = comps.map(c => (c.qty > 1 ? c.qty + '× ' : '') + String(have[c.asin].name || c.asin).slice(0, 60)).join(' + ');
  return withTx(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['bundle:' + kit]);
    const nested = (await db.query('SELECT DISTINCT bundle_asin FROM inv_bundles WHERE bundle_asin = ANY($1)', [comps.map(c => c.asin)])).rows;
    if (nested.length) return { status: 400, body: { ok: false, error: `${nested[0].bundle_asin} is itself a duo or pack. Pick the single items.` } };
    if ((await db.query('SELECT 1 FROM inv_bundles WHERE component_asin=$1 LIMIT 1', [kit])).rows.length)
      return { status: 400, body: { ok: false, error: `${kit} is an item inside another bundle, so it can't also be a kit.` } };
    const cur = (await db.query(`SELECT b.component_asin, b.qty, p.name FROM inv_bundles b LEFT JOIN inv_products p ON p.asin=b.component_asin WHERE b.bundle_asin=$1 ORDER BY b.component_asin`, [kit])).rows;
    if (cur.length) {
      const want = comps.map(c => c.asin + '×' + c.qty).sort().join(','), now = cur.map(c => c.component_asin + '×' + (c.qty || 1)).sort().join(',');
      if (want === now) return { status: 200, body: { ok: true, already: true, kit, name } };
      return { status: 409, body: { ok: false, error: `${kit} is already set up as ${cur.map(c => (c.qty || 1) + '× ' + String(c.name || c.component_asin).slice(0, 50)).join(' + ')}. Remove it under Defined Bundles first if that's wrong.` } };
    }
    await db.query('INSERT INTO inv_products(asin, name, sku, image) VALUES($1,$2,$3,$4) ON CONFLICT (asin) DO NOTHING', [kit, name, '', image]);
    await db.query('INSERT INTO inv_stock(asin) VALUES($1) ON CONFLICT (asin) DO NOTHING', [kit]);
    for (const c of comps) await db.query('INSERT INTO inv_bundles(bundle_asin, component_asin, qty) VALUES($1,$2,$3)', [kit, c.asin, c.qty]);
    const nm = (await db.query('SELECT name FROM inv_products WHERE asin=$1', [kit])).rows[0];
    return { status: 200, body: { ok: true, kit, name: (nm && nm.name) || name, amazon } };
  });
}
app.post('/api/kits', auth, async (req, res) => {
  const b = req.body || {};
  const out = await defineKit(b.kit_asin, b.components);
  // the kit's cost is its items' cost (recomputeCosts blends bundles from their parts)
  if (out.status === 200 && !out.body.already) { try { await recomputeCosts(); } catch (e) { console.error('[Costs] reblend after kit failed (non-fatal):', e.message); } }
  res.status(out.status).json(out.body);
});
// Convert a listing that was received and counted as itself into a pack of a
// single (owner 12/1: the Beauty Secrets glue "is already checked in under the
// 2 pack … this is going to be able to calculate overall how many sticks we
// have right?"). In one transaction: the listing's shelf count × n goes to the
// single, the listing becomes Pack of n of it, its Cosmo# links point at the
// single with units × n (so the next invoice checks in sticks), lines on
// invoices not yet checked in follow, and its cost lots move over per piece.
// The single is a catalog ASIN, or a new part made here (no Amazon listing).
// Refused while the listing has Pending Prep, is in a bundle, or is one.
app.post('/api/convert-to-pack', auth, async (req, res) => {
  const b = req.body || {};
  const from = String(b.asin || '').trim().toUpperCase(), n = parseInt(b.n, 10);
  const partName = String(b.part_name || '').trim().slice(0, 200);
  // What the shelf count is (owner 12/1, Ardell): 'packs' (each counted unit a
  // whole pack: the glue, × n) or 'singles' (each counted unit ONE item checked
  // in under the pack's listing: 112 lash boxes under "Pack of TWO" = 56 packs,
  // the count, link and cost lots stay as they are, only the item changes).
  const asSingles = b.counted === 'singles', k = asSingles ? 1 : n;
  let single = String(b.single_asin || '').trim().toUpperCase();
  const bad = e => res.status(400).json({ ok: false, error: e });
  if (!from) return bad('Pick the listing that was counted as packs.');
  if (!(n >= 2 && n <= 24)) return bad('A pack holds 2 to 24.');
  if (!single && !partName) return bad('Pick the single (its ASIN), or name a new part for it.');
  if (single && single === from) return bad('The single has to be a different item from the pack.');
  const out = await withTx(async (db) => {
    const fp = (await db.query('SELECT p.asin, p.name, COALESCE(s.onhand,0)::int AS onhand FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin WHERE p.asin=$1 FOR UPDATE OF p', [from])).rows[0];
    if (!fp) return { status: 404, body: { ok: false, error: `${from} is not in the catalog.` } };
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['bundle:' + from]);
    if ((await db.query('SELECT 1 FROM inv_bundles WHERE bundle_asin=$1 OR component_asin=$1 LIMIT 1', [from])).rows.length)
      return { status: 409, body: { ok: false, error: `${fp.name || from} is already part of a duo, kit or pack. Nothing changed.` } };
    if ((await db.query('SELECT 1 FROM inv_pending_prep WHERE asin=$1 LIMIT 1', [from])).rows.length)
      return { status: 409, body: { ok: false, error: `${fp.name || from} has a Pending Prep job. Finish it or send it back to On Hand first.` } };
    if (!single) {
      const cm = (await db.query('SELECT cosmo_num FROM inv_cosmo_map WHERE asin=$1 ORDER BY cosmo_num LIMIT 1', [from])).rows[0];
      const key = cm ? cm.cosmo_num.replace(/^[^:]*:/, m => m.slice(0, -1) + '-') : from + '-EACH';
      single = ('PART-' + key.toUpperCase().replace(/[^A-Z0-9-]/g, '')).slice(0, 40);
      await db.query('INSERT INTO inv_products(asin, name, sku, is_part, location) SELECT $1,$2,$3,true,location FROM inv_products WHERE asin=$4 ON CONFLICT (asin) DO NOTHING', [single, partName, '', from]);
    }
    const sp = (await db.query('SELECT asin, name FROM inv_products WHERE asin=$1', [single])).rows[0];
    if (!sp) return { status: 400, body: { ok: false, error: `${single} is not in the catalog. Add the single first, or make it a part here.` } };
    if ((await db.query('SELECT 1 FROM inv_bundles WHERE bundle_asin=$1 LIMIT 1', [single])).rows.length)
      return { status: 400, body: { ok: false, error: `${single} is itself a duo or pack. Pick the single item.` } };
    await db.query('INSERT INTO inv_stock(asin) VALUES($1),($2) ON CONFLICT (asin) DO NOTHING', [single, from]);
    const moved = fp.onhand * k;
    // the shelf: N packs counted under the listing are N × n singles
    await db.query('UPDATE inv_stock SET onhand = onhand + $1 WHERE asin=$2', [moved, single]);
    await db.query('UPDATE inv_stock SET onhand = 0 WHERE asin=$1', [from]);
    await db.query('INSERT INTO inv_bundles(bundle_asin, component_asin, qty) VALUES($1,$2,$3)', [from, single, n]);
    // future invoices: the same Cosmo# checks in singles, n per unit it used to be
    const links = await db.query('UPDATE inv_cosmo_map SET asin=$1, units=COALESCE(units,1)*$2 WHERE asin=$3 RETURNING cosmo_num', [single, k, from]);
    await db.query(`UPDATE inv_invoice_items ii SET asin=$1 FROM inv_invoices i
      WHERE ii.order_number=i.order_number AND i.status<>'received' AND ii.asin=$2`, [single, from]);
    // cost lots per piece, so the single costs 1/n and the pack n × that
    await db.query(`UPDATE inv_cost_history h SET asin=$1, unit_cost=h.unit_cost/$3, qty=h.qty*$3 WHERE h.asin=$2
      AND NOT EXISTS (SELECT 1 FROM inv_cost_history x WHERE x.asin=$1 AND x.order_number=h.order_number)`, [single, from, k]);
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5),($1,$6,$7,$8,$9)',
      ['adjust', single, sp.name, moved, `Converted from ${fp.onhand} × ${fp.name || from} (now Pack of ${n})${asSingles ? ', counted as single items' : ''}`,
       from, fp.name, -fp.onhand, `Became Pack of ${n} of ${sp.name || single}: ${fp.onhand} on the shelf moved as ${moved} singles`]);
    return { status: 200, body: { ok: true, from, single, singleName: sp.name, n, counted: asSingles ? 'singles' : 'packs', packs: asSingles ? Math.floor(moved / n) : fp.onhand, singles: moved, links: links.rowCount } };
  });
  if (out.status === 200) { try { await recomputeCosts(); } catch (e) { console.error('[Costs] reblend after convert failed (non-fatal):', e.message); } }
  res.status(out.status).json(out.body);
});
// Hide / show a product's On Hand card (owner 12/1, the nail file parts).
// Display only: no stock, prep or shipment changes.
// A single's packs as On Hand cards of their own, or rows on its card (display only).
app.post('/api/products/pack-cards', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim(), on = !!(req.body && req.body.on);
  if (!asin) return res.status(400).json({ ok: false, error: 'Pick a product.' });
  const r = await pool.query('UPDATE inv_products SET pack_cards=$2 WHERE asin=$1 RETURNING asin', [asin, on]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: 'No product ' + asin + '.' });
  res.json({ ok: true, asin, on });
});
// Scent / variant tag typed by hand (owner 12/1). Display only; '' clears it
// and Amazon's shows again.
app.post('/api/products/variant', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim(), variant = variantLib.cleanTag(req.body && req.body.variant);
  if (!asin) return res.status(400).json({ ok: false, error: 'Pick a product.' });
  const r = await pool.query('UPDATE inv_products SET variant=$2 WHERE asin=$1 RETURNING variant_amz', [asin, variant || null]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: 'No product ' + asin + '.' });
  res.json({ ok: true, asin, variant, variant_amz: r.rows[0].variant_amz });
});
// Amazon's scent / color / style for listings that look alike (same name
// before the comma) and were never asked, or the ASINs given. Runs with every
// Amazon sync; at most 60 a time (Catalog Items, ~2 a second).
async function fillVariants(asins) {
  let list = asins;
  if (!list) {
    const { rows } = await pool.query('SELECT asin, name, variant_amz FROM inv_products WHERE COALESCE(is_part,false)=false');
    const never = new Set(rows.filter(r => r.variant_amz == null).map(r => r.asin));
    list = variantLib.lookAlikes(rows).filter(a => never.has(a));
  }
  list = [...new Set(list)].slice(0, 60);
  if (!list.length) return { asked: 0, found: 0 };
  const live = await getCatalogItems(list);
  let found = 0;
  for (const a of list) {
    const l = live[a];
    if (!l || l.error) continue;
    if (l.variant) found++;
    await pool.query('UPDATE inv_products SET variant_amz=$2 WHERE asin=$1', [a, l.variant || '']);
  }
  return { asked: list.length, found };
}
app.post('/api/products/variant/amazon', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim();
  if (!/^[A-Z0-9]{10}$/.test(asin)) return res.status(400).json({ ok: false, error: 'Pick an Amazon listing.' });
  const r = await fillVariants([asin]);
  const row = (await pool.query('SELECT variant_amz FROM inv_products WHERE asin=$1', [asin])).rows[0];
  res.json({ ok: true, asin, variant_amz: row ? row.variant_amz : null, asked: r.asked });
});
app.post('/api/products/hide', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim(), hidden = !(req.body && req.body.hidden === false);
  if (!asin) return res.status(400).json({ ok: false, error: 'Pick a product.' });
  const r = await pool.query('UPDATE inv_products SET hidden_onhand=$2 WHERE asin=$1 RETURNING name', [asin, hidden]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: 'No product ' + asin + '.' });
  res.json({ ok: true, asin, hidden });
});
app.post('/api/packs', auth, async (req, res) => {
  const b = req.body || {};
  const out = await definePack(b.single_asin, b.pack_asin, parseInt(b.n, 10), b.name);
  // the pack's cost is n × the single's (recomputeCosts blends bundles from their bottles)
  if (out.status === 200 && !out.body.already) { try { await recomputeCosts(); } catch (e) { console.error('[Costs] reblend after pack failed (non-fatal):', e.message); } }
  res.status(out.status).json(out.body);
});

// ---- RECONCILE / INVOICES ----

// Multi-order: split pasted text by "FOR ORDER NUMBER:" and create each invoice
// ============================================================
// RECEIPT AUDIT — READ ONLY, WRITES NOTHING
// Paste the paper invoice; compare it against what the database actually holds
// for that order. Catches both historic failure modes at once:
//   * pages lost to the old per-page DELETE bug (lines missing entirely)
//   * quantities that do not match the paper
// Also reports which received units landed on a COLLIDING cosmo number, i.e.
// stock that may sit on the wrong ASIN.
// ============================================================
app.post('/api/invoices/audit', auth, async (req, res) => {
  const text = (req.body && req.body.text) || '';
  if (!text.trim()) return res.status(400).json({ error: 'Paste the invoice text first.' });

  const orders = parseInvoiceText(text);
  if (!orders.size) return res.status(400).json({ error: 'No "FOR ORDER NUMBER:" headers found in that text.' });

  // Cosmo numbers that more than one mapping claims — stock on these is suspect.
  const collRows = await pool.query(
    `SELECT cosmo_num FROM inv_cosmo_map WHERE asin IN (
       SELECT asin FROM inv_cosmo_map WHERE asin IS NOT NULL AND asin <> ''
       GROUP BY asin HAVING COUNT(*) > 1)`);
  const colliding = new Set(collRows.rows.map(r => r.cosmo_num));

  const report = [];
  for (const [orderNumber, o] of orders) {
    // paper side (merged the same way the importer merges)
    const paper = new Map();
    for (const it of o.items) {
      const prev = paper.get(it.cosmo_num);
      if (prev) prev.qty += it.qty_shipped;
      else paper.set(it.cosmo_num, { cosmo_num: it.cosmo_num, description: it.description, qty: it.qty_shipped });
    }

    const inv = await pool.query('SELECT order_number, invoice_date, status FROM inv_invoices WHERE order_number=$1', [orderNumber]);
    const dbRows = await pool.query(
      `SELECT ii.cosmo_num, ii.description, ii.asin, ii.qty_expected, ii.qty_received, p.name
       FROM inv_invoice_items ii LEFT JOIN inv_products p ON p.asin=ii.asin
       WHERE ii.order_number=$1`, [orderNumber]);
    const db = new Map();
    for (const r of dbRows.rows) db.set(r.cosmo_num, r);

    const missing = [], qtyMismatch = [], suspect = [], extra = [];
    for (const [cn, pp] of paper) {
      const d = db.get(cn);
      if (!d) { missing.push({ cosmo_num: cn, description: pp.description, paperQty: pp.qty }); continue; }
      if (d.qty_expected !== pp.qty) {
        qtyMismatch.push({ cosmo_num: cn, description: pp.description, paperQty: pp.qty, dbExpected: d.qty_expected, dbReceived: d.qty_received });
      }
      if (colliding.has(cn) && d.qty_received > 0) {
        suspect.push({ cosmo_num: cn, description: pp.description, received: d.qty_received, asin: d.asin, mappedName: d.name });
      }
    }
    for (const [cn, d] of db) if (!paper.has(cn)) extra.push({ cosmo_num: cn, description: d.description, dbExpected: d.qty_expected });

    const paperUnits = [...paper.values()].reduce((n, x) => n + x.qty, 0);
    const dbExpectedUnits = dbRows.rows.reduce((n, r) => n + (r.qty_expected || 0), 0);
    const dbReceivedUnits = dbRows.rows.reduce((n, r) => n + (r.qty_received || 0), 0);

    report.push({
      orderNumber,
      inDatabase: inv.rows.length > 0,
      status: inv.rows[0] ? inv.rows[0].status : null,
      pages: o.pages,
      paperLines: paper.size, dbLines: dbRows.rows.length,
      paperUnits, dbExpectedUnits, dbReceivedUnits,
      missing, qtyMismatch, extra, suspect,
      clean: inv.rows.length > 0 && missing.length === 0 && qtyMismatch.length === 0 && extra.length === 0
    });
  }
  res.json({ ok: true, report });
});

app.post('/api/invoices/add-multi', auth, async (req, res) => {
  const { created, errors } = await processInvoiceText(req.body.text || '');
  // Say WHY nothing was added: "No orders found" also covered an order that was
  // refused (already checked in), and the owner kept re-pasting good text (10/14).
  if (!created.length) return res.status(400).json({ error: errors.length ? errors.join('\n') : 'No orders found. Text needs "FOR ORDER NUMBER:" headers.', errors });
  res.json({ ok: true, created, errors });
});

// Upload/paste an invoice -> store as pending
app.post('/api/invoices/add', auth, async (req, res) => {
  const parsed = parseCosmoInvoice(req.body.text || '');
  if (!parsed.orderNumber) return res.status(400).json({ error: 'Could not find order number in invoice' });
  if (!parsed.items.length) return res.status(400).json({ error: 'No line items found' });
  const w = await writeInvoiceLines(parsed.orderNumber, parsed.date || findInvoiceDate(req.body.text || ''), parsed.items);
  if (w.refused) return res.status(409).json({ ok: false, error: w.refused });
  res.json({ ok: true, orderNumber: w.orderNumber, items: parsed.items.length, mapped: w.mapped, unmapped: w.unmapped, carried: w.carried });
});

// List invoices (pending + recent)
app.get('/api/invoices', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT i.order_number, i.invoice_date, i.status, i.created_at, i.supplier, i.held_from,
            COUNT(ii.id)::int AS lines,
            COALESCE(SUM(ii.qty_expected),0)::int AS expected,
            COALESCE(SUM(ii.qty_received),0)::int AS received,
            COALESCE(SUM(ii.qty_owed),0)::int AS owed
     FROM inv_invoices i LEFT JOIN inv_invoice_items ii ON ii.order_number = i.order_number
     GROUP BY i.order_number, i.invoice_date, i.status, i.created_at, i.supplier, i.held_from
     ORDER BY i.created_at DESC LIMIT 100`);
  res.json(rows);
});

// Listings Amazon has stopped (see inv_stopped_listings in initDb). Everyone
// reads the list (the floor's prep window marks them); only the owner changes it.
app.get('/api/stopped', auth, async (req, res) => {
  const { rows } = await pool.query(`SELECT asin, reason, to_char(deadline,'YYYY-MM-DD') AS deadline, stopped_at FROM inv_stopped_listings ORDER BY stopped_at`);
  res.json({ ok: true, stopped: rows });
});
app.post('/api/stopped', ownerAuth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{5,20}$/.test(asin)) return res.status(400).json({ error: 'Pick a listing.' });
  if (req.body.stop === false) {
    await pool.query('DELETE FROM inv_stopped_listings WHERE asin=$1', [asin]);
    return res.json({ ok: true, asin, stopped: false });
  }
  const reason = String(req.body.reason || 'Stopped by Amazon').slice(0, 200);
  const dl = String(req.body.deadline || '').match(/^\d{4}-\d{2}-\d{2}$/) ? req.body.deadline : null;
  await pool.query(`INSERT INTO inv_stopped_listings(asin, reason, deadline) VALUES($1,$2,$3)
                    ON CONFLICT (asin) DO UPDATE SET reason=EXCLUDED.reason, deadline=COALESCE(EXCLUDED.deadline, inv_stopped_listings.deadline)`, [asin, reason, dl]);
  res.json({ ok: true, asin, stopped: true });
});

// Invoices for Amazon (owner 12/11): Account Health asked for supplier
// invoices on 5 listings ("must show the exact configuration you have listed
// for sale … provided for each ASIN"). For each ASIN: the invoice lines that
// ARE that listing (the exact configuration Amazon asks for) and, for a duo /
// pack / kit we build (inv_bundles), the lines of its bottles, kept apart,
// because an invoice for two single bottles does not show a duo. The app keeps
// the invoice's lines, not its PDF: the owner downloads the PDFs from the
// supplier by these numbers. Owner only (it shows costs).
app.get('/api/proof-invoices', ownerAuth, async (req, res) => {
  const asins = [...new Set(String(req.query.asins || '').toUpperCase().split(/[^A-Z0-9-]+/).filter(a => a.length >= 5))].slice(0, 40);
  if (!asins.length) return res.status(400).json({ error: 'Enter one or more ASINs.' });
  const [prods, comps] = await Promise.all([
    pool.query('SELECT asin, name, sku, image FROM inv_products WHERE asin = ANY($1)', [asins]),
    pool.query('SELECT bundle_asin, component_asin, qty FROM inv_bundles WHERE bundle_asin = ANY($1)', [asins]),
  ]);
  const compAsins = [...new Set(comps.rows.map(c => c.component_asin))];
  const all = [...new Set([...asins, ...compAsins])];
  const [lines, names, sold] = await Promise.all([
    pool.query(
      `SELECT ii.asin, ii.cosmo_num, ii.description, ii.qty_expected AS shipped, ii.qty_received AS received, ii.unit_cost,
              i.order_number, COALESCE(i.base_order, i.order_number) AS invoice_no, i.invoice_date, i.supplier, i.status, i.created_at
       FROM inv_invoice_items ii JOIN inv_invoices i ON i.order_number = ii.order_number
       WHERE ii.asin = ANY($1) ORDER BY i.created_at DESC`, [all]),
    pool.query('SELECT asin, name FROM inv_products WHERE asin = ANY($1)', [compAsins]),
    pool.query(`SELECT asin, SUM(units)::int AS units FROM inv_sales_asin_daily
                WHERE asin = ANY($1) AND day > CURRENT_DATE - 365 GROUP BY asin`, [asins]).catch(() => ({ rows: [] })),
  ]);
  const nameOf = new Map([...prods.rows, ...names.rows].map(r => [r.asin, r.name]));
  const soldOf = new Map(sold.rows.map(r => [r.asin, r.units]));
  // Invoice dates are M/D/YY (findInvoiceDate); the check-in date stands in when missing.
  const dayOf = l => {
    const m = String(l.invoice_date || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (m) return new Date(Date.UTC(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1] - 1, +m[2]));
    return l.created_at ? new Date(l.created_at) : null;
  };
  const yearAgo = Date.now() - 365 * 864e5;
  const row = (l, role) => {
    const d = dayOf(l);
    return { role, asin: l.asin, name: nameOf.get(l.asin) || null, invoice: l.invoice_no, order: l.order_number,
      date: l.invoice_date || (d ? d.toISOString().slice(0, 10) : null), recent: !!(d && d.getTime() >= yearAgo),
      supplier: l.supplier || 'Cosmoprof', item: l.cosmo_num, description: l.description,
      shipped: l.shipped, received: l.received, unitCost: l.unit_cost == null ? null : Number(l.unit_cost), status: l.status };
  };
  const out = asins.map(a => {
    const p = prods.rows.find(r => r.asin === a) || {};
    const parts = comps.rows.filter(c => c.bundle_asin === a).map(c => ({ asin: c.component_asin, qty: c.qty || 1, name: nameOf.get(c.component_asin) || null }));
    const own = lines.rows.filter(l => l.asin === a).map(l => row(l, 'listing'));
    const bottles = lines.rows.filter(l => parts.some(c => c.asin === l.asin)).map(l => row(l, 'component'));
    return { asin: a, name: p.name || null, sku: p.sku || null, image: p.image || null, built: parts.length > 0, components: parts,
      sold365: soldOf.has(a) ? soldOf.get(a) : null, own, bottles,
      ownRecent: own.filter(r => r.recent).reduce((n, r) => n + (r.shipped || 0), 0) };
  });
  res.json({ ok: true, listings: out });
});

// Set an invoice's date by hand (for files that did not carry one).
app.post('/api/invoices/:orderNumber/date', auth, async (req, res) => {
  const d = String((req.body && req.body.date) || '').trim();
  const iso = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const val = iso ? `${+iso[2]}/${+iso[3]}/${iso[1].slice(-2)}` : findInvoiceDate(d);
  if (!val) return res.status(400).json({ error: 'Enter a date like 9/18/26.' });
  await pool.query('UPDATE inv_invoices SET invoice_date=$2 WHERE order_number=$1', [req.params.orderNumber, val]);
  res.json({ ok: true, date: val });
});

// Get one invoice's line items (with mapping + progress)
app.get('/api/invoices/:orderNumber', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ii.id, ii.cosmo_num, ii.description, ii.asin, p.name, ii.qty_expected, ii.qty_received, ii.qty_owed,
            -- Typed counts go to whatever the line is linked to. Only a barcode
            -- scan proves the Cosmo# link, so the screen flags the unproven ones
            -- (and products with no barcode saved) for one bottle to be scanned.
            EXISTS(SELECT 1 FROM inv_cosmo_map c WHERE c.cosmo_num=ii.cosmo_num AND c.asin=ii.asin AND c.verified) AS verified,
            EXISTS(SELECT 1 FROM inv_upcs u WHERE u.asin=ii.asin) AS has_upc,
            COALESCE((SELECT c.units FROM inv_cosmo_map c WHERE c.cosmo_num=ii.cosmo_num AND c.asin=ii.asin),1)::int AS units,
            COALESCE(p.is_part,false) AS is_part
     FROM inv_invoice_items ii LEFT JOIN inv_products p ON p.asin = ii.asin
     WHERE ii.order_number=$1 ORDER BY ii.id`, [req.params.orderNumber]);

  // Self-healing: for every line we could NOT map to an ASIN, suggest the most
  // likely products by description so the receiver can bind it in one tap —
  // no need to open a case and scan a bottle.
  try {
    const unmapped = rows.filter(r => !r.asin);
    if (unmapped.length) {
      const cat = await pool.query('SELECT asin, name, sku, image, location FROM inv_products ORDER BY name');
      for (const r of unmapped) r.candidates = suggestProducts(r.description, cat.rows);
    }
  } catch (e) {
    console.error('[Match] candidate build failed (non-fatal):', e.message);
  }

  // Attach pallet-location context so check-in can pre-fill known items and
  // flag brand-new ones that still need a slot.
  try {
    const asins = rows.map(r => r.asin).filter(Boolean);
    const ctx = await buildLocationContext(asins);
    for (const r of rows) {
      const c = r.asin ? ctx[r.asin] : null;
      r.location      = c ? c.location   : null;
      r.suggested_loc = c ? c.suggested  : null;
      r.loc_status    = c ? c.status     : 'unmapped';
      r.onhand        = c ? c.onhand     : 0;
      r.available     = c ? c.available  : 0;
      r.pendingPrep   = c ? c.pendingPrep: 0;
      r.prepped       = c ? c.prepped    : 0;
      r.transit       = c ? c.transit    : 0;
      r.is_component  = c ? c.is_component : false;
    }
  } catch (e) {
    console.error('[Location] context build failed (non-fatal):', e.message);
  }

  res.json(rows);
});

// Full rack map + who is sitting where (drives the check-in dropdown)
app.get('/api/locations', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.asin, p.name, p.location, COALESCE(s.onhand,0)::int AS onhand
     FROM inv_products p LEFT JOIN inv_stock s ON s.asin = p.asin
     WHERE p.location IS NOT NULL ORDER BY p.name`);
  const occupants = {};
  for (const r of rows) (occupants[r.location] = occupants[r.location] || []).push(r);
  res.json({ slots: LOCATION_SLOTS, occupants });
});

// Set or clear one product's pallet location
app.post('/api/location', auth, async (req, res) => {
  const { asin, location } = req.body || {};
  if (!asin) return res.status(400).json({ error: 'asin required' });
  if (location === '' || location == null) {
    await pool.query('UPDATE inv_products SET location=NULL WHERE asin=$1', [asin]);
    return res.json({ ok: true, location: null });
  }
  const loc = normLoc(location);
  if (!loc) return res.status(400).json({ error: 'Invalid location — not on the rack map (' + Object.entries(LOC_ROWS).map(([r, n]) => r + '-1..' + r + '-' + n).join(', ') + ').' });
  await pool.query('UPDATE inv_products SET location=$1 WHERE asin=$2', [loc, asin]);
  res.json({ ok: true, location: loc });
});

// ============================================================
// ITEM LOCATIONS (Admin → Item Locations): every bottle with its pallet
// spot, the rack layout, and suggested spots that keep duo partners side by
// side (lib/locations.js). Locations aren't money data, so viewing works
// with the warehouse login; changing the layout, applying a batch of
// suggestions or clearing everything is owner-only.
// ============================================================
async function locationItems() {
  // Physical bottles: everything that isn't a duo listing, plus duo listings
  // that hold stock of their own (bought as a set).
  const r = await pool.query(`
    SELECT p.asin, p.sku, p.name, p.image, p.location,
           COALESCE(s.onhand,0)::int AS onhand, COALESCE(s.transit,0)::int AS transit,
           EXISTS (SELECT 1 FROM inv_bundles b WHERE b.bundle_asin = p.asin) AS is_bundle
    FROM inv_products p LEFT JOIN inv_stock s ON s.asin = p.asin`);
  const items = r.rows.filter(x => !x.is_bundle || x.onhand > 0);
  const b = await pool.query(`SELECT b.bundle_asin, b.component_asin, p.name AS bundle_name
    FROM inv_bundles b LEFT JOIN inv_products p ON p.asin = b.bundle_asin`);
  const duos = {};
  for (const x of b.rows) (duos[x.bundle_asin] = duos[x.bundle_asin] || { bundle: x.bundle_asin, name: x.bundle_name, components: [] }).components.push(x.component_asin);
  return { items, duos: Object.values(duos) };
}

// Record, for every spot on the rack, whether it holds stock right now. A
// spot is empty when nothing is assigned to it or everything assigned has 0
// in the warehouse. empty_since keeps the first time it was seen empty and
// resets once stock is back. Runs hourly and whenever the screen opens; the
// history starts the first time it runs (earlier emptiness isn't known).
async function trackLocationUsage() {
  if (!LOCATION_SLOTS.length) return;
  const r = await pool.query(`SELECT p.location, SUM(COALESCE(s.onhand,0))::int AS onhand
    FROM inv_products p LEFT JOIN inv_stock s ON s.asin = p.asin
    WHERE p.location IS NOT NULL GROUP BY p.location`);
  const stocked = new Set(r.rows.filter(x => x.onhand > 0).map(x => x.location));
  await pool.query(`
    INSERT INTO inv_location_usage(location, empty_since, last_stocked_at, updated_at)
    SELECT l, CASE WHEN s THEN NULL ELSE now() END, CASE WHEN s THEN now() END, now()
    FROM unnest($1::text[], $2::bool[]) AS t(l, s)
    ON CONFLICT (location) DO UPDATE SET
      empty_since = CASE WHEN EXCLUDED.last_stocked_at IS NOT NULL THEN NULL
                         ELSE COALESCE(inv_location_usage.empty_since, now()) END,
      last_stocked_at = COALESCE(EXCLUDED.last_stocked_at, inv_location_usage.last_stocked_at),
      updated_at = now()`, [LOCATION_SLOTS, LOCATION_SLOTS.map(l => stocked.has(l))]);
}
setInterval(() => { trackLocationUsage().catch(e => console.error('[Locations] usage tracking failed:', e.message)); }, 60 * 60 * 1000).unref();

app.get('/api/item-locations', auth, async (req, res) => {
  try { await trackLocationUsage(); } catch (e) { console.error('[Locations] usage tracking failed:', e.message); }
  const { items, duos } = await locationItems();
  const by = {}; for (const it of items) by[it.asin] = it;
  const partners = {};
  for (const d of duos) for (const a of d.components) for (const o of d.components) if (a !== o && by[o])
    (partners[a] = partners[a] || []).push({ asin: o, name: by[o].name, location: by[o].location, duo: d.bundle, duoName: d.name });
  const slotSet = new Set(LOCATION_SLOTS);
  const list = items.map(it => ({ asin: it.asin, sku: it.sku, name: it.name, image: it.image, location: it.location,
    onRack: !it.location || slotSet.has(it.location), onhand: it.onhand, transit: it.transit, partners: partners[it.asin] || [] }));
  list.sort((a, b) => slotKey(a.location) - slotKey(b.location) || String(a.name).localeCompare(String(b.name)));
  // bends: how the rows stand in the warehouse, for drawing the rack map —
  // { A: 4 } = A-1..A-4 go up the left side, then A-5… run to the right (an L).
  const sh = await pool.query("SELECT data FROM inv_cache WHERE cache_key='rack_shape'");
  const us = await pool.query('SELECT location, empty_since, last_stocked_at FROM inv_location_usage WHERE location = ANY($1::text[])', [LOCATION_SLOTS]);
  const usage = {}; for (const u of us.rows) usage[u.location] = { emptySince: u.empty_since, lastStocked: u.last_stocked_at };
  res.json({ ok: true, rows: { ...LOC_ROWS }, bends: (sh.rows[0] && sh.rows[0].data) || {}, slots: LOCATION_SLOTS, items: list, usage });
});

// Spots empty for `days`+ days, each with replacements: bottles with stock
// and no spot yet first (the owner's preference), then fast sellers that
// could move there; a candidate whose duo partner sits right beside the spot
// goes first. Owner only: ranked by sales.
app.get('/api/item-locations/idle', ownerAuth, async (req, res) => {
  const days = Math.max(1, Math.min(365, parseInt(req.query.days, 10) || 30));
  try { await trackLocationUsage(); } catch (e) {}
  const idle = (await pool.query(`SELECT location, empty_since, last_stocked_at FROM inv_location_usage
    WHERE empty_since IS NOT NULL AND empty_since <= now() - ($1 || ' days')::interval AND location = ANY($2::text[])`, [String(days), LOCATION_SLOTS])).rows;
  if (!idle.length) return res.json({ ok: true, days, spots: [] });
  const { items, duos } = await locationItems();
  // monthly sales per ASIN from the velocity cache (same basis as planning)
  const vc = await pool.query("SELECT data FROM inv_cache WHERE cache_key='velocity'");
  const vdays = (vc.rows[0] && vc.rows[0].data && vc.rows[0].data.days) || 30;
  const velBySku = {}, velByAsin = {};
  for (const v of ((vc.rows[0] && vc.rows[0].data && vc.rows[0].data.items) || [])) {
    if (v.sku) velBySku[v.sku] = v.sold || 0;
    if (v.asin) velByAsin[v.asin] = (velByAsin[v.asin] || 0) + (v.sold || 0);
  }
  const monthly = (it) => { const s = (it.sku && velBySku[it.sku] != null) ? velBySku[it.sku] : (velByAsin[it.asin] || 0); return Math.round(s * 30 / vdays); };
  const partners = {};
  for (const d of duos) for (const a of d.components) for (const o of d.components) if (a !== o) (partners[a] = partners[a] || new Set()).add(o);
  const byAsin = {}; for (const it of items) byAsin[it.asin] = it;
  const idleSet = new Set(idle.map(x => x.location));
  const near = (loc, asin) => {
    const m = loc.match(/^([A-Z])-(\d+)$/); if (!m) return false;
    return [...(partners[asin] || [])].some(p => byAsin[p] && [m[1] + '-' + (+m[2] - 1), m[1] + '-' + (+m[2] + 1)].includes(byAsin[p].location));
  };
  const noSpot = items.filter(it => !it.location && it.onhand > 0);
  const fast = items.filter(it => it.location && !idleSet.has(it.location) && it.onhand > 0).map(it => ({ it, m: monthly(it) }))
    .filter(x => x.m > 0).sort((a, b) => b.m - a.m).slice(0, 15);
  const spots = idle.map(u => {
    const occ = items.filter(it => it.location === u.location).map(it => ({ asin: it.asin, name: it.name, onhand: it.onhand }));
    const a = noSpot.map(it => ({ asin: it.asin, name: it.name, image: it.image, onhand: it.onhand, perMonth: monthly(it), kind: 'nospot', besidePartner: near(u.location, it.asin) }));
    const b = fast.map(({ it, m }) => ({ asin: it.asin, name: it.name, image: it.image, onhand: it.onhand, perMonth: m, kind: 'fast', from: it.location, besidePartner: near(u.location, it.asin) }));
    const rank = (x, y) => (y.besidePartner - x.besidePartner) || (y.perMonth - x.perMonth);
    return { location: u.location, emptySince: u.empty_since, lastStocked: u.last_stocked_at,
      days: Math.floor((Date.now() - new Date(u.empty_since).getTime()) / 86400000), occupants: occ,
      candidates: [...a.sort(rank).slice(0, 4), ...b.sort(rank).slice(0, 2)] };
  }).sort((x, y) => y.days - x.days);
  res.json({ ok: true, days, spots });
});

// Suggested spots for bottles without one. Nothing is saved here.
app.post('/api/item-locations/suggest', auth, async (req, res) => {
  const onlyStocked = !(req.body && req.body.onlyStocked === false);
  const { items, duos } = await locationItems();
  const slotSet = new Set(LOCATION_SLOTS);
  // Keep existing spots (even if off the new map they stay as they are);
  // only bottles without a spot on the map get a suggestion.
  const pool_ = items.filter(it => (it.location && slotSet.has(it.location)) || !onlyStocked || it.onhand > 0 || it.transit > 0)
    .map(it => ({ asin: it.asin, name: it.name, location: it.location && slotSet.has(it.location) ? it.location : null }));
  const plan = planLocations(pool_, duos, LOCATION_SLOTS);
  const by = {}; for (const it of items) by[it.asin] = it;
  res.json({ ok: true, ...plan, unplacedNames: plan.unplaced.map(a => (by[a] && by[a].name) || a) });
});

app.post('/api/item-locations/apply', ownerAuth, async (req, res) => {
  const list = Array.isArray(req.body && req.body.assignments) ? req.body.assignments : [];
  if (!list.length) return res.status(400).json({ ok: false, error: 'Nothing to apply.' });
  const bad = list.filter(x => !x || !x.asin || !normLoc(x.location));
  if (bad.length) return res.status(400).json({ ok: false, error: bad.length + ' location(s) aren\'t on the rack map.' });
  const n = await withTx(async (db) => {
    let c = 0;
    for (const x of list) { const u = await db.query('UPDATE inv_products SET location=$1 WHERE asin=$2', [normLoc(x.location), String(x.asin)]); c += u.rowCount; }
    return c;
  });
  res.json({ ok: true, applied: n });
});

app.post('/api/item-locations/clear', ownerAuth, async (req, res) => {
  const r = await pool.query('UPDATE inv_products SET location=NULL WHERE location IS NOT NULL');
  res.json({ ok: true, cleared: r.rowCount });
});

app.post('/api/rack-layout', ownerAuth, async (req, res) => {
  let rows;
  try { rows = setRackLayout(req.body && req.body.rows); }
  catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
  await saveCache('rack_layout', rows);
  // Row shapes for the map only (spot names don't change).
  const bends = {};
  for (const [r, v] of Object.entries((req.body && req.body.bends) || {})) {
    const k = parseInt(v, 10);
    if (rows[r] && k > 0 && k < rows[r]) bends[r] = k;
  }
  await saveCache('rack_shape', bends);
  const off = await pool.query('SELECT COUNT(*)::int AS n FROM inv_products WHERE location IS NOT NULL AND NOT (location = ANY($1::text[]))', [LOCATION_SLOTS]);
  res.json({ ok: true, rows, bends, slots: LOCATION_SLOTS.length, offMap: off.rows[0].n });
});

// Scan an item against an open invoice -> increment received for that line
app.post('/api/invoices/:orderNumber/scan', auth, pendingInvoiceOnly, async (req, res) => {
  const order = req.params.orderNumber;
  const code = (req.body.code || '').trim();
  const qty = req.body.qty == null || req.body.qty === '' ? 1 : parseInt(req.body.qty);
  if (badQty(qty)) return res.status(400).json({ ok: false, error: `Quantity must be 1–${MAX_QTY}.` });
  // resolve scanned code -> asin (via multi-upc, asin, or sku)
  let r = await pool.query('SELECT asin FROM inv_upcs WHERE upc_norm=$1 LIMIT 1', [normCode(code)]);
  let asin = r.rows[0]?.asin;
  if (!asin) {
    r = await pool.query('SELECT asin FROM inv_products WHERE UPPER(asin)=UPPER($1) OR UPPER(sku)=UPPER($1) LIMIT 1', [code]);
    asin = r.rows[0]?.asin;
  }
  if (!asin) return res.json({ ok: false, reason: 'unknown_code', code });

  // find the matching invoice line
  const line = await pool.query('SELECT id, cosmo_num, description, qty_expected, qty_received FROM inv_invoice_items WHERE order_number=$1 AND asin=$2 LIMIT 1', [order, asin]);

  if (!line.rows.length) {
    const prod = await pool.query('SELECT asin, name FROM inv_products WHERE asin=$1', [asin]);
    const scannedName = prod.rows[0] ? prod.rows[0].name : '';
    const all = await pool.query(
      `SELECT ii.cosmo_num, ii.description, ii.asin, ii.qty_expected, ii.qty_received, p.name AS mapped_name
       FROM inv_invoice_items ii LEFT JOIN inv_products p ON p.asin=ii.asin
       WHERE ii.order_number=$1`, [order]);

    // ---- CASE 1: there are UNMAPPED lines. The barcode can create the
    // Cosmo# -> ASIN link outright, which is the whole point: one scan per new
    // SKU, ever, and the mapping is barcode-proven rather than typed.
    const unmapped = all.rows.filter(r => !r.asin);
    if (unmapped.length) {
      const ranked = unmapped
        .map(u => ({
          cosmo_num: u.cosmo_num, description: u.description,
          qty_expected: u.qty_expected,
          score: matchScore(u.description, scannedName),
          warnings: crossCheck(u.description, scannedName)
        }))
        .sort((a, b) => (a.warnings.length - b.warnings.length) || (b.score - a.score));
      return res.json({
        ok: false, reason: 'bind_unmapped', code,
        scanned: { asin, name: scannedName || asin },
        candidates: ranked,
        // Only auto-propose a line when it is the sole candidate with no
        // type/size objection — never pre-select something the cross-check
        // already disputes.
        autoPick: (ranked.length === 1 && !ranked[0].warnings.length) ? ranked[0] : null
      });
    }

    // ---- CASE 2: every line is mapped, so one of them is probably mapped WRONG.
    let suspect = null, bestScore = 0;
    for (const o of all.rows) {
      const sc = matchScore(o.description, scannedName);
      if (sc > bestScore && sc >= 0.4) { bestScore = sc; suspect = o; }
    }
    if (suspect) {
      return res.json({
        ok: false, reason: 'mapping_mismatch', code,
        scanned: { asin, name: scannedName || asin },
        suspect: {
          cosmo_num: suspect.cosmo_num, description: suspect.description,
          mapped_asin: suspect.asin, mapped_name: suspect.mapped_name
        },
        confidence: Math.min(99, Math.round(bestScore * 100))
      });
    }
    return res.json({ ok: false, reason: 'not_on_invoice', asin, scannedName });
  }

  await pool.query('UPDATE inv_invoice_items SET qty_received = qty_received + $1 WHERE id=$2', [qty, line.rows[0].id]);

  // The barcode agrees with the mapping -> promote it to VERIFIED.
  let verified = false;
  const cnum = line.rows[0].cosmo_num;
  if (cnum) {
    try {
      const r = await pool.query(
        `UPDATE inv_cosmo_map SET verified=true, verified_at=now(), verified_upc=$1
         WHERE cosmo_num=$2 AND asin=$3 AND verified IS NOT true RETURNING cosmo_num`,
        [normCode(code), cnum, asin]);
      verified = r.rowCount > 0;
      if (verified) console.log(`[Verify] Cosmo# ${cnum} -> ${asin} confirmed by barcode ${code}.`);
    } catch (e) { console.error('[Verify] failed (non-fatal):', e.message); }
  }

  const np = await pool.query('SELECT p.name, ii.qty_expected, ii.qty_received FROM inv_invoice_items ii JOIN inv_products p ON p.asin=ii.asin WHERE ii.id=$1', [line.rows[0].id]);
  res.json({ ok: true, asin, line: np.rows[0], justVerified: verified });
});

// Repoint a cosmo_num at the ASIN a scan proved, and mark it verified.
app.post('/api/cosmo-map/fix', auth, async (req, res) => {
  const { cosmo_num, asin, upc, order } = req.body || {};
  if (!cosmo_num || !asin) return res.status(400).json({ error: 'cosmo_num + asin required' });
  await pool.query(
    `INSERT INTO inv_cosmo_map(cosmo_num, asin, verified, verified_at, verified_upc, source)
     VALUES($1,$2,true,now(),$3,'barcode-fix')
     ON CONFLICT (cosmo_num) DO UPDATE SET asin=$2, verified=true, verified_at=now(), verified_upc=$3, source='barcode-fix'`,
    [cosmo_num, asin, upc ? normCode(upc) : null]);
  // repoint the invoice line(s) using this cosmo_num
  if (order) {
    await pool.query('UPDATE inv_invoice_items SET asin=$1 WHERE order_number=$2 AND cosmo_num=$3', [asin, order, cosmo_num]);
  } else {
    await pool.query('UPDATE inv_invoice_items SET asin=$1 WHERE cosmo_num=$2', [asin, cosmo_num]);
  }
  console.log(`[Verify] Cosmo# ${cosmo_num} REPOINTED to ${asin} by barcode.`);
  res.json({ ok: true });
});

// Mapping health — which cosmo_num -> ASIN links are barcode-proven vs guessed.
app.get('/api/mapping-health', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.cosmo_num, c.asin, c.verified, c.verified_at, c.source,
            p.name, p.image, p.location,
            EXISTS(SELECT 1 FROM inv_bundles WHERE component_asin=c.asin) AS is_component
     FROM inv_cosmo_map c LEFT JOIN inv_products p ON p.asin=c.asin
     ORDER BY c.verified NULLS FIRST, p.name`);
  const total = await pool.query('SELECT COUNT(*)::int AS n FROM inv_products');
  const verified = rows.filter(r => r.verified);
  const unverified = rows.filter(r => !r.verified);
  const orphans = rows.filter(r => !r.name);

  // ---- COLLISIONS ----
  // Cosmoprof issues a separate item number per SIZE and per variant, so two
  // numbers pointing at one ASIN means at least one of them is wrong. This is
  // deterministic — no barcode needed — and it is the highest-signal error in
  // the whole map.
  const coll = await pool.query(
    `SELECT c.asin, p.name, p.image,
            array_agg(c.cosmo_num ORDER BY c.cosmo_num) AS nums,
            COUNT(*)::int AS n
     FROM inv_cosmo_map c LEFT JOIN inv_products p ON p.asin = c.asin
     WHERE c.asin IS NOT NULL AND c.asin <> ''
     GROUP BY c.asin, p.name, p.image
     HAVING COUNT(*) > 1
     ORDER BY COUNT(*) DESC, p.name`);

  // Most recent invoice description for each colliding number, so the user can
  // see WHICH is the liter and which is the 10.1oz.
  const descRows = await pool.query(
    `SELECT DISTINCT ON (cosmo_num) cosmo_num, description
     FROM inv_invoice_items WHERE description IS NOT NULL
     ORDER BY cosmo_num, id DESC`);
  const descMap = {};
  for (const d of descRows.rows) descMap[d.cosmo_num] = d.description;

  const collisions = coll.rows.map(c => ({
    asin: c.asin, name: c.name, image: c.image, count: c.n,
    numbers: c.nums.map(nm => ({ cosmo_num: nm, description: descMap[nm] || null }))
  }));

  // ---- UPC COVERAGE ----
  // The barcode is the anchor for everything else, so show exactly how much of
  // the catalog can currently be identified by scanning a bottle.
  const upcStats = await pool.query(
    `SELECT (SELECT COUNT(*)::int FROM inv_upcs) AS barcodes,
            (SELECT COUNT(DISTINCT asin)::int FROM inv_upcs) AS products_with_upc`);
  const noUpc = await pool.query(
    `SELECT p.asin, p.name, p.image, p.location,
            EXISTS(SELECT 1 FROM inv_bundles WHERE component_asin=p.asin) AS is_component,
            COALESCE(s.onhand,0)::int AS onhand
     FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin
     WHERE NOT EXISTS(SELECT 1 FROM inv_upcs u WHERE u.asin=p.asin)
       AND NOT EXISTS(SELECT 1 FROM inv_bundles b WHERE b.bundle_asin=p.asin)
     ORDER BY COALESCE(s.onhand,0) DESC, p.name`);

  res.json({
    mapped: rows.length,
    catalog: total.rows[0].n,
    barcodes: upcStats.rows[0].barcodes,
    productsWithUpc: upcStats.rows[0].products_with_upc,
    productsWithoutUpc: noUpc.rows.length,
    missingUpc: noUpc.rows,
    verifiedCount: verified.length,
    unverifiedCount: unverified.length,
    orphanCount: orphans.length,
    collisionCount: collisions.length,
    collisions,
    unmappedProducts: total.rows[0].n - rows.length,
    rows
  });
});

// ============================================================
// REFRESH PRODUCT NAMES FROM AMAZON
// inv_products.name is frozen from the original seed file. Brands rewrite
// listings, and a stale title silently breaks invoice description matching.
// Long-running, so it runs as a background job and is PREVIEW-FIRST: nothing
// is written until the user reviews the diffs and applies them.
// ============================================================
let nameJob = { running:false, done:false, error:null, progress:'', changes:[], checked:0, startedAt:null };

app.post('/api/refresh-names/start', auth, async (req, res) => {
  if (nameJob.running) return res.json({ ok:true, already:true });
  nameJob = { running:true, done:false, error:null, progress:'starting…', changes:[], checked:0, startedAt:new Date() };
  res.json({ ok:true });

  (async () => {
    try {
      const { rows } = await pool.query('SELECT asin, name, image FROM inv_products ORDER BY name');
      const asins = rows.map(r => r.asin);
      nameJob.progress = `looking up ${asins.length} products on Amazon…`;
      const live = await getCatalogItems(asins, p => { nameJob.progress = p; });

      const changes = [];
      for (const r of rows) {
        const l = live[r.asin];
        if (!l || l.error || !l.name) continue;
        nameJob.checked++;
        const oldName = (r.name || '').trim();
        const newName = l.name.trim();
        if (newName && newName !== oldName) {
          changes.push({ asin: r.asin, oldName, newName, image: l.image || r.image || null });
        }
      }
      nameJob.changes = changes;
      nameJob.progress = `${changes.length} name change(s) found out of ${nameJob.checked} checked.`;
      nameJob.running = false; nameJob.done = true;
      console.log(`[Names] ${changes.length} of ${nameJob.checked} product titles differ from Amazon.`);
    } catch (e) {
      nameJob.running = false; nameJob.error = e.message;
      console.error('[Names] refresh failed:', e.message);
    }
  })();
});

app.get('/api/refresh-names/status', auth, (req, res) => res.json(nameJob));

// Apply reviewed name changes (optionally a subset, by ASIN).
app.post('/api/refresh-names/apply', auth, async (req, res) => {
  const only = (req.body && Array.isArray(req.body.asins)) ? new Set(req.body.asins) : null;
  let applied = 0;
  for (const c of nameJob.changes) {
    if (only && !only.has(c.asin)) continue;
    await pool.query('UPDATE inv_products SET name=$1 WHERE asin=$2', [c.newName, c.asin]);
    if (c.image) await pool.query("UPDATE inv_products SET image=$1 WHERE asin=$2 AND (image IS NULL OR image='')", [c.image, c.asin]);
    applied++;
  }
  nameJob.changes = nameJob.changes.filter(c => only ? !only.has(c.asin) : false);
  console.log(`[Names] Applied ${applied} title updates.`);
  res.json({ ok:true, applied });
});

// Before a barcode is bound to a product, check that product against every line
// on the invoice. If it conflicts with ALL of them on type or size, the person
// is probably about to assign the wrong item.
app.post('/api/upc-precheck', auth, async (req, res) => {
  const { asin, order } = req.body || {};
  if (!asin) return res.status(400).json({ error: 'asin required' });
  const prod = await pool.query('SELECT asin, name FROM inv_products WHERE asin=$1', [asin]);
  if (!prod.rows.length) return res.status(404).json({ error: 'product not found' });
  const name = prod.rows[0].name || '';

  if (!order) return res.json({ ok: true, name, lines: [], anyCompatible: true });

  const lines = await pool.query(
    'SELECT cosmo_num, description, asin FROM inv_invoice_items WHERE order_number=$1', [order]);

  const checked = lines.rows.map(l => ({
    cosmo_num: l.cosmo_num, description: l.description, alreadyLinked: !!l.asin,
    warnings: crossCheck(l.description, name),
    score: matchScore(l.description, name)
  })).sort((a, b) => (a.warnings.length - b.warnings.length) || (b.score - a.score));

  const compatible = checked.filter(c => c.warnings.length === 0);
  res.json({
    ok: true, name,
    lines: checked.slice(0, 6),
    anyCompatible: compatible.length > 0,
    best: compatible[0] || checked[0] || null
  });
});

   // >3% under regular counts as a sale lot

// Recompute blended costs for every ASIN that has purchase history.
async function recomputeCosts() {
  const { rows } = await pool.query('SELECT asin, order_number, invoice_date, unit_cost, qty FROM inv_cost_history WHERE qty > 0');
  const byAsin = {};
  for (const r of rows) (byAsin[r.asin] = byAsin[r.asin] || []).push(r);
  let n = 0;
  for (const asin of Object.keys(byAsin)) {
    // A hand-entered cost (order_number 'MANUAL') stands in only until a real
    // invoice lot exists for that product — then the invoice alone decides.
    const real = byAsin[asin].filter(l => l.order_number !== 'MANUAL');
    const b = blendCosts(real.length ? real : byAsin[asin]);
    if (!b) continue;
    await pool.query('UPDATE inv_products SET avg_cost=$1, regular_cost=$2, unit_cost=$3 WHERE asin=$4',
      [b.avg, b.regular, b.avg, asin]);
    n++;
  }
  // Duos and bundles: cost = sum of component costs × qty, unless the bundle
  // was bought as a set and has invoice lots of its own. A bundle with any
  // uncosted component is left blank rather than half-costed.
  let bundles = 0, blanked = 0;
  try {
    const bm = await pool.query('SELECT bundle_asin, component_asin, qty FROM inv_bundles');
    const comps = {};
    for (const r of bm.rows) (comps[r.bundle_asin] = comps[r.bundle_asin] || []).push(r);
    const pc = await pool.query('SELECT asin, avg_cost, COALESCE(regular_cost_manual, regular_cost) AS regular_cost FROM inv_products');
    const cost = {}; for (const r of pc.rows) cost[r.asin] = r;
    const ownLots = new Set(rows.filter(r => r.order_number !== 'MANUAL').map(r => r.asin));
    for (const b of Object.keys(comps)) {
      if (ownLots.has(b)) continue;
      let avg = 0, reg = 0, ok = true;
      for (const c of comps[b]) {
        const k = cost[c.component_asin];
        if (!k || k.avg_cost == null) { ok = false; break; }
        const q = Number(c.qty) || 1;
        avg += Number(k.avg_cost) * q;
        reg += Number(k.regular_cost != null ? k.regular_cost : k.avg_cost) * q;
      }
      if (ok) {
        await pool.query('UPDATE inv_products SET avg_cost=$1, regular_cost=$2, unit_cost=$1 WHERE asin=$3',
          [Math.round(avg * 10000) / 10000, Math.round(reg * 10000) / 10000, b]);
        bundles++;
      } else if (!byAsin[b]) {
        await pool.query('UPDATE inv_products SET avg_cost=NULL, regular_cost=NULL, unit_cost=NULL WHERE asin=$1', [b]);
        blanked++;
      }
    }
  } catch (e) { console.error('[Costs] bundle costing failed:', e.message); }
  console.log(`[Costs] Reblended ${n} products from ${rows.length} purchase lots; ${bundles} bundle(s) costed from components${blanked ? ', ' + blanked + ' waiting on a component cost' : ''}.`);
  return n;
}

app.post('/api/costs/import-invoice', ownerAuth, upload.array('pdf', 20), async (req, res) => {
  const commit = String(req.body && req.body.commit) === 'true';
  try {
    let text = '';
    if (req.files && req.files.length) {
      for (const f of req.files) {
        // extractPdfText returns { text, via } — not a string. Appending the
        // object itself fed the parser "[object Object]" and found nothing.
        const ex = await extractPdfText(f.buffer);
        const t = ex && typeof ex === 'object' ? ex.text : ex;
        console.log(`[Costs] ${f.originalname}: ${t ? t.length : 0} chars via ${ex && ex.via}`);
        if (t) text += '\n' + t;
      }
    }
    if (req.body && req.body.text) text += '\n' + req.body.text;
    if (!text.trim()) return res.status(400).json({ error: 'No readable text found in the upload.' });

    const orders = parseInvoiceText(text) || new Map();
    // Also try the Xstore order-receipt layout; merge anything it finds.
    const xs = parseXstoreOrder(text);
    for (const [k, v] of xs.orders) if (!orders.has(k)) orders.set(k, v);
    const checks = xs.check ? [xs.check] : [];
    if (xs.check) console.log('[Costs] Xstore order ' + xs.check.orderNumber + ': ' + xs.check.lines + ' lines, sum $' + xs.check.sum + ' vs subtotal $' + xs.check.subtotal + (xs.check.matches ? ' ✓' : ' ✗ MISMATCH'));
    if (!orders || !orders.size) {
      return res.json({ ok:true, commit, orders:0, lots:[], lotCount:0, distinctAsins:0, unmapped:[], noPrice:[],
        note:'No invoice orders were recognised in that file.' });
    }

    // cosmo# -> asin, using the existing verified mapping only
    const mapRows = (await pool.query('SELECT cosmo_num, asin FROM inv_cosmo_map WHERE asin IS NOT NULL')).rows;
    const cosmoMap = {};
    for (const r of mapRows) cosmoMap[String(r.cosmo_num).trim()] = r.asin;
    const nameRows = (await pool.query('SELECT asin, name FROM inv_products')).rows;
    const nameByAsin = {}; for (const r of nameRows) nameByAsin[r.asin] = r.name;

    const lots = [], unmapped = [], noPrice = [];
    for (const [orderNumber, o] of orders) {
      for (const it of (o.items || [])) {
        const asin = cosmoMap[String(it.cosmo_num).trim()] || null;
        const cost = Number(it.unit_cost);
        const qty = parseInt(it.qty_shipped, 10) || 0;
        if (!asin) { unmapped.push({ cosmo_num: it.cosmo_num, description: it.description, order: orderNumber }); continue; }
        if (!cost || !isFinite(cost) || cost <= 0) { noPrice.push({ cosmo_num: it.cosmo_num, description: it.description, order: orderNumber }); continue; }
        lots.push({ asin, name: nameByAsin[asin] || it.description, order_number: orderNumber,
                    invoice_date: o.date || null, unit_cost: cost, qty });
      }
    }

    let written = 0;
    if (commit) {
      for (const l of lots) {
        try {
          await pool.query(
            `INSERT INTO inv_cost_history(asin, order_number, invoice_date, unit_cost, qty)
             VALUES($1,$2,$3,$4,$5)
             ON CONFLICT (order_number, asin) DO UPDATE SET unit_cost=$4, qty=$5, invoice_date=$3`,
            [l.asin, l.order_number, l.invoice_date, l.unit_cost, l.qty]);
          written++;
        } catch (e) { console.error(`[Costs] lot write failed ${l.asin}: ${e.message}`); }
      }
      const products = await recomputeCosts();
      console.log(`[Costs] Cost-only import: ${written} lot(s) from ${orders.size} order(s); ${products} product(s) reblended. No stock touched.`);

      // Record every order's FULL total for the royalty (spend at Cosmoprof),
      // including lines that aren't mapped to a product.
      const toIso = d => {
        const m = String(d || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
        if (!m) return null;
        const y = m[3].length === 2 ? '20' + m[3] : m[3];
        return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      };
      for (const [orderNumber, o] of orders) {
        const its = o.items || [];
        const computed = Math.round(its.reduce((n, it) => n + (it.amount != null ? Number(it.amount)
                          : (Number(it.unit_cost) || 0) * (parseInt(it.qty_shipped, 10) || 0)), 0) * 100) / 100;
        const chk = checks.find(c => c.orderNumber === orderNumber);
        const tax = chk && chk.tax ? chk.tax : 0;
        // Prefer the amount actually charged, printed on the invoice.
        const subtotal = o.totalDue != null ? o.totalDue : computed;
        try {
          const oms = o.source === 'xstore' ? orderNumber : (o.oms || null);
          await pool.query(
            `INSERT INTO fin_purchase_orders(order_number, order_date, subtotal, tax, total, lines, source, oms_id)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (order_number) DO UPDATE SET order_date=$2, subtotal=$3, tax=$4, total=$5, lines=$6, source=$7, oms_id=$8`,
            [orderNumber, toIso(o.date), subtotal, tax, subtotal + tax, its.length, o.source || 'invoice', oms]);
        } catch (e) { console.error(`[Costs] order total not recorded for ${orderNumber}: ${e.message}`); }
      }
      return res.json({ ok:true, commit:true, orders:orders.size, written, products, checks,
                        lots: lots.slice(0, 200), unmapped, noPrice,
                        distinctAsins: [...new Set(lots.map(l => l.asin))].length });
    }

    res.json({ ok:true, commit:false, orders:orders.size, checks, lots: lots.slice(0, 200),
               lotCount: lots.length, unmapped, noPrice,
               distinctAsins: [...new Set(lots.map(l => l.asin))].length });
  } catch (e) {
    console.error('[Costs] cost-only import failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/costs/backfill', ownerAuth, async (req, res) => {
  try {
    const includePending = !!(req.body && req.body.includePending);
    const { rows } = await pool.query(`
      SELECT ii.asin, ii.order_number, i.invoice_date, ii.unit_cost,
             GREATEST(COALESCE(ii.qty_received,0), CASE WHEN $1 THEN COALESCE(ii.qty_expected,0) ELSE 0 END) AS qty
      FROM inv_invoice_items ii
      JOIN inv_invoices i ON i.order_number = ii.order_number
      WHERE ii.asin IS NOT NULL AND ii.unit_cost IS NOT NULL
        AND ($1 OR i.status = 'received')`, [includePending]);

    // "No usable costs" can mean four different things. Report which, so the
    // fix is obvious instead of a guess.
    const diag = (await pool.query(`
      SELECT COUNT(*)::int                                                        AS total_lines,
             COUNT(*) FILTER (WHERE ii.asin IS NULL)::int                         AS no_asin,
             COUNT(*) FILTER (WHERE ii.unit_cost IS NULL)::int                    AS no_unit_cost,
             COUNT(*) FILTER (WHERE ii.asin IS NOT NULL AND ii.unit_cost IS NOT NULL
                              AND COALESCE(ii.qty_received,0) <= 0)::int          AS no_qty_received,
             COUNT(*) FILTER (WHERE i.status <> 'received')::int                  AS not_received
      FROM inv_invoice_items ii JOIN inv_invoices i ON i.order_number = ii.order_number`)).rows[0];
    const byStatus = (await pool.query(
      `SELECT status, COUNT(*)::int AS n FROM inv_invoices GROUP BY status ORDER BY n DESC`)).rows;
    console.log('[Costs] backfill diagnostics:', JSON.stringify(diag), 'statuses:', JSON.stringify(byStatus));

    let inserted = 0, skippedNoQty = 0;
    for (const r of rows) {
      const qty = parseInt(r.qty, 10) || 0;
      if (qty <= 0) { skippedNoQty++; continue; }
      await pool.query(
        `INSERT INTO inv_cost_history(asin, order_number, invoice_date, unit_cost, qty)
         VALUES($1,$2,$3,$4,$5)
         ON CONFLICT (order_number, asin) DO UPDATE SET unit_cost=$4, qty=$5, invoice_date=$3`,
        [r.asin, r.order_number, r.invoice_date, r.unit_cost, qty]);
      inserted++;
    }
    const products = await recomputeCosts();
    console.log(`[Costs] Backfilled ${inserted} lots (${skippedNoQty} had no quantity).`);
    res.json({ ok: true, lots: inserted, skippedNoQty, products, candidates: rows.length, diag, byStatus });
  } catch (e) {
    console.error('[Costs] backfill failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/costs/recompute', ownerAuth, async (req, res) => {
  try { const n = await recomputeCosts(); res.json({ ok: true, products: n }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Full cost + margin picture per product.
app.get('/api/cost-analysis', ownerAuth, async (req, res) => {
  const hist = await pool.query('SELECT asin, order_number, invoice_date, unit_cost, qty FROM inv_cost_history WHERE qty > 0');
  const byAsin = {};
  for (const r of hist.rows) (byAsin[r.asin] = byAsin[r.asin] || []).push(r);

  const prods = await pool.query('SELECT asin, name, image, sku FROM inv_products');
  const nameByAsin = {}; for (const p of prods.rows) nameByAsin[p.asin] = p;

  // market price + Amazon fees from the Keepa cache
  let mkt = {};
  try {
    const c = await pool.query("SELECT data FROM inv_cache WHERE cache_key='market_data'");
    if (c.rows.length) for (const m of (c.rows[0].data || [])) mkt[m.asin] = m;
  } catch (e) {}
  // units actually sold, from the velocity cache
  let soldByAsin = {};
  try {
    const c = await pool.query("SELECT data FROM inv_cache WHERE cache_key='velocity'");
    const items = c.rows.length ? (c.rows[0].data?.items || []) : [];
    for (const v of items) if (v.asin) soldByAsin[v.asin] = { sold: v.sold || 0, perDay: v.perDay || 0 };
  } catch (e) {}
  const velDays = 30;

  const out = [];
  let totalSpend = 0, totalUnits = 0, totalSaved = 0;
  for (const asin of Object.keys(byAsin)) {
    const b = blendCosts(byAsin[asin]);
    const p = nameByAsin[asin] || {};
    const m = mkt[asin] || {};
    const price = m.buyBoxPrice || null;
    const refPct = (m.referralPct != null ? m.referralPct : 15) / 100;
    const fbaFee = m.pickPackFee != null ? m.pickPackFee : null;
    const net = price ? Math.max(0, price - price * refPct - (fbaFee || 0)) : null;
    const profitUnit = (net != null && b.avg != null) ? net - b.avg : null;
    const marginPct = (profitUnit != null && price) ? (profitUnit / price) * 100 : null;
    const roi = (profitUnit != null && b.avg) ? (profitUnit / b.avg) * 100 : null;
    const sold = soldByAsin[asin] ? soldByAsin[asin].sold : 0;

    totalSpend += b.spend; totalUnits += b.units; totalSaved += (b.saved || 0);
    out.push({
      asin, name: p.name || asin, image: p.image || null, sku: p.sku || '',
      regularCost: b.regular, avgCost: b.avg, lowestSale: b.lowestSale,
      units: b.units, spend: b.spend,
      regUnits: b.regUnits, saleUnits: b.saleUnits, saved: b.saved,
      lots: b.lots.slice(0, 12),
      price, feesEstimated: (m.referralPct == null || m.pickPackFee == null),
      netDeposit: net, profitUnit, marginPct, roi,
      soldLast30: sold,
      profitLast30: (profitUnit != null) ? profitUnit * sold : null
    });
  }
  out.sort((a, b2) => (b2.profitLast30 || 0) - (a.profitLast30 || 0));

  // If there is nothing to show, say exactly why rather than rendering blank.
  let diag = null;
  if (!out.length) {
    try {
      const q = async (sql, params=[]) => (await pool.query(sql, params)).rows[0];
      const lots   = await q('SELECT COUNT(*)::int AS n FROM inv_cost_history');
      const lines  = await q('SELECT COUNT(*)::int AS n FROM inv_invoice_items');
      const costed = await q('SELECT COUNT(*)::int AS n FROM inv_invoice_items WHERE unit_cost IS NOT NULL');
      const mapped = await q('SELECT COUNT(*)::int AS n FROM inv_invoice_items WHERE unit_cost IS NOT NULL AND asin IS NOT NULL');
      const recvd  = await q("SELECT COUNT(*)::int AS n FROM inv_invoices WHERE status='received'");
      const withQty= await q('SELECT COUNT(*)::int AS n FROM inv_invoice_items WHERE unit_cost IS NOT NULL AND asin IS NOT NULL AND COALESCE(qty_received,0) > 0');
      diag = {
        costLots: lots.n, invoiceLines: lines.n, linesWithCost: costed.n,
        linesWithCostAndAsin: mapped.n, linesReadyToBackfill: withQty.n,
        receivedInvoices: recvd.n
      };
    } catch (e) { diag = { error: e.message }; }
  }

  res.json({
    items: out, diag,
    totals: {
      spend: totalSpend, units: totalUnits, saved: totalSaved,
      avgCost: totalUnits ? totalSpend / totalUnits : null,
      profitLast30: out.reduce((n, x) => n + (x.profitLast30 || 0), 0),
      velDays
    }
  });
});

let settleJob = { running:false, done:false, error:null, progress:'', reports:0, imported:0, lines:0 };

app.post('/api/settlements/sync', ownerAuth, async (req, res) => {
  const r = startSettlementSync({ sinceDays: req.body && req.body.sinceDays, maxReports: req.body && req.body.maxReports,
                                  force: !!(req.body && req.body.force) });
  res.json(r.already ? { ok:true, already:true } : { ok:true });
});
// Also started by the morning sync, so a new settlement replaces the P&L's
// estimate within a day of Amazon posting it (owner 10/29), not on Sunday.
function startSettlementSync(opts) {
  if (settleJob.running) return { already: true };
  const sinceDays = Number(opts.sinceDays) || 180;
  // Amazon throttles getReportDocument to roughly one call per minute and the
  // bucket stays drained after a burst. Fetch a few per run; re-run to continue.
  const maxReports = Math.max(1, Math.min(20, Number(opts.maxReports) || 3));
  // force: re-download and re-parse settlements already marked imported. Needed
  // when a parser fix means the stored lines were wrong (or absent).
  const force = !!opts.force;
  settleJob = { running:true, done:false, error:null, progress:'listing reports…', reports:0, imported:0, lines:0, attempts:[], skipped:0 };
  console.log(`[Settlement] SYNC STARTED — window ${sinceDays} days, max ${maxReports} report(s) this run.`);

  (async () => {
    try {
      const listed = await listSettlementReports(sinceDays);
      const reports = listed.reports || [];
      settleJob.attempts = listed.attempts || [];
      settleJob.reports = reports.length;
      if (!reports.length) {
        const errs = settleJob.attempts.filter(a => a.error);
        const denied = errs.find(a => /403|Access to requested resource is denied|Unauthorized/i.test(a.error || ''));
        console.error('[Settlement] NO REPORTS RETURNED. Attempts: ' + JSON.stringify(settleJob.attempts));
        settleJob.progress = denied
          ? 'Amazon refused access to settlement reports. Your SP-API app needs the Finance and Accounting role — add it in Seller Central under Apps & Services → Develop Apps, then re-authorise.'
          : (errs.length
              ? 'Amazon returned an error listing settlement reports — see the detail below.'
              : 'Amazon listed no settlement reports at all. If this account has had a disbursement, the app may lack the Finance and Accounting role.');
        settleJob.running = false; settleJob.done = true; return;
      }
      // Skip settlements already stored — by REPORT ID, before downloading.
      // getReportDocument is limited to about one call per minute, so spending
      // it on a report we already have is the most expensive mistake possible.
      let known = new Set(), knownReports = new Set();
      try {
        const have = await pool.query('SELECT settlement_id FROM inv_settlements');
        known = new Set(have.rows.map(r => r.settlement_id));
        console.log(`[Settlement] ${known.size} settlement(s) already stored.`);
      } catch (e) {
        console.error('[Settlement] could not read inv_settlements:', e.message);
      }
      try {
        const doneReports = await pool.query("SELECT report_id FROM inv_settlement_reports WHERE status='imported'");
        knownReports = new Set(doneReports.rows.map(r => r.report_id));
        console.log(`[Settlement] ${knownReports.size} report(s) previously imported.`);
      } catch (e) {
        // Missing table would otherwise abort the whole run silently.
        console.error('[Settlement] could not read inv_settlement_reports:', e.message);
        try {
          await pool.query(`CREATE TABLE IF NOT EXISTS inv_settlement_reports (
            report_id TEXT PRIMARY KEY, settlement_id TEXT, status TEXT, seen_at TIMESTAMPTZ DEFAULT now())`);
          console.log('[Settlement] created inv_settlement_reports on the fly.');
        } catch (e2) { console.error('[Settlement] create failed:', e2.message); }
      }

      const pending = force ? reports.slice() : reports.filter(r => !knownReports.has(r.reportId));
      if (force) console.log('[Settlement] FORCE re-import — ignoring previously imported markers.');
      const todo = pending.slice(0, maxReports);
      settleJob.skipped = reports.length - pending.length;
      settleJob.remaining = Math.max(0, pending.length - todo.length);
      if (!todo.length) {
        console.log(`[Settlement] nothing to do — all ${reports.length} report(s) already imported.`);
        settleJob.progress = `All ${reports.length} report(s) already imported.`;
        settleJob.running = false; settleJob.done = true; return;
      }

      console.log(`[Settlement] ${reports.length} listed, ${pending.length} not yet imported, downloading ${todo.length} this run (about 1 per minute).`);
      let n2 = 0;
      for (const rep of todo) {
        n2++;
        const n = n2;
        console.log(`[Settlement] downloading ${n2}/${todo.length} — report ${rep.reportId} (${rep.start || '?'} to ${rep.end || '?'})`);
        const mins = Math.max(0, Math.round((todo.length - n2) * 1.1));
        settleJob.progress = `report ${n2} of ${todo.length}` + (mins ? ` · about ${mins} min left (Amazon limits this to ~1 per minute)` : '');
        let text;
        try { text = await downloadReportDocument(rep.documentId, m => { settleJob.progress = `report ${n2} of ${todo.length} — ${m}`; }); }
        catch (e) {
          console.error('[Settlement] download failed:', e.message);
          settleJob.failed = (settleJob.failed || 0) + 1;
          continue;
        }
        await pool.query(
          `INSERT INTO inv_settlement_reports(report_id, status) VALUES($1,'downloaded')
           ON CONFLICT (report_id) DO UPDATE SET status='downloaded', seen_at=now()`, [rep.reportId]);

        console.log(`[Settlement] downloaded ${text.length} chars; parsing…`);
        const { header, rows } = parseSettlementFlatFile(text);
        console.log(`[Settlement] parsed settlement ${header && header.settlement_id} with ${rows.length} row(s).`);
        if (!header || !header.settlement_id) {
          console.error('[Settlement] no settlement id in that file — skipping.');
          continue;
        }
        if (!force && known.has(header.settlement_id)) {
          await pool.query(
            `INSERT INTO inv_settlement_reports(report_id, settlement_id, status) VALUES($1,$2,'imported')
             ON CONFLICT (report_id) DO UPDATE SET settlement_id=$2, status='imported'`,
            [rep.reportId, header.settlement_id]);
          settleJob.skipped++;
          settleJob.progress = `settlement ${header.settlement_id} already on file`;
          if (n2 < todo.length) await new Promise(r => setTimeout(r, 62000));
          continue;
        }

        // resolve SKU -> ASIN once per settlement
        const skuMap = {};
        try {
          const pr = await pool.query('SELECT sku, asin FROM inv_products WHERE sku IS NOT NULL');
          for (const r of pr.rows) skuMap[String(r.sku).toLowerCase()] = r.asin;
          const sm = await pool.query('SELECT sku, asin FROM inv_sku_map WHERE asin IS NOT NULL');
          for (const r of sm.rows) skuMap[String(r.sku).toLowerCase()] = r.asin;
          console.log(`[Settlement] ${Object.keys(skuMap).length} SKU -> ASIN mapping(s) available.`);
        } catch (e) { console.error('[Settlement] sku map load failed:', e.message); }

        // BATCHED INSERT. One row at a time meant ~8,400 round-trips per
        // settlement and ~50,000 across the set — slow enough that a run never
        // finished. 500 rows per statement is ~5,500 parameters, well inside
        // Postgres's 65,535 limit.
        // All-or-nothing per settlement: the old lines (on force), the new
        // lines and the summary row commit together or not at all.
        let inserted;
        try {
          inserted = await withTx(async (db) => {
            if (force) {
              // Unlinked fees stored before row_idx existed never match on
              // re-import (NULL ≠ NULL) and would be listed twice.
              await db.query('DELETE FROM inv_unlinked_fees WHERE settlement_id=$1 AND row_idx IS NULL AND linked_shipment_id IS NULL', [header.settlement_id]);
              const del = await db.query('DELETE FROM inv_settlement_lines WHERE settlement_id=$1', [header.settlement_id]);
              if (del.rowCount) console.log(`[Settlement] cleared ${del.rowCount} old line(s) for ${header.settlement_id}.`);
            }
            let inserted = 0;
            const CHUNK = 500;
            for (let off = 0; off < rows.length; off += CHUNK) {
              const slice = rows.slice(off, off + CHUNK);
              const vals = [], params = [];
              let n = 0;
              for (const r of slice) {
                const asin = r.sku ? (skuMap[r.sku.toLowerCase()] || null) : null;
                vals.push(`($${n+1},$${n+2},$${n+3},$${n+4},$${n+5},$${n+6},$${n+7},$${n+8},$${n+9},$${n+10},$${n+11},$${n+12},$${n+13})`);
                params.push(r.settlement_id, r.posted_date, r.transaction_type, r.order_id, r.sku, asin,
                            r.amount_type, r.amount_description, r.amount, r.quantity, r.deposit_date, r.row_idx, r.shipment_id || null);
                n += 13;
              }
              try {
                const res2 = await db.query(
                  `INSERT INTO inv_settlement_lines(settlement_id, posted_date, transaction_type, order_id, sku, asin,
                     amount_type, amount_description, amount, quantity, deposit_date, row_idx, shipment_id)
                   VALUES ${vals.join(',')}
                   ON CONFLICT (settlement_id, row_idx) DO UPDATE SET
                     posted_date=EXCLUDED.posted_date, transaction_type=EXCLUDED.transaction_type,
                     order_id=EXCLUDED.order_id, sku=EXCLUDED.sku, asin=EXCLUDED.asin,
                     amount_type=EXCLUDED.amount_type, amount_description=EXCLUDED.amount_description,
                     amount=EXCLUDED.amount, quantity=EXCLUDED.quantity, deposit_date=EXCLUDED.deposit_date, shipment_id=EXCLUDED.shipment_id`, params);
                inserted += res2.rowCount || 0;
              } catch (e) {
                // Fail the whole settlement: it used to log, carry on, and still
                // mark the report imported, so later runs skipped it and those
                // lines' revenue and fees were missing for good.
                throw new Error(`batch insert failed at row ${off}: ${e.message}`);
              }
              if (off % 2000 === 0) {
                settleJob.progress = `report ${n2}/${todo.length} — storing ${off + slice.length}/${rows.length} lines…`;
              }
            }
            await db.query(
              `INSERT INTO inv_settlements(settlement_id, start_date, end_date, deposit_date, total_amount, lines)
               VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (settlement_id) DO UPDATE SET lines=$6, total_amount=$5`,
              [header.settlement_id, header.start_date, header.end_date, header.deposit_date, header.total_amount, inserted]);
            return inserted;
          });
        } catch (e) {
          console.error(`[Settlement] ${header.settlement_id}: NOT stored — ${e.message}. Left as 'downloaded' so the next run tries again.`);
          settleJob.storeFailed = (settleJob.storeFailed || 0) + 1;
          if (n2 < todo.length) await new Promise(r => setTimeout(r, 62000));
          continue;
        }

        // ---- Inbound freight / placement fees ----
        // These are charged per SHIPMENT, not per sale, so they carry no SKU.
        // Auto-attach when Amazon names the shipment; otherwise park them for
        // one-tap linking. Either way they are recorded ONCE, as 'actual',
        // which supersedes whatever was typed in as an estimate.
        try {
          const linkedRefs = new Set();
          for (const r of rows) {
            const desc = r.amount_description || '';
            if (!INBOUND_FEE_PATTERNS.test(desc)) continue;
            // The wide flat file has a real shipment-id column; fall back to
            // order-id only for layouts that lack it.
            const shipRef = (r.shipment_id || r.order_id || '').trim();
            let linked = null;
            if (shipRef) {
              const m = await pool.query('SELECT shipment_id FROM inv_shipments WHERE shipment_id=$1', [shipRef]);
              if (m.rows.length) linked = shipRef;
            }
            if (linked) linkedRefs.add(linked);
            else {
              await pool.query(
                `INSERT INTO inv_unlinked_fees(settlement_id, posted_date, description, amount, raw_shipment_id, row_idx)
                 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
                [header.settlement_id, r.posted_date, desc, r.amount, shipRef || null, r.row_idx]);
            }
          }
          // Recorded ONCE per shipment and kind, as 'actual', which supersedes
          // whatever was typed in as an estimate. The amount is the signed sum
          // of every settlement line billed to that shipment: it used to be
          // the LAST line's absolute value, so a shipment billed a carrier
          // charge plus a fee kept only one, and a refunded fee became a cost.
          for (const ref of linkedRefs) {
            const t = await pool.query(`
              SELECT (amount_description ~* 'placement') AS is_pl, -SUM(amount)::numeric AS cost
              FROM inv_settlement_lines
              WHERE COALESCE(NULLIF(shipment_id,''), order_id) = $1 AND amount_description ~* $2
              GROUP BY 1`, [ref, INBOUND_FEE_PATTERNS.source]);
            for (const x of t.rows) {
              const kind = x.is_pl ? 'placement' : 'freight';
              const amt = Number(x.cost) || 0;
              // Keep what was typed and record the gap. A figure pulled from a
              // completed Amazon shipment is usually right; a real difference
              // means a reweigh or recalculation and is worth seeing, not hiding.
              await pool.query(
                `INSERT INTO inv_shipment_costs(shipment_id, kind, amount, source, settlement_id, note, updated_at)
                 VALUES($1,$2,$3,'actual',$4,$5,now())
                 ON CONFLICT (shipment_id, kind) DO UPDATE SET
                   amount=$3, source='actual', settlement_id=$4, note=$5, updated_at=now(),
                   variance = CASE WHEN inv_shipment_costs.entered_amount IS NOT NULL
                                   AND ABS(inv_shipment_costs.entered_amount - $3) > 0.01
                              THEN $3 - inv_shipment_costs.entered_amount ELSE NULL END`,
                [ref, kind, amt, header.settlement_id, 'Amazon settlement total']);
            }
          }
        } catch (e) { console.error('[Settlement] inbound fee capture failed:', e.message); }

        await pool.query(
          `INSERT INTO inv_settlement_reports(report_id, settlement_id, status) VALUES($1,$2,'imported')
           ON CONFLICT (report_id) DO UPDATE SET settlement_id=$2, status='imported', seen_at=now()`,
          [rep.reportId, header.settlement_id]);
        await pool.query('UPDATE inv_settlements SET report_id=$1 WHERE settlement_id=$2', [rep.reportId, header.settlement_id]);

        settleJob.imported++; settleJob.lines += inserted;
        if (!inserted) console.error(`[Settlement] ${header.settlement_id}: parsed ${rows.length} row(s) but stored 0 — check the column list above.`);
        try {
          const rr = await pool.query(
            `SELECT COUNT(*) FILTER (WHERE asin IS NOT NULL)::int AS matched,
                    COUNT(*) FILTER (WHERE asin IS NULL AND sku IS NOT NULL)::int AS unmatched
             FROM inv_settlement_lines WHERE settlement_id=$1`, [header.settlement_id]);
          console.log(`[Settlement] ${header.settlement_id}: ${rr.rows[0].matched} line(s) matched to an ASIN, ${rr.rows[0].unmatched} with a SKU but no ASIN.`);
        } catch (e) {}
        console.log(`[Settlement] ${header.settlement_id}: ${inserted} line(s) stored from ${rows.length} parsed.`);
        // stay under the ~1/min document limit on the next loop
        if (n2 < todo.length) await new Promise(r => setTimeout(r, 62000));
      }
      settleJob.progress = `${settleJob.imported} settlement(s) imported, ${settleJob.lines} lines`
        + (settleJob.skipped ? `, ${settleJob.skipped} already on file` : '')
        + (settleJob.failed ? `, ${settleJob.failed} still rate-limited` : '')
        + (settleJob.storeFailed ? `, ${settleJob.storeFailed} FAILED to store (will retry next run — see log)` : '')
        + (settleJob.remaining ? `. ${settleJob.remaining} report(s) left — run it again to continue` : '.');
      settleJob.running = false; settleJob.done = true;
    } catch (e) {
      settleJob.running = false; settleJob.error = e.message;
      console.error('[Settlement] SYNC FAILED:', e.message, e.stack ? e.stack.split('\n')[1] : '');
    }
  })();
  return { started: true };
}

// Re-resolve ASINs on settlement lines ALREADY stored. Costing depends on the
// SKU map, which fills in over time; without this the only way to benefit from
// a better map is another full download at a minute per report.
app.post('/api/settlements/relink', ownerAuth, async (req, res) => {
  try {
    const before = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE asin IS NOT NULL)::int AS matched,
              COUNT(*) FILTER (WHERE asin IS NULL AND sku IS NOT NULL)::int AS unmatched
       FROM inv_settlement_lines`);
    const upd = await pool.query(
      `UPDATE inv_settlement_lines l SET asin = m.asin
       FROM inv_sku_map m
       WHERE l.asin IS NULL AND l.sku IS NOT NULL AND lower(l.sku) = lower(m.sku) AND m.asin IS NOT NULL`);
    const upd2 = await pool.query(
      `UPDATE inv_settlement_lines l SET asin = p.asin
       FROM inv_products p
       WHERE l.asin IS NULL AND l.sku IS NOT NULL AND lower(l.sku) = lower(p.sku) AND p.asin IS NOT NULL`);
    const after = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE asin IS NOT NULL)::int AS matched,
              COUNT(*) FILTER (WHERE asin IS NULL AND sku IS NOT NULL)::int AS unmatched
       FROM inv_settlement_lines`);
    // Which SKUs still have nowhere to go, biggest money first.
    const orphans = await pool.query(
      `SELECT sku, COUNT(*)::int AS lines, SUM(quantity)::int AS units, ROUND(SUM(amount)::numeric,2) AS amount
       FROM inv_settlement_lines WHERE asin IS NULL AND sku IS NOT NULL
       GROUP BY sku ORDER BY ABS(SUM(amount)) DESC LIMIT 40`);
    console.log(`[Settlement] relink: ${upd.rowCount + upd2.rowCount} line(s) gained an ASIN.`);
    res.json({ ok:true, linked: upd.rowCount + upd2.rowCount,
               before: before.rows[0], after: after.rows[0], orphans: orphans.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Attach an unmatched settlement SKU to an ASIN by hand, then relink its lines.
app.post('/api/sku-map', ownerAuth, async (req, res) => {
  const { sku, asin } = req.body || {};
  if (!sku || !asin) return res.status(400).json({ error: 'sku and asin required' });
  try {
    await pool.query(
      `INSERT INTO inv_sku_map(sku, asin, source, updated_at) VALUES($1,$2,'manual',now())
       ON CONFLICT (sku) DO UPDATE SET asin=EXCLUDED.asin, source='manual', updated_at=now()`,
      [sku, asin]);
    const upd = await pool.query(
      'UPDATE inv_settlement_lines SET asin=$2 WHERE lower(sku)=lower($1) AND asin IS NULL', [sku, asin]);
    res.json({ ok:true, linked: upd.rowCount });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/settlements/status', ownerAuth, (req, res) => res.json({ ...settleJob, build: BUILD_ID }));

// Reconcile each settlement against the deposit Amazon itself reported.
app.get('/api/settlements/reconcile', ownerAuth, async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT s.settlement_id, s.start_date, s.end_date, s.deposit_date,
             s.total_amount::numeric AS amazon_total,
             COALESCE(SUM(l.amount),0)::numeric AS our_total,
             COUNT(l.*)::int AS lines,
             COUNT(*) FILTER (WHERE l.row_idx IS NULL)::int AS legacy_lines,
             MIN(l.posted_date) AS first_posted, MAX(l.posted_date) AS last_posted
      FROM inv_settlements s LEFT JOIN inv_settlement_lines l ON l.settlement_id = s.settlement_id
      GROUP BY s.settlement_id, s.start_date, s.end_date, s.deposit_date, s.total_amount
      ORDER BY s.end_date DESC NULLS LAST`);
    const rows = r.rows.map(x => ({ ...x,
      amazon_total: x.amazon_total == null ? null : Number(x.amazon_total),
      our_total: Number(x.our_total),
      diff: x.amazon_total == null ? null : Number(x.our_total) - Number(x.amazon_total) }));
    const dup = await pool.query(`
      SELECT COUNT(*)::int AS n FROM (
        SELECT settlement_id, row_idx FROM inv_settlement_lines WHERE row_idx IS NOT NULL
        GROUP BY settlement_id, row_idx HAVING COUNT(*) > 1) z`);
    const tax = await pool.query(`
      SELECT amount_type, amount_description, ROUND(SUM(amount)::numeric,2) AS total
      FROM inv_settlement_lines
      WHERE (amount_type='ItemPrice' AND amount_description ILIKE '%tax%')
         OR amount_description ILIKE '%MarketplaceFacilitator%'
      GROUP BY amount_type, amount_description ORDER BY 3`);
    res.json({ settlements: rows,
      amazonTotal: rows.reduce((n, x) => n + (x.amazon_total || 0), 0),
      ourTotal: rows.reduce((n, x) => n + x.our_total, 0),
      duplicateKeys: dup.rows[0].n, taxLines: tax.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/settlements/summary', ownerAuth, async (req, res) => {
  const from = req.query.from || null, to = req.query.to || null;
  const where = [], params = [];
  if (from) { params.push(from); where.push(`posted_date >= $${params.length}`); }
  if (to)   { params.push(to);   where.push(`posted_date <= $${params.length}`); }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const { rows } = await pool.query(
    `SELECT asin, sku, amount_type, amount_description, transaction_type,
            SUM(amount)::numeric AS total, SUM(quantity)::int AS units
     FROM inv_settlement_lines ${clause}
     GROUP BY asin, sku, amount_type, amount_description, transaction_type`, params);

  const isRefund = (t) => /refund/i.test(t || '');
  const byAsin = {};
  let grand = { revenue:0, fees:0, refunds:0, refundFees:0, other:0, units:0 };

  for (const r of rows) {
    const key = r.asin || ('sku:' + (r.sku || 'unknown'));
    const a = byAsin[key] = byAsin[key] || {
      asin: r.asin, sku: r.sku, revenue:0, fees:0, refunds:0, refundFees:0,
      other:0, units:0, unitsRefunded:0, feeBreakdown:{}
    };
    const amt = Number(r.total) || 0;
    const desc = r.amount_description || 'Other';

    if (isPassThroughTax(r.amount_type, desc)) {
      grand.taxPassThrough = (grand.taxPassThrough || 0) + amt;
      continue;
    }
    if (r.amount_type === 'ItemPrice' && !isRefund(r.transaction_type)) {
      const u = /principal/i.test(desc) ? (r.units || 0) : 0;
      a.revenue += amt; a.units += u; grand.revenue += amt; grand.units += u;
    } else if (r.amount_type === 'ItemPrice' && isRefund(r.transaction_type)) {
      a.refunds += amt; a.unitsRefunded += Math.abs(r.units || 0); grand.refunds += amt;
    } else if (r.amount_type === 'ItemFees' && !isRefund(r.transaction_type)) {
      a.fees += amt; grand.fees += amt;
      a.feeBreakdown[desc] = (a.feeBreakdown[desc] || 0) + amt;
    } else if (r.amount_type === 'ItemFees' && isRefund(r.transaction_type)) {
      a.refundFees += amt; grand.refundFees += amt;
      a.feeBreakdown[desc] = (a.feeBreakdown[desc] || 0) + amt;
    } else if (INBOUND_FEE_PATTERNS.test(desc)) {
      // Recorded against the SHIPMENT and allocated per unit there. Counting it
      // here as well would charge the same freight twice.
      grand.inbound = (grand.inbound || 0) + amt;
    } else {
      a.other += amt; grand.other += amt;
    }
  }

  // blend in what the stock cost and what it cost to prep
  const costs = {};
  try {
    const c = await pool.query('SELECT asin, avg_cost FROM inv_products WHERE avg_cost IS NOT NULL');
    for (const r of c.rows) costs[r.asin] = Number(r.avg_cost);
  } catch (e) {}
  const names = {};
  try {
    const n = await pool.query('SELECT asin, name FROM inv_products');
    for (const r of n.rows) names[r.asin] = r.name;
  } catch (e) {}

  const items = Object.values(byAsin).map(a => {
    const netSales = a.revenue + a.refunds;                 // refunds are negative
    const allFees  = a.fees + a.refundFees + a.other;       // fees are negative
    const deposited = netSales + allFees;
    const netUnits = Math.max(0, a.units - a.unitsRefunded);
    // Sales with no units means the unit count is missing, not that the goods
    // were free. A $0 COGS here produced fake 70%+ margins — show it as unknown.
    const unitsMissing = netUnits <= 0 && netSales > 0;
    const cogs = (costs[a.asin] != null && !unitsMissing) ? costs[a.asin] * netUnits : null;
    const profit = cogs != null ? deposited - cogs : null;
    return {
      ...a,
      name: names[a.asin] || a.sku || a.asin,
      netSales, allFees, deposited, netUnits,
      avgCost: costs[a.asin] != null ? costs[a.asin] : null,
      cogs, profit, unitsMissing,
      marginPct: (profit != null && netSales) ? (profit / netSales) * 100 : null,
      feePctOfSales: netSales ? (Math.abs(allFees) / netSales) * 100 : null,
      refundRate: a.units ? (a.unitsRefunded / a.units) * 100 : 0
    };
  }).sort((x, y) => (y.profit || -1e12) - (x.profit || -1e12));

  const cover = await pool.query(
    'SELECT MIN(posted_date) AS first_day, MAX(posted_date) AS last_day, COUNT(DISTINCT settlement_id)::int AS settlements FROM inv_settlement_lines');

  res.json({ items, grand, coverage: cover.rows[0] });
});

// ============================================================
// HOMEBASE TIMESHEET IMPORT
// The Homebase API is Enterprise-only ($120/mo). The CSV export carries the
// same fields we need — per-person punches and wage — so it is uploaded once
// per pay period instead. Punches are what prep-job durations get clamped to,
// which is how a job left open overnight stops reading as 17 hours.
// ============================================================

// ---- Employees ----
app.get('/api/employees', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT e.*,
            (SELECT COUNT(*)::int FROM inv_timecards t WHERE t.employee_id=e.id) AS shifts,
            (SELECT ROUND(SUM(t.actual_hours)::numeric,2) FROM inv_timecards t WHERE t.employee_id=e.id) AS total_hours
     FROM inv_employees e ORDER BY e.active DESC, e.display_name`);
  // The prep name dropdown uses this list with the warehouse login, so the
  // wage went to staff too. Wages are owner-only.
  if (!safeEq(req.headers['x-owner-password'], OWNER_PASSWORD)) for (const e of rows) delete e.wage;
  res.json(rows);
});

app.post('/api/employees', ownerAuth, async (req, res) => {
  const { id, display_name, homebase_name, wage, active } = req.body || {};
  if (id) {
    await pool.query(
      `UPDATE inv_employees SET display_name=COALESCE($2,display_name),
         homebase_name=COALESCE($3,homebase_name), wage=COALESCE($4,wage),
         active=COALESCE($5,active) WHERE id=$1`,
      [id, display_name || null, homebase_name || null, wage != null ? wage : null,
       typeof active === 'boolean' ? active : null]);
    return res.json({ ok: true, id });
  }
  if (!display_name) return res.status(400).json({ error: 'display_name required' });
  const r = await pool.query(
    `INSERT INTO inv_employees(display_name, homebase_name, wage) VALUES($1,$2,$3)
     ON CONFLICT (display_name) DO UPDATE SET homebase_name=EXCLUDED.homebase_name, wage=EXCLUDED.wage
     RETURNING id`, [display_name, homebase_name || null, wage != null ? wage : null]);
  res.json({ ok: true, id: r.rows[0].id });
});

// ---- Timesheet import ----
// dryRun previews the match before anything is written.
app.post('/api/timesheets/import', ownerAuth, async (req, res) => {
  const text = (req.body && req.body.text) || '';
  const dryRun = !!(req.body && req.body.dryRun);
  if (!text.trim()) return res.status(400).json({ error: 'Paste or upload the Homebase CSV first.' });

  const { rows, warnings } = parseHomebaseCsv(text);
  if (!rows.length) {
    return res.status(400).json({ error: 'No shifts found in that file.', warnings });
  }

  const emps = await pool.query('SELECT id, display_name, homebase_name FROM inv_employees');
  const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z]/g, '');
  const byHb = {};
  for (const e of emps.rows) {
    if (e.homebase_name) byHb[norm(e.homebase_name)] = e;
    byHb[norm(e.display_name)] = byHb[norm(e.display_name)] || e;
  }
  // also match on first name, since display names are short
  const byFirst = {};
  for (const e of emps.rows) {
    const f = norm((e.homebase_name || e.display_name).split(/\s+/)[0]);
    if (f && !byFirst[f]) byFirst[f] = e;
  }

  const matched = [], unmatched = {};
  for (const r of rows) {
    const k = norm(r.homebase_name);
    const e = byHb[k] || byFirst[norm(r.homebase_name.split(/\s+/)[0])] || null;
    if (e) matched.push({ ...r, employee_id: e.id, display_name: e.display_name });
    else (unmatched[r.homebase_name] = unmatched[r.homebase_name] || []).push(r);
  }

  const summary = {};
  for (const m of matched) {
    const s2 = summary[m.display_name] = summary[m.display_name] || { shifts:0, hours:0, wage:m.wage, cost:0 };
    s2.shifts++;
    s2.hours += (m.actual_hours || 0);
    s2.cost  += (m.actual_hours || 0) * (m.wage || 0);
  }

  // An upload is the truth for the days it covers: each person's punches in
  // the file's date range are replaced, not merged. Matching by clock-in let
  // a corrected clock-in sit next to the old wrong one, counting the day twice
  // (labor speed and the P&L's labor dollars).
  const dayOf = d => String(d instanceof Date ? d.toISOString() : d).slice(0, 10);
  const days = matched.map(m => dayOf(m.work_date)).sort();
  const range = days.length ? { from: days[0], to: days[days.length - 1] } : null;
  const empIds = [...new Set(matched.map(m => m.employee_id))];
  const onFile = range ? (await pool.query('SELECT COUNT(*)::int AS n FROM inv_timecards WHERE employee_id = ANY($1::int[]) AND work_date BETWEEN $2 AND $3',
    [empIds, range.from, range.to])).rows[0].n : 0;

  if (dryRun) {
    return res.json({ ok: true, dryRun: true, shifts: rows.length, matchedCount: matched.length, range, replaces: onFile,
      unmatched: Object.keys(unmatched).map(n => ({ name: n, shifts: unmatched[n].length })),
      summary, warnings });
  }

  let inserted = 0, updated = 0, replaced = 0;
  await withTx(async (db) => {
  if (range) replaced = (await db.query('DELETE FROM inv_timecards WHERE employee_id = ANY($1::int[]) AND work_date BETWEEN $2 AND $3', [empIds, range.from, range.to])).rowCount;
  for (const m of matched) {
    const r2 = await db.query(
      `INSERT INTO inv_timecards(employee_id, homebase_name, work_date, clock_in, clock_out,
                                 break_minutes, wage, actual_hours, paid_hours, ot_hours)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (employee_id, clock_in) DO UPDATE SET
         clock_out=$5, break_minutes=$6, wage=$7, actual_hours=$8, paid_hours=$9, ot_hours=$10
       RETURNING (xmax = 0) AS was_insert`,
      [m.employee_id, m.homebase_name, m.work_date, m.clock_in, m.clock_out,
       m.break_minutes, m.wage, m.actual_hours, m.paid_hours, m.ot_hours]);
    if (r2.rows[0] && r2.rows[0].was_insert) inserted++; else updated++;
    // keep the employee's current wage in step with the latest punch
    if (m.wage) await db.query('UPDATE inv_employees SET wage=$1 WHERE id=$2', [m.wage, m.employee_id]);
  }
  });

  console.log(`[Timesheets] ${range ? range.from + '..' + range.to : 'no days'}: replaced ${replaced} punches with ${inserted + updated}; ${Object.keys(unmatched).length} unmatched names.`);
  res.json({ ok: true, shifts: rows.length, inserted, updated, replaced, range,
    unmatched: Object.keys(unmatched).map(n => ({ name: n, shifts: unmatched[n].length })),
    summary, warnings });
});

// What punches do we hold, and for when?
app.get('/api/timesheets/coverage', ownerAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT e.display_name, COUNT(t.id)::int AS shifts,
            MIN(t.work_date) AS first_day, MAX(t.work_date) AS last_day,
            ROUND(COALESCE(SUM(t.actual_hours),0)::numeric,2) AS hours,
            ROUND(COALESCE(SUM(t.actual_hours * t.wage),0)::numeric,2) AS cost,
            MAX(t.wage) AS wage
     FROM inv_employees e LEFT JOIN inv_timecards t ON t.employee_id=e.id
     WHERE e.active GROUP BY e.display_name ORDER BY e.display_name`);
  res.json(rows);
});

// Labeling speed per person for a month: units prepped in the app (prep log,
// by the name picked on the prep dropdown) against hours on the Homebase
// clock. Days in Arizona time. Prep logged under a name that isn't on the
// team is listed so it isn't silently dropped. Owner only (hours are pay).
app.get('/api/labor/efficiency', ownerAuth, async (req, res) => {
  const months = (await pool.query(`SELECT DISTINCT to_char(work_date,'YYYY-MM') AS m FROM inv_timecards ORDER BY m DESC`)).rows.map(r => r.m);
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : (months[0] || new Date().toISOString().slice(0, 7));
  const from = month + '-01';
  const emps = (await pool.query('SELECT id, display_name, homebase_name, wage::float AS wage FROM inv_employees')).rows;
  const keyOf = x => String(x || '').trim().toLowerCase();
  const empByKey = {};
  for (const e of emps) for (const k of [e.display_name, e.homebase_name]) if (k) empByKey[keyOf(k)] = e;
  // Labor cost uses each person's wage from Team (the owner sets it there);
  // a person without one shows no cost rather than $0.
  const wageOf = name => { const e = empByKey[keyOf(name)]; return e && e.wage > 0 ? e.wage : null; };
  // Punches for the month, plus a week before (a job claimed in late August
  // and finished in September still gets its August clocked time).
  const cards = (await pool.query(`
    SELECT t.id, t.employee_id, t.work_date, t.clock_in, t.clock_out, COALESCE(t.actual_hours,0)::float AS hours
    FROM inv_timecards t
    WHERE t.work_date >= ($1::date - interval '7 days') AND t.work_date < ($1::date + interval '1 month')
    ORDER BY t.clock_in`, [from])).rows;
  const shiftsOf = {};
  for (const c of cards) (shiftsOf[c.employee_id] = shiftsOf[c.employee_id] || []).push({ in: c.clock_in, out: c.clock_out });
  const jobsRaw = (await pool.query(`
    SELECT id, worker, asin, name, qty, is_duo, units, started_at, finished_at, duration_sec, crew
    FROM inv_prep_log
    WHERE (finished_at AT TIME ZONE 'America/Phoenix') >= $1::date
      AND (finished_at AT TIME ZONE 'America/Phoenix') < ($1::date + interval '1 month')
    ORDER BY finished_at`, [from])).rows;
  // Each job is split between its crew (crewShares): each person's time is
  // their stretch on the job inside their own punches (claim → finish runs
  // across nights when people go home mid-job), and the units go by that time.
  const shiftsByName = n => { const e = empByKey[keyOf(n)]; return e ? shiftsOf[e.id] || [] : []; };
  const contribs = [];
  const jobs = jobsRaw.map(j => {
    const sh = j.started_at ? crewShares(j, shiftsByName) : [{ name: j.worker, units: j.units || 0, sec: 0 }];
    for (const x of sh) { const e = empByKey[keyOf(x.name)]; contribs.push({ jobId: j.id, employee: e ? e.display_name : null, worker: x.name, units: x.units, sec: x.sec }); }
    const any = sh.some(x => empByKey[keyOf(x.name)]);
    return { id: j.id, worker: j.worker || '', employee: any ? sh.map(x => (empByKey[keyOf(x.name)] || {}).display_name || x.name).join(' + ') : null,
      crew: sh.map(x => ({ name: (empByKey[keyOf(x.name)] || {}).display_name || x.name, units: Math.round(x.units), min: Math.round(x.sec / 60) })),
      asin: j.asin, name: j.name, qty: j.qty, isDuo: j.is_duo, units: j.units || 0,
      startedAt: j.started_at, finishedAt: j.finished_at, rawSec: j.duration_sec, clockedSec: any ? sh.reduce((t, x) => t + x.sec, 0) : null,
      // What the job's labeling time cost: each person's clocked time on it × their wage
      cost: sh.some(x => x.sec > 0) && sh.every(x => !(x.sec > 0) || wageOf(x.name) != null)
        ? Math.round(sh.reduce((t, x) => t + x.sec / 3600 * (wageOf(x.name) || 0), 0) * 100) / 100 : null };
  });
  const inMonth = c => String(c.work_date instanceof Date ? c.work_date.toISOString() : c.work_date).slice(0, 7) === month;
  const people = emps.map(e => {
    const myCards = cards.filter(c => c.employee_id === e.id && inMonth(c));
    const myJobs = contribs.filter(c => c.employee === e.display_name);
    if (!myCards.length && !myJobs.length) return null;
    const hours = myCards.reduce((t, c) => t + c.hours, 0);
    // Only work with clocked time counts: a job on a day whose punches aren't
    // uploaded yet added its units against zero hours and made the rate look
    // better than it was. Those are reported apart (unitsNoPunch).
    const counted = myJobs.filter(j => j.sec > 0), off = myJobs.filter(j => !(j.sec > 0));
    const units = Math.round(counted.reduce((t, j) => t + j.units, 0)), jobSec = counted.reduce((t, j) => t + j.sec, 0);
    const w = e.wage > 0 ? e.wage : null;
    return { name: e.display_name, days: new Set(myCards.map(c => String(c.work_date instanceof Date ? c.work_date.toISOString() : c.work_date).slice(0, 10))).size,
      hours: Math.round(hours * 100) / 100, jobs: counted.length, units, jobMin: Math.round(jobSec / 60), ...laborRates(units, hours, jobSec),
      // Paid hours × wage, and that spread over the units labeled (the true
      // cost per unit, idle and other work included); on-job = labeling time only.
      wage: w, pay: w != null ? Math.round(hours * w * 100) / 100 : null,
      costPerUnit: w != null && units > 0 ? Math.round(hours * w / units * 100) / 100 : null,
      costPerUnitOnJob: w != null && units > 0 && jobSec > 0 ? Math.round(jobSec / 3600 * w / units * 100) / 100 : null,
      jobsNoPunch: off.length, unitsNoPunch: Math.round(off.reduce((t, j) => t + j.units, 0)) };
  }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  const um = {};
  for (const c of contribs) if (!c.employee) { const k = c.worker || '(no name)'; um[k] = um[k] || { worker: k, jobs: 0, units: 0 }; um[k].jobs++; um[k].units += Math.round(c.units); }
  const t = people.reduce((a, x) => ({ hours: a.hours + x.hours, units: a.units + x.units, jobSec: a.jobSec + x.jobMin * 60, pay: a.pay + (x.pay || 0), noWage: a.noWage || x.wage == null }), { hours: 0, units: 0, jobSec: 0, pay: 0, noWage: false });
  const empName = {}; for (const e of emps) empName[e.id] = e.display_name;
  res.json({ ok: true, month, months, people, unmatched: Object.values(um),
    total: { hours: Math.round(t.hours * 100) / 100, units: t.units, ...laborRates(t.units, t.hours, t.jobSec),
      pay: t.noWage ? null : Math.round(t.pay * 100) / 100, costPerUnit: !t.noWage && t.units > 0 ? Math.round(t.pay / t.units * 100) / 100 : null },
    jobs, shifts: cards.filter(inMonth).map(c => ({ id: c.id, person: empName[c.employee_id] || '?', day: String(c.work_date instanceof Date ? c.work_date.toISOString() : c.work_date).slice(0, 10), in: c.clock_in, out: c.clock_out, hours: c.hours })) });
});

// Week-by-week labeling speed per person (owner uploads punches weekly to
// watch trends). Last N weeks ending at the latest punch on file — uploads
// lag, so "this week" would usually be empty. Same rules as the monthly view:
// per minute on the clock; only jobs with clocked time count.
app.get('/api/labor/trend', ownerAuth, async (req, res) => {
  const n = Math.min(26, Math.max(2, parseInt(req.query.weeks, 10) || 8));
  const last = (await pool.query('SELECT MAX(work_date) AS d FROM inv_timecards')).rows[0].d;
  if (!last) return res.json({ ok: true, weeks: [], people: [] });
  const lastWeek = weekStart(last instanceof Date ? last.toISOString() : last);
  const weeks = [];
  for (let i = n - 1; i >= 0; i--) { const d = new Date(lastWeek + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 7 * i); weeks.push(d.toISOString().slice(0, 10)); }
  const from = weeks[0], to = new Date(new Date(lastWeek + 'T12:00:00Z').getTime() + 7 * 86400000).toISOString().slice(0, 10);
  const emps = (await pool.query('SELECT id, display_name, homebase_name FROM inv_employees')).rows;
  const keyOf = x => String(x || '').trim().toLowerCase(), empByKey = {};
  for (const e of emps) for (const k of [e.display_name, e.homebase_name]) if (k) empByKey[keyOf(k)] = e;
  const cards = (await pool.query(`SELECT employee_id, work_date, clock_in, clock_out, COALESCE(actual_hours,0)::float AS hours FROM inv_timecards
    WHERE work_date >= ($1::date - interval '7 days') AND work_date < $2::date`, [from, to])).rows;
  const shiftsOf = {};
  for (const c of cards) (shiftsOf[c.employee_id] = shiftsOf[c.employee_id] || []).push({ in: c.clock_in, out: c.clock_out });
  const jobs = (await pool.query(`SELECT worker, units, started_at, finished_at, crew, to_char(finished_at AT TIME ZONE 'America/Phoenix','YYYY-MM-DD') AS day FROM inv_prep_log
    WHERE (finished_at AT TIME ZONE 'America/Phoenix') >= $1::date AND (finished_at AT TIME ZONE 'America/Phoenix') < $2::date`, [from, to])).rows;
  const cell = {};   // empId|week → { hours, units, sec }
  const at = (id, w) => (cell[id + '|' + w] = cell[id + '|' + w] || { hours: 0, units: 0, sec: 0 });
  for (const c of cards) { const w = weekStart(c.work_date instanceof Date ? c.work_date.toISOString() : c.work_date); if (weeks.includes(w)) at(c.employee_id, w).hours += c.hours; }
  const shiftsByName = n => { const e = empByKey[keyOf(n)]; return e ? shiftsOf[e.id] || [] : []; };
  for (const j of jobs) {
    if (!j.started_at) continue;
    const w = weekStart(j.day); if (!weeks.includes(w)) continue;
    for (const c of crewShares(j, shiftsByName)) {   // split between everyone on the job
      const e = empByKey[keyOf(c.name)]; if (!e || !(c.sec > 0)) continue;
      const x = at(e.id, w); x.units += c.units; x.sec += c.sec;
    }
  }
  const people = emps.map(e => ({ name: e.display_name, weeks: weeks.map(w => { const x = cell[e.id + '|' + w]; return x ? { hours: Math.round(x.hours * 10) / 10, units: x.units, ...laborRates(x.units, x.hours, x.sec) } : null; }) }))
    .filter(p => p.weeks.some(Boolean)).sort((a, b) => a.name.localeCompare(b.name));
  for (const p of people) for (const x of p.weeks) if (x) x.units = Math.round(x.units);
  // Start at the first week anyone has data (no row of empty weeks on the chart)
  const first = Math.max(0, weeks.findIndex((w, i) => people.some(p => p.weeks[i])));
  res.json({ ok: true, weeks: weeks.slice(first), people: people.map(p => ({ ...p, weeks: p.weeks.slice(first) })) });
});

// ============================================================
// LANDED COST PER UNIT
// One calculation, four inputs. Any that are not yet tracked return null and
// are reported as MISSING rather than silently treated as zero — a blank line
// you can see beats a confident number that is quietly incomplete.
// ============================================================
async function buildLandedCosts() {
  // 1. product cost — blended across purchase lots
  const prods = await pool.query('SELECT asin, name, image, avg_cost, regular_cost FROM inv_products');
  const out = {};
  for (const p of prods.rows) {
    out[p.asin] = {
      asin: p.asin, name: p.name, image: p.image,
      productCost: p.avg_cost != null ? Number(p.avg_cost) : null,
      regularCost: p.regular_cost != null ? Number(p.regular_cost) : null,
      labor: null, supplies: null, inbound: null
    };
  }

  // 2. inbound — freight + placement, spread across the units in each shipment
  //    then averaged per ASIN weighted by how many units it shipped.
  try {
    const ships = await pool.query(`
      SELECT s.shipment_id,
             COALESCE((SELECT SUM(qty) FROM inv_shipment_items i WHERE i.shipment_id=s.shipment_id),0)::int AS units,
             COALESCE((SELECT SUM(amount) FROM inv_shipment_costs c WHERE c.shipment_id=s.shipment_id),0)::numeric AS cost
      FROM inv_shipments s`);
    const perShipUnit = {};
    for (const r of ships.rows) {
      if (r.units > 0 && Number(r.cost) > 0) perShipUnit[r.shipment_id] = Number(r.cost) / r.units;
    }
    const items = await pool.query('SELECT shipment_id, asin, qty FROM inv_shipment_items WHERE asin IS NOT NULL');
    const acc = {};
    for (const it of items.rows) {
      const per = perShipUnit[it.shipment_id];
      if (per == null || !it.qty) continue;
      const a = acc[it.asin] = acc[it.asin] || { units: 0, cost: 0 };
      a.units += it.qty; a.cost += per * it.qty;
    }
    for (const asin of Object.keys(acc)) {
      if (!out[asin]) continue;
      out[asin].inbound = acc[asin].units ? acc[asin].cost / acc[asin].units : null;
      out[asin].inboundUnits = acc[asin].units;
    }
  } catch (e) { console.error('[Landed] inbound allocation failed:', e.message); }

  // 3. labor — per unit from finished prep jobs, once crew time is attributed.
  //    Not wired yet: per-unit labor dollars stay null on purpose. (Clamped
  //    job time exists now — overlapSec, used by /api/labor/efficiency.)

  // 4. supplies — per-unit recipe by size. Not collected yet.

  for (const k of Object.keys(out)) {
    const o = out[k];
    const parts = [o.productCost, o.labor, o.supplies, o.inbound];
    o.landed = parts.reduce((n, x) => n + (x || 0), 0);
    o.missing = [];
    if (o.productCost == null) o.missing.push('product cost');
    if (o.labor == null) o.missing.push('labor');
    if (o.supplies == null) o.missing.push('supplies');
    if (o.inbound == null) o.missing.push('inbound');
    o.complete = o.missing.length === 0;
  }
  return out;
}

app.get('/api/landed-costs', ownerAuth, async (req, res) => {
  try { res.json({ items: Object.values(await buildLandedCosts()) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// MONTHLY P&L
// Revenue and Amazon fees come from settlements (real money). COGS is matched:
// units SOLD in the month times blended cost, so a twice-yearly buy does not
// wreck one month. Lines with no data yet are returned as null and shown blank.
// ============================================================
app.get('/api/pnl', ownerAuth, async (req, res) => {
  const month = String(req.query.month || '').match(/^\d{4}-\d{2}$/) ? req.query.month : null;
  const from = month ? `${month}-01` : (req.query.from || null);
  const to = month
    ? new Date(new Date(`${month}-01T00:00:00Z`).getTime() + 32 * 86400000).toISOString().slice(0, 8) + '01'
    : (req.query.to || null);

  const params = [], where = [];
  if (from) { params.push(from); where.push(`posted_date >= $${params.length}`); }
  if (to)   { params.push(to);   where.push(`posted_date < $${params.length}`); }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const lines = await pool.query(
    `SELECT asin, sku, amount_type, amount_description, transaction_type,
            SUM(amount)::numeric AS total, SUM(quantity)::int AS units
     FROM inv_settlement_lines ${clause}
     GROUP BY asin, sku, amount_type, amount_description, transaction_type`, params);

  const isRefund = t => /refund/i.test(t || '');
  let revenue = 0, refunds = 0, fees = 0, refundFees = 0, inboundFees = 0, otherFees = 0;
  const unitsByAsin = {};
  const feeDetail = {};

  let taxPassThrough = 0;
  // quantity-purchased can repeat on the Principal, Shipping and Tax rows of
  // one item; only the Principal row represents a unit.
  const isPrincipal = d => /principal/i.test(d || '');
  for (const r of lines.rows) {
    const amt = Number(r.total) || 0;
    const desc = r.amount_description || 'Other';
    if (isPassThroughTax(r.amount_type, desc)) { taxPassThrough += amt; continue; }
    if (r.amount_type === 'ItemPrice' && !isRefund(r.transaction_type)) {
      revenue += amt;
      if (r.asin && isPrincipal(desc)) unitsByAsin[r.asin] = (unitsByAsin[r.asin] || 0) + (r.units || 0);
    } else if (r.amount_type === 'ItemPrice') {
      refunds += amt;
      if (r.asin && isPrincipal(desc)) unitsByAsin[r.asin] = (unitsByAsin[r.asin] || 0) + (r.units || 0);  // negative
    } else if (r.amount_type === 'ItemFees' && !isRefund(r.transaction_type)) {
      fees += amt; feeDetail[desc] = (feeDetail[desc] || 0) + amt;
    } else if (r.amount_type === 'ItemFees') {
      refundFees += amt; feeDetail[desc] = (feeDetail[desc] || 0) + amt;
    } else if (INBOUND_FEE_PATTERNS.test(desc)) {
      inboundFees += amt; feeDetail[desc] = (feeDetail[desc] || 0) + amt;
    } else {
      otherFees += amt; feeDetail[desc] = (feeDetail[desc] || 0) + amt;
    }
  }

  // matched COGS — cost of what actually SOLD this month
  const landed = await buildLandedCosts();
  let cogs = 0, inboundAllocated = 0, cogsMissing = [];
  let unitsSold = 0;
  for (const asin of Object.keys(unitsByAsin)) {
    const u = unitsByAsin[asin];
    if (u <= 0) continue;
    unitsSold += u;
    const l = landed[asin];
    if (!l || l.productCost == null) { cogsMissing.push(asin); continue; }
    cogs += l.productCost * u;
    if (l.inbound != null) inboundAllocated += l.inbound * u;
  }

  const netSales = revenue + refunds;
  const amazonFees = fees + refundFees + otherFees;      // negative
  const deposited = netSales + amazonFees + inboundFees;

  // labor and supplies: deliberately null until their data exists
  const labor = null, supplies = null, overhead = null;

  // Inbound freight: `deposited` already has the settlement's inbound
  // charges taken off, and inboundAllocated charges the same freight again per
  // unit sold. Profit uses the per-unit (matched) figure only, so the
  // settlement's inbound lines are added back first.
  // Missing costs: profit with COGS = 0 looked great and was wrong. It is only
  // reported when every seller has a cost.
  const cogsComplete = cogsMissing.length === 0;
  const netProfit = !cogsComplete ? null
    : (deposited - inboundFees) - cogs - inboundAllocated
      - (labor || 0) - (supplies || 0) - (overhead || 0);

  // What inbound cost has been CAPTURED, regardless of whether anything has
  // sold yet. Capture and allocation are different states: money recorded
  // against a shipment is not the same as money charged against a sale.
  let inboundCaptured = 0, inboundShipments = 0, inboundUnits = 0;
  try {
    const cap = await pool.query(`
      SELECT COALESCE(SUM(c.amount),0)::numeric AS total,
             COUNT(DISTINCT c.shipment_id)::int AS ships
      FROM inv_shipment_costs c`);
    inboundCaptured = Number(cap.rows[0].total) || 0;
    inboundShipments = cap.rows[0].ships || 0;
    const u = await pool.query(`
      SELECT COALESCE(SUM(i.qty),0)::int AS units FROM inv_shipment_items i
      WHERE i.shipment_id IN (SELECT DISTINCT shipment_id FROM inv_shipment_costs)`);
    inboundUnits = u.rows[0].units || 0;
  } catch (e) {}

  // Why COGS is blank, answered concretely: the overlap between what sold and
  // what has a cost. Null COGS means that overlap is empty, and the only useful
  // thing to show is which specific sellers are missing a price.
  const soldList = Object.keys(unitsByAsin)
    .filter(a => unitsByAsin[a] > 0)
    .map(a => ({ asin: a, units: unitsByAsin[a],
                 name: (landed[a] && landed[a].name) || null,
                 cost: (landed[a] && landed[a].productCost != null) ? Number(landed[a].productCost) : null,
                 known: !!landed[a] }))
    .sort((x, y) => y.units - x.units);
  const cogsDiag = {
    soldAsins: soldList.length,
    soldWithCost: soldList.filter(x => x.cost != null).length,
    soldNotInCatalog: soldList.filter(x => !x.known).length,
    totalPricedProducts: Object.keys(landed).filter(a => landed[a].productCost != null).length,
    totalProducts: Object.keys(landed).length,
    topUnpriced: soldList.filter(x => x.cost == null).slice(0, 15),
    topPriced: soldList.filter(x => x.cost != null).slice(0, 5)
  };

  const coverage = await pool.query(
    'SELECT MIN(posted_date) AS first_day, MAX(posted_date) AS last_day, COUNT(DISTINCT settlement_id)::int AS settlements FROM inv_settlement_lines');

  res.json({
    month, from, to,
    revenue, refunds, netSales, taxPassThrough,
    amazonFees, feeDetail,
    inboundFeesFromSettlement: inboundFees,
    deposited,
    unitsSold,
    cogs: cogsMissing.length === Object.keys(unitsByAsin).length ? null : cogs,
    cogsMissingCount: cogsMissing.length,
    inboundAllocated: inboundAllocated || null,
    inboundCaptured, inboundShipments, inboundUnits,
    inboundPerUnitCaptured: inboundUnits ? inboundCaptured / inboundUnits : null,
    labor, supplies, overhead,
    netProfit,
    marginPct: (netSales && netProfit != null) ? (netProfit / netSales) * 100 : null,
    cogsComplete,
    hasSettlements: lines.rows.length > 0,
    unmatchedSkuLines: (await pool.query(
      `SELECT COUNT(*)::int AS n FROM inv_settlement_lines WHERE asin IS NULL AND sku IS NOT NULL`)).rows[0].n,
    pricedAsins: cogsDiag.totalPricedProducts,
    cogsDiag,
    coverage: coverage.rows[0]
  });
});

// Enter (or correct) what a shipment cost. Manual entries are ESTIMATES and are
// replaced automatically once the settlement reports the real figure.
app.post('/api/shipment-costs/set', ownerAuth, async (req, res) => {
  const { shipment_id, kind, amount, note } = req.body || {};
  if (!shipment_id || !kind) return res.status(400).json({ error: 'shipment_id + kind required' });
  if (amount === '' || amount == null) {
    await pool.query("DELETE FROM inv_shipment_costs WHERE shipment_id=$1 AND kind=$2 AND source='estimate'", [shipment_id, kind]);
    return res.json({ ok: true, cleared: true });
  }
  const amt = Math.abs(parseFloat(amount));
  if (isNaN(amt)) return res.status(400).json({ error: 'amount must be a number' });
  // never let a manual figure overwrite one Amazon has already confirmed
  const cur = await pool.query('SELECT source FROM inv_shipment_costs WHERE shipment_id=$1 AND kind=$2', [shipment_id, kind]);
  if (cur.rows.length && cur.rows[0].source === 'actual') {
    return res.json({ ok: false, lockedByActual: true, message: 'Amazon has already billed this one — the settled amount stands.' });
  }
  await pool.query(
    `INSERT INTO inv_shipment_costs(shipment_id, kind, amount, entered_amount, source, note, updated_at)
     VALUES($1,$2,$3,$3,'entered',$4,now())
     ON CONFLICT (shipment_id, kind) DO UPDATE SET amount=$3, entered_amount=$3, source='entered', note=$4, variance=NULL, updated_at=now()`,
    [shipment_id, kind, amt, note || null]);
  res.json({ ok: true });
});

// Costs per shipment, with per-unit allocation.
// ============================================================
// Pull freight + placement fees from Amazon's inbound API, preview them
// against the app, then fill in only what's missing. Never overwrites a
// figure you entered or one a settlement confirmed.
// ============================================================
let shipFeeJob = { running: false, done: false, progress: '', error: null, plans: [], at: null };
app.post('/api/shipment-fees/pull', ownerAuth, async (req, res) => {
  if (shipFeeJob.running) return res.json({ ok: true, already: true });
  const sinceDays = Math.max(14, Math.min(365, Number(req.body && req.body.sinceDays) || 180));
  shipFeeJob = { running: true, done: false, progress: 'starting…', error: null, plans: [], at: new Date().toISOString() };
  res.json({ ok: true });
  (async () => {
    try {
      shipFeeJob.plans = await getInboundFees(sinceDays, m => { shipFeeJob.progress = m; });
      shipFeeJob.progress = 'done'; shipFeeJob.done = true;
    } catch (e) { shipFeeJob.error = e.message; console.error('[InboundFees] failed:', e.message); }
    shipFeeJob.running = false;
  })();
});

async function shipFeeComparison() {
  const rows = [];
  for (const plan of shipFeeJob.plans || []) {
    for (const sh of plan.shipments || []) {
      const id = sh.shipmentId;
      let inApp = false, cur = {};
      if (id) {
        inApp = (await pool.query('SELECT 1 FROM inv_shipments WHERE shipment_id=$1', [id])).rows.length > 0;
        for (const c of (await pool.query('SELECT kind, amount, source FROM inv_shipment_costs WHERE shipment_id=$1', [id])).rows)
          cur[/placement/i.test(c.kind) ? 'placement' : 'freight'] = { amount: Number(c.amount), source: c.source };
      }
      const decide = (kind, amz) => {
        const c = cur[kind];
        if (amz == null || amz === 0) return { action: 'none', amazon: amz, current: c || null };
        if (!c) return { action: 'fill', amazon: amz };
        if (Math.abs(c.amount - amz) < 0.01) return { action: 'same', amazon: amz, current: c };
        if (c.source === 'amazon') return { action: 'update', amazon: amz, current: c };
        return { action: 'keep', amazon: amz, current: c };   // yours or settlement-confirmed wins
      };
      rows.push({ plan: plan.planName, planCreated: plan.createdAt, shipmentId: id, name: sh.name, status: sh.status,
                  units: sh.units, carrier: sh.carrier, solution: sh.solution, inApp,
                  freight: decide('freight', sh.freight), placement: decide('placement', sh.placement) });
    }
  }
  return rows;
}

app.get('/api/shipment-fees/status', ownerAuth, async (req, res) => {
  try {
    const rows = shipFeeJob.done ? await shipFeeComparison() : [];
    res.json({ running: shipFeeJob.running, done: shipFeeJob.done, progress: shipFeeJob.progress, error: shipFeeJob.error,
               at: shipFeeJob.at, plans: (shipFeeJob.plans || []).length,
               failedPlans: (shipFeeJob.plans || []).filter(p => p.error).map(p => ({ plan: p.planName || p.inboundPlanId, created: p.createdAt, error: p.error })),
               planList: (shipFeeJob.plans || []).map(p => ({ plan: p.planName || p.inboundPlanId, created: p.createdAt, status: p.status,
                                                               shipments: (p.shipments || []).length, placement: p.placementTotal, note: p.error ? 'could not read' : p.note })),
               rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/shipment-fees/apply', ownerAuth, async (req, res) => {
  try {
    if (!shipFeeJob.done) return res.status(400).json({ error: 'Pull from Amazon first.' });
    const only = Array.isArray(req.body && req.body.shipmentIds) ? new Set(req.body.shipmentIds) : null;
    let written = 0, skipped = 0;
    for (const r of await shipFeeComparison()) {
      // Shipments not in the app yet are saved too — the fees attach as soon
      // as the shipment is recorded through Ship to FBA.
      if (!r.shipmentId || (only && !only.has(r.shipmentId))) { skipped++; continue; }
      for (const kind of ['freight', 'placement']) {
        const d = r[kind];
        if (d.action !== 'fill' && d.action !== 'update') continue;
        await pool.query(
          `INSERT INTO inv_shipment_costs(shipment_id, kind, amount, source, note, updated_at)
           VALUES($1,$2,$3,'amazon',$4,now())
           ON CONFLICT (shipment_id, kind) DO UPDATE SET amount=$3, source='amazon', note=$4, updated_at=now()
           WHERE inv_shipment_costs.source = 'amazon'`,
          [r.shipmentId, kind, d.amazon, kind === 'freight' ? ('Amazon quote' + (r.carrier ? ' · ' + r.carrier : '')) : 'Amazon placement fee']);
        written++;
      }
    }
    console.log(`[InboundFees] applied ${written} fee(s); ${skipped} shipment(s) skipped.`);
    res.json({ ok: true, written, skipped });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/shipment-costs', ownerAuth, async (req, res) => {
  const ships = await pool.query(`
    SELECT s.shipment_id, s.shipment_name, s.status, s.created_at,
           COALESCE((SELECT SUM(qty) FROM inv_shipment_items i WHERE i.shipment_id=s.shipment_id),0)::int AS units
    FROM inv_shipments s ORDER BY s.created_at DESC LIMIT 100`);
  const costs = await pool.query('SELECT * FROM inv_shipment_costs');
  const byShip = {};
  for (const c of costs.rows) (byShip[c.shipment_id] = byShip[c.shipment_id] || []).push(c);

  const rows = ships.rows.map(s => {
    const list = byShip[s.shipment_id] || [];
    const total = list.reduce((n, c) => n + Number(c.amount), 0);
    const anyEstimate = list.some(c => c.source === 'estimate');
    return {
      ...s, costs: list, totalCost: total,
      perUnit: s.units ? total / s.units : null,
      confidence: !list.length ? 'none' : (anyEstimate ? 'estimate' : 'actual')
    };
  });
  const unlinked = await pool.query(
    'SELECT * FROM inv_unlinked_fees WHERE linked_shipment_id IS NULL ORDER BY posted_date DESC LIMIT 50');
  res.json({ rows, unlinked: unlinked.rows });
});

// Attach a settlement fee Amazon did not label with a shipment id.
app.post('/api/shipment-costs/link', ownerAuth, async (req, res) => {
  const { fee_id, shipment_id, kind } = req.body || {};
  if (!fee_id || !shipment_id) return res.status(400).json({ error: 'fee_id + shipment_id required' });
  const f = await pool.query('SELECT * FROM inv_unlinked_fees WHERE id=$1', [fee_id]);
  if (!f.rows.length) return res.status(404).json({ error: 'fee not found' });
  const fee = f.rows[0];
  const k = kind || (/placement/i.test(fee.description || '') ? 'placement' : 'freight');
  await pool.query(
    `INSERT INTO inv_shipment_costs(shipment_id, kind, amount, source, settlement_id, note, updated_at)
     VALUES($1,$2,$3,'actual',$4,$5,now())
     ON CONFLICT (shipment_id, kind) DO UPDATE SET amount=$3, source='actual', settlement_id=$4, note=$5, updated_at=now()`,
    [shipment_id, k, Math.abs(Number(fee.amount)), fee.settlement_id, fee.description]);
  await pool.query('UPDATE inv_unlinked_fees SET linked_shipment_id=$1 WHERE id=$2', [shipment_id, fee_id]);
  res.json({ ok: true, kind: k });
});

// Owner override — always wins over Amazon's declaration.
app.post('/api/hazmat/set', ownerAuth, async (req, res) => {
  const { asin, hazmat } = req.body || {};
  if (!asin) return res.status(400).json({ error: 'asin required' });
  const v = (hazmat === null || hazmat === undefined || hazmat === '') ? null : !!hazmat;
  if (v === null) {
    await pool.query('DELETE FROM inv_hazmat WHERE asin=$1', [asin]);
  } else {
    await pool.query(
      `INSERT INTO inv_hazmat(asin, hazmat, source, detail, updated_at)
       VALUES($1,$2,'manual','set by owner',now())
       ON CONFLICT (asin) DO UPDATE SET hazmat=$2, source='manual', detail='set by owner', updated_at=now()`,
      [asin, v]);
  }
  // mirror onto the product row so the On Hand side stays in step
  await pool.query('UPDATE inv_products SET hazmat=$1, hazmat_source=$2, hazmat_detail=$3 WHERE asin=$4',
    [v, v === null ? null : 'manual', v === null ? null : 'set by owner', asin]);
  res.json({ ok: true, asin, hazmat: v });
});

// Background scan of Amazon's hazmat data. Never overwrites a manual call.
// Saves each ASIN as it's answered and skips ones asked in the last 30 days:
// it used to hold every answer until the end of a 15-minute run, so a deploy
// mid-run lost the lot (owner: "it has never worked properly").
const HAZ_RECHECK_DAYS = 30;
let hazJob = { running:false, done:false, error:null, progress:'', found:0, checked:0 };
app.post('/api/hazmat/scan', ownerAuth, async (req, res) => {
  if (hazJob.running) return res.json({ ok:true, already:true });
  hazJob = { running:true, done:false, error:null, progress:'starting…', found:0, safe:0, unknown:0, failed:0, skipped:0, checked:0, firstError:null };
  res.json({ ok:true });
  (async () => {
    try {
      // every ASIN we track, not just the ones we stock
      let tracked = [];
      try { tracked = JSON.parse(fs.readFileSync(path.join(__dirname, 'keepa_asins.json'), 'utf8')); } catch(e) {}
      const owned = await pool.query('SELECT asin FROM inv_products');
      const manual = await pool.query("SELECT asin FROM inv_hazmat WHERE source='manual'");
      // A failed check isn't "checked": it's asked again next run.
      const recent = await pool.query(
        `SELECT asin FROM inv_hazmat_checks WHERE error IS NULL AND checked_at > now() - ($1 || ' days')::interval`, [String(HAZ_RECHECK_DAYS)]);
      const skip = new Set(manual.rows.map(x=>x.asin));
      const fresh = new Set(recent.rows.map(x=>x.asin));
      const candidates = [...new Set([...tracked, ...owned.rows.map(x=>x.asin)])].filter(a => a && !skip.has(a));
      const all = candidates.filter(a => !fresh.has(a));
      hazJob.skipped = candidates.length - all.length;
      hazJob.progress = `checking ${all.length} ASINs…`;
      await getHazmatStatus(all, p => { hazJob.progress = p; }, async (asin, h) => {
        hazJob.checked++;
        await pool.query(
          `INSERT INTO inv_hazmat_checks(asin, hazmat, detail, error, checked_at) VALUES($1,$2,$3,$4,now())
           ON CONFLICT (asin) DO UPDATE SET hazmat=$2, detail=$3, error=$4, checked_at=now()`,
          [asin, h.hazmat, h.detail || null, h.error || null]);
        if (h.hazmat === null) {
          if (h.error) { hazJob.failed++; if (!hazJob.firstError) hazJob.firstError = h.error; return; }
          hazJob.unknown++;
          // Amazon answered and said nothing. Clear an earlier Amazon flag:
          // the old scan read a declared "unknown" as HAZMAT.
          await pool.query("DELETE FROM inv_hazmat WHERE asin=$1 AND source IS DISTINCT FROM 'manual'", [asin]);
          await pool.query(
            "UPDATE inv_products SET hazmat=NULL, hazmat_source=NULL, hazmat_detail=NULL WHERE asin=$1 AND hazmat_source IS DISTINCT FROM 'manual'", [asin]);
          return;
        }
        await pool.query(
          `INSERT INTO inv_hazmat(asin, hazmat, source, detail, updated_at)
           VALUES($1,$2,$3,$4,now())
           ON CONFLICT (asin) DO UPDATE SET hazmat=$2, source=$3, detail=$4, updated_at=now()
           WHERE inv_hazmat.source IS DISTINCT FROM 'manual'`,
          [asin, h.hazmat, h.source, h.detail]);
        await pool.query(
          "UPDATE inv_products SET hazmat=$1, hazmat_source=$2, hazmat_detail=$3 WHERE asin=$4 AND hazmat_source IS DISTINCT FROM 'manual'",
          [h.hazmat, h.source, h.detail, asin]);
        if (h.hazmat) hazJob.found++; else hazJob.safe++;
      });
      const parts = [`${hazJob.safe} safe`, `${hazJob.found} hazmat`, `${hazJob.unknown} Amazon had no answer`];
      if (hazJob.failed) parts.push(`${hazJob.failed} failed (asked again next run)`);
      if (hazJob.skipped) parts.push(`${hazJob.skipped} skipped (checked in the last ${HAZ_RECHECK_DAYS} days)`);
      hazJob.progress = parts.join(' · ');
      // Every call refused = a permission or login problem, not "no answer".
      if (hazJob.checked && hazJob.failed === hazJob.checked) hazJob.error = 'Amazon refused every hazmat check: ' + hazJob.firstError;
      hazJob.running = false; hazJob.done = true;
      console.log(`[Hazmat] ${hazJob.progress}${hazJob.firstError ? ' — first error: ' + hazJob.firstError : ''}`);
    } catch (e) { hazJob.running=false; hazJob.error=e.message; console.error('[Hazmat] scan failed:', e.message); }
  })();
});
app.get('/api/hazmat/status', auth, (req,res)=>res.json(hazJob));

// Age + size of every cached data set, for the freshness bar.
app.get('/api/cache-status', auth, async (req, res) => {
  const { rows } = await pool.query('SELECT cache_key, updated_at, data FROM inv_cache');
  const out = {};
  for (const r of rows) {
    let n = 0;
    try { n = Array.isArray(r.data) ? r.data.length : (r.data && r.data.items ? r.data.items.length : 0); } catch(e) {}
    out[r.cache_key] = { updated_at: r.updated_at, count: n };
  }
  res.json(out);
});

// Break a bad link so the number shows as unmapped again and can be re-picked.
app.post('/api/cosmo-map/unlink', auth, async (req, res) => {
  const { cosmo_num } = req.body || {};
  if (!cosmo_num) return res.status(400).json({ error: 'cosmo_num required' });
  await pool.query('DELETE FROM inv_cosmo_map WHERE cosmo_num=$1', [cosmo_num]);
  await pool.query(
    `UPDATE inv_invoice_items SET asin=NULL WHERE cosmo_num=$1
     AND order_number IN (SELECT order_number FROM inv_invoices WHERE status <> 'received')`,
    [cosmo_num]);
  console.log(`[Verify] Cosmo# ${cosmo_num} UNLINKED.`);
  res.json({ ok: true });
});

// Set the EXPECTED quantity on a line (fix scrambled parse)
app.post('/api/invoices/:orderNumber/set-expected', auth, async (req, res) => {
  const { asin, cosmo_num, qty_expected } = req.body;
  const q = parseInt(qty_expected) || 0;
  if (asin) {
    await pool.query('UPDATE inv_invoice_items SET qty_expected=$1 WHERE order_number=$2 AND asin=$3', [q, req.params.orderNumber, asin]);
  } else if (cosmo_num) {
    await pool.query('UPDATE inv_invoice_items SET qty_expected=$1 WHERE order_number=$2 AND cosmo_num=$3', [q, req.params.orderNumber, cosmo_num]);
  }
  res.json({ ok: true });
});

// Manually set a received qty on a line (corrections)
app.post('/api/invoices/:orderNumber/set-line', auth, pendingInvoiceOnly, async (req, res) => {
  const { asin, qty_received } = req.body;
  const qr = parseInt(qty_received) || 0;
  if (qr < 0 || qr > MAX_QTY) return res.status(400).json({ ok: false, error: `Quantity must be 0–${MAX_QTY}.` });
  // By line id when the screen sends one (the Received box): two lines can
  // share an ASIN, and typing one count must not overwrite the other.
  const id = parseInt(req.body.id);
  if (id) {
    await pool.query('UPDATE inv_invoice_items SET qty_received=$1 WHERE order_number=$2 AND id=$3', [qr, req.params.orderNumber, id]);
  } else {
    await pool.query('UPDATE inv_invoice_items SET qty_received=$1 WHERE order_number=$2 AND asin=$3',
      [qr, req.params.orderNumber, asin]);
  }
  res.json({ ok: true });
});

// Assign a Cosmoprof number to a product (for unmapped lines)
app.post('/api/cosmo-map', auth, async (req, res) => {
  const { cosmo_num, asin } = req.body;
  // A human pick is a SUGGESTION, not proof — it stays unverified until a
  // barcode scan confirms it.
  await pool.query(
    `INSERT INTO inv_cosmo_map(cosmo_num, asin, verified, source) VALUES($1,$2,false,'picked')
     ON CONFLICT (cosmo_num) DO UPDATE SET asin=$2, verified=false, verified_at=NULL, verified_upc=NULL, source='picked',
       units = CASE WHEN inv_cosmo_map.asin = $2 THEN inv_cosmo_map.units ELSE 1 END`,
    [cosmo_num, asin]);
  // backfill any invoice lines using this cosmo_num
  await pool.query('UPDATE inv_invoice_items SET asin=$1 WHERE cosmo_num=$2 AND asin IS NULL', [asin, cosmo_num]);
  res.json({ ok: true });
});

// How many of the product one invoice unit holds (owner 12/1: "Washable Zebra
// File 12-Count" is 1 on the invoice, 12 files on the shelf). Check-in, late
// units and the cost lot multiply by it; Shortages stay in invoice units.
app.post('/api/cosmo-map/units', auth, async (req, res) => {
  const cosmo = String((req.body && req.body.cosmo_num) || '').trim(), units = parseInt(req.body && req.body.units, 10);
  if (!cosmo) return res.status(400).json({ ok: false, error: 'Pick the invoice line.' });
  if (!(units >= 1 && units <= 500)) return res.status(400).json({ ok: false, error: 'Units per invoice unit is 1 to 500.' });
  const r = await pool.query('UPDATE inv_cosmo_map SET units=$2 WHERE cosmo_num=$1 RETURNING asin', [cosmo, units]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: 'Link the line to a product first.' });
  res.json({ ok: true, units });
});

// A brand-new product on an invoice line: add it to the catalog and link the
// line's Cosmo# in one step, from the line itself (owner, 10/15: "lets put it
// on those items that need to be added that are within the order check in
// page"). Never overwrites a product already in the catalog (the old
// "Add a Product" form blanked its SKU and barcode on a repeat). Amazon is
// asked first when it can be: a typo'd ASIN is refused, and the real title
// and picture are saved. The link stays unverified until a bottle is scanned,
// like any picked link.
app.post('/api/invoices/new-product', auth, async (req, res) => {
  const b = req.body || {};
  const cosmo = String(b.cosmo_num || '').trim();
  // A part has no Amazon listing (owner 12/1: a nail file that only sells
  // inside "glue + file"): its id comes from the supplier's item #, PART-014353.
  const part = !!b.part;
  const asin = part ? 'PART-' + cosmo.replace(/^[^:]*:/, m => m.slice(0, -1) + '-').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 30) : String(b.asin || '').trim().toUpperCase();
  const units = b.units == null || b.units === '' ? 1 : parseInt(b.units, 10);
  const upc = String(b.upc || '').trim();
  let name = String(b.name || '').trim().slice(0, 300);
  if (!cosmo) return res.status(400).json({ ok: false, error: 'Pick the invoice line first.' });
  if (!part && !/^[A-Z0-9]{10}$/.test(asin)) return res.status(400).json({ ok: false, error: 'An ASIN is 10 letters and numbers, like B07DXL29H6.' });
  if (part && asin.length < 7) return res.status(400).json({ ok: false, error: 'This line has no item number to name the part by.' });
  if (!(units >= 1 && units <= 500)) return res.status(400).json({ ok: false, error: 'Units per invoice unit is 1 to 500.' });
  if (upc && !/^\d{8,14}$/.test(upc.replace(/\s/g, ''))) return res.status(400).json({ ok: false, error: 'The barcode should be 8–14 digits. Scan the bottle, or leave it empty.' });
  let image = null, liveVariant = null, amazon = 'not_checked';
  const creds = (process.env.AMAZON_REFRESH_TOKEN_FM || process.env.AMAZON_REFRESH_TOKEN) && (process.env.AMAZON_CLIENT_ID_FM || process.env.AMAZON_CLIENT_ID);
  if (creds && !part) {
    try {
      const live = (await getCatalogItems([asin]))[asin];
      if (live && live.name) { name = live.name; image = live.image || null; liveVariant = live.variant || ''; amazon = 'found'; }
      else if (live && live.error && /not found|NOT_FOUND|404|invalid/i.test(live.error)) {
        return res.status(400).json({ ok: false, error: `Amazon has no product ${asin}. Check the ASIN on the listing.` });
      } else amazon = 'unreachable';
    } catch (e) { amazon = 'unreachable'; }
  }
  if (!name) return res.status(400).json({ ok: false, error: 'Type the product name (with its size).' });
  const out = await withTx(async (db) => {
    const ex = (await db.query('SELECT name FROM inv_products WHERE asin=$1', [asin])).rows[0];
    if (ex) return { status: 409, body: { ok: false, error: `${asin} is already in the catalog (${ex.name || 'no name'}). Search for it in the box above and tap Link.` } };
    const mapped = (await db.query('SELECT asin FROM inv_cosmo_map WHERE cosmo_num=$1', [cosmo])).rows[0];
    if (mapped && mapped.asin) return { status: 409, body: { ok: false, error: `Cosmo# ${cosmo} is already linked to ${mapped.asin}.` } };
    const un = upc ? normCode(upc) : '';
    if (un) {
      const owner = (await db.query('SELECT asin FROM inv_upcs WHERE upc_norm=$1', [un])).rows[0];
      if (owner) return { status: 409, body: { ok: false, error: `That barcode already belongs to ${owner.asin}. Check the bottle.` } };
    }
    // a double tap: the second finds the row the first just added
    const ins = await db.query('INSERT INTO inv_products(asin, name, sku, upc, upc_norm, image, is_part, variant_amz) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (asin) DO NOTHING RETURNING asin',
      [asin, name, '', upc, un, image, part, liveVariant]);
    if (!ins.rowCount) return { status: 409, body: { ok: false, error: `${asin} is already in the catalog. Search for it in the box above and tap Link.` } };
    await db.query('INSERT INTO inv_stock(asin) VALUES($1) ON CONFLICT (asin) DO NOTHING', [asin]);
    if (un) await db.query('INSERT INTO inv_upcs(upc_norm, upc_raw, asin) VALUES($1,$2,$3)', [un, upc, asin]);
    await db.query(
      `INSERT INTO inv_cosmo_map(cosmo_num, asin, verified, source, units) VALUES($1,$2,false,'new_product',$3)
       ON CONFLICT (cosmo_num) DO UPDATE SET asin=$2, verified=false, verified_at=NULL, verified_upc=NULL, source='new_product', units=$3`, [cosmo, asin, units]);
    const lines = await db.query('UPDATE inv_invoice_items SET asin=$1 WHERE cosmo_num=$2 AND asin IS NULL', [asin, cosmo]);
    return { status: 200, body: { ok: true, asin, name, amazon, part, units, linesLinked: lines.rowCount } };
  });
  res.status(out.status).json(out.body);
});

// Bulk import Cosmoprof# -> ASIN mappings (lines of "cosmoNum, ASIN")
app.post('/api/cosmo-map/bulk', auth, async (req, res) => {
  const lines = (req.body.text || '').split('\n');
  let done=0, errors=[];
  for (const line of lines) {
    const parts = line.split(/[,\t]+/).map(x=>x.trim()).filter(Boolean);
    if (parts.length < 2) { if(line.trim()) errors.push(line.trim()); continue; }
    const [cnum, asin] = parts;
    const check = await pool.query('SELECT 1 FROM inv_products WHERE asin=$1', [asin]);
    if (!check.rows.length) { errors.push(line.trim()+' — ASIN not in catalog'); continue; }
    await pool.query('INSERT INTO inv_cosmo_map(cosmo_num, asin) VALUES($1,$2) ON CONFLICT (cosmo_num) DO UPDATE SET asin=$2', [cnum, asin]);
    done++;
  }
  res.json({ ok:true, done, errors });
});

// List current cosmo mappings
app.get('/api/cosmo-map', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.cosmo_num, c.asin, p.name FROM inv_cosmo_map c LEFT JOIN inv_products p ON p.asin=c.asin ORDER BY p.name`);
  res.json(rows);
});

// Complete an invoice -> push RECEIVED quantities into on-hand
// Set every line's received qty to the expected qty (clean truck, no exceptions).
app.post('/api/invoices/:orderNumber/receive-all', auth, pendingInvoiceOnly, async (req, res) => {
  const order = req.params.orderNumber;
  const r = await pool.query(
    'UPDATE inv_invoice_items SET qty_received = qty_expected WHERE order_number=$1 AND asin IS NOT NULL RETURNING id',
    [order]);
  res.json({ ok: true, lines: r.rowCount });
});

// Complete a check-in.
//   dryRun: true  -> PRACTICE. Computes and returns the full preview, writes
//                    NOTHING to stock, activity, locations, or invoice status.
//   force:  true  -> proceed even though some lines are still unmapped
//                    (those units are discarded — the UI must say so).
//   hold:   true  -> check in the linked lines and move the unlinked ones to
//                    their own pending invoice, <order>-HOLD (owner 12/1: "i
//                    havent gotten approval to sell ardell yet … once we do get
//                    approval, we'll come back to them and link them and add to
//                    on hand"). Nothing of theirs reaches On Hand until that one
//                    is completed; their counts and costs go with them.
// Without force or hold, unmapped lines hard-stop with 409 so nothing is silently lost.
app.post('/api/invoices/:orderNumber/complete', auth, async (req, res) => {
  const order = req.params.orderNumber;
  const dryRun = !!(req.body && req.body.dryRun);
  const force  = !!(req.body && req.body.force);
  const hold   = !!(req.body && req.body.hold) && !force;
  // skipStock: the goods were physically received and counted into On Hand at
  // some earlier point (before this invoice was loaded, or by a manual count).
  // Record everything EXCEPT the stock increment, so quantities are not
  // double-added. Cost lots, locations and the received stamp still happen.
  const skipStock = !!(req.body && req.body.skipStock);

  // One transaction, with the invoice row locked. Completing twice (a double
  // tap, two tablets, or reopening an old invoice from the Invoice Manager)
  // used to add every line's stock to On Hand a second time.
  const run = async (db) => {
  if (!dryRun) {
    const st = await db.query('SELECT status FROM inv_invoices WHERE order_number=$1 FOR UPDATE', [order]);
    if (!st.rows.length) return { status: 404, body: { ok: false, error: 'Invoice not found' } };
    if (st.rows[0].status === 'received') {
      return { status: 409, body: { ok: false, error: 'already_completed',
        message: `Invoice ${order} is already checked in — its stock was added then. Nothing was changed.` } };
    }
  }
  // units: how many of the product one invoice unit holds (a 12-Count file = 12)
  const lines = await db.query(
    `SELECT ii.id, ii.asin, ii.cosmo_num, ii.description, ii.qty_expected, ii.qty_received, ii.unit_cost,
       COALESCE((SELECT c.units FROM inv_cosmo_map c WHERE c.cosmo_num=ii.cosmo_num AND c.asin=ii.asin),1)::int AS units
     FROM inv_invoice_items ii WHERE ii.order_number=$1`,
    [order]);
  const invMeta = await db.query('SELECT invoice_date FROM inv_invoices WHERE order_number=$1', [order]);
  const invDate = invMeta.rows[0] ? invMeta.rows[0].invoice_date : null;

  // ---- HARD STOP: never silently drop unmapped lines ----
  const unmapped = lines.rows.filter(l => !l.asin);
  if (unmapped.length && !force && !hold) {
    return { status: 409, body: {
      ok: false,
      error: 'unmapped_lines',
      unmapped: unmapped.map(l => ({
        cosmo_num: l.cosmo_num,
        description: l.description,
        qty_expected: l.qty_expected,
        qty_received: l.qty_received
      })),
      unmappedUnits: unmapped.reduce((n, l) => n + (l.qty_received || l.qty_expected || 0), 0)
    } };
  }

  let added = 0;
  const discrepancies = [];
  const preview = [];

  // HOLD: the unlinked lines leave this invoice for <order>-HOLD (pending), so
  // completing this one never touches them. A -HOLD already checked in gets a
  // -HOLD2 beside it; one still pending takes these lines too.
  let heldTo = null;
  const heldUnits = hold ? unmapped.reduce((n, l) => n + (l.qty_received || l.qty_expected || 0), 0) : 0;
  if (hold && unmapped.length) {
    for (let n = 1; ; n++) {
      const name = order + '-HOLD' + (n > 1 ? n : '');
      const ex = (await db.query('SELECT status FROM inv_invoices WHERE order_number=$1', [name])).rows[0];
      if (!ex || ex.status !== 'received') { heldTo = name; break; }
    }
    if (!dryRun) {
      await db.query(`INSERT INTO inv_invoices(order_number, invoice_date, status, supplier, held_from)
        SELECT $1, invoice_date, 'pending', supplier, $2 FROM inv_invoices WHERE order_number=$2
        ON CONFLICT (order_number) DO NOTHING`, [heldTo, order]);
      await db.query('UPDATE inv_invoice_items SET order_number=$1 WHERE id = ANY($2::int[]) AND order_number=$3', [heldTo, unmapped.map(l => l.id), order]);
      await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
        ['in', '', 'Invoice ' + order, 0, unmapped.length + ' unlinked line(s), ' + heldUnits + ' units, held on ' + heldTo + ': not in On Hand yet']);
    }
  }
  const work = hold ? lines.rows.filter(l => l.asin) : lines.rows;

  // Pallet locations picked during check-in: { asin: 'A-1', ... }
  const locs = (req.body && req.body.locations) || {};
  let locSet = 0;
  for (const [asin, raw] of Object.entries(locs)) {
    const loc = normLoc(raw);
    if (!loc) continue;
    if (!dryRun) {
      await db.query('UPDATE inv_products SET location=$1 WHERE asin=$2', [loc, asin]);
    }
    locSet++;
  }
  if (locSet && !dryRun) console.log(`[Location] Set ${locSet} pallet locations from invoice ${order}.`);

  if (heldTo) for (const l of unmapped) preview.push({ description: l.description, cosmo_num: l.cosmo_num, asin: null,
    qty: l.qty_received, expected: l.qty_expected, willAdd: false, reason: 'not linked — held on ' + heldTo });
  for (const l of work) {
    if (!l.asin) {
      preview.push({ description: l.description, cosmo_num: l.cosmo_num, asin: null,
                     qty: l.qty_received, expected: l.qty_expected, willAdd: false, reason: 'unmapped — DISCARDED' });
      continue;
    }
    if (l.qty_received > 0) {
      // the shelf counts the product, the invoice counts its own units
      const u = Math.max(1, l.units || 1), pieces = l.qty_received * u;
      if (!dryRun) {
        if (!skipStock) {
          await db.query('INSERT INTO inv_stock(asin, onhand) VALUES($2,$1) ON CONFLICT (asin) DO UPDATE SET onhand = inv_stock.onhand + $1', [pieces, l.asin]);
          await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) SELECT $1,$2,name,$3,$4 FROM inv_products WHERE asin=$2',
            ['in', l.asin, pieces, 'Received invoice ' + order + (u > 1 ? ` (${l.qty_received} × ${u})` : '')]);
        } else {
          // audit trail only — zero quantity so no count moves
          await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) SELECT $1,$2,name,$3,$4 FROM inv_products WHERE asin=$2',
            ['in', l.asin, 0, 'Invoice ' + order + ' recorded — stock NOT added (already counted)']);
        }
      }
      added += pieces;
      // Record the purchase lot: what was paid, when, how many. Sale pricing is
      // preserved rather than overwriting the regular cost. Per piece when an
      // invoice unit holds several ($6.99 a 12-Count = $0.5825 a file).
      if (!dryRun && l.unit_cost != null && l.qty_received > 0) {
        await db.query(
          `INSERT INTO inv_cost_history(asin, order_number, invoice_date, unit_cost, qty)
           VALUES($1,$2,$3,$4,$5)
           ON CONFLICT (order_number, asin) DO UPDATE SET unit_cost=$4, qty=$5, invoice_date=$3`,
          [l.asin, order, invDate, Number(l.unit_cost) / u, pieces]);
      }
      preview.push({ description: l.description, asin: l.asin, qty: pieces, units: u,
                     expected: l.qty_expected, location: locs[l.asin] || null,
                     unitCost: l.unit_cost != null ? Number(l.unit_cost) / u : null,
                     willAdd: !skipStock,
                     reason: skipStock ? 'cost + location recorded, stock unchanged' : undefined });
    } else {
      preview.push({ description: l.description, asin: l.asin, qty: 0,
                     expected: l.qty_expected, willAdd: false, reason: 'nothing received' });
    }
    if (l.qty_received !== l.qty_expected) {
      discrepancies.push({ description: l.description, expected: l.qty_expected, received: l.qty_received });
    }
    // A short line is owed by Cosmoprof, so the late units can be checked in
    // on this invoice when they arrive. Recorded with skipStock too: what
    // Cosmoprof owes doesn't depend on how On Hand was counted.
    if (!dryRun && l.qty_received < l.qty_expected) {
      await db.query('UPDATE inv_invoice_items SET qty_owed=$1 WHERE id=$2', [l.qty_expected - l.qty_received, l.id]);
    }
  }

  // A later delivery of a split invoice (262106088-2) brings units an earlier
  // part came in short on: take them off what that part says Cosmoprof owes,
  // so the Shortages list never asks for a credit on units that arrived.
  if (!dryRun) {
    const baseRow = await db.query('SELECT base_order FROM inv_invoices WHERE order_number=$1', [order]);
    const base = baseRow.rows[0] && baseRow.rows[0].base_order;
    if (base) {
      const owed = (await db.query(
        `SELECT ii.id, ii.cosmo_num, ii.qty_owed, i.order_number FROM inv_invoice_items ii
         JOIN inv_invoices i ON i.order_number = ii.order_number
         WHERE (i.order_number=$1 OR i.base_order=$1) AND i.order_number<>$2 AND i.status='received' AND ii.qty_owed > 0
         ORDER BY ii.id FOR UPDATE OF ii`, [base, order])).rows
        .sort((a, b) => invoiceParts.partNo(a.order_number, base) - invoiceParts.partNo(b.order_number, base));
      const got = work.filter(l => l.qty_received > 0).map(l => ({ cosmo_num: l.cosmo_num, qty: l.qty_received }));
      for (const t of invoiceParts.owedTakeoff(owed, got)) {
        await db.query('UPDATE inv_invoice_items SET qty_owed = qty_owed - $1 WHERE id=$2', [t.take, t.id]);
      }
    }
    await db.query("UPDATE inv_invoices SET status='received', completed_at=now() WHERE order_number=$1", [order]);
  }

  return { status: 200, body: {
    ok: true, dryRun, skipStock, added, discrepancies, preview,
    locationsSet: locSet,
    unmappedCount: heldTo ? 0 : unmapped.length,
    heldTo, heldCount: heldTo ? unmapped.length : 0, heldUnits,
    lineCount: lines.rows.length
  } };
  };

  const out = dryRun ? await run(pool) : await withTx(run);
  if (!dryRun && out.status === 200) {
    try { await recomputeCosts(); } catch (e) { console.error('[Costs] reblend failed (non-fatal):', e.message); }
    if (skipStock) console.log(`[Invoice] ${order} recorded WITHOUT adding ${out.body.added} units (already on hand).`);
  }
  res.status(out.status).json(out.body);
});

// Late units: Cosmoprof sends what a checked-in invoice came in short. Only a
// short line takes them, and never more than it is still owed, so the same
// units can't be added twice (the idempotency middleware also replays a
// double tap). Adds to On Hand and to the invoice's cost lot.
app.post('/api/invoices/:orderNumber/receive-late', auth, async (req, res) => {
  const order = req.params.orderNumber;
  const id = parseInt(req.body && req.body.id);
  const qty = Number(req.body && req.body.qty);
  if (!id) return res.status(400).json({ ok: false, error: 'Pick the line the units are for.' });
  if (badQty(qty)) return res.status(400).json({ ok: false, error: `Quantity must be 1–${MAX_QTY}.` });
  const out = await withTx(async (db) => {
    const inv = await db.query('SELECT status, invoice_date FROM inv_invoices WHERE order_number=$1 FOR UPDATE', [order]);
    if (!inv.rows.length) return { status: 404, body: { ok: false, error: 'Invoice not found' } };
    if (inv.rows[0].status !== 'received') {
      return { status: 409, body: { ok: false, error: 'This invoice is not checked in yet. Type the count in the Received box instead.' } };
    }
    const ln = await db.query(`SELECT ii.id, ii.asin, ii.description, ii.qty_received, ii.qty_owed, ii.unit_cost,
        COALESCE((SELECT c.units FROM inv_cosmo_map c WHERE c.cosmo_num=ii.cosmo_num AND c.asin=ii.asin),1)::int AS units
      FROM inv_invoice_items ii WHERE ii.id=$1 AND ii.order_number=$2 FOR UPDATE OF ii`, [id, order]);
    const l = ln.rows[0];
    if (!l || !l.asin) return { status: 404, body: { ok: false, error: 'Line not found on this invoice.' } };
    if (!(l.qty_owed > 0)) return { status: 409, body: { ok: false, error: 'Nothing is owed on this line.' } };
    if (qty > l.qty_owed) {
      return { status: 409, body: { ok: false, error: `Only ${l.qty_owed} still owed on this line. Use Receiving for any extra units.` } };
    }
    // qty is in invoice units; the shelf gets the pieces (a 12-Count = 12 files)
    const u = Math.max(1, l.units || 1);
    await db.query('INSERT INTO inv_stock(asin, onhand) VALUES($2,$1) ON CONFLICT (asin) DO UPDATE SET onhand = inv_stock.onhand + $1', [qty * u, l.asin]);
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) SELECT $1,$2,name,$3,$4 FROM inv_products WHERE asin=$2',
      ['in', l.asin, qty * u, 'Late units, invoice ' + order + (u > 1 ? ` (${qty} × ${u})` : '')]);
    await db.query('UPDATE inv_invoice_items SET qty_received = qty_received + $1, qty_owed = qty_owed - $1 WHERE id=$2', [qty, id]);
    if (l.unit_cost != null) {
      await db.query(
        `INSERT INTO inv_cost_history(asin, order_number, invoice_date, unit_cost, qty) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT (order_number, asin) DO UPDATE SET qty = inv_cost_history.qty + $5`,
        [l.asin, order, inv.rows[0].invoice_date, Number(l.unit_cost) / u, qty * u]);
    }
    return { status: 200, body: { ok: true, added: qty * u, units: u, owed: l.qty_owed - qty, received: l.qty_received + qty } };
  });
  if (out.status === 200) {
    try { await recomputeCosts(); } catch (e) { console.error('[Costs] reblend failed (non-fatal):', e.message); }
  }
  res.status(out.status).json(out.body);
});

// Cosmoprof credited a shortage instead of sending it: stop showing it as
// owed. Moves no stock.
app.post('/api/invoices/:orderNumber/clear-owed', auth, async (req, res) => {
  const id = parseInt(req.body && req.body.id);
  if (!id) return res.status(400).json({ ok: false, error: 'Pick the line.' });
  const r = await pool.query(
    `UPDATE inv_invoice_items SET credited_qty = credited_qty + qty_owed, credited_at = now(), qty_owed = 0
     WHERE id=$1 AND order_number=$2 AND qty_owed > 0 RETURNING id`, [id, req.params.orderNumber]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: 'Nothing owed on that line.' });
  res.json({ ok: true });
});

// The suppliers invoices have come from (owner 11/23), for Order Check-In's
// picker. Cosmoprof is the default and isn't stored on its invoices.
app.get('/api/suppliers', auth, async (req, res) => {
  const { rows } = await pool.query("SELECT supplier, COUNT(*)::int AS n FROM inv_invoices WHERE supplier IS NOT NULL AND supplier <> '' GROUP BY supplier ORDER BY MAX(created_at) DESC");
  res.json({ ok: true, suppliers: rows.map(r => r.supplier) });
});

// Shortages tab: every line Cosmoprof still owes, plus what they credited,
// for following up on credits. Units only (no cost), so warehouse login.
app.get('/api/shortages', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ii.id, ii.order_number, i.invoice_date, i.completed_at, i.supplier, ii.cosmo_num, ii.description, ii.asin,
            p.name, ii.qty_ordered, ii.qty_expected, ii.qty_received, ii.qty_owed, ii.credited_qty, ii.credited_at
     FROM inv_invoice_items ii JOIN inv_invoices i ON i.order_number = ii.order_number
     LEFT JOIN inv_products p ON p.asin = ii.asin
     WHERE i.status = 'received' AND (ii.qty_owed > 0 OR ii.credited_qty > 0)
     ORDER BY i.completed_at DESC NULLS LAST, ii.order_number, ii.id`);
  res.json({ ok: true, rows });
});

// Upload an Amazon shipment plan file (TSV) to bulk-import FNSKUs
app.post('/api/import-fnskus', auth, upload.single('file'), async (req, res) => {
  let text;
  if (req.file) text = req.file.buffer.toString('utf-8');
  else if (req.body.text) text = req.body.text;
  else return res.status(400).json({ error: 'No file or text' });

  const lines = text.split(/\r?\n/);
  // find header row with Merchant SKU / ASIN / FNSKU columns
  let hdrIdx = -1, cols = [];
  for (let i=0;i<lines.length;i++){
    if (/Merchant SKU/i.test(lines[i]) && /FNSKU/i.test(lines[i])) { hdrIdx=i; cols=lines[i].split('\t').map(c=>c.trim()); break; }
  }
  if (hdrIdx === -1) return res.status(400).json({ error: 'Could not find FNSKU columns. Is this an Amazon shipment plan file?' });

  const skuIdx = cols.findIndex(c=>/Merchant SKU/i.test(c));
  const asinIdx = cols.findIndex(c=>/ASIN/i.test(c));
  const fnIdx = cols.findIndex(c=>/FNSKU/i.test(c));

  let matched = 0, unmatched = [];
  for (let i=hdrIdx+1;i<lines.length;i++){
    const c = lines[i].split('\t');
    if (c.length <= fnIdx) continue;
    const sku = (c[skuIdx]||'').trim();
    const asin = (c[asinIdx]||'').trim();
    const fnsku = (c[fnIdx]||'').trim();
    if (!fnsku) continue;
    // match by ASIN first, then SKU
    let r = await pool.query('UPDATE inv_products SET fnsku=$1 WHERE asin=$2 RETURNING asin', [fnsku, asin]);
    if (r.rowCount === 0 && sku) r = await pool.query('UPDATE inv_products SET fnsku=$1 WHERE sku=$2 RETURNING asin', [fnsku, sku]);
    if (r.rowCount > 0) matched++;
    else unmatched.push({ sku, asin, fnsku });
  }
  console.log(`[FNSKU Import] Matched ${matched}, unmatched ${unmatched.length}`);
  res.json({ ok: true, matched, unmatchedCount: unmatched.length, unmatched: unmatched.slice(0,20) });
});

// Sync FNSKUs from FBA inventory — matches by SKU first, then ASIN. Returns a report.
app.post('/api/sync-fnskus', auth, async (req, res) => {
  let fba;
  try { fba = await getFbaInventory(); }
  catch(err){ return res.status(400).json({ error: err.message }); }

  let matched = 0, unmatched = [];
  for (const sku in fba) {
    const f = fba[sku];
    if (!f.fnSku) continue;
    // try match by SKU first
    let r = await pool.query('UPDATE inv_products SET fnsku=$1 WHERE sku=$2 RETURNING asin', [f.fnSku, sku]);
    if (r.rowCount === 0 && f.asin) {
      // then by ASIN
      // Fallback by ASIN only fills a blank. An ASIN can have several SKUs;
      // overwriting here made the FNSKU flip on every sync and undid manual fixes.
      r = await pool.query("UPDATE inv_products SET fnsku=$1 WHERE asin=$2 AND (fnsku IS NULL OR fnsku='') RETURNING asin", [f.fnSku, f.asin]);
    }
    if (r.rowCount > 0) matched++;
    else unmatched.push({ sku, asin: f.asin, fnsku: f.fnSku });
  }
  try { await fillBlankSkus(fba); } catch (e) { console.error('[FBA] SKU fill failed:', e.message); }
  let listings = null;
  try { const lr = await checkFnskuListings(fba); listings = { switched: lr.autoSwitch.length, toPick: lr.conflicts.length }; }
  catch (e) { console.error('[FBA] listing check failed:', e.message); }
  console.log(`[FNSKU Sync] Matched ${matched}, unmatched ${unmatched.length}`);
  res.json({ ok: true, matched, unmatchedCount: unmatched.length, unmatched: unmatched.slice(0,30), listings });
});

// How many products have an FNSKU (diagnostic)
app.get('/api/fnsku-status', auth, async (req, res) => {
  const total = await pool.query('SELECT COUNT(*)::int AS n FROM inv_products');
  const withFn = await pool.query("SELECT COUNT(*)::int AS n FROM inv_products WHERE fnsku IS NOT NULL AND fnsku<>''");
  res.json({ total: total.rows[0].n, withFnsku: withFn.rows[0].n });
});

// Pull product images from Amazon (SP-API Catalog) for products missing them
app.post('/api/pull-images', auth, async (req, res) => {
  const onlyMissing = req.body.onlyMissing !== false; // default: only missing
  const q = onlyMissing
    ? "SELECT asin FROM inv_products WHERE (image IS NULL OR image='') AND asin IS NOT NULL"
    : "SELECT asin FROM inv_products WHERE asin IS NOT NULL";
  const prods = await pool.query(q);
  const asins = prods.rows.map(r => r.asin);
  if (!asins.length) return res.json({ ok: true, saved: 0, message: 'No products need images.' });

  let images;
  try { images = await getCatalogImages(asins); }
  catch(err){ return res.status(400).json({ error: err.message }); }

  let saved = 0;
  for (const asin in images) {
    try { const r = await pool.query('UPDATE inv_products SET image=$1 WHERE asin=$2', [images[asin], asin]); if(r.rowCount) saved++; } catch(e){}
  }
  console.log(`[Images] Pulled ${saved} of ${asins.length} from Amazon Catalog`);
  res.json({ ok: true, saved, requested: asins.length });
});

// Reconcile a shipment against its plan TSV: add ONLY the missing units (no double-deduct)
app.post('/api/reconcile-shipment', auth, upload.single('file'), async (req, res) => {
  let text = req.file ? req.file.buffer.toString('utf-8') : (req.body.text||'');
  const lines = text.split(/\r?\n/);
  let shipmentId = '';
  for (const l of lines.slice(0,8)) { const c=l.split('\t'); if(/^Shipment ID/i.test(c[0])) shipmentId=(c[1]||'').trim(); }
  let hdrIdx=-1, cols=[];
  for (let i=0;i<lines.length;i++){ if(/Merchant SKU/i.test(lines[i])&&/FNSKU/i.test(lines[i])){hdrIdx=i;cols=lines[i].split('\t').map(c=>c.trim());break;} }
  if(hdrIdx===-1||!shipmentId) return res.status(400).json({error:'Bad shipment plan file'});
  const asinIdx=cols.findIndex(c=>/^ASIN/i.test(c)), skuIdx=cols.findIndex(c=>/Merchant SKU/i.test(c)), fnIdx=cols.findIndex(c=>/FNSKU/i.test(c)), qtyIdx=cols.findIndex(c=>/Shipped/i.test(c));

  // Build EXPECTED component-level quantities from the plan (expanding duos)
  const expected = {}; // asin -> qty
  const preview = { isPreview: req.body.preview==='true'||req.body.preview===true };
  for (let i=hdrIdx+1;i<lines.length;i++){
    const c=lines[i].split('\t'); if(c.length<=qtyIdx) continue;
    const asin=(c[asinIdx]||'').trim(), sku=(c[skuIdx]||'').trim(), fnsku=(c[fnIdx]||'').trim();
    const qty=parseInt(c[qtyIdx])||0; if(qty<1) continue;
    const r=await pool.query('SELECT asin FROM inv_products WHERE UPPER(asin)=UPPER($1) OR UPPER(fnsku)=UPPER($2) OR UPPER(sku)=UPPER($3) LIMIT 1',[asin,fnsku,sku]);
    if(!r.rows.length) continue;
    const parts=await expandToComponents(r.rows[0].asin, qty);
    for(const p of parts) expected[p.asin]=(expected[p.asin]||0)+p.qty;
  }

  // Locked and all-or-nothing: two reconciles at once used to both see the
  // same gaps and apply them twice.
  const result = await withTx(async (db) => {
  if(!preview.isPreview) await lockShipment(db, shipmentId, '');
  // What's ALREADY recorded in this shipment
  const recorded={};
  const rec=await db.query('SELECT asin, SUM(qty) AS q FROM inv_shipment_items WHERE shipment_id=$1 GROUP BY asin',[shipmentId]);
  for(const r of rec.rows) recorded[r.asin]=parseInt(r.q);

  // The GAP = expected - recorded (only positive gaps need adding)
  const gaps=[];
  for(const asin in expected){
    const need=expected[asin]-(recorded[asin]||0);
    if(need>0){
      const nm=await db.query('SELECT name FROM inv_products WHERE asin=$1',[asin]);
      gaps.push({asin, name:nm.rows[0]?.name||asin, missing:need, expected:expected[asin], recorded:recorded[asin]||0});
    }
  }

  if(preview.isPreview){
    return {ok:true, preview:true, shipmentId, gaps};
  }

  // Apply the gaps: deduct from on-hand, add to shipment + transit
  let added=0;
  for(const g of gaps){
    await db.query('UPDATE inv_stock SET onhand=onhand-$1, transit=transit+$1 WHERE asin=$2',[g.missing,g.asin]);
    await db.query('INSERT INTO inv_shipment_items(shipment_id,asin,qty) VALUES($1,$2,$3)',[shipmentId,g.asin,g.missing]);
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',['out',g.asin,g.name,g.missing,'Reconcile '+shipmentId]);
    await db.query('UPDATE inv_prepped SET qty=GREATEST(0,qty-$1) WHERE asin=$2',[g.missing,g.asin]);
    added+=g.missing;
  }
  await db.query('DELETE FROM inv_prepped WHERE qty<=0');
  return {ok:true, shipmentId, gapsFixed:gaps.length, unitsAdded:added, gaps};
  });
  res.json(result);
});

// Full bundle dump — every bundle with its components (to spot bad mappings)
app.get('/api/all-bundles-detail', auth, async (req, res) => {
  const r = await pool.query(`
    SELECT b.bundle_asin, bp.name AS bundle_name,
           b.component_asin, cp.name AS comp_name
    FROM inv_bundles b
    JOIN inv_products bp ON bp.asin=b.bundle_asin
    JOIN inv_products cp ON cp.asin=b.component_asin
    ORDER BY bp.name, cp.name`);
  const map={};
  for(const x of r.rows){
    if(!map[x.bundle_asin]) map[x.bundle_asin]={bundle_asin:x.bundle_asin,bundle_name:x.bundle_name,components:[]};
    map[x.bundle_asin].components.push({asin:x.component_asin,name:x.comp_name});
  }
  res.json(Object.values(map));
});

// Diagnostic: check bundle definitions for specific ASINs
app.get('/api/check-bundles', auth, async (req, res) => {
  const asins = (req.query.asins||'').split(',').map(a=>a.trim()).filter(Boolean);
  const out = [];
  for (const a of asins) {
    const b = await pool.query('SELECT b.component_asin, p.name FROM inv_bundles b JOIN inv_products p ON p.asin=b.component_asin WHERE b.bundle_asin=$1', [a]);
    const prod = await pool.query('SELECT name FROM inv_products WHERE asin=$1', [a]);
    out.push({ asin:a, name:prod.rows[0]?.name||'(not in catalog)', isBundle:b.rows.length>0, components:b.rows.map(r=>r.name) });
  }
  res.json(out);
});

// Ship to FBA via Amazon shipment plan TSV upload — parses SKU/ASIN/FNSKU + Shipped qty
app.post('/api/ship-from-tsv', auth, upload.single('file'), async (req, res) => {
  let text;
  if (req.file) text = req.file.buffer.toString('utf-8');
  else if (req.body.text) text = req.body.text;
  else return res.status(400).json({ error: 'No file or text provided' });

  const lines = text.split(/\r?\n/);
  // pull shipment id + name from the header block
  let shipmentId = '', shipmentName = '';
  for (const l of lines.slice(0, 8)) {
    const c = l.split('\t');
    if (/^Shipment ID/i.test(c[0])) shipmentId = (c[1]||'').trim();
    if (/^Name/i.test(c[0])) shipmentName = (c[1]||'').trim();
  }
  // find the data header row (has Merchant SKU + FNSKU + Shipped)
  let hdrIdx = -1, cols = [];
  for (let i=0;i<lines.length;i++){
    if (/Merchant SKU/i.test(lines[i]) && /FNSKU/i.test(lines[i])) { hdrIdx=i; cols=lines[i].split('\t').map(c=>c.trim()); break; }
  }
  if (hdrIdx === -1) return res.status(400).json({ error: 'Not an Amazon shipment plan (no Merchant SKU/FNSKU header found).' });
  if (!shipmentId) return res.status(400).json({ error: 'No Shipment ID found in the file.' });

  const skuIdx = cols.findIndex(c=>/Merchant SKU/i.test(c));
  const asinIdx = cols.findIndex(c=>/^ASIN/i.test(c));
  const fnIdx = cols.findIndex(c=>/FNSKU/i.test(c));
  const qtyIdx = cols.findIndex(c=>/Shipped/i.test(c));
  if (qtyIdx === -1) return res.status(400).json({ error: 'No "Shipped" quantity column found.' });

  // build the item list
  const items = [];
  for (let i=hdrIdx+1;i<lines.length;i++){
    const c = lines[i].split('\t');
    if (c.length <= qtyIdx) continue;
    const asin = (c[asinIdx]||'').trim();
    const sku = (c[skuIdx]||'').trim();
    const fnsku = (c[fnIdx]||'').trim();
    const qty = parseInt(c[qtyIdx]) || 0;
    if (qty < 1) continue;
    items.push({ asin, sku, fnsku, qty });
  }
  if (!items.length) return res.status(400).json({ error: 'No line items with a shipped quantity.' });

  const isPreview = req.body.preview === 'true' || req.body.preview === true;

  const out = await withTx(async (db) => {
    let already = 0;
    if (isPreview) {
      const r = await db.query('SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_shipment_items WHERE shipment_id=$1', [shipmentId]);
      already = r.rows[0].n;
    } else {
      already = await lockShipment(db, shipmentId, shipmentName);
      if (already > 0) {
        return { status: 409, body: { ok: false, error: 'shipment_exists', shipmentId, units: already,
          message: `Shipment ${shipmentId} was already deducted (${already} units recorded). Uploading it again would deduct it twice. If lines are missing, use Reconcile instead — it only adds what's missing.` } };
      }
    }
    let done = 0; const notfound = [], expandedNote = [], previewLines = [];
    for (const it of items) {
      if (it.qty > MAX_QTY) return { status: 400, body: { ok: false, error: `${it.asin || it.sku}: quantity ${it.qty} is too large (max ${MAX_QTY}).` } };
      // match by ASIN, then FNSKU, then SKU
      const r = await db.query('SELECT asin, name FROM inv_products WHERE UPPER(asin)=UPPER($1) OR UPPER(fnsku)=UPPER($2) OR UPPER(sku)=UPPER($3) LIMIT 1', [it.asin, it.fnsku, it.sku]);
      if (!r.rows.length) { notfound.push(it.asin || it.sku || it.fnsku); continue; }
      const matchedAsin = r.rows[0].asin;
      const parts = await expandToComponents(matchedAsin, it.qty);
      // build preview line
      if (parts.length > 1 || parts[0].fromBundle) {
        previewLines.push(`${r.rows[0].name.slice(0,30)} (DUO ×${it.qty}) → ` + parts.map(p=>`${p.qty} ${p.name.slice(0,24)}`).join(' + '));
      } else {
        previewLines.push(`${r.rows[0].name.slice(0,40)} → deduct ${it.qty}`);
      }
      if (isPreview) { done++; continue; }  // preview: don't actually deduct
      for (const part of parts) {
        await db.query('UPDATE inv_stock SET onhand = onhand - $1, transit = transit + $1 WHERE asin=$2', [part.qty, part.asin]);
        await db.query('INSERT INTO inv_shipment_items(shipment_id, asin, qty, shipped_as) VALUES($1,$2,$3,$4)', [shipmentId, part.asin, part.qty, matchedAsin]);
        await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
          ['out', part.asin, part.name, part.qty, part.fromBundle ? ('Shipment '+shipmentId+' (duo)') : ('Shipment '+shipmentId)]);
      }
      await consumePrepped(db, matchedAsin, it.qty, parts);
      if (parts.length > 1 || parts[0].fromBundle) expandedNote.push(`${it.asin} → ${parts.length} singles`);
      done++;
    }
    if (isPreview) {
      return { status: 200, body: { ok: true, preview: true, shipmentId, shipmentName, done, notfound, previewLines,
        totalLines: items.length, alreadyRecorded: already } };
    }
    await db.query('DELETE FROM inv_prepped WHERE qty <= 0');
    return { status: 200, body: { ok: true, shipmentId, shipmentName, done, notfound, expanded: expandedNote, totalLines: items.length } };
  });
  res.status(out.status).json(out.body);
});

// PDF upload -> extract text -> process (multi-order)
// ============================================================
// PDF TEXT EXTRACTION (two readers, tried in order)
//   1. pdf-parse  — bundled, but ships a ~2018 pdf.js that rejects newer
//                   Cosmoprof PDFs (linearised + /Type/XRef + ObjStm).
//   2. pdfjs-dist — current pdf.js, loaded lazily. If the package is missing
//                   or throws, we fall through cleanly and report the failure.
// Never let reader #2 being absent break the endpoint.
// ============================================================
async function extractPdfText(buffer) {
  const tried = [];

  try {
    const data = await pdfParse(buffer);
    if (data && data.text && data.text.trim()) return { text: data.text, via: 'pdf-parse' };
    tried.push('pdf-parse: opened but produced no text');
  } catch (e) {
    tried.push('pdf-parse: ' + (e && e.message ? e.message : e));
  }

  try {
    const pdfjs = require('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      useSystemFonts: true
    }).promise;

    let out = '';
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      // Cosmoprof invoices are column-laid-out, so rebuild physical lines by
      // Y position and order each line left-to-right by X.
      const rows = new Map();
      for (const it of content.items) {
        if (!it.str) continue;
        const y = Math.round(it.transform[5]);
        if (!rows.has(y)) rows.set(y, []);
        rows.get(y).push({ x: it.transform[4], s: it.str });
      }
      for (const y of [...rows.keys()].sort((a, b) => b - a)) {
        const line = rows.get(y).sort((a, b) => a.x - b.x).map(t => t.s).join(' ').replace(/\s+/g, ' ').trim();
        if (line) out += line + '\n';
      }
      out += '\n';
    }
    if (out.trim()) return { text: out, via: 'pdfjs-dist' };
    tried.push('pdfjs-dist: opened but produced no text (likely a scan)');
  } catch (e) {
    tried.push('pdfjs-dist: ' + (e && e.message ? e.message : e));
  }

  return { text: '', via: null, tried };
}

// ---- Snap an invoice: paper slips from a photo or a scanned PDF ----
// Phone scans have no text, so the readers above find nothing. Claude reads
// the picture (lib/invoice-photo.js SCHEMA); the screen shows what was read
// and someone confirms before anything is saved. What was read (with prices)
// stays on the server under a one-time token: staff use this screen, and cost
// is owner-only, so the preview carries item numbers, names and quantities.
app.post('/api/invoices/read-photo', auth, upload.array('files', 8), async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) return res.status(400).json({ ok: false, error: 'Reading paper invoices needs ANTHROPIC_API_KEY in Railway (the same key as Ask Elevate). Until it is added, use the emailed PDF or the paste box.' });
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ ok: false, error: 'No file uploaded.' });
  const content = [];
  let total = 0;
  for (const f of files) {
    total += f.size;
    const data = f.buffer.toString('base64');
    if (f.mimetype === 'application/pdf') content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
    else if (/^image\/(jpeg|png|gif|webp)$/.test(f.mimetype)) {
      if (f.size > 5 * 1024 * 1024) return res.status(400).json({ ok: false, error: `${f.originalname} is over 5 MB. Take the photo again or send it as a PDF.` });
      content.push({ type: 'image', source: { type: 'base64', media_type: f.mimetype, data } });
    } else return res.status(400).json({ ok: false, error: `${f.originalname}: send a PDF or a JPG / PNG photo.` });
  }
  if (total > 24 * 1024 * 1024) return res.status(400).json({ ok: false, error: 'Those files are too big together. Send fewer at a time.' });
  // Cosmoprof (no supplier, or Cosmoprof) reads as before; any other supplier
  // reads with the general invoice / packing-slip schema, under its own key.
  const supplier = String((req.body && req.body.supplier) || '').trim().slice(0, 60), other = !!invoicePhoto.supplierKey(supplier);
  content.push({ type: 'text', text: other ? invoicePhoto.promptAny(supplier) : invoicePhoto.PROMPT });
  const Anthropic = require('@anthropic-ai/sdk');
  const client = Anthropic.default ? new Anthropic.default() : new Anthropic();
  const params = { model: 'claude-opus-5-5', max_tokens: 16000, messages: [{ role: 'user', content }],
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: other ? invoicePhoto.SCHEMA_ANY : invoicePhoto.SCHEMA } },
    betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
  // A refused key used to reach the screen as Anthropic's raw 401 JSON (owner 11/23, reading a Pro
  // Beauty Shops slip): say what it means and where to fix it, like Ask Elevate does.
  const keyRefused = e => e && (e.status === 401 || e.status === 403);
  const keyMsg = 'The invoice reader\'s Anthropic API key was refused. Make a new key at platform.claude.com (API keys) and set ANTHROPIC_API_KEY in Railway (Ask Elevate uses the same key).';
  let msg;
  try {
    try { msg = await client.beta.messages.create(params); }
    catch (e) {
      // the refusal fallback is a beta option: if the API refuses the option itself, ask without it
      if (!(e && e.status === 400 && /fallback/i.test(e.message || ''))) throw e;
      const { betas, fallbacks, ...plain } = params;
      msg = await client.messages.create(plain);
    }
  } catch (e) {
    if (keyRefused(e)) return res.status(400).json({ ok: false, error: keyMsg });
    if (e && (e.status === 429 || e.status === 529)) return res.status(503).json({ ok: false, error: 'The invoice reader is busy right now. Try again in a minute.' });
    throw e;
  }
  if (msg.stop_reason === 'refusal') return res.status(422).json({ ok: false, error: 'The invoice reader declined this file. Use the emailed PDF or type the lines.' });
  if (msg.stop_reason === 'max_tokens') return res.status(422).json({ ok: false, error: 'That was too much to read at once. Send fewer pages at a time.' });
  let data;
  try { data = JSON.parse(msg.content.filter(b => b.type === 'text').map(b => b.text).join('')); }
  catch (e) { return res.status(502).json({ ok: false, error: 'The invoice reader sent back something unreadable. Try again.' }); }
  // The order number typed in when the page didn't show one (owner 12/1: a
  // screenshot of an order page cut off above its "Order #60428" heading):
  // documents with no readable number take it, and the date if none was read.
  const typedNo = String((req.body && req.body.order_number) || '').replace(/^#/, '').trim().slice(0, 40);
  const typedDate = String((req.body && req.body.order_date) || '').trim().slice(0, 20);
  if (other && typedNo && data && Array.isArray(data.documents)) for (const d of data.documents) {
    if (String(d.document_number || '').replace(/\D/g, '').length < 3) d.document_number = typedNo;
    if (!String(d.date || '').trim() && typedDate) d.date = typedDate;
  }
  const r = other ? invoicePhoto.toInvoicesAny(data, supplier) : invoicePhoto.toInvoices(data);
  // nothing came out because the number was missing: the screen asks for it
  r.needNumber = other && !r.invoices.length && r.problems.some(p => /number couldn't be read/.test(p));
  // Each slip is one delivery, saved on its own (lib/invoice-parts.js): the
  // first under the invoice number, a later one as 262106088-2 …
  const slips = [];
  for (const inv of r.invoices) for (const k of inv.slips) {
    const items = (inv.bySlip && inv.bySlip[k]) || [];
    if (items.length) slips.push({ orderNumber: inv.orderNumber, date: inv.date, key: k.startsWith('noshp:') ? '' : k, items, supplier: other ? supplier : null });
  }
  const token = crypto.randomBytes(12).toString('hex');
  await pool.query("DELETE FROM inv_cache WHERE cache_key LIKE 'photoinv:%' AND updated_at < now() - interval '1 day'");
  await saveCache('photoinv:' + token, slips);
  // the preview: no prices; per slip, the invoice it becomes and each line with
  // the product it maps to. Slips planned earlier in this upload count, so two
  // new slips of one invoice show as #N and #N-2, as they will be saved.
  const out = [], partsBy = new Map();
  for (const inv of r.invoices) {
    if (!partsBy.has(inv.orderNumber)) partsBy.set(inv.orderNumber, await invoicePartsOf(pool, inv.orderNumber, false));
    const parts = partsBy.get(inv.orderNumber);
    const rows = [];
    for (const sl of slips.filter(x => x.orderNumber === inv.orderNumber)) {
      const sig = invoiceParts.lineSig(sl.items);
      const plan = invoiceParts.planInvoiceWrite({ base: inv.orderNumber, key: sl.key, sig, parts });
      let state = 'refused';
      if (plan.write) {
        state = plan.mode === 'replace' ? 'replace' : (plan.orderNumber === String(inv.orderNumber) ? 'new' : 'part');
        // read again with nothing changed: say so instead of offering to "replace" it
        if (plan.mode === 'replace' && (parts.find(p => p.order_number === plan.orderNumber) || {}).sig === sig) state = 'same';
        if (plan.mode === 'create') parts.push({ order_number: plan.orderNumber, status: 'pending', slips: sl.key ? [sl.key] : null, sig });
      }
      const lines = [];
      for (const it of sl.items) {
        let m = (await pool.query(`SELECT m.asin, p.name FROM inv_cosmo_map m LEFT JOIN inv_products p ON p.asin=m.asin WHERE m.cosmo_num=$1 LIMIT 1`, [it.cosmo_num])).rows[0];
        if (!m && it.upc) m = (await pool.query(`SELECT u.asin, p.name FROM inv_upcs u LEFT JOIN inv_products p ON p.asin=u.asin WHERE u.upc_norm=$1 LIMIT 1`, [normCode(it.upc)])).rows[0];
        lines.push({ cosmo_num: it.cosmo_num, description: it.description, qty: it.qty_shipped, asin: m ? m.asin : null, name: m ? m.name : null });
      }
      rows.push({ slip: sl.key, target: plan.orderNumber, state, note: plan.write ? '' : invoiceParts.refusalText(plan, inv.orderNumber, sl.key), lines });
    }
    out.push({ orderNumber: inv.orderNumber, date: inv.date, warnings: inv.warnings, slips: rows, supplier: other ? supplier : null, printedSupplier: inv.printedSupplier || null, backordered: inv.backordered || [] });
  }
  const u = msg.usage || {};
  res.json({ ok: true, token, invoices: out, problems: r.problems, supplier: other ? supplier : null, needNumber: !!r.needNumber });
  console.log(`[Photo invoice] read ${files.length} file(s): ${r.invoices.length} invoice(s), ${slips.length} slip(s), ${u.input_tokens || 0} in / ${u.output_tokens || 0} out tokens.`);
});
// Save what was read (after the screen showed it): each slip becomes its
// delivery's invoice (writeInvoiceLines decides which, and refuses a repeat).
app.post('/api/invoices/add-photo', auth, async (req, res) => {
  const token = String((req.body && req.body.token) || '');
  if (!/^[0-9a-f]{24}$/.test(token)) return res.status(400).json({ ok: false, error: 'Read the invoice again.' });
  // claimed by deleting it: a double tap finds nothing and adds nothing
  const c = (await pool.query('DELETE FROM inv_cache WHERE cache_key=$1 RETURNING data', ['photoinv:' + token])).rows[0];
  if (!c) return res.status(410).json({ ok: false, error: 'That reading has expired or was already added. Read the invoice again.' });
  const created = [], errors = [];
  for (const sl of c.data || []) {
    if (!sl || !Array.isArray(sl.items)) { errors.push('That reading is from an older version. Read the invoice again.'); break; }
    const w = await writeInvoiceLines(sl.orderNumber, sl.date, sl.items, { key: sl.key || '', seedUnitCost: true, supplier: sl.supplier || null });
    if (w.refused) { errors.push(w.refused); continue; }
    created.push({ orderNumber: w.orderNumber, base: sl.orderNumber, laterDelivery: w.orderNumber !== String(sl.orderNumber),
      items: sl.items.length, mapped: w.mapped, unmapped: w.unmapped.length });
  }
  res.json({ ok: true, created, errors });
});

app.post('/api/invoices/upload-pdf', auth, upload.single('pdf'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const extracted = await extractPdfText(req.file.buffer);
  const text = extracted.text;
  if (!text || !text.trim()) {
    console.error('[PDF] all readers failed:', (extracted.tried || []).join(' | '));
    return res.status(400).json({
      error: 'Neither PDF reader could get text out of this file. The invoice is probably fine — open it, select all the text (Ctrl+A), copy, and use the PASTE option instead.',
      pdfReaderFailed: true,
      tried: extracted.tried || []
    });
  }
  console.log(`[PDF] Text extracted via ${extracted.via} (${text.length} chars).`);
  // readAsPaper: the screen hands the file to the paper-invoice reader. Scanner
  // apps (Adobe Scan) put their own recognised text in the PDF, so a scan of a
  // printed slip HAS text, just not the emailed layout: the slip shows
  // "** Invoice ** 262123863", never "FOR ORDER NUMBER:", and long tables come
  // out one word per line (owner, 10/14: "Says no order number").
  if (!/FOR ORDER NUMBER:/i.test(text)) {
    return res.status(400).json({ error: 'No "FOR ORDER NUMBER:" found in PDF. It may be a different format — try the paste option.', readAsPaper: true });
  }
  const { created, errors } = await processInvoiceText(text);
  if (!created.length) return res.status(400).json({ error: 'Found order headers but no line items parsed. Try paste as backup.', errors, via: extracted.via, readAsPaper: true });
  res.json({ ok: true, created, errors, via: extracted.via });
});

// ============================================================
// DATA / DASHBOARD ENDPOINTS
// ============================================================

// Dashboard summary — everything at a glance (uses data we already have)
// ============================================================
// STOCK AUDIT
// inv_stock.onhand is a running balance. If it looks wrong, the answer is in
// the movements that produced it — most often the same invoice received twice.
// ============================================================
app.get('/api/stock-audit', ownerAuth, async (req, res) => {
  // every ASIN holding stock, with what the activity log says should be there
  const { rows } = await pool.query(`
    SELECT s.asin, p.name, COALESCE(s.onhand,0)::int AS onhand, COALESCE(s.transit,0)::int AS transit,
      COALESCE((SELECT SUM(CASE WHEN a.direction='in' THEN a.qty ELSE -a.qty END)
                FROM inv_activity a WHERE a.asin = s.asin),0)::int AS net_movement,
      COALESCE((SELECT SUM(a.qty) FROM inv_activity a WHERE a.asin=s.asin AND a.direction='in'),0)::int AS total_in,
      COALESCE((SELECT SUM(a.qty) FROM inv_activity a WHERE a.asin=s.asin AND a.direction='out'),0)::int AS total_out
    FROM inv_stock s LEFT JOIN inv_products p ON p.asin = s.asin
    WHERE COALESCE(s.onhand,0) <> 0 OR COALESCE(s.transit,0) <> 0
    ORDER BY COALESCE(s.onhand,0) DESC`);

  // the same invoice booked into stock more than once
  const dupes = await pool.query(`
    SELECT note, asin, COUNT(*)::int AS times, SUM(qty)::int AS units,
           MIN(ts) AS first_ts, MAX(ts) AS last_ts
    FROM inv_activity
    WHERE direction='in' AND note LIKE 'Received invoice %'
    GROUP BY note, asin HAVING COUNT(*) > 1
    ORDER BY SUM(qty) DESC`);

  // every receipt, newest first, so a repeat is easy to spot by eye
  const receipts = await pool.query(`
    SELECT note, COUNT(DISTINCT asin)::int AS skus, SUM(qty)::int AS units,
           MIN(ts) AS ts
    FROM inv_activity WHERE direction='in' AND note LIKE 'Received invoice %'
    GROUP BY note ORDER BY MIN(ts) DESC LIMIT 40`);

  // EVERY inbound movement, grouped by where it came from. Invoice check-ins are
  // only one source — manual receiving scans and hand edits also move stock, and
  // those are usually what an unexplained total turns out to be.
  const sources = await pool.query(`
    SELECT
      CASE
        WHEN note LIKE 'Received invoice %' THEN 'Invoice check-in'
        WHEN note IS NULL OR note = ''      THEN 'No note recorded'
        ELSE split_part(note, ' ', 1) || ' ' || COALESCE(split_part(note, ' ', 2), '')
      END AS source,
      COUNT(*)::int AS movements,
      SUM(qty)::int AS units,
      MIN(ts) AS first_ts, MAX(ts) AS last_ts
    FROM inv_activity WHERE direction='in'
    GROUP BY 1 ORDER BY SUM(qty) DESC`);

  // the raw inbound tail, so anything odd is visible directly
  const recentIn = await pool.query(`
    SELECT a.direction, a.asin, a.name, a.qty, a.note, a.ts
    FROM inv_activity a WHERE a.direction='in'
    ORDER BY a.ts DESC LIMIT 60`);

  const totalIn = await pool.query("SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_activity WHERE direction='in'");
  const totalOut = await pool.query("SELECT COALESCE(SUM(qty),0)::int AS n FROM inv_activity WHERE direction='out'");

  // stock rows with no matching product record
  const orphans = await pool.query(`
    SELECT s.asin, COALESCE(s.onhand,0)::int AS onhand FROM inv_stock s
    LEFT JOIN inv_products p ON p.asin=s.asin
    WHERE p.asin IS NULL AND COALESCE(s.onhand,0) <> 0`);

  // stock sitting on a BUNDLE asin — duos are meant to live as components only
  const bundleStock = await pool.query(`
    SELECT s.asin, p.name, COALESCE(s.onhand,0)::int AS onhand FROM inv_stock s
    LEFT JOIN inv_products p ON p.asin=s.asin
    WHERE COALESCE(s.onhand,0) > 0
      AND s.asin IN (SELECT DISTINCT bundle_asin FROM inv_bundles)`);

  const totals = rows.reduce((a, r) => {
    a.onhand += r.onhand; a.transit += r.transit; a.net += r.net_movement; return a;
  }, { onhand:0, transit:0, net:0 });

  res.json({
    rows: rows.map(r => ({ ...r, drift: r.onhand - r.net_movement })),
    totals,
    sources: sources.rows,
    recentIn: recentIn.rows,
    movementTotals: { in: totalIn.rows[0].n, out: totalOut.rows[0].n },
    duplicates: dupes.rows,
    receipts: receipts.rows,
    orphans: orphans.rows,
    bundleStock: bundleStock.rows
  });
});

// Premium dashboard (Admin → Dashboard → "New look", dash2.js): the history
// series its charts draw. Owner only — it carries sales and deposits. Every
// part is optional; a part that fails or has no data comes back empty and
// the card shows its empty state instead of breaking the page.
app.get('/api/dash2', ownerAuth, async (req, res) => {
  const out = { ok: true };
  const q = async (key, sql, map) => { try { out[key] = (await pool.query(sql)).rows.map(map || (r => r)); } catch (e) { out[key] = []; out[key + 'Error'] = e.message; } };
  await q('fbaDaily', `SELECT to_char(day,'YYYY-MM-DD') AS day, COALESCE(SUM(onhand),0)::int AS onhand, COALESCE(SUM(inbound),0)::int AS inbound
    FROM inv_fba_daily WHERE day >= CURRENT_DATE - 90 GROUP BY day ORDER BY day`);
  await q('flow', `WITH d AS (SELECT generate_series(CURRENT_DATE - 29, CURRENT_DATE, interval '1 day')::date AS day)
    SELECT to_char(d.day,'YYYY-MM-DD') AS day,
      COALESCE((SELECT SUM(qty) FROM inv_activity a WHERE a.direction='in' AND a.ts::date=d.day),0)::int AS received,
      COALESCE((SELECT SUM(units) FROM inv_prep_log p WHERE p.finished_at::date=d.day),0)::int AS prepped,
      COALESCE((SELECT SUM(qty) FROM inv_activity a WHERE a.direction='out' AND a.ts::date=d.day),0)::int AS shipped
    FROM d ORDER BY d.day`);
  await q('salesWeekly', `SELECT to_char(date_trunc('week', posted_date),'YYYY-MM-DD') AS week,
      COALESCE(SUM(quantity) FILTER (WHERE transaction_type='Order'),0)::int AS units,
      COALESCE(SUM(amount) FILTER (WHERE transaction_type='Order'),0)::float AS sales
    FROM inv_settlement_lines WHERE amount_type='ItemPrice' AND amount_description ILIKE '%principal%'
      AND posted_date >= date_trunc('week', CURRENT_DATE) - interval '11 weeks'
    GROUP BY 1 ORDER BY 1`);
  await q('deposits', `SELECT to_char(COALESCE(deposit_date, end_date),'YYYY-MM-DD') AS date, total_amount::float AS amount
    FROM inv_settlements WHERE total_amount IS NOT NULL ORDER BY COALESCE(deposit_date, end_date) DESC NULLS LAST LIMIT 12`,
    r => r);
  out.deposits = (out.deposits || []).reverse();
  await q('salesDaily', `SELECT to_char(day,'YYYY-MM-DD') AS day, units, sales::float AS sales, est::float AS est, orders
    FROM inv_sales_daily WHERE day >= make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int - 1, 1, 1) ORDER BY day`);
  // Refunds and Amazon fees by posted day, from settlements (they lag: the
  // dashboard compares only the days settled; settledThrough says how far).
  // Same split as the P&L: refunds = ItemPrice on refund lines (tax is
  // pass-through, left out); fees = ItemFees (referral, FBA, refund commission).
  await q('settleDaily', `SELECT to_char(posted_date,'YYYY-MM-DD') AS day,
      COALESCE(SUM(amount) FILTER (WHERE amount_type='ItemPrice' AND transaction_type ILIKE '%refund%' AND amount_description NOT ILIKE '%tax%'),0)::float AS refunds,
      COALESCE(SUM(amount) FILTER (WHERE amount_type='ItemFees'),0)::float AS fees
    FROM inv_settlement_lines WHERE posted_date >= make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int - 1, 1, 1)
    GROUP BY posted_date ORDER BY posted_date`);
  try { out.settledThrough = (await pool.query(`SELECT to_char(MAX(posted_date),'YYYY-MM-DD') AS d FROM inv_settlement_lines`)).rows[0].d; } catch (e) { out.settledThrough = null; }
  await q('returnsDaily', `SELECT to_char(day,'YYYY-MM-DD') AS day, SUM(qty)::int AS units FROM inv_returns
    WHERE day >= make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int - 1, 1, 1) GROUP BY day ORDER BY day`);
  await q('finDaily', `SELECT to_char(day,'YYYY-MM-DD') AS day, refunds::float AS refunds, refund_units, fees::float AS fees FROM inv_fin_daily
    WHERE day >= make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int - 1, 1, 1) ORDER BY day`);
  try { const fe = await pool.query("SELECT data FROM inv_cache WHERE cache_key='fin_events'"); out.finEvents = fe.rows.length ? fe.rows[0].data : null; } catch (e) { out.finEvents = null; }
  try { const rf = await pool.query("SELECT data FROM inv_cache WHERE cache_key='returns_from'"); out.returnsFrom = rf.rows.length ? rf.rows[0].data.from : null; } catch (e) { out.returnsFrom = null; }
  try { const t = await pool.query("SELECT data FROM inv_cache WHERE cache_key='sales_today'"); out.salesToday = t.rows.length ? t.rows[0].data : null; } catch (e) { out.salesToday = null; }
  out.salesJob = salesJob;
  // Top sellers: the last velocity pull (units over its window)
  try {
    const v = await pool.query("SELECT data, updated_at FROM inv_cache WHERE cache_key='velocity'");
    const d = v.rows.length ? v.rows[0].data : null;
    out.topSellers = d && Array.isArray(d.items) ? d.items.filter(x => x.sold > 0).slice(0, 8).map(x => ({ asin: x.asin, name: x.name, sold: x.sold })) : [];
    out.topSellersDays = d ? d.days : null; out.topSellersAt = v.rows.length ? v.rows[0].updated_at : null;
  } catch (e) { out.topSellers = []; }
  res.json(out);
});

app.get('/api/dashboard', auth, async (req, res) => {
  const stock = await pool.query('SELECT COALESCE(SUM(onhand),0)::int AS onhand, COALESCE(SUM(transit),0)::int AS transit FROM inv_stock');
  // committed totals so the dashboard matches the On Hand page's "Available"
  const preppedTot = await pool.query(`
    SELECT (
      COALESCE((SELECT SUM(pr.qty) FROM inv_prepped pr WHERE pr.asin NOT IN (SELECT bundle_asin FROM inv_bundles)),0)
      + COALESCE((SELECT SUM(pr.qty*b.qty) FROM inv_prepped pr JOIN inv_bundles b ON b.bundle_asin=pr.asin),0)
    )::int AS n`);
  // per-ASIN committed map so lists can show AVAILABLE consistently
  const committedMap = await pool.query(`
    SELECT p.asin,
      (
        COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=p.asin AND is_duo=false),0)
      + COALESCE((SELECT SUM(pp.qty*b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=p.asin),0)
      + COALESCE((SELECT qty FROM inv_prepped WHERE asin=p.asin),0)
      + COALESCE((SELECT SUM(pr.qty*bc.qty) FROM inv_prepped pr JOIN inv_bundles bc ON bc.bundle_asin=pr.asin WHERE bc.component_asin=p.asin),0)
      )::int AS committed
    FROM inv_products p`);
  const committedByAsin = {}; for (const r of committedMap.rows) committedByAsin[r.asin] = r.committed;
  // total units in PENDING PREP work orders (component-level: singles + duo components)
  const pendingPrep = await pool.query(`
    SELECT (
      COALESCE((SELECT SUM(pp.qty) FROM inv_pending_prep pp WHERE pp.is_duo = false),0)
      + COALESCE((SELECT SUM(pp.qty * b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin),0)
    )::int AS n`);
  const skus = await pool.query('SELECT COUNT(*)::int AS n FROM inv_products');
  const lowStock = await pool.query('SELECT COUNT(*)::int AS n FROM inv_stock WHERE onhand > 0 AND onhand <= 20');
  const outStock = await pool.query('SELECT COUNT(*)::int AS n FROM inv_stock WHERE onhand <= 0');
  const pendingInv = await pool.query("SELECT COUNT(*)::int AS n FROM inv_invoices WHERE status='pending'");
  const pendingUnits = await pool.query("SELECT COALESCE(SUM(ii.qty_expected),0)::int AS n FROM inv_invoice_items ii JOIN inv_invoices i ON i.order_number=ii.order_number WHERE i.status='pending'");
  const openShip = await pool.query("SELECT COUNT(*)::int AS n FROM inv_shipments WHERE status='in_transit'");
  const todayAct = await pool.query("SELECT COUNT(*)::int AS n FROM inv_activity WHERE (ts AT TIME ZONE 'America/Phoenix')::date = (now() AT TIME ZONE 'America/Phoenix')::date");
  // recent activity
  const recent = await pool.query('SELECT direction, name, qty, ts FROM inv_activity ORDER BY ts DESC LIMIT 8');
  // top on-hand
  const topStockRaw = await pool.query('SELECT p.asin, p.name, s.onhand FROM inv_stock s JOIN inv_products p ON p.asin=s.asin WHERE s.onhand>0');
  const topStock = { rows: topStockRaw.rows
      .map(r => ({ ...r, onhand: Math.max(0, r.onhand - (committedByAsin[r.asin]||0)) }))
      .filter(r => r.onhand > 0)
      .sort((a,b)=> b.onhand - a.onhand).slice(0,10) };
  // low stock list
  const lowListRaw = await pool.query('SELECT p.asin, p.name, s.onhand FROM inv_stock s JOIN inv_products p ON p.asin=s.asin');
  const lowList = { rows: lowListRaw.rows
      .map(r => ({ ...r, onhand: Math.max(0, r.onhand - (committedByAsin[r.asin]||0)) }))
      .filter(r => r.onhand > 0 && r.onhand <= 20)
      .sort((a,b)=> a.onhand - b.onhand).slice(0,10) };
  // Under-stocked ranked by recent sales (from cached velocity + retail price if available)
  let underStocked = [];
  try {
    const velCache = await pool.query("SELECT data FROM inv_cache WHERE cache_key='velocity'");
    const valCache = await pool.query("SELECT data FROM inv_cache WHERE cache_key='inventory_value'");
    const priceByAsin = {};
    if (valCache.rows.length) for (const x of (valCache.rows[0].data||[])) if (x.amazon_price) priceByAsin[x.asin] = x.amazon_price;
    if (velCache.rows.length) {
      const items = velCache.rows[0].data?.items || [];
      // map sku->sold, then join to products for asin/onhand
      const bySku = {}; for (const it of items) bySku[it.sku] = it;
      const prods = await pool.query('SELECT p.asin, p.sku, p.name, s.onhand FROM inv_products p JOIN inv_stock s ON s.asin=p.asin');
      const rows = [];
      for (const p of prods.rows) {
        const v = bySku[p.sku];
        const sold = v ? v.sold : 0;
        if (sold <= 0) continue;              // only items actually selling
        if (p.onhand > 100) continue;          // only low/under stocked (threshold 100)
        const price = priceByAsin[p.asin] || 0;
        const revenue = sold * price;          // recent revenue (sold units × price)
        rows.push({ asin: p.asin, name: p.name, onhand: p.onhand, sold, price, revenue });
      }
      // rank by revenue (falls back to units sold when no price)
      rows.sort((a,b) => (b.revenue - a.revenue) || (b.sold - a.sold));
      underStocked = rows.slice(0, 10);
    }
  } catch(e) {}

  // Retail value: use CURRENT on-hand quantities × last-known Amazon prices.
  // (Quantities are always live; only the prices come from the cached pull.)
  let retailValue = null, retailAsOf = null, retailPricedCount = 0, retailTotalCount = 0;
  try {
    const rv = await pool.query("SELECT data, updated_at FROM inv_cache WHERE cache_key='inventory_value'");
    if (rv.rows.length) {
      const priceByAsin = {};
      for (const x of (rv.rows[0].data || [])) {
        if (x.amazon_price) priceByAsin[x.asin] = parseFloat(x.amazon_price);
      }
      const live = await pool.query('SELECT asin, onhand FROM inv_stock WHERE onhand > 0');
      retailTotalCount = live.rows.length;
      let v = 0;
      for (const r of live.rows) {
        const p = priceByAsin[r.asin];
        if (p) { v += p * r.onhand; retailPricedCount++; }
      }
      retailValue = Math.round(v);
      retailAsOf = rv.rows[0].updated_at;   // when the PRICES were pulled
    }
  } catch(e) { console.error('retail value calc failed:', e.message); }
  const totalOnhand = stock.rows[0].onhand;
  const totalPendingPrep = pendingPrep.rows[0].n;
  const totalPrepped = preppedTot.rows[0].n;
  const totalAvailable = Math.max(0, totalOnhand - totalPendingPrep - totalPrepped);
  res.json({
    onhand: totalAvailable,            // "Units On Hand" card now = AVAILABLE (matches On Hand page)
    totalOnhand, totalPendingPrep, totalPrepped, totalAvailable,
    transit: stock.rows[0].transit,
    skus: skus.rows[0].n, lowStock: lowStock.rows[0].n, outStock: outStock.rows[0].n,
    pendingInvoices: pendingInv.rows[0].n, pendingUnits: pendingUnits.rows[0].n, pendingPrep: pendingPrep.rows[0].n, openShipments: openShip.rows[0].n, todayActivity: todayAct.rows[0].n,
    recent: recent.rows, topStock: topStock.rows, lowList: lowList.rows, underStocked,
    retailValue, retailAsOf, retailPricedCount, retailTotalCount,
    mfnOpportunities: await (async()=>{
      try {
        const c = await pool.query("SELECT data, updated_at FROM inv_cache WHERE cache_key='mfn_opportunities'");
        if (!c.rows.length) return { items: [], updatedAt: null };
        return { items: (c.rows[0].data||[]).slice(0,15), updatedAt: c.rows[0].updated_at, total: (c.rows[0].data||[]).length };
      } catch(e) { return { items: [], updatedAt: null }; }
    })()
  });
});

// Receiving history — filterable by date range. Amount received + spent.
app.get('/api/receiving-history', auth, async (req, res) => {
  const from = req.query.from || '2000-01-01';
  const to = req.query.to || '2999-12-31';
  // completed invoices in range
  const invs = await pool.query(
    `SELECT order_number, invoice_date, completed_at,
       (SELECT COALESCE(SUM(qty_received),0)::int FROM inv_invoice_items WHERE order_number=i.order_number) AS units
     FROM inv_invoices i WHERE status='received' AND completed_at::date BETWEEN $1 AND $2
     ORDER BY completed_at DESC`, [from, to]);
  // total units received in range (from activity 'in')
  const totalIn = await pool.query(
    "SELECT COALESCE(SUM(qty),0)::int AS units, COUNT(*)::int AS events FROM inv_activity WHERE direction='in' AND ts::date BETWEEN $1 AND $2", [from, to]);
  res.json({ invoices: invs.rows, totalUnits: totalIn.rows[0].units, events: totalIn.rows[0].events });
});

// Discrepancy tab — FBA (Amazon) shipment discrepancies only
app.get('/api/fba-discrepancies', auth, async (req, res) => {
  const ships = await pool.query(
    `SELECT s.shipment_id, s.shipment_name, s.received_at,
       ii.asin, p.name, ii.qty AS sent, ii.qty_received AS received
     FROM inv_shipments s JOIN inv_shipment_items ii ON ii.shipment_id=s.shipment_id
     JOIN inv_products p ON p.asin=ii.asin
     WHERE s.has_discrepancy=true AND ii.qty_received IS NOT NULL AND ii.qty_received < ii.qty
     ORDER BY s.received_at DESC`);
  res.json(ships.rows);
});

// Generic cache get/set (so loaded data survives page refresh)
// Saved data by key. Staff screens only read 'fba_inventory' (units); every
// other key (velocity = our sales, inventory_value, market data, restock
// priority…) is owner data and needs the owner password. This route used to
// hand any key to the warehouse login.
const STAFF_CACHE_KEYS = new Set(['fba_inventory']);
app.get('/api/cache/:key', auth, (req, res, next) => STAFF_CACHE_KEYS.has(req.params.key) ? next() : ownerAuth(req, res, next), async (req, res) => {
  const r = await pool.query('SELECT data, updated_at FROM inv_cache WHERE cache_key=$1', [req.params.key]);
  if (!r.rows.length) return res.json({ cached: false });
  res.json({ cached: true, data: r.rows[0].data, updated_at: r.rows[0].updated_at });
});
async function saveCache(key, data) {
  await pool.query('INSERT INTO inv_cache(cache_key, data, updated_at) VALUES($1,$2,now()) ON CONFLICT (cache_key) DO UPDATE SET data=$2, updated_at=now()', [key, JSON.stringify(data)]);
}

// Our Amazon seller id, so Keepa's per-seller Buy Box % can be read as OUR
// share of each listing (lib/demand.js). SELLER_ID wins if set; otherwise
// it's learned once from Amazon's offers API (our offer is flagged MyOffer)
// on a few listings we have stock at, and cached.
async function ourSellerId() {
  if (process.env.SELLER_ID) return process.env.SELLER_ID.trim();
  const c = await pool.query("SELECT data FROM inv_cache WHERE cache_key='our_seller_id'");
  const hit = c.rows.length ? c.rows[0].data : null;
  if (hit && hit.id) return hit.id;
  // A failed lookup costs ~7s of offer calls; don't repeat it on every load.
  if (hit && hit.triedAt && Date.now() - new Date(hit.triedAt).getTime() < 6 * 3600 * 1000) return null;
  const f = await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_inventory'");
  const asins = ((f.rows[0] && f.rows[0].data) || [])
    .filter(x => (x.fba_fulfillable || 0) > 0).sort((a, b) => (b.fba_fulfillable || 0) - (a.fba_fulfillable || 0))
    .slice(0, 3).map(x => x.asin);
  if (!asins.length) return null;
  const offers = await getLiveOffers(asins);
  const id = Object.values(offers).map(o => o && o.mySellerId).find(Boolean) || null;
  await saveCache('our_seller_id', id ? { id, foundAt: new Date().toISOString() } : { id: null, triedAt: new Date().toISOString() });
  if (!id) console.log('[Market] could not find our seller id in offers for', asins.join(','), Object.values(offers).map(o => o.error).filter(Boolean).join('; '));
  return id;
}

// ---- OWNER-ONLY endpoints ----

// PRODUCTS TO ADD — driven by LIVE KEEPA data (refreshes with Market Data).
// SmartScout units layered on where available for extra precision.
app.get('/api/products-to-add', ownerAuth, async (req, res) => {
  // primary source: cached Keepa market data (all tracked ASINs)
  const mktC = await pool.query("SELECT data FROM inv_cache WHERE cache_key='market_data'");
  const market = mktC.rows.length ? (mktC.rows[0].data||[]) : [];
  if (!market.length) return res.status(400).json({ error: 'No Keepa market data yet — refresh Market Data first.' });

  // our full stock picture per ASIN (available / committed / transit / FBA)
  const stockRows = await pool.query(`
    SELECT p.asin, p.hazmat, p.hazmat_source, COALESCE(s.onhand,0) AS onhand, COALESCE(s.transit,0) AS transit,
      (
        COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=p.asin AND is_duo=false),0)
        + COALESCE((SELECT SUM(pp.qty*b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=p.asin),0)
      )::int AS pending_prep,
      (
        COALESCE((SELECT qty FROM inv_prepped WHERE asin=p.asin),0)
        + COALESCE((SELECT SUM(pr.qty*bc.qty) FROM inv_prepped pr JOIN inv_bundles bc ON bc.bundle_asin=pr.asin WHERE bc.component_asin=p.asin),0)
      )::int AS prepped
    FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin`);
  const stockByAsin = {}; for (const r of stockRows.rows) stockByAsin[r.asin] = r;
  // Hazmat for EVERY tracked ASIN, carried or not.
  const hazByAsin = {};
  try {
    const hz = await pool.query('SELECT asin, hazmat, source FROM inv_hazmat');
    for (const r of hz.rows) hazByAsin[r.asin] = r;
  } catch (e) {}
  const carried = new Set(stockRows.rows.map(r=>r.asin));
  // FBA quantities from the last FBA pull
  let fbaByAsin = {};
  let transitViaDuoByAsin = {};
  try {
    const fc = await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_inventory'");
    if (fc.rows.length) for (const f of (fc.rows[0].data||[])) {
      // effective = own units + bottles sitting inside duos at Amazon
      fbaByAsin[f.asin] = (f.fba_effective != null ? f.fba_effective : (f.fba_total||0));
      transitViaDuoByAsin[f.asin] = f.transit_via_duo || 0;
    }
  } catch(e) {}

  // optional SmartScout enrichment (units/revenue where we have it)
  let ssByAsin = {};
  try {
    const ss = JSON.parse(fs.readFileSync(path.join(__dirname, 'smartscout_products.json'), 'utf8'));
    for (const p of ss) ssByAsin[p.asin] = p;
  } catch(e) { /* optional */ }

  // Uploaded SmartScout (Admin → Smart Scout): listing units, the pie and the
  // sellers' average, for the realistic figure (sellerAvgRate, owner's rule).
  let ssBrand = {}, peers = [], sellerFiles = [];
  try { ssBrand = await ssBrandRows(); sellerFiles = await ssSellerFiles(); peers = sellerFiles.filter(sl => !sl.isUs); }
  catch (e) { console.error('[ToAdd] SmartScout uploads unavailable:', e.message); }

  const out = market.map(m => {
    const ss = ssByAsin[m.asin] || {};
    const st = stockByAsin[m.asin] || {};
    const up = ssBrand[m.asin], isCarried = carried.has(m.asin);
    const pie = up ? ssListing(up, m, sellerFiles, isCarried) : null;
    // What competitors sell on it now: every seller file (ours included), only
    // sellers that actually sell it (sellerAverage, owner's rule). The screen
    // works out our units as the pie × our share % (owner's rule, 25% default).
    const pv = sellerFiles.filter(sl => sl.by[m.asin]).map(sl => ({ abbr: sl.abbr, u: smartscout.sellerUnitsOn(up ? up.units : null, sl.by[m.asin]) })).filter(x => x.u != null && isFinite(x.u) && x.u > 0);
    const sa = sellerAverage(pv.map(x => x.u));
    return {
      asin: m.asin,
      title: m.name || ss.title || m.asin,
      brand: ss.brand || '',
      salesRank: m.salesRank,               // Keepa — available for all
      keepaMonthly: m.monthlySold || null,  // Keepa units where available
      ssUnits: (up && up.units) || ss.units || null,   // SmartScout units (uploaded first)
      // The pie: the listing's monthly units minus Amazon's share (SmartScout).
      pie: pie ? pie.pie : null,
      sellerAvg: sa.avg, sellerN: sa.n, sellerAbbrs: pv.map(x => x.abbr),
      ssRevenue: ss.revenue || null,
      sellers: m.offerCount,
      pickPackFee: m.pickPackFee,
      referralPct: m.referralPct,
      amazonHasBuyBox: m.amazonHasBuyBox,
      amazonOOS: m.amazonOOS,
      buyBoxPrice: m.buyBoxPrice,
      carried: carried.has(m.asin),
      hazmat: hazByAsin[m.asin] ? hazByAsin[m.asin].hazmat
              : ((st.hazmat === true || st.hazmat === false) ? st.hazmat : null),
      hazmatSource: hazByAsin[m.asin] ? hazByAsin[m.asin].source : (st.hazmat_source || null),
      available: st.onhand ? Math.max(0, st.onhand - (st.pending_prep||0) - (st.prepped||0)) : 0,
      pendingPrep: st.pending_prep||0,
      prepped: st.prepped||0,
      transit: (st.transit||0) + (transitViaDuoByAsin[m.asin]||0),
      fba: fbaByAsin[m.asin]||0,
    };
  });
  // default sort: not-carried first, then best sales rank (lowest = sells most)
  out.sort((a,b)=>{
    if((a.carried?1:0)!==(b.carried?1:0)) return (a.carried?1:0)-(b.carried?1:0);
    const ar=a.salesRank==null?1e12:a.salesRank, br=b.salesRank==null?1e12:b.salesRank;
    return ar-br;
  });
  res.json(out);
});

// Products to Add: ASINs the owner hid (crossed out, left out of the totals;
// unhiding brings them back). Owner-only, like the screen.
// ---------- BRAND FINDER (owner 11/8) ----------
// Price List Check (owner 11/20: an Ardell volume price list, "are you able to
// use our brand finder to find some opportunity for us here after amazon
// fees"). Admin → Planning. A distributor's price list (Excel or CSV) is read
// (lib/price-list.js: its UPCs and every cost column), each UPC is matched to
// its Amazon listings (Catalog Items search by UPC, no tokens), the listings
// are read from Keepa as Brand Finder reads them (price, referral %, FBA fee,
// monthly sales, sellers; about 1 token each) and every row gets profit per
// unit after Amazon's fees for each cost column. One saved run (inv_cache
// 'price_check'); costs and margins, so owner only.
const priceList = require('./lib/price-list');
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
const brandFinder = require('./lib/brand-finder');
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
app.get('/api/products-to-add/hidden', ownerAuth, async (req, res) => {
  const r = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='toadd_hidden'")).rows[0];
  res.json({ ok: true, asins: (r && r.data && r.data.asins) || [] });
});
app.post('/api/products-to-add/hidden', ownerAuth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(asin)) return res.status(400).json({ ok: false, error: 'bad ASIN' });
  const r = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='toadd_hidden'")).rows[0];
  const set = new Set((r && r.data && r.data.asins) || []);
  if (req.body.hidden) set.add(asin); else set.delete(asin);
  await saveCache('toadd_hidden', { asins: [...set].slice(0, 5000) });
  res.json({ ok: true, asins: [...set] });
});

// RESTOCK PRIORITY — combines Keepa market data + velocity + FBA + on-hand
// into a ranked "what to reorder" list.
app.get('/api/restock-priority', ownerAuth, async (req, res) => {
  // pull cached data sets
  const mktC = await pool.query("SELECT data FROM inv_cache WHERE cache_key='market_data'");
  const velC = await pool.query("SELECT data FROM inv_cache WHERE cache_key='velocity'");
  const fbaC = await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_inventory'");

  const market = mktC.rows.length ? (mktC.rows[0].data||[]) : [];
  const velItems = velC.rows.length ? (velC.rows[0].data?.items||[]) : [];
  const velDays = velC.rows.length ? (velC.rows[0].data?.days||30) : 30;
  const fba = fbaC.rows.length ? (fbaC.rows[0].data||[]) : [];
  // freshness timestamps
  const freshness = {};
  const mktT = await pool.query("SELECT updated_at FROM inv_cache WHERE cache_key='market_data'");
  const velT = await pool.query("SELECT updated_at FROM inv_cache WHERE cache_key='velocity'");
  const fbaT = await pool.query("SELECT updated_at FROM inv_cache WHERE cache_key='fba_inventory'");
  freshness.market = mktT.rows[0]?.updated_at || null;
  freshness.velocity = velT.rows[0]?.updated_at || null;
  freshness.fba = fbaT.rows[0]?.updated_at || null;
  freshness.velocityCount = velItems.length;
  freshness.fbaCount = fba.length;
  freshness.marketCount = market.length;

  // index by asin
  const mByAsin = {}; for (const m of market) mByAsin[m.asin] = m;
  const fbaByAsin = {}; const fbaBySku = {};
  for (const f of fba) {
    if (f.asin) fbaByAsin[f.asin] = f;
    if (f.sku) fbaBySku[f.sku] = f;
  }

  // velocity is keyed by SKU — map sku->sold, and we need sku->asin from products
  // include prepped-committed quantity per component (singles + duo components)
  const prodsRaw = await pool.query(`
    SELECT p.asin, p.sku, p.name, COALESCE(s.onhand,0) AS onhand, COALESCE(s.transit,0) AS transit,
      (
        COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=p.asin AND is_duo=false),0)
        + COALESCE((SELECT SUM(pp.qty*b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=p.asin),0)
      )::int AS pending_prep
    FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin`);
  // dedupe by ASIN — keep the row with the most on-hand (avoids duplicate-ASIN match misses)
  const _seenAsin = {};
  for (const r of prodsRaw.rows) {
    if (!_seenAsin[r.asin] || (r.onhand||0) > (_seenAsin[r.asin].onhand||0)) _seenAsin[r.asin] = r;
  }
  const prods = { rows: Object.values(_seenAsin) };
  // prepped computed separately (safe — never blocks the core plan)
  const preppedByAsin = {};
  try {
    const pr = await pool.query('SELECT asin, qty FROM inv_prepped WHERE qty > 0');
    for (const r of pr.rows) preppedByAsin[r.asin] = (preppedByAsin[r.asin]||0) + r.qty;
    const bd = await pool.query('SELECT b.component_asin AS asin, SUM(p2.qty * b.qty) AS q FROM inv_prepped p2 JOIN inv_bundles b ON b.bundle_asin=p2.asin GROUP BY b.component_asin');
    for (const r of bd.rows) preppedByAsin[r.asin] = (preppedByAsin[r.asin]||0) + parseInt(r.q);
  } catch(e) { /* prepped optional — never break the plan */ }
  const velBySku = {}; const velByAsin = {};
  for (const v of velItems) {
    if (v.sku) { velBySku[v.sku] = v; velBySku[String(v.sku).trim().toUpperCase()] = v; }
    if (v.asin) velByAsin[v.asin] = v;
  }

  const bundleSet = new Set((await pool.query('SELECT DISTINCT bundle_asin FROM inv_bundles')).rows.map(r => r.bundle_asin));
  const rows = [];
  for (const p of prods.rows) {
    const m = mByAsin[p.asin] || {};
    const v = velByAsin[p.asin] || velBySku[p.sku] || velBySku[String(p.sku||'').trim().toUpperCase()] || {};
    const f = fbaByAsin[p.asin] || fbaBySku[p.sku] || {};

    const onhand = p.onhand || 0;
    // include component bottles riding inside duos, both at FBA and in transit
    const transit = (p.transit || 0) + (f.transit_via_duo || 0);
    const fbaTotal = (f.fba_effective != null ? f.fba_effective : (f.fba_total || 0));
    const fbaFulfillable = f.fba_fulfillable || 0;
    const fbaInbound = f.fba_inbound || 0;

    // ===== DEMAND DRIVER: Keepa market demand (NOT our stockout-suppressed sales) =====
    const ourSoldPerDay = v.perDay || 0;                     // our actual sales (info only — skewed by stockouts)
    const keepaMonthly = m.monthlySold || 0;                 // Keepa "bought past month" = TRUE market demand
    // Amazon buy-box discount: if Amazon holds the buy box, third-party sellers (you) capture less.
    // amazonHasBuyBox is a current snapshot; treat it as ~capturing 50% less when Amazon holds it.
    const amazonFactor = m.amazonHasBuyBox ? 0.5 : 1.0;
    // market demand per day you can realistically capture
    const marketDemandPerDay = (keepaMonthly / 30) * amazonFactor;
    // Use market demand as the primary driver; fall back to our sales only if Keepa has no data
    const demandPerDay = marketDemandPerDay > 0 ? marketDemandPerDay : ourSoldPerDay;

    const effectiveFba = fbaTotal;
    const daysAtFba = demandPerDay > 0 ? Math.round(effectiveFba / demandPerDay) : null;

    // opportunity from Keepa market data
    const salesRank = m.salesRank != null ? m.salesRank : null;
    const amazonOOS = m.amazonOOS;
    const sellers = m.offerCount;

    // ---- RESTOCK SCORE ----
    // Higher = more urgent/valuable to send more to FBA.
    let score = 0;
    // urgency: running low at FBA (using effective/total stock incl. inbound)
    if (daysAtFba != null) {
      if (daysAtFba <= 7) score += 40;
      else if (daysAtFba <= 14) score += 25;
      else if (daysAtFba <= 30) score += 10;
    } else if (effectiveFba === 0 && demandPerDay > 0) {
      score += 45; // market demand exists but nothing at FBA = urgent
    }
    // demand: market wants it
    if (demandPerDay >= 10) score += 20;
    else if (demandPerDay >= 3) score += 10;
    else if (demandPerDay > 0) score += 5;
    // market strength (good sales rank)
    if (salesRank != null) {
      if (salesRank < 5000) score += 15;
      else if (salesRank < 30000) score += 8;
      else if (salesRank < 100000) score += 3;
    }
    // opportunity: Amazon weak
    if (amazonOOS != null && amazonOOS > 20) score += 8;
    // opportunity: low competition
    if (sellers != null && sellers <= 3) score += 6;
    // you have warehouse stock to send (can act now)
    const canSendNow = (onhand - (p.pending_prep||0) - (preppedByAsin[p.asin]||0)) > 0;
    if (canSendNow) score += 5;

    const prepped = preppedByAsin[p.asin] || 0;
    const pendingPrep = p.pending_prep || 0;
    // FREE STOCK: on-hand minus everything already committed to a work order or
    // already boxed. Sending a number you cannot physically pick is worse than
    // sending none, so this — not raw on-hand — caps the suggestion.
    const available = Math.max(0, onhand - pendingPrep - prepped);
    // Coverage already heading to FBA. Pending-prep is deliberately EXCLUDED:
    // it has not been prepped, boxed or shipped, so it is not coverage yet.
    const coverage = fbaTotal + transit + prepped;
    const coverageDays = demandPerDay > 0 ? coverage / demandPerDay : null;
    let suggestedSend = null;
    if (demandPerDay > 0) {
      const TARGET_DAYS = 60;
      const target = Math.ceil(demandPerDay * TARGET_DAYS);
      const gap = target - coverage;
      suggestedSend = Math.max(0, Math.min(gap, available));
    }

    // only include items with some signal (selling OR ranked OR we hold stock)
    const canSend = available > 0;
    if (demandPerDay > 0 || salesRank != null || onhand > 0) {
      rows.push({
        asin: p.asin, sku: p.sku || null, isBundle: bundleSet.has(p.asin), name: p.name || m.title, onhand, transit, prepped, pendingPrep, available,
        fbaFulfillable: fbaTotal, fbaInbound,
        soldPerDay: Math.round(demandPerDay*10)/10,   // MARKET demand/day (the driver)
        ourSoldPerDay: Math.round(ourSoldPerDay*10)/10, // our actual (reference)
        keepaMonthly, amazonHasBuyBox: m.amazonHasBuyBox,
        daysAtFba, salesRank, amazonOOS, sellers, score, suggestedSend, canSendNow
      });
    }
  }
  // diagnostics: how many products actually matched velocity & fba
  freshness.matchedVelocity = rows.filter(r=>r.soldPerDay>0).length; // now = market demand>0
  freshness.dedupedProductCount = prods.rows.length;
  // how many velocity SOURCE items have perDay>0 (before any matching)?
  freshness.velSourceWithPerDay = velItems.filter(v=>(v.perDay||0)>0).length;
  // velocity items with perDay>0 whose asin is NOT among matched rows
  const matchedAsins = new Set(rows.filter(r=>r.soldPerDay>0).map(r=>r.asin));
  freshness.velMissedSample = velItems.filter(v=>(v.perDay||0)>0 && !matchedAsins.has(v.asin)).slice(0,8).map(v=>({asin:v.asin,sku:v.sku,perDay:v.perDay}));
  freshness.matchedFba = rows.filter(r=>r.fbaFulfillable>0).length;
  freshness.fbaWithTotal = fba.filter(f=>(f.fba_total||0)>0).length;
  freshness.fbaWithFulfillable = fba.filter(f=>(f.fba_fulfillable||0)>0).length;
  // how many FBA asins are in our catalog at all?
  const catalogAsins = new Set(prods.rows.map(p=>p.asin));
  freshness.fbaAsinsInCatalog = fba.filter(f=>catalogAsins.has(f.asin)).length;
  freshness.fbaWithTotalInCatalog = fba.filter(f=>catalogAsins.has(f.asin) && (f.fba_total||0)>0).length;
  // velocity ASINs in catalog?
  freshness.velAsinsInCatalog = velItems.filter(v=>catalogAsins.has(v.asin)).length;
  // sample velocity ASINs that are NOT in catalog
  freshness.velNotInCatalog = velItems.filter(v=>!catalogAsins.has(v.asin)).slice(0,5).map(v=>({asin:v.asin, sku:v.sku, sold:v.sold}));
  // SAMPLE diagnostics — show actual ASINs/SKUs to find the mismatch
  freshness.sampleProductAsins = prods.rows.slice(0,3).map(p=>({asin:p.asin, sku:p.sku}));
  freshness.sampleFbaAsins = fba.slice(0,5).map(f=>({asin:f.asin, total:f.fba_total, fulfillable:f.fba_fulfillable, inbound:f.fba_inbound}));
  freshness.sampleVelSkus = velItems.slice(0,3).map(v=>({sku:v.sku, asin:v.asin, perDay:v.perDay, sold:v.sold}));
  rows.sort((a,b)=> b.score - a.score);
  await saveCache('restock_priority', rows);
  res.json({ items: rows, velDays, freshness });
});

// Keepa market data — pull for target ASINs, cross-reference with our on-hand
// ---- Background market-data job (avoids Railway request timeouts) ----
let mktJob = { running:false, done:false, error:null, startedAt:null, finishedAt:null, progress:'', count:0, tokensLeft:null };

app.post('/api/market-data/start', ownerAuth, async (req, res) => {
  if (mktJob.running) return res.json({ ok:true, alreadyRunning:true, job:mktJob });
  const opts = { minPrice: req.body && req.body.minPrice, maxAgeDays: req.body && req.body.maxAgeDays };
  mktJob = { running:true, done:false, error:null, startedAt:new Date(), finishedAt:null, progress:'starting…', count:0, tokensLeft:null, pulled:0, skippedCheap:0, skippedFresh:0, failed:[] };
  res.json({ ok:true, started:true });      // respond immediately

  // run in background
  (async () => {
    try {
      mktJob.progress = 'pulling from Keepa…';
      const result = await runMarketDataPull((msg)=>{ mktJob.progress = msg; }, opts);
      mktJob.count = result.count;
      mktJob.tokensLeft = result.tokensLeft;
      mktJob.pulled = result.pulled;
      mktJob.skippedCheap = result.skippedCheap;
      mktJob.skippedFresh = result.skippedFresh;
      mktJob.failed = result.failed || [];
      mktJob.done = true;
      mktJob.progress = 'complete';
    } catch (err) {
      mktJob.error = err.message || String(err);
      mktJob.progress = 'failed';
      console.error('[Market] background pull failed:', mktJob.error);
    } finally {
      mktJob.running = false;
      mktJob.finishedAt = new Date();
    }
  })();
});

app.get('/api/market-data/status', ownerAuth, (req, res) => res.json(mktJob));

// ============================================================
// MERCHANT-FULFILLED OPPORTUNITY SCAN
// Scans ONLY the ASINs we have stock for (token-efficient) to spot
// moments where Amazon is out of stock / not holding the buy box —
// i.e. we could list MFN and ship from our own warehouse right now.
// ============================================================
async function runMfnScan(onProgress) {
  // ASINs we physically have free stock for
  const stock = await pool.query(`
    SELECT p.asin, p.name, p.sku, p.image, COALESCE(s.onhand,0) AS onhand,
      (
        COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=p.asin AND is_duo=false),0)
        + COALESCE((SELECT SUM(pp.qty*b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=p.asin),0)
      )::int AS pending_prep,
      (
        COALESCE((SELECT qty FROM inv_prepped WHERE asin=p.asin),0)
        + COALESCE((SELECT SUM(pr.qty*bc.qty) FROM inv_prepped pr JOIN inv_bundles bc ON bc.bundle_asin=pr.asin WHERE bc.component_asin=p.asin),0)
      )::int AS prepped
    FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin
    WHERE COALESCE(s.onhand,0) > 0`);

  const candidates = stock.rows
    .map(r => ({ ...r, available: Math.max(0, r.onhand - r.pending_prep - r.prepped) }))
    .filter(r => r.available > 0);

  if (!candidates.length) { await saveCache('mfn_opportunities', []); return { scanned: 0, opportunities: [] }; }

  // ---- Amazon availability comes from KEEPA ----
  // The SP-API Pricing endpoint anonymises competitor seller ids, so it cannot tell us
  // whether the Amazon retail offer exists. Keepa tracks that explicitly.
  if (onProgress) onProgress(`checking ${candidates.length} listings on Keepa…`);
  let kByAsin = {};
  try {
    const kr = await keepa.getProducts(candidates.map(c=>c.asin), onProgress);
    for (const p of (kr.products||[])) kByAsin[p.asin] = p;
  } catch (err) {
    throw new Error('Keepa lookup failed: ' + err.message);
  }

  const opportunities = [];
  for (const c of candidates) {
    const k = kByAsin[c.asin];
    if (!k) continue;

    const amazonOut = k.amazonOutOfStock === true;     // Keepa: Amazon has no live offer
    const fewOffers = (k.offerCount != null && k.offerCount <= 3);
    const sellsWell = (k.salesRank != null && k.salesRank < 20000);

    // Only a genuine opportunity if Amazon is actually NOT selling it
    if (!amazonOut) continue;

    let score = 5;
    if (fewOffers) score += 2;
    if (sellsWell) score += 2;
    if (k.monthlySold != null && k.monthlySold >= 200) score += 1;

    opportunities.push({
      asin: c.asin, name: c.name, sku: c.sku, image: c.image,
      available: c.available,
      amazonSelling: false,
      amazonPrice: k.amazonPrice ?? null,
      availabilityAmazon: k.availabilityAmazon ?? null,
      buyBoxPrice: k.buyBoxPrice ?? null,
      totalOffers: k.offerCount ?? null,
      salesRank: k.salesRank ?? null,
      monthlySold: k.monthlySold ?? null,
      checkedAt: new Date().toISOString(),
      score,
      reason: [
        '🔴 AMAZON NOT SELLING',
        fewOffers ? `Only ${k.offerCount} offers` : null,
        sellsWell ? 'Sells well' : null,
      ].filter(Boolean).join(' · ')
    });
  }
  opportunities.sort((a,b)=> b.score - a.score || (a.salesRank||1e12)-(b.salesRank||1e12));
  await saveCache('mfn_opportunities', opportunities);
  console.log(`[MFN] Scan complete: ${opportunities.length} opportunities from ${candidates.length} in-stock ASINs`);
  return { scanned: candidates.length, opportunities };
}

// manual trigger + status
let mfnJob = { running:false, lastRun:null, error:null, count:0, progress:'' };
app.post('/api/mfn-scan', ownerAuth, async (req, res) => {
  if (mfnJob.running) return res.json({ ok:true, alreadyRunning:true });
  mfnJob = { running:true, lastRun:mfnJob.lastRun, error:null, count:0 };
  res.json({ ok:true, started:true });
  try {
    const r = await runMfnScan((msg)=>{ mfnJob.progress = msg; });
    mfnJob.count = r.opportunities.length;
    mfnJob.lastRun = new Date();
    mfnJob.progress = 'complete';
  } catch(err) {
    mfnJob.error = err.message;
    console.error('[MFN] scan failed:', err.message);
  } finally { mfnJob.running = false; }
});
app.get('/api/mfn-status', ownerAuth, (req,res)=>res.json(mfnJob));

// scheduled: run twice a day (every 12h), first run 3 min after boot
setTimeout(()=>{ runMfnScan().catch(e=>console.error('[MFN] scheduled scan failed:', e.message)); }, 3*60*1000);
setInterval(()=>{ runMfnScan().catch(e=>console.error('[MFN] scheduled scan failed:', e.message)); }, 12*60*60*1000);

// Shared pull used by BOTH the direct endpoint and the background job
async function runMarketDataPull(onProgress, opts = {}) {
  if (!keepa.keyOk()) throw new Error('KEEPA_API_KEY not set in Railway variables');
  let asins;
  try { asins = JSON.parse(fs.readFileSync(path.join(__dirname, 'keepa_asins.json'), 'utf8')); }
  catch(e){ asins = []; }
  if (!asins.length) throw new Error('No target ASINs configured');

  const minPrice   = Number(opts.minPrice) || 0;     // skip cheap items entirely
  const maxAgeDays = Number(opts.maxAgeDays) || 0;   // 0 = refresh everything

  // ---- existing cache becomes the base, so a partial run still adds value ----
  const prev = {};
  try {
    const c = await pool.query("SELECT data FROM inv_cache WHERE cache_key='market_data'");
    if (c.rows.length) for (const m of (c.rows[0].data || [])) prev[m.asin] = m;
  } catch(e) {}

  const carried = new Set();
  try {
    const cr = await pool.query('SELECT asin FROM inv_products');
    for (const r of cr.rows) carried.add(r.asin);
  } catch(e) {}
  // Every product in the catalog is pulled too, not only keepa_asins.json's
  // fixed list: one added later (a new supplier's item, a pack listing) never
  // got Keepa numbers, so its 3P avg and rank stayed blank (owner 11/30).
  // Only real ASINs: Keepa has nothing for a test or placeholder key.
  asins = [...new Set(asins.concat([...carried].filter(a => /^B0[A-Z0-9]{8}$/.test(a))))];

  // ---- decide what actually needs pulling ----
  const now = Date.now();
  let skippedCheap = 0, skippedFresh = 0;
  const target = asins.filter(a => {
    const p = prev[a];
    // never skip something we stock — those numbers drive reordering
    if (carried.has(a)) return true;
    if (minPrice > 0 && p && p.buyBoxPrice != null && p.buyBoxPrice < minPrice) { skippedCheap++; return false; }
    if (maxAgeDays > 0 && p && p.updatedAt && (now - new Date(p.updatedAt).getTime()) < maxAgeDays*86400000) { skippedFresh++; return false; }
    return true;
  });

  if (onProgress) onProgress(`${target.length} ASINs to pull (${skippedCheap} under $${minPrice}, ${skippedFresh} still fresh)`);
  if (!target.length) {
    const items = Object.values(prev);
    return { count: items.length, tokensLeft: null, items, skippedCheap, skippedFresh, pulled: 0, failed: [] };
  }

  const onhandRows = await pool.query('SELECT p.asin, p.sku, p.name, s.onhand FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin');
  const byAsin = {}; for (const row of onhandRows.rows) byAsin[row.asin] = row;

  const merged = { ...prev };
  let pulled = 0, imgsSaved = 0;

  // ---- SAVE AFTER EVERY BATCH ----
  // Previously the cache was written once, at the very end. A single failed
  // batch threw the whole run away, which is why repeated refreshes never
  // moved the "last updated" stamp. Now every batch that lands is kept.
  const persistBatch = async (products, info) => {
    for (const p of products) {
      if (!p.asin) continue;
      const mine = byAsin[p.asin] || {};
      merged[p.asin] = {
        asin: p.asin,
        name: mine.name || p.title,
        onhand: mine.onhand || 0,
        salesRank: p.salesRank,
        monthlySold: p.monthlySold,
        // brand and 30-day rank drops: the whole-listing sales shown for
        // non-Paul Mitchell listings (/api/ss-avg total, owner 12/2)
        brand: p.brand || null,
        rankDrops30: p.rankDrops30,
        buyBoxPrice: p.buyBoxPrice,
        amazonHasBuyBox: p.amazonHasBuyBox,
        amazonOOS: p.amazonOOS,
        amazonBuyBoxPct: p.amazonBuyBoxPct,
        buyBoxWinners3P: p.buyBoxWinners3P,
        bbShares: p.bbShares,
        amazonSelling: p.amazonSelling,
        offerCount: p.offerCount,
        pickPackFee: p.pickPackFee,
        referralPct: p.referralPct,
        updatedAt: new Date().toISOString(),
      };
      pulled++;
      if (p.image) {
        try { const u = await pool.query('UPDATE inv_products SET image=$1 WHERE asin=$2', [p.image, p.asin]); if (u.rowCount) imgsSaved++; } catch(e) {}
      }
    }
    const list = Object.values(merged);
    list.sort((a,b)=>{
      const ar = a.salesRank == null ? 1e12 : a.salesRank;
      const br = b.salesRank == null ? 1e12 : b.salesRank;
      return ar - br;
    });
    try {
      await saveCache('market_data', list);
      console.log(`[Market] Saved ${list.length} products after batch ${info.batchIndex + 1} (tokens left ${info.tokensLeft}).`);
    } catch(e) { console.error('[Market] batch save failed:', e.message); }
    if (onProgress) onProgress(`saved ${list.length} products · ${info.done}/${info.total} pulled · tokens ${info.tokensLeft}`);
  };

  const r = await keepa.getProducts(target, onProgress, persistBatch);
  // Learn our seller id now if we don't have it, so the planning screens can
  // use our own Buy Box %. Failure only costs the better estimate.
  try { await ourSellerId(); } catch (e) { console.error('[Market] seller id lookup failed:', e.message); }

  const items = Object.values(merged);
  console.log(`[Market] Done. pulled ${pulled}, images ${imgsSaved}, failed batches ${(r.failed||[]).length}.`);
  return {
    count: items.length, tokensLeft: r.tokensLeft, items,
    pulled, skippedCheap, skippedFresh, failed: r.failed || []
  };
}

// Direct (synchronous) pull — kept for small sets; may time out on large ones
app.get('/api/market-data', ownerAuth, async (req, res) => {
  try {
    const r = await runMarketDataPull();
    res.json({ items: r.items, tokensLeft: r.tokensLeft });
  } catch(err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- Background inventory-value job (avoids Railway request timeouts) ----
let valJob = { running:false, done:false, error:null, progress:'', count:0, startedAt:null, finishedAt:null };

app.post('/api/inventory-value/start', ownerAuth, async (req, res) => {
  if (valJob.running) return res.json({ ok:true, alreadyRunning:true, job:valJob });
  valJob = { running:true, done:false, error:null, progress:'starting…', count:0, startedAt:new Date(), finishedAt:null };
  res.json({ ok:true, started:true });
  (async () => {
    try {
      const r = await runInventoryValuePull((msg)=>{ valJob.progress = msg; });
      valJob.count = r.length; valJob.done = true; valJob.progress = 'complete';
    } catch (err) {
      valJob.error = err.message || String(err);
      valJob.progress = 'failed';
      console.error('[Value] background pull failed:', valJob.error);
    } finally { valJob.running = false; valJob.finishedAt = new Date(); }
  })();
});
app.get('/api/inventory-value/status', ownerAuth, (req,res)=>res.json(valJob));

// Inventory value (owner) — units on hand × cost, needs cost per item
async function runInventoryValuePull(onProgress) {
  // include everything we hold ANYWHERE: warehouse, in transit, or sitting at FBA
  // Stock at Amazon per ASIN from the last FBA pull, including listings that
  // aren't in the catalog (owner 11/8, "missing a ton of items": the list had
  // only catalog products, and valued nothing at Amazon).
  const fbaAsins = new Set(), fbaOf = {};
  try {
    const fc = await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_inventory'");
    if (fc.rows.length) {
      const d = fc.rows[0].data;
      const list = Array.isArray(d) ? d : (d.items || []);
      for (const f of list) {
        if (!f.asin) continue;
        const units = Math.max(Number(f.fba_total) || 0, Number(f.fba_fulfillable) || 0), inbound = Number(f.fba_inbound) || 0;
        if (units > 0 || inbound > 0) { fbaAsins.add(f.asin); fbaOf[f.asin] = { units, inbound, name: f.name || null, sku: f.sku || null }; }
      }
    }
  } catch(e) {}

  const rows = await pool.query(
    `SELECT p.asin, p.sku, p.name, COALESCE(s.onhand,0) AS onhand, COALESCE(s.transit,0) AS transit
     FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin
     WHERE COALESCE(s.onhand,0) > 0 OR COALESCE(s.transit,0) > 0 OR p.asin = ANY($1::text[])`,
    [[...fbaAsins]]);
  const inCat = new Set(rows.rows.map(r => r.asin));
  const outside = [...fbaAsins].filter(a => !inCat.has(a)).map(a => ({ asin: a, sku: fbaOf[a].sku, name: fbaOf[a].name || a, onhand: 0, transit: 0, outside: true }));
  const all = rows.rows.concat(outside);
  const asins = all.map(r => r.asin).filter(Boolean);
  console.log(`[Value] pricing ${asins.length} products (warehouse + transit + FBA, ${outside.length} not in the catalog)`);
  if (onProgress) onProgress(`pulling Amazon prices for ${asins.length} products…`);
  let retail = {};
  try { retail = await getMyPrices(asins, onProgress); }
  catch(e) { console.error('retail fetch failed:', e.message); }
  const out = all.map(r => ({ ...r, amazon_price: retail[r.asin] || null, fba_units: (fbaOf[r.asin] || {}).units || 0, fba_inbound: (fbaOf[r.asin] || {}).inbound || 0 }));
  out.sort((a,b)=>((b.amazon_price||0)*b.onhand)-((a.amazon_price||0)*a.onhand));
  await saveCache('inventory_value', out);
  return out;
}

// What one unit cost us, per listing, for the stock-at-cost totals beside
// the retail values (owner 10/27: "our actual total cost for everything in
// stock, in transit and at FBA"). The same product cost as Product Profit
// (avg_cost, blended from Cosmoprof invoices); a duo with no cost of its own
// is its bottles added up, and stays unknown if a bottle has none.
app.get('/api/stock-costs', ownerAuth, async (req, res) => {
  const p = await pool.query('SELECT asin, COALESCE(avg_cost, unit_cost) AS c FROM inv_products');
  const cost = {};
  for (const r of p.rows) if (r.c != null && Number(r.c) > 0) cost[r.asin] = Number(r.c);
  // A listing Amazon holds that isn't in our catalog has no inv_products row,
  // so a cost typed for it (saved in inv_cost_history) never reached avg_cost
  // and the box came back empty (owner 10/27). Read its lots directly, the
  // same way recomputeCosts blends them (a MANUAL cost only until an invoice).
  const lots = {};
  for (const r of (await pool.query('SELECT asin, order_number, invoice_date, unit_cost, qty FROM inv_cost_history WHERE qty > 0')).rows)
    if (cost[r.asin] == null) (lots[r.asin] = lots[r.asin] || []).push(r);
  for (const [a, ls] of Object.entries(lots)) {
    const real = ls.filter(l => l.order_number !== 'MANUAL');
    const b = blendCosts(real.length ? real : ls);
    if (b && b.avg > 0) cost[a] = b.avg;
  }
  const comps = {};
  for (const b of (await pool.query('SELECT bundle_asin, component_asin, COALESCE(qty,1)::int AS qty FROM inv_bundles')).rows)
    (comps[b.bundle_asin] = comps[b.bundle_asin] || []).push(b);
  // missingBottles: a duo with no cost → the bottles that need one (a duo is
  // costed from its bottles, so that's where the cost gets typed).
  const missingBottles = {};
  for (const [duo, cs] of Object.entries(comps)) {
    if (cost[duo] != null) continue;
    if (cs.every(c => cost[c.component_asin] != null)) cost[duo] = cs.reduce((t, c) => t + cost[c.component_asin] * c.qty, 0);
    else missingBottles[duo] = cs.filter(c => cost[c.component_asin] == null).map(c => c.component_asin);
  }
  res.json({ ok: true, cost, missingBottles });
});

// Direct pull (may time out on large catalogs — prefer the background job)
app.get('/api/inventory-value', ownerAuth, async (req, res) => {
  try { res.json(await runInventoryValuePull()); }
  catch(err){ res.status(400).json({ error: err.message }); }
});

// Manually set/override a product's unit cost (owner)
app.post('/api/set-cost', ownerAuth, async (req, res) => {
  const { asin, cost } = req.body;
  await pool.query('UPDATE inv_products SET unit_cost=$1 WHERE asin=$2', [parseFloat(cost)||null, asin]);
  res.json({ ok: true });
});

// FBA inventory (what Amazon holds) — combined with our warehouse on-hand
// Pull Amazon's stock picture: every page of FBA inventory, plus what's on
// the way in open shipments. Saves the 'fba_inventory' cache the On Hand
// cards, restock plan and products-to-add read. onProgress(text) is optional.
// One stock pull at a time: the FBA Inventory button pressed during Sync
// with Amazon (or the morning sync) used to start a second pull in
// parallel, and the doubled requests hit Amazon's limit (429). A second
// caller now waits for, and gets, the pull already running.
let fbaPullPromise = null;
function pullFbaInventory(onProgress) {
  if (fbaPullPromise) { if (onProgress) onProgress('A stock pull is already running — waiting for it…'); return fbaPullPromise; }
  fbaPullPromise = pullFbaInventoryRun(onProgress).finally(() => { fbaPullPromise = null; });
  return fbaPullPromise;
}
async function pullFbaInventoryRun(onProgress) {
  let fba;
  fba = await getFbaInventory(onProgress);
  const fbaPages = fba._pages || 0;

  // SAFETY NET: ask Amazon directly about any of our SKUs the full list
  // didn't include (50 per call). The full list left some SKUs out — one
  // product read 0 while a direct lookup showed 434 available + 588 inbound.
  let recovered = 0;
  try {
    const ours = await pool.query(`SELECT DISTINCT sku FROM (SELECT sku FROM inv_products WHERE sku IS NOT NULL AND sku <> ''
                                   UNION SELECT sku FROM inv_sku_map WHERE sku IS NOT NULL AND sku <> '') x`);
    const missing = ours.rows.map(r => r.sku).filter(k => !fba[k]);
    for (let i = 0; i < missing.length; i += 50) {
      if (onProgress) onProgress(`Double-checking ${Math.min(i + 50, missing.length)} of ${missing.length} SKUs the full list left out…`);
      const more = await getFbaInventory(null, missing.slice(i, i + 50));
      for (const k in more) if (!fba[k]) { fba[k] = more[k]; recovered++; }
    }
    if (missing.length) console.log(`[FBA] ${missing.length} of our SKUs weren't in the full list; ${recovered} found by direct lookup.`);
  } catch (e) { console.error('[FBA] direct SKU lookup failed (non-fatal):', e.message); }
  const fbaSkuCount = Object.keys(fba).length;
  // join with our warehouse on-hand by ASIN, including committed (pending prep + prepped)
  const ours = await pool.query(`
    SELECT p.asin, p.sku, p.name, s.onhand, s.transit,
      (
        COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=p.asin AND is_duo=false),0)
        + COALESCE((SELECT SUM(pp.qty*b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=p.asin),0)
      )::int AS pending_prep,
      (
        COALESCE((SELECT qty FROM inv_prepped WHERE asin=p.asin),0)
        + COALESCE((SELECT SUM(pr.qty*bc.qty) FROM inv_prepped pr JOIN inv_bundles bc ON bc.bundle_asin=pr.asin WHERE bc.component_asin=p.asin),0)
      )::int AS prepped
    FROM inv_products p JOIN inv_stock s ON s.asin=p.asin`);
  // ---- DEDUPE OUR SIDE BY ASIN ----
  // inv_products can hold several rows for one ASIN (different merchant SKUs),
  // and a JOIN would then repeat that ASIN's warehouse/transit numbers.
  const byAsin = {};
  for (const r of ours.rows) {
    if (!byAsin[r.asin] || (r.onhand||0) > (byAsin[r.asin].onhand||0)) byAsin[r.asin] = r;
  }

  // ---- AGGREGATE AMAZON'S SIDE BY ASIN ----
  // Amazon returns FBA inventory per SELLER SKU. One ASIN commonly has several
  // SKUs (old/new listings, duo variants). Emitting a row per SKU repeated the
  // SAME warehouse and transit figures for each one, so the table double- or
  // triple-counted. FBA quantities are summed across an ASIN's SKUs; warehouse
  // and transit are taken ONCE.
  const fbaByAsin = {};
  let fnskusSaved = 0;
  // Amazon can file one of our SKUs under a different ASIN than the catalog
  // has (merged or replaced listings). Count those units on the catalog
  // product that owns the SKU, so every screen — not just On Hand — sees them.
  const catalog = await pool.query('SELECT asin, sku FROM inv_products');
  const catalogAsin = new Set(catalog.rows.map(r => r.asin));
  const skuOwner = {};
  for (const r of catalog.rows) if (r.sku) skuOwner[r.sku] = r.asin;
  for (const sku in fba) {
    const f = fba[sku];
    if (!f.asin) continue;
    if (!catalogAsin.has(f.asin) && skuOwner[sku]) {
      console.log(`[FBA] SKU ${sku}: Amazon lists it under ${f.asin}; counting it on ${skuOwner[sku]}.`);
      f.amazonAsin = f.asin;
      f.asin = skuOwner[sku];
    }
    if (!fbaByAsin[f.asin]) fbaByAsin[f.asin] = { total:0, fulfillable:0, inbound:0, onHand:0, skus:[] };
    const a = fbaByAsin[f.asin];
    a.total       += f.total || 0;
    a.onHand      += f.onHand || 0;
    a.fulfillable += f.fulfillable || 0;
    a.inbound     += f.inbound || 0;
    a.skus.push(sku);

    if (f.fnSku) {
      let ur = await pool.query('UPDATE inv_products SET fnsku=$1 WHERE sku=$2', [f.fnSku, sku]);
      // Fallback by ASIN only fills a blank — see sync-fnskus.
      if (ur.rowCount === 0) ur = await pool.query("UPDATE inv_products SET fnsku=$1 WHERE asin=$2 AND (fnsku IS NULL OR fnsku='')", [f.fnSku, f.asin]);
      if (ur.rowCount > 0) fnskusSaved++;
    }
  }
  try { const k = await fillBlankSkus(fba); if (k) console.log(`[FBA] Filled ${k} blank seller SKU(s).`); } catch (e) { console.error('[FBA] SKU fill failed:', e.message); }
  try { await checkFnskuListings(fba); } catch (e) { console.error('[FBA] listing check failed:', e.message); }
  console.log(`[FBA] Captured/updated ${fnskusSaved} FNSKUs. ${Object.keys(fba).length} SKUs collapsed to ${Object.keys(fbaByAsin).length} ASINs.`);

  // ---- ON THE WAY, from the open shipments themselves ----
  // The summary's inbound figure missed shipments at "Receiving" (a duo read
  // 0 while 288 were on their way). Count shipped − received per SKU across
  // every open shipment and use whichever is larger. If this part fails, the
  // summary figures still stand.
  let pipelineNote = null;
  try {
    // Hard limit: whatever happens in here, the sync moves on after 4 minutes
    // and keeps the stock figures it already has.
    const pipe = await Promise.race([
      getInboundPipeline(180, onProgress),
      new Promise((_, rej) => setTimeout(() => rej(new Error('took over 4 minutes — skipped this time')), 4 * 60000)),
    ]);
    const skuAsin = {};
    for (const sku in fba) if (fba[sku].asin) skuAsin[sku] = fba[sku].asin;
    const extra = await pool.query(`SELECT sku, asin FROM inv_sku_map WHERE asin IS NOT NULL
                                    UNION ALL SELECT sku, asin FROM inv_products WHERE sku IS NOT NULL`);
    for (const r of extra.rows) if (!skuAsin[r.sku]) skuAsin[r.sku] = r.asin;
    const pipeByAsin = {};
    let unmapped = 0;
    for (const sku in pipe.bySku) {
      const asin = skuAsin[sku];
      if (!asin) { unmapped++; continue; }
      const p = pipeByAsin[asin] = pipeByAsin[asin] || { qty: 0, shipments: [] };
      p.qty += pipe.bySku[sku].qty;
      p.shipments.push(...pipe.bySku[sku].shipments);
    }
    for (const asin in pipeByAsin) {
      if (!fbaByAsin[asin]) fbaByAsin[asin] = { total:0, fulfillable:0, inbound:0, skus:[] };
      const a = fbaByAsin[asin];
      a.inbound = Math.max(a.inbound, pipeByAsin[asin].qty);
      a.inboundShipments = pipeByAsin[asin].shipments;
    }
    pipelineNote = `${pipe.shipmentCount} open shipment(s), ${Object.keys(pipeByAsin).length} product(s) on the way` + (unmapped ? `, ${unmapped} SKU(s) not matched` : '');
    try { await saveCache('inbound_open', { at: new Date().toISOString(), shipments: pipe.shipments || [] }); } catch (e) {}
    console.log('[FBA] On the way from open shipments: ' + pipelineNote);
  } catch (e) {
    pipelineNote = 'open shipments not read: ' + e.message;
    console.error('[FBA] ' + pipelineNote);
  }

  // ---- DUO EXPLOSION ----
  // A duo at Amazon is ONE sellable unit but TWO physical bottles. FBA reports
  // it against the bundle ASIN only, so a component whose bottles are sitting
  // inside hundreds of duos reads as zero at FBA — and the reorder tools then
  // tell you to buy more of a bottle you already have plenty of. Prep already
  // explodes bundles into components; this does the same for FBA and transit.
  const bundles = await pool.query('SELECT bundle_asin, component_asin, qty FROM inv_bundles');
  const viaDuoFba = {}, viaDuoTransit = {};
  for (const b of bundles.rows) {
    const per = b.qty || 1;
    const bFba     = (fbaByAsin[b.bundle_asin] || {}).total || 0;
    const bTransit = (byAsin[b.bundle_asin] || {}).transit || 0;
    if (bFba)     viaDuoFba[b.component_asin]     = (viaDuoFba[b.component_asin]     || 0) + bFba * per;
    if (bTransit) viaDuoTransit[b.component_asin] = (viaDuoTransit[b.component_asin] || 0) + bTransit * per;
  }

  const out = [];
  const allAsins = new Set([...Object.keys(byAsin), ...Object.keys(fbaByAsin)]);
  for (const asin of allAsins) {
    const o = byAsin[asin] || {};
    const a = fbaByAsin[asin] || { total:0, fulfillable:0, inbound:0, skus:[] };
    const warehouse = o.onhand || 0;
    const transit   = o.transit || 0;
    const fbaViaDuo     = viaDuoFba[asin] || 0;
    const transitViaDuo = viaDuoTransit[asin] || 0;
    out.push({
      asin,
      sku: o.sku || a.skus[0] || '',
      skuCount: a.skus.length,
      name: o.name || a.skus[0] || asin,
      warehouse, transit,
      pending_prep: o.pending_prep || 0,
      prepped: o.prepped || 0,
      available: Math.max(0, warehouse - (o.pending_prep||0) - (o.prepped||0)),
      // fba_total stays THIS ASIN's own units so page totals never double-count
      fba_total: a.total, fba_fulfillable: a.fulfillable, fba_inbound: a.inbound,
      fba_inbound_shipments: a.inboundShipments || [],
      fba_onhand: a.onHand || 0,
      // …and the effective figures include bottles held inside duos. Reorder
      // maths must use these, display totals must not.
      fba_via_duo: fbaViaDuo,
      transit_via_duo: transitViaDuo,
      fba_effective: a.total + fbaViaDuo,
      transit_effective: transit + transitViaDuo,
      grand_total: warehouse + transit + a.total
    });
  }
  out.sort((a,b)=>b.grand_total-a.grand_total);

  // Amazon's figures per SELLER SKU, with the ASIN Amazon files each under.
  // Amazon sometimes lists a SKU under a different ASIN than our catalog has
  // (merged or replaced listings); /api/products falls back to the SKU so
  // those units still show on the right card.
  try {
    const bySku = {};
    for (const sku in fba) {
      const f = fba[sku];
      bySku[sku] = { asin: f.asin, onHand: f.onHand || 0, fulfillable: f.fulfillable || 0, inbound: f.inbound || 0, total: f.total || 0 };
    }
    await saveCache('fba_by_sku', { pages: fbaPages, skus: fbaSkuCount, bySku });
  } catch (e) { console.error('[FBA] per-SKU cache save failed (non-fatal):', e.message); }
  console.log(`[FBA] Read ${fbaSkuCount} SKUs from Amazon in ${fbaPages} page(s).`);
  out._meta = { pages: fbaPages, skus: fbaSkuCount, recovered };

  // PERSIST — products-to-add and the restock plan read this cache. Nothing
  // wrote it before, so both were treating FBA stock as zero.
  try {
    await saveCache('fba_inventory', out);
    console.log(`[FBA] Cached ${out.length} ASINs.`);
  } catch(e) { console.error('[FBA] cache save failed (non-fatal):', e.message); }
  // Today's snapshot per listing (the last pull of the day wins).
  try {
    const a = [], oh = [], fu = [], ib = [];
    for (const r of out) { a.push(r.asin); oh.push(r.fba_onhand || 0); fu.push(r.fba_fulfillable || 0); ib.push(r.fba_inbound || 0); }
    if (a.length) await pool.query(`INSERT INTO inv_fba_daily(asin, onhand, fulfillable, inbound)
      SELECT * FROM unnest($1::text[], $2::int[], $3::int[], $4::int[])
      ON CONFLICT (asin, day) DO UPDATE SET onhand=EXCLUDED.onhand, fulfillable=EXCLUDED.fulfillable, inbound=EXCLUDED.inbound, updated_at=now()`, [a, oh, fu, ib]);
  } catch (e) { console.error('[FBA] daily snapshot failed (non-fatal):', e.message); }

  // Record EVERY seller SKU seen, not just the first. This is the only place
  // the full SKU list exists, and settlement costing depends on it.
  try {
    let mapped = 0;
    for (const asin of Object.keys(fbaByAsin)) {
      for (const sk of (fbaByAsin[asin].skus || [])) {
        if (!sk) continue;
        await pool.query(
          `INSERT INTO inv_sku_map(sku, asin, source, updated_at) VALUES($1,$2,'fba',now())
           ON CONFLICT (sku) DO UPDATE SET asin=EXCLUDED.asin, source='fba', updated_at=now()`,
          [sk, asin]);
        mapped++;
      }
    }
    if (mapped) console.log(`[FBA] Recorded ${mapped} seller SKU -> ASIN mapping(s).`);
  } catch(e) { console.error('[FBA] sku map save failed (non-fatal):', e.message); }

  return out;
}
app.get('/api/fba-inventory', auth, async (req, res) => {
  try { res.json(await pullFbaInventory()); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

// ============================================================
// SYNC WITH AMAZON — background job with progress
// Check-ins, then stock at Amazon and on the way. Runs in the background so
// a long pull can't be cut off by the browser or a proxy timeout; the screen
// polls /api/amazon-sync/status for progress. Also runs every morning (below).
// ============================================================
let amazonSync = { running: false, step: '', done: false, error: null, result: null, startedAt: null, finishedAt: null, trigger: null };
// trigger: 'daily' (6:30 AM, the whole thing: stock, check-ins and every
// report), 'manual' (On Hand's Sync with Amazon: QUICK — check-ins, stock at
// Amazon and on the way, sizes for new listings; owner 11/8: the button ran
// the whole morning job, 10+ minutes of Amazon reports, "taking way too
// long"), 'full' (Admin → App status → Run the full sync now).
function startAmazonSync(trigger) {
  if (amazonSync.running) return false;
  const full = trigger !== 'manual';
  amazonSync = { running: true, step: 'Starting…', done: false, error: null, result: null, startedAt: new Date().toISOString(), finishedAt: null, trigger, quick: !full };
  (async () => {
    const result = { products: 0, checkedIn: 0, errors: [], notes: [], quick: !full };
    try {
      amazonSync.step = 'Checking which shipments Amazon has received…';
      const r = await refreshShipmentsFromAmazon(trigger);
      if (r && r.error) result.errors.push('check-ins: ' + r.error); else result.checkedIn = (r && r.result && r.result.checkedIn) || 0;
      const out = await pullFbaInventory(t => { amazonSync.step = t; });
      result.products = out.length;
      if (out._meta) { result.amazonSkus = out._meta.skus; result.pages = out._meta.pages; result.recovered = out._meta.recovered; }
    } catch (e) {
      result.errors.push(e.message);
    }
    // Amazon's own restock number, shown beside ours on Send Next. Separate
    // try: a failure here mustn't hide the stock pull above.
    if (full) try {
      amazonSync.step = "Reading Amazon's restock recommendation…";
      const rs = parseRestockReport(await getRestockReport());
      await saveCache('amazon_restock', rs);
      result.restockSkus = Object.keys(rs.bySku).length;
    } catch (e) { result.errors.push('restock report: ' + e.message); }
    // Our sales, same window as the last pull (60 days if never set), so the
    // attack list and the forecast are fresh each morning.
    if (full) try {
      amazonSync.step = 'Reading our sales (orders report)…';
      const prev = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='velocity'")).rows[0];
      const v = await refreshVelocity((prev && prev.data && prev.data.days) || 60);
      result.salesUnits = v.report.units;
    } catch (e) { result.errors.push('sales report: ' + e.message); }
    // Customer returns, last 60 days, for the dashboard's Returns metric.
    if (full) try { amazonSync.step = 'Reading customer returns…'; await pullReturns(salesDay(Date.now() - 60 * 86400000)); }
    catch (e) { result.errors.push('returns report: ' + e.message); }
    // Reimbursement finder: what Amazon paid lately, and shipments' received counts.
    if (full) try {
      amazonSync.step = 'Checking reimbursements…';
      await pullReimbursements(salesDay(Date.now() - 60 * 86400000)); await pullInboundRecon(t => { amazonSync.step = t; });
      const prev = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='claims_scan'")).rows[0] || {}).data || {};
      await saveCache('claims_scan', { ...prev, at: new Date().toISOString() });
    }
    catch (e) { result.errors.push('reimbursements: ' + e.message); }
    // Money stuck at Amazon: stranded, unsellable, aged (snapshot reports).
    if (full) try { const o = await pullStuck(t => { amazonSync.step = t; }); if (o.errors.length) result.errors.push('stuck stock: ' + o.errors.join(' · ')); }
    catch (e) { result.errors.push('stuck stock: ' + e.message); }
    // Refunds and Amazon fees, on time (financial events), last 60 days.
    if (full) try { amazonSync.step = 'Reading refunds and fees…'; await pullFinEvents(salesDay(Date.now() - 60 * 86400000)); }
    catch (e) { result.errors.push('refunds/fees: ' + e.message); }
    // New settlements (only ones not stored yet; runs on in the background)
    if (full) try { startSettlementSync({ sinceDays: 45, maxReports: 3 }); } catch (e) { result.errors.push('settlements: ' + e.message); }
    // Package sizes for listings that don't have one yet (new products), for
    // the FBA capacity bar. Only the missing ones, and a listing asked in the
    // last week isn't asked again. A listing Amazon has no size for is a
    // note, not a problem (it alerted every morning as "4 failed"); only an
    // Amazon error counts.
    try {
      amazonSync.step = 'Looking up package sizes for new listings…';
      const sz = await pullItemSizes(false, null, { skipRecent: true });
      if (sz.failed) result.errors.push('package sizes: ' + sz.failed + ' lookup' + (sz.failed === 1 ? '' : 's') + ' refused by Amazon');
      if (sz.none) result.notes.push(sz.none + ' listing' + (sz.none === 1 ? ' has' : 's have') + ' no package size at Amazon — type it on Pending Prep\'s capacity bar (✎)');
    } catch (e) { result.errors.push('package sizes: ' + e.message); }
    // scents for listings whose names read the same (owner 12/1, the body butters)
    try { amazonSync.step = 'Looking up scents for look-alike listings…'; const v = await fillVariants(); if (v.asked) result.notes.push(v.found + ' of ' + v.asked + ' look-alike listing' + (v.asked === 1 ? '' : 's') + ' got a scent / variant from Amazon'); }
    catch (e) { result.notes.push('scents: ' + e.message); }
    // Inventory value (our prices × stock), so the figure is fresh each
    // morning instead of weeks old (owner 11/8; it took a button press and
    // minutes). Skipped when the owner's own pull is running.
    if (full && !valJob.running) try {
      amazonSync.step = 'Pricing the stock for Inventory Value…';
      const r = await runInventoryValuePull(t => { amazonSync.step = 'Inventory Value: ' + t; });
      result.valued = r.length;
    } catch (e) { result.errors.push('inventory value: ' + e.message); }
    amazonSync.result = result;
    amazonSync.error = result.errors.length ? result.errors.join(' · ') : null;
    amazonSync.running = false; amazonSync.done = true; amazonSync.finishedAt = new Date().toISOString();
    amazonSync.step = amazonSync.error ? 'Finished with problems' : 'Done';
    console.log(`[Sync] ${trigger} sync finished: ${result.products} products, ${result.checkedIn} checked in${amazonSync.error ? ' — ' + amazonSync.error : ''}.`);
    try { await saveCache('amazon_sync_last', { at: amazonSync.finishedAt, trigger, result }); } catch (e) {}
    if (trigger === 'daily') {
      try { await saveCache('daily_sync_last', { at: amazonSync.finishedAt, trigger, result }); } catch (e) {}
      // nobody watches the 6:30 sync: say so when it had problems
      if (amazonSync.error) sendAlert('Elevate Inventory: morning Amazon sync had problems', amazonSync.error.slice(0, 900) + '\n\nAdmin → App status shows what to do.', { tags: 'warning' });
    }
  })().catch(e => { amazonSync.running = false; amazonSync.error = e.message; });
  return true;
}
app.post('/api/amazon-sync/start', auth, (req, res) => {
  const started = startAmazonSync(req.body && req.body.full ? 'full' : 'manual');
  res.json({ ok: true, started, already: !started });
});
app.get('/api/amazon-sync/status', auth, async (req, res) => {
  let last = null;
  try { const r = await pool.query("SELECT data FROM inv_cache WHERE cache_key='amazon_sync_last'"); last = r.rows[0] ? r.rows[0].data : null; } catch (e) {}
  res.json({ ...amazonSync, last });
});

// ============================================================
// FBA CAPACITY — Pending Prep's capacity bar. Amazon counts stock at Amazon
// plus open shipments, in cubic feet, against a monthly limit that isn't in
// the API (Seller Central → Capacity Monitor), so the owner enters it. The
// app adds what's prepped and what's queued in Pending Prep, so the owner
// sees BEFORE the work is done whether it will fit. Math in lib/capacity.js.
// ============================================================
let sizeJob = { running: false, step: '', done: false, result: null };
async function pullItemSizes(all, onStep, opt) {
  const skipRecent = !!(opt && opt.skipRecent);   // the morning sync: not the same listings every day
  const q = all ? 'SELECT asin FROM inv_products' : `SELECT asin FROM inv_products WHERE (cuft IS NULL OR unit_weight_lb IS NULL)${skipRecent ? " AND (cuft_checked_at IS NULL OR cuft_checked_at < now() - interval '7 days')" : ''}`;
  const asins = (await pool.query(q)).rows.map(r => r.asin);
  // listings at Amazon that aren't in the catalog: sizes kept in inv_asin_sizes
  // (a size typed by hand is never looked up again)
  const fba = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_inventory'")).rows[0] || {}).data || [];
  const inCat = new Set((await pool.query('SELECT asin FROM inv_products')).rows.map(r => r.asin));
  const have = {}; for (const r of (await pool.query("SELECT asin, cuft, manual, at > now() - interval '7 days' AS recent FROM inv_asin_sizes")).rows) have[r.asin] = r;
  const extra = [...new Set(fba.map(f => f.asin).filter(a => a && !inCat.has(a)))]
    .filter(a => !(have[a] && (have[a].manual || (!all && Number(have[a].cuft) > 0) || (skipRecent && have[a].recent))));
  if (!asins.length && !extra.length) return { looked: 0, found: 0, failed: 0, none: 0 };
  const dims = await getItemDimensions(asins.concat(extra), onStep);
  // found = a size; none = Amazon has no size for it; failed = Amazon refused the call
  let found = 0, failed = 0, none = 0;
  for (const a of extra) {
    const r = dims[a] || {};
    const cf = r.error ? null : capacity.cubicFeet(r.dimensions);
    if (cf) found++; else if (r.error) failed++; else none++;
    await pool.query(`INSERT INTO inv_asin_sizes(asin, cuft, error, at) VALUES($1,$2,$3,now())
      ON CONFLICT (asin) DO UPDATE SET cuft=COALESCE(EXCLUDED.cuft, inv_asin_sizes.cuft), error=EXCLUDED.error, at=now() WHERE NOT inv_asin_sizes.manual`,
      [a, cf, cf ? null : (r.error || 'Amazon has no size for this listing')]);
  }
  for (const a of asins) {
    const r = dims[a] || {};
    const cf = r.error ? null : capacity.cubicFeet(r.dimensions);
    if (cf) found++; else if (r.error) failed++; else none++;
    await pool.query('UPDATE inv_products SET cuft=COALESCE($2, cuft), cuft_at=CASE WHEN $2::numeric IS NULL THEN cuft_at ELSE now() END, cuft_error=$3, cuft_checked_at=now() WHERE asin=$1',
      [a, cf, cf ? null : (r.error || 'Amazon has no size for this listing')]);
    // Unit weight for 2D Production box weights — never over a typed one.
    const lb = r.error ? null : capacity.unitWeightLb(r.dimensions);
    if (lb) await pool.query("UPDATE inv_products SET unit_weight_lb=$2, unit_weight_src='amazon' WHERE asin=$1 AND COALESCE(unit_weight_src,'') <> 'manual'", [a, lb]);
  }
  console.log(`[Capacity] sizes: ${found} found, ${none} without, ${failed} refused.`);
  // failed for callers that show one number: without a size, either way
  return { looked: asins.length + extra.length, found, failed: failed + none, refused: failed, none };
}
app.post('/api/capacity/sizes/start', auth, (req, res) => {
  if (sizeJob.running) return res.json({ ok: true, already: true });
  const all = !!(req.body && req.body.all);
  sizeJob = { running: true, step: 'Starting…', done: false, result: null };
  pullItemSizes(all, t => { sizeJob.step = t; })
    .then(r => { sizeJob = { running: false, step: 'Done', done: true, result: r }; })
    .catch(e => { sizeJob = { running: false, step: 'Failed', done: true, result: null, error: e.message }; });
  res.json({ ok: true, started: true });
});
async function capacityNow() {
  const fbaR = await pool.query("SELECT data, updated_at FROM inv_cache WHERE cache_key='fba_inventory'");
  const fba = (fbaR.rows[0] && fbaR.rows[0].data) || [];
  const limR = await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_capacity'");
  const lim = (limR.rows[0] && limR.rows[0].data) || {};
  const prods = (await pool.query('SELECT asin, name, cuft::float AS cuft, hazmat, cuft_error, storage_type, storage_type_amz FROM inv_products')).rows;
  const P = {}; for (const p of prods) P[p.asin] = p;
  // Not in the catalog: the size from inv_asin_sizes, the name from Amazon's list.
  const xs = {}; for (const r of (await pool.query('SELECT asin, cuft::float AS cuft, error FROM inv_asin_sizes')).rows) xs[r.asin] = r;
  for (const f of fba) if (f.asin && !P[f.asin]) {
    const x = xs[f.asin] || {};
    P[f.asin] = { asin: f.asin, name: f.name || f.asin, cuft: x.cuft > 0 ? x.cuft : null, hazmat: false, cuft_error: x.error || 'not in the catalog — tap Get sizes from Amazon', outside: true };
    prods.push(P[f.asin]);
  }
  // A duo Amazon has no size for (seller-made bundles often have none) is its
  // bottles side by side: their sizes added up.
  const comps = {}; for (const b of (await pool.query('SELECT bundle_asin, component_asin, qty FROM inv_bundles')).rows) (comps[b.bundle_asin] = comps[b.bundle_asin] || []).push(b);
  for (const p of prods) if (!(p.cuft > 0) && comps[p.asin]) {
    const cs = comps[p.asin]; let cf = 0;
    for (const c of cs) { const b = P[c.component_asin]; if (!b || !(b.cuft > 0)) { cf = 0; break; } cf += b.cuft * (Number(c.qty) || 1); }
    if (cf > 0) { p.cuft = cf; p.fromBottles = true; }
  }
  // Pre-labelled stock isn't headed to Amazon yet, so it takes no room there.
  const prepped = {}; for (const r of (await pool.query('SELECT asin, qty - prelabel_qty AS qty FROM inv_prepped WHERE qty - prelabel_qty > 0')).rows) prepped[r.asin] = r.qty;
  const pending = {}; for (const r of (await pool.query('SELECT asin, SUM(qty)::int AS q FROM inv_pending_prep WHERE NOT prelabel GROUP BY asin')).rows) pending[r.asin] = r.q;
  // Each product's bucket: standard / hazmat (flammable) / aerosol, and who said.
  const kind = {}, kindSrc = {};
  for (const p of prods) { const k = capacity.kindOf(p); kind[p.asin] = k.kind; kindSrc[p.asin] = k.source; }
  const row = (asin, units) => ({ cuft: P[asin] ? P[asin].cuft : null, kind: kind[asin] || 'standard', units, asin });
  // Each listing counted on its own ASIN: a duo takes a duo box, not two bottles.
  const nowRows = fba.map(f => row(f.asin, Math.max(f.fba_onhand || 0, f.fba_fulfillable || 0) + (f.fba_inbound || 0)));
  const prepRows = Object.entries(prepped).map(([a, q]) => row(a, q));
  const pendRows = Object.entries(pending).map(([a, q]) => row(a, q));
  const used = capacity.volumeOf(nowRows), prep = capacity.volumeOf(prepRows), pend = capacity.volumeOf(pendRows);
  const missing = [...new Set(nowRows.concat(prepRows, pendRows).filter(r => r.units > 0 && !(r.cuft > 0)).map(r => r.asin))]
    .map(a => ({ asin: a, name: P[a] ? P[a].name : a, why: P[a] ? P[a].cuft_error : 'not in the catalog', outside: !!(P[a] && P[a].outside) }));
  // Scale by how far off we were the last time the owner read Seller Central.
  const cal = lim.amazonUsed && lim.ourUsedThen ? capacity.calibration(lim.ourUsedThen, lim.amazonUsed) : 1;
  const cuft = {}; for (const p of prods) if (p.cuft > 0) cuft[p.asin] = p.cuft * cal;
  const sc = (v) => ({ standard: v.standard * cal, hazmat: v.hazmat * cal, aerosol: v.aerosol * cal, missing: v.missing });
  return { ok: true, limit: { standard: lim.standard || null, hazmat: lim.hazmat || null, aerosol: lim.aerosol || null, setAt: lim.setAt || null, standardRoom: lim.standardRoom ?? null, hazmatRoom: lim.hazmatRoom ?? null, aerosolRoom: lim.aerosolRoom ?? null, amazonUsed: lim.amazonUsed || null, amazonUsedAt: lim.amazonUsedAt || null,
      // Amazon refused a plan for a bucket after the room was entered: the figure is stale until re-entered.
      refused: lim.refused && (!lim.setAt || lim.refused.at > lim.setAt) ? lim.refused : null },
    cal, used: sc(used), prepped: sc(prep), pending: sc(pend), missing, cuft, kind, kindSrc, hazmat: prods.filter(p => kind[p.asin] !== 'standard').map(p => p.asin), stockAt: fbaR.rows[0] && fbaR.rows[0].updated_at,
    sizeJob: { running: sizeJob.running, step: sizeJob.step, result: sizeJob.result, error: sizeJob.error || null } };
}
app.get('/api/capacity', auth, async (req, res) => { res.json(await capacityNow()); });
// A package size typed by hand, when Amazon has none (inches; a measured box).
app.post('/api/capacity/size', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim().toUpperCase();
  const d = ['l', 'w', 'h'].map(k => Number(req.body && req.body[k]));
  if (!/^B0[A-Z0-9]{8}$/.test(asin)) return res.status(400).json({ ok: false, error: 'Not an ASIN.' });
  if (d.some(x => !(x > 0 && x <= 120))) return res.status(400).json({ ok: false, error: 'Length, width and height in inches, each between 0 and 120.' });
  const cuft = (d[0] * d[1] * d[2]) / 1728;
  const r = await pool.query('UPDATE inv_products SET cuft=$2, cuft_at=now(), cuft_error=NULL WHERE asin=$1', [asin, cuft]);
  if (!r.rowCount) await pool.query(`INSERT INTO inv_asin_sizes(asin, cuft, error, manual, at) VALUES($1,$2,NULL,true,now())
    ON CONFLICT (asin) DO UPDATE SET cuft=EXCLUDED.cuft, error=NULL, manual=true, at=now()`, [asin, cuft]);
  res.json({ ok: true, cuft });
});
// The owner's own call on a product's capacity bucket ('standard' |
// 'hazmat' | 'aerosol'), or null to go back to Amazon's word / the hazmat
// flag. Cubic feet only, no money, so the warehouse login is enough.
app.post('/api/capacity/storage-type', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim().toUpperCase();
  const t = req.body && req.body.type ? String(req.body.type) : null;
  if (!/^B0[A-Z0-9]{8}$/.test(asin)) return res.status(400).json({ ok: false, error: 'Not an ASIN.' });
  if (t && !capacity.KINDS.includes(t)) return res.status(400).json({ ok: false, error: 'Type must be standard, hazmat (flammable) or aerosol.' });
  const r = await pool.query('UPDATE inv_products SET storage_type=$2 WHERE asin=$1 RETURNING asin, name, hazmat, storage_type, storage_type_amz', [asin, t]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: 'Not in the catalog.' });
  res.json({ ok: true, asin, ...capacity.kindOf(r.rows[0]) });
});
// Dangerous-goods storage request (Admin → Checks → Hazmat storage; owner
// 10/30, Seller Support asked for "volume per unit (Cu Ft) × units = total"
// per ASIN). Each ASIN's size is asked from Amazon now (the same Catalog
// Items package size the capacity bar uses), falling back to the saved one;
// a fresh size is also saved on the product. Raw Amazon sizes, not scaled
// by the capacity bar's calibration: this goes to Amazon.
app.post('/api/hazmat-storage/calc', ownerAuth, async (req, res) => {
  const lines = (Array.isArray(req.body && req.body.lines) ? req.body.lines : [])
    .map(l => ({ asin: String(l.asin || '').trim().toUpperCase(), units: Number(l.units) }))
    .filter(l => /^B0[A-Z0-9]{8}$/.test(l.asin));
  if (!lines.length) return res.status(400).json({ ok: false, error: 'No ASINs with a quantity found.' });
  if (lines.length > 60) return res.status(400).json({ ok: false, error: 'Up to 60 ASINs at a time.' });
  const bad = lines.find(l => badQty(l.units));
  if (bad) return res.status(400).json({ ok: false, error: `${bad.asin}: quantity ${bad.units} doesn't look right.` });
  const asins = lines.map(l => l.asin);
  const saved = {}; for (const r of (await pool.query('SELECT asin, name, cuft::float AS cuft, hazmat FROM inv_products WHERE asin = ANY($1)', [asins])).rows) saved[r.asin] = r;
  let dims = {};
  try { dims = await getItemDimensions(asins); } catch (e) { dims = {}; }
  const names = {};
  try {
    const fba = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_inventory'")).rows[0] || {}).data || [];
    for (const f of fba) if (f.asin && f.name) names[f.asin] = f.name;
  } catch (e) {}
  const rows = [];
  for (const l of lines) {
    const d = dims[l.asin] || {};
    const size = d.error ? null : capacity.sizeInches(d.dimensions);
    let cuft = size ? (size.l * size.w * size.h) / 1728 : null, src = size ? 'amazon-' + size.which : null;
    if (cuft && saved[l.asin]) await pool.query('UPDATE inv_products SET cuft=$2, cuft_at=now(), cuft_error=NULL WHERE asin=$1', [l.asin, cuft]);
    if (!cuft && saved[l.asin] && saved[l.asin].cuft > 0) { cuft = saved[l.asin].cuft; src = 'saved'; }
    rows.push({ asin: l.asin, name: (saved[l.asin] && saved[l.asin].name) || names[l.asin] || null, hazmat: saved[l.asin] ? !!saved[l.asin].hazmat : null,
      units: l.units, size: size ? { l: +size.l.toFixed(2), w: +size.w.toFixed(2), h: +size.h.toFixed(2), which: size.which } : null,
      cuft, total: cuft ? cuft * l.units : null, src, error: cuft ? null : (d.error || 'Amazon has no size for this listing') });
  }
  res.json({ ok: true, rows, total: rows.reduce((n, r) => n + (r.total || 0), 0), units: rows.reduce((n, r) => n + r.units, 0), missing: rows.filter(r => !r.cuft).length });
});
// Owner sets the month's limits (from Seller Central → Capacity Monitor), and
// optionally what Seller Central says is used right now, to calibrate.
// Warehouse login is enough (owner's choice): it's cubic feet, no money.
app.post('/api/capacity/limit', auth, async (req, res) => {
  const b = req.body || {};
  const num = (v) => v === '' || v == null ? null : Number(v);
  let standard = num(b.standard), hazmat = num(b.hazmat), aerosol = num(b.aerosol);
  const amazonUsed = num(b.amazonUsed), stdRoom = num(b.standardRoom), hazRoom = num(b.hazmatRoom), aerRoom = num(b.aerosolRoom);
  for (const v of [standard, hazmat, aerosol, amazonUsed, stdRoom, hazRoom, aerRoom]) if (v != null && !(v >= 0 && v < 1e7)) return res.status(400).json({ ok: false, error: 'Enter cubic feet as a number.' });
  // Seller Central's Capacity Monitor shows "Maximum shipment": the room LEFT
  // (limit minus stock at Amazon and on the way). The owner typed that 470 as
  // the limit and the bar read 299% full. Room left is what's entered now; the
  // limit is worked out as what the app counts right now + that room.
  if (stdRoom != null || hazRoom != null || aerRoom != null) {
    const c = await capacityNow();
    if (stdRoom != null) standard = Math.round((c.used.standard + stdRoom) * 100) / 100;
    if (hazRoom != null) hazmat = Math.round((c.used.hazmat + hazRoom) * 100) / 100;
    if (aerRoom != null) aerosol = Math.round((c.used.aerosol + aerRoom) * 100) / 100;
  }
  const prev = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_capacity'")).rows[0];
  const data = Object.assign({}, prev ? prev.data : {}, { standard, hazmat, aerosol, setAt: new Date().toISOString(),
    standardRoom: stdRoom, hazmatRoom: hazRoom, aerosolRoom: aerRoom });
  if (amazonUsed != null) {
    // Store our own figure at the same moment, so the ratio compares like with like.
    const c = await capacityNow();
    data.amazonUsed = amazonUsed; data.amazonUsedAt = new Date().toISOString();
    data.ourUsedThen = c.cal ? c.used.standard / c.cal : c.used.standard;
  }
  await saveCache('fba_capacity', data);
  res.json(await capacityNow());
});

// ============================================================
// PLANNING DATA — feeds Admin → Send Next and Suggested Orders (CosmoProf).
// Owner only: includes our sales and costs. The screens do the arithmetic
// (so the settings can be changed live); this returns the inputs:
//   listings: every sellable listing (singles and duos) with its stock at
//             Amazon, on the way, queued in prep, and demand from both our
//             own sales (velocity) and Keepa's market figure;
//   bottles:  every physical bottle with warehouse stock, what's free, its
//             cost and its Cosmoprof item number(s).
// ============================================================
// Our real units per listing over 30 Pacific days, from the order pulls
// (inv_sales_asin_daily, counted like Seller Central). SmartScout's figures
// are "estimated 30 day" as of the export, so ours covers the same 30 days:
// ending on the day the latest SmartScout seller file was uploaded (today
// when there is none). Owner 10/23: never SmartScout's guess for our own
// sales, and ours updates with every new upload. null when the saved days
// don't reach back that far yet: callers fall back to velocity.
async function ourLast30() {
  const r = await pool.query(`WITH t AS (SELECT COALESCE((SELECT MAX(uploaded_at) FROM inv_ss_uploads WHERE kind='seller'), now()) AS at),
      e AS (SELECT LEAST((t.at AT TIME ZONE 'America/Los_Angeles')::date, (now() AT TIME ZONE 'America/Los_Angeles')::date) AS end_day FROM t)
    SELECT e.end_day, (SELECT MIN(day) FROM inv_sales_asin_daily) <= e.end_day - 29 AS ok,
      (SELECT json_object_agg(asin, units) FROM (SELECT s.asin, SUM(s.units)::int AS units FROM inv_sales_asin_daily s
        WHERE s.day > e.end_day - 30 AND s.day <= e.end_day GROUP BY s.asin) x) AS by
    FROM e`);
  const x = r.rows[0];
  return x && x.ok ? (x.by || {}) : null;
}
app.get('/api/plan/data', ownerAuth, async (req, res) => { res.json(await buildPlanData()); });
async function buildPlanData() {
  const cache = async (k) => { const r = await pool.query('SELECT data, updated_at FROM inv_cache WHERE cache_key=$1', [k]); return r.rows[0] || null; };
  const [fbaC, mktC, velC, rsC] = await Promise.all([cache('fba_inventory'), cache('market_data'), cache('velocity'), cache('amazon_restock')]);
  const restock = (rsC && rsC.data) || { bySku: {}, byAsin: {} };
  const fba = {}; for (const f of ((fbaC && fbaC.data) || [])) fba[f.asin] = f;
  const mkt = {}; for (const m of ((mktC && mktC.data) || [])) mkt[m.asin] = m;
  const velDays = (velC && velC.data && velC.data.days) || 30;
  let sellerId = null;
  try { sellerId = await ourSellerId(); } catch (e) { console.error('[Plan] seller id lookup failed:', e.message); }
  const velBySku = {}, velByAsin = {};
  for (const v of ((velC && velC.data && velC.data.items) || [])) {
    if (v.sku) velBySku[v.sku] = v;
    if (v.asin) velByAsin[v.asin] = (velByAsin[v.asin] || 0) + (v.sold || 0);
  }
  const prods = (await pool.query(`
    SELECT p.asin, p.sku, p.name, p.image, p.location, p.fnsku,
           -- Order screens plan at the NON-SALE price: the owner's own figure,
           -- else the highest price in the last 12 months, else the average.
           COALESCE(p.regular_cost_manual, p.regular_cost, p.avg_cost, p.unit_cost) AS unit_cost,
           p.avg_cost, p.regular_cost_manual,
           COALESCE(s.onhand,0)::int AS onhand, COALESCE(s.transit,0)::int AS transit
    FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin`)).rows;
  const bundles = (await pool.query('SELECT bundle_asin, component_asin, COALESCE(qty,1)::int AS qty FROM inv_bundles')).rows;
  const comps = {}; for (const b of bundles) (comps[b.bundle_asin] = comps[b.bundle_asin] || []).push({ asin: b.component_asin, per: b.qty });
  const prepped = {}; for (const r of (await pool.query('SELECT asin, qty FROM inv_prepped')).rows) prepped[r.asin] = r.qty;
  const pending = {}; for (const r of (await pool.query('SELECT asin, SUM(qty)::int AS q FROM inv_pending_prep GROUP BY asin')).rows) pending[r.asin] = r.q;
  const cosmo = {}; for (const r of (await pool.query('SELECT cosmo_num, asin FROM inv_cosmo_map WHERE asin IS NOT NULL')).rows) (cosmo[r.asin] = cosmo[r.asin] || []).push(r.cosmo_num);
  // Days with a stock snapshot in the sales window, and how many had sellable stock.
  const snap = {};
  for (const r of (await pool.query(`SELECT asin, COUNT(*)::int AS known, COUNT(*) FILTER (WHERE fulfillable > 0)::int AS in_stock
      FROM inv_fba_daily WHERE day > CURRENT_DATE - $1::int GROUP BY asin`, [velDays])).rows) snap[r.asin] = { known: r.known, inStock: r.in_stock };
  const ssBrand = await ssBrandRows();
  const ssSellers = await ssSellerFiles();
  const real30 = await ourLast30();
  // Live Amazon prices from the last Inventory Value pull (SP-API). SmartScout
  // prices aren't used for profit: they're often captured during a sale.
  const amzPrice = {};
  const valC = await cache('inventory_value');
  for (const v of ((valC && valC.data) || [])) if (v.asin && v.amazon_price != null) amzPrice[v.asin] = Number(v.amazon_price);

  // Bottles committed to prep (single work orders + prepped, and duos × per)
  const committed = {};
  const addC = (a, n) => { committed[a] = (committed[a] || 0) + n; };
  for (const a in prepped) { if (comps[a]) comps[a].forEach(c => addC(c.asin, prepped[a] * c.per)); else addC(a, prepped[a]); }
  for (const a in pending) { if (comps[a]) comps[a].forEach(c => addC(c.asin, pending[a] * c.per)); else addC(a, pending[a]); }

  const listings = [], bottles = [];
  for (const p of prods) {
    const f = fba[p.asin] || {}, m = mkt[p.asin] || {};
    const isDuo = !!comps[p.asin];
    const ourSold = (p.sku && velBySku[p.sku] ? velBySku[p.sku].sold : null) ?? (velByAsin[p.asin] ?? null);
    const est = estimateShare(m, sellerId);
    listings.push({
      asin: p.asin, sku: p.sku, name: p.name, image: p.image, fnsku: p.fnsku, isDuo,
      components: comps[p.asin] || [{ asin: p.asin, per: 1 }],
      atAmazon: Math.max(f.fba_onhand || 0, f.fba_fulfillable || 0), onTheWay: f.fba_inbound || 0,
      queued: (prepped[p.asin] || 0) + (pending[p.asin] || 0),
      keepaMonthly: m.monthlySold ?? null, amazonHasBuyBox: !!m.amazonHasBuyBox,
      price: m.buyBoxPrice ?? null, pickPackFee: m.pickPackFee ?? null, referralPct: m.referralPct ?? null,
      ourSold, ourDays: velDays,
      // Our slice of the listing (lib/demand.js): measured from our sales when
      // we have them, else estimated from the Buy Box split.
      shareEst: est.share, shareSrc: est.src, amazonBuyBoxPct: est.amazonPct, sellers3P: est.sellers3P, ourBuyBoxPct: est.ourPct,
      shareMeasured: measuredShare(ourSold != null ? ourSold * 30 / velDays : null, m.monthlySold),
      amazonOOS: m.amazonOOS ?? null,
      ss: ssListing(ssBrand[p.asin], m, ssSellers, true),
      // Each seller's units / month on this listing, by short label (US, Hyp…).
      // Amazon's Buy Box price from our Seller API (Inventory Value pull).
      amazonPrice: amzPrice[p.asin] ?? null,
      // Amazon's restock recommendation for this listing (daily sync), for comparison only.
      amazonRestock: (p.sku && restock.bySku[p.sku]) || restock.byAsin[p.asin] || null,
      ssSellers: ssSellers.reduce((o, sl) => {
        // US is always our real sales (last 30 days, as SmartScout's window);
        // SmartScout's file for us left out listings we sell (owner 10/23).
        if (sl.isUs) { const m = real30 ? (real30[p.asin] || 0) : (ourSold != null ? ourSold * 30 / velDays : null); if (m != null) o[sl.abbr] = m; return o; }
        const r = sl.by[p.asin];
        if (r) o[sl.abbr] = smartscout.sellerUnitsOn(ssBrand[p.asin] ? ssBrand[p.asin].units : null, r);
        return o;
      }, {}),
    });
    // The four demand signals for Rec. Order (lib/forecast.js), monthly units
    // for OUR sales of this listing; null = no data for that signal.
    {
      const L = listings[listings.length - 1];
      const share = L.shareMeasured != null ? L.shareMeasured : L.shareEst;
      L.snap = snap[p.asin] || { known: 0, inStock: 0 };
      L.signals = {
        instock: forecast.inStockMonthly(ourSold, velDays, L.snap),
        ours: ourSold != null ? ourSold * 30 / velDays : null,
        keepa: m.monthlySold != null && share != null ? m.monthlySold * share : null,
        fair: L.ss ? L.ss.fair : null,
      };
    }
    if (!isDuo) bottles.push({
      asin: p.asin, name: p.name, image: p.image, location: p.location, onhand: p.onhand, transit: p.transit,
      free: Math.max(0, p.onhand - (committed[p.asin] || 0)),
      unitCost: p.unit_cost != null ? Number(p.unit_cost) : null, cosmo: cosmo[p.asin] || [],
      avgCost: p.avg_cost != null ? Number(p.avg_cost) : null, costManual: p.regular_cost_manual != null,
    });
  }
  // Log today's signals (once a day per listing and signal). 'ours' is only
  // logged while the sales figure is fresh, since it's also the answer the
  // older predictions are scored against.
  let model = { weights: { ...forecast.PRIOR_WEIGHTS }, stats: {}, learned: false };
  try {
    const salesFresh = velC && velC.updated_at && (Date.now() - new Date(velC.updated_at).getTime()) < 3 * 86400000;
    const a = [], sg = [], mo = [];
    for (const L of listings) for (const k of forecast.SIGNALS) {
      const v = L.signals && L.signals[k];
      if (v == null || !isFinite(v) || (k === 'ours' && !salesFresh)) continue;
      a.push(L.asin); sg.push(k); mo.push(Math.round(v * 100) / 100);
    }
    if (a.length) await pool.query(`INSERT INTO inv_forecast_log(asin, signal, monthly)
      SELECT * FROM unnest($1::text[], $2::text[], $3::numeric[]) ON CONFLICT (asin, signal, taken_on) DO NOTHING`, [a, sg, mo]);
    // Score predictions made 25–35 days before a logged 'ours' figure.
    const sc = await pool.query(`
      SELECT p.signal, p.monthly::float AS pred, act.monthly::float AS actual
      FROM inv_forecast_log p
      JOIN LATERAL (SELECT monthly FROM inv_forecast_log a
                    WHERE a.asin = p.asin AND a.signal = 'ours'
                      AND a.taken_on BETWEEN p.taken_on + 25 AND p.taken_on + 35
                    ORDER BY abs(a.taken_on - (p.taken_on + 30)) LIMIT 1) act ON true
      WHERE p.taken_on >= CURRENT_DATE - 240 AND NOT (p.monthly = 0 AND act.monthly = 0)`);
    model = forecast.learnWeights(sc.rows);
    const first = await pool.query('SELECT MIN(taken_on) AS d FROM inv_forecast_log');
    model.since = first.rows[0] && first.rows[0].d;
  } catch (e) { console.error('[Plan] forecast log/learn failed:', e.message); }
  // THE demand number (monthly units we'll sell), used by Send Next, Rec.
  // Order, Pending Prep and On Hand alike so they never disagree.
  // 75% of the other sellers' average when SmartScout has it (forecast.peerRate):
  // the owner's rule is to never over-send, and our own sales undercount a
  // listing we haven't kept in stock. No seller data → our own blend.
  const peers = ssSellers.filter(sl => !sl.isUs);
  for (const L of listings) {
    const b = forecast.blend(forecast.blendSignals(L.signals, { atAmazon: L.atAmazon, snapKnown: L.snap.known }), model.weights);
    const v = peers.filter(sl => sl.by[L.asin]).map(sl => smartscout.sellerUnitsOn(ssBrand[L.asin] ? ssBrand[L.asin].units : null, sl.by[L.asin])).filter(x => x != null && isFinite(x));
    const f = forecast.peerRate(b, v.length ? v.reduce((t, x) => t + x, 0) / v.length : null);
    L.demand = { monthly: f.monthly, used: f.used, ...(f.peers ? { peers: true, blend: f.blend, peerAvg: f.peerAvg } : {}) };
  }
  let checkIn = null;
  try { checkIn = await checkinNow(); } catch (e) { console.error('[Plan] check-in stats failed:', e.message); }
  return { ok: true, listings, bottles, forecast: model, checkIn,
    sellerId, amazonPriceAt: valC && valC.updated_at, ssSellers: ssSellers.map(sl => ({ abbr: sl.abbr, name: sl.seller, isUs: sl.isUs, uploadedAt: sl.uploadedAt })),
    asOf: { amazon: fbaC && fbaC.updated_at, keepa: mktC && mktC.updated_at, sales: velC && velC.updated_at, salesDays: velDays, restock: rsC && rsC.updated_at } };
}
// The demand number per listing for the warehouse screens (Pending Prep
// days covered, On Hand FBA cover). Warehouse auth by the owner's choice
// for the current staff (see CLAUDE.md). Cached 10 minutes: building it
// reads every product and scores the forecast log.
let demandCache = null;
app.get('/api/demand', auth, async (req, res) => {
  if (!demandCache || Date.now() - demandCache.at > 10 * 60000) {
    const d = await buildPlanData();
    const demand = {};
    for (const L of d.listings) if (L.demand && L.demand.monthly != null) demand[L.asin] = { monthly: Math.round(L.demand.monthly * 10) / 10, used: L.demand.used,
      ...(L.demand.peers ? { peers: true, blend: L.demand.blend != null ? Math.round(L.demand.blend * 10) / 10 : null,
        peerAvg: L.demand.peerAvg != null ? Math.round(L.demand.peerAvg * 10) / 10 : null } : {}) };
    demandCache = { at: Date.now(), body: { ok: true, demand, learned: !!(d.forecast && d.forecast.learned), since: d.forecast && d.forecast.since } };
  }
  res.json(demandCache.body);
});

// ============================================================
// SMART SCOUT — owner uploads SmartScout CSV exports (brand and seller), and
// the Smart Scout screens show the pie Amazon leaves and our slice of it.
// Parsing and the pie math live in lib/smartscout.js. Owner only: it's
// sales data, ours and our competitors'.
// ============================================================
async function ssBrandRows() {
  const r = await pool.query("SELECT id, uploaded_at, rows FROM inv_ss_uploads WHERE kind='brand' ORDER BY uploaded_at, id");
  return smartscout.mergeRows(r.rows);
}
// sellerFiles (from ssSellerFiles) correct Amazon's share and the seller
// count on the listing; carried = we sell it, so we're one of the sellers.
function ssListing(ss, m, sellerFiles, carried) {
  if (!ss) return null;
  let bbSum = 0, seen = 0, usSeen = false;
  for (const sl of (sellerFiles || [])) {
    const r = sl.by[ss.asin]; if (!r) continue;
    seen++; if (sl.isUs) usSeen = true;
    if (r.buyBoxPct != null) bbSum += r.buyBoxPct;
  }
  if (carried && !usSeen && seen) seen++;
  const pie = smartscout.pieFor(ss, m, { bbSum, sellersSeen: seen });
  if (!pie) return null;
  return Object.assign(pie, { price: ss.price, fbaSellers: ss.fbaSellers, amazonInStock: ss.amazonInStock,
    newSellerShare: ss.newSellerShare, growth1m: ss.growth1m, refreshed: ss.refreshed, uploadedAt: ss.uploadedAt });
}

// Which seller is us. Set by ticking "This is us" on an upload; until then
// our SmartScout storefront name. Compared loosely (sellerKey).
const SS_US_DEFAULT = 'Beauty is...Urban Bliss Salon';
async function ssUsName() {
  const r = await pool.query("SELECT data FROM inv_cache WHERE cache_key='ss_us_seller'");
  return (r.rows[0] && r.rows[0].data && r.rows[0].data.name) || SS_US_DEFAULT;
}

// kind 'auto' (the default) reads it from the columns: Products export =
// brand, Offers export = seller. The seller's name comes from the file name
// when it isn't typed.
app.post('/api/smartscout/upload', ownerAuth, upload.array('file', 20), async (req, res) => {
  const want = String(req.body.kind || 'auto');
  if (!['auto', 'brand', 'seller'].includes(want)) return res.status(400).json({ ok: false, error: 'Bad file type.' });
  const typed = String(req.body.seller || '').trim().slice(0, 80);
  const isUs = String(req.body.isUs) === 'true';
  if (!req.files || !req.files.length) return res.status(400).json({ ok: false, error: 'No file attached.' });
  const results = [];
  for (const f of req.files) {
    try {
      const p = smartscout.parseSmartScout(f.buffer.toString('utf8'));
      if (!p.rows.length) throw new Error('No product rows found.');
      const kind = want === 'auto' ? p.kind : want;
      const seller = kind === 'seller' ? (typed || smartscout.sellerFromFilename(f.originalname)) : null;
      if (kind === 'seller' && !seller) throw new Error('Seller file: type the seller\'s name (it isn\'t in the file name).');
      if (kind === 'seller' && isUs) await saveCache('ss_us_seller', { name: seller });
      const ins = await pool.query(
        'INSERT INTO inv_ss_uploads(kind, seller, is_us, filename, row_count, mapped, rows) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [kind, seller, kind === 'seller' && isUs, f.originalname, p.rows.length, JSON.stringify(p.mapped), JSON.stringify(p.rows)]);
      const brands = [...new Set(p.rows.map(r => r.brand).filter(Boolean))];
      results.push({ file: f.originalname, ok: true, id: ins.rows[0].id, kind, seller, rows: p.rows.length, skipped: p.skipped, brands, columns: Object.keys(p.mapped) });
    } catch (e) {
      results.push({ file: f.originalname, ok: false, error: e.message });
    }
  }
  // Our side of the comparison is our real sales for the same 30 days, so
  // pull today's orders now (the morning sync may be hours old).
  let salesUpdate = false;
  if (results.some(r => r.ok && r.kind === 'seller') && !salesJob.running) { startSalesPull(false); salesUpdate = true; }
  res.json({ ok: results.every(r => r.ok), results, salesUpdate });
});

// Latest seller file per seller (names compared loosely), us first, each
// with a short label for table columns and its rows by ASIN.
async function ssSellerFiles() {
  const sel = await pool.query("SELECT seller, filename, uploaded_at, rows FROM inv_ss_uploads WHERE kind='seller' ORDER BY uploaded_at, id");
  const usKey = smartscout.sellerKey(await ssUsName());
  const by = {};
  for (const u of sel.rows) by[smartscout.sellerKey(u.seller)] = u;
  const list = Object.entries(by).map(([k, u]) => {
    const isUs = k === usKey, rows = {};
    for (const r of (u.rows || [])) rows[r.asin] = r;
    return { seller: u.seller, isUs, abbr: smartscout.sellerAbbr(u.seller, isUs), filename: u.filename, uploadedAt: u.uploaded_at, by: rows };
  });
  list.sort((a, b) => (b.isUs - a.isUs) || a.abbr.localeCompare(b.abbr));
  // Two sellers with the same initials: number the later ones.
  const seen = {};
  for (const sl of list) { seen[sl.abbr] = (seen[sl.abbr] || 0) + 1; if (seen[sl.abbr] > 1) sl.abbr += seen[sl.abbr]; }
  return list;
}

// The owner's non-sale price for one product (null clears it). Duos made of
// it are re-costed from their bottles.
app.post('/api/products/:asin/regular-cost', ownerAuth, async (req, res) => {
  const asin = String(req.params.asin || '').trim().toUpperCase();
  const raw = req.body ? req.body.cost : undefined;
  const cost = raw === null || raw === '' ? null : Number(raw);
  if (cost !== null && !(cost > 0 && cost < 10000)) return res.status(400).json({ ok: false, error: 'Enter a price above $0.' });
  const r = await pool.query('UPDATE inv_products SET regular_cost_manual=$1 WHERE asin=$2', [cost, asin]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: 'Product not found' });
  try { await recomputeCosts(); } catch (e) { console.error('[Costs] reblend after manual regular cost failed:', e.message); }
  res.json({ ok: true, asin, cost });
});

// Smart Scout selections: ticked on Smart Scout Orders (owner), read by the
// On Hand filter (warehouse). Only ASINs — no sales or cost data — so the
// warehouse login is enough, and clearing them from On Hand works for staff.
// AVG per listing for On Hand → ⭐ Smart Scout selections: what the OTHER
// sellers (not us) sell of it per month, averaged over those whose SmartScout
// file lists it. Same figure as the AVG column on Smart Scout Orders.
// Warehouse auth, not ownerAuth: the owner chose to show it to the current
// staff (three people, family/friends). Revisit with per-person PINs (#10).
app.get('/api/ss-avg', auth, async (req, res) => {
  const ssBrand = await ssBrandRows();
  const others = (await ssSellerFiles()).filter(sl => !sl.isUs);
  const avg = {};
  const asins = new Set(others.flatMap(sl => Object.keys(sl.by)));
  for (const a of asins) {
    const v = others.filter(sl => sl.by[a]).map(sl => smartscout.sellerUnitsOn(ssBrand[a] ? ssBrand[a].units : null, sl.by[a])).filter(x => x != null);
    if (!v.length) continue;
    // sold/nSold: the average of the sellers that actually sell it, no
    // discount (FBA Inventory's days covered; owner: "don't underestimate,
    // go off the real average"). avg keeps a 0-seller in, for older screens.
    const sa = sellerAverage(v);
    // by: each other seller's own figure (SB 89 · SD 74 under the average on
    // Pending Prep, owner 10/23). Other sellers only, like the average.
    const by = {};
    for (const sl of others) if (sl.by[a]) { const u = smartscout.sellerUnitsOn(ssBrand[a] ? ssBrand[a].units : null, sl.by[a]); if (u != null) by[sl.abbr] = Math.round(u); }
    avg[a] = { avg: v.reduce((t, x) => t + x, 0) / v.length, n: v.length, sold: sa.avg, nSold: sa.n, by };
  }
  // all: per listing, what one third-party seller sells a month counting
  // EVERY 3P seller on it (owner 11/4: "this is the 3P avg for all 3P
  // sellers"): the pie ÷ the 3P seller count (lib/smartscout allSellersAvg).
  // avg above only covers the sellers we have files for (3 of them), so most
  // listings showed — and an offer that doesn't move made it ~0. Shown as
  // "3P avg" on Pending Prep and Prepped & Ready; avg stays for the screens
  // and forecasts that read it.
  const all = {}, why = {}, total = {};
  try {
    const mktC = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='market_data'")).rows[0];
    const mkt = {}; for (const m of ((mktC && mktC.data) || [])) mkt[m.asin] = m;
    const sellerFiles = await ssSellerFiles();
    const carriedRows = (await pool.query('SELECT asin, name FROM inv_products WHERE COALESCE(is_part,false)=false')).rows;
    const carried = new Set(carriedRows.map(r => r.asin));
    for (const a of new Set([...Object.keys(ssBrand), ...Object.keys(mkt)])) {
      const ss = ssBrand[a];
      let seen = 0, usSeen = false, bbSum = 0;
      for (const sl of sellerFiles) { const r = sl.by[a]; if (!r) continue; seen++; if (sl.isUs) usSeen = true; if (r.buyBoxPct != null) bbSum += r.buyBoxPct; }
      if (carried.has(a) && !usSeen && seen) seen++;   // as ssListing counts us
      const r = smartscout.allSellersAvg(ss, mkt[a], { bbSum, sellersSeen: seen });
      if (r && r.avg > 0) all[a] = { avg: Math.round(r.avg * 10) / 10, sellers: r.sellers, pie: Math.round(r.pie), src: r.src };
    }
    // why: for each listing we carry that has no 3P avg, the reason, so the
    // cell says it instead of a bare dash (owner 11/30).
    for (const a of carried) if (!all[a]) why[a] = smartscout.whyNo3P(ssBrand[a], mkt[a]);
    // total: a listing that isn't Paul Mitchell (owner 12/2, Ardell / Beauty
    // Secrets: the JPMS sellers don't sell these, so a 3P avg says nothing):
    // the whole listing's sales a month (Keepa), its seller count and
    // Amazon's Buy Box share. units null = Keepa has no sales figure for it.
    for (const r of carriedRows) {
      const k = mkt[r.asin];
      if (!k || smartscout.isJpms(!!ssBrand[r.asin], k.brand, r.name)) continue;
      const L = smartscout.listingSales(k);
      total[r.asin] = { units: L ? L.units : null, src: L ? L.src : null, sellers: k.offerCount != null ? Number(k.offerCount) : null,
        amazonPct: k.amazonBuyBoxPct != null ? Math.round(Number(k.amazonBuyBoxPct)) : null };
    }
  } catch (e) { console.error('[ss-avg] all-sellers average failed:', e.message); }
  res.json({ ok: true, avg, all, why, total, sellers: others.map(sl => sl.abbr) });
});
// Our real units per listing over the same 30 days as the SmartScout figures
// beside it (ourLast30), for Pending Prep's "You sold" column. Owner-approved
// exception (10/24, "show to everyone"): warehouse login, like /api/ss-avg,
// units only, no money.
app.get('/api/our-sold30', auth, async (req, res) => {
  // ?to=today: the real last 30 days, plus how many of them each listing had
  // stock at Amazon (owner 11/4 on Prepped & Ready: "sold and 3P avg are
  // mostly zero". The default window ends on the last Smart Scout upload, to
  // line up with their figures, so it could be weeks old; and a listing with
  // nothing at Amazon can't sell, which "In stock" makes plain).
  if (req.query.to === 'today') {
    const r = (await pool.query(`WITH e AS (SELECT (now() AT TIME ZONE 'America/Los_Angeles')::date AS d)
      SELECT to_char(e.d,'YYYY-MM-DD') AS end_day,
        (SELECT json_object_agg(asin, u) FROM (SELECT asin, SUM(units)::int AS u FROM inv_sales_asin_daily, e WHERE day > e.d - 30 AND day <= e.d GROUP BY asin) x) AS sold,
        (SELECT MIN(day) <= e.d - 29 FROM inv_sales_asin_daily) AS full,
        (SELECT COUNT(DISTINCT day)::int FROM inv_fba_daily, e WHERE day > e.d - 30 AND day <= e.d) AS snap_days,
        (SELECT json_object_agg(asin, n) FROM (SELECT asin, COUNT(*)::int AS n FROM inv_fba_daily, e WHERE day > e.d - 30 AND day <= e.d AND COALESCE(fulfillable,0) > 0 GROUP BY asin) y) AS in_stock
      FROM e`)).rows[0];
    return res.json({ ok: true, sold: r.sold || {}, endDay: r.end_day, full: !!r.full, snapDays: r.snap_days || 0, inStock: r.in_stock || {} });
  }
  const real30 = await ourLast30();
  if (real30) return res.json({ ok: true, sold: real30, src: 'orders' });
  // Fewer than 30 saved days: the velocity window, per month.
  const velC = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='velocity'")).rows[0];
  const days = (velC && velC.data && velC.data.days) || 30, sold = {};
  for (const v of ((velC && velC.data && velC.data.items) || [])) if (v.asin) sold[v.asin] = (sold[v.asin] || 0) + (v.sold || 0) * 30 / days;
  for (const a in sold) sold[a] = Math.round(sold[a]);
  res.json({ ok: true, sold, src: 'velocity' });
});
app.get('/api/ss-picks', auth, async (req, res) => {
  const r = await pool.query('SELECT asin FROM inv_ss_picks ORDER BY picked_at');
  res.json({ ok: true, asins: r.rows.map(x => x.asin) });
});
app.post('/api/ss-picks', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(asin)) return res.status(400).json({ ok: false, error: 'Bad ASIN' });
  if (req.body.on === false) await pool.query('DELETE FROM inv_ss_picks WHERE asin=$1', [asin]);
  else await pool.query('INSERT INTO inv_ss_picks(asin) VALUES($1) ON CONFLICT (asin) DO NOTHING', [asin]);
  const r = await pool.query('SELECT asin FROM inv_ss_picks ORDER BY picked_at');
  res.json({ ok: true, asins: r.rows.map(x => x.asin) });
});
app.delete('/api/ss-picks', auth, async (req, res) => {
  const r = await pool.query('DELETE FROM inv_ss_picks');
  res.json({ ok: true, cleared: r.rowCount, asins: [] });
});

// Mark which seller is us (from the Sellers table).
app.post('/api/smartscout/us', ownerAuth, async (req, res) => {
  const name = String((req.body && req.body.seller) || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ ok: false, error: 'No seller name.' });
  await saveCache('ss_us_seller', { name });
  res.json({ ok: true, name });
});

app.get('/api/smartscout/uploads', ownerAuth, async (req, res) => {
  const usKey = smartscout.sellerKey(await ssUsName());
  const r = await pool.query(`SELECT id, kind, seller, filename, row_count, mapped, uploaded_at,
      (SELECT array_agg(DISTINCT x->>'brand') FROM jsonb_array_elements(rows) x) AS brands
    FROM inv_ss_uploads ORDER BY uploaded_at DESC, id DESC`);
  r.rows.forEach(u => { u.is_us = u.kind === 'seller' && smartscout.sellerKey(u.seller) === usKey; });
  res.json({ ok: true, uploads: r.rows });
});

app.delete('/api/smartscout/uploads/:id', ownerAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!(id > 0)) return res.status(400).json({ ok: false, error: 'Bad id' });
  const r = await pool.query('DELETE FROM inv_ss_uploads WHERE id=$1', [id]);
  res.json({ ok: r.rowCount === 1 });
});

// Everything the pie screen needs: every brand listing with its pie, which
// ones we carry, our sales per listing, and each seller file's listings.
app.get('/api/smartscout/data', ownerAuth, async (req, res) => {
  const cache = async (k) => { const r = await pool.query('SELECT data, updated_at FROM inv_cache WHERE cache_key=$1', [k]); return r.rows[0] || null; };
  const [mktC, velC] = await Promise.all([cache('market_data'), cache('velocity')]);
  const mkt = {}; for (const m of ((mktC && mktC.data) || [])) mkt[m.asin] = m;
  const velDays = (velC && velC.data && velC.data.days) || 30;
  const velBySku = {}, velByAsin = {};
  for (const v of ((velC && velC.data && velC.data.items) || [])) {
    if (v.sku) velBySku[v.sku] = v;
    if (v.asin) velByAsin[v.asin] = (velByAsin[v.asin] || 0) + (v.sold || 0);
  }
  const prods = (await pool.query('SELECT asin, sku, name, image FROM inv_products')).rows;
  const ours = {}, real30 = await ourLast30();
  for (const p of prods) {
    const sold = (p.sku && velBySku[p.sku] ? velBySku[p.sku].sold : null) ?? (velByAsin[p.asin] ?? null);
    // Last 30 days, the same window as SmartScout's estimates beside it.
    ours[p.asin] = { name: p.name, image: p.image, monthly: real30 ? (real30[p.asin] || 0) : (sold != null ? sold * 30 / velDays : null) };
  }
  const brand = await ssBrandRows();
  const sellerFiles = await ssSellerFiles();
  const listings = Object.values(brand).map(ss => ({
    asin: ss.asin, title: ss.title, brand: ss.brand, subcategory: ss.subcategory, parentAsin: ss.parentAsin, revenue: ss.revenue ?? null,
    carried: !!ours[ss.asin], ourMonthly: ours[ss.asin] ? ours[ss.asin].monthly : null,
    pie: ssListing(ss, mkt[ss.asin], sellerFiles, !!ours[ss.asin]),
  }));
  const sel = await pool.query("SELECT id, seller, filename, uploaded_at, rows FROM inv_ss_uploads WHERE kind='seller' ORDER BY uploaded_at, id");
  const usKey = smartscout.sellerKey(await ssUsName());
  const sellers = {};
  for (const u of sel.rows) {
    // Latest file per seller wins (names compared loosely).
    sellers[smartscout.sellerKey(u.seller)] = { seller: u.seller, isUs: smartscout.sellerKey(u.seller) === usKey, filename: u.filename, uploadedAt: u.uploaded_at,
      rows: (u.rows || []).map(r => ({ asin: r.asin, title: r.title ?? null, brand: r.brand ?? null, units: r.sellerUnits ?? null, revenue: r.sellerRevenue ?? null, buyBoxPct: r.buyBoxPct ?? null, price: r.price ?? null, fba: r.fba ?? null })) };
  }
  // Our sales (and name/photo) on every product a seller file lists, for the
  // seller-by-seller view — seller files include listings no brand file has.
  const oursOnSellers = {};
  for (const s of Object.values(sellers)) for (const r of s.rows) if (ours[r.asin] && !oursOnSellers[r.asin]) oursOnSellers[r.asin] = ours[r.asin];
  const hid = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='ss_attack_hidden'")).rows[0];
  const hidden = (hid && hid.data) || { asins: [], brands: [] };
  res.json({ ok: true, listings, sellers: Object.values(sellers), ours: oursOnSellers, hidden, salesDays: velDays,
    salesReport: (velC && velC.data && velC.data.report) || null,
    asOf: { keepa: mktC && mktC.updated_at, sales: velC && velC.updated_at } });
});

// Attack list: ASINs and brands the owner doesn't care about (e.g. sellers'
// non-Paul Mitchell products). Hidden for every seller; can be restored.
app.post('/api/smartscout/hidden', ownerAuth, async (req, res) => {
  const clean = (a, re) => [...new Set((Array.isArray(a) ? a : []).map(x => String(x || '').trim()).filter(x => re.test(x)))].slice(0, 2000);
  const data = { asins: clean(req.body.asins, /^[A-Z0-9]{10}$/i).map(x => x.toUpperCase()), brands: clean(req.body.brands, /^.{1,80}$/) };
  await saveCache('ss_attack_hidden', data);
  res.json({ ok: true, hidden: data });
});

// "Check with Amazon" for one product: ask Amazon about its SKUs right now
// and show the raw answer next to what the app has saved. For tracking down
// a card that disagrees with Seller Central.
app.get('/api/amazon-check/:asin', auth, async (req, res) => {
  const asin = String(req.params.asin || '').trim();
  const p = await pool.query('SELECT asin, sku, name FROM inv_products WHERE asin=$1', [asin]);
  const m = await pool.query('SELECT sku FROM inv_sku_map WHERE asin=$1', [asin]);
  const skus = [...new Set([...(p.rows[0] && p.rows[0].sku ? [p.rows[0].sku] : []), ...m.rows.map(r => r.sku)].filter(Boolean))];
  let amazon = null, amazonError = null;
  if (skus.length) {
    try {
      const r = await getFbaInventory(null, skus);
      amazon = Object.values(r).map(x => ({ sku: x.sku, asin: x.asin, fnsku: x.fnSku, onHand: x.onHand, available: x.fulfillable, inbound: x.inbound, total: x.total }));
    } catch (e) { amazonError = e.message; }
  }
  let saved = null, lastPull = null;
  try {
    const c = await pool.query("SELECT data, updated_at FROM inv_cache WHERE cache_key='fba_inventory'");
    if (c.rows.length) saved = (c.rows[0].data || []).find(x => x.asin === asin) || null;
    const s = await pool.query("SELECT data, updated_at FROM inv_cache WHERE cache_key='fba_by_sku'");
    if (s.rows.length) lastPull = { at: s.rows[0].updated_at, pages: s.rows[0].data.pages, skus: s.rows[0].data.skus,
      seen: skus.map(k => ({ sku: k, inLastPull: !!(s.rows[0].data.bySku || {})[k], asMsg: ((s.rows[0].data.bySku || {})[k] || {}).asin || null })) };
  } catch (e) {}
  res.json({ ok: true, asin, name: p.rows[0] ? p.rows[0].name : null, skus, amazon, amazonError, saved, lastPull });
});

// ============================================================
// BACKUPS — every inv_* and fin_* table as gzipped JSON. Download any time
// (Admin → Data Sources, owner), and emailed every Sunday at 3 AM Arizona
// to BACKUP_EMAIL_TO (else REPORT_EMAIL_TO, else SMTP_USER) so a copy lives
// outside Railway. Restore with scripts/restore-backup.js. The idempotency
// replay cache is left out: it's only useful for a few minutes.
// ============================================================
const BACKUP_SKIP = new Set(['inv_idempotency']);
async function buildBackup() {
  const zlib = require('zlib');
  const t = await pool.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema='public' AND table_type='BASE TABLE' AND (table_name LIKE 'inv\\_%' OR table_name LIKE 'fin\\_%') ORDER BY table_name`);
  const tables = {}, counts = {};
  for (const { table_name: name } of t.rows) {
    if (BACKUP_SKIP.has(name)) continue;
    // Table names come from the catalog above, never from the request.
    const r = await pool.query(`SELECT * FROM "${name}"`);
    tables[name] = r.rows; counts[name] = r.rows.length;
  }
  const at = new Date().toISOString();
  const json = JSON.stringify({ app: 'elevate-inventory', build: BUILD_ID, at, tables });
  const buffer = zlib.gzipSync(Buffer.from(json));
  return { buffer, name: `elevate-backup-${at.slice(0, 10)}.json.gz`, counts, at };
}
app.get('/api/backup/download', ownerAuth, async (req, res) => {
  const b = await buildBackup();
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="${b.name}"`);
  res.send(b.buffer);
});
app.get('/api/backup/status', ownerAuth, async (req, res) => {
  const r = await pool.query("SELECT data FROM inv_cache WHERE cache_key='backup_last'");
  res.json({ ok: true, last: r.rows[0] ? r.rows[0].data : null,
    emailTo: process.env.BACKUP_EMAIL_TO || process.env.REPORT_EMAIL_TO || process.env.SMTP_USER || null,
    smtp: !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) });
});
async function emailBackup(trigger) {
  const to = process.env.BACKUP_EMAIL_TO || process.env.REPORT_EMAIL_TO || process.env.SMTP_USER;
  let rec;
  try {
    const b = await buildBackup();
    const mb = b.buffer.length / 1048576;
    const rows = Object.values(b.counts).reduce((n, x) => n + x, 0);
    const sent = await sendEmail(to, `Elevate Inventory backup ${b.at.slice(0, 10)}`,
      `Weekly backup of the app database: ${Object.keys(b.counts).length} tables, ${rows.toLocaleString()} rows, ${mb.toFixed(1)} MB.\n` +
      `Keep this email. To restore: node scripts/restore-backup.js ${b.name} (see the script's notes).`,
      [{ filename: b.name, content: b.buffer }]);
    rec = { at: b.at, trigger, sent, to: sent ? to : null, mb: Math.round(mb * 10) / 10, rows, error: sent ? null : 'SMTP not set up — download it from Admin instead' };
  } catch (e) {
    rec = { at: new Date().toISOString(), trigger, sent: false, error: e.message };
    sendAlert('Elevate Inventory backup FAILED', 'The weekly backup email did not go out: ' + e.message + '\nDownload one from Admin → Data Sources.', { tags: 'warning' });
  }
  console.log('[Backup]', JSON.stringify(rec));
  try { await saveCache('backup_last', rec); } catch (e) {}
  return rec;
}
app.post('/api/backup/email', ownerAuth, async (req, res) => { res.json({ ok: true, result: await emailBackup('manual') }); });
// Sundays at 3 AM Arizona (caught up until noon if the server was down);
// the week is claimed atomically so two copies can't both send it.
setInterval(async () => {
  try {
    const phx = new Date(Date.now() - 7 * 3600 * 1000);
    if (phx.getUTCDay() !== 0 || phx.getUTCHours() < 3 || phx.getUTCHours() >= 12) return;
    const day = phx.toISOString().slice(0, 10);
    const claim = await pool.query(
      `INSERT INTO inv_cache(cache_key, data, updated_at) VALUES('backup_week', to_jsonb($1::text), now())
       ON CONFLICT (cache_key) DO UPDATE SET data = to_jsonb($1::text), updated_at = now()
       WHERE inv_cache.data IS DISTINCT FROM to_jsonb($1::text) RETURNING 1`, [day]);
    if (claim.rowCount) await emailBackup('weekly');
  } catch (e) { console.error('[Backup] weekly check failed:', e.message); }
}, 10 * 60 * 1000).unref();

// Every morning at 6:30 Arizona time (UTC-7, no daylight saving), so the
// numbers are fresh when the floor starts at 7. If the server was down at
// 6:30 it catches up any time before noon. The date is claimed atomically so
// two copies of the server can't both run it.
const DAILY_SYNC_PHX = { hour: 6, minute: 30 };
// Check-ins every 2 hours, 8 AM–8 PM Arizona, so "shipment checked in"
// alerts (and the check-in days) land the same day rather than the next
// morning. reconcileInTransit is safe to repeat: each shipment is cleared
// from transit once and finalised once.
let lastCheckinRun = 0;
setInterval(async () => {
  try {
    const phxHour = new Date(Date.now() - 7 * 3600 * 1000).getUTCHours();
    if (phxHour < 8 || phxHour >= 20 || amazonSync.running || Date.now() - lastCheckinRun < 2 * 3600 * 1000) return;
    lastCheckinRun = Date.now();
    const r = await refreshShipmentsFromAmazon('2-hourly');
    if (r && r.error) console.error('[Checkin] 2-hourly check:', r.error);
  } catch (e) { console.error('[Checkin] 2-hourly check failed:', e.message); }
}, 10 * 60 * 1000).unref();
setInterval(async () => {
  try {
    const phx = new Date(Date.now() - 7 * 3600 * 1000);
    const mins = phx.getUTCHours() * 60 + phx.getUTCMinutes();
    const due = DAILY_SYNC_PHX.hour * 60 + DAILY_SYNC_PHX.minute;
    if (mins < due || mins >= 12 * 60 || amazonSync.running) return;
    const day = phx.toISOString().slice(0, 10);
    const claim = await pool.query(
      `INSERT INTO inv_cache(cache_key, data, updated_at) VALUES('daily_sync_day', to_jsonb($1::text), now())
       ON CONFLICT (cache_key) DO UPDATE SET data = to_jsonb($1::text), updated_at = now()
       WHERE inv_cache.data IS DISTINCT FROM to_jsonb($1::text) RETURNING 1`, [day]);
    if (!claim.rowCount) return;
    console.log(`[Sync] daily morning sync starting (${day}).`);
    startAmazonSync('daily');
  } catch (e) { console.error('[Sync] daily check failed:', e.message); }
}, 60 * 1000).unref();

// ---------- Daily gross sales (Dashboard → New look) ----------
// Pacific days, like Amazon's app. Every day in the range is written (zeros
// too), so a gap in the table always means "not pulled", never "no sales".
const salesDay = ms => velocity.zoneParts(ms, 'America/Los_Angeles').day;
// `skip`: days inside report windows Amazon couldn't build. They're left as
// they were (a gap still means "not pulled"), and every other day is saved.
// The full pull used to save only the days after the last failed window, so
// one busy month near today threw the whole history away (owner: ~200 orders).
async function saveSalesDays(recs, fromDay, skip) {
  const today = salesDay(Date.now());
  const days = velocity.salesByDay(recs, fromDay, today);
  if (skip) for (const d of skip) delete days[d];
  const ks = Object.keys(days);
  if (ks.length) await pool.query(`INSERT INTO inv_sales_daily(day, units, sales, est, orders, updated_at)
      SELECT * , now() FROM unnest($1::date[], $2::int[], $3::numeric[], $4::numeric[], $5::int[])
      ON CONFLICT (day) DO UPDATE SET units=EXCLUDED.units, sales=EXCLUDED.sales, est=EXCLUDED.est, orders=EXCLUDED.orders, updated_at=now()`,
    [ks, ks.map(k => days[k].units), ks.map(k => days[k].sales), ks.map(k => days[k].est), ks.map(k => days[k].orders)]);
  // per listing per day (Top 10 sellers): the pulled days are replaced as a whole
  if (ks.length) {
    const per = {};
    for (const r of recs) {
      const d = salesDay(r.ts); if (!days[d]) continue;
      const a = r.asin || r.sku; if (!a) continue;
      const x = per[d + '|' + a] = per[d + '|' + a] || { d, a, u: 0, s: 0 };
      x.u += r.qty; x.s += r.price || 0;
    }
    const rows = Object.values(per);
    await withTx(async (db) => {
      await db.query('DELETE FROM inv_sales_asin_daily WHERE day = ANY($1::date[])', [ks]);
      if (rows.length) await db.query(`INSERT INTO inv_sales_asin_daily(day, asin, units, sales)
        SELECT * FROM unnest($1::date[], $2::text[], $3::int[], $4::numeric[])`,
        [rows.map(x => x.d), rows.map(x => x.a), rows.map(x => x.u), rows.map(x => Math.round(x.s * 100) / 100)]);
    });
  }
  // today vs yesterday, hour by hour (for "Today so far vs. yesterday by now")
  const yday = salesDay(Date.now() - 86400000);
  await saveCache('sales_today', { asOf: new Date().toISOString(), today, yday,
    nowHour: velocity.zoneParts(Date.now(), 'America/Los_Angeles').hour,
    todayHourly: velocity.salesByHour(recs, today), ydayHourly: velocity.salesByHour(recs, yday),
    todayStats: velocity.hourlyStats(recs, today), ydayStats: velocity.hourlyStats(recs, yday) });
  return ks.length;
}
// Returns from a pull, saved by day (Pacific). Coverage ("returns_from") is
// widened only by a pull that reached back further without gaps.
async function saveReturns(recs, fromDay) {
  for (const r of recs) {
    const day = salesDay(r.ts);
    if (day < fromDay) continue;
    await pool.query(`INSERT INTO inv_returns(key, day, ts, order_id, sku, asin, qty, reason, disposition, status)
      VALUES($1,$2,to_timestamp($3/1000.0),$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (key) DO UPDATE SET qty=EXCLUDED.qty, reason=EXCLUDED.reason, disposition=EXCLUDED.disposition, status=EXCLUDED.status`,
      [[r.order, r.sku, r.lpn, r.ts].join('|'), day, r.ts, r.order, r.sku, r.asin, r.qty, r.reason, r.disposition, r.status]);
  }
  const prev = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='returns_from'")).rows[0];
  const was = prev && prev.data && prev.data.from;
  if (!was || fromDay < was) await saveCache('returns_from', { from: fromDay, at: new Date().toISOString() });
  return recs.length;
}
// Refunds and fees from financial events, `fromDay` to today. A window that
// failed moves the start past it (only days we can vouch for are saved); if
// every window failed (no Finances permission, say) it throws, so the caller
// shows why and the dashboard keeps using settlements.
async function pullFinEvents(fromDay, onProgress) {
  const fromMs = Date.parse(fromDay + 'T00:00:00-07:00') - 3600000;
  const r = await getFinancialEvents(fromMs, onProgress);
  if (!r.pages.length && r.failed.length) throw new Error('Amazon refused the money events: ' + r.failed[0][2]);
  let from = fromDay;
  for (const f of r.failed) { const d = salesDay(Date.parse(f[1]) + 86400000); if (d > from) from = d; }
  const today = salesDay(Date.now());
  const days = finEvents.aggregateFinancialEvents(r.pages, from, today);
  // each refund's order and SKU too, for the reimbursement finder
  try {
    const rf = claimsLib.refundOrders(r.pages);
    if (rf.length) await pool.query(`INSERT INTO inv_refund_orders(key, order_id, sku, qty, posted_at, amount)
        SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::timestamptz[], $6::numeric[])
        ON CONFLICT (key) DO UPDATE SET qty=EXCLUDED.qty, amount=EXCLUDED.amount`,
      [rf.map(x => x.key), rf.map(x => x.order), rf.map(x => x.sku), rf.map(x => x.qty), rf.map(x => new Date(x.ts).toISOString()), rf.map(x => x.amount)]);
  } catch (e) { console.error('[Claims] refund orders:', e.message); }
  const ks = Object.keys(days);
  if (ks.length) await pool.query(`INSERT INTO inv_fin_daily(day, refunds, refund_units, fees, updated_at)
      SELECT *, now() FROM unnest($1::date[], $2::numeric[], $3::int[], $4::numeric[])
      ON CONFLICT (day) DO UPDATE SET refunds=EXCLUDED.refunds, refund_units=EXCLUDED.refund_units, fees=EXCLUDED.fees, updated_at=now()`,
    [ks, ks.map(k => days[k].refunds), ks.map(k => days[k].refundUnits), ks.map(k => days[k].fees)]);
  // line by line for the P&L's not-yet-settled part: the pulled stretch is
  // replaced whole (only from `from`, past any window that failed)
  try {
    const bound = Math.max(Date.parse(from + 'T00:00:00-07:00'), Date.now() - 90 * 86400000);
    const lines = finEvents.eventLines(r.pages).filter(x => Date.parse(x.posted) >= bound);
    const skuMap = {};
    for (const q of ['SELECT sku, asin FROM inv_products WHERE sku IS NOT NULL', 'SELECT sku, asin FROM inv_sku_map WHERE asin IS NOT NULL'])
      for (const x of (await pool.query(q)).rows) skuMap[String(x.sku).toLowerCase()] = x.asin;
    // Short pulls (Update today) don't wait behind a long one: they skip the
    // lines if a 60-day pull is writing them (owner 11/4: Update today kept
    // spinning). Lines go in 2,000 at a time: one 100,000-line statement
    // built a huge query in memory.
    const shortPull = Date.now() - Date.parse(from + 'T00:00:00-07:00') < 4 * 86400000;
    const wrote = await withTx(async (db) => {
      // one writer at a time: Update today (dashboard, on load) and a 60-day
      // pull at once would each delete then insert, leaving the overlap twice
      if (shortPull) {
        const got = (await db.query("SELECT pg_try_advisory_xact_lock(hashtext('inv_fin_event_lines')) AS ok")).rows[0].ok;
        if (!got) return false;
      } else await db.query("SELECT pg_advisory_xact_lock(hashtext('inv_fin_event_lines'))");
      await db.query('DELETE FROM inv_fin_event_lines WHERE posted >= $1', [new Date(bound).toISOString()]);
      await db.query("DELETE FROM inv_fin_event_lines WHERE posted < now() - interval '120 days'");
      for (let i = 0; i < lines.length; i += 2000) {
        const part = lines.slice(i, i + 2000), col = k => part.map(x => x[k]);
        await db.query(`INSERT INTO inv_fin_event_lines(day, posted, kind, transaction_type, order_id, sku, asin, amount_type, amount_description, amount, quantity)
            SELECT * FROM unnest($1::date[], $2::timestamptz[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::numeric[], $11::int[])`,
          [col('day'), col('posted'), col('kind'), col('transaction_type'), col('order_id'), col('sku'),
           part.map(x => x.sku ? (skuMap[x.sku.toLowerCase()] || null) : null), col('amount_type'), col('amount_description'), col('amount'), col('quantity')]);
      }
      return true;
    });
    if (wrote) await saveCache('fin_event_lines', { at: new Date().toISOString(), from: new Date(bound).toISOString().slice(0, 10), lines: lines.length, pages: r.pages.length });
    else console.log('[FinEvents] event lines: a longer pull is writing them, skipped for this short one.');
  } catch (e) {
    console.error('[FinEvents] event lines:', e.message);
    // shown on the P&L's day-by-day check, so a failure isn't only in the log
    try { await saveCache('fin_event_lines', { at: new Date().toISOString(), error: e.message }); } catch (e2) {}
  }
  const prev = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fin_events'")).rows[0];
  const was = prev && prev.data && prev.data.from;
  await saveCache('fin_events', { from: (!was || from < was) ? from : was, asOf: new Date().toISOString() });
  return { days: ks.length, from, failed: r.failed.length };
}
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
// ---------- Money stuck at Amazon (Admin → Money → Stuck at Amazon) ----------
// Three snapshot reports, each on its own so one failing doesn't hide the others.
async function pullStuck(onStep) {
  const out = { at: new Date().toISOString(), stranded: [], unsellable: [], aged: [], errors: [] };
  const one = async (label, type, parse, key) => {
    try { if (onStep) onStep('Reading ' + label + '…'); out[key] = parse(await getSnapshotReport(type, label)); }
    catch (e) { out.errors.push(label + ': ' + e.message); }
  };
  await one('stranded inventory', 'GET_STRANDED_INVENTORY_UI_DATA', stuckLib.parseStranded, 'stranded');
  // the same report lists every FBA listing's SKU and FNSKU, stock or none:
  // fills new listings' blanks (owner 12/1, packs and kits with no FNSKU)
  await one('unsellable units', 'GET_FBA_MYI_UNSUPPRESSED_INVENTORY_DATA', (body) => { fillIdsFromListings(stuckLib.parseListingIds(body)).catch(e => console.error('[FNSKU] fill from Manage FBA Inventory:', e.message)); return stuckLib.parseUnsellable(body); }, 'unsellable');
  // The planning report also says each SKU's storage type (Aerosol,
  // Flammable, Standard-Size...): saved on the product so a plan is checked
  // against the right capacity bucket before Amazon sees it (lib/capacity.js).
  await one('aged inventory', 'GET_FBA_INVENTORY_PLANNING_DATA', (body) => { saveStorageTypes(stuckLib.parseStorageTypes(body)).catch(e => console.error('[Capacity] storage types:', e.message)); return stuckLib.parseAged(body); }, 'aged');
  // keep the last good list for a report that failed this time
  const prev = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='stuck_stock'")).rows[0] || {}).data || {};
  for (const k of ['stranded', 'unsellable', 'aged']) if (out.errors.some(e => e.startsWith({ stranded: 'stranded', unsellable: 'unsellable', aged: 'aged' }[k])) && prev[k]) out[k] = prev[k];
  await saveCache('stuck_stock', out);
  return out;
}
// Blank seller SKUs and FNSKUs from Amazon's Manage FBA Inventory rows (owner
// 12/1: "the kits there is asins ive inputted, you cant pull the fnskus using
// the asins?"). An FNSKU belongs to a seller SKU, not an ASIN; this report has
// every FBA listing of ours, including ones with no stock yet, which the
// inventory summaries can leave out. Only blanks are filled: a SKU's own
// FNSKU first, then by ASIN when Amazon has exactly one FBA FNSKU for it and
// no other product has it. A pinned FNSKU (set by hand) is never touched.
async function fillIdsFromListings(rows) {
  const map = {}; for (const r of rows) map[r.sku] = { fnSku: r.fnsku, asin: r.asin };
  const skus = await fillBlankSkus(map);
  let fnskus = 0;
  for (const r of rows) if (r.fnsku) fnskus += (await pool.query("UPDATE inv_products SET fnsku=$1 WHERE sku=$2 AND (fnsku IS NULL OR fnsku='') AND NOT EXISTS (SELECT 1 FROM inv_products x WHERE UPPER(x.fnsku)=UPPER($1)) RETURNING asin", [r.fnsku, r.sku])).rowCount;
  const byAsin = {}; for (const r of rows) if (r.fnsku) (byAsin[r.asin] = byAsin[r.asin] || new Set()).add(r.fnsku.toUpperCase());
  for (const [a, set] of Object.entries(byAsin)) if (set.size === 1) {
    const fn = [...set][0];
    fnskus += (await pool.query("UPDATE inv_products SET fnsku=$1 WHERE asin=$2 AND (fnsku IS NULL OR fnsku='') AND NOT EXISTS (SELECT 1 FROM inv_products x WHERE UPPER(x.fnsku)=UPPER($1)) RETURNING asin", [fn, a])).rowCount;
  }
  if (skus || fnskus) console.log(`[FNSKU] From Manage FBA Inventory: ${skus} SKU(s), ${fnskus} FNSKU(s) filled.`);
  // every FBA listing, zero stock included, for checkFnskuListings; checked
  // now when the API map is in hand (the morning sync, Get FNSKU from Amazon)
  const ids = rows.filter(r => r.fnsku).map(r => ({ sku: r.sku, asin: r.asin, fnsku: r.fnsku }));
  if (ids.length) {
    await saveCache('myi_listings', { at: new Date().toISOString(), rows: ids });
    // right after a restart there's no API map yet: read it (a few calls)
    if (!lastFbaMap) try { lastFbaMap = await getFbaInventory(); } catch (e) { console.error('[FNSKU] FBA inventory for the listing check failed:', e.message); }
    if (lastFbaMap) try { const lr = await checkFnskuListings(null); console.log(`[FNSKU] Listing check with the report: ${lr.autoSwitch.length} switched, ${lr.conflicts.length} to pick.`); }
    catch (e) { console.error('[FNSKU] listing check with the report failed:', e.message); }
  }
  return { listings: rows.length, skus, fnskus };
}
// On demand (Pending Prep's "Get from Amazon" on a card with no FNSKU): the
// report takes a minute or two, so /start + status like the other pulls.
let idJob = { running: false, error: null, result: null, at: null };
app.post('/api/fnsku/fill', auth, async (req, res) => {
  if (idJob.running) return res.json({ ok: true, already: true });
  idJob = { running: true, error: null, result: null, at: new Date().toISOString() };
  res.json({ ok: true, started: true });
  (async () => {
    try { idJob.result = await fillIdsFromListings(stuckLib.parseListingIds(await getSnapshotReport('GET_FBA_MYI_UNSUPPRESSED_INVENTORY_DATA', 'Manage FBA Inventory'))); }
    catch (e) { idJob.error = e.message; }
    finally { idJob.running = false; }
  })();
});
app.get('/api/fnsku/fill', auth, (req, res) => res.json({ ok: true, ...idJob }));
// Amazon's storage-type words onto the catalog (by ASIN; the owner's own
// call in storage_type still wins, see kindOf). Logged when a type changes.
async function saveStorageTypes(rows) {
  let n = 0;
  for (const r of rows || []) {
    const q = await pool.query('UPDATE inv_products SET storage_type_amz=$2 WHERE asin=$1 AND storage_type_amz IS DISTINCT FROM $2', [r.asin, String(r.raw).slice(0, 40)]);
    n += q.rowCount;
  }
  if (n) console.log(`[Capacity] storage types from Amazon: ${n} changed.`);
}
let stuckJob = { running: false, step: '', done: false, error: null };
app.post('/api/stuck/start', ownerAuth, (req, res) => {
  if (stuckJob.running) return res.json({ ok: true, already: true });
  stuckJob = { running: true, step: 'Starting…', done: false, error: null };
  pullStuck(t => { stuckJob.step = t; })
    .then(o => { stuckJob.error = o.errors.length ? o.errors.join(' · ') : null; })
    .catch(e => { stuckJob.error = e.message; })
    .finally(() => { stuckJob.running = false; stuckJob.done = true; stuckJob.step = stuckJob.error ? 'Finished with problems' : 'Done'; });
  res.json({ ok: true, started: true });
});
app.get('/api/stuck/status', ownerAuth, (req, res) => res.json(stuckJob));
app.get('/api/stuck', ownerAuth, async (req, res) => {
  const d = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='stuck_stock'")).rows[0] || {}).data || null;
  const cost = {};
  (await pool.query('SELECT sku, avg_cost FROM inv_products WHERE sku IS NOT NULL AND avg_cost IS NOT NULL')).rows.forEach(r => { cost[r.sku] = Number(r.avg_cost); });
  if (!d) return res.json({ ok: true, data: null });
  const stranded = stuckLib.tiedUp(d.stranded || [], 'units', cost);
  const unsellable = stuckLib.tiedUp(d.unsellable || [], 'unsellable', cost);
  const surcharge = (d.aged || []).reduce((n, r) => n + (r.surcharge || 0), 0);
  res.json({ ok: true, data: d, cost, totals: { stranded, unsellable, tiedUp: Math.round((stranded.total + unsellable.total) * 100) / 100,
    surcharge: Math.round(surcharge * 100) / 100, agedUnits: (d.aged || []).reduce((n, r) => n + r.aged181, 0) } });
});
async function pullReturns(fromDay, onProgress) {
  const fromMs = Date.parse(fromDay + 'T00:00:00-07:00') - 3600000;
  const r = await getReturnRecords(fromMs, onProgress);
  let from = fromDay;
  for (const f of r.failed) { const d = salesDay(Date.parse(f[1]) + 86400000); if (d > from) from = d; }
  await saveReturns(r.records, from);
  return { n: r.records.length, from, failed: r.failed.length };
}
// Background pull. 'today' (the dashboard's Update button, and the automatic
// refresh when the numbers are over an hour old) reads only today and
// yesterday, refunds and fees included — today's total plus yesterday by the hour for "Today vs.
// yesterday" — and leaves history alone (owner: Update is for today, not the
// whole chart). History refreshes itself every morning: the daily sync's
// sales pull re-saves the last 60 days. 'full' = from 1 January last year,
// once, so YTD can be compared with last year (several minutes: Amazon paces
// report requests).
let salesJob = { running: false };
// A full pull asked for while a quick "today" update runs (the dashboard
// starts one by itself when its numbers are over an hour old) waits for it
// and then starts. It used to get "already running" and never ran, so the
// owner's "Pull full history" looked like it did nothing.
let salesFullQueued = false;
// ============================================================
// FBM ORDERS OFF WAREHOUSE STOCK (owner 11/4). Orders we ship ourselves
// (fulfillment-channel Merchant) leave our shelf, so each shipped FBM line
// comes off On Hand once, taken where it disturbs the least (lib/fbm.js): free
// stock, then pre-labeled, then Pending Prep, then Prepped & Ready. A unit
// found nowhere is not taken (no count below zero) and is logged for a hand
// fix. Runs on every orders pull (morning sync, Update today, the full pull),
// from fbm_since on. Shipped only: an Unshipped order can still be cancelled.
// ============================================================
async function bottleFree(db, asin) {
  const r = await db.query(
    `SELECT COALESCE((SELECT onhand FROM inv_stock WHERE asin=$1),0) AS onhand,
       COALESCE((SELECT qty FROM inv_prepped WHERE asin=$1),0)
       + COALESCE((SELECT SUM(pr.qty * b.qty) FROM inv_prepped pr JOIN inv_bundles b ON b.bundle_asin=pr.asin WHERE b.component_asin=$1),0)
       + COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=$1 AND is_duo=false),0)
       + COALESCE((SELECT SUM(pp.qty * b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=$1 AND pp.is_duo=true),0)
       AS used`, [asin]);
  return Math.max(0, Number(r.rows[0].onhand) - Number(r.rows[0].used));
}
async function applyFbmLine(db, r) {
  const key = [r.order, r.sku || '', r.asin || ''];
  const ins = await db.query(`INSERT INTO inv_fbm_orders(order_id, sku, asin, qty, ordered_at) VALUES($1,$2,$3,$4,to_timestamp($5/1000.0))
      ON CONFLICT DO NOTHING RETURNING order_id`, [...key, r.qty, r.ts]);
  if (!ins.rows.length) return null;   // already taken off
  const p = (await db.query(`SELECT asin, name FROM inv_products WHERE asin=$1 OR ($2<>'' AND UPPER(sku)=UPPER($2)) ORDER BY (asin=$1) DESC LIMIT 1`, [r.asin || '', r.sku || ''])).rows[0];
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
let fbmJob = { running: false };
// FBM orders taken off stock lately (units only, no money): the Activity box.
app.get('/api/fbm/recent', auth, async (req, res) => {
  const rows = (await pool.query(`SELECT f.order_id, f.sku, f.asin, f.qty, f.ordered_at, f.applied_at, f.product_asin, f.taken, f.short, p.name
      FROM inv_fbm_orders f LEFT JOIN inv_products p ON p.asin = f.product_asin
     WHERE f.applied_at > now() - interval '14 days' ORDER BY f.ordered_at DESC LIMIT 200`)).rows;
  const st = ((await pool.query("SELECT data FROM inv_cache WHERE cache_key='fbm_orders'")).rows[0] || {}).data || null;
  res.json({ ok: true, rows: rows.map(r => ({ ...r, where: r.taken && r.taken.why ? r.taken.why : fbmLib.takenText(r.taken || {}) })), status: st, running: fbmJob.running });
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
  res.json({ ok: true, marks });
});
app.post('/api/fbm/check', auth, async (req, res) => {
  if (fbmJob.running) return res.json({ ok: true, already: true });
  fbmJob = { running: true };
  checkFbmNow('checked by hand').then(f => { fbmJob = { running: false, failed: f }; })
    .catch(e => { fbmJob = { running: false, error: e.message }; console.error('[FBM] check failed:', e.message); });
  res.json({ ok: true, started: true });
});

function startSalesPull(full) {
  const y = new Date().getUTCFullYear();
  const fromDay = full ? (y - 1) + '-01-01' : salesDay(Date.now() - 86400000);
  const fromMs = full ? Date.parse(fromDay + 'T00:00:00-08:00') : Date.parse(fromDay + 'T00:00:00-07:00') - 3600000;
  // Named steps, so the dashboard can show a real progress bar (owner 10/19:
  // "when i click update today, it seems like nothing happens").
  const steps = full ? ['Order history', 'Saving sales', 'Returns', 'Refunds & fees'] : ['Today’s orders', 'Saving sales', 'Refunds & fees'];
  salesJob = { running: true, mode: full ? 'full' : 'today', progress: full ? 'asking Amazon…' : 'asking Amazon for today’s orders…',
    startedAt: new Date().toISOString(), steps, step: 1, stepAt: new Date().toISOString() };
  const stepTo = (label, text) => { const i = steps.indexOf(label); if (i >= 0) { salesJob.step = i + 1; salesJob.stepAt = new Date().toISOString(); } if (text) salesJob.progress = text; };
  (async () => {
    try {
      const r = await getOrderRecords(fromMs, p => { salesJob.progress = p; });
      stepTo('Saving sales', 'saving sales…');
      // Every day a window covered is saved; only the days of a window Amazon
      // couldn't build (after one retry) are skipped, edge days included.
      const from = fromDay, skip = new Set(), gaps = [];
      for (const f of r.failed) {
        const a = salesDay(Date.parse(f[0])), b = salesDay(Date.parse(f[1]));
        for (let d = a; d <= b; d = salesDay(Date.parse(d + 'T12:00:00Z') + 86400000)) skip.add(d);
        gaps.push(a + ' to ' + b);
      }
      const n = await saveSalesDays(r.records, from, skip);
      applyFbmOrders(r.records, full ? 'full sales pull' : 'Update today');
      // the full pull also reads returns over the same stretch
      let retNote = null, finNote = null;
      if (full) {
        try { stepTo('Returns', 'reading returns…'); const rr = await pullReturns(fromDay, p => { salesJob.progress = p; }); if (rr.failed) retNote = rr.failed + ' month(s) of returns Amazon couldn’t build'; }
        catch (e) { retNote = 'returns not read: ' + e.message; }
      }
      // refunds and fees, on time (financial events): the same stretch
      try { stepTo('Refunds & fees', 'reading refunds and fees…'); const fr = await pullFinEvents(fromDay, p => { salesJob.progress = p; }); if (fr.failed) finNote = fr.failed + ' month(s) of refunds Amazon couldn’t return; saved from ' + fr.from; }
      catch (e) { finNote = 'refunds not read: ' + e.message; }
      salesJob = { running: false, done: true, mode: salesJob.mode, days: n, from, returnsNote: retNote, refundsNote: finNote, steps, startedAt: salesJob.startedAt,
        orders: r.records.length, gaps,
        note: r.failed.length ? 'Amazon couldn’t build ' + gaps.join(', ') + ' (' + r.failed[0][2] + '); every other day was saved. Pull again later to fill ' + (gaps.length === 1 ? 'it' : 'them') + '.' : null, at: new Date().toISOString() };
      console.log(`[Sales] ${salesJob.mode} pull: ${n} days saved from ${from}.`);
    } catch (e) { salesJob = { running: false, error: e.message, mode: salesJob.mode, at: new Date().toISOString() }; console.error('[Sales] pull failed:', e.message); }
    if (salesFullQueued) { salesFullQueued = false; startSalesPull(true); }
  })();
}
app.post('/api/sales/history', ownerAuth, async (req, res) => {
  const full = req.body && req.body.mode === 'full';
  if (salesJob.running) {
    if (full && salesJob.mode !== 'full') { salesFullQueued = true; salesJob.queuedFull = true; return res.json({ ok: true, queued: true, job: salesJob }); }
    return res.json({ ok: true, already: true, job: salesJob });
  }
  startSalesPull(full);
  res.json({ ok: true, started: true });
});
app.get('/api/sales/history/status', ownerAuth, (req, res) => res.json(salesJob));
// Top 10 sellers for a stretch of Pacific days (Dashboard → Gross sales).
// `from` = the first day with per-listing sales saved, so the screen can say
// when a period reaches back before that.
app.get('/api/sales/top', ownerAuth, async (req, res) => {
  const ok = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  const { from, to } = req.query;
  if (!ok(from) || !ok(to) || from > to) return res.status(400).json({ ok: false, error: 'from / to must be dates (YYYY-MM-DD)' });
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
  const r = await pool.query(`SELECT s.asin, MAX(p.name) AS name, SUM(s.units)::int AS units, SUM(s.sales)::float AS sales
      FROM inv_sales_asin_daily s LEFT JOIN inv_products p ON p.asin = s.asin
     WHERE s.day BETWEEN $1 AND $2 GROUP BY s.asin ORDER BY units DESC, sales DESC LIMIT $3`, [from, to, limit]);
  const t = await pool.query(`SELECT COALESCE(SUM(units),0)::int AS units, COALESCE(SUM(sales),0)::float AS sales,
      to_char((SELECT MIN(day) FROM inv_sales_asin_daily),'YYYY-MM-DD') AS since
      FROM inv_sales_asin_daily WHERE day BETWEEN $1 AND $2`, [from, to]);
  res.json({ ok: true, from, to, items: r.rows, total: { units: t.rows[0].units, sales: t.rows[0].sales }, since: t.rows[0].since });
});

// Sales velocity (OWNER only) — units sold per SKU + days of stock left.
// Also refreshed by the morning sync, so the Smart Scout attack list and the
// forecast never sit on an old (or failed) pull.
async function refreshVelocity(days) {
  const sales = await getSalesVelocity(days);
  // The same pull keeps daily gross sales current (Dashboard → New look).
  try { if (sales.records) await saveSalesDays(sales.records, salesDay(sales.fromMs + 86400000)); } catch (e) { console.error('[Sales] daily save failed:', e.message); }
  if (sales.records) applyFbmOrders(sales.records, 'morning sync');
  // Every catalog product, stock row or not (a listing with nothing on our
  // shelf still sells), counted by ASIN across all our SKUs.
  const ours = await pool.query('SELECT p.asin, p.sku, p.name, COALESCE(s.onhand,0)::int AS onhand FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin');
  const out = [];
  for (const r of ours.rows) {
    const sold = velocity.unitsFor(sales, r.asin, r.sku);
    const perDay = sold/days;
    const daysLeft = perDay>0 ? Math.round(r.onhand/perDay) : null;
    out.push({ asin:r.asin, name:r.name, sku:r.sku, sold, perDay: Math.round(perDay*10)/10, onhand:r.onhand, daysLeft });
  }
  out.sort((a,b)=>b.sold-a.sold);
  // What the report held, so "0 sold everywhere" can be told apart from a
  // pull that came back empty, and sales on ASINs missing from the catalog show.
  const known = new Set(ours.rows.map(r => r.asin));
  const notInCatalog = Object.entries(sales.byAsin || {}).filter(([a]) => !known.has(a))
    .map(([asin, units]) => ({ asin, units })).sort((a, b) => b.units - a.units);
  const report = { lines: sales.lines || 0, units: sales.units || 0, matched: out.reduce((n, x) => n + x.sold, 0),
    notInCatalog: notInCatalog.slice(0, 50), notInCatalogUnits: notInCatalog.reduce((n, x) => n + x.units, 0) };
  const result = { days, items: out, report, pulledAt: new Date().toISOString() };
  await saveCache('velocity', result);
  console.log(`[Velocity] ${days}d: ${report.lines} order lines, ${report.units} units (${report.matched} on catalog products).`);
  return result;
}
app.get('/api/velocity', ownerAuth, async (req, res) => {
  const days = Math.min(365, parseInt(req.query.days) || 30);
  try { res.json(await refreshVelocity(days)); }
  catch(err){ return res.status(400).json({ error: err.message }); }
});

app.get('/api/dashboard-owner', ownerAuth, async (req, res) => {
  // placeholder for owner financial summary (velocity/profit come from SP-API tabs)
  res.json({ ok: true });
});

// ============================================================
// PENDING PREP (work orders — what the owner wants prepped)
// ============================================================

// Create a prep request
// Duos can't be queued past the bottles we have (owner's ask: the app let a
// duo work order through with a component short). Free stock of a bottle =
// on hand − prepped (singles, and bottles inside prepped duos) − other
// pending work orders (singles, and bottles inside pending duos). Returns the
// short bottles, empty when there's enough. exceptJob leaves out the work
// order being edited. Callers hold advisory locks on the bottles.
async function duoShortfall(db, duoAsin, duos, exceptJob) {
  const comps = await db.query(
    `SELECT b.component_asin AS asin, COALESCE(b.qty,1) AS per, p.name, COALESCE(s.onhand,0) AS onhand
     FROM inv_bundles b JOIN inv_products p ON p.asin=b.component_asin LEFT JOIN inv_stock s ON s.asin=b.component_asin
     WHERE b.bundle_asin=$1 ORDER BY b.component_asin`, [duoAsin]);
  const short = [];
  for (const c of comps.rows) {
    const r = await db.query(
      `SELECT
         COALESCE((SELECT qty FROM inv_prepped WHERE asin=$1),0)
         + COALESCE((SELECT SUM(pr.qty * b.qty) FROM inv_prepped pr JOIN inv_bundles b ON b.bundle_asin=pr.asin WHERE b.component_asin=$1),0)
         + COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=$1 AND is_duo=false AND id<>$2),0)
         + COALESCE((SELECT SUM(pp.qty * b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=$1 AND pp.is_duo=true AND pp.id<>$2),0)
         AS used`, [c.asin, exceptJob || 0]);
    const free = Math.max(0, c.onhand - Number(r.rows[0].used));
    const need = duos * c.per;
    if (need > free) short.push({ asin: c.asin, name: c.name, free, need, canBuild: Math.floor(free / c.per) });
  }
  return short;
}
const duoShortMsg = (duos, short) => `Not enough bottles to build ${duos} duos. `
  + short.map(x => `${String(x.name || x.asin).slice(0, 50)}: ${x.free} free, needs ${x.need}`).join(' · ')
  + `. You can build ${Math.max(0, Math.min(...short.map(x => x.canBuild)))} at most right now.`;
// Singles too (owner 10/22: "I added Detangler at 60 but we only had 36"):
// only duos were checked, so a single could be queued past the shelf. Same
// free-stock sum as a duo's bottle. Callers hold the bottle's advisory lock.
async function singleShortfall(db, asin, qty, exceptJob) {
  const r = await db.query(
    `SELECT p.name, COALESCE(s.onhand,0) AS onhand,
       COALESCE((SELECT qty FROM inv_prepped WHERE asin=$1),0)
       + COALESCE((SELECT SUM(pr.qty * b.qty) FROM inv_prepped pr JOIN inv_bundles b ON b.bundle_asin=pr.asin WHERE b.component_asin=$1),0)
       + COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=$1 AND is_duo=false AND id<>$2),0)
       + COALESCE((SELECT SUM(pp.qty * b.qty) FROM inv_pending_prep pp JOIN inv_bundles b ON b.bundle_asin=pp.asin WHERE b.component_asin=$1 AND pp.is_duo=true AND pp.id<>$2),0)
       AS used
     FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin WHERE p.asin=$1`, [asin, exceptJob || 0]);
  const x = r.rows[0]; if (!x) return [];
  const free = Math.max(0, Number(x.onhand) - Number(x.used));
  return qty > free ? [{ asin, name: x.name, free, need: qty }] : [];
}
const singleShortMsg = (short) => { const x = short[0];
  return `Not enough on the shelf: ${String(x.name || x.asin).slice(0, 60)} has ${x.free} free (on hand, less what's prepped and already in Pending Prep). You asked for ${x.need}. You can add ${x.free} at most right now.`; };
async function lockDuoBottles(db, duoAsin) {
  const c = await db.query('SELECT component_asin FROM inv_bundles WHERE bundle_asin=$1 ORDER BY component_asin', [duoAsin]);
  for (const r of c.rows) await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['bottle:' + r.component_asin]);
}

// Put q of an item on the floor's list: merges with its open job, and over
// 200 units it becomes two linked halves so two people can each take one
// (splitPlan); a half someone is working never shrinks.
// prelabel: a PRELABELING ONLY job, which merges only with another one.
async function addLivePrep(c, requestAsin, duoFlag, q, prelabel) {
  const ex = await c.query('SELECT id, qty, claimed_by, split_group FROM inv_pending_prep WHERE asin=$1 AND is_duo=$2 AND NOT staged AND prelabel=$3 ORDER BY id FOR UPDATE', [requestAsin, duoFlag, !!prelabel]);
  const plan = splitPlan(ex.rows.map(x => ({ id: x.id, qty: x.qty, claimed: !!x.claimed_by, group: x.split_group })), q);
  for (const u of plan.updates) {
    if (u.group !== undefined) await c.query('UPDATE inv_pending_prep SET qty=$2, split_group=$3, split_part=$4 WHERE id=$1', [u.id, u.qty, u.group, u.part]);
    else await c.query('UPDATE inv_pending_prep SET qty=$2 WHERE id=$1', [u.id, u.qty]);
  }
  let newGroup = null;
  for (const ins of plan.inserts) {
    const g = ins.group === 'new' ? newGroup : (ins.group ?? null);
    const row = (await c.query('INSERT INTO inv_pending_prep(asin, qty, is_duo, split_group, split_part, prelabel) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [requestAsin, ins.qty, duoFlag, g, ins.part ?? null, !!prelabel])).rows[0];
    if (ins.group === 'new' && newGroup == null) { newGroup = row.id; await c.query('UPDATE inv_pending_prep SET split_group=$1 WHERE id=$1', [row.id]); }
  }
}

app.post('/api/pending-prep/add', auth, async (req, res) => {
  const { asin, qty, isDuo, duoAsin } = req.body;
  const prelabel = !!req.body.prelabel;
  const staged = !!req.body.staged && !prelabel;   // pre-labelling goes straight onto the list
  const q = parseInt(qty);
  if (!asin || !q || badQty(q)) return res.status(400).json({ ok: false, error: `asin + qty (1–${MAX_QTY}) required` });

  // If marked as duo, the asin passed is either the duo itself or a bottle in
  // it. A bottle can be in several duos (Tea Tree Special Shampoo is in the
  // Tingle Liter Duo and the Head-to-Toe set); taking the first one found
  // made work orders for the wrong duo. The duo picked in the prep window
  // (duoAsin) is used, and must actually contain this bottle.
  let requestAsin = asin, duoFlag = false;
  if (isDuo) {
    // is this asin already a bundle (duo) itself?
    const isBundle = await pool.query('SELECT 1 FROM inv_bundles WHERE bundle_asin=$1 LIMIT 1', [asin]);
    if (isBundle.rows.length) { requestAsin = asin; duoFlag = true; }
    else {
      const b = await pool.query('SELECT DISTINCT bundle_asin FROM inv_bundles WHERE component_asin=$1', [asin]);
      if (!b.rows.length) return res.status(400).json({ error: 'This item is not part of any duo.' });
      const options = b.rows.map(r => r.bundle_asin);
      if (duoAsin) {
        if (!options.includes(duoAsin)) return res.status(400).json({ error: 'That duo doesn\'t contain this bottle.' });
        requestAsin = duoAsin;
      } else if (options.length === 1) {
        requestAsin = options[0];
      } else {
        return res.status(400).json({ error: 'This bottle is in ' + options.length + ' duos — pick which one.', duoOptions: options });
      }
      duoFlag = true;
    }
  }

  // A listing Amazon has stopped (inv_stopped_listings) gets no new jobs:
  // building more duos that can't be sold only strands bottles.
  const stopped = (await pool.query('SELECT reason, deadline FROM inv_stopped_listings WHERE asin=$1', [requestAsin])).rows[0];
  if (stopped) return res.status(400).json({ ok: false, stopped: true,
    error: 'Amazon has stopped this listing' + (stopped.reason ? ' (' + stopped.reason + ')' : '') + '. Don\'t build more: prep its bottles as singles instead.' });

  // merge with an existing open request for the same item. The lock stops two
  // taps landing together from both missing the existing row and inserting a
  // duplicate work order.
  const short = await withTx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['pending-prep:' + requestAsin]);
    if (duoFlag) {
      await lockDuoBottles(c, requestAsin);
      const sh = await duoShortfall(c, requestAsin, q, 0);
      if (sh.length) return sh;
    } else {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['bottle:' + requestAsin]);
      const sh = await singleShortfall(c, requestAsin, q, 0);
      if (sh.length) return Object.assign(sh, { single: true });
    }
    if (staged) {
      // Next batch: one held row per item, never merged into a live job
      // (the floor's "Detangler 120" mustn't turn into 300). Split on release.
      const ex = await c.query('SELECT id FROM inv_pending_prep WHERE asin=$1 AND is_duo=$2 AND staged ORDER BY id LIMIT 1 FOR UPDATE', [requestAsin, duoFlag]);
      if (ex.rows.length) await c.query('UPDATE inv_pending_prep SET qty = qty + $2 WHERE id=$1', [ex.rows[0].id, q]);
      else await c.query('INSERT INTO inv_pending_prep(asin, qty, is_duo, staged) VALUES($1,$2,$3,true)', [requestAsin, q, duoFlag]);
      return null;
    }
    await addLivePrep(c, requestAsin, duoFlag, q, prelabel);
    return null;
  });
  if (short) return res.status(400).json({ ok: false, error: short.single ? singleShortMsg(short) : duoShortMsg(q, short), short, notEnough: true });
  res.json({ ok: true, asin: requestAsin, qty: q, isDuo: duoFlag, staged, prelabel });
});

// Release the next batch onto the floor's list: each held job joins the
// live list as if added now (merging with an open job for the same item,
// split over 200). One transaction, so a double tap releases once.
app.post('/api/pending-prep/next/release', auth, async (req, res) => {
  const out = await withTx(async (c) => {
    const rows = (await c.query('SELECT id, asin, qty, is_duo FROM inv_pending_prep WHERE staged ORDER BY id FOR UPDATE')).rows;
    for (const r of rows) {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['pending-prep:' + r.asin]);
      await c.query('DELETE FROM inv_pending_prep WHERE id=$1', [r.id]);
      if (r.qty > 0) await addLivePrep(c, r.asin, r.is_duo, r.qty);
    }
    return { jobs: rows.length, units: rows.reduce((n, r) => n + Math.max(0, r.qty), 0) };
  });
  res.json({ ok: true, released: out.jobs, units: out.units });
});

// List pending prep (worker's task list)
app.get('/api/pending-prep/list', auth, async (req, res) => {
  const rows = await pool.query(
    `SELECT pp.id, pp.asin, pp.qty, pp.is_duo, pp.claimed_by, pp.claimed_at, pp.in_plan, pp.in_plan_at, pp.split_group, pp.split_part, pp.prelabel, p.name, p.sku, p.fnsku, p.image, p.location, p.case_qty,
            COALESCE(st.onhand,0) AS onhand
     FROM inv_pending_prep pp JOIN inv_products p ON p.asin = pp.asin
     LEFT JOIN inv_stock st ON st.asin = pp.asin
     WHERE pp.qty > 0 AND NOT pp.staged ORDER BY (pp.claimed_by IS NULL), pp.created_at`);
  // The next batch, shown to the floor only as one grey line (not workable).
  const nextRows = (await pool.query(
    `SELECT pp.id, pp.asin, pp.qty, pp.is_duo, p.name, p.image, p.location, p.case_qty
     FROM inv_pending_prep pp JOIN inv_products p ON p.asin = pp.asin
     WHERE pp.staged AND pp.qty > 0 ORDER BY p.name`)).rows;
  const next = { items: nextRows, jobs: nextRows.length, units: nextRows.reduce((n, r) => n + r.qty, 0) };
  // for duos, also return the component names so the worker knows what to grab
  const out = [];
  for (const r of rows.rows) {
    let components = [];
    if (r.is_duo) {
      const c = await pool.query(
        `SELECT b.component_asin AS asin, p.name, p.location, p.case_qty, COALESCE(s.onhand,0) AS onhand, COALESCE(b.qty,1) AS per,
           (COALESCE((SELECT SUM(qty) FROM inv_pending_prep WHERE asin=b.component_asin AND is_duo=false),0)
            + COALESCE((SELECT SUM(pp.qty*bb.qty) FROM inv_pending_prep pp JOIN inv_bundles bb ON bb.bundle_asin=pp.asin WHERE bb.component_asin=b.component_asin),0))::int AS pending,
           (COALESCE((SELECT qty FROM inv_prepped WHERE asin=b.component_asin),0)
            + COALESCE((SELECT SUM(pr.qty*bc.qty) FROM inv_prepped pr JOIN inv_bundles bc ON bc.bundle_asin=pr.asin WHERE bc.component_asin=b.component_asin),0))::int AS prepped
         FROM inv_bundles b JOIN inv_products p ON p.asin=b.component_asin
         LEFT JOIN inv_stock s ON s.asin=b.component_asin
         WHERE b.bundle_asin=$1`, [r.asin]);
      // Available as On Hand counts it (on hand less pending prep and prepped):
      // the card showed the raw total, 999 for each Tea Tree Lavender Mint
      // bottle while On Hand said 0, because the job's own bottles and the
      // built boxes were still in it (owner 10/31).
      components = c.rows.map(x => ({ ...x, available: Math.max(0, Number(x.onhand) - x.pending - x.prepped) }));
    }
    out.push({ ...r, components });
  }
  // Units AS SHIPPED — a duo is ONE sellable unit (one FNSKU), matching Amazon/3rd-party plan counts
  // (shipment jobs only; PRELABELING ONLY jobs aren't going anywhere yet)
  const ship = out.filter(x => !x.prelabel);
  const totalUnits = ship.reduce((s,x)=> s + x.qty, 0);
  // Bottles actually handled on the floor (duo = 2 bottles) — for prep-labor context
  const totalBottles = ship.reduce((s,x)=> s + (x.is_duo ? x.qty*2 : x.qty), 0);
  const duoCount = ship.filter(x=>x.is_duo).reduce((s,x)=> s + x.qty, 0);

  // Who is on each job right now, and since when.
  try {
    const cr = await pool.query(
      'SELECT job_id, employee, joined_at FROM inv_prep_crew WHERE left_at IS NULL ORDER BY joined_at');
    const byJob = {};
    for (const c of cr.rows) (byJob[c.job_id] = byJob[c.job_id] || []).push({ employee: c.employee, since: c.joined_at });
    for (const x of out) x.crew = byJob[x.id] || [];
  } catch (e) {
    for (const x of out) x.crew = [];
  }

  // Open shipments in Shipment Production that include each product, so a job
  // being prepped can jump straight to building its boxes (owner's ask).
  // Keyed by ASIN as on the shipment (a duo under the duo ASIN, like the job).
  const openShipments = {};
  try {
    const os = await pool.query(
      `WITH planned AS (
         SELECT s.shipment_id, s.name, s.fc, s.created_at, i->>'asin' AS asin, SUM((i->>'qty')::int)::int AS planned
         FROM inv_pack_shipments s, jsonb_array_elements(COALESCE(s.amz->'items','[]'::jsonb)) i
         WHERE s.status='packing' AND COALESCE(s.amz_status,'') NOT IN ('CANCELLED','CLOSED','DELETED')
         GROUP BY s.shipment_id, s.name, s.fc, s.created_at, i->>'asin')
       SELECT p.*, COALESCE((SELECT SUM((bi->>'qty')::int) FROM inv_pack_boxes b, jsonb_array_elements(b.items) bi
                   WHERE b.shipment_id=p.shipment_id AND b.status='closed' AND bi->>'asin'=p.asin),0)::int AS built
       FROM planned p ORDER BY p.created_at DESC`);
    for (const r of os.rows) (openShipments[r.asin] = openShipments[r.asin] || []).push({ shipmentId: r.shipment_id, name: r.name, fc: r.fc, planned: r.planned, built: r.built });
  } catch (e) { console.error('[Pending prep] open shipments:', e.message); }

  // Products, not jobs: a split job is two halves of one product, and the
  // owner checks this against Source Correct's "Total SKUs" (it read one
  // higher for every split job, 10/22).
  const totalRequests = new Set(ship.map(x => x.asin + '|' + (x.is_duo ? 1 : 0))).size;
  res.json({ items: out, totalRequests, totalUnits, totalBottles, duoCount, openShipments, next });
});

// Tick / untick many jobs at once (Pending Prep "Select all"). Only the
// shipment-plan tick: no stock moves.
app.post('/api/pending-prep/in-plan-many', auth, async (req, res) => {
  const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(x => parseInt(x, 10)).filter(x => x > 0).slice(0, 2000);
  if (!ids.length) return res.status(400).json({ ok: false, error: 'Nothing to tick.' });
  const on = !!req.body.inPlan;
  // Both halves of a split job go into a shipment together: ticking only
  // part 1 sent half the product's units to the plan.
  const sel = `(id = ANY($1) OR split_group IN (SELECT split_group FROM inv_pending_prep WHERE id = ANY($1) AND split_group IS NOT NULL))`;
  const r = await pool.query(on ? `UPDATE inv_pending_prep SET in_plan=true, in_plan_at=COALESCE(in_plan_at, now()) WHERE ${sel} AND NOT staged AND NOT prelabel`
                                : `UPDATE inv_pending_prep SET in_plan=false, in_plan_at=NULL WHERE ${sel}`, [ids]);
  res.json({ ok: true, changed: r.rowCount });
});
// Mark / unmark a job as added to the 3rd-party shipment plan software
app.post('/api/pending-prep/in-plan', auth, async (req, res) => {
  const { id, inPlan } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  // The whole split job (both halves) at once, as in in-plan-many.
  const sel = `(id=$1 OR split_group = (SELECT split_group FROM inv_pending_prep WHERE id=$1 AND split_group IS NOT NULL))`;
  if (inPlan) await pool.query(`UPDATE inv_pending_prep SET in_plan=true, in_plan_at=now() WHERE ${sel} AND NOT staged AND NOT prelabel`, [id]);
  else await pool.query(`UPDATE inv_pending_prep SET in_plan=false, in_plan_at=NULL WHERE ${sel}`, [id]);
  res.json({ ok: true });
});

const NEXT_BATCH_MSG = 'This job is in the next batch. It opens once the next batch is released.';
// Claim a prep job (worker starts on it)
// Resolve a submitted name to an active team member, or null.
async function resolveEmployee(name) {
  const who = String(name || '').trim();
  if (!who) return null;
  const r = await pool.query(
    'SELECT display_name FROM inv_employees WHERE active AND lower(display_name)=lower($1)', [who]);
  return r.rows.length ? r.rows[0].display_name : null;
}

// Is this person already open on a DIFFERENT job?
async function openJobElsewhere(employee, exceptJobId) {
  const r = await pool.query(
    `SELECT c.job_id, c.joined_at, p.name
     FROM inv_prep_crew c
     LEFT JOIN inv_pending_prep pp ON pp.id = c.job_id
     LEFT JOIN inv_products p ON p.asin = pp.asin
     WHERE c.left_at IS NULL AND lower(c.employee)=lower($1) AND c.job_id <> $2
       AND pp.id IS NOT NULL
     LIMIT 1`, [employee, exceptJobId || -1]);
  return r.rows.length ? { id: r.rows[0].job_id, name: r.rows[0].name || 'another item', since: r.rows[0].joined_at } : null;
}

const PREP_CREW_MAX = 3;

// Add a prepper to a job that is already running.
app.post('/api/pending-prep/crew/join', auth, async (req, res) => {
  const { id, name } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id required' });
  const who = await resolveEmployee(name);
  if (!who) return res.status(400).json({ error: 'Pick your name from the list.' });
  // Any job (single or duo) takes up to PREP_CREW_MAX people working it
  // together. It was duo-only for a while (#147); the owner asked for it back
  // on singles. Completing splits the units across the crew by time on the
  // job (inv_prep_log.crew), so each person's speed still comes out right.
  const job = await pool.query('SELECT staged FROM inv_pending_prep WHERE id=$1', [id]);
  if (!job.rows.length) return res.status(404).json({ ok: false, error: 'Job not found' });
  if (job.rows[0].staged) return res.status(409).json({ ok: false, error: NEXT_BATCH_MSG });

  const dup = await pool.query(
    'SELECT 1 FROM inv_prep_crew WHERE job_id=$1 AND lower(employee)=lower($2) AND left_at IS NULL', [id, who]);
  if (dup.rows.length) return res.json({ ok: false, already: true, employee: who });
  const onIt = await pool.query('SELECT count(*)::int AS n FROM inv_prep_crew WHERE job_id=$1 AND left_at IS NULL', [id]);
  if (onIt.rows[0].n >= PREP_CREW_MAX) return res.status(409).json({ ok: false, error: `This job already has ${PREP_CREW_MAX} people on it.` });

  const busy = await openJobElsewhere(who, id);
  if (busy) return res.json({ ok: false, alreadyOnJob: true, other: busy });

  await pool.query('INSERT INTO inv_prep_crew(job_id, employee) VALUES($1,$2)', [id, who]);
  res.json({ ok: true, employee: who });
});

// One person steps off a job that keeps running.
app.post('/api/pending-prep/crew/leave', auth, async (req, res) => {
  const { id, name } = req.body || {};
  if (!id || !name) return res.status(400).json({ error: 'id + name required' });
  const r = await pool.query(
    `UPDATE inv_prep_crew SET left_at=now()
     WHERE job_id=$1 AND lower(employee)=lower($2) AND left_at IS NULL RETURNING employee, joined_at`,
    [id, name]);
  if (!r.rows.length) return res.json({ ok: false, notOnJob: true });

  // If that was the last one, the job goes back to unclaimed.
  const left = await pool.query('SELECT employee FROM inv_prep_crew WHERE job_id=$1 AND left_at IS NULL', [id]);
  if (!left.rows.length) {
    await pool.query('UPDATE inv_pending_prep SET claimed_by=NULL, claimed_at=NULL WHERE id=$1', [id]);
  } else {
    await pool.query('UPDATE inv_pending_prep SET claimed_by=$1 WHERE id=$2', [left.rows[0].employee, id]);
  }
  res.json({ ok: true, employee: r.rows[0].employee, remaining: left.rows.length });
});

app.post('/api/pending-prep/claim', auth, async (req, res) => {
  const { id, name } = req.body;
  const who = (name||'').trim();
  if (!id || !who) return res.status(400).json({ error: 'id + name required' });

  // Free text produced "Z", "Sam" and "ZAIA" for one person, which cannot be
  // matched to timesheets later. Only a listed team member may claim.
  const canonical = await resolveEmployee(who);
  if (!canonical) return res.status(400).json({ error: 'Pick your name from the list — free text is not accepted.' });

  const cur = await pool.query('SELECT claimed_by, is_duo, split_group, split_part, staged FROM inv_pending_prep WHERE id=$1', [id]);
  if (!cur.rows.length) return res.status(404).json({ error: 'Job not found' });
  if (cur.rows[0].staged) return res.status(409).json({ ok: false, error: NEXT_BATCH_MSG });
  // Split job: part 2 starts only once part 1 is being worked on or done
  // (owner's rule), so a lone worker always takes part 1.
  if (cur.rows[0].split_part === 2 && cur.rows[0].split_group != null) {
    const p1 = await pool.query('SELECT claimed_by FROM inv_pending_prep WHERE split_group=$1 AND split_part=1 AND id<>$2 AND qty>0', [cur.rows[0].split_group, id]);
    if (p1.rows.length && !p1.rows[0].claimed_by)
      return res.status(409).json({ ok: false, partFirst: true, error: 'Work on PART 1 first. Part 2 opens once someone has started part 1 (or it is done).' });
  }
  // A job someone already started: tapping Start joins their crew, up to
  // PREP_CREW_MAX people (singles too, not just duos).
  if (cur.rows[0].claimed_by && cur.rows[0].claimed_by.toLowerCase() !== canonical.toLowerCase()) {
    const onIt = await pool.query('SELECT count(*)::int AS n FROM inv_prep_crew WHERE job_id=$1 AND left_at IS NULL AND lower(employee)<>lower($2)', [id, canonical]);
    if (onIt.rows[0].n >= PREP_CREW_MAX)
      return res.status(409).json({ ok: false, error: `This job already has ${PREP_CREW_MAX} people on it.` });
  }

  // ONE JOB AT A TIME per person.
  const busy = await openJobElsewhere(canonical, id);
  if (busy) return res.json({ ok: false, alreadyOnJob: true, other: busy });

  const already = await pool.query(
    'SELECT 1 FROM inv_prep_crew WHERE job_id=$1 AND lower(employee)=lower($2) AND left_at IS NULL', [id, canonical]);
  if (!already.rows.length) {
    await pool.query('INSERT INTO inv_prep_crew(job_id, employee) VALUES($1,$2)', [id, canonical]);
  }
  if (!cur.rows[0].claimed_by) {
    await pool.query('UPDATE inv_pending_prep SET claimed_by=$1, claimed_at=now() WHERE id=$2', [canonical, id]);
  }
  res.json({ ok: true, claimedBy: canonical });
});

// Release a claim
// Release the WHOLE job — everyone still on it steps off.
app.post('/api/pending-prep/release', auth, async (req, res) => {
  const id = req.body && req.body.id;
  await pool.query('UPDATE inv_prep_crew SET left_at=now() WHERE job_id=$1 AND left_at IS NULL', [id]);
  await pool.query('UPDATE inv_pending_prep SET claimed_by=NULL, claimed_at=NULL WHERE id=$1', [id]);
  res.json({ ok: true });
});

// Delete a single prep log entry (for removing test data)
app.post('/api/prep-log/delete', ownerAuth, async (req, res) => {
  const { id } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  await pool.query('DELETE FROM inv_prep_log WHERE id=$1', [id]);
  res.json({ ok: true });
});

// Delete old/bad labor rows from Labeling speed's raw data: prep jobs (speed
// only — no stock) and Homebase punches (these also feed the P&L's labor
// dollars; the screen warns). Owner only. Re-importing that pay period's
// CSV brings deleted punches back.
app.post('/api/labor/delete', ownerAuth, async (req, res) => {
  const ids = a => (Array.isArray(a) ? a : []).map(x => parseInt(x, 10)).filter(x => x > 0).slice(0, 5000);
  const jobs = ids(req.body && req.body.jobs), punches = ids(req.body && req.body.punches);
  if (!jobs.length && !punches.length) return res.status(400).json({ ok: false, error: 'Nothing picked to delete.' });
  const out = await withTx(async (db) => ({
    jobs: jobs.length ? (await db.query('DELETE FROM inv_prep_log WHERE id = ANY($1::int[])', [jobs])).rowCount : 0,
    punches: punches.length ? (await db.query('DELETE FROM inv_timecards WHERE id = ANY($1::int[])', [punches])).rowCount : 0,
  }));
  res.json({ ok: true, deleted: out });
});

// Clear ALL prep log entries (wipe test data)
app.post('/api/prep-log/clear-all', ownerAuth, async (req, res) => {
  const r = await pool.query('DELETE FROM inv_prep_log');
  res.json({ ok: true, deleted: r.rowCount });
});

// Each job's time counts only while its crew was clocked in (Homebase
// punches, overlapSec): jobs stay claimed when people go home, so the raw
// claim → finish timer ran across nights. A job with no overlapping punch
// yet (that pay period not uploaded, or a name not on the team) keeps its
// raw timer and is counted in rawJobs so the screen can say so.
async function clockedPrepSec(rows) {
  const out = {};
  if (!rows.length) return out;
  const emps = (await pool.query('SELECT id, display_name, homebase_name FROM inv_employees')).rows;
  const key = x => String(x || '').trim().toLowerCase(), empOf = {};
  for (const e of emps) for (const k of [e.display_name, e.homebase_name]) if (k) empOf[key(k)] = e;
  const minStart = rows.reduce((m, r) => r.started_at && new Date(r.started_at) < m ? new Date(r.started_at) : m, new Date());
  const cards = (await pool.query('SELECT employee_id, clock_in, clock_out FROM inv_timecards WHERE clock_out >= $1', [minStart])).rows;
  const shifts = {};
  for (const c of cards) (shifts[c.employee_id] = shifts[c.employee_id] || []).push({ in: c.clock_in, out: c.clock_out });
  const byName = n => { const e = empOf[key(n)]; return e ? shifts[e.id] || [] : []; };
  for (const r of rows) {
    // Split between the crew (crewShares); a job nobody has punches for yet
    // keeps its raw timer, all on the claimer, flagged 'raw'.
    const sh = r.started_at ? crewShares(r, byName) : [];
    const sec = sh.reduce((t, x) => t + x.sec, 0);
    out[r.id] = sec > 0
      ? { sec, src: 'clock', shares: sh.filter(x => x.sec > 0 || x.units > 0).map(x => ({ worker: (empOf[key(x.name)] || {}).display_name || x.name, units: x.units, sec: x.sec })) }
      : { sec: r.duration_sec, src: 'raw', shares: [{ worker: r.worker, units: r.units || 0, sec: r.duration_sec }] };
  }
  return out;
}

// Prep performance metrics — recent jobs + per-worker + per-ASIN productivity
app.get('/api/prep-performance', auth, async (req, res) => {
  const days = parseInt(req.query.days) || 30;
  const since = new Date(Date.now() - days*24*60*60*1000).toISOString();
  const rows = (await pool.query(
    `SELECT id, asin, name, qty, is_duo, units, worker, started_at, finished_at, duration_sec, crew
     FROM inv_prep_log WHERE finished_at >= $1 ORDER BY finished_at DESC`, [since])).rows;
  const clk = await clockedPrepSec(rows);
  const uph = (u, sec) => sec > 0 ? Math.round((u / (sec / 3600)) * 10) / 10 : null;
  const group = keyFn => {
    const g = {};
    for (const r of rows) {
      const c = clk[r.id]; if (c.sec == null) continue;
      const k = keyFn(r), x = g[k.k] = g[k.k] || { ...k.v, jobs: 0, units: 0, total_sec: 0 };
      x.jobs++; x.units += r.units || 0; x.total_sec += c.sec;
    }
    return Object.values(g).map(x => ({ ...x, units_per_hour: uph(x.units, x.total_sec) }));
  };
  // By worker: each person's share of every job they were on (crew split).
  const bw = {};
  for (const r of rows) for (const x of clk[r.id].shares) {
    if (x.sec == null) continue;
    const w = bw[x.worker || ''] = bw[x.worker || ''] || { worker: x.worker, jobs: 0, units: 0, total_sec: 0 };
    w.jobs++; w.units += x.units; w.total_sec += x.sec;
  }
  const byWorker = Object.values(bw).map(x => ({ ...x, units: Math.round(x.units), units_per_hour: uph(x.units, x.total_sec) })).sort((a, b) => b.units - a.units);
  const byAsin = group(r => ({ k: r.asin + '|' + (r.name || ''), v: { asin: r.asin, name: r.name } }))
    .sort((a, b) => (a.units_per_hour == null) - (b.units_per_hour == null) || (a.units_per_hour || 0) - (b.units_per_hour || 0));
  const recent = rows.slice(0, 100).map(r => ({ ...r, crew: undefined, worker: clk[r.id].shares.map(x => x.worker).join(' + ') || r.worker,
    raw_duration_sec: r.duration_sec, duration_sec: clk[r.id].sec, time_src: clk[r.id].src }));
  const units = rows.reduce((t, r) => t + (r.units || 0), 0), total_sec = rows.reduce((t, r) => t + (clk[r.id].sec || 0), 0);
  res.json({ days, recent, byWorker, byAsin,
             totals: { jobs: rows.length, units, total_sec, unitsPerHour: uph(units, total_sec), rawJobs: rows.filter(r => clk[r.id].src === 'raw').length } });
});

// Complete a prep job WITHOUT scanning — moves it straight to Prepped & Ready
app.post('/api/pending-prep/complete', auth, async (req, res) => {
  const { id, qty, completedBy } = req.body;
  const q = parseInt(qty);
  if (!id || badQty(q)) return res.status(400).json({ error: `id + qty (1–${MAX_QTY}) required` });

  const job = await pool.query('SELECT asin, qty, is_duo, claimed_by, claimed_at, staged, prelabel FROM inv_pending_prep WHERE id=$1', [id]);
  if (!job.rows.length) return res.status(404).json({ error: 'Job not found' });
  if (job.rows[0].staged) return res.status(409).json({ ok: false, error: NEXT_BATCH_MSG });
  const { asin, qty: requested, is_duo } = job.rows[0];
  const who = (completedBy || job.rows[0].claimed_by || 'unknown').trim();

  // availability warning (component-level for duos)
  const parts = await expandToComponents(asin, q);
  const warnings = [];
  for (const part of parts) {
    const st = await pool.query('SELECT onhand FROM inv_stock WHERE asin=$1', [part.asin]);
    const onhand = st.rows[0]?.onhand || 0;
    const committed = await componentCommitted(part.asin);
    const nm = await pool.query('SELECT name FROM inv_products WHERE asin=$1', [part.asin]);
    if (committed + part.qty > onhand) {
      warnings.push({ name: nm.rows[0]?.name || part.asin, onhand, committed, adding: part.qty });
    }
  }

  // Locked, all-or-nothing. A double-submitted Complete used to add the
  // prepped quantity twice and log the job twice.
  const out = await withTx(async (db) => {
    const lk = await db.query('SELECT qty, prelabel FROM inv_pending_prep WHERE id=$1 FOR UPDATE', [id]);
    if (!lk.rows.length) return { status: 409, body: { ok: false, error: 'This job was already completed or removed. Nothing was added.' } };
    const requested = lk.rows[0].qty, pre = !!lk.rows[0].prelabel;
    // move into Prepped & Ready (stored as-scanned: duo asin or single asin);
    // a PRELABELING ONLY job lands under PRE-LABELED SKUS
    await db.query(`INSERT INTO inv_prepped(asin, qty, prelabel_qty) VALUES($1,$2,$3) ON CONFLICT (asin)
      DO UPDATE SET qty = inv_prepped.qty + $2, prelabel_qty = inv_prepped.prelabel_qty + $3, updated_at=now()`, [asin, q, pre ? q : 0]);
    const nm = await db.query('SELECT name FROM inv_products WHERE asin=$1', [asin]);
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
      ['prep', asin, nm.rows[0]?.name || asin, q, (pre ? 'Pre-labeling completed by ' : 'Prep completed by ') + who + (is_duo ? ' (duo)' : '')]);

    // ---- record prep performance ----
    const startedAt = job.rows[0].claimed_at || null;
    const durSec = startedAt ? Math.max(1, Math.round((Date.now() - new Date(startedAt).getTime())/1000)) : null;
    const unitsHandled = is_duo ? q * 2 : q;
    // The whole crew on this job (still on it, or left during it), so the
    // units are split between everyone who worked it, not just the claimer.
    const crew = (await db.query(`SELECT employee, joined_at, COALESCE(left_at, now()) AS left_at FROM inv_prep_crew
      WHERE job_id=$1 AND (left_at IS NULL OR $2::timestamptz IS NULL OR left_at >= $2::timestamptz) ORDER BY joined_at`, [id, startedAt])).rows;
    await db.query(
      `INSERT INTO inv_prep_log(asin, name, qty, is_duo, units, worker, started_at, duration_sec, crew)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [asin, nm.rows[0]?.name || asin, q, is_duo, unitsHandled, who, startedAt, durSec, crew.length ? JSON.stringify(crew) : null]);

    // decrement / close the work order. Either way the crew is done with it —
    // open crew rows used to stay open for ever and keep counting minutes.
    const remaining = requested - q;
    if (remaining <= 0) await db.query('DELETE FROM inv_pending_prep WHERE id=$1', [id]);
    else await db.query('UPDATE inv_pending_prep SET qty=$1, claimed_by=NULL, claimed_at=NULL WHERE id=$2', [remaining, id]);
    await db.query('UPDATE inv_prep_crew SET left_at=now() WHERE job_id=$1 AND left_at IS NULL', [id]);

    return { status: 200, body: { ok: true, moved: q, requested, remaining: Math.max(0, remaining), over: remaining < 0 ? Math.abs(remaining) : 0, isDuo: is_duo, warnings, completedBy: who } };
  });
  res.status(out.status).json(out.body);
});

// Adjust / remove a pending prep request
// Send jobs back to On Hand (owner 11/5: "in case I screw up — easier than
// editing 10 SKUs: one click to select each, then send back"). A Pending
// Prep job only sets bottles aside, so removing it moves no stock: they're
// Available on On Hand again. One transaction; each removal is noted in
// Activity (qty 0, so the stock audit doesn't count it), and anyone still on
// a removed job is signed off it. Safe to send twice: a job already gone is
// simply not there.
app.post('/api/pending-prep/remove', auth, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(n => parseInt(n, 10)).filter(n => n > 0))].slice(0, 500);
  if (!ids.length) return res.status(400).json({ ok: false, error: 'Nothing selected.' });
  const rows = await withTx(async (db) => {
    const r = await db.query(`DELETE FROM inv_pending_prep WHERE id = ANY($1::int[])
        RETURNING id, asin, qty, is_duo, prelabel, staged, claimed_by`, [ids]);
    if (!r.rows.length) return [];
    await db.query('UPDATE inv_prep_crew SET left_at=now() WHERE job_id = ANY($1::int[]) AND left_at IS NULL', [r.rows.map(x => x.id)]);
    const names = {}; for (const p of (await db.query('SELECT asin, name FROM inv_products WHERE asin = ANY($1)', [r.rows.map(x => x.asin)])).rows) names[p.asin] = p.name;
    for (const j of r.rows) await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
      ['note', j.asin, names[j.asin] || '', 0, `Pending Prep: ${j.qty} ${j.is_duo ? 'duo' + (j.qty === 1 ? '' : 's') : 'unit' + (j.qty === 1 ? '' : 's')} sent back to On Hand${j.prelabel ? ' (prelabeling job)' : ''}${j.claimed_by ? ' — it was being prepped by ' + j.claimed_by : ''}`]);
    return r.rows;
  });
  res.json({ ok: true, removed: rows.length, units: rows.reduce((n, j) => n + j.qty, 0), jobs: rows });
});
app.post('/api/pending-prep/set', auth, async (req, res) => {
  const { id, qty } = req.body;
  const q = parseInt(qty) || 0;
  if (q <= 0) { await pool.query('DELETE FROM inv_pending_prep WHERE id=$1', [id]); return res.json({ ok: true }); }
  if (badQty(q)) return res.status(400).json({ ok: false, error: `Quantity must be 1–${MAX_QTY}` });
  // Raising a duo work order is checked against the bottles like adding one.
  const short = await withTx(async (db) => {
    const j = await db.query('SELECT asin, qty, is_duo FROM inv_pending_prep WHERE id=$1', [id]);
    const job = j.rows[0];
    if (job && job.is_duo && q > job.qty) {
      await lockDuoBottles(db, job.asin);
      const sh = await duoShortfall(db, job.asin, q, id);
      if (sh.length) return sh;
    } else if (job && q > job.qty) {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['bottle:' + job.asin]);
      const sh = await singleShortfall(db, job.asin, q, id);
      if (sh.length) return Object.assign(sh, { single: true });
    }
    await db.query('UPDATE inv_pending_prep SET qty=$1 WHERE id=$2', [q, id]);
    return null;
  });
  if (short) return res.status(400).json({ ok: false, error: short.single ? singleShortMsg(short) : duoShortMsg(q, short), short, notEnough: true });
  res.json({ ok: true });
});

// ============================================================
// PREPPED & READY (FBA staging)
// ============================================================

// Resolve a scanned code (FNSKU / UPC / ASIN / SKU) to a product
async function resolveCode(code) {
  const raw = String(code).trim();
  const norm = normCode(raw);
  // FNSKU / ASIN / SKU direct
  let r = await pool.query(
    `SELECT asin, sku, name, fnsku FROM inv_products
     WHERE UPPER(fnsku)=UPPER($1) OR UPPER(asin)=UPPER($1) OR UPPER(sku)=UPPER($1) LIMIT 1`, [raw]);
  if (r.rows.length) return r.rows[0];
  // UPC (multi table)
  r = await pool.query(
    `SELECT p.asin, p.sku, p.name, p.fnsku FROM inv_upcs u JOIN inv_products p ON p.asin=u.asin WHERE u.upc_norm=$1 LIMIT 1`, [norm]);
  if (r.rows.length) return r.rows[0];
  return null;
}

// Assign an FNSKU to a product (learn-as-you-scan fallback)
// Look up which product currently has a given FNSKU
app.get('/api/fnsku-lookup/:fnsku', auth, async (req, res) => {
  const fn = req.params.fnsku.trim();
  const r = await pool.query('SELECT asin, name, sku FROM inv_products WHERE UPPER(fnsku)=UPPER($1)', [fn]);
  res.json({ found: r.rows.length>0, products: r.rows });
});

// Re-map an FNSKU to the correct product (clears it from any wrong product first)
// Type a seller SKU for a product that has none (when Amazon's inventory
// doesn't list it yet). Only fills a blank; a SKU already used by another
// product is refused.
// SKU check: one ASIN can carry several seller SKUs at Amazon (an old SKU
// and its replacement). The app keeps one SKU per ASIN and New shipment
// ships under it, so an old SKU there would put units on the wrong listing.
// From the last FBA sync (fba_by_sku): ASINs with 2+ Amazon SKUs, and ASINs
// whose app SKU Amazon doesn't list at all.
async function skuCheck() {
  const c = (await pool.query("SELECT data, updated_at FROM inv_cache WHERE cache_key='fba_by_sku'")).rows[0];
  const bySku = (c && c.data && c.data.bySku) || {};
  const amz = {};
  for (const [sku, f] of Object.entries(bySku)) if (f && f.asin) (amz[f.asin] = amz[f.asin] || []).push({ sku, fulfillable: f.fulfillable || 0, inbound: f.inbound || 0, total: f.total || 0 });
  const prods = (await pool.query('SELECT asin, name, sku FROM inv_products')).rows;
  const rows = [];
  for (const p of prods) {
    const list = (amz[p.asin] || []).sort((a, b) => b.total - a.total);
    const appListed = !p.sku || list.some(x => x.sku === p.sku);
    // Amazon keeps closed/archived SKUs in its FBA records (they don't show in
    // Seller Central's active inventory search), so 2+ SKUs is often harmless.
    // 'risky' = the app's SKU isn't listed, or another SKU holds more stock
    // than it (a sign the app has the old one). Only risky rows warn on New shipment.
    const stock = (x) => (x ? x.fulfillable + x.inbound : 0);
    const mine = list.find(x => x.sku === p.sku);
    const risky = !!p.sku && list.length > 0 && (!appListed || list.some(x => x.sku !== p.sku && stock(x) > stock(mine)));
    if (list.length > 1 || (p.sku && list.length && !appListed)) rows.push({ asin: p.asin, name: p.name, appSku: p.sku || null, appListed, risky, amazon: list });
  }
  return { at: c && c.updated_at, skus: Object.keys(bySku).length, rows };
}
app.get('/api/sku-check', auth, async (req, res) => { res.json({ ok: true, ...(await skuCheck()) }); });
// Switch a product to another of the SKUs Amazon lists under the same ASIN.
app.post('/api/products/use-sku', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim().toUpperCase(), sku = String((req.body && req.body.sku) || '').trim();
  const c = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fba_by_sku'")).rows[0];
  const f = c && c.data && c.data.bySku && c.data.bySku[sku];
  if (!f || f.asin !== asin) return res.status(400).json({ ok: false, error: `Amazon doesn't list SKU ${sku} under ${asin}. Nothing changed.` });
  const other = (await pool.query('SELECT asin, name FROM inv_products WHERE sku=$1 AND asin<>$2', [sku, asin])).rows[0];
  if (other) return res.status(409).json({ ok: false, error: `SKU ${sku} already belongs to ${other.name || other.asin}.` });
  const r = await pool.query('UPDATE inv_products SET sku=$2 WHERE asin=$1', [asin, sku]);
  res.json({ ok: r.rowCount > 0 });
});
app.post('/api/products/set-sku', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim().toUpperCase(), sku = String((req.body && req.body.sku) || '').trim().slice(0, 40);
  if (!/^[A-Z0-9]{10}$/.test(asin) || !sku) return res.status(400).json({ ok: false, error: 'ASIN and SKU are needed.' });
  const other = (await pool.query('SELECT asin, name FROM inv_products WHERE sku=$1 AND asin<>$2', [sku, asin])).rows[0];
  if (other) return res.status(409).json({ ok: false, error: `SKU ${sku} already belongs to ${other.name || other.asin}.` });
  const r = await pool.query("UPDATE inv_products SET sku=$2 WHERE asin=$1 AND (sku IS NULL OR sku='') RETURNING asin", [asin, sku]);
  if (!r.rowCount) return res.status(409).json({ ok: false, error: 'This product already has a SKU (or isn\'t in the catalog). Nothing changed.' });
  res.json({ ok: true });
});
// ---- One ASIN, several Amazon listings (lib/fnsku-pick.js) ----
// The sync keeps a product on its saved SKU's FNSKU, so a new listing for the
// same ASIN never took over and the floor labelled for the old one (Extra-Body
// Sculpting Gel, MITCH Original Pomade, 10/19). After each FBA read: a product
// whose saved listing is gone, with one other left, switches to it; any other
// ASIN Amazon shows under two FNSKUs is listed for the owner to pick on Pending
// Prep / Prepped & Ready, and nothing is guessed.
// The last FBA Inventory API map, for a check run when only the Manage FBA
// Inventory report is new (the morning sync reads it after the stock pull).
let lastFbaMap = null;
async function checkFnskuListings(fba) {
  if (fba) lastFbaMap = fba;
  // Listings with no stock yet are only in the Manage FBA Inventory report
  // (owner 12/1, a new listing the check never saw): add its last rows.
  const myi = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='myi_listings'")).rows[0];
  fba = fnskuPick.mergeListings(fba || lastFbaMap || {}, (myi && myi.data && myi.data.rows) || []);
  // Hand fixes first (fnskuPick.resolvePins): the sync above has just put the
  // saved SKU's FNSKU back, which undid "🔧 Fix a wrong FNSKU mapping".
  const pinRow = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fnsku_pin'")).rows[0];
  const pins = (pinRow && pinRow.data) || {};
  const ackRow = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fnsku_ack'")).rows[0];
  const ack = (ackRow && ackRow.data) || {};
  let pinsChanged = false;
  for (const p of fnskuPick.resolvePins(pins, fba)) {
    const taken = p.release && (await pool.query('SELECT 1 FROM inv_products WHERE sku=$1 AND asin<>$2', [p.sku, p.asin])).rowCount;
    if (p.release && !taken) {
      await pool.query('UPDATE inv_products SET sku=$2, fnsku=$3 WHERE asin=$1', [p.asin, p.sku, p.fnsku]);
      ack[p.asin] = p.skus; delete pins[p.asin]; pinsChanged = true;
      console.log(`[FBA] ${p.asin}: hand-set FNSKU ${p.fnsku} found at Amazon under listing ${p.sku}; product moved to it.`);
    } else await pool.query('UPDATE inv_products SET fnsku=$2 WHERE asin=$1', [p.asin, p.fnsku]);
  }
  if (pinsChanged) { await saveCache('fnsku_pin', pins); await saveCache('fnsku_ack', ack); }
  const cat = (await pool.query('SELECT asin, sku, fnsku FROM inv_products')).rows;
  const r = fnskuPick.findConflicts(cat, fba, ack);
  // a product still pinned by hand: the owner has decided, don't switch or ask
  r.autoSwitch = r.autoSwitch.filter(a => !pins[a.asin]);
  r.conflicts = r.conflicts.filter(c => !pins[c.asin]);
  for (const a of r.autoSwitch) {
    await pool.query('UPDATE inv_products SET sku=$2, fnsku=$3 WHERE asin=$1', [a.asin, a.sku, a.fnsku]);
    console.log(`[FBA] ${a.asin}: saved listing ${a.from.sku || '(none)'} is gone from Amazon; switched to ${a.sku} / ${a.fnsku}.`);
  }
  const prevRow = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fnsku_conflicts'")).rows[0];
  const prevAsins = new Set((((prevRow && prevRow.data) || {}).conflicts || []).map(c => c.asin));
  await saveCache('fnsku_conflicts', { at: new Date().toISOString(), conflicts: r.conflicts, switched: r.autoSwitch });
  // Say so on the phone (owner 12/1: check "automatically"): labels printed
  // with the old FNSKU go to the old listing, so a switch or a pick matters.
  const fresh = r.conflicts.filter(c => !prevAsins.has(c.asin));
  if (r.autoSwitch.length || fresh.length) try {
    const ids = [...r.autoSwitch.map(a => a.asin), ...fresh.map(c => c.asin)];
    const nm = {}; (await pool.query('SELECT asin, name FROM inv_products WHERE asin = ANY($1)', [ids])).rows.forEach(x => { nm[x.asin] = String(x.name || x.asin).slice(0, 60); });
    const lines = [...r.autoSwitch.map(a => `• ${nm[a.asin] || a.asin}: now ${a.fnsku} (was ${a.from.fnsku || 'none'}). Reprint labels not yet shipped.`),
      ...fresh.map(c => `• ${nm[c.asin] || c.asin}: Amazon has ${c.options.length} listings (${c.options.map(o => o.fnsku).join(', ')}). Pick one on Pending Prep.`)];
    sendAlert('Elevate Inventory: FNSKU ' + (r.autoSwitch.length ? 'changed' : 'needs a pick'), lines.join('\n').slice(0, 1500), { tags: 'label' });
  } catch (e) { console.error('[FBA] FNSKU alert failed:', e.message); }
  return r;
}
// What the floor sees: products with more than one Amazon listing to pick from.
// SKUs and FNSKUs only (they're on every label), no money.
app.get('/api/fnsku-conflicts', auth, async (req, res) => {
  const row = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fnsku_conflicts'")).rows[0];
  const d = (row && row.data) || { conflicts: [] };
  const names = d.conflicts.length ? (await pool.query('SELECT asin, name, fnsku, sku FROM inv_products WHERE asin = ANY($1)', [d.conflicts.map(c => c.asin)])).rows : [];
  const by = {}; for (const n of names) by[n.asin] = n;
  // a pick made since the last read hides the row at once
  const ackRow = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fnsku_ack'")).rows[0], ack = (ackRow && ackRow.data) || {};
  const pinRow = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fnsku_pin'")).rows[0], pins = (pinRow && pinRow.data) || {};
  const open = d.conflicts.filter(c => !pins[c.asin] && !c.options.every(o => (ack[c.asin] || []).includes(o.sku)))
    .map(c => Object.assign({}, c, { name: by[c.asin] ? by[c.asin].name : c.asin,
      current: { sku: by[c.asin] ? by[c.asin].sku : c.current.sku, fnsku: by[c.asin] ? by[c.asin].fnsku : c.current.fnsku } }));
  res.json({ ok: true, at: d.at || null, conflicts: open, switched: d.switched || [] });
});
// The pick: this product is labelled and shipped under this listing from now on.
app.post('/api/fnsku-choose', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim(), sku = String((req.body && req.body.sku) || '');
  const row = (await pool.query("SELECT data FROM inv_cache WHERE cache_key='fnsku_conflicts'")).rows[0];
  const c = row && row.data && (row.data.conflicts || []).find(x => x.asin === asin);
  const opt = c && c.options.find(o => o.sku === sku);
  if (!opt) return res.status(400).json({ ok: false, error: 'That listing isn’t one Amazon showed for this product. Refresh and try again.' });
  const out = await withTx(async (db) => {
    const other = (await db.query('SELECT asin FROM inv_products WHERE sku=$1 AND asin<>$2', [sku, asin])).rows[0];
    if (other) return { status: 409, body: { ok: false, error: `SKU ${sku} already belongs to ${other.asin}.` } };
    const u = await db.query('UPDATE inv_products SET sku=$2, fnsku=$3 WHERE asin=$1', [asin, sku, opt.fnsku]);
    if (!u.rowCount) return { status: 404, body: { ok: false, error: 'Product not in the catalog.' } };
    // remember the choice among exactly these listings; a new one asks again
    const ackRow = (await db.query("SELECT data FROM inv_cache WHERE cache_key='fnsku_ack' FOR UPDATE")).rows[0];
    const ack = (ackRow && ackRow.data) || {}; ack[asin] = c.options.map(o => o.sku);
    await db.query(`INSERT INTO inv_cache(cache_key, data, updated_at) VALUES('fnsku_ack',$1,now())
      ON CONFLICT (cache_key) DO UPDATE SET data=$1, updated_at=now()`, [JSON.stringify(ack)]);
    await db.query("UPDATE inv_cache SET data = data - $1::text WHERE cache_key='fnsku_pin'", [asin]);
    console.log(`[FNSKU] ${asin}: labels now use ${opt.fnsku} (listing ${sku}); was ${c.current.fnsku || 'none'}.`);
    return { status: 200, body: { ok: true, sku, fnsku: opt.fnsku } };
  });
  res.status(out.status).json(out.body);
});

app.post('/api/remap-fnsku', auth, async (req, res) => {
  const { fnsku, asin } = req.body;
  const fn = (fnsku||'').trim();
  if (!fn || !asin) return res.status(400).json({ error: 'fnsku + asin required' });
  // One transaction: a mistyped ASIN used to clear the FNSKU from the right
  // product, assign it nowhere, and still report ok.
  const ok = await withTx(async (db) => {
    // clear this FNSKU from any product that wrongly has it
    await db.query("UPDATE inv_products SET fnsku=NULL WHERE UPPER(fnsku)=UPPER($1)", [fn]);
    // assign to the correct product
    const r = await db.query('UPDATE inv_products SET fnsku=$1 WHERE asin=$2', [fn, asin]);
    if (!r.rowCount) throw Object.assign(new Error('No product with ASIN ' + asin + ' — nothing changed.'), { code: 'NOASIN' });
    // Pin it, or the next sync puts the saved SKU's FNSKU back (the gel and the
    // pomade, 10/19). checkFnskuListings releases the pin once Amazon shows this
    // FNSKU under one of the ASIN's listings, and moves the product onto it.
    const pinRow = (await db.query("SELECT data FROM inv_cache WHERE cache_key='fnsku_pin' FOR UPDATE")).rows[0];
    const pins = (pinRow && pinRow.data) || {};
    for (const a of Object.keys(pins)) if (String(pins[a]).toUpperCase() === fn.toUpperCase()) delete pins[a];
    pins[asin] = fn;
    await db.query(`INSERT INTO inv_cache(cache_key, data, updated_at) VALUES('fnsku_pin',$1,now())
      ON CONFLICT (cache_key) DO UPDATE SET data=$1, updated_at=now()`, [JSON.stringify(pins)]);
    console.log(`[FNSKU] ${asin}: set by hand to ${fn} (kept over the sync).`);
    return true;
  }).catch(e => { if (e.code === 'NOASIN') return e.message; throw e; });
  if (ok !== true) return res.status(404).json({ ok: false, error: ok });
  res.json({ ok: true });
});

app.post('/api/assign-fnsku', auth, async (req, res) => {
  const { asin, fnsku } = req.body;
  await pool.query('UPDATE inv_products SET fnsku=$1 WHERE asin=$2', [(fnsku||'').trim(), asin]);
  res.json({ ok: true });
});

// Scan an item into Prepped. Stores the item AS SCANNED (duo shows as duo, single as single).
// The on-hand warning still checks component availability underneath.
// ============================================================
// CYCLE COUNTS
// Count one rack location: the app lists what should be there, the counter
// scans what is, and saving sets On Hand to match. Prepped units sit in
// staging, not on the rack, so the rack is expected to hold
// on hand − prepped, and the new On Hand is counted + prepped.
// ============================================================
app.get('/api/count/location/:loc', auth, async (req, res) => {
  const loc = normLoc(req.params.loc);
  if (!loc) return res.status(400).json({ ok: false, error: 'Unknown location ' + req.params.loc });
  const r = await pool.query(
    `SELECT p.asin, p.name, p.image, p.fnsku, COALESCE(s.onhand,0) AS onhand
     FROM inv_products p LEFT JOIN inv_stock s ON s.asin=p.asin
     WHERE p.location=$1 AND p.asin NOT IN (SELECT bundle_asin FROM inv_bundles) ORDER BY p.name`, [loc]);
  const items = [];
  for (const x of r.rows) {
    const staged = await componentCommitted(x.asin);
    items.push({ ...x, staged, expected: Math.max(0, x.onhand - staged) });
  }
  const last = await pool.query('SELECT counted_by, created_at FROM inv_counts WHERE location=$1 ORDER BY id DESC LIMIT 1', [loc]);
  res.json({ ok: true, location: loc, items, lastCount: last.rows[0] || null });
});

app.post('/api/count/apply', auth, async (req, res) => {
  const loc = normLoc(req.body.location);
  const by = String(req.body.countedBy || '').trim().slice(0, 60) || 'unknown';
  const counts = Array.isArray(req.body.counts) ? req.body.counts : [];
  if (!loc) return res.status(400).json({ ok: false, error: 'location required' });
  for (const c of counts) {
    const n = parseInt(c.counted, 10);
    if (!c.asin || !Number.isInteger(n) || n < 0 || n > MAX_QTY) return res.status(400).json({ ok: false, error: `Bad count for ${c.asin}` });
  }
  const out = await withTx(async (db) => {
    const lines = [];
    for (const c of counts) {
      const counted = parseInt(c.counted, 10);
      const p = await db.query('SELECT name FROM inv_products WHERE asin=$1', [c.asin]);
      if (!p.rows.length) continue;
      await db.query('INSERT INTO inv_stock(asin, onhand) VALUES($1,0) ON CONFLICT (asin) DO NOTHING', [c.asin]);
      const st = await db.query('SELECT onhand FROM inv_stock WHERE asin=$1 FOR UPDATE', [c.asin]);
      const before = st.rows[0].onhand;
      const staged = await componentCommitted(c.asin);
      const after = counted + staged;
      const delta = after - before;
      lines.push({ asin: c.asin, name: p.rows[0].name, counted, staged, before, after, delta });
      if (delta !== 0) {
        await db.query('UPDATE inv_stock SET onhand=$2 WHERE asin=$1', [c.asin, after]);
        await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
          ['adjust', c.asin, p.rows[0].name, delta, `Cycle count ${loc} by ${by}: ${before} → ${after}`]);
      }
      // A product found here that was filed elsewhere now lives here.
      if (c.moveHere) await db.query('UPDATE inv_products SET location=$2 WHERE asin=$1', [c.asin, loc]);
    }
    await db.query('INSERT INTO inv_counts(location, counted_by, lines) VALUES($1,$2,$3)', [loc, by, JSON.stringify(lines)]);
    return lines;
  });
  res.json({ ok: true, location: loc, lines: out, adjusted: out.filter(l => l.delta !== 0).length });
});

// ============================================================
// ON HAND CORRECTION: units missing on the floor (delta < 0), or found again
// (delta > 0). Changes On Hand by exactly delta, logged in Activity and in
// inv_shrink so the product's card shows the dates and the tally. Undoable.
// On Hand can't drop below what is prepped: those units are in staging, so
// the prepped count has to be corrected first.
// ============================================================
app.post('/api/onhand/adjust', auth, async (req, res) => {
  const asin = String(req.body.asin || '').trim();
  const delta = Number(req.body.delta);
  if (!asin || !Number.isInteger(delta) || delta === 0 || badQty(Math.abs(delta))) {
    return res.status(400).json({ ok: false, error: `Type how many units (1–${MAX_QTY}).` });
  }
  const out = await withTx(async (db) => {
    const p = await db.query('SELECT name FROM inv_products WHERE asin=$1', [asin]);
    if (!p.rows.length) return { status: 404, body: { ok: false, error: 'Unknown product ' + asin } };
    await db.query('INSERT INTO inv_stock(asin, onhand) VALUES($1,0) ON CONFLICT (asin) DO NOTHING', [asin]);
    const st = await db.query('SELECT onhand FROM inv_stock WHERE asin=$1 FOR UPDATE', [asin]);
    const before = st.rows[0].onhand || 0, after = before + delta;
    const staged = await componentCommitted(asin);
    if (after < staged) {
      return { status: 400, body: { ok: false, error: `Only ${before} on hand and ${staged} of them are prepped: On Hand can't go to ${after}. Fix the prepped count first.` } };
    }
    const name = p.rows[0].name || asin;
    await db.query('UPDATE inv_stock SET onhand=$2 WHERE asin=$1', [asin, after]);
    const sh = await db.query('INSERT INTO inv_shrink(asin, delta, before_qty, after_qty) VALUES($1,$2,$3,$4) RETURNING id', [asin, delta, before, after]);
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
      ['adjust', asin, name, delta, `${delta < 0 ? 'Missing' : 'Found'} ${Math.abs(delta)}: on hand ${before} → ${after}`]);
    const undoId = await recordUndo(db, 'adjust', `${delta < 0 ? 'Missing' : 'Found'} ${Math.abs(delta)} × ${name.slice(0, 40)}`,
      [{ t: 'stock', asin, onhand: -delta }, { t: 'shrink', id: sh.rows[0].id, asin }]);
    return { status: 200, body: { ok: true, asin, before, after, delta, undoId } };
  });
  res.status(out.status).json(out.body);
});

app.post('/api/undo/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ ok: false, error: 'bad id' });
  const out = await withTx(db => applyUndo(db, id));
  res.status(out.status).json(out.body);
});
app.post('/api/prep/scan', auth, async (req, res) => {
  const { code, qty } = req.body;
  const q = parseInt(qty);
  if (!code || badQty(q)) return res.status(400).json({ error: `code + qty (1–${MAX_QTY}) required` });
  const prod = await resolveCode(code);
  if (!prod) return res.json({ ok: false, reason: 'unknown_code', code });

  // components this scan consumes (duo → 2 singles, single → itself) — for the WARNING only
  const parts = await expandToComponents(prod.asin, q);
  const isBundle = parts.length > 1 || (parts[0] && parts[0].fromBundle);

  // warning: check on-hand for each component, accounting for what's already committed to prep
  // (both prepped duos and prepped singles consume the same component stock)
  let warnings = [];
  for (const part of parts) {
    const st = await pool.query('SELECT onhand FROM inv_stock WHERE asin=$1', [part.asin]);
    const onhand = st.rows[0]?.onhand || 0;
    // how much of this component is already committed by existing prepped items?
    const committed = await componentCommitted(part.asin);
    const nm = await pool.query('SELECT name FROM inv_products WHERE asin=$1', [part.asin]);
    if (committed + part.qty > onhand) {
      warnings.push({ name: nm.rows[0]?.name || part.asin, onhand, committed, adding: part.qty });
    }
  }

  const out = await withTx(async (db) => {
    // store prepped AS SCANNED (the duo asin, or the single asin)
    await db.query('INSERT INTO inv_prepped(asin, qty) VALUES($1,$2) ON CONFLICT (asin) DO UPDATE SET qty = inv_prepped.qty + $2, updated_at=now()', [prod.asin, q]);
    // decrement the matching PENDING PREP work order (if any). Row-locked: two
    // scans at once used to both read 10 and both write 9.
    let pendingInfo = null;
    const undoOps = [{ t: 'prepped', asin: prod.asin, qty: -q, pre: 0 }];
    // A split job is two rows: the scan counts down part 1, then spills into part 2.
    // Shipment jobs first; what's left counts down a PRELABELING ONLY job and
    // is pre-labelled stock (undo takes it back off that count).
    const pend = await db.query('SELECT id, qty, is_duo, split_group, split_part, prelabel FROM inv_pending_prep WHERE asin=$1 AND NOT staged ORDER BY prelabel, id FOR UPDATE', [prod.asin]);
    if (pend.rows.length) {
      const requested = pend.rows.reduce((t, x) => t + x.qty, 0);
      let left = q;
      for (const row of pend.rows) {
        if (left <= 0) break;
        const take = Math.min(left, row.qty);
        if (row.prelabel) {
          await db.query('UPDATE inv_prepped SET prelabel_qty = prelabel_qty + $2 WHERE asin=$1', [prod.asin, take]);
          undoOps[0].pre -= take;
        }
        undoOps.push({ t: 'pending', id: row.id, asin: prod.asin, is_duo: row.is_duo, qty: take, group: row.split_group, part: row.split_part, prelabel: !!row.prelabel });
        if (row.qty - take <= 0) {
          await db.query('DELETE FROM inv_pending_prep WHERE id=$1', [row.id]);
          await db.query('UPDATE inv_prep_crew SET left_at=now() WHERE job_id=$1 AND left_at IS NULL', [row.id]);
        } else await db.query('UPDATE inv_pending_prep SET qty=$1 WHERE id=$2', [row.qty - take, row.id]);
        left -= take;
      }
      pendingInfo = { requested, scanned: q, remaining: Math.max(0, requested - q), over: Math.max(0, q - requested) };
    }
    await db.query('INSERT INTO inv_activity(direction,asin,name,qty,note) VALUES($1,$2,$3,$4,$5)',
      ['prep', prod.asin, prod.name, q, isBundle ? 'Prepped duo' : 'Prepped']);
    const undoId = await recordUndo(db, 'prep', `Prepped ${q} × ${(prod.name || prod.asin).slice(0, 40)}`, undoOps);
    return { pendingInfo, undoId };
  });

  res.json({ ok: true, product: prod, qty: q, isBundle, warnings, pendingInfo: out.pendingInfo, undoId: out.undoId });
});

// How many units of a component ASIN are committed across all prepped items
// (counts prepped singles of that asin + prepped duos that contain it)
async function componentCommitted(componentAsin) {
  // direct prepped of this asin
  const direct = await pool.query('SELECT COALESCE(qty,0) AS q FROM inv_prepped WHERE asin=$1', [componentAsin]);
  let total = direct.rows[0]?.q || 0;
  // prepped bundles that include this component
  const bundles = await pool.query(
    `SELECT pr.qty * b.qty AS q FROM inv_prepped pr
     JOIN inv_bundles b ON b.bundle_asin = pr.asin
     WHERE b.component_asin = $1`, [componentAsin]);
  for (const r of bundles.rows) total += r.q;
  return total;
}

// Current prepped list — items shown AS SCANNED (duos as duos, singles as singles)
app.get('/api/prep/list', auth, async (req, res) => {
  const rows = await pool.query(
    `SELECT pr.asin, p.name, p.sku, p.fnsku, p.image, p.upc, pr.qty - pr.prelabel_qty AS prepped, pr.prelabel_qty, s.onhand, COALESCE(pr.in_plan,false) AS in_plan
     FROM inv_prepped pr JOIN inv_products p ON p.asin=pr.asin LEFT JOIN inv_stock s ON s.asin=pr.asin
     WHERE pr.qty > 0 ORDER BY p.name`);
  // mark which are bundles
  const all = [];
  for (const r of rows.rows) {
    const b = await pool.query('SELECT 1 FROM inv_bundles WHERE bundle_asin=$1 LIMIT 1', [r.asin]);
    all.push({ ...r, isBundle: b.rows.length>0 });
  }
  // items: ready for a shipment (what the ticks and shipments read);
  // prelabeled: PRE-LABELED SKUS, labelled but not for any shipment yet.
  const out = all.filter(x => x.prepped > 0);
  const prelabeled = all.filter(x => x.prelabel_qty > 0).map(x => Object.assign({}, x, { prepped: x.prelabel_qty, in_plan: false }));
  const totalPrepped = out.reduce((sum,x)=>sum+x.prepped,0);
  res.json({ items: out, totalPrepped, prelabeled, totalPrelabeled: prelabeled.reduce((n, x) => n + x.prepped, 0) });
});

// Tick / untick Prepped & Ready lines for the next shipment (Select all too).
app.post('/api/prep/in-plan', auth, async (req, res) => {
  const asins = (Array.isArray(req.body && req.body.asins) ? req.body.asins : []).map(x => String(x || '').trim()).filter(Boolean).slice(0, 2000);
  if (!asins.length) return res.status(400).json({ ok: false, error: 'Nothing to tick.' });
  const r = await pool.query('UPDATE inv_prepped SET in_plan=$2 WHERE asin = ANY($1)', [asins, !!req.body.inPlan]);
  res.json({ ok: true, changed: r.rowCount });
});

// Adjust/remove a prepped line (corrections)
// The number typed is the one on the card: Prepped & Ready's (ready for a
// shipment) or, with part='prelabel', PRE-LABELED SKUS'. The other part stays.
app.post('/api/prep/set', auth, async (req, res) => {
  const { asin, qty } = req.body;
  const q = Math.max(0, parseInt(qty)||0), pre = req.body.part === 'prelabel';
  await withTx(async (db) => {
    const cur = (await db.query('SELECT qty, prelabel_qty FROM inv_prepped WHERE asin=$1 FOR UPDATE', [asin])).rows[0] || { qty: 0, prelabel_qty: 0 };
    const ready = cur.qty - cur.prelabel_qty;
    const total = pre ? ready + q : q + cur.prelabel_qty, preQ = pre ? q : cur.prelabel_qty;
    if (total <= 0) await db.query('DELETE FROM inv_prepped WHERE asin=$1', [asin]);
    else await db.query(`INSERT INTO inv_prepped(asin, qty, prelabel_qty) VALUES($1,$2,$3) ON CONFLICT (asin)
      DO UPDATE SET qty=$2, prelabel_qty=$3, updated_at=now()`, [asin, total, preQ]);
  });
  res.json({ ok: true });
});
// PRE-LABELED SKUS → Prepped & Ready: these labelled units are wanted for a
// shipment now. Only which list they're on changes; no stock moves.
app.post('/api/prep/prelabel-move', auth, async (req, res) => {
  const asin = String((req.body && req.body.asin) || '').trim(), q = parseInt(req.body && req.body.qty);
  if (!asin || badQty(q)) return res.status(400).json({ ok: false, error: `asin + qty (1–${MAX_QTY}) required` });
  const out = await withTx(async (db) => {
    const cur = (await db.query('SELECT prelabel_qty FROM inv_prepped WHERE asin=$1 FOR UPDATE', [asin])).rows[0];
    if (!cur || cur.prelabel_qty <= 0) return { status: 409, body: { ok: false, error: 'Nothing pre-labeled left for this product. Refresh.' } };
    const moved = Math.min(q, cur.prelabel_qty);
    await db.query('UPDATE inv_prepped SET prelabel_qty = prelabel_qty - $2, updated_at=now() WHERE asin=$1', [asin, moved]);
    console.log(`[Prep] ${asin}: ${moved} pre-labeled moved to Prepped & Ready.`);
    return { status: 200, body: { ok: true, moved, left: cur.prelabel_qty - moved } };
  });
  res.status(out.status).json(out.body);
});

// Clear ALL prepped (called after a shipment is finalized)
async function clearAllPrepped() {
  await pool.query('DELETE FROM inv_prepped');
}
app.post('/api/prep/clear', ownerAuth, async (req, res) => {
  await clearAllPrepped();
  res.json({ ok: true });
});

// serve the UI
// The page carries the build it belongs to, so it can tell when a newer one
// is live (index.html's head checks /api/ping; owner 11/4, the update offer
// never showed). Read once per start, like sw.js.
let _pageText = null;
app.get('/', (req, res) => {
  if (_pageText == null) _pageText = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').replace("'__PAGE_BUILD__'", JSON.stringify(BUILD_ID).replace(/"/g, "'"));
  res.set('Cache-Control', 'no-cache'); res.type('html'); res.send(_pageText);
});
// The premium dashboard (Admin → Dashboard → "New look"). Its own file so the
// classic dashboard stays untouched and the trial can be dropped cleanly.
// No-cache: it changes with deploys and is small.
app.get('/dash2.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'dash2.js')); });
// On Hand's new look (classic stays in index.html as the backup).
app.get('/look2.css', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'look2.css')); });
// The Bold look (owner 11/13): look3.css over look2.css, theme3.js for its dark mode.
app.get('/look3.css', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'look3.css')); });
app.get('/theme3.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'theme3.js')); });
app.get('/tablet.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'tablet.js')); });
// Is the server reachable (tablet mode's Online pill)? No login, nothing but the build.
app.get('/api/ping', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ ok: true, build: BUILD_ID }); });
app.get('/palette.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'palette.js')); });
// The Needs attention strip under the tab bar (attention-ui.js)
app.get('/attention-ui.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'attention-ui.js')); });
app.get('/onhand2.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'onhand2.js')); });
// Barcode drawing for the 2D box labels (PDF417), served from the app itself
// so printing a label never depends on an outside CDN being reachable.
app.get('/vendor/bwip-js.min.js', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'node_modules', 'bwip-js', 'dist', 'bwip-js-min.js'));
});

// Install to the home screen (PWA, owner 11/3): the app's manifest, icons and
// service worker. The worker carries the build number so each deploy replaces
// it; it never touches /api (see sw.js).
app.get('/manifest.webmanifest', (req, res) => { res.set('Cache-Control', 'no-cache'); res.type('application/manifest+json'); res.sendFile(path.join(__dirname, 'manifest.webmanifest')); });
let _swText = null;
app.get('/sw.js', (req, res) => {
  if (_swText == null) _swText = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8').replace('__BUILD__', BUILD_ID);
  res.set('Cache-Control', 'no-cache'); res.set('Service-Worker-Allowed', '/'); res.type('application/javascript'); res.send(_swText);
});
app.use('/icons', express.static(path.join(__dirname, 'icons'), { maxAge: '1d' }));
// Owner screens moved out of index.html (screens/*.js), fetched when one is
// opened (index.html needScreen). Front-end files only; the data behind them
// is on ownerAuth routes.
app.use('/screens', express.static(path.join(__dirname, 'screens'), { index: false, setHeaders: res => res.set('Cache-Control', 'no-cache') }));

const PORT = process.env.PORT || 3000;
initDb().then(() => {
  // Finance screens (P&L, product profit, cash & draws, data sources)
  require('./finance')(app, { pool, ownerAuth, INBOUND_FEE_PATTERNS, isPassThroughTax, recomputeCosts });
  // Weekly automatic refresh of every Amazon input — Sundays 11:59 PM Arizona time
  // Weekly auto-refresh; each scheduled run emails its result (lib/weekly-email.js)
  const { sendRunEmail } = require('./lib/weekly-email');
  require('./autorun')(app, { pool, ownerAuth, reconcileInTransit, port: PORT, sendAlert,
    onRunFinished: (run) => run.trigger === 'scheduled' ? sendRunEmail(run, pool) : null,
    sendTestEmail: (run) => sendRunEmail(run, pool) });
  // Ask Elevate: the owner's questions answered by Claude from the app's data (ask.js)
  require('./ask')(app, { pool, ownerAuth, port: PORT });
  // Repricer: the owner's night price drop in time slots, switched on/off in Admin (repricer.js)
  require('./repricer')(app, { pool, ownerAuth, spapi: require('./spapi'), sendAlert, ourSellerId });
  // Needs attention: the exceptions strip on every screen (attention.js; the rules are lib/attention.js)
  require('./attention')(app, { pool, auth, ownerAuth, port: PORT });
  app.use(errorHandler);
  app.listen(PORT, () => { console.log(`[Inventory] BUILD ${BUILD_ID}`); console.log(`[Inventory] Live on port ${PORT}`); });
  // Check for a second Amazon listing per product a minute after each start,
  // not only at the next sync: the gel / pomade fix went live and nothing
  // showed until someone pressed Sync (10/19).
  if ((process.env.AMAZON_REFRESH_TOKEN_FM || process.env.AMAZON_REFRESH_TOKEN) && (process.env.AMAZON_CLIENT_ID_FM || process.env.AMAZON_CLIENT_ID))
    setTimeout(() => { getFbaInventory().then(checkFnskuListings)
      .then(r => console.log(`[FBA] Listing check at start: ${r.autoSwitch.length} switched, ${r.conflicts.length} to pick.`))
      .catch(e => console.error('[FBA] listing check at start failed:', e.message)); }, 60 * 1000);
  loadOwnerKeys();
  // Fees of shipments booked in the app before they were saved on the shipment.
  setTimeout(backfillBookedCosts, 30 * 1000);
  setTimeout(nameUnnamedPlans, 20 * 1000);
  // The P&L's estimate needs the money events back to the last settlement.
  // The table started empty (10/29) and the dashboard's Update today only
  // reads two days, so October's estimate had just 10/28–10/29 until the next
  // morning sync. Fill the last 60 days at start whenever they're missing.
  if ((process.env.AMAZON_REFRESH_TOKEN_FM || process.env.AMAZON_REFRESH_TOKEN) && (process.env.AMAZON_CLIENT_ID_FM || process.env.AMAZON_CLIENT_ID))
    setTimeout(async () => {
      try {
        const r = (await pool.query(`SELECT MIN(day) < CURRENT_DATE - 30 AS ok FROM inv_fin_event_lines`)).rows[0];
        if (r && r.ok) return;
        // not alongside a dashboard update: both asking Amazon's money API at
        // once got throttled and Update today crawled (owner 11/4)
        for (let i = 0; i < 20 && salesJob.running; i++) await new Promise(res => setTimeout(res, 30000));
        console.log('[FinEvents] money events missing for the P&L estimate — reading the last 60 days…');
        const f = await pullFinEvents(salesDay(Date.now() - 60 * 86400000));
        console.log(`[FinEvents] backfill done: ${f.days} day(s) from ${f.from}${f.failed ? ', ' + f.failed + ' window(s) failed' : ''}.`);
      } catch (e) { console.error('[FinEvents] backfill at start failed:', e.message); }
    }, 2 * 60 * 1000);
}).catch(err => {
  console.error('[Inventory] DB init failed:', err.message);
  app.use(errorHandler);
  // Start anyway so you can see errors
  app.listen(PORT, () => console.log(`[Inventory] Started (DB error) on port ${PORT}`));
});
