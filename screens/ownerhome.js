// Owner menu and Home (Admin → "Try the new menu"): five sections, a sidebar on desktop, a bar at the bottom on a phone, and Home.
//
// Owner 12/31, picked from a mockup: every Admin page opened under the full
// 35-button menu, so the P&L started below the first screen. Per device
// (localStorage ownerMenu='new'), OFF until he turns it on, and "Use the old
// menu" is always one tap away. Home lives INSIDE Admin ("so employees don't
// land on it every morning"): nothing here loads or shows until Admin is
// unlocked, and the app still opens on Pending Prep.
//
// Navigation and reading only: nothing here moves stock or money. Every figure
// is worked out by the screen it belongs to, never again here: sales by
// Dash2.sales, the low sellers by Dash2.lowTop, profit by /api/finance/pnl,
// Safe to draw by /api/finance/cash, the list by the Needs attention strip.
(function () {
  'use strict';
  const E = s => esc(String(s == null ? '' : s));
  const usd = v => (v < 0 ? '−$' : '$') + Math.abs(Math.round(v)).toLocaleString('en-US');
  const $ = id => document.getElementById(id);
  const ico = d => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + d + '"/></svg>';
  const GO = ico('M9 6l6 6-6 6'), BACK = ico('M15 18l-6-6 6-6');
  // Where each page sits. A page missing here still shows, under Checks
  // (sections() adds it), so a new screen can't be lost.
  const SECTIONS = [
    ['Home', 'M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z', ['dashboard']],
    ['Money', 'M4 7h15a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h12M16 13h.01', ['fpnl', 'fprod', 'fcash', 'labor', 'claims', 'stuck', 'fsrc']],
    ['Inventory', 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9', ['fbainv', 'value', 'transit', 'shipments', 'fbm', 'itemlocs', 'velocity', 'bundles']],
    ['Planning', 'M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM8 3v4M16 3v4M4 10h16M9 15l2 2 4-4', ['weeklyplan', 'orderwatch', 'orders', 'sendnext', 'restock', 'toadd', 'brands', 'pricecheck', 'smartscout', 'ssorders', 'market', 'reprice', 'proofinv']],
    ['Checks', 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12l2 2 4-4', ['status', 'shortages', 'audit', 'maphealth', 'history', 'count', 'hzstore']],
  ];
  // Shorter or plainer than the old button, where the old one needed its group to make sense.
  const NAMES = { dashboard: 'Full dashboard', orders: 'Suggested Orders' };

  const CSS = `
  html.onav header,html.onav .tabs,html.onav #attBar,html.onav #adminContent>.subtabs,html.onav #freshnessBar{display:none!important}
  #onTop,#onBar,#onSide{display:none;font-family:var(--k-font,inherit);color:var(--k-ink,#0b1f24)}
  #onTop button,#onBar button,#onSide button,.on button{all:unset;box-sizing:border-box;cursor:pointer;-webkit-tap-highlight-color:transparent}
  #onTop button:focus-visible,#onBar button:focus-visible,#onSide button:focus-visible,.on button:focus-visible{outline:2px solid var(--k-brand,#0d4450);outline-offset:2px}
  #onTop svg,#onBar svg,#onSide svg,.on button svg{flex:none;width:22px;height:22px}
  html.onav #onTop{display:flex;align-items:center;justify-content:space-between;padding:10px 8px 0}
  #onTop .bk{display:flex;align-items:center;gap:6px;min-height:44px;padding:0 12px 0 6px;font-size:16px;font-weight:700;color:var(--k-ink2,#45545f)}
  #onTop .ic{display:flex}#onTop .ic button{width:44px;height:44px;display:grid;place-items:center}
  html.onav #onBar{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));position:fixed;left:0;right:0;bottom:0;z-index:500;background:var(--b-card,#fff);border-top:1px solid var(--k-line,#e3e9ee);padding:6px 4px calc(6px + env(safe-area-inset-bottom,0px))}
  #onBar button{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;min-height:52px;font-size:12px;font-weight:650;color:var(--k-muted,#5a6773)}
  #onBar button svg{width:24px;height:24px}
  #onBar button[aria-current=page]{color:var(--b-teal,#0d4450);font-weight:800}
  html.onav #mainApp{padding-bottom:calc(78px + env(safe-area-inset-bottom,0px))}
  html.onav #errStack{bottom:calc(84px + env(safe-area-inset-bottom,0px))}
  html.onav .toast{bottom:calc(88px + env(safe-area-inset-bottom,0px))!important}
  html.onav body.hasErr .toast{bottom:calc(92px + var(--errH,0px))!important}
  #onSide .sec{display:flex;align-items:center;gap:12px;width:100%;min-height:44px;padding:0 12px;border-radius:14px;font-size:16px;font-weight:700}
  #onSide .sec:hover{background:var(--b-chip,#f1f5f7)}
  #onSide .sec.on{background:var(--b-tt,#dff0f2);color:var(--b-teal,#0d4450)}
  #onSide .pgs{display:flex;flex-direction:column;padding:2px 0 8px 40px}
  #onSide .pgs button{min-height:34px;display:flex;align-items:center;padding:0 10px;border-radius:10px;font-size:14.5px;font-weight:600;color:var(--k-ink2,#45545f)}
  #onSide .pgs button:hover{background:var(--b-chip,#f1f5f7)}
  #onSide .pgs button[aria-current=page]{color:var(--b-teal,#0d4450);font-weight:800;background:var(--b-tt,#dff0f2)}
  #onSide .brand{display:flex;align-items:center;gap:10px;padding:0 10px 14px;font-size:18px;font-weight:850;letter-spacing:-.3px}
  #onSide .brand i{width:32px;height:32px;border-radius:10px;background:#ff9900;color:#131921;display:grid;place-items:center;font-style:normal;font-weight:900}
  #onSide .foot{margin-top:auto;padding-top:14px}
  #onSide .foot button{display:flex;align-items:center;gap:12px;width:100%;min-height:40px;padding:0 12px;font-size:15px;font-weight:650;color:var(--k-ink2,#45545f);border-radius:12px}
  #onSide .foot button:hover{background:var(--b-chip,#f1f5f7)}
  @media (min-width:1000px){
    html.onav #onTop,html.onav #onBar{display:none}
    html.onav #onSide{display:flex;flex-direction:column;gap:3px;position:fixed;left:0;top:0;bottom:0;width:240px;box-sizing:border-box;overflow-y:auto;z-index:500;background:var(--b-card,#fff);border-right:1px solid var(--k-line,#e3e9ee);padding:20px 14px}
    html.onav #mainApp{padding-left:240px;padding-bottom:0}
    html.onav .d2,html.onav .d2.collapsed{grid-template-columns:minmax(0,1fr)}html.onav .d2-side{display:none}   /* one sidebar, not two */
    html.onav #errStack,html.onav .toast{left:calc(50% + 120px)}
    html.onav #errStack{bottom:20px}html.onav .toast{bottom:20px!important}html.onav body.hasErr .toast{bottom:calc(28px + var(--errH,0px))!important}
  }
  @media print{#onTop,#onBar,#onSide{display:none!important}html.onav #mainApp{padding:0}}
  .on{display:flex;flex-direction:column;gap:12px;max-width:1240px;margin:0 auto;font-size:16px;color:var(--k-ink,#0b1f24);font-variant-numeric:tabular-nums}
  .on h1{margin:0 4px;font-size:30px;font-weight:850;letter-spacing:-.7px;line-height:1.2}
  .on h2{margin:0;font-size:17px;font-weight:800;letter-spacing:0;color:var(--k-ink,#0b1f24)}
  .on .head{display:flex;align-items:center;justify-content:space-between;gap:12px}
  .on .card{background:var(--b-card,#fff);border-radius:24px;padding:18px 20px;box-shadow:var(--k-shadow,0 1px 2px rgba(16,24,40,.06));min-width:0}
  .on .mut{color:var(--k-ink2,#45545f);font-size:14px;font-weight:550;line-height:1.4}
  .on .upd{min-height:44px;padding:0 18px;border-radius:14px;background:var(--k-brand,#0d4450);color:#fff;font-size:15px;font-weight:750;display:inline-flex;align-items:center}
  .on .upd[disabled]{opacity:.65;cursor:default}
  .on .big{font-size:52px;line-height:1.1;font-weight:850;letter-spacing:-1.6px;margin-top:4px}
  .on .vs{font-size:16px;font-weight:750;margin-top:2px}
  .on .up{color:var(--k-good,#0b7a0b)}.on .dn{color:var(--k-crit,#b42d2d)}
  .on .big.long{font-size:44px}
  .on .key{display:flex;flex-wrap:wrap;gap:4px 18px;margin-top:12px;font-size:14px;font-weight:650;color:var(--k-ink2,#45545f)}
  .on .key span{display:inline-flex;align-items:center;gap:7px}.on .key b{font-weight:800;color:var(--k-ink,#0b1f24)}
  .on .key i{width:18px;height:0;border-top:4px solid var(--b-purple,#6d3fc0);border-radius:2px}.on .key i.pv{border-top:2px dashed var(--k-muted,#5a6773);border-radius:0}
  .on .picks{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:2px;margin-top:14px;padding:3px;border-radius:14px;background:var(--b-chip,#f1f5f7)}
  .on .picks button{min-height:44px;display:grid;place-items:center;border-radius:11px;font-size:14px;font-weight:700;color:var(--k-ink2,#45545f);white-space:nowrap}
  .on .picks button[aria-pressed=true]{background:var(--b-card,#fff);color:var(--b-teal,#0d4450);font-weight:850;box-shadow:0 1px 3px rgba(16,24,40,.18)}
  #onSales{scroll-margin-top:12px}
  .on .tip{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 12px;min-height:26px;margin-top:10px;font-size:15px;font-weight:650;color:var(--k-ink2,#45545f)}
  .on .tip b{font-weight:800;color:var(--k-ink,#0b1f24)}.on .tip .amt{font-size:19px;font-weight:850;color:var(--b-purple,#6d3fc0)}
  .on .chart{margin-top:4px;cursor:pointer;touch-action:pan-y;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent;border-radius:8px}.on .chart svg{display:block}
  .on .nums{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:14px 6px}
  .on .nums button{display:flex;flex-direction:column;justify-content:flex-start;padding:4px 10px;border-radius:12px;min-width:0}
  .on .nums button+button{border-left:1px solid var(--k-line,#e3e9ee);border-radius:0}
  .on .nums .cap{font-size:13.5px;font-weight:650;color:var(--k-ink2,#45545f)}
  .on .nums .v{font-size:22px;font-weight:850;letter-spacing:-.6px;line-height:1.25;margin-top:2px;overflow-wrap:anywhere}
  .on .nums .s{font-size:12.5px;font-weight:600;color:var(--k-ink2,#45545f);line-height:1.35;margin-top:1px}
  .on .row{display:flex;align-items:center;gap:12px;width:100%;min-height:56px;padding:9px 0;border-top:1px solid var(--k-line,#e3e9ee)}
  .on .row:first-of-type{border-top:0}
  .on .row svg{width:18px;height:18px;color:var(--k-muted,#5a6773)}
  .on .row .t{flex:1;min-width:0}.on .row .t b{display:block;font-size:16px;font-weight:750;line-height:1.3}
  .on .row .t span{display:block}
  .on .row .t span *{font-size:inherit!important}
  .on .row .r{flex:none;max-width:48%;font-size:14.5px;font-weight:650;color:var(--k-ink2,#45545f);text-align:right}
  .on .row .r.w{color:var(--k-warn,#8a5800)}.on .row .r.b{color:var(--k-crit,#b42d2d)}
  .on .dot{flex:none;width:11px;height:11px;border-radius:50%;background:#d08a00}.on .dot.bad{background:var(--k-crit,#b42d2d)}
  .on .list{padding:6px 20px}
  .on table{width:100%;border-radius:0;box-shadow:none;border-collapse:collapse;font-size:16px;background:transparent}
  html .on table th,html .on table td{padding:10px 0!important;border:0!important;border-top:1px solid var(--k-line,#e3e9ee)!important;text-align:right;background:transparent!important;font-family:inherit;letter-spacing:0;text-transform:none;position:static}
  html .on table thead th{border-top:0!important;font-size:13.5px;font-weight:650;color:var(--k-ink2,#45545f)!important}
  html .on table tbody th{font-size:16px!important;letter-spacing:0!important}html .on table th:first-child{text-align:left;font-weight:700;color:var(--k-ink,#0b1f24)!important}
  html .on table td b{font-weight:850}
  html .on table,html .on table tr,html .on table th,html .on table td{border-radius:0!important;box-shadow:none!important}
  .on tbody tr{cursor:pointer}.on tbody th button{display:flex;align-items:center;min-height:28px;font-size:16px;font-weight:750;color:var(--b-teal,#0d4450)}
  .on tbody tr.sel th button{font-weight:850;text-decoration:underline;text-decoration-thickness:3px;text-underline-offset:5px}
  .on .lnk{min-height:44px;display:inline-flex;align-items:center;gap:4px;font-size:15px;font-weight:750;color:var(--b-teal,#0d4450)}.on .lnk svg{width:17px;height:17px}
  .on .foot{display:flex;flex-wrap:wrap;gap:4px 20px;padding:0 6px}
  .on .foot .lnk{color:var(--k-ink2,#45545f)}
  @media (max-width:440px){.on .cmp{display:none}}
  @media (min-width:1000px){
    .on{gap:18px}.on .card{padding:22px 26px}.on .big,.on .big.long{font-size:64px;letter-spacing:-2px}.on .list{padding:10px 26px}
    .on .two{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:18px;align-items:start}
    .on .nums{padding:20px 6px}.on .nums button{padding:2px 22px}.on .nums .cap{font-size:15px}.on .nums .v{font-size:32px}.on .nums .s{font-size:14px}
    .on .foot{display:none}
  }
  @media (max-width:999px){.on .two{display:contents}.on .nums{order:1}.on .need{order:2}.on .o3{order:3}}
  `;

  let built = false, at = 'ownerhome', sec = 'Home', openSec = null, data = {}, loadNo = 0, autoAsked = false, poll = null, updText = '', pick = 'today', spot = null;
  const enabled = () => localStorage_get('ownerMenu') === 'new';
  const phone = () => window.innerWidth < 1000;
  const label = sub => { if (NAMES[sub]) return NAMES[sub]; const b = document.querySelector('.subtab[data-sub="' + sub + '"]'); if (!b) return sub; const t = [...b.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' ').replace(/[^\x20-\x7e’&]/g, '').trim(); return t || sub; };
  function sections() {
    const have = [...document.querySelectorAll('.subtab[data-sub]')].map(b => b.dataset.sub), placed = new Set(SECTIONS.flatMap(s => s[2]));
    return SECTIONS.map(s => ({ name: s[0], icon: s[1], pages: s[2].filter(p => have.includes(p)).concat(s[0] === 'Checks' ? have.filter(p => !placed.has(p)) : []) }));
  }
  const secOf = sub => (sections().find(s => s.pages.includes(sub)) || { name: 'Home' }).name;

  function build() {
    if (built) return; built = true;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const app = $('mainApp'), mk = (tag, id, aria) => { const e = document.createElement(tag); e.id = id; if (aria) e.setAttribute('aria-label', aria); return e; };
    const top = mk('div', 'onTop'), bar = mk('nav', 'onBar', 'Admin sections'), side = mk('nav', 'onSide', 'Admin sections');
    app.insertBefore(top, app.firstChild); app.appendChild(bar); app.appendChild(side);
    [top, bar, side, $('ownerHome')].forEach(e => e.addEventListener('click', onClick));
    // left open: pick up the server's hourly sales by itself
    setInterval(() => { const s = data.sales && data.sales.v; if (!s || at !== 'ownerhome' || updText || document.hidden || !document.documentElement.classList.contains('onav')) return; Dash2.newerSales(s.x).then(x => { if (x) load(); }).catch(() => {}); }, 120000);
    let t = null, w = window.innerWidth; window.addEventListener('resize', () => { if (window.innerWidth === w) return; w = window.innerWidth; clearTimeout(t); t = setTimeout(() => { if (at === 'ownerhome') draw(); }, 150); });
  }
  // Shown only while the Admin tab is open and unlocked; the warehouse keeps its own header and tabs.
  function sync() {
    const ok = built && enabled() && $('admin').classList.contains('active') && $('adminContent').style.display !== 'none' && !!OWNER_PW;
    document.documentElement.classList.toggle('onav', ok);
    if (ok) nav();
  }
  const dark = () => !!(window.appIsDark && window.appIsDark());
  function nav() {
    const S = sections(), onPage = at !== 'ownerhome';
    $('onTop').innerHTML = '<button class="bk" data-on="' + (onPage && sec !== 'Home' ? 'sec:' + sec : onPage ? 'sec:Home' : 'warehouse') + '">' + BACK + (onPage ? E(sec) : 'Warehouse') + '</button><span class="ic">'
      + '<button data-on="search" aria-label="Search">' + ico('M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4') + '</button>'
      + (window.setAppDark ? '<button data-on="dark" aria-label="' + (dark() ? 'Light mode' : 'Dark mode') + '">' + ico(dark() ? 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4 12H2M22 12h-2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5' : 'M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z') + '</button>' : '')
      + '<button data-on="lock" aria-label="Lock Admin">' + ico('M7 11h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2zM8 11V8a4 4 0 0 1 8 0v3') + '</button></span>';
    $('onBar').innerHTML = S.map(s => '<button data-on="sec:' + s.name + '" aria-current="' + (s.name === sec ? 'page' : 'false') + '">' + ico(s.icon) + s.name + '</button>').join('');
    const show = openSec || (onPage ? sec : null);
    $('onSide').innerHTML = '<div class="brand"><i>E</i>Elevate</div>' + S.map(s => {
      const home = s.name === 'Home', open = !home && show === s.name;
      return '<button class="sec' + (s.name === sec ? ' on' : '') + '" data-on="' + (home ? 'sec:Home' : 'open:' + s.name) + '"' + (home ? '' : ' aria-expanded="' + open + '"') + '>' + ico(s.icon) + s.name + '</button>'
        + (open ? '<div class="pgs">' + s.pages.map(p => '<button data-on="go:' + p + '" aria-current="' + (p === at ? 'page' : 'false') + '">' + E(label(p)) + '</button>').join('') + '</div>' : '');
    }).join('') + '<div class="foot"><button data-on="warehouse">' + BACK + 'Back to warehouse</button><button data-on="search">Search</button>' + (window.setAppDark ? '<button data-on="dark">' + (dark() ? 'Light mode' : 'Dark mode') + '</button>' : '') + '<button data-on="old">Use the old menu</button><button data-on="lock">Lock Admin</button></div>';
  }

  function onClick(e) {
    const b = e.target.closest('[data-on]'); if (!b || b.disabled) return;
    e.preventDefault();
    const [act, arg] = b.dataset.on.split(':');
    if (act === 'go') { showSubTab(arg); scrollTo(0, 0); }
    else if (act === 'sec') { sec = arg; openSec = null; showSubTab('ownerhome'); scrollTo(0, 0); }
    else if (act === 'open') { openSec = openSec === arg || (!openSec && at !== 'ownerhome' && sec === arg) ? '-' : arg; nav(); }
    else if (act === 'item') { const it = todo().find(x => x.key === arg); if (it) { if (it.sub) showSubTab(it.sub); else if (window.Attention && Attention.go) Attention.go(it); scrollTo(0, 0); } }
    else if (act === 'pick' || act === 'see') {
      pick = arg; spot = null; draw();
      const f = document.querySelector('#ownerHome button[data-on="' + act + ':' + arg + '"]'); if (f) f.focus({ preventScroll: true });
      // a row is far below the graph on a phone: bring the graph into view
      const c = $('onSales'); if (act === 'see' && c.getBoundingClientRect().top < 0) c.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
    else if (act === 'all') { data.all = !data.all; draw(); }
    else if (act === 'warehouse') { const t = [...document.querySelectorAll('.tab')].find(x => (x.getAttribute('onclick') || '').includes("'pendingprep'")); if (t) t.click(); scrollTo(0, 0); }
    else if (act === 'search') { if (window.Palette) Palette.open(); }
    else if (act === 'dark') { setAppDark(); nav(); }
    else if (act === 'lock') adminLock();
    else if (act === 'old') ownerMenuSet(false);
    else if (act === 'update') update();
  }

  // ---- the figures, each from the route or screen that owns it ----
  function load() {
    const n = ++loadNo, put = (k, p) => p.then(v => { if (n === loadNo) data[k] = { v }; }, e => { if (n === loadNo) data[k] = { err: (e && e.message) || 'no reply' }; }).then(() => { if (n === loadNo && at === 'ownerhome') draw(); });
    const own = u => ownerApi(u).then(d => { if (!d || d.ok === false || d.error) throw new Error((d && d.error) || 'no reply'); return d; });
    put('sales', Promise.all([own('/api/dash2'), dash2Load()]).then(([x]) => {
      const st = x.salesToday, age = st && st.asOf ? Date.now() - Date.parse(st.asOf) : Infinity;
      if (x.salesJob && x.salesJob.running) watch(); else if (age > 75 * 60000 && !autoAsked) { autoAsked = true; update(); }   // the dashboard's own rule: the hourly update was missed
      return { P: Dash2.sales(x), st, x };
    }));
    put('pnl', own('/api/finance/pnl?months=2').then(d => (d.months || []).filter(m => m.hasData).sort((a, b) => a.month < b.month ? 1 : -1)[0] || null));
    put('cash', own('/api/finance/cash'));
    put('low', dash2Load().then(() => Dash2.lowTop()));
    put('owed', Promise.all([api('/api/shortages'), own('/api/shortages/prices')]).then(([a, p]) => {
      if (!a || !a.ok) throw new Error('no reply');
      const r = a.rows.filter(x => x.qty_owed > 0); return { sum: r.reduce((t, x) => t + x.qty_owed * (p.prices[x.id] || 0), 0), orders: new Set(r.map(x => x.order_number)).size, noPrice: r.filter(x => p.prices[x.id] == null).length };
    }));
    if (window.Attention) Attention.refresh(() => { if (n === loadNo && at === 'ownerhome') draw(); });
  }
  function update() {
    updText = 'Updating…'; draw();
    ownerApi('/api/sales/history', { method: 'POST', body: JSON.stringify({ mode: 'today' }) }).then(r => { if (!r || r.ok === false) throw new Error((r && r.error) || 'refused'); watch(); })
      .catch(e => { updText = ''; draw(); toast('Sales didn’t update: ' + (e.message || e), true); });
  }
  function watch() {
    updText = 'Updating…'; clearTimeout(poll);
    const look = () => { if (!OWNER_PW) return; ownerApi('/api/sales/history/status').then(j => {
      if (j && j.running) { poll = setTimeout(look, 2000); return; }
      updText = ''; if (j && j.error) toast('Sales didn’t update: ' + j.error, true); load();
    }).catch(() => { poll = setTimeout(look, 6000); }); };
    poll = setTimeout(look, 1500);
  }
  function todo() {
    const list = (window.Attention && Attention.items ? Attention.items() : []).slice(), o = data.owed && data.owed.v;
    if (o && o.orders) list.push({ key: 'owed', level: 'warn', title: (o.sum ? 'Cosmoprof owes you ' + usd(o.sum) : 'Cosmoprof still owes you product'), detail: o.orders + (o.orders === 1 ? ' invoice' : ' invoices') + ' came in short' + (o.noPrice ? ', ' + o.noPrice + (o.noPrice === 1 ? ' line has' : ' lines have') + ' no price' : ''), sub: 'shortages' });
    return list.map((it, i) => ({ it, i })).sort((a, b) => (a.it.level === 'bad' ? 0 : 1) - (b.it.level === 'bad' ? 0 : 1) || a.i - b.i).map(x => x.it);
  }

  // One graph for every period (owner 12/31: "if click last 7 days, 30 days or
  // month to date, can we have it show the graph for that time period … also add
  // a year to date option"): this period and the one before, each added up as it
  // goes, so a line ends on the total beside it. Today runs by the hour against
  // all of yesterday (Pacific, as Amazon counts the day); the rest by the day,
  // over the same days Dash2.sales added up for the table.
  // Each line is marked in steps (hours, days, or months for the year) and a tap
  // shows that step's own sales (owner 12/31: "click the graph and it shows the
  // day and sales for that day … ytd we click the month"). A step is
  // { a, b: where it starts and ends on the line, t: axis label, n / pn: its
  // name now and before, v / pv: its sales now and before }.
  const PICKS = [['today', 'Today', 'Today'], ['7', '7 days', 'Last 7 days'], ['30', '30 days', 'Last 30 days'], ['mtd', 'Month', 'Month to date'], ['ytd', 'Year', 'Year to date']];
  const THAN = { 7: 'the 7 days before', 30: 'the 30 days before', mtd: 'last month to date', ytd: 'last year to date' };
  const day = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const wday = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const months = ds => { const o = new Map(); ds.forEach((d, i) => { const m = d.slice(0, 7); if (!o.has(m)) o.set(m, { a: i, b: i, ds: [] }); const g = o.get(m); g.b = i + 1; g.ds.push(d); }); return o; };
  function lines(k, x) {
    const run = a => { let t = 0; return a.map(v => t += (+v || 0)); };
    if (k === 'today') {
      const st = x.hourly; if (!st) return null;
      const c = st.todayHourly.slice(0, st.nowHour + 1), p = (st.ydayHourly || []).slice(0, 24);
      return { cur: run(c), prev: run(p), n: 24, names: ['Today', 'Yesterday, all day'], by: 'hour', ends: ['12 AM', '6 AM', 'Noon', '6 PM', '12 AM'],
        steps: c.map((v, i) => ({ a: i, b: i + 1, n: hr(i) + ' to ' + (i === st.nowHour ? 'now' : hr(i + 1)), v: +v || 0, pn: 'Yesterday', pv: p.length > i ? +p[i] || 0 : null })) };
    }
    if (x.cur == null || !x.curDays.length) return null;
    const one = d => +(x.D.M[d] || {}).sales || 0, sum = ds => ds.reduce((t, d) => t + one(d), 0), of = ds => run(ds.map(one)), c = x.curDays, p = x.prevDays, last = c[c.length - 1];
    const names = k === 'mtd' ? [mon(last.slice(0, 7)), mon(p[0].slice(0, 7))] : k === 'ytd' ? [last.slice(0, 4), p[0].slice(0, 4)] : ['Last ' + k + ' days', k + ' days before'];
    const had = x.prev != null, pm = had && k === 'ytd' ? [...months(p)] : [];
    const steps = k === 'ytd'
      ? [...months(c)].map(([m, g]) => { const q = pm.find(e => e[0].slice(5) === m.slice(5)), full = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).getUTCDate() === g.ds.length;
          return { a: g.a, b: g.b, t: mon(m).slice(0, 3), n: mon(m) + (full ? '' : ' so far'), v: sum(g.ds), pn: q ? mon(m).slice(0, 3) + ' ' + q[0].slice(0, 4) : '', pv: q ? sum(q[1].ds) : null }; })
      : c.map((d, i) => ({ a: i, b: i + 1, t: c.length <= 7 ? wday(d) : day(d), n: wday(d) + ', ' + day(d), v: one(d), pn: p[i] ? day(p[i]) : '', pv: had && p[i] ? one(p[i]) : null }));
    return { cur: of(c), prev: had ? of(p) : [], n: Math.max(c.length, had ? p.length : 0), names, by: k === 'ytd' ? 'month' : 'day', steps };
  }
  function chart(L, w) {
    const H = w > 500 ? 220 : 150, B = H - 24, max = Math.max(1, ...L.cur, ...L.prev), mut = 'var(--k-muted,#5a6773)', pur = 'var(--b-purple,#6d3fc0)', rule = 'var(--k-line,#e3e9ee)', month = L.by === 'month';
    const X = i => 2 + (i / L.n) * (w - 10), Y = v => B - 3 - (v / max) * (B - 13), line = a => 'M' + X(0) + ' ' + Y(0) + a.map((v, i) => 'L' + X(i + 1).toFixed(1) + ' ' + Y(v).toFixed(1)).join('');
    const fs = month && w < 400 ? 12 : 13;
    const tx = (x, a, t, on) => '<text x="' + x.toFixed(1) + '" y="' + (H - 3) + '" text-anchor="' + a + '" style="fill:' + (on ? 'var(--k-ink,#0b1f24)' : mut) + ';font-size:' + fs + 'px;font-weight:' + (on ? 850 : 700) + '">' + E(t) + '</text>';
    const at = (i, r, sw, c) => '<circle cx="' + X(i).toFixed(1) + '" cy="' + Y(c[i - 1] || 0).toFixed(1) + '" r="' + r + '" stroke-width="' + sw + '" style="fill:' + (c === L.cur ? pur : mut) + ';stroke:var(--b-card,#fff)"/>';
    const S = L.steps, sel = S[spot], last = L.cur.length;
    // a month is named under its own stretch; days under their own mark, as many as fit
    let names = '';
    if (L.ends) names = L.ends.map((t, i) => tx(i === 0 ? 0 : i === 4 ? w : X(i * 6), i === 0 ? 'start' : i === 4 ? 'end' : 'middle', t)).join('');
    else if (month) names = S.map((q, i) => X(q.b) - X(q.a) < 24 ? '' : tx((X(q.a) + X(q.b)) / 2, 'middle', q.t, i === spot)).join('');
    else { const every = Math.ceil((S.length > 7 ? 62 : 46) / (X(1) - X(0))); for (let i = S.length - 1; i >= 0; i -= every) names += tx(Math.max(22, Math.min(w - 22, X(S[i].b))), 'middle', S[i].t, i === spot); }
    return '<svg data-nodark width="' + w + '" height="' + H + '" viewBox="0 0 ' + w + ' ' + H + '" fill="none" aria-hidden="true">'
      + (sel ? (month ? '<rect class="at" x="' + X(sel.a) + '" y="0" width="' + (X(sel.b) - X(sel.a)) + '" height="' + B + '" style="fill:var(--b-chip,#f1f5f7)"/>' : '<path class="at" d="M' + X(sel.b) + ' 0V' + B + '" style="stroke:' + mut + '" stroke-width="1.5"/>') : '')
      + '<path d="M0 ' + B + 'H' + w + '" style="stroke:' + rule + '"/><path class="mk" d="' + S.map(q => 'M' + X(q.b).toFixed(1) + ' ' + (month ? 6 : B) + 'V' + (B + 5)).join('') + '" style="stroke:' + (month ? rule : mut) + '"/>'
      + (L.prev.length ? '<path class="pv" d="' + line(L.prev) + '" style="stroke:' + mut + '" stroke-width="2" stroke-dasharray="4 5" stroke-linecap="round" stroke-linejoin="round"/>' : '')
      + '<path class="cu" d="' + line(L.cur) + '" style="stroke:' + pur + '" stroke-width="' + (S.length > 12 ? 2.5 : 4) + '" stroke-linecap="round" stroke-linejoin="round"/>'
      + S.map(q => q.b < last ? at(q.b, S.length > 12 ? 3 : 5, S.length > 12 ? 0 : 1.5, L.cur) : '').join('') + at(last, 6, 3, L.cur)
      + (sel ? at(sel.b, 8, 3, L.cur) : '') + names + '</svg>';
  }
  const tip = L => { const q = L.steps[spot]; return q ? '<b>' + E(q.n) + '</b><b class="amt">' + usd(q.v) + '</b>' + (q.pv == null ? '' : '<span>' + E(q.pn) + ' <b>' + usd(q.pv) + '</b></span>') : '<span>Tap the graph to see one ' + L.by + '</span>'; };
  // Only the graph and its line of text are redrawn while a finger moves along it.
  function paint(cb, L) {
    cb.innerHTML = chart(L, cb.clientWidth); $('onTip').innerHTML = tip(L);
    const q = L.steps[spot], last = L.steps.length;
    cb.setAttribute('aria-valuemin', 1); cb.setAttribute('aria-valuemax', last); cb.setAttribute('aria-valuenow', q ? spot + 1 : last);
    cb.setAttribute('aria-valuetext', q ? q.n + ', ' + usd(q.v) + (q.pv == null ? '' : '. ' + q.pn + ', ' + usd(q.pv)) : 'No ' + L.by + ' picked');
  }
  function wire(cb, L) {
    const go = i => { i = Math.max(0, Math.min(L.steps.length - 1, i)); if (i !== spot) { spot = i; paint(cb, L); } };
    const to = e => {
      const b = cb.getBoundingClientRect(), p = ((e.clientX - b.left) / b.width * cb.clientWidth - 2) / (cb.clientWidth - 10) * L.n;
      if (L.by === 'month') { const i = L.steps.findIndex(q => p < q.b); go(i < 0 ? L.steps.length : i); } else go(Math.round(p) - 1);
    };
    cb.addEventListener('click', to);
    let x0 = null;
    cb.addEventListener('pointerdown', e => { x0 = e.clientX; });
    // a mouse just points; a finger has to slide sideways, so scrolling past picks nothing
    cb.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' || x0 != null && Math.abs(e.clientX - x0) > 8) to(e); });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(n => cb.addEventListener(n, () => { x0 = null; }));
    cb.addEventListener('keydown', e => {
      const n = L.steps.length, i = { ArrowLeft: spot == null ? n - 1 : spot - 1, ArrowDown: spot == null ? n - 1 : spot - 1, ArrowRight: spot == null ? n - 1 : spot + 1, ArrowUp: spot == null ? n - 1 : spot + 1, Home: 0, End: n - 1 }[e.key];
      if (i != null) { e.preventDefault(); go(i); }
    });
  }
  const hr = h => { h %= 24; return (h % 12 || 12) + (h < 12 ? ' AM' : ' PM'); };
  const mon = m => new Date(m + '-15T12:00:00Z').toLocaleString('en-US', { month: 'long' });
  const wait = k => !data[k] ? '<span class="mut">…</span>' : '—';

  function draw() {
    const box = $('ownerHome'); if (!box) return;
    if (sec !== 'Home') { drawSection(box); return; }
    const onGraph = !!document.activeElement && document.activeElement.id === 'onChart';   // fresh data must not take the keyboard off the graph
    const s = data.sales && data.sales.v, P = s && s.P, by = k => P && P.list.find(x => x.k === k), T = by('today'), H = T && T.hourly;
    const as = s && s.st && s.st.asOf ? 'as of ' + new Date(s.st.asOf).toLocaleString([], Object.assign({ hour: 'numeric', minute: '2-digit' }, H ? {} : { month: 'short', day: 'numeric' })) : '';
    const x = pick === 'today' ? T : by(pick), L = x ? lines(pick, x) : null, name = PICKS.find(p => p[0] === pick)[2];
    const d = x && x.cur != null && x.prev != null ? x.cur - x.prev : null, than = pick === 'today' ? 'yesterday by ' + hr(H ? H.nowHour + 1 : 0) : THAN[pick], big = x ? (x.cur == null ? '—' : usd(x.cur)) : wait('sales');
    const today = '<section class="card" id="onSales"><div class="head"><h2>' + (pick === 'today' ? 'Sales today' : name) + '</h2><span class="mut" role="status">' + E(updText || (pick === 'today' ? as : x ? x.curLbl : '')) + '</span></div>'
      + '<div class="big' + (x && big.length > 8 ? ' long' : '') + '">' + big + '</div>'
      + '<div class="vs ' + (d == null ? 'mut' : d >= 0 ? 'up' : 'dn') + '">' + (d != null ? (Math.round(d) === 0 ? 'Even with ' : usd(Math.abs(d)) + (d > 0 ? ' ahead of ' : ' behind ')) + E(than) : data.sales && data.sales.err ? 'Sales didn’t load: ' + E(data.sales.err) : !x ? '' : pick === 'today' ? 'Today’s orders haven’t been read yet' : x.cur == null ? 'Some of these days haven’t been read from Amazon yet' : 'No earlier sales to compare with') + '</div>'
      + (L ? '<div class="key"><span><i></i>' + E(L.names[0]) + '</span>' + (L.prev.length ? '<span><i class="pv"></i>' + E(L.names[1]) + ' <b>' + usd(L.prev[L.prev.length - 1]) + '</b></span>' : '') + '</div><div class="tip" id="onTip"></div><div class="chart" id="onChart" role="slider" tabindex="0" aria-label="' + E('Sales by ' + L.by + ', ' + L.names[0]) + '"></div>' : '')
      + '<div class="picks" role="group" aria-label="Graph period">' + PICKS.map(p => '<button data-on="pick:' + p[0] + '" aria-pressed="' + (p[0] === pick) + '">' + p[1] + '</button>').join('') + '</div></section>';
    const list = todo(), shown = data.all ? list : list.slice(0, phone() ? 3 : 4), un = (window.Attention && Attention.unchecked ? Attention.unchecked() : []);
    const need = '<section class="card need"><h2>Needs your decision</h2>' + (shown.length ? shown.map(it => '<button class="row" data-on="item:' + E(it.key) + '"><span class="dot' + (it.level === 'bad' ? ' bad' : '') + '"></span><span class="t"><b>' + E(it.title) + '</b><span class="mut">' + (it.detailHtml ? E(it.detailText || '') : E(it.detail || '')) + '</span></span>' + GO + '</button>').join('') : '<p class="mut" style="margin:10px 0 4px">' + (un.length ? 'Nothing found so far.' : 'Nothing is waiting on you.') + '</p>')
      + (list.length > shown.length || data.all && list.length > 3 ? '<button class="lnk" data-on="all">' + (data.all ? 'Show fewer' : 'Show all ' + list.length) + '</button>' : '') + (un.length ? '<p class="mut" style="margin:6px 0 0">Could not check: ' + E(un.join(', ')) + '</p>' : '') + '</section>';
    const p = data.pnl && data.pnl.v, c = data.cash && data.cash.v, l = data.low && data.low.v, err = k => data[k] && data[k].err;
    const thisMonth = p && p.month === new Date().toLocaleDateString('en-CA', { timeZone: 'America/Phoenix' }).slice(0, 7);
    const num = (go, lab, v, sub, cls) => '<button data-on="go:' + go + '"><div class="cap">' + lab + '</div><div class="v ' + (cls || '') + '">' + v + '</div><div class="s">' + sub + '</div></button>';
    const nums = '<section class="card nums">'
      + num('fpnl', 'Net profit', p ? usd(p.net) : wait('pnl'), err('pnl') ? 'didn’t load' : p ? mon(p.month) + (p.complete ? (thisMonth ? ' so far' : '') : ', some costs missing') : data.pnl ? 'no months yet' : '', p && p.net < 0 ? 'dn' : '')
      + num('fcash', 'Safe to draw', c && c.safeToDraw != null ? usd(c.safeToDraw) : wait('cash'), err('cash') ? 'didn’t load' : c ? (c.latest ? 'balances from ' + new Date(String(c.latest.as_of).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'enter your balances') : '')
      + num('dashboard', 'Running low', l ? String(l.low) : wait('low'), err('low') ? 'didn’t load' : l ? 'of your top ' + l.of + ' sellers' : '', l && l.low ? 'dn' : '') + '</section>';
    const row = (k, n) => { const x = by(k); if (!x) return ''; const g = x.cur != null && x.prev > 0 ? (x.cur - x.prev) / x.prev * 100 : null;
      return '<tr data-on="see:' + k + '"' + (k === pick ? ' class="sel"' : '') + '><th scope="row"><button data-on="see:' + k + '" aria-label="Graph ' + n.toLowerCase() + '">' + n + '</button></th><td><b>' + (x.cur == null ? '—' : usd(x.cur)) + '</b></td><td class="cmp mut">' + (x.prev == null ? '—' : usd(x.prev)) + '</td><td class="' + (g == null ? '' : g >= 0 ? 'up' : 'dn') + '"><b>' + (g == null ? '—' : (g >= 0 ? '+' : '−') + Math.abs(g).toFixed(1) + '%') + '</b></td></tr>'; };
    const past = '<section class="card o3"><table><thead><tr><th scope="col">Gross sales</th><th scope="col">Sales</th><th scope="col" class="cmp">Before</th><th scope="col">Change</th></tr></thead><tbody>' + row('7', 'Last 7 days') + row('30', 'Last 30 days') + row('mtd', 'Month to date') + row('ytd', 'Year to date') + '</tbody></table><button class="lnk" data-on="go:dashboard">Open the full dashboard' + GO + '</button></section>';
    box.innerHTML = '<div class="on"><div class="head"><h1>Home</h1><button class="upd" data-on="update"' + (updText ? ' disabled' : '') + '>' + (updText || 'Update today') + '</button></div><div class="two">' + today + need + '</div>' + nums + past + '<div class="foot o3"><button class="lnk" data-on="old">Use the old menu</button></div></div>';
    const cb = $('onChart'); if (cb && L) { paint(cb, L); wire(cb, L); if (onGraph) cb.focus({ preventScroll: true }); }
  }
  // A section on a phone: its pages, with the answer beside the ones Home has already read.
  function drawSection(box) {
    const v = k => data[k] && data[k].v, S = sections().find(s => s.name === sec), o = v('owed'), p = v('pnl'), c = v('cash'), l = v('low'), claim = (window.Attention && Attention.items ? Attention.items() : []).find(i => /^claims-(soon|ready)$/.test(i.key));
    const bad = (window.Attention && Attention.items ? Attention.items() : []).filter(i => /^status-/.test(i.key)).length;
    const side = { fpnl: p && [usd(p.net) + ' net'], fcash: c && c.safeToDraw != null && [usd(c.safeToDraw) + ' safe'], claims: claim && ['Ready to file', 'w'], shortages: o && o.sum > 0 && [usd(o.sum) + ' owed', 'w'], orderwatch: l && l.low > 0 && [l.low + ' top sellers low', 'b'], status: bad > 0 && [bad + ' to fix', 'b'] };
    box.innerHTML = '<div class="on"><h1>' + sec + '</h1><div class="card list">' + S.pages.map(x => '<button class="row" data-on="go:' + x + '"><span class="t"><b>' + E(label(x)) + '</b></span>' + (side[x] ? '<span class="r ' + (side[x][1] || '') + '">' + E(side[x][0]) + '</span>' : '') + GO + '</button>').join('') + '</div></div>';
  }

  window.OwnerMenu = {
    home() { build(); at = 'ownerhome'; if (sec !== 'Home' && !phone()) sec = 'Home'; sync(); draw(); if (sec === 'Home' || !data.sales) load(); },
    // any other Admin page opened, from this menu, a link or the search box
    page(name) { at = name; sec = secOf(name); openSec = null; sync(); },
    start() { sec = 'Home'; data.all = false; pick = 'today'; spot = null; },
    sync, SECTIONS,
  };
})();
