// Compares two checkouts on identical data: every reply, table, index and constraint.
// For moving code without changing what it does. Wipes elevate_a_test and elevate_b_test.
//   PG=postgres://user:pw@host:5432 node scripts/compare/api.js <old checkout>
const ROOT = require('node:path').join(__dirname, '..', '..'), PG = process.env.PG || 'postgres://postgres:pg@localhost:5432';
const { start, P } = require('../../test/routes/_app');
const contract = require('../../test/fixtures/route-contract.json').map(l => { const [m, p, g] = l.split(' '); return { m, p, g }; });
const strip = s => String(s).replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d(:?\d\d)?)?/g, '<ts>').replace(/"(uptimeMs|mem\w*|rss|heap\w*|startedAt|finishedAt|at|ms|now|ts|took|dbMs|bytes|age\w*|\w*Ms|exp)":-?[\d.]+/g, '"$1":0').replace(/\b1[78]\d{11}\b/g, '<ms>').replace(/ot_[\w-]+/g,'<key>').replace(/"challenge":"[^"]+"/g,'"challenge":""').replace(/PAGE_BUILD = '[^']*'/,'').replace(/(app|elevate)?[a-z]*lines-\d+|mod-\d+/g,'<build>').replace(/localhost:\d+|127\.0\.0\.1:\d+/g,'<host>').replace(/"rev":"[^"]+"/g,'"rev":""').replace(/"token":"[^"]+"/g,'"token":""').replace(/elevate_(a|b)_test/g,'db').replace(/Answered in \d+ ms · [\d.]+ MB/g,'');
const SKIPGET = new Set(['/api/backup/download']);
async function run(dir, db) {
  const app = await start({ dir, db: PG + '/' + db }); const out = [];
  const rec = async (m, p, body, who = 'owner', idem) => { const r = await app.call(m, p, { body, who, idem }); out.push([`${m} ${p} ${body ? JSON.stringify(body).slice(0, 200) : ''} [${who}]`, r.status, strip(r.text), ['content-type','cache-control','x-idem-replay','service-worker-allowed'].map(h=>r.headers.get(h)).join('|')]); return r; };
  const gets = async (ids) => { for (const r of contract.filter(r => r.m === 'GET' && !SKIPGET.has(r.p))) { if (r.p === '/' ) { continue; } const paths = /:/.test(r.p) ? ids.map(i => r.p.replace(/:[A-Za-z]+/g, i)) : [r.p]; for (const p of paths) await rec('GET', p); } };
  const post = (p, b, who, idem) => rec('POST', p, b, who, idem);
  await gets(['1', P.shampoo, P.duo, '261600001', '850000000011', 'A-1', 'X00TEST002', 'SKU-SP']);
  // workflow
  await post('/api/receive', { asin: P.shampoo, qty: 24 }, 'staff', 'k1'); await post('/api/receive', { asin: P.shampoo, qty: 24 }, 'staff', 'k1');
  await post('/api/receive', { asin: P.shampoo, qty: 999999999 }, 'staff');
  await post('/api/invoices/add', { text: '12/2/26  Beauty Systems Group\nFOR ORDER NUMBER: 261642335\nITEM  DESCRIPTION  ORDERED  PRICE  SHIPPED  EXTENDED\n570001 TEST BRAND SHAMPOO 33.8OZ 6 12.50 6 75.00 N\n570004 TEST BRAND SPRAY 10OZ 4 7.10 4 28.40 N' });
  await post('/api/invoices/add-multi', { text: '12/3/26  Beauty Systems Group\nFOR ORDER NUMBER: 261642336\nITEM  DESCRIPTION  ORDERED  PRICE  SHIPPED  EXTENDED\n570002 TEST BRAND COND 33.8OZ 6 13.25 6 79.50 N' });
  await post('/api/invoices/261600001/scan', { code: '850000000011', qty: 20 }); await post('/api/invoices/261600001/scan', { code: '850000000028', qty: 24 });
  await post('/api/invoices/261642335/receive-all', {}); await post('/api/invoices/261642335/complete', {}); await post('/api/invoices/261642335/complete', {});
  await post('/api/invoices/261600001/complete', {}); await post('/api/invoices/261600001/complete', { hold: true });
  await post('/api/invoices/261600001/receive-late', { cosmo_num: '570001', qty: 2 }); await post('/api/invoices/261600001/receive-late', { asin: P.shampoo, qty: 2, cosmo: '570001' });
  await post('/api/pending-prep/add', { asin: P.duo, qty: 40 }); await post('/api/pending-prep/add', { asin: P.spray, qty: 250 }); await post('/api/pending-prep/add', { asin: P.spray, qty: 30 }); await post('/api/pending-prep/add', { asin: P.pack, qty: 10 }); await post('/api/pending-prep/add', { asin: P.cond, qty: 20, staged: true, next: true });
  for (const id of [1, 2, 3]) { await post('/api/pending-prep/claim', { id, employee: 'Alex', name: 'Alex', worker: 'Alex' }); await post('/api/pending-prep/crew/join', { id, employee: 'Sam', name: 'Sam' }); await post('/api/pending-prep/in-plan', { id, inPlan: true }); }
  await post('/api/pending-prep/complete', { id: 1, qty: 40, worker: 'Alex' }); await post('/api/pending-prep/complete', { id: 2 }); await post('/api/pending-prep/set', { id: 3, qty: 5 });
  await post('/api/pending-prep/next/release', {}); await post('/api/prep/scan', { code: '850000000028', qty: 5 }); await post('/api/prep/scan', { code: 'X00TEST003', qty: 3 }); await post('/api/prep/in-plan', { asins: [P.duo, P.cond], inPlan: true });
  await post('/api/undo/1', {}); await post('/api/undo/2', {}); await post('/api/undo/2', {});
  await post('/api/ship', { asin: P.shampoo, qty: 6 }); await post('/api/bulk-ship', { shipmentId: 'FBATEST00001', shipmentName: 'Test', items: [{ asin: P.duo, qty: 10 }, { asin: P.cond, qty: 2 }] }); await post('/api/bulk-ship', { shipment_id: 'FBATEST00002', shipment_name: 'Test2', items: [{ asin: P.duo, qty: 4 }] });
  await post('/api/pack/start', { shipmentId: 'FBATEST00009', sid: 'FBATEST00009' }); await post('/api/pack/confirm', { sid: 'FBATEST00009', shipmentId: 'FBATEST00009' }); await post('/api/pack/boxes', { sid: 'FBATEST00009', code: 'X00TEST003', qty: 6, boxes: 2, count: 2, perBox: 6 });
  await post('/api/inbound/plans', { items: [{ asin: P.duo, qty: 5 }], mode: 'ltl', name: 'P' }); await post('/api/inbound/setup', {});
  await post('/api/onhand/adjust', { asin: P.spray, delta: -3, seen: 0 }); await post('/api/count/apply', { location: 'A-1', by: 'Alex', lines: [{ asin: P.cond, counted: 170 }] }); await post('/api/location', { asin: P.shampoo, location: 'A-1' });
  await post('/api/shipments/cancel', { shipmentId: 'FBATEST00001' }); await post('/api/shipments/replace-id', { from: 'FBATEST00002', to: 'FBATEST00003', oldId: 'FBATEST00002', newId: 'FBATEST00003' }); await post('/api/receive-shipment', { shipmentId: 'FBATEST00003', shipment_id: 'FBATEST00003' });
  await post('/api/shipment-costs/set', { shipmentId: 'FBATEST00003', shipment_id: 'FBATEST00003', kind: 'freight', amount: 120 });
  await post('/api/other-shipments', { shipmentId: 'FBAOTHER0001' }); await post('/api/products/variant', { asin: P.extra, variant: 'Lavender' }); await post('/api/add-product', { asin: 'B0TESTNEW1', name: 'New One, 8 oz', sku: 'NEW1' });
  await post('/api/employees', { display_name: 'Pat', homebase_name: 'Pat T', wage: 20 }); await post('/api/packs', { single: P.extra, pack: 'B0TESTPK03', n: 3, name: 'Gel 3 pack' }); await post('/api/kits', { kit: 'B0TESTKIT1', components: [{ asin: P.extra, qty: 1 }, { asin: P.spray, qty: 1 }], items: [{ asin: P.extra, qty: 1 }, { asin: P.spray, qty: 1 }], name: 'Kit' });
  await post('/api/set-cost', { asin: P.extra, cost: 5.55 }); await post('/api/costs/recompute', {}); await post('/api/hazmat/set', { asin: P.spray, hazmat: true }); await post('/api/capacity/limit', { type: 'standard', cuft: 500 }); await post('/api/capacity/size', { asin: P.spray, cuft: .1 });
  // every POST/DELETE route with generic bodies (validation paths and more)
  const g = { asin: P.shampoo, qty: 1, id: 4, code: '850000000011', shipmentId: 'FBATEST00003', sid: 'FBATEST00009', order: '261642336', cosmo: '570001', cosmo_num: '570001', name: 'x', value: 1, amount: 1, enabled: false };
  const AVOID = /owner-device\/remember|owner-passkey\/login|sales\/history|market-data|mfn|auto\/run|backup\/email|amazon-sync|\/start$|test-alert|alerts\/test|email/;
  for (const r of contract.filter(r => r.m !== 'GET' && !AVOID.test(r.p))) { const p = i => r.p.replace(/:[A-Za-z]+/g, i); await rec(r.m, p('zz'), {}); if(/fbm/.test(r.p)) await new Promise(r=>setTimeout(r,300)); await rec(r.m, p(/invoices/.test(r.p) ? '261642336' : /products/.test(r.p) ? P.spray : '1'), g); await rec(r.m, p('1'), {}, 'none'); }
  await new Promise(r => setTimeout(r, 1500));
  await gets(['1', '2', P.shampoo, P.duo, '261600001', '261642336', 'FBATEST00003', 'FBATEST00009']);
  const root = await app.get('/', {who:'none'}); out.push(['GET / length', root.status, String(process.env.ROOTLEN?'':'')]);
  const tabs = (await app.pool.query("SELECT table_name t FROM information_schema.tables WHERE table_schema='public' ORDER BY 1")).rows.map(r => r.t);
  for (const t of tabs) { if (t === 'inv_owner_devices' || t==='inv_schema_migrations') continue; const rows = (await app.pool.query(`SELECT to_jsonb(x)::text j FROM ${t} x`)).rows.map(r => strip(r.j)).sort(); out.push(['TABLE ' + t, rows.length, rows.join('\n')]); }
  const sch = (await app.pool.query(`SELECT table_name||'.'||column_name||' '||data_type||' '||is_nullable||' '||coalesce(column_default,'') x FROM information_schema.columns WHERE table_schema='public' AND table_name<>'inv_schema_migrations' ORDER BY 1`)).rows.map(r => r.x).join('\n');
  const idx = (await app.pool.query(`SELECT indexdef x FROM pg_indexes WHERE schemaname='public' AND tablename<>'inv_schema_migrations' ORDER BY 1`)).rows.map(r => r.x).join('\n');
  out.push(['SCHEMA', 0, sch], ['INDEXES', 0, idx], ['CONSTRAINTS',0,(await app.pool.query(`SELECT conrelid::regclass||' '||conname||' '||pg_get_constraintdef(oid) x FROM pg_constraint WHERE connamespace='public'::regnamespace AND conrelid::regclass::text<>'inv_schema_migrations' ORDER BY 1`)).rows.map(r=>r.x).join('\n')],['TRIGGERS',0,(await app.pool.query(`SELECT pg_get_triggerdef(oid) x FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1`)).rows.map(r=>r.x).join('\n')]);
  const log = app.log(); await app.stop(); return { out, log };
}
(async () => {
  const [a, b] = [await run(process.argv[2], 'elevate_a_test'), await run(ROOT, 'elevate_b_test')];
  let d = 0; const n = Math.max(a.out.length, b.out.length);
  for (let i = 0; i < n; i++) if (JSON.stringify(a.out[i]) !== JSON.stringify(b.out[i])) { d++; if (d <= 12) { const x = a.out[i] || [], y = b.out[i] || []; let k = 0; const X = String(x[2]), Y = String(y[2]); while (k < X.length && X[k] === Y[k]) k++; console.log('DIFF', x[0], '|', y[0], x[1], y[1], x[3], y[3], '\n  A:', X.slice(Math.max(0, k - 60), k + 160), '\n  B:', Y.slice(Math.max(0, k - 60), k + 160)); } }
  const st = {}; for (const o of a.out) if(/^(GET|POST|DELETE|PUT)/.test(o[0])) st[o[1]] = (st[o[1]] || 0) + 1;
  console.log(`compared ${n} results, ${d} different; statuses`, st);
  const refs = b.log.split('\n').filter(l => /is not defined|ReferenceError|TypeError|before initialization|is not a function/.test(l)); const refsA = a.log.split('\n').filter(l => /is not defined|ReferenceError|TypeError|before initialization|is not a function/.test(l)); console.log('ref errors base/new', refsA.length, refs.length, refs.slice(0, 5));
  if (process.env.SHOW500) console.log(a.out.filter(o => o[1] >= 500).map(o => o[0].slice(0,120) + ' → ' + String(o[2]).slice(0, 120)).join('\n'));
  process.exit(d ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
