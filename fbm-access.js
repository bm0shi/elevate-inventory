// FBM access check: which Amazon account the app is connected to, whether it may create FBM listings, and the account lock.
//
// Owner 12/23, before the FBM feature: show the account so he can see it is
// Paul Mitchell's, and refuse FBM on any other. It only reads, plus one test
// listing in Amazon's VALIDATION_PREVIEW mode (checked, never saved; quantity
// 0 as a second guard). No listing, price or stock changes here.
// Rules in lib/fbm-access.js; screen: screens/fbm.js. Anything that later
// writes FBM listings or quantities must call requireAccount() first.
const A = require('./lib/fbm-access');

module.exports = (app, { pool, ownerAuth, spapi, ourSellerId }) => {
  const getCache = async (key) => { const r = await pool.query('SELECT data FROM inv_cache WHERE cache_key=$1', [key]); return r.rows.length ? r.rows[0].data : null; };
  const putCache = (key, data) => pool.query('INSERT INTO inv_cache(cache_key, data, updated_at) VALUES($1,$2,now()) ON CONFLICT (cache_key) DO UPDATE SET data=$2, updated_at=now()', [key, JSON.stringify(data)]);
  const fpNow = () => { try { return spapi.credentialsId(); } catch (e) { return null; } };
  // Same order as the repricer.
  const sellerId = async () => { const e = process.env; return (e.SELLER_ID || e.AMAZON_SELLER_ID_FM || e.AMAZON_SELLER_ID || '').trim() || await ourSellerId(); };

  async function check() {
    const fp = fpNow();
    if (!fp) throw new Error('The app has no complete Amazon login (AMAZON_CLIENT_ID / SECRET / REFRESH_TOKEN in Railway).');
    const out = { at: new Date().toISOString(), fp, sellerId: await sellerId() || null, storeName: null, verified: false, product: null, steps: [] };
    const step = (key, title, r) => out.steps.push({ key, title, state: r.state, text: r.text });

    try {
      const s = await spapi.getStore();
      out.storeName = s.storeName;
      step('store', 'Store name', s.storeName ? { state: 'ok', text: s.storeName } : { state: 'warn', text: 'Amazon did not give a store name for the US marketplace.' });
    } catch (e) {
      const j = A.judgeError(e, 'reading the store name');
      step('store', 'Store name', { state: 'warn', text: j.text + ' Not needed for FBM: use the seller ID.' });
    }

    // Reading one of our own listings under this seller id proves the login belongs to it.
    let item = null;
    if (!out.sellerId) step('account', 'Seller ID', { state: 'no', text: 'Not known yet. Set SELLER_ID in Railway (Seller Central → Settings → Account Info → Merchant Token).' });
    else {
      const inv = ((await getCache('fba_inventory')) || []).filter(x => x.sku && x.asin).sort((a, b) => (b.fba_fulfillable || 0) - (a.fba_fulfillable || 0)).slice(0, 5);
      let r = { state: 'unknown', text: inv.length ? 'None of the products tried is a listing of this account.' : 'No FBA stock list yet. Run Sync with Amazon on On Hand, then try again.' };
      for (const x of inv) {
        try {
          const l = await spapi.getListingPrice(out.sellerId, x.sku);
          if (!l.found) continue;
          out.verified = true;
          r = { state: 'ok', text: `${out.sellerId}, confirmed by reading one of its own listings.` };
          if (l.price > 0) { item = { asin: l.asin || x.asin, price: l.price, name: x.name || null }; break; }
        } catch (e) { r = A.judgeError(e.cause || e, `reading listings of ${out.sellerId}`); if (r.state === 'no') break; }
      }
      step('account', 'Seller ID', r);
    }

    if (!item) step('create', 'Create FBM listings', { state: 'unknown', text: 'Not tested: no listing of ours could be read to test with.' });
    else {
      out.product = item;
      try { step('create', 'Create FBM listings', A.judgePreview(await spapi.previewFbmListing(out.sellerId, item.asin, item.price))); }
      catch (e) { step('create', 'Create FBM listings', A.judgeError(e, 'creating listings')); }
    }

    try { await spapi.canReadFbmOrders(); step('orders', 'Read FBM orders', { state: 'ok', text: 'The app can read FBM orders as they come in.' }); }
    catch (e) { step('orders', 'Read FBM orders', A.judgeError(e, 'reading orders')); }

    await putCache('fbm_access', out);
    const acc = await getCache('fbm_account'), next = A.accountAfterCheck(acc, out);
    if (acc && JSON.stringify(next) !== JSON.stringify(acc)) await putCache('fbm_account', next);
    return out;
  }

  async function view() {
    const [last, account] = [await getCache('fbm_access'), await getCache('fbm_account')];
    const fp = fpNow(), lock = A.lockState(account, last, fp);
    const show = last && { ...last, current: last.fp === fp };
    if (show) delete show.fp;
    return { ok: true, check: show || null, lock, account: account ? { sellerId: account.sellerId, storeName: account.storeName, confirmedAt: account.confirmedAt } : null };
  }

  let running = null;   // one at a time: a second tap waits for the first
  app.get('/api/fbm-access', ownerAuth, async (req, res) => res.json(await view()));
  app.post('/api/fbm-access/check', ownerAuth, async (req, res) => {
    running = running || check().finally(() => { running = null; });
    await running;
    res.json(await view());
  });
  app.post('/api/fbm-access/confirm', ownerAuth, async (req, res) => {
    const id = String((req.body || {}).sellerId || '').trim();
    const last = await getCache('fbm_access');
    if (!last || !last.verified || last.fp !== fpNow()) return res.status(400).json({ ok: false, error: 'Run the check first: the account has to be verified with Amazon.' });
    if (id !== last.sellerId) return res.status(400).json({ ok: false, error: 'That is not the account the app is connected to now. Run the check again.' });
    await putCache('fbm_account', { sellerId: last.sellerId, storeName: last.storeName, fp: last.fp, confirmedAt: new Date().toISOString() });
    res.json(await view());
  });

  // The gate for every FBM write: the confirmed seller id, or an error.
  async function requireAccount() {
    const account = await getCache('fbm_account');
    const lock = A.lockState(account, await getCache('fbm_access'), fpNow());
    if (lock.state !== 'locked') throw new Error(lock.text);
    return account.sellerId;
  }
  return { requireAccount };
};
