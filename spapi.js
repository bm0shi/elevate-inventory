// ============================================================
// spapi.js — SP-API integration for the inventory app
// Reads FBA inbound shipments; clears in-transit when Amazon
// checks them in (status RECEIVED / CLOSED).
// Uses the same LWA refresh-token auth as your main bot.
// ============================================================
const axios = require('axios');
const qs = require('querystring');
const { parseOrdersReport, reportWindows, orderRecords } = require('./lib/velocity');
const hazmatLib = require('./lib/hazmat');
const { parseReturns } = require('./lib/returns');
const { variantFromCatalog } = require('./lib/variant');

// Overridable only for local testing against a fake Amazon; never set in Railway.
const SP_API_BASE = process.env.SPAPI_BASE_URL || 'https://sellingpartnerapi-na.amazon.com';
const MARKETPLACE_ID = process.env.AMAZON_MARKETPLACE_ID || 'ATVPDKIKX0DER';

let tokenCache = null;

// Pick ONE complete credential set: all three _FM values, else all three base
// values. Each value used to fall back on its own, so a half-configured _FM
// set could pair the FM client with the main app's refresh token.
function credentials() {
  const e = process.env;
  const fm = [e.AMAZON_CLIENT_ID_FM, e.AMAZON_CLIENT_SECRET_FM, e.AMAZON_REFRESH_TOKEN_FM];
  const base = [e.AMAZON_CLIENT_ID, e.AMAZON_CLIENT_SECRET, e.AMAZON_REFRESH_TOKEN];
  const fmSet = fm.filter(Boolean).length;
  if (fmSet === 3) return { set: '_FM', clientId: fm[0], clientSecret: fm[1], refreshToken: fm[2] };
  if (fmSet > 0) {
    // Mixed sets usually fail with invalid_grant, but this is how it always
    // behaved — don't break a setup that happens to work. Say so loudly.
    if (!credentials._warned) { credentials._warned = true;
      console.warn('[SP-API] WARNING: only some AMAZON_*_FM variables are set; mixing them with the base set. If calls fail with invalid_grant, set all three _FM values or none.'); }
    const pick = (i) => fm[i] || base[i];
    if (![0, 1, 2].every(pick)) throw new Error('SP-API credentials not set (AMAZON_CLIENT_ID / SECRET / REFRESH_TOKEN)');
    return { set: 'mixed', clientId: pick(0), clientSecret: pick(1), refreshToken: pick(2) };
  }
  if (base.every(Boolean)) return { set: 'base', clientId: base[0], clientSecret: base[1], refreshToken: base[2] };
  throw new Error('SP-API credentials not set (AMAZON_CLIENT_ID / SECRET / REFRESH_TOKEN)');
}

// Which logins are in use, without revealing them: changes when a login does (fbm-access.js).
function credentialsId() {
  const c = credentials();
  return require('crypto').createHash('sha256').update(c.clientId + '|' + c.refreshToken).digest('hex').slice(0, 24);
}

async function getAccessToken() {
  // Five minutes' margin: long scans fetch a token per request (see http
  // below), and a token that is about to lapse mid-request is no good.
  if (tokenCache && tokenCache.expiry && Date.now() < tokenCache.expiry - 5 * 60000) {
    return tokenCache.token;
  }
  const c = credentials();
  const resp = await http.post(process.env.LWA_TOKEN_URL || 'https://api.amazon.com/auth/o2/token',
    qs.stringify({
      grant_type: 'refresh_token',
      client_id: c.clientId,
      client_secret: c.clientSecret,
      refresh_token: c.refreshToken,
    }),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });

  if (!tokenCache) console.log(`[SP-API] using the ${c.set} credential set.`);
  tokenCache = { token: resp.data.access_token, expiry: Date.now() + resp.data.expires_in * 1000 };
  return resp.data.access_token;
}

// Every SP-API call goes through this client:
//  - a timeout, so a hung connection can't freeze a background job (and its
//    "running" flag) until the next restart;
//  - a fresh access token on every request. Functions fetch one token at the
//    start and loop for up to an hour; after it expired every remaining call
//    got 403 and prices / hazmat flags silently came back blank;
//  - one retry with a new token if Amazon says the token is bad.
const http = axios.create({ timeout: 90000 });
http.interceptors.request.use(async (config) => {
  if (String(config.url || '').startsWith(SP_API_BASE)) {
    config.headers = config.headers || {};
    config.headers['x-amz-access-token'] = await getAccessToken();
  }
  return config;
});
http.interceptors.response.use(null, async (err) => {
  const cfg = err.config;
  const body = JSON.stringify(err.response?.data || '');
  if (cfg && !cfg._tokenRetry && err.response?.status === 403 &&
      String(cfg.url || '').startsWith(SP_API_BASE) && /expired|Unauthorized|access token/i.test(body)) {
    cfg._tokenRetry = true;
    tokenCache = null;
    return http(cfg);
  }
  throw err;
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Put a throttled ASIN back on the end of the list, at most five times. It
// used to be re-queued without limit, so a sustained 429 looped for ever.
function requeue(list, asin) {
  const tries = list._tries || (list._tries = {});
  tries[asin] = (tries[asin] || 0) + 1;
  if (tries[asin] > 5) return false;
  list.push(asin);
  return true;
}

// List inbound shipments updated recently, filtered to RECEIVED/CLOSED
// CHECKED_IN is included: Seller Central says "Checked in" there, before
// RECEIVING starts (sometimes a day or more). Asking only for RECEIVING/CLOSED
// missed a checked-in shipment and the report said "0 checked in".
async function getReceivedShipments(sinceDays = 45) {
  return listInboundShipments(sinceDays, ['CHECKED_IN', 'RECEIVING', 'CLOSED']);
}

async function listInboundShipments(sinceDays, statuses) {
  const token = await getAccessToken();
  const after = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000).toISOString();
  const before = new Date().toISOString();

  const results = [];
  let nextToken = null;

  do {
    const params = { MarketplaceId: MARKETPLACE_ID };
    if (nextToken) {
      params.QueryType = 'NEXT_TOKEN';
      params.NextToken = nextToken;
    } else {
      params.QueryType = 'DATE_RANGE';
      params.LastUpdatedAfter = after;
      params.LastUpdatedBefore = before;
      // ShipmentStatusList must be repeated params: ?ShipmentStatusList=WORKING&ShipmentStatusList=...
      params.ShipmentStatusList = statuses;
    }

    let resp;
    try {
      resp = await http.get(`${SP_API_BASE}/fba/inbound/v0/shipments`, {
        headers: { 'x-amz-access-token': token },
        params,
        // serialize arrays as repeated keys (SP-API requirement)
        paramsSerializer: p => {
          const parts = [];
          for (const k in p) {
            const v = p[k];
            if (Array.isArray(v)) v.forEach(x => parts.push(`${k}=${encodeURIComponent(x)}`));
            else parts.push(`${k}=${encodeURIComponent(v)}`);
          }
          return parts.join('&');
        }
      });
    } catch (err) {
      const body = err.response?.data ? JSON.stringify(err.response.data) : err.message;
      console.error('[SP-API] shipments list failed:', err.response?.status, body);
      throw new Error(`SP-API ${err.response?.status}: ${body}`);
    }

    const shipments = resp.data.payload?.ShipmentData || [];
    for (const s of shipments) results.push(s);
    nextToken = resp.data.payload?.NextToken || null;
    await sleep(1200); // rate-limit friendly
  } while (nextToken);

  return results;
}

// Units on their way to Amazon, per seller SKU, straight from the open
// shipments: shipped minus received for every shipment not yet closed. This
// is what Seller Central shows as "Receiving… 288 / 0". The inventory
// summary's inbound figures can lag or miss a shipment at that stage (a duo
// read 0 on the way while 288 were receiving), so this is the figure to trust.
const OPEN_SHIPMENT_STATUSES = ['WORKING', 'READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'DELIVERED', 'CHECKED_IN', 'RECEIVING'];
async function getInboundPipeline(sinceDays = 180, onProgress) {
  const shipments = await listInboundShipments(sinceDays, OPEN_SHIPMENT_STATUSES);
  const bySku = {}, detail = [];
  let n = 0;
  for (const sh of shipments) {
    n++;
    if (onProgress) onProgress(`Checking open shipment ${n} of ${shipments.length} (${sh.ShipmentId})…`);
    const items = await getShipmentReceivedItems(sh.ShipmentId);
    // Every open shipment as Amazon has it (Admin → In Transit lists these,
    // including ones sent from Send to Amazon that the app never recorded).
    detail.push({ id: sh.ShipmentId, name: sh.ShipmentName || '', status: sh.ShipmentStatus || '',
                  fc: sh.DestinationFulfillmentCenterId || '', items });
    for (const it of items) {
      const left = Math.max(0, (it.shipped || 0) - (it.received || 0));
      if (!it.sku || !left) continue;
      const r = bySku[it.sku] = bySku[it.sku] || { qty: 0, shipments: [] };
      r.qty += left;
      r.shipments.push({ id: sh.ShipmentId, name: sh.ShipmentName || '', status: sh.ShipmentStatus || '', qty: left });
    }
  }
  return { bySku, shipmentCount: shipments.length, shipments: detail };
}

// For one shipment, get the per-SKU RECEIVED quantities
async function getShipmentReceivedItems(shipmentId) {
  const token = await getAccessToken();
  const items = [];
  const seenSku = new Set(), seenTokens = new Set();
  let nextToken = null, pages = 0;

  do {
    const params = { MarketplaceId: MARKETPLACE_ID, QueryType: nextToken ? 'NEXT_TOKEN' : 'SHIPMENT' };
    if (nextToken) params.NextToken = nextToken;

    let resp;
    try {
      resp = await http.get(`${SP_API_BASE}/fba/inbound/v0/shipments/${shipmentId}/items`, {
        headers: { 'x-amz-access-token': token },
        params,
      });
    } catch (err) {
      const body = err.response?.data ? JSON.stringify(err.response.data) : err.message;
      console.error(`[SP-API] items for ${shipmentId} failed:`, err.response?.status, body);
      // Throw: an empty or partial list used to read as "everything received"
      // and closed the shipment for good with no shortage flagged.
      throw new Error(`SP-API items for ${shipmentId}: ${err.response?.status || ''} ${body}`);
    }

    const data = resp.data.payload?.ItemData || [];
    let fresh = 0;
    for (const it of data) {
      // One row per SKU per shipment. A repeated SKU means Amazon sent the
      // same page again — don't count it twice.
      if (seenSku.has(it.SellerSKU)) continue;
      seenSku.add(it.SellerSKU); fresh++;
      items.push({
        sku: it.SellerSKU,
        received: it.QuantityReceived || 0,
        shipped: it.QuantityShipped || 0,
      });
    }
    // This endpoint can hand back a NextToken it then ignores, returning the
    // first page for ever — a sync sat on "shipment 1 of 2" for minutes,
    // calling Amazon every second. Stop on a repeated token, a page with
    // nothing new, or after 20 pages.
    const tok = resp.data.payload?.NextToken || null;
    pages++;
    nextToken = (tok && !seenTokens.has(tok) && fresh > 0 && pages < 20) ? tok : null;
    if (tok) seenTokens.add(tok);
    await sleep(1200);
  } while (nextToken);

  return items;
}

// Get current FBA inventory (what Amazon holds) via FBA Inventory API
async function getFbaInventory(onProgress, sellerSkus) {
  const token = await getAccessToken();
  const results = {};
  let nextToken = null, pages = 0;
  do {
    const params = {
      granularityType: 'Marketplace',
      granularityId: MARKETPLACE_ID,
      marketplaceIds: MARKETPLACE_ID,
      details: true,
    };
    // Look up specific SKUs only (the "Check with Amazon" button); max 50.
    if (sellerSkus && sellerSkus.length) params.sellerSkus = sellerSkus.slice(0, 50).join(',');
    if (nextToken) params.nextToken = nextToken;
    // Amazon allows about 2 calls a second here and answers 429
    // (QuotaExceeded) when two pulls overlap (a sync plus the FBA Inventory
    // button). That used to end the whole pull with an error; wait and retry
    // instead (Retry-After when Amazon sends one), up to ~1 minute.
    let resp;
    for (let attempt = 0; ; attempt++) {
      try {
        resp = await http.get(`${SP_API_BASE}/fba/inventory/v1/summaries`, {
          headers: { 'x-amz-access-token': token }, params,
        });
        break;
      } catch (err) {
        const st = err.response?.status;
        const waits = [2000, 4000, 8000, 15000, 30000];
        if (st === 429 && attempt < waits.length) {
          const ra = parseFloat((err.response.headers || {})['retry-after'] || '');
          const wait = Math.max(waits[attempt], ra > 0 ? Math.ceil(ra * 1000) : 0);
          console.log(`[FBA] Amazon rate limit (429) — waiting ${Math.round(wait / 1000)}s, try ${attempt + 2}.`);
          if (onProgress) onProgress(`Amazon asked us to slow down — waiting ${Math.round(wait / 1000)}s and trying again…`);
          await sleep(wait);
          continue;
        }
        const body = err.response?.data ? JSON.stringify(err.response.data) : err.message;
        if (st === 429) throw new Error(`Amazon is limiting stock requests right now (too many at once). Wait a minute and try again. (FBA inventory 429: ${body})`);
        throw new Error(`FBA inventory ${st}: ${body}`);
      }
    }
    const sums = resp.data.payload?.inventorySummaries || [];
    pages++;
    if (onProgress) onProgress(`Reading Amazon stock — ${Object.keys(results).length + sums.length} SKUs so far…`);
    for (const s of sums) {
      results[s.sellerSku] = {
        sku: s.sellerSku, asin: s.asin, fnSku: s.fnSku,
        // when Amazon last changed this listing's stock: tells an old listing from a new one (lib/fnsku-pick.js)
        lastUpdated: s.lastUpdatedTime || null,
        total: s.totalQuantity || 0,
        fulfillable: s.inventoryDetails?.fulfillableQuantity || 0,
        inbound: (s.inventoryDetails?.inboundWorkingQuantity||0) + (s.inventoryDetails?.inboundShippedQuantity||0) + (s.inventoryDetails?.inboundReceivingQuantity||0),
        // What Seller Central calls "On-hand (FBA)": everything physically at
        // Amazon — available plus reserved/being processed. totalQuantity also
        // counts units in shipments (working, shipped and receiving), so all
        // of those come off. Leaving 'working' in showed 1078 for a product
        // with 434 available and 588 on the way.
        onHand: Math.max(s.inventoryDetails?.fulfillableQuantity || 0,
          (s.totalQuantity || 0) - (s.inventoryDetails?.inboundWorkingQuantity || 0)
            - (s.inventoryDetails?.inboundShippedQuantity || 0) - (s.inventoryDetails?.inboundReceivingQuantity || 0)),
      };
    }
    // Amazon puts the next-page token in a top-level "pagination" object, not
    // in payload. Reading only payload.nextToken stopped after the first page
    // (50 SKUs), so every product past it — many of the duos — showed 0 at
    // Amazon and never had its FNSKU picked up.
    nextToken = resp.data.pagination?.nextToken || resp.data.payload?.nextToken || null;
    await sleep(1000);
  } while (nextToken);
  // Not enumerable, so callers looping over SKUs never see it.
  Object.defineProperty(results, '_pages', { value: pages, enumerable: false });
  return results;
}

// Sales velocity via the ALL ORDERS report (one report per 30 days, not
// per-order calls = fast). Returns { bySku, byAsin, lines, units }
// (lib/velocity.js).
//
// Amazon allows at most 30 days per order report, so a 60-day window used to
// fail and the saved sales never refreshed (the Smart Scout attack list read
// 0 units everywhere). The window is now pulled in 30-day pieces, side by
// side. A piece Amazon CANCELS has no orders in it (that is how Amazon says
// "no data"), so it counts as empty rather than failing the whole pull.
async function getSalesVelocity(days = 30) {
  const token = await getAccessToken();
  const zlib = require('zlib');
  const now = Date.now();
  const after = new Date(now - days*24*60*60*1000).toISOString();
  const pull = async ([start, end]) => {
    const createResp = await http.post(`${SP_API_BASE}/reports/2021-06-30/reports`, {
      reportType: 'GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL',
      marketplaceIds: [MARKETPLACE_ID],
      dataStartTime: start,
      dataEndTime: end,
    }, { headers: { 'x-amz-access-token': token, 'Content-Type': 'application/json' } });
    const reportId = createResp.data.reportId;
    // Poll for completion (up to ~2 min)
    let docId = null;
    for (let i=0;i<24;i++){
      await sleep(5000);
      const st = await http.get(`${SP_API_BASE}/reports/2021-06-30/reports/${reportId}`, { headers:{'x-amz-access-token':token} });
      const status = st.data.processingStatus;
      if (status==='DONE'){ docId = st.data.reportDocumentId; break; }
      if (status==='CANCELLED') return '';
      if (status==='FATAL') throw new Error(`Amazon could not build the orders report for ${start.slice(0,10)} to ${end.slice(0,10)} (FATAL)`);
    }
    if(!docId) throw new Error('Report timed out — try again in a moment');
    const doc = await http.get(`${SP_API_BASE}/reports/2021-06-30/documents/${docId}`, { headers:{'x-amz-access-token':token} });
    const dl = await http.get(doc.data.url, { responseType:'arraybuffer' });
    return doc.data.compressionAlgorithm==='GZIP' ? zlib.gunzipSync(Buffer.from(dl.data)).toString('utf-8') : Buffer.from(dl.data).toString('utf-8');
  };
  const bodies = await Promise.all(reportWindows(days, now).map(pull));
  // records: the same lines with timestamps and prices, for daily gross sales
  return Object.assign(parseOrdersReport(bodies, Date.parse(after)), { records: orderRecords(bodies, Date.parse(after)), fromMs: Date.parse(after) });
}

// A report type pulled in 30-day windows from `fromMs` to now, two at a time.
// Amazon creates few reports a minute (burst ~15, then ~1/min), so a refused
// create waits a minute and tries again. A window Amazon can't build (too
// old, or a hiccup) is skipped and listed in `failed`, so the caller saves
// only the days it can vouch for.
async function pullReportWindows(reportType, fromMs, onProgress, label, maxDays = 30) {
  const zlib = require('zlib');
  const wins = reportWindows(Math.ceil((Date.now() - fromMs) / 86400000), Date.now(), maxDays);
  let failed = [];
  // polls: 2 s for the first 40 s (12/31: a small report is often ready between
  // two 5 s looks; Amazon allows 2 a second), then 5 s each.
  // A window that fails is asked again once at the end with twice the time
  // (owner: a full sales pull kept ~200 orders when one busy month timed out).
  const one = async ([start, end], polls = 60) => {
    let reportId = null;
    for (let tries = 0; !reportId; tries++) {
      try {
        const r = await http.post(`${SP_API_BASE}/reports/2021-06-30/reports`, { reportType, marketplaceIds: [MARKETPLACE_ID], dataStartTime: start, dataEndTime: end },
          { headers: { 'Content-Type': 'application/json' } });
        reportId = r.data.reportId;
      } catch (e) {
        if (e.response?.status === 429 && tries < 8) { if (onProgress) onProgress('Amazon is pacing report requests — waiting a minute…'); await sleep(65000); continue; }
        throw e;
      }
    }
    for (let i = 0; i < polls + 12; i++) {   // ~5 minutes per report, 10 on the retry
      await sleep(i < 20 ? 2000 : 5000);
      const st = await http.get(`${SP_API_BASE}/reports/2021-06-30/reports/${reportId}`);
      const status = st.data.processingStatus;
      if (status === 'DONE') {
        const doc = await http.get(`${SP_API_BASE}/reports/2021-06-30/documents/${st.data.reportDocumentId}`);
        const dl = await http.get(doc.data.url, { responseType: 'arraybuffer' });
        return doc.data.compressionAlgorithm === 'GZIP' ? zlib.gunzipSync(Buffer.from(dl.data)).toString('utf-8') : Buffer.from(dl.data).toString('utf-8');
      }
      if (status === 'CANCELLED') return '';   // Amazon cancels a window with nothing in it
      if (status === 'FATAL') { failed.push([start, end, 'Amazon could not build it (FATAL)']); return ''; }
    }
    failed.push([start, end, 'timed out']); return '';
  };
  const bodies = new Array(wins.length); let next = 0, done = 0;
  const worker = async () => { while (next < wins.length) { const i = next++; bodies[i] = await one(wins[i]); done++; if (onProgress) onProgress(`${done} of ${wins.length} months of ${label || 'data'} read…`); } };
  await Promise.all([worker(), worker()]);
  if (failed.length) {
    const again = failed; failed = [];
    for (const f of again) {
      const i = wins.findIndex(w => w[0] === f[0] && w[1] === f[1]);
      if (onProgress) onProgress(`asking Amazon again for ${label || 'data'} ${String(f[0]).slice(0, 10)} – ${String(f[1]).slice(0, 10)}…`);
      try { bodies[i] = await one(wins[i], 120); } catch (e) { failed.push([f[0], f[1], e.message]); }
    }
  }
  return { bodies, failed };
}

// Order lines from `fromMs` to now, for the daily gross sales history
// (lib/velocity.js orderRecords).
async function getOrderRecords(fromMs, onProgress) {
  const r = await pullReportWindows('GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL', fromMs, onProgress, 'orders');
  return { records: orderRecords(r.bodies, fromMs), failed: r.failed };
}
// Financial events (Finances API v0) posted from `fromMs` to now, for the
// dashboard's Refunds and Amazon fees: they post within hours, settlements
// only every two weeks. 30-day windows (the API allows up to 180), 100 events
// a page; the API allows ~1 call every 2 seconds, so a 429 waits and retries.
// A window that fails is listed in `failed`; the caller saves only the days
// after it. Returns the raw payloads (lib/finevents.js adds them up).
async function getFinancialEvents(fromMs, onProgress) {
  const end = Date.now() - 3 * 60000;   // PostedBefore must be at least 2 minutes ago
  const wins = reportWindows(Math.ceil((end - fromMs) / 86400000), end);
  const pages = [], failed = [];
  for (let w = 0; w < wins.length; w++) {
    const [start, stop] = wins[w];
    let token = null, n = 0;
    try {
      do {
        let r = null;
        for (let tries = 0; !r; tries++) {
          try {
            const q = token ? `NextToken=${encodeURIComponent(token)}` : `PostedAfter=${encodeURIComponent(start)}&PostedBefore=${encodeURIComponent(stop)}&MaxResultsPerPage=100`;
            r = await http.get(`${SP_API_BASE}/finances/v0/financialEvents?${q}`);
          } catch (e) {
            if (e.response?.status === 429 && tries < 8) { await sleep(2500 * (tries + 1)); continue; }
            throw e;
          }
        }
        const payload = r.data.payload || {};
        pages.push(payload);
        token = payload.NextToken || null;
        n++;
        if (onProgress) onProgress(`money events: month ${w + 1} of ${wins.length}, page ${n}…`);
        if (token || w < wins.length - 1) await sleep(2100);   // nothing left to pace after the last page
      } while (token);
    } catch (e) {
      failed.push([start, stop, e.response ? e.response.status + ' ' + JSON.stringify(e.response.data || '').slice(0, 160) : e.message]);
    }
  }
  return { pages, failed };
}

// Customer returns from `fromMs` to now (lib/returns.js), for the dashboard.
async function getReturnRecords(fromMs, onProgress) {
  const r = await pullReportWindows('GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA', fromMs, onProgress, 'returns');
  return { records: parseReturns(r.bodies).filter(x => x.ts >= fromMs), failed: r.failed };
}

// What Amazon has already reimbursed (lost, damaged, customer returns...),
// raw report bodies for lib/claims.js, so the reimbursement finder doesn't ask
// for money Amazon already paid.
// One report for the whole range first (the first check read 18 monthly
// reports one after another and took far too long); if Amazon can't build
// it, fall back to 30-day pieces.
async function getReimbursementBodies(fromMs, onProgress) {
  const whole = await pullReportWindows('GET_FBA_REIMBURSEMENTS_DATA', fromMs, onProgress, 'reimbursements', 600);
  if (!whole.failed.length) return whole;
  if (onProgress) onProgress('Amazon could not build it in one piece — reading it month by month…');
  return pullReportWindows('GET_FBA_REIMBURSEMENTS_DATA', fromMs, onProgress, 'reimbursements');
}

// Amazon's restock recommendation (Seller Central → Restock Inventory), raw
// tab-separated text; lib/restock.js parses it. Same create/poll/download
// flow as the sales report. Errors are thrown, never returned as empty.
async function getRestockReport() {
  const token = await getAccessToken();
  const createResp = await http.post(`${SP_API_BASE}/reports/2021-06-30/reports`, {
    reportType: 'GET_RESTOCK_INVENTORY_RECOMMENDATIONS_REPORT',
    marketplaceIds: [MARKETPLACE_ID],
  }, { headers: { 'x-amz-access-token': token, 'Content-Type': 'application/json' } });
  const reportId = createResp.data.reportId;
  let docId = null;
  for (let i = 0; i < 24; i++) {   // up to ~2 minutes
    await sleep(5000);
    const st = await http.get(`${SP_API_BASE}/reports/2021-06-30/reports/${reportId}`, { headers: { 'x-amz-access-token': await getAccessToken() } });
    const status = st.data.processingStatus;
    if (status === 'DONE') { docId = st.data.reportDocumentId; break; }
    if (status === 'CANCELLED' || status === 'FATAL') throw new Error('Restock report ' + status);
  }
  if (!docId) throw new Error('Restock report timed out');
  return downloadReportDocument(docId);
}

// One of Amazon's snapshot reports (no date range: stranded inventory, the
// Manage FBA Inventory list, inventory planning), raw tab-separated text for
// lib/stuck.js. A report Amazon can't build throws; it never reads as empty.
async function getSnapshotReport(reportType, label) {
  let reportId = null;
  for (let tries = 0; !reportId; tries++) {
    try {
      const r = await http.post(`${SP_API_BASE}/reports/2021-06-30/reports`, { reportType, marketplaceIds: [MARKETPLACE_ID] },
        { headers: { 'Content-Type': 'application/json' } });
      reportId = r.data.reportId;
    } catch (e) {
      if (e.response?.status === 429 && tries < 4) { await sleep(65000); continue; }
      throw e;
    }
  }
  for (let i = 0; i < 60; i++) {   // up to ~5 minutes
    await sleep(5000);
    const st = await http.get(`${SP_API_BASE}/reports/2021-06-30/reports/${reportId}`);
    const status = st.data.processingStatus;
    if (status === 'DONE') return downloadReportDocument(st.data.reportDocumentId);
    if (status === 'CANCELLED') return '';   // Amazon cancels a report with nothing in it
    if (status === 'FATAL') throw new Error(`Amazon could not build the ${label || reportType} report`);
  }
  throw new Error(`The ${label || reportType} report timed out`);
}

// Get Amazon prices per ASIN. Uses the getItemOffers endpoint per-ASIN which is
// more reliable for returning a current price than the batch price endpoint.
// Returns { asin: price }. Also returns diagnostics via a global.
// Our own listing price per ASIN, 20 at a time (Product Pricing v0
// getPricing, ItemType=Asin, 0.5 calls/s): owner 11/8, the one-at-a-time
// offers lookup below took 5+ minutes for the catalog ("Inventory Value
// taking forever"). Listings this can't price (no offer of ours) go to the
// Buy Box lookup afterwards, so nothing that was priced before goes missing.
// Only real Amazon ASINs ever leave the app (owner 12/1: nail files with no
// Amazon listing are parts in the catalog, id PART-014353). Every catalog-wide
// pull (names, images, prices, sizes, hazmat, offers) goes through these
// functions, so a part is dropped here instead of failing a batch at Amazon.
const onlyAsins = list => (list || []).filter(a => /^[A-Z0-9]{10}$/.test(String(a || '')));
async function getMyPrices(asins, onProgress) {
  asins = onlyAsins(asins);
  const pricesLib = require('./lib/prices');
  const unique = [...new Set(asins.filter(Boolean))];
  const prices = {};
  const groups = pricesLib.chunk(unique, 20);
  let batchErrors = 0;
  for (let g = 0; g < groups.length; g++) {
    if (onProgress) onProgress(`pricing ${Math.min((g + 1) * 20, unique.length)} of ${unique.length} products…`);
    let attempt = 0, done = false;
    while (attempt < 4 && !done) {
      try {
        const token = await getAccessToken();
        const resp = await http.get(`${SP_API_BASE}/products/pricing/v0/price?MarketplaceId=${MARKETPLACE_ID}&ItemType=Asin&ItemCondition=New&Asins=${encodeURIComponent(groups[g].join(','))}`,
          { headers: { 'x-amz-access-token': token } });
        Object.assign(prices, pricesLib.myPricesFromPayload(resp.data.payload));
        done = true;
      } catch (e) {
        if (e.response?.status === 429) { attempt++; await sleep(3000 * attempt); }
        else { batchErrors++; if (batchErrors <= 3) console.error('[Pricing] batch', e.response?.status, JSON.stringify(e.response?.data || e.message).slice(0, 200)); done = true; }
      }
    }
    await sleep(2100);   // 0.5 calls/s
  }
  const left = unique.filter(a => prices[a] == null);
  console.log(`[Pricing] ${Object.keys(prices).length} of ${unique.length} priced in ${groups.length} batches; ${left.length} to the offers lookup.`);
  if (left.length) Object.assign(prices, await getOfferPrices(left, onProgress));
  return prices;
}
// The Buy Box / lowest offer per ASIN, one call each (0.5/s): the fallback
// for listings with no offer of ours, and what this used to be for all.
async function getOfferPrices(asins, onProgress) {
  const token = await getAccessToken();
  const prices = {};
  const unique = [...new Set(asins.filter(Boolean))];
  let errors = 0, noPrice = 0, ok = 0, i = 0;
  for (const asin of unique) {
    i++; if (onProgress && i % 5 === 0) onProgress(`Buy Box price ${i} of ${unique.length} (listings without our own offer)…`);
    let attempt = 0;
    let done = false;
    while (attempt < 4 && !done) {
      try {
        const resp = await http.get(
          `${SP_API_BASE}/products/pricing/v0/items/${asin}/offers?MarketplaceId=${MARKETPLACE_ID}&ItemCondition=New`,
          { headers: { 'x-amz-access-token': token } });
        const payload = resp.data.payload || {};
        let amt = null;
        const bb = payload.Summary?.BuyBoxPrices?.[0];
        if (bb) amt = bb.ListingPrice?.Amount;
        if (!amt) { const lp = payload.Summary?.LowestPrices?.[0]; if (lp) amt = lp.ListingPrice?.Amount; }
        if (!amt && payload.Offers?.length) amt = payload.Offers[0].ListingPrice?.Amount;
        if (amt) { prices[asin] = amt; ok++; } else { noPrice++; }
        done = true;
      } catch(e) {
        if (e.response?.status === 429) {
          // rate limited — back off and retry
          attempt++;
          await sleep(3000 * attempt); // 3s, 6s, 9s...
        } else {
          errors++;
          if (errors <= 3) console.error('[Pricing]', asin, e.response?.status, JSON.stringify(e.response?.data||e.message).slice(0,200));
          done = true;
        }
      }
    }
    if (!done) errors++; // exhausted retries
    await sleep(2100); // ~0.47/sec — under Amazon's getItemOffers limit
  }
  console.log(`[Pricing] Done: ${ok} priced, ${noPrice} no-price, ${errors} errors of ${unique.length}`);
  return prices;
}

// Get product images via Catalog Items API (2022-04-01). Returns { asin: imageUrl }.
async function getCatalogImages(asins) {
  asins = onlyAsins(asins);
  const token = await getAccessToken();
  const images = {};
  const unique = [...new Set(asins.filter(Boolean))];
  for (const asin of unique) {
    try {
      const url = `${SP_API_BASE}/catalog/2022-04-01/items/${asin}?marketplaceIds=${MARKETPLACE_ID}&includedData=images`;
      const resp = await http.get(url, { headers: { 'x-amz-access-token': token } });
      // images come back as images[].images[] with variant + link
      const imgGroups = resp.data.images || [];
      let bestUrl = null;
      for (const g of imgGroups) {
        const imgs = g.images || [];
        // prefer MAIN variant, largest
        const main = imgs.find(i => i.variant === 'MAIN') || imgs[0];
        if (main && main.link) { bestUrl = main.link; break; }
      }
      if (bestUrl) images[asin] = bestUrl;
    } catch(e) {
      // skip individual failures
    }
    await sleep(600); // Catalog Items rate limit ~2/sec
  }
  return images;
}

// LIVE offer check per ASIN — accurate "is Amazon actually selling right now?"
// Amazon's own seller id on the US marketplace is ATVPDKIKX0DER.
const AMAZON_SELLER_ID = 'ATVPDKIKX0DER';
async function getLiveOffers(asins, onProgress) {
  asins = onlyAsins(asins);
  const token = await getAccessToken();
  const out = {};
  let i = 0;
  for (const asin of asins) {
    i++;
    if (onProgress && i % 10 === 0) onProgress(`checking ${i} of ${asins.length} listings…`);
    try {
      const resp = await http.get(
        `${SP_API_BASE}/products/pricing/v0/items/${asin}/offers?MarketplaceId=${MARKETPLACE_ID}&ItemCondition=New`,
        { headers: { 'x-amz-access-token': token } }
      );
      const payload = resp.data.payload || {};
      const offers = payload.Offers || [];
      const summary = payload.Summary || {};

      // Is Amazon (the retailer) among the live offers?
      const amazonOffer = offers.find(o => o.SellerId === AMAZON_SELLER_ID);
      // Who currently holds the buy box?
      const bbOffer = offers.find(o => o.IsBuyBoxWinner === true);
      const bbSeller = bbOffer ? bbOffer.SellerId : null;
      // Our own offer is flagged MyOffer — that's how we learn our seller id.
      const mine = offers.find(o => o.MyOffer === true);

      out[asin] = {
        amazonSelling: !!amazonOffer,                       // LIVE: Amazon has an offer
        amazonHasBuyBox: bbSeller === AMAZON_SELLER_ID,
        buyBoxExists: !!bbOffer,
        buyBoxPrice: bbOffer?.ListingPrice?.Amount ?? null,
        buyBoxIsFba: bbOffer?.IsFulfilledByAmazon ?? null,
        totalOffers: summary.TotalOfferCount ?? offers.length,
        lowestPrice: summary.LowestPrices?.[0]?.ListingPrice?.Amount ?? null,
        mySellerId: mine ? mine.SellerId : null,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      const st = err.response?.status;
      if (st === 429 && requeue(asins, asin)) { await sleep(4000); continue; }  // retry later
      out[asin] = { error: err.response?.data?.errors?.[0]?.message || err.message };
    }
    await sleep(2100);  // ~0.47/sec, under Amazon's getItemOffers limit
  }
  return out;
}

// The sellers on each listing (Amazon's getItemOffers, up to 20 new offers):
// { asin: { sellers: [{ id, fba, bb }], total } }, for Brand Finder's exact
// third-party count and the brand's own store (owner 11/8). 0.5 calls/s.
async function getOfferSellers(asins, onProgress) {
  asins = onlyAsins(asins);
  const out = {};
  let i = 0;
  for (const asin of asins) {
    i++;
    if (onProgress) onProgress(`sellers on listing ${i} of ${asins.length}…`);
    try {
      const token = await getAccessToken();
      const resp = await http.get(`${SP_API_BASE}/products/pricing/v0/items/${asin}/offers?MarketplaceId=${MARKETPLACE_ID}&ItemCondition=New`,
        { headers: { 'x-amz-access-token': token } });
      const payload = resp.data.payload || {};
      const offerPrice = o => { const a = Number(o.ListingPrice?.Amount); return a > 0 ? Math.round((a + (Number(o.Shipping?.Amount) || 0)) * 100) / 100 : null; };
      const bbo = (payload.Offers || []).find(o => o.IsBuyBoxWinner);
      out[asin] = { sellers: (payload.Offers || []).map(o => ({ id: o.SellerId, fba: !!o.IsFulfilledByAmazon, bb: !!o.IsBuyBoxWinner, price: offerPrice(o) })),
        bbPrice: bbo ? offerPrice(bbo) : null,
        total: (payload.Summary && payload.Summary.TotalOfferCount) ?? (payload.Offers || []).length };
    } catch (err) {
      if (err.response?.status === 429 && requeue(asins, asin)) { await sleep(4000); continue; }
      out[asin] = { error: err.response?.data?.errors?.[0]?.message || err.message };
    }
    await sleep(2100);
  }
  return out;
}

// Current Amazon title (and main image) per ASIN.
// Product names in inv_products are frozen from the original seed file, but
// brands rewrite listings — "The Original Leave-In Conditioner" is now titled
// "The Conditioner". A stale title breaks description matching on invoices, so
// this pulls the live title straight from the Catalog Items API.
async function getCatalogItems(asins, onProgress) {
  asins = onlyAsins(asins);
  const token = await getAccessToken();
  const out = {};
  const unique = [...new Set(asins.filter(Boolean))];
  let i = 0;
  for (const asin of unique) {
    i++;
    if (onProgress && i % 5 === 0) onProgress(`${i} of ${unique.length} looked up…`);
    try {
      const url = `${SP_API_BASE}/catalog/2022-04-01/items/${asin}?marketplaceIds=${MARKETPLACE_ID}&includedData=summaries,images,attributes`;
      const resp = await http.get(url, { headers: { 'x-amz-access-token': token } });

      const sum = (resp.data.summaries || [])[0] || {};
      const name = sum.itemName || null;
      const brand = sum.brand || null;

      let image = null;
      for (const g of (resp.data.images || [])) {
        const imgs = g.images || [];
        const main = imgs.find(x => x.variant === 'MAIN') || imgs[0];
        if (main && main.link) { image = main.link; break; }
      }
      // the scent / color / style that tells look-alike listings apart (lib/variant.js)
      const variant = variantFromCatalog(resp.data);
      if (name || image) out[asin] = { asin, name, brand, image, variant };
    } catch (e) {
      const st = e.response?.status;
      if (st === 429 && requeue(unique, asin)) { await sleep(3000); continue; }  // retry later
      out[asin] = { asin, error: e.response?.data?.errors?.[0]?.message || e.message };
    }
    await sleep(600); // Catalog Items rate limit ~2/sec
  }
  return out;
}

// Amazon listings per UPC / EAN (Catalog Items search by identifier, 20 a
// call), for Price List Check (owner 11/20). Each item comes back with its own
// identifiers, so a code maps to exactly the listings that carry it (a UPC can
// be on several: a single and a seller's bundle). → { code: [{asin, title,
// brand}] }; a code Amazon doesn't know is left out; a failed call throws.
async function searchCatalogByCode(codes, onProgress) {
  const out = {}, list = [...new Set((codes || []).filter(Boolean))];
  const norm = v => { let d = String(v || '').replace(/[^0-9]/g, ''); if (d.length === 13 && d[0] === '0') d = d.slice(1); if (d.length === 14 && d.startsWith('00')) d = d.slice(2); return d; };
  for (let i = 0; i < list.length; i += 20) {
    const batch = list.slice(i, i + 20);
    if (onProgress) onProgress(`finding listings ${Math.min(i + 20, list.length)} of ${list.length} UPCs…`);
    // 12-digit codes are UPCs; anything else is asked for as an EAN
    for (const [type, codesOfType] of [['UPC', batch.filter(c => c.length === 12)], ['EAN', batch.filter(c => c.length !== 12)]]) {
      if (!codesOfType.length) continue;
      const want = new Set(codesOfType.map(norm));
      const url = `${SP_API_BASE}/catalog/2022-04-01/items?marketplaceIds=${MARKETPLACE_ID}&identifiersType=${type}&identifiers=${codesOfType.map(encodeURIComponent).join(',')}&includedData=identifiers,summaries&pageSize=20`;
      let resp, tries = 0;
      for (;;) {
        try { const token = await getAccessToken(); resp = await http.get(url, { headers: { 'x-amz-access-token': token } }); break; }
        catch (e) {
          if (e.response?.status === 429 && tries++ < 5) { await sleep(3000 * tries); continue; }
          throw new Error('Amazon catalog search: ' + (e.response?.data?.errors?.[0]?.message || e.message));
        }
      }
      for (const it of (resp.data.items || [])) {
        const ids = (it.identifiers || []).flatMap(g => g.identifiers || []).map(x => norm(x.identifier));
        const sum = (it.summaries || [])[0] || {};
        for (const c of ids) if (want.has(c)) {
          const arr = out[c] = out[c] || [];
          if (!arr.some(x => x.asin === it.asin)) arr.push({ asin: it.asin, title: sum.itemName || '', brand: sum.brand || '' });
        }
      }
      await sleep(600);   // searchCatalogItems: 2 requests a second
    }
  }
  return out;
}

// Amazon listings per search phrase (Catalog Items keyword search), for Price
// List Check rows with no UPC (owner 12/2). → { query: [{ asin, title, brand }] }
// (the first 10 per phrase); a phrase Amazon finds nothing for is left out; a
// failed call throws.
async function searchCatalogByKeywords(queries, onProgress) {
  const out = {}, list = [...new Set((queries || []).filter(Boolean))];
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    if (onProgress && (i % 5 === 0)) onProgress(`finding ${i + 1} of ${list.length} items by name…`);
    const url = `${SP_API_BASE}/catalog/2022-04-01/items?marketplaceIds=${MARKETPLACE_ID}&keywords=${encodeURIComponent(q)}&includedData=summaries&pageSize=10`;
    let resp, tries = 0;
    for (;;) {
      try { const token = await getAccessToken(); resp = await http.get(url, { headers: { 'x-amz-access-token': token } }); break; }
      catch (e) {
        if (e.response?.status === 429 && tries++ < 5) { await sleep(3000 * tries); continue; }
        throw new Error('Amazon catalog search: ' + (e.response?.data?.errors?.[0]?.message || e.message));
      }
    }
    const items = (resp.data.items || []).filter(it => /^[A-Z0-9]{10}$/.test(it.asin || '')).map(it => { const sum = (it.summaries || [])[0] || {}; return { asin: it.asin, title: sum.itemName || '', brand: sum.brand || '' }; });
    if (items.length) out[q] = items;
    await sleep(600);   // searchCatalogItems: 2 requests a second
  }
  return out;
}

// Package / item dimensions per ASIN (Catalog Items `dimensions`), for FBA
// capacity (lib/capacity.js turns them into cubic feet). Returns
// { asin: { dimensions } | { error } } — an error is kept per ASIN, never
// turned into "no size", so a failed lookup can be retried.
async function getItemDimensions(asins, onProgress) {
  asins = onlyAsins(asins);
  const out = {};
  const unique = [...new Set(asins.filter(Boolean))];
  let i = 0;
  for (const asin of unique) {
    i++;
    if (onProgress && i % 5 === 0) onProgress(`${i} of ${unique.length} sizes looked up…`);
    try {
      const token = await getAccessToken();
      const resp = await http.get(`${SP_API_BASE}/catalog/2022-04-01/items/${asin}?marketplaceIds=${MARKETPLACE_ID}&includedData=dimensions`,
        { headers: { 'x-amz-access-token': token } });
      const d = (resp.data.dimensions || []).find(x => x.marketplaceId === MARKETPLACE_ID) || (resp.data.dimensions || [])[0] || null;
      out[asin] = { dimensions: d };
    } catch (e) {
      const st = e.response?.status;
      if (st === 429 && requeue(unique, asin)) { await sleep(3000); continue; }
      out[asin] = { error: e.response?.data?.errors?.[0]?.message || e.message };
    }
    await sleep(600); // Catalog Items rate limit ~2/sec
  }
  return out;
}

// Hazmat / dangerous-goods status per ASIN (reading the answers: lib/hazmat.js).
// Both sources are asked for every ASIN: Amazon's classification (eligibility
// codes) outranks the seller's declaration.
// onResult(asin, { hazmat, detail, source, error }) fires per ASIN so the
// caller saves as it goes: the scan takes 15+ minutes and used to keep every
// answer in memory until the end, so a deploy or restart mid-run lost it all.
// error = Amazon refused a call (status + message), so a refusal is visible
// instead of quietly reading as "don't know".
async function getHazmatStatus(asins, onProgress, onResult) {
  asins = onlyAsins(asins);
  const out = {};
  const unique = [...new Set(asins.filter(Boolean))];
  const errText = (e) => (e.response ? e.response.status + ' ' + JSON.stringify(e.response.data || '').slice(0, 200) : e.message);
  let i = 0;

  for (const asin of unique) {
    i++;
    if (onProgress && i % 5 === 0) onProgress(`${Math.min(i, unique.length)} of ${unique.length} checked…`);
    let decl = null, elig = null, error = null;

    // --- 1. seller-declared dangerous goods on the listing ---
    try {
      const url = `${SP_API_BASE}/catalog/2022-04-01/items/${asin}?marketplaceIds=${MARKETPLACE_ID}&includedData=attributes`;
      const r = await http.get(url);
      decl = hazmatLib.fromDeclared(r.data.attributes || {});
    } catch (e) {
      if (e.response?.status === 429 && requeue(unique, asin)) { await sleep(3000); continue; }
      // 404 = no such ASIN in the catalog: an answer, not a failure.
      if (e.response?.status !== 404) error = 'catalog ' + errText(e);
    }
    await sleep(600);

    // --- 2. Amazon's own classification, from inbound eligibility ---
    try {
      const url = `${SP_API_BASE}/fba/inbound/v1/eligibility/itemPreview?marketplaceIds=${MARKETPLACE_ID}&program=INBOUND&asin=${asin}`;
      const r = await http.get(url);
      const p = r.data.payload;
      elig = hazmatLib.fromEligibility(Array.isArray(p) ? p[0] : p);
    } catch (e) {
      if (e.response?.status === 429 && requeue(unique, asin)) { await sleep(3000); continue; }
      error = (error ? error + '; ' : '') + 'eligibility ' + errText(e);
    }
    await sleep(1100);   // eligibility allows 1 request a second

    const res = Object.assign(hazmatLib.combine(decl, elig), { asin, error });
    out[asin] = res;
    if (onResult) await onResult(asin, res);
  }
  return out;
}

// ============================================================
// SETTLEMENT REPORTS — the actual money
// Keepa gives an ESTIMATE of referral and FBA fees. The settlement report is
// what Amazon really deposited: principal, every fee by name, refunds, refund
// commissions, storage, and adjustments. These reports are generated by Amazon
// on its own disbursement schedule and CANNOT be requested on demand — they
// are listed, then downloaded.
// ============================================================
// Order matters. On this account the _V2 variant returns 403 Unauthorized while
// the plain flat file works, so the working type is tried FIRST — three wasted
// calls per run is three minutes of a one-per-minute rate budget.
const SETTLEMENT_TYPES = [
  'GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE',
  'GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2'
];

// Returns { reports, attempts } — attempts records what each variation actually
// did, so an empty result can be diagnosed instead of guessed at.
async function listSettlementReports(sinceDays = 180) {
  console.log(`[Settlement] listing reports for the last ${sinceDays} days…`);
  const token = await getAccessToken();
  const after = new Date(Date.now() - sinceDays * 24 * 3600 * 1000).toISOString();
  const found = [];
  const attempts = [];

  const serialize = p => Object.entries(p)
    .map(([k, v]) => Array.isArray(v) ? v.map(x => `${k}=${encodeURIComponent(x)}`).join('&')
                                      : `${k}=${encodeURIComponent(v)}`).join('&');

  for (const rt of SETTLEMENT_TYPES) {
    // Settlement reports are SCHEDULED, created by Amazon on its own cadence.
    // Filtering them by dataStartTime frequently returns nothing, so try the
    // plain listing first and only then the date-filtered variant.
    // Without createdSince, getReports only looks back 90 days — a 180- or
    // 365-day request silently came back with ~90 days. Ask for the full
    // window first; the older shapes remain as fallbacks.
    const variants = [
      { label: 'created since',    params: { reportTypes: rt, createdSince: after, pageSize: 100 } },
      { label: 'no date filter',   params: { reportTypes: rt, pageSize: 100 } },
      { label: 'DONE only',        params: { reportTypes: rt, processingStatuses: 'DONE', pageSize: 100 } },
      { label: 'date filtered',    params: { reportTypes: rt, processingStatuses: 'DONE', dataStartTime: after, pageSize: 100 } }
    ];

    for (const v of variants) {
      let nextToken = null, pages = 0, seen = 0, err = null;
      do {
        let resp;
        try {
          resp = await http.get(`${SP_API_BASE}/reports/2021-06-30/reports`, {
            headers: { 'x-amz-access-token': token },
            params: nextToken ? { nextToken } : v.params,
            paramsSerializer: serialize
          });
        } catch (e) {
          const body = e.response?.data ? JSON.stringify(e.response.data).slice(0, 220) : String(e.message);
          err = `HTTP ${e.response?.status || '?'} ${body}`;
          console.error(`[Settlement] LIST FAILED ${rt} (${v.label}): ${err}`);
          break;
        }
        const list = resp.data.reports || [];
        seen += list.length;
        for (const r of list) {
          if (r.reportDocumentId && !found.some(f => f.reportId === r.reportId)) {
            found.push({ reportId: r.reportId, reportType: r.reportType,
                         documentId: r.reportDocumentId, start: r.dataStartTime, end: r.dataEndTime });
          }
        }
        nextToken = resp.data.nextToken || null;
        pages++;
        await sleep(1200);
      } while (nextToken && pages < 10);

      attempts.push({ reportType: rt, variant: v.label, seen, withDocs: found.length, error: err });
      console.log(`[Settlement] list ${rt} (${v.label}): ${seen} report(s) seen, ${found.length} with documents${err ? ' — ' + err : ''}`);
      if (found.length) break;
      // A 403 means this report type is not available on the account at all —
      // trying other query shapes against it just burns the rate budget.
      if (err && /403|Unauthorized|forbidden/i.test(err)) {
        console.log(`[Settlement] ${rt} is not permitted on this account — skipping its remaining query variants.`);
        break;
      }
    }
    if (found.length) break;
  }
  console.log(`[Settlement] listing done: ${found.length} report(s) with documents across ${attempts.length} attempt(s).`);
  return { reports: found, attempts };
}

// getReportDocument is one of the most throttled calls in SP-API — roughly one
// request per MINUTE after a small burst. Hammering it just returns 429 after
// 429, so back off properly and honour the rate-limit header when present.
async function downloadReportDocument(documentId, onProgress) {
  const zlib = require('zlib');
  // Repeated 429s after two-minute waits mean the token bucket is drained, not
  // merely paced — and every retry keeps it empty. Back off hard and long.
  const waits = [60000, 150000, 300000, 600000];   // 1m, 2.5m, 5m, 10m

  for (let attempt = 0; attempt <= waits.length; attempt++) {
    const token = await getAccessToken();
    try {
      const doc = await http.get(`${SP_API_BASE}/reports/2021-06-30/documents/${documentId}`,
        { headers: { 'x-amz-access-token': token } });
      const dl = await http.get(doc.data.url, { responseType: 'arraybuffer' });
      return doc.data.compressionAlgorithm === 'GZIP'
        ? zlib.gunzipSync(Buffer.from(dl.data)).toString('utf-8')
        : Buffer.from(dl.data).toString('utf-8');
    } catch (e) {
      const st = e.response?.status;
      const h = e.response?.headers || {};
      if (st === 429) {
        // Log exactly what Amazon said, so this is diagnosable rather than guessed at.
        console.log('[Settlement] 429 detail:',
          'rateLimit=' + (h['x-amzn-ratelimit-limit'] || 'none'),
          'retryAfter=' + (h['retry-after'] || 'none'),
          'requestId=' + (h['x-amzn-requestid'] || h['x-amzn-request-id'] || 'none'));
      }
      if (st !== 429 || attempt === waits.length) throw e;
      const retryAfter = parseFloat(h['retry-after'] || '');
      const hdrRate = parseFloat(h['x-amzn-ratelimit-limit'] || '');
      let wait = waits[attempt];
      if (retryAfter > 0) wait = Math.max(wait, Math.ceil(retryAfter * 1000) + 3000);
      else if (hdrRate > 0 && hdrRate < 1) wait = Math.max(wait, Math.ceil(1000 / hdrRate) + 5000);
      const secs = Math.round(wait / 1000);
      console.log(`[Settlement] rate limited, waiting ${secs}s (attempt ${attempt + 1} of ${waits.length})`);
      if (onProgress) onProgress(`Amazon rate limit — waiting ${secs}s (attempt ${attempt + 1})`);
      await sleep(wait);
    }
  }
  throw new Error('rate limited after extended backoff');
}

// ============================================================
// Inbound fees — Fulfillment Inbound API v2024-03-20 ("Send to Amazon").
// For each inbound plan: the ACCEPTED placement option's fees (placement
// service fee, less any discount), and for each shipment the SELECTED
// transportation option's quote (Amazon partnered carrier cost).
// Plans created in the older workflow aren't visible here; those shipments
// simply won't come back, and can still be entered by hand.
// ============================================================
const INB = `${SP_API_BASE}/inbound/fba/2024-03-20`;
async function inbGet(path, token, params) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await http.get(INB + path, { headers: { 'x-amz-access-token': token }, params });
      await sleep(600);
      return r.data;
    } catch (e) {
      const st = e.response?.status;
      if (st === 429 && attempt < 4) { await sleep(2000 * (attempt + 1)); continue; }
      const body = e.response?.data ? JSON.stringify(e.response.data).slice(0, 300) : e.message;
      throw new Error(`Inbound API ${st || ''} on ${path}: ${body}`);
    }
  }
}
const money = v => (v && v.amount != null ? Number(v.amount) : 0);

async function getInboundFees(sinceDays = 180, onProgress) {
  const token = await getAccessToken();
  const cutoff = Date.now() - sinceDays * 86400000;
  const say = m => { if (onProgress) onProgress(m); console.log('[InboundFees] ' + m); };

  // 1. plans, newest first, until older than the cutoff. Amazon lists plans by
  //    status, and without a status only in-progress (ACTIVE) plans come back —
  //    finished ones are SHIPPED. Ask for both and merge.
  const plans = [], seen = new Set();
  for (const status of ['SHIPPED', 'ACTIVE']) {
    let next = null, pages = 0, n = 0;
    do {
      const d = await inbGet('/inboundPlans', token,
        { pageSize: 30, status, sortBy: 'CREATION_TIME', sortOrder: 'DESC', ...(next ? { paginationToken: next } : {}) });
      const batch = d.inboundPlans || [];
      let tooOld = false;
      for (const p of batch) {
        if (new Date(p.createdAt).getTime() < cutoff) { tooOld = true; break; }
        if (seen.has(p.inboundPlanId)) continue;
        seen.add(p.inboundPlanId); plans.push(p); n++;
      }
      next = tooOld ? null : (d.pagination && d.pagination.nextToken) || null;
      pages++;
    } while (next && pages < 20);
    say(`${n} ${status.toLowerCase()} plan(s)`);
  }
  plans.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  say(`${plans.length} inbound plan(s) in the last ${sinceDays} days`);

  const out = [];
  let i = 0;
  for (const plan of plans) {
    i++;
    say(`plan ${i}/${plans.length} — ${plan.name || plan.inboundPlanId}`);
    try {
      const detail = await inbGet(`/inboundPlans/${plan.inboundPlanId}`, token);
      // accepted placement option and its fees
      let placementTotal = 0, placementShipments = [], placementLines = [];
      try {
        const po = await inbGet(`/inboundPlans/${plan.inboundPlanId}/placementOptions`, token);
        const acc = (po.placementOptions || []).find(o => o.status === 'ACCEPTED');
        if (acc) {
          for (const f of (acc.fees || [])) { placementTotal += money(f.value); placementLines.push({ label: f.target || f.description || 'fee', amount: money(f.value) }); }
          for (const dsc of (acc.discounts || [])) { placementTotal -= money(dsc.value); placementLines.push({ label: 'discount: ' + (dsc.target || dsc.description || ''), amount: -money(dsc.value) }); }
          placementShipments = acc.shipmentIds || [];
        }
      } catch (e) { say('  placement options unavailable: ' + e.message); }

      const shipIds = placementShipments.length ? placementShipments : (detail.shipments || []).map(x => x.shipmentId);
      const ships = [];
      for (const sid of shipIds) {
        let sh = {}, units = 0, freight = null, carrier = null, solution = null;
        try { sh = await inbGet(`/inboundPlans/${plan.inboundPlanId}/shipments/${sid}`, token); } catch (e) { say('  shipment unavailable: ' + e.message); }
        try {
          const it = await inbGet(`/inboundPlans/${plan.inboundPlanId}/shipments/${sid}/items`, token);
          units = (it.items || []).reduce((n, x) => n + (Number(x.quantity) || 0), 0);
        } catch (e) {}
        try {
          const tr = await inbGet(`/inboundPlans/${plan.inboundPlanId}/transportationOptions`, token, { shipmentId: sid });
          const chosen = (tr.transportationOptions || []).find(o => o.transportationOptionId === sh.selectedTransportationOptionId);
          if (chosen) {
            solution = chosen.shippingSolution || null;
            carrier = (chosen.carrier && (chosen.carrier.name || chosen.carrier.alphaCode)) || null;
            if (chosen.quote && chosen.quote.cost) freight = money(chosen.quote.cost);
          }
        } catch (e) {}
        ships.push({ internalId: sid, shipmentId: sh.shipmentConfirmationId || null, name: sh.name || null,
                     status: sh.status || null, units, freight, carrier, solution });
      }
      // one placement fee per plan: spread across its shipments by units
      const totalUnits = ships.reduce((n, x) => n + x.units, 0);
      for (const x of ships) {
        x.placement = placementTotal ? (totalUnits ? placementTotal * x.units / totalUnits : placementTotal / ships.length) : 0;
        x.placement = Math.round(x.placement * 100) / 100;
      }
      const note = !ships.length ? (plan.status === 'ACTIVE' ? 'draft — no shipments created yet' : 'no shipments returned') : null;
      out.push({ inboundPlanId: plan.inboundPlanId, planName: plan.name, createdAt: plan.createdAt, status: plan.status,
                 placementTotal: Math.round(placementTotal * 100) / 100, placementLines, shipments: ships, note });
    } catch (e) {
      // Amazon won't read AWD (Warehousing & Distribution) plans through this API.
      if (/Warehousing and Distribution/i.test(e.message)) {
        out.push({ inboundPlanId: plan.inboundPlanId, planName: plan.name, createdAt: plan.createdAt, status: plan.status,
                   note: 'AWD plan — Amazon doesn\'t expose these here; its fees come through settlements', shipments: [] });
        continue;
      }
      say('  plan failed: ' + e.message);
      out.push({ inboundPlanId: plan.inboundPlanId, planName: plan.name, createdAt: plan.createdAt, status: plan.status, error: e.message, shipments: [] });
    }
  }
  return out;
}

// One shipment by the ID Send to Amazon shows (FBA19R87QYJJ), for 2D
// Production: its name, destination warehouse and FULL address, ship-from,
// and items with quantities. The address is what the box label needs.
// Tries the current inbound API (plans made in Send to Amazon, newest first,
// last `days` days); if the shipment isn't found there, the older v0 API,
// which gives the warehouse code but not its street address. Throws on
// failure — the caller shows it; nothing is guessed.
function addr(a) {
  if (!a) return null;
  return { name: a.name || a.Name || '', line1: a.addressLine1 || a.AddressLine1 || '', line2: a.addressLine2 || a.AddressLine2 || '',
           city: a.city || a.City || '', state: a.stateOrProvinceCode || a.StateOrProvinceCode || '',
           zip: a.postalCode || a.PostalCode || '', country: a.countryCode || a.CountryCode || '' };
}
async function findInboundShipment(confirmationId, { days = 90, onProgress } = {}) {
  const want = String(confirmationId || '').trim().toUpperCase();
  const token = await getAccessToken();
  const cutoff = Date.now() - days * 86400000;
  const say = m => { if (onProgress) onProgress(m); };
  let checked = 0, v2024Error = null;
  try {
    for (const status of ['ACTIVE', 'SHIPPED']) {
      let next = null, pages = 0;
      do {
        const d = await inbGet('/inboundPlans', token, { pageSize: 30, status, sortBy: 'CREATION_TIME', sortOrder: 'DESC', ...(next ? { paginationToken: next } : {}) });
        let tooOld = false;
        for (const plan of (d.inboundPlans || [])) {
          if (new Date(plan.createdAt).getTime() < cutoff) { tooOld = true; break; }
          checked++; say(`Looking through plan ${checked} (${plan.name || plan.inboundPlanId})…`);
          let detail;
          try { detail = await inbGet(`/inboundPlans/${plan.inboundPlanId}`, token); } catch (e) { continue; }   // AWD plans can't be read here
          for (const sh of (detail.shipments || [])) {
            const full = await inbGet(`/inboundPlans/${plan.inboundPlanId}/shipments/${sh.shipmentId}`, token);
            if (String(full.shipmentConfirmationId || '').toUpperCase() !== want) continue;
            const items = [];
            let tok = null, ip = 0;
            do {
              const it = await inbGet(`/inboundPlans/${plan.inboundPlanId}/shipments/${sh.shipmentId}/items`, token, { pageSize: 100, ...(tok ? { paginationToken: tok } : {}) });
              for (const x of (it.items || [])) items.push({ msku: x.msku || null, fnsku: x.fnsku || null, asin: x.asin || null, qty: Number(x.quantity) || 0, expiration: x.expiration || null });
              tok = (it.pagination && it.pagination.nextToken) || null; ip++;
            } while (tok && ip < 20);
            const dst = full.destination || {};
            return { source: 'v2024', inboundPlanId: plan.inboundPlanId, internalId: sh.shipmentId, shipmentId: want,
                     name: full.name || plan.name || null, status: full.status || null,
                     fc: dst.warehouseId || null, shipTo: addr(dst.address), shipFrom: addr((full.source || {}).address || plan.sourceAddress), items };
          }
        }
        next = tooOld ? null : (d.pagination && d.pagination.nextToken) || null; pages++;
      } while (next && pages < 10);
    }
  } catch (e) { v2024Error = e.message; }

  // Older API: warehouse code and ship-from, but no warehouse street address.
  say('Trying the older shipment API…');
  let resp;
  try {
    resp = await http.get(`${SP_API_BASE}/fba/inbound/v0/shipments`, { headers: { 'x-amz-access-token': token },
      params: { MarketplaceId: MARKETPLACE_ID, QueryType: 'SHIPMENT', ShipmentIdList: want } });
  } catch (err) {
    const body = err.response?.data ? JSON.stringify(err.response.data).slice(0, 300) : err.message;
    throw new Error(`Amazon couldn't find ${want}. ${v2024Error ? 'Inbound plans: ' + v2024Error + ' · ' : ''}Shipments: ${err.response?.status || ''} ${body}`);
  }
  const sd = (resp.data.payload?.ShipmentData || [])[0];
  if (!sd) throw new Error(`Amazon has no shipment ${want}${v2024Error ? ' (inbound plans: ' + v2024Error + ')' : ''}. Check the ID in Send to Amazon.`);
  const items = [];
  let next = null, pages = 0;
  const seen = new Set();
  do {
    const r = await http.get(`${SP_API_BASE}/fba/inbound/v0/shipments/${want}/items`, { headers: { 'x-amz-access-token': token },
      params: { MarketplaceId: MARKETPLACE_ID, QueryType: next ? 'NEXT_TOKEN' : 'SHIPMENT', ...(next ? { NextToken: next } : {}) } });
    let fresh = 0;
    for (const it of (r.data.payload?.ItemData || [])) {
      if (seen.has(it.SellerSKU)) continue; seen.add(it.SellerSKU); fresh++;
      items.push({ msku: it.SellerSKU, fnsku: it.FulfillmentNetworkSKU || null, asin: null, qty: it.QuantityShipped || 0, expiration: null });
    }
    const tok = r.data.payload?.NextToken || null; pages++;
    next = tok && fresh && pages < 20 ? tok : null;
    await sleep(600);
  } while (next);
  return { source: 'v0', shipmentId: want, name: sd.ShipmentName || null, status: sd.ShipmentStatus || null,
           fc: sd.DestinationFulfillmentCenterId || null, shipTo: null, shipFrom: addr(sd.ShipFromAddress), items,
           note: 'Amazon\'s older API gives the warehouse code but not its street address.' };
}

// ============================================================
// CREATING SHIPMENTS (Fulfillment Inbound v2024-03-20), the Send to Amazon
// steps done from the app. Each write returns an operationId; waitOperation
// polls it until Amazon finishes. Nothing here spends money except the two
// confirm calls at the end (placement and transportation), which the server
// only makes after the owner confirms the amount on screen.
// ============================================================
async function inbWrite(method, path, body) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await http.request({ method, url: INB + path, data: body || {}, headers: { 'Content-Type': 'application/json' } });
      return r.data;
    } catch (e) {
      const st = e.response?.status;
      if (st === 429 && attempt < 4) { await sleep(2000 * (attempt + 1)); continue; }
      // message is short enough to show; full is the whole refusal, for the code
      // that reads which SKUs it names (owner 12/22, a 54-product plan: the 600
      // characters named two SKUs, so only those two were corrected).
      const body = e.response?.data ? JSON.stringify(e.response.data) : e.message, head = `Amazon ${st || ''} on ${method} ${path}: `;
      throw Object.assign(new Error(head + body.slice(0, 600)), { full: head + body });
    }
  }
}
const inbRead = (path, params) => inbGet(path, null, params);
// Wait for an operation; throws with Amazon's own problem messages on failure.
// Paperwork from the older API by FBA shipment ID, 4×6 thermal first, then
// whatever page types Amazon says it accepts. → { url, pageType }
async function shipmentLabels(fbaId, extra, what) {
    const get = (PageType) => http.get(`${SP_API_BASE}/fba/inbound/v0/shipments/${encodeURIComponent(fbaId)}/labels`, { params: { MarketplaceId: MARKETPLACE_ID, PageType, ...extra } });
    const txt = (e) => JSON.stringify(e.response?.data || e.message);
    const queue = ['PackageLabel_Thermal', 'PackageLabel_Thermal_Unified', 'PackageLabel_Thermal_NonPCP', 'PackageLabel_Thermal_No_Carrier_Rotation', 'PackageLabel_Plain_Paper', 'PackageLabel_Letter_4'];
    const tried = new Set(), errors = [];
    while (queue.length && tried.size < 12) {
      const t = queue.shift(); if (tried.has(t)) continue; tried.add(t);
      try {
        const r = await get(t);
        const url = r.data.payload && r.data.payload.DownloadURL;
        if (url) return { url, pageType: t };
        errors.push(t + ': no file');
      } catch (e) {
        const m = txt(e).match(/enum value set: \[([^\]]+)\]/);
        if (m) m[1].split(',').map(x => x.trim()).filter(x => x && !/Square|10CM|AWD|DHL/i.test(x))
          .sort((x, y) => (/Thermal/.test(y) - /Thermal/.test(x))).forEach(x => { if (!tried.has(x)) queue.push(x); });
        else errors.push(t + ': ' + txt(e).slice(0, 160));
      }
    }
    throw new Error('Amazon has no ' + what + ' for this shipment yet (' + errors.join(' · ').slice(0, 500) + ')');
}


async function waitOperation(operationId, { timeoutMs = 180000, onProgress } = {}) {
  const t0 = Date.now();
  let wait = 1500;
  for (;;) {
    const op = await inbRead(`/operations/${encodeURIComponent(operationId)}`);
    const st = String(op.operationStatus || '').toUpperCase();
    if (st === 'SUCCESS') return op;
    if (st === 'FAILED') {
      const probs = (op.operationProblems || []).map(p => `${p.code || ''}: ${p.message || ''}${p.details ? ' (' + p.details + ')' : ''}`).join(' · ');
      throw new Error(`Amazon refused it — ${probs || 'no reason given'}`);
    }
    if (Date.now() - t0 > timeoutMs) throw new Error('Amazon is still working on it (over 3 minutes). Check again in a moment.');
    if (onProgress) onProgress(`Amazon is working… (${Math.round((Date.now() - t0) / 1000)} s)`);
    await sleep(wait); wait = Math.min(wait * 1.5, 8000);
  }
}
async function listAll(path, key, params) {
  const out = []; let tok = null, pages = 0;
  do {
    const d = await inbRead(path, { pageSize: 20, ...(params || {}), ...(tok ? { paginationToken: tok } : {}) });
    out.push(...(d[key] || []));
    tok = (d.pagination && d.pagination.nextToken) || null; pages++;
  } while (tok && pages < 25);
  return out;
}
const inbound = {
  createPlan: (body) => inbWrite('POST', '/inboundPlans', body),
  // Which products need prep, and who may do it (Amazon's own prep data per seller SKU).
  // Give a SKU its prep category (and steps) when Amazon has none — the
  // "Choose the prep category" step of Send to Amazon. → { operationId }
  setPrepDetails: (body) => inbWrite('POST', '/items/prepDetails', body),
  listPrepDetails: (marketplaceId, mskus) => inbRead('/items/prepDetails?marketplaceId=' + encodeURIComponent(marketplaceId) + mskus.map(m => '&mskus=' + encodeURIComponent(m)).join('')),                                  // → { inboundPlanId, operationId }
  cancelPlan: (planId) => inbWrite('PUT', `/inboundPlans/${planId}/cancellation`),
  getPlan: (planId) => inbRead(`/inboundPlans/${planId}`),
  generatePackingOptions: (planId) => inbWrite('POST', `/inboundPlans/${planId}/packingOptions`),
  listPackingOptions: (planId) => listAll(`/inboundPlans/${planId}/packingOptions`, 'packingOptions'),
  confirmPackingOption: (planId, optId) => inbWrite('POST', `/inboundPlans/${planId}/packingOptions/${optId}/confirmation`),
  listPackingGroupItems: (planId, groupId) => listAll(`/inboundPlans/${planId}/packingGroups/${groupId}/items`, 'items', { pageSize: 100 }),
  setPackingInformation: (planId, body) => inbWrite('POST', `/inboundPlans/${planId}/packingInformation`, body),
  generatePlacementOptions: (planId) => inbWrite('POST', `/inboundPlans/${planId}/placementOptions`, {}),
  listPlacementOptions: (planId) => listAll(`/inboundPlans/${planId}/placementOptions`, 'placementOptions'),
  getShipment: (planId, shipmentId) => inbRead(`/inboundPlans/${planId}/shipments/${shipmentId}`),
  listShipmentBoxes: (planId, shipmentId) => listAll(`/inboundPlans/${planId}/shipments/${shipmentId}/boxes`, 'boxes', { pageSize: 100 }),
  listShipmentItems: (planId, shipmentId) => listAll(`/inboundPlans/${planId}/shipments/${shipmentId}/items`, 'items', { pageSize: 100 }),
  // Freight quotes for one placement option: body.shipmentTransportationConfigurations
  // carries each shipment's pallets, ready date and contact.
  generateTransportationOptions: (planId, body) => inbWrite('POST', `/inboundPlans/${planId}/transportationOptions`, body),
  listTransportationOptions: (planId, placementOptionId) => listAll(`/inboundPlans/${planId}/transportationOptions`, 'transportationOptions', { placementOptionId }),
  // The two calls that CHARGE the account (placement fee, freight).
  confirmPlacementOption: (planId, placementOptionId) => inbWrite('POST', `/inboundPlans/${planId}/placementOptions/${placementOptionId}/confirmation`),
  confirmTransportationOptions: (planId, selections) => inbWrite('POST', `/inboundPlans/${planId}/transportationOptions/confirmation`, { transportationSelections: selections }),
  // Paperwork (older API, by the FBA shipment ID): pallet labels and the bill of lading → a download URL.
  // Pallet labels (the floor prints 4×6 thermal). Amazon's accepted page
  // types aren't the documented ones (it refused PackageLabel_Letter_4 with
  // its own list), and for the pilot the thermal type came back "Label for
  // shipment cannot be found!". So try the 4×6 thermal types first, then
  // whatever Amazon says it accepts, and use the first that gives a file.
  // → { url, pageType }
  palletLabels: (fbaId, pallets) => shipmentLabels(fbaId, { LabelType: 'PALLET', NumberOfPallets: pallets }, 'pallet labels'),
  // Small parcel (owner 12/18): each box's label with the UPS label on it,
  // by Amazon's box IDs (FBA…U000001), once the UPS booking is confirmed.
  boxLabels: (fbaId, boxIds) => shipmentLabels(fbaId, { LabelType: 'UNIQUE', PackageLabelsToPrint: (boxIds || []).join(',') }, 'UPS box labels'),
  billOfLading: async (fbaId) => {
    const r = await http.get(`${SP_API_BASE}/fba/inbound/v0/shipments/${encodeURIComponent(fbaId)}/billOfLading`)
      .catch(e => { throw new Error(`Amazon ${e.response?.status || ''}: ${JSON.stringify(e.response?.data || e.message).slice(0, 300)}`); });
    return r.data.payload && r.data.payload.DownloadURL;
  },
  waitOperation,
};

// Current Amazon status (WORKING, SHIPPED, IN_TRANSIT, DELIVERED, CHECKED_IN,
// RECEIVING, CLOSED, CANCELLED…) for the given shipment IDs → { id: status }.
// Only the shipments the app built are asked about. Errors are thrown, not
// returned as an empty map (empty would read as "Amazon has none of them").
// Name, status and destination for shipments by ID (any status, including
// closed ones), for shipments from another location that the app only tracks.
async function getShipmentsInfo(ids) {
  const out = {};
  const list = [...new Set((ids || []).map(x => String(x).toUpperCase()).filter(Boolean))];
  if (!list.length) return out;
  const token = await getAccessToken();
  for (let i = 0; i < list.length; i += 50) {
    const batch = list.slice(i, i + 50);
    let resp;
    try {
      resp = await http.get(`${SP_API_BASE}/fba/inbound/v0/shipments`, { headers: { 'x-amz-access-token': token },
        params: { MarketplaceId: MARKETPLACE_ID, QueryType: 'SHIPMENT', ShipmentIdList: batch.join(',') } });
    } catch (err) {
      const body = err.response?.data ? JSON.stringify(err.response.data).slice(0, 300) : err.message;
      throw new Error(`SP-API ${err.response?.status || ''}: ${body}`);
    }
    for (const sd of (resp.data.payload?.ShipmentData || [])) if (sd.ShipmentId)
      out[String(sd.ShipmentId).toUpperCase()] = { status: sd.ShipmentStatus || null, name: sd.ShipmentName || '', fc: sd.DestinationFulfillmentCenterId || '' };
    if (i + 50 < list.length) await sleep(600);
  }
  return out;
}

async function getShipmentStatuses(ids) {
  const out = {};
  const list = [...new Set((ids || []).map(x => String(x).toUpperCase()).filter(Boolean))];
  if (!list.length) return out;
  const token = await getAccessToken();
  for (let i = 0; i < list.length; i += 50) {
    const batch = list.slice(i, i + 50);
    let resp;
    try {
      resp = await http.get(`${SP_API_BASE}/fba/inbound/v0/shipments`, { headers: { 'x-amz-access-token': token },
        params: { MarketplaceId: MARKETPLACE_ID, QueryType: 'SHIPMENT', ShipmentIdList: batch.join(',') } });
    } catch (err) {
      const body = err.response?.data ? JSON.stringify(err.response.data).slice(0, 300) : err.message;
      throw new Error(`SP-API ${err.response?.status || ''}: ${body}`);
    }
    for (const sd of (resp.data.payload?.ShipmentData || [])) if (sd.ShipmentId) out[String(sd.ShipmentId).toUpperCase()] = sd.ShipmentStatus || null;
    if (i + 50 < list.length) await sleep(600);
  }
  return out;
}

// ---- Repricer (repricer.js): read and set our own price on one listing ----
// Ported from the owner's amazon-pricing bot. Listings Items API 2021-08-01
// needs our seller id in the path; the caller passes it (SELLER_ID or the one
// learned from our offers, server.js ourSellerId).
async function spRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); } catch (e) {
      if ((e.response?.status === 429) && attempt < 3) { await sleep(3000 * Math.pow(2, attempt)); continue; }
      throw e;
    }
  }
}
const spErr = (e) => e.response?.data ? JSON.stringify(e.response.data).slice(0, 300) : e.message;

// A Seller Central sale price (discounted_price) active right now.
function hasActiveSale(po) {
  const now = Date.now();
  for (const dp of po?.discounted_price || []) for (const sch of dp.schedule || []) {
    const a = sch.start_at ? Date.parse(sch.start_at) : -Infinity, b = sch.end_at ? Date.parse(sch.end_at) : Infinity;
    if (now >= (isNaN(a) ? -Infinity : a) && now <= (isNaN(b) ? Infinity : b)) return true;
  }
  return false;
}

// { found:false } when the SKU isn't on Amazon (404), else
// { found, asin, productType, statuses, buyable, hasSalePrice, price }.
// Throws on any other error: callers skip the SKU (fail closed).
async function getListingPrice(sellerId, sku) {
  if (!sellerId) throw new Error('our seller id is not known (set SELLER_ID in Railway)');
  let r;
  try {
    r = await spRetry(() => http.get(`${SP_API_BASE}/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}`,
      { params: { marketplaceIds: MARKETPLACE_ID, includedData: 'summaries,offers,attributes' } }));
  } catch (e) {
    if (e.response?.status === 404) return { found: false };
    throw new Error(`listing ${sku}: Amazon ${e.response?.status || ''} ${spErr(e)}`, { cause: { message: e.message, response: { status: e.response?.status, data: e.response?.data } } });
  }
  const d = r.data || {};
  const summary = (d.summaries || []).find(x => !x.marketplaceId || x.marketplaceId === MARKETPLACE_ID) || {};
  const statuses = summary.status || [];
  // The price we set (purchasable_offer.our_price), present even when the
  // listing is inactive; else the live B2C offer price.
  const po = (d.attributes?.purchasable_offer || []).find(x => (!x.marketplace_id || x.marketplace_id === MARKETPLACE_ID) && (!x.audience || x.audience === 'ALL'));
  let price = parseFloat(po?.our_price?.[0]?.schedule?.[0]?.value_with_tax);
  if (!Number.isFinite(price)) {
    const offer = (d.offers || []).find(o => (!o.marketplaceId || o.marketplaceId === MARKETPLACE_ID) && (!o.offerType || o.offerType === 'B2C'));
    price = parseFloat(offer?.price?.amount);
  }
  return {
    found: true, asin: summary.asin || null, productType: summary.productType || null, statuses,
    buyable: statuses.includes('BUYABLE'), hasSalePrice: hasActiveSale(po),
    price: Number.isFinite(price) ? Math.round(price * 100) / 100 : null,
  };
}

// Set our price. Amazon can answer 200 with status INVALID: that is a failure.
async function setListingPrice(sellerId, sku, price, productType) {
  const p = Math.round(parseFloat(price) * 100) / 100;
  // Last line of defence: never send a junk price to Amazon.
  if (!Number.isFinite(p) || p <= 0) throw new Error(`refusing to send price "${price}" for ${sku}`);
  if (!sellerId) throw new Error('our seller id is not known (set SELLER_ID in Railway)');
  if (!productType) throw new Error(`no product type for ${sku}; can't set its price`);
  const body = { productType, patches: [{ op: 'replace', path: '/attributes/purchasable_offer', value: [{
    currency: 'USD', audience: 'ALL', marketplace_id: MARKETPLACE_ID, our_price: [{ schedule: [{ value_with_tax: p }] }] }] }] };
  let r;
  try {
    r = await spRetry(() => http.patch(`${SP_API_BASE}/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}`,
      body, { params: { marketplaceIds: MARKETPLACE_ID }, headers: { 'Content-Type': 'application/json' } }));
  } catch (e) { throw new Error(`price ${sku}: Amazon ${e.response?.status || ''} ${spErr(e)}`); }
  const st = r.data?.status;
  if (st && st !== 'ACCEPTED') {
    const issues = (r.data.issues || []).map(i => i.message).join('; ');
    throw new Error(`price ${sku}: Amazon said ${st}${issues ? ': ' + issues : ''}`);
  }
  return r.data;
}

// true = we hold the Buy Box, false = someone else (or nobody), null = couldn't
// tell. Callers treat null as "don't drop".
async function ownsBuyBox(asin, sellerId) {
  try {
    const r = await spRetry(() => http.get(`${SP_API_BASE}/products/pricing/v0/items/${encodeURIComponent(asin)}/offers`,
      { params: { MarketplaceId: MARKETPLACE_ID, ItemCondition: 'New' } }));
    const pl = r.data?.payload;
    if (!pl || (pl.status && pl.status !== 'Success')) return null;
    const bb = (pl.Offers || []).find(o => o.IsBuyBoxWinner === true);
    return !!bb && (bb.SellerId === sellerId || bb.MyOffer === true);
  } catch (e) {
    console.error('[Reprice] Buy Box check failed for', asin, spErr(e));
    return null;
  }
}

// ---- FBM access check (fbm-access.js): reads, and one test that saves nothing ----
// Our store's name on this marketplace.
async function getStore() {
  const r = await spRetry(() => http.get(`${SP_API_BASE}/sellers/v1/marketplaceParticipations`));
  const m = (r.data?.payload || []).find(x => x.marketplace?.id === MARKETPLACE_ID);
  return { storeName: m?.storeName || null };
}
// Would Amazon take an FBM offer on this ASIN? VALIDATION_PREVIEW checks it
// without saving; quantity 0 means even a saved one could not sell.
async function previewFbmListing(sellerId, asin, price) {
  const mk = { marketplace_id: MARKETPLACE_ID };
  const body = { productType: 'PRODUCT', requirements: 'LISTING_OFFER_ONLY', attributes: {
    condition_type: [{ value: 'new_new', ...mk }],
    merchant_suggested_asin: [{ value: asin, ...mk }],
    purchasable_offer: [{ currency: 'USD', audience: 'ALL', ...mk, our_price: [{ schedule: [{ value_with_tax: price }] }] }],
    fulfillment_availability: [{ fulfillment_channel_code: 'DEFAULT', quantity: 0 }] } };
  const r = await spRetry(() => http.put(`${SP_API_BASE}/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/ELEVATE-FBM-TEST`,
    body, { params: { marketplaceIds: MARKETPLACE_ID, mode: 'VALIDATION_PREVIEW' }, headers: { 'Content-Type': 'application/json' } }));
  return r.data;
}
// Throws when Amazon won't let us read FBM orders. No buyer details asked for.
async function canReadFbmOrders() {
  await spRetry(() => http.get(`${SP_API_BASE}/orders/2026-01-01/orders`, { params: {
    createdAfter: new Date(Date.now() - 7 * 86400000).toISOString(), marketplaceIds: MARKETPLACE_ID, fulfilledBy: 'MERCHANT', maxResultsPerPage: 1 } }));
  return true;
}

// FBM orders changed since `fromMs`, every page. Amazon allows about one call
// every 3 minutes (20 saved up). Throws on any page: half a list must not pass for all of it.
async function getFbmOrders(fromMs) {
  const params = { lastUpdatedAfter: new Date(fromMs).toISOString(), marketplaceIds: MARKETPLACE_ID, fulfilledBy: 'MERCHANT', includedData: 'FULFILLMENT', maxResultsPerPage: 100 };
  const orders = [];
  for (let page = 0, token = null; ; page++) {
    if (page >= 15) throw new Error('FBM orders: more than 15 pages, stopped');
    const r = await spRetry(() => http.get(`${SP_API_BASE}/orders/2026-01-01/orders`, { params: token ? { ...params, paginationToken: token } : params }));
    if (!Array.isArray(r.data?.orders)) throw new Error('FBM orders: Amazon sent no order list');
    orders.push(...r.data.orders);
    token = r.data.pagination?.nextToken || null;
    if (!token) return orders;
  }
}

// ---- FBM listings (fbm-listings.js). Every write refuses a SKU that isn't one
// of our own FBM ones, so an FBA listing can't be touched from here. ----
const onlyFbm = (sku) => { if (!require('./lib/fbm-listings').isFbmSku(sku)) throw new Error(`refusing to change ${sku}: not an FBM SKU of the app`); };
const itemUrl = (sellerId, sku) => `${SP_API_BASE}/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}`;
const fbmErr = (what, e) => Object.assign(new Error(`${what}: Amazon ${e.response?.status || ''} ${spErr(e)}`), { status: e.response?.status || null });
// Amazon answers 200 with INVALID when it saved nothing.
function accepted(what, d) {
  if (d?.status === 'ACCEPTED' || d?.status === 'VALID') return d;
  const why = (d?.issues || []).filter(i => i.severity === 'ERROR').map(i => i.message).join('; ') || (d?.status || 'no status');
  throw Object.assign(new Error(`${what}: Amazon refused. ${why}`.slice(0, 600)), { refused: true });
}
// preview: Amazon checks it and saves nothing.
async function putFbmListing(sellerId, sku, { asin, productType, price, qty, templateId }, preview) {
  onlyFbm(sku);
  if (!(price > 0) || !(Number.isInteger(qty) && qty >= 0) || !templateId || !productType) throw new Error('FBM listing: price, quantity, template or product type missing');
  const mk = { marketplace_id: MARKETPLACE_ID };
  const body = { productType, requirements: 'LISTING_OFFER_ONLY', attributes: {
    condition_type: [{ value: 'new_new', ...mk }], merchant_suggested_asin: [{ value: asin, ...mk }],
    purchasable_offer: [{ currency: 'USD', audience: 'ALL', ...mk, our_price: [{ schedule: [{ value_with_tax: price }] }] }],
    fulfillment_availability: [{ fulfillment_channel_code: 'DEFAULT', quantity: qty }],
    merchant_shipping_group: [{ value: templateId, ...mk }] } };
  let r;
  try { r = await spRetry(() => http.put(itemUrl(sellerId, sku), body, { params: { marketplaceIds: MARKETPLACE_ID, ...(preview ? { mode: 'VALIDATION_PREVIEW' } : {}) }, headers: { 'Content-Type': 'application/json' } })); }
  catch (e) { throw fbmErr('FBM listing ' + sku, e); }
  return accepted('FBM listing ' + sku, r.data);
}
async function setFbmQuantity(sellerId, sku, productType, qty) {
  onlyFbm(sku);
  if (!(Number.isInteger(qty) && qty >= 0)) throw new Error(`refusing to send quantity "${qty}" for ${sku}`);
  let r;
  try { r = await spRetry(() => http.patch(itemUrl(sellerId, sku), { productType, patches: [{ op: 'replace', path: '/attributes/fulfillment_availability', value: [{ fulfillment_channel_code: 'DEFAULT', quantity: qty }] }] },
    { params: { marketplaceIds: MARKETPLACE_ID }, headers: { 'Content-Type': 'application/json' } })); }
  catch (e) { throw fbmErr('FBM quantity ' + sku, e); }
  return accepted('FBM quantity ' + sku, r.data);
}
async function setFbmPrice(sellerId, sku, productType, price) { onlyFbm(sku); return setListingPrice(sellerId, sku, price, productType); }
async function deleteFbmListing(sellerId, sku) {
  onlyFbm(sku);
  let r;
  try { r = await spRetry(() => http.delete(itemUrl(sellerId, sku), { params: { marketplaceIds: MARKETPLACE_ID } })); }
  catch (e) { if (e.response?.status === 404) return null; throw fbmErr('removing ' + sku, e); }
  return accepted('removing ' + sku, r.data);
}
// { found:false } or what Amazon shows for it now.
async function getFbmListing(sellerId, sku) {
  let r;
  try { r = await spRetry(() => http.get(itemUrl(sellerId, sku), { params: { marketplaceIds: MARKETPLACE_ID, includedData: 'summaries,attributes,issues,fulfillmentAvailability' } })); }
  catch (e) { if (e.response?.status === 404) return { found: false }; throw fbmErr('reading ' + sku, e); }
  const d = r.data || {}, s = (d.summaries || [])[0] || {}, fa = (d.fulfillmentAvailability || []).find(x => x.fulfillmentChannelCode === 'DEFAULT');
  const po = (d.attributes?.purchasable_offer || []).find(x => !x.audience || x.audience === 'ALL'), price = parseFloat(po?.our_price?.[0]?.schedule?.[0]?.value_with_tax);
  return { found: true, asin: s.asin || null, productType: s.productType || null, buyable: (s.status || []).includes('BUYABLE'),
    qty: fa && fa.quantity != null ? fa.quantity : null, price: Number.isFinite(price) ? price : null, issues: (d.issues || []).filter(i => i.severity === 'ERROR').map(i => i.message).filter(Boolean) };
}
// Our own listings of one ASIN that we ship ourselves: [{ sku, qty }].
async function findOwnFbm(sellerId, asin) {
  let r;
  try { r = await spRetry(() => http.get(`${SP_API_BASE}/listings/2021-08-01/items/${encodeURIComponent(sellerId)}`, { params: { marketplaceIds: MARKETPLACE_ID, identifiers: asin, identifiersType: 'ASIN', includedData: 'summaries,fulfillmentAvailability', pageSize: 20 } })); }
  catch (e) { throw fbmErr('looking for other FBM listings of ' + asin, e); }
  if (!Array.isArray(r.data?.items)) throw new Error('looking for other FBM listings: Amazon sent no list');
  return r.data.items.map(i => ({ sku: i.sku, fa: (i.fulfillmentAvailability || []).find(x => x.fulfillmentChannelCode === 'DEFAULT') })).filter(x => x.fa).map(x => ({ sku: x.sku, qty: x.fa.quantity || 0 }));
}
// The product type's rules for THIS seller: the shipping templates are in it by name and id.
async function getOfferSchema(sellerId, productType) {
  let r;
  try { r = await spRetry(() => http.get(`${SP_API_BASE}/definitions/2020-09-01/productTypes/${encodeURIComponent(productType)}`, { params: { sellerId, marketplaceIds: MARKETPLACE_ID, requirements: 'LISTING_OFFER_ONLY', locale: 'en_US' } })); }
  catch (e) { throw fbmErr('reading shipping templates', e); }
  const url = r.data?.schema?.link?.resource;
  if (!url) throw new Error('reading shipping templates: Amazon sent no schema');
  return (await http.get(url)).data;
}

module.exports = { putFbmListing, setFbmQuantity, setFbmPrice, deleteFbmListing, getFbmListing, findOwnFbm, getOfferSchema, getFbmOrders, credentialsId, getStore, previewFbmListing, canReadFbmOrders, searchCatalogByCode, searchCatalogByKeywords, getOfferSellers, getListingPrice, setListingPrice, ownsBuyBox, getOrderRecords, getReturnRecords, getReimbursementBodies, getSnapshotReport, getFinancialEvents, getInboundPipeline, getInboundFees, listSettlementReports, downloadReportDocument, getHazmatStatus, getReceivedShipments, getShipmentReceivedItems, getFbaInventory, getSalesVelocity, getRestockReport, getMyPrices, getCatalogImages, getCatalogItems, getItemDimensions, getLiveOffers, findInboundShipment, getShipmentStatuses, getShipmentsInfo, inbound };
