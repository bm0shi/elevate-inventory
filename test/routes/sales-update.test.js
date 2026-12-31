// Update today against a fake Amazon: refunds are read while the orders report
// is being built, and the job isn't over until both halves are.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { start, skip } = require('./_app');
let app, amz, log, readyAfter = 3000, failOrders = false, finPages = 2;
const wait = ms => new Promise(r => setTimeout(r, ms));

test.before(async () => {
  if (skip) return;
  let made = 0;
  amz = http.createServer((q, s) => {
    const send = (o, c = 200) => { s.writeHead(c, { 'Content-Type': 'application/json' }); s.end(typeof o === 'string' ? o : JSON.stringify(o)); };
    const p = q.url; q.resume();
    if (p.includes('/token')) return send({ access_token: 't', expires_in: 3600 });
    if (q.method === 'POST' && p.endsWith('/reports')) { made = Date.now(); log.push('report asked'); return failOrders ? send({ errors: [{ message: 'no' }] }, 400) : send({ reportId: 'R1' }); }
    if (p.includes('/reports/R1')) { const done = Date.now() - made >= readyAfter; if (done) log.push('report ready'); return send({ processingStatus: done ? 'DONE' : 'IN_PROGRESS', reportDocumentId: 'D1' }); }
    if (p.includes('/documents/D1')) return send({ url: `http://127.0.0.1:${amz.address().port}/file` });
    if (p === '/file') {
      const t = new Date(Date.now() - 6e5).toISOString();
      return send(['amazon-order-id\tpurchase-date\torder-status\tsku\tasin\tquantity\titem-price', `111-1\t${t}\tShipped\tSKU-SH\tB0TEST0001\t2\t68.00`].join('\n'));
    }
    if (p.includes('/financialEvents')) {
      const n = +(/NextToken=(\d+)/.exec(p) || [0, 1])[1]; log.push('money page ' + n);
      const RefundEventList = n === 1 ? [{ AmazonOrderId: '111-0', PostedDate: new Date(Date.now() - 6e5).toISOString(), ShipmentItemAdjustmentList: [{ SellerSKU: 'SKU-SH', QuantityShipped: 1, ItemChargeAdjustmentList: [{ ChargeType: 'Principal', ChargeAmount: { CurrencyAmount: -34 } }] }] }] : [];
      return send({ payload: { FinancialEvents: { RefundEventList }, NextToken: n < finPages ? String(n + 1) : undefined } });
    }
    send({}, 404);
  });
  await new Promise(r => amz.listen(0, '127.0.0.1', r));
  const port = amz.address().port;
  app = await start({ env: { SPAPI_BASE_URL: `http://127.0.0.1:${port}`, LWA_TOKEN_URL: `http://localhost:${port}/token`, AMAZON_CLIENT_ID: 'c', AMAZON_CLIENT_SECRET: 's', AMAZON_REFRESH_TOKEN: 'r' } });
});
test.after(async () => { if (app) await app.stop(); if (amz) amz.close(); });
async function update() {
  log = [];
  assert.ok((await app.post('/api/sales/history', { mode: 'today' }, { who: 'owner' })).body.ok);
  const seen = [];
  for (let i = 0; i < 150; i++) { const j = (await app.get('/api/sales/history/status', { who: 'owner' })).body; if (!j.running) return { j, seen }; seen.push(j); await wait(200); }
  throw new Error('never finished');
}
test('refunds are read while the orders report is built, and both are saved', { skip }, async () => {
  const { j, seen } = await update();
  assert.ok(j.done && !j.note && !j.refundsNote, JSON.stringify(j));
  assert.ok(log.indexOf('money page 2') < log.indexOf('report ready'), log.join(', '));
  assert.ok(seen.some(x => x.step === 1 && (x.ready || []).includes('Refunds & fees')), 'the bar is told the refunds are done');
  assert.strictEqual(+(await app.pool.query('SELECT SUM(refunds) AS n FROM inv_fin_daily')).rows[0].n, -34);   // refunds are stored negative
  assert.strictEqual(j.orders, 1);
});
test('a refused orders report ends the update only once the refunds are finished', { skip }, async () => {
  failOrders = true; finPages = 3;
  const { j } = await update();
  assert.ok(j.error);
  assert.ok(log.includes('money page 3'), 'it ended while refunds were still being read: ' + log.join(', '));
});
// Owner 12/31: every hour by itself. Here "an hour" is 6 seconds.
test('it runs by itself, waits after a good one, and a failed one keeps the last numbers', { skip }, async () => {
  failOrders = false; finPages = 1; readyAfter = 0;
  await app.stop();
  const port = amz.address().port; log = [];
  app = await start({ env: { SPAPI_BASE_URL: `http://127.0.0.1:${port}`, LWA_TOKEN_URL: `http://localhost:${port}/token`, AMAZON_CLIENT_ID: 'c', AMAZON_CLIENT_SECRET: 's', AMAZON_REFRESH_TOKEN: 'r', SALES_EVERY_MIN: '0.1' } });
  const today = async () => ((await app.pool.query("SELECT data FROM inv_cache WHERE cache_key='sales_today'")).rows[0] || {}).data;
  const asked = () => log.filter(x => x === 'report asked').length;
  let t = null; for (let i = 0; i < 100 && !(t = await today()); i++) await wait(200);
  assert.ok(t && t.todayHourly.concat(t.ydayHourly).some(v => v > 0), 'no one pressed the button');
  assert.strictEqual(asked(), 1);
  failOrders = true;
  for (let i = 0; i < 120 && asked() < 2; i++) await wait(200);
  assert.ok(asked() >= 2, 'it tried again'); await wait(500);
  assert.deepStrictEqual(await today(), t, 'the last good numbers stay');
});
