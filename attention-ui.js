// Needs attention (owner 12/19: "a persistent Needs attention / Action Center
// … only actionable items … make the exceptions the first thing people see").
// One strip under the tab bar on every screen: what is stuck and where to fix
// it. Empty = no strip at all.
//
// Its own file like palette.js; works in every look (the colours are the
// looks' own tokens with plain fallbacks, so dark mode follows by itself).
// The list comes from /api/attention (attention.js; the rules are
// lib/attention.js). The floor gets the floor's items; the owner's items
// (claims, costs, freight, app status) come only while Admin is unlocked on
// this device, and go again with 🔒 Lock. "Running low at Amazon" is worked
// out here from Order Watch's own rows (owRows), so the two always agree.
// Clicking an item only navigates: nothing here changes stock.
(function () {
  'use strict';
  const E = s => (typeof esc === 'function' ? esc(String(s == null ? '' : s)) : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const store = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };
  const sess = k => { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } };
  // Days at Amazon (prepped + on the way + there) under which a listing with
  // free stock on the shelf is worth sending; under a week is urgent.
  const LOW_DAYS = 21, URGENT_DAYS = 7, SHOW = 4;

  const CSS = `
  .att{margin:10px 16px 0;border:1px solid var(--k-line,#e3e9ee);border-radius:var(--b-rs,12px);background:var(--b-card,#fff);color:var(--k-ink,#0b1f24);overflow:hidden;font-size:14px}
  .att-head{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:10px;width:100%;padding:9px 14px;cursor:pointer;min-height:44px}
  .att-head:focus-visible{outline:2px solid var(--k-brand,#0d4450);outline-offset:-2px}
  .att-n{flex:0 0 auto;min-width:24px;height:24px;border-radius:999px;display:grid;place-items:center;padding:0 7px;font-size:13px;font-weight:850;font-variant-numeric:tabular-nums;background:var(--k-warnBg,#fff4dc);color:var(--k-warn,#8a5a00)}
  .att-n.bad{background:var(--k-critBg,#fdecec);color:var(--k-crit,#b42d2d)}
  .att-h{flex:0 0 auto;font-weight:800}
  .att-sum{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--k-ink2,#45545f)}
  .att-tog{flex:0 0 auto;font-size:12.5px;font-weight:700;color:var(--k-muted,#5a6773)}
  .att-list{border-top:1px solid var(--k-line,#e3e9ee)}
  .att-it{display:flex;align-items:center;gap:12px;padding:9px 14px;border-left:4px solid var(--k-warn,#d99a1c)}
  .att-it + .att-it{border-top:1px solid var(--k-line2,#eef2f5)}
  .att-it.bad{border-left-color:var(--k-crit,#b42d2d)}
  .att-ic{flex:0 0 auto;width:28px;text-align:center;font-size:17px}
  .att-tx{flex:1;min-width:0}
  .att-tx>b{display:block;font-weight:750;line-height:1.3}
  .att-tx>span{display:block;font-size:13px;color:var(--k-ink2,#45545f);margin-top:1px;line-height:1.35}
  .att-tag{display:inline-block!important;font-size:10.5px!important;font-weight:800;letter-spacing:.5px;text-transform:uppercase;color:var(--k-muted,#5a6773)!important;border:1px solid var(--k-line,#e3e9ee);border-radius:999px;padding:1px 7px;margin:0 0 0 8px!important;vertical-align:1px}
  .att-go{all:unset;flex:0 0 auto;cursor:pointer;font-weight:750;font-size:13.5px;color:var(--k-ink,#0b1f24);border:1px solid var(--k-line,#d5dde3);border-radius:999px;padding:8px 14px;white-space:nowrap;background:var(--b-chip,#f3f6f8)}
  .att-go:hover{filter:brightness(.96)} .att-go:focus-visible{outline:2px solid var(--k-brand,#0d4450);outline-offset:2px}
  .att-more{all:unset;display:block;box-sizing:border-box;width:100%;text-align:center;cursor:pointer;padding:8px;font-size:13px;font-weight:700;color:var(--k-muted,#5a6773);border-top:1px solid var(--k-line2,#eef2f5)}
  .att-note{padding:8px 14px;font-size:12.5px;color:var(--k-muted,#5a6773);border-top:1px solid var(--k-line2,#eef2f5)}
  html.tablet .att-go{padding:12px 18px;font-size:15px} html.tablet .att{font-size:15px}
  @media (max-width:640px){.att{margin:8px 8px 0}.att-h{display:none}.att-it{flex-wrap:wrap}.att-go{margin-left:40px}}
  @media print{.att{display:none}}
  `;

  let server = { items: [], unchecked: [], owner: false }, low = null, all = false, lastOwner = null, timer = null, busy = false;

  const ownerKey = () => {
    try { if (typeof OWNER_PW !== 'undefined' && OWNER_PW) return OWNER_PW; } catch (e) {}
    return sess('adminUnlocked') === '1' ? sess('adminPw') : '';
  };
  const signedIn = () => { const m = document.getElementById('mainApp'); return !!m && m.style.display !== 'none' && getComputedStyle(m).display !== 'none'; };

  // Running low at Amazon while the shelf could cover it. Order Watch's own
  // rows and its own "worst" cover; stopped, Amazon-only and no-sales
  // listings are left out as they are there.
  function lowCover() {
    try {
      if (typeof owRows !== 'function' || typeof products === 'undefined' || !(products || []).length) return null;
      if (typeof ssAvg === 'undefined' || !ssAvg || !window._soldNow) return null;
      const stopped = window._stopped || {};
      const rows = owRows().filter(r => r.worst != null && r.worst < LOW_DAYS && r.free > 0 && !r.noSales && !r.amazonOnly && !stopped[r.asin])
        .sort((a, b) => a.worst - b.worst);
      if (!rows.length) return [];
      const w = rows[0], owner = !!ownerKey();
      const nm = typeof amzLinkSized === 'function' ? amzLinkSized(w.asin, w.name) : E(w.name);
      return [{ key: 'low-cover', level: w.worst < URGENT_DAYS ? 'bad' : 'warn', icon: '📦',
        title: rows.length + (rows.length === 1 ? ' listing' : ' listings') + ' under 3 weeks at Amazon with stock on the shelf',
        detailHtml: 'Lowest: ' + nm + ' · ' + Math.max(0, Math.round(w.worst)) + ' days left, ' + Number(w.free).toLocaleString() + ' free here. Prep and send these next.',
        detailText: Math.max(0, Math.round(w.worst)) + ' days left on the lowest, ' + Number(w.free).toLocaleString() + ' on your shelf',
        go: owner ? { tab: 'admin', sub: 'orderwatch' } : { tab: 'onhand', click: '#oh2Lay [data-lay="restock"]' } }];
    } catch (e) { return null; }
  }
  // The sales figures Order Watch needs, asked for once if no screen has yet.
  let asked = false;
  function wantSales() {
    if (asked) return; asked = true;
    try {
      const need = [];
      if (typeof ssAvg !== 'undefined' && !ssAvg && typeof loadSsAvg === 'function') need.push(Promise.resolve(loadSsAvg()));
      if (!window._soldNow && typeof api === 'function') need.push(api('/api/our-sold30?to=today').then(d => { if (d && d.ok) window._soldNow = d; }));
      if (typeof _bundles !== 'undefined' && !_bundles && typeof loadBundles === 'function') need.push(Promise.resolve(loadBundles()));
      Promise.all(need).catch(() => {}).then(() => setTimeout(draw, 300));
    } catch (e) {}
  }

  function items() {
    low = lowCover();
    const list = (server.items || []).concat(low || []);
    const w = it => (it.level === 'bad' ? 0 : 2) + (it.owner ? 1 : 0);
    return list.map((it, i) => ({ it, i })).sort((a, b) => w(a.it) - w(b.it) || a.i - b.i).map(x => x.it);
  }

  function el() {
    let b = document.getElementById('attBar');
    if (b) return b;
    const tabs = document.querySelector('#mainApp .tabs') || document.querySelector('.tabs');
    if (!tabs) return null;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    b = document.createElement('div'); b.id = 'attBar'; b.className = 'att'; b.style.display = 'none';
    b.setAttribute('role', 'region'); b.setAttribute('aria-label', 'Needs attention');
    tabs.insertAdjacentElement('afterend', b);
    b.addEventListener('click', onClick);
    return b;
  }
  const isOpen = () => { const v = store.get('attOpen'); return v == null ? window.innerWidth > 760 : v === '1'; };

  let onLoad = null;
  function draw() {
    if (onLoad) onLoad();
    const b = el(); if (!b) return;
    const list = items(), unchecked = server.unchecked || [];
    if (!signedIn() || (!list.length && !unchecked.length)) { b.style.display = 'none'; b.innerHTML = ''; return; }
    const open = isOpen(), bad = list.some(x => x.level === 'bad');
    const shown = open ? (all ? list : list.slice(0, SHOW)) : [];
    let h = '<button class="att-head" data-act="toggle" aria-expanded="' + open + '">'
      + '<span class="att-n' + (bad ? ' bad' : '') + '">' + (list.length || '!') + '</span><span class="att-h">Needs attention</span>'
      + '<span class="att-sum">' + (open ? '' : E(list.map(x => x.title).join('  ·  ') || 'Some checks could not run')) + '</span>'
      + '<span class="att-tog">' + (open ? 'Hide ▴' : 'Show ▾') + '</span></button>';
    if (open) {
      h += '<div class="att-list">' + shown.map(it => '<div class="att-it ' + (it.level === 'bad' ? 'bad' : 'warn') + '">'
        + '<span class="att-ic" aria-hidden="true">' + E(it.icon || '•') + '</span>'
        + '<div class="att-tx"><b>' + E(it.title) + (it.owner ? '<span class="att-tag">Admin</span>' : '') + '</b><span>' + (it.detailHtml || E(it.detail || '')) + '</span></div>'
        + '<button class="att-go" data-act="go" data-key="' + E(it.key) + '">Open →</button></div>').join('') + '</div>';
      if (list.length > SHOW) h += '<button class="att-more" data-act="all">' + (all ? 'Show fewer' : 'Show all ' + list.length) + '</button>';
      if (unchecked.length) h += '<div class="att-note">Could not check just now: ' + E(unchecked.join(', ')) + '. It tries again by itself.</div>';
    }
    b.innerHTML = h; b.style.display = '';
  }

  // ---- jumping (navigation only, the screens' own buttons) ----
  function tab(id) {
    const t = [...document.querySelectorAll('.tab')].find(x => (x.getAttribute('onclick') || '').includes("'" + id + "'"));
    if (t) t.click();
    window.scrollTo({ top: 0 });
  }
  function go(it) {
    const g = it.go || {};
    if (g.tab) tab(g.tab);
    if (g.sub) {
      const s = document.querySelector('.subtab[data-sub="' + g.sub + '"]'), ac = document.getElementById('adminContent');
      if (s && ac && ac.style.display !== 'none') s.click();
    }
    // the screen may still be drawing (On Hand draws when opened): wait for its button
    if (g.click) { let n = 0; const t = setInterval(() => { const c = document.querySelector(g.click); if (c) { clearInterval(t); c.click(); } else if (++n > 25) clearInterval(t); }, 150); }
  }
  function onClick(e) {
    const t = e.target.closest('[data-act]'); if (!t) return;
    const act = t.getAttribute('data-act');
    if (act === 'toggle') { store.set('attOpen', isOpen() ? '0' : '1'); draw(); }
    else if (act === 'all') { all = !all; draw(); }
    else if (act === 'go') { const it = items().find(x => x.key === t.getAttribute('data-key')); if (it) go(it); }
  }

  function load(force) {
    if (!signedIn() || busy) return;
    busy = true;
    const key = ownerKey(), headers = { 'x-app-password': (typeof PW !== 'undefined' && PW) || '' };
    if (key) headers['x-owner-password'] = key;
    fetch('/api/attention' + (force ? '?fresh=1' : ''), { headers }).then(r => r.json()).then(d => {
      if (d && d.ok) server = d;
    }).catch(() => {}).then(() => { busy = false; draw(); wantSales(); });
  }
  const soon = (ms, force) => { clearTimeout(timer); timer = setTimeout(() => load(force), ms); };

  function start() {
    // After login, after every screen change (the fix may just have been
    // made), when Admin is unlocked or locked, and every few minutes.
    document.addEventListener('click', e => { if (e.target.closest && e.target.closest('.tab, .subtab')) soon(1200); }, true);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) soon(500); });
    setInterval(() => {
      const o = !!ownerKey(), s = signedIn();
      if (s && lastOwner === null) { lastOwner = o; load(); }
      else if (s && o !== lastOwner) { lastOwner = o; if (!o) server = Object.assign({}, server, { items: (server.items || []).filter(x => !x.owner), unchecked: [] }); draw(); load(); }
      else if (!s && lastOwner !== null) { lastOwner = null; draw(); }
    }, 1500);
    setInterval(() => load(), 300000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  // Home (screens/ownerhome.js) lists the same items, by the same rules.
  window.Attention = { refresh: cb => { if (cb) onLoad = cb; load(!cb); if (cb) cb(); }, items, go, unchecked: () => server.unchecked || [] };
})();
