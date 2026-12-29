// Premium dashboard — Admin → Dashboard → "New look" (owner's trial).
// Lives in its own file so the classic dashboard stays untouched: switching
// back is one click, and dropping the trial is deleting this file + its hook.
//
// Every card loads on its own: a skeleton first, then the data, or an empty
// state that says what's missing and where to fix it — never a blank box.
// Charts are plain SVG drawn here (no outside library), sized to their card
// and redrawn on resize; colors are the validated categorical order (blue,
// orange, aqua, yellow, magenta) and text never wears a series color.
// Uses the page's globals: api, ownerApi, esc, products, fbaNormalize,
// fbaRowValues, showSubTab.
(function () {
  'use strict';
  const C = { blue: '#2a78d6', orange: '#eb6834', aqua: '#1baf7a', yellow: '#eda100', magenta: '#e87ba4',
              ink: '#0b1f24', ink2: '#4a5a66', muted: '#8a97a6', grid: '#e9eef2', base: '#cfd8df',
              good: '#0ca30c', warn: '#fab219', serious: '#ec835a', crit: '#d03b3b', brand: '#0d4450' };
  const REDUCED = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const store = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
                  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };

  // ---------- formatting ----------
  const n0 = v => Math.round(v || 0).toLocaleString();
  const compact = (v, money) => {
    const a = Math.abs(v || 0), sign = v < 0 ? '−' : '', p = money ? '$' : '';
    if (a >= 1e6) return sign + p + (a / 1e6).toFixed(a >= 1e7 ? 1 : 2).replace(/\.?0+$/, '') + 'M';
    if (a >= 1e4) return sign + p + (a / 1e3).toFixed(a >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return sign + p + Math.round(a).toLocaleString();
  };
  const money = v => compact(v, true);
  const dShort = s => { const d = new Date(s + (String(s).length === 10 ? 'T12:00:00' : '')); return isNaN(d) ? String(s) : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); };
  const mShort = s => { const [y, m] = String(s).split('-'); const d = new Date(+y, +m - 1, 1); return isNaN(d) ? s : d.toLocaleDateString('en-US', { month: 'short' }); };
  const E = s => (typeof esc === 'function' ? esc(String(s == null ? '' : s)) : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  // ---------- styles (scoped under .d2) ----------
  const CSS = `
  .d2{--side:232px;display:grid;grid-template-columns:var(--side) minmax(0,1fr);gap:20px;align-items:start;color:${C.ink};font-feature-settings:"ss01";transition:grid-template-columns .45s cubic-bezier(.2,.7,.2,1)}
  .d2.collapsed{--side:68px}
  .d2 *{box-sizing:border-box}
  .d2-side{position:sticky;top:var(--d2top,12px);background:linear-gradient(180deg,#0b3540 0%,#0d4450 100%);border-radius:18px;padding:14px 10px;color:#d6e6ea;box-shadow:0 10px 30px -12px rgba(13,68,80,.55);overflow:hidden;min-height:420px;display:flex;flex-direction:column}
  .d2-brand{display:flex;align-items:center;gap:10px;padding:4px 8px 14px;border-bottom:1px solid rgba(255,255,255,.08);margin-bottom:10px;white-space:nowrap}
  .d2-logo{width:32px;height:32px;flex:0 0 32px;border-radius:10px;background:linear-gradient(135deg,#ff9900,#ffb84d);display:grid;place-items:center;color:#0b3540;font-weight:900;font-size:18px;box-shadow:0 4px 12px rgba(255,153,0,.35)}
  .d2-brand b{font-size:17px;letter-spacing:.2px;color:#fff}.d2-brand span{display:block;font-size:13px;color:#8fb3bd;font-weight:600}
  .d2-nav{display:flex;flex-direction:column;gap:3px;flex:1}
  .d2-nav button{all:unset;cursor:pointer;display:flex;align-items:center;gap:12px;padding:10px 11px;border-radius:11px;color:#b9d0d6;font-size:16px;font-weight:650;white-space:nowrap;position:relative;transition:background .25s,color .25s}
  .d2-nav button:hover{background:rgba(255,255,255,.07);color:#fff}
  .d2-nav button.on{background:rgba(255,255,255,.12);color:#fff}
  .d2-nav button.on::before{content:"";position:absolute;left:-10px;top:9px;bottom:9px;width:3px;border-radius:0 3px 3px 0;background:#ff9900}
  .d2-nav svg,.d2-foot svg{width:18px;height:18px;flex:0 0 18px}
  .d2-lbl{transition:opacity .25s ease,transform .35s ease}
  .d2.collapsed .d2-lbl{opacity:0;transform:translateX(-6px);pointer-events:none}
  .d2-foot{border-top:1px solid rgba(255,255,255,.08);padding-top:10px;display:flex;flex-direction:column;gap:3px}
  .d2-foot button{all:unset;cursor:pointer;display:flex;align-items:center;gap:12px;padding:9px 11px;border-radius:11px;color:#8fb3bd;font-size:15px;font-weight:650;white-space:nowrap}
  .d2-foot button:hover{background:rgba(255,255,255,.07);color:#fff}
  .d2-chev{transition:transform .45s cubic-bezier(.2,.7,.2,1)}.d2.collapsed .d2-chev{transform:rotate(180deg)}
  .d2-main{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:18px;min-width:0}
  .d2-head{grid-column:1/-1;display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:2px 2px 0}
  .d2-head h2{margin:0;font-size:28px;font-weight:800;letter-spacing:-.3px}
  .d2-head p{margin:3px 0 0;color:${C.ink2};font-size:16px}
  .d2-live{display:inline-flex;align-items:center;gap:6px;font-size:14px;color:${C.ink2};font-weight:650;background:#fff;border:1px solid #e3e9ee;border-radius:999px;padding:6px 12px}
  .d2-dot{width:8px;height:8px;border-radius:50%;background:${C.good};box-shadow:0 0 0 0 rgba(12,163,12,.5);animation:d2pulse 2s infinite}
  .d2-btn{all:unset;cursor:pointer;font-size:15px;font-weight:750;color:#fff;background:${C.brand};border-radius:999px;padding:8px 15px;box-shadow:0 4px 14px -4px rgba(13,68,80,.6);transition:transform .2s,box-shadow .2s}
  .d2-btn:hover{transform:translateY(-1px);box-shadow:0 8px 18px -6px rgba(13,68,80,.6)}
  .d2-btn.ghost{background:#fff;color:${C.brand};border:1px solid #d5e0e6;box-shadow:none}
  .d2-card{position:relative;background:#fff;border:1px solid #e6ecf0;border-radius:18px;padding:18px 20px;box-shadow:0 1px 2px rgba(16,24,40,.04),0 12px 32px -18px rgba(16,24,40,.18);min-width:0;animation:d2in .7s cubic-bezier(.2,.7,.2,1) backwards;animation-delay:var(--d,0ms);scroll-margin-top:calc(var(--d2top,12px) + 4px)}
  .d2-card h3{margin:0;font-size:17px;font-weight:800;letter-spacing:-.1px}
  .d2-card .d2-sub{font-size:14px;color:${C.muted};margin-top:2px}
  .d2-ch{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:12px}
  .d2-meta{font-size:14px;color:${C.muted};white-space:nowrap}
  .s12{grid-column:span 12}.s8{grid-column:span 8}.s7{grid-column:span 7}.s6{grid-column:span 6}.s5{grid-column:span 5}.s4{grid-column:span 4}.s3{grid-column:span 3}
  .d2-hero{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:28px;align-items:center;background:radial-gradient(120% 140% at 0% 0%,#f3fbfb 0%,#fff 55%)}
  .d2-hval{font-size:60px;font-weight:850;letter-spacing:-1.5px;line-height:1;margin:10px 0 8px}
  .d2-eyebrow{font-size:13px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:${C.muted}}
  .d2-hsub{font-size:16px;color:${C.ink2}}
  .d2-pipe{display:flex;height:16px;border-radius:999px;overflow:hidden;gap:2px;background:#fff;margin:6px 0 16px}
  .d2-pipe i{display:block;height:100%;transform-origin:left;animation:d2grow 1.1s cubic-bezier(.2,.7,.2,1) backwards;animation-delay:var(--d,0ms)}
  .d2-pipe i:first-child{border-radius:999px 0 0 999px}.d2-pipe i:last-child{border-radius:0 999px 999px 0}
  .d2-legend{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
  .d2-lg{min-width:0}.d2-lg .k{display:flex;align-items:center;gap:6px;font-size:14px;color:${C.ink2};font-weight:700;white-space:nowrap}
  .d2-lg .k i{width:9px;height:9px;border-radius:3px;flex:0 0 9px}
  .d2-lg .v{font-size:23px;font-weight:800;margin-top:4px}.d2-lg .m{font-size:14px;color:${C.muted};margin-top:1px}
  .d2-tiles{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:18px;grid-column:1/-1}
  .d2-tile{padding:16px 18px}
  .d2-tile .t{display:flex;align-items:center;justify-content:space-between;font-size:15px;color:${C.ink2};font-weight:700}
  .d2-tile .v{font-size:34px;font-weight:850;letter-spacing:-.6px;margin-top:8px}
  .d2-tile .f{font-size:14px;color:${C.muted};margin-top:2px}
  .d2-badge{display:inline-flex;align-items:center;gap:4px;font-size:13px;font-weight:800;border-radius:999px;padding:3px 8px}
  .d2-ico{width:34px;height:34px;border-radius:10px;display:grid;place-items:center}
  .d2-ico svg{width:18px;height:18px}
  .d2-chart{position:relative;width:100%}
  .d2-chart svg{display:block;overflow:visible}
  .d2-tip{position:absolute;pointer-events:none;background:#0b1f24;color:#fff;border-radius:10px;padding:8px 10px;font-size:14px;line-height:1.45;box-shadow:0 10px 24px -8px rgba(0,0,0,.4);opacity:0;transform:translateY(4px);transition:opacity .15s,transform .15s;white-space:nowrap;z-index:5}
  .d2-tip.on{opacity:1;transform:none}
  .d2-tip .r{display:flex;align-items:center;gap:7px}.d2-tip .r i{width:8px;height:8px;border-radius:2px}
  .d2-tip b{font-weight:800}
  .d2-best{display:flex;gap:8px 10px;flex-wrap:wrap;margin:0 0 12px}
  .d2-best:empty{display:none}
  .d2-best-p{display:inline-flex;align-items:baseline;gap:5px;flex-wrap:wrap;background:#fff7e8;border:1px solid #f6dfb1;border-radius:999px;padding:6px 14px;font-size:14.5px;color:${C.ink2}}
  .d2-best-p b{color:${C.ink};font-weight:800}
  .d2-best-p b.v{font-size:16px}
  .d2-best-p .new{color:#1e8449;font-weight:800}
  .d2-best-p .gap{color:${C.muted}}
  .d2-best-p + .d2-best-p{background:#f3f6f8;border-color:#e3e9ee}
  .d2-best-br{flex-basis:100%;height:0}
  .d2-best-p.mo{background:#f1ebfa;border-color:#ddd0f3}
  .d2-best-p.mo + .d2-best-p.mo{background:#f3f6f8;border-color:#e3e9ee}
  .d2-keys{display:flex;gap:14px;flex-wrap:wrap;font-size:14px;color:${C.ink2};font-weight:650}
  .d2-keys span{display:inline-flex;align-items:center;gap:6px}.d2-keys i{width:10px;height:3px;border-radius:2px;display:inline-block}
  .d2-keys i.sq{height:10px;width:10px;border-radius:3px}
  .d2-line{fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
  .d2-draw{stroke-dasharray:var(--len);animation:d2draw 1.4s cubic-bezier(.3,.6,.2,1) backwards;animation-delay:var(--d,150ms)}
  .d2-area{animation:d2fade 1s ease backwards;animation-delay:.5s}
  .d2-bar{transform-box:fill-box;transform-origin:50% 100%;animation:d2rise .9s cubic-bezier(.2,.7,.2,1) backwards;animation-delay:var(--d,0ms)}
  .d2-bar.neg{transform-origin:50% 0%}
  .d2-hb{transform-box:fill-box;transform-origin:0 50%;animation:d2growx .9s cubic-bezier(.2,.7,.2,1) backwards;animation-delay:var(--d,0ms)}
  .d2-rows{display:flex;flex-direction:column}
  .d2-row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 2px;border-top:1px solid #f0f3f6;font-size:16px}
  .d2-row:first-child{border-top:0}
  .d2-row a,.d2-ev a,.d2-top a{color:${C.ink}!important;text-decoration:none!important;border-bottom:0!important;font-weight:650}.d2-row a:hover{color:${C.brand};text-decoration:underline}
  .d2-row .n{font-weight:800;font-variant-numeric:tabular-nums;white-space:nowrap}
  .d2-na{width:100%;border-collapse:collapse;table-layout:fixed;font-size:16px}
  .d2 table.d2-na th{background:#f8fafb!important;font-size:12px;letter-spacing:.4px;text-transform:uppercase;color:${C.muted};font-weight:800;padding:9px 6px;text-align:center;border-bottom:1px solid #e9eef2;cursor:pointer;user-select:none}
  .d2 table.d2-na th:first-child,.d2-na td:first-child{text-align:left}
  .d2 table.d2-na th.on{color:${C.brand}}
  .d2-na td{padding:10px 6px;border-bottom:1px solid #f1f4f6;text-align:center;font-variant-numeric:tabular-nums;vertical-align:middle;font-weight:700}
  .d2-na td.amz{background:#f3f7fb;font-weight:850}
  .d2-na td.zero{color:#b42d2d}
  .d2-na td a{color:${C.ink}!important;text-decoration:none!important;border-bottom:0!important;font-weight:650}
  .d2-na td small{display:block;font-size:12px;font-weight:600;color:${C.muted}}
  .d2-na .d2-badge{white-space:nowrap}
  #d2natabs{flex:0 0 auto}
  .d2-nabtn{all:unset;white-space:nowrap;cursor:pointer;font-size:14px;font-weight:750;color:${C.brand};background:#eef3f6;border-radius:999px;padding:8px 14px}
  .d2-nabtn.on{background:${C.brand};color:#fff}
  .d2-nabtn:focus-visible,.d2 table.d2-na th:focus-visible{outline:2px solid ${C.brand};outline-offset:2px}
  @media (max-width:900px){#d2-alerts .d2-ch{flex-wrap:wrap}#d2natabs{width:100%}.d2-na,.d2-na tbody{display:block}.d2-na thead{display:none}.d2-na tr{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;padding:12px 0;border-bottom:1px solid #e9eef2}.d2-na td{border:0;padding:6px 4px;border-radius:8px}.d2-na td:first-child,.d2-na td.st{grid-column:1/-1;text-align:left}.d2-na td[data-l]::before{content:attr(data-l);display:block;font-size:11.5px;font-weight:700;color:${C.muted}}}
  .d2-tl{position:relative;padding-left:18px}
  .d2-tl::before{content:"";position:absolute;left:5px;top:6px;bottom:6px;width:2px;background:#eef2f5;border-radius:2px}
  .d2-ev{position:relative;padding:7px 0;font-size:15px;display:flex;justify-content:space-between;gap:10px}
  .d2-ev::before{content:"";position:absolute;left:-17px;top:11px;width:10px;height:10px;border-radius:50%;background:var(--c);box-shadow:0 0 0 3px #fff}
  .d2-ev .w{color:${C.muted};white-space:nowrap;font-size:14px}
  .d2-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:26px 14px;min-height:190px;gap:8px}
  .d2-empty .ill{width:64px;height:64px;border-radius:20px;background:linear-gradient(135deg,#f1f6f8,#e6eff3);display:grid;place-items:center;margin-bottom:4px}
  .d2-empty .ill svg{width:30px;height:30px;color:#7d97a3}
  .d2-empty b{font-size:17px}.d2-empty span{font-size:15px;color:${C.ink2};max-width:340px}
  .d2-empty button{margin-top:6px}
  .d2-periods{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px;margin:4px 0 14px}
  .d2-per .l{overflow:hidden;text-overflow:ellipsis}.d2-per .l span{font-weight:600;color:${C.muted}}
  .d2-per .dl{display:flex;align-items:center;gap:7px;margin-top:6px}.d2-per .dl .d2-delta{margin-top:0}
  .d2-per .dl b{font-size:14px;font-weight:800}.d2-per .dl b.pos{color:#006300}.d2-per .dl b.neg{color:#b42d2d}
  .d2-per.custom{background:repeating-linear-gradient(135deg,#fff,#fff 10px,#fafcfd 10px,#fafcfd 20px)}
  .d2-per.custom.on{background:linear-gradient(180deg,#f2f9fa,#fff)}
  .d2-metrics{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:0;margin:0 0 16px;border:1px solid #e6ecf0;border-radius:14px;overflow:hidden;background:#fbfcfd}
  .d2-met{all:unset;box-sizing:border-box;cursor:pointer;padding:11px 12px 12px;border-left:1px solid #e9eef2;min-width:0;transition:background .2s;position:relative}
  .d2-met:first-child{border-left:0}
  .d2-met:hover{background:#f3f7f9}
  .d2-met.on{background:#fff;box-shadow:inset 0 -3px 0 ${C.brand}}
  .d2-met .l{font-size:13px;font-weight:750;color:${C.ink2};white-space:nowrap;text-transform:none}
  .d2-met .v{font-size:20px;font-weight:850;letter-spacing:-.3px;margin:4px 0 5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .d2-met .d2-delta{margin-top:0}
  .d2-met .p{font-size:13px;color:${C.muted};margin-top:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .d2-note input[type=date]{font:inherit;font-size:15px;padding:6px 8px;border:1px solid #d5e0e6;border-radius:8px;background:#fff;color:${C.ink}}
  .d2-per{all:unset;box-sizing:border-box;cursor:pointer;display:block;border:1px solid #e6ecf0;border-radius:14px;padding:12px 14px;background:#fff;transition:border-color .2s,box-shadow .2s,transform .2s;min-width:0}
  .d2-per:hover{border-color:#c6d4dc;transform:translateY(-1px)}
  .d2-per.on{border-color:${C.brand};background:linear-gradient(180deg,#f2f9fa,#fff);box-shadow:0 8px 20px -14px rgba(13,68,80,.6)}
  .d2-per .l{font-size:14px;font-weight:750;color:${C.ink2};white-space:nowrap}
  .d2-per .v{font-size:28px;font-weight:850;letter-spacing:-.5px;margin-top:4px;white-space:nowrap}
  .d2-per .p{font-size:13px;color:${C.muted};margin-top:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .d2-delta{display:inline-flex;align-items:center;gap:4px;font-size:14px;font-weight:800;border-radius:999px;padding:2px 8px;margin-top:6px;white-space:nowrap}
  .d2-delta.up{background:#e9f7ec;color:#006300}.d2-delta.down{background:#fdecec;color:#b42d2d}.d2-delta.flat{background:#f0f3f6;color:${C.ink2}}
  .d2-note{font-size:14px;color:${C.ink2};background:#f6f9fb;border:1px dashed #d5e0e6;border-radius:12px;padding:9px 12px;margin:-4px 0 14px;display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}
  .d2-tile[data-goto]{cursor:pointer;transition:transform .2s,box-shadow .2s,border-color .2s}
  .d2-tile[data-goto]:hover{transform:translateY(-2px);border-color:#c6d4dc;box-shadow:0 1px 2px rgba(16,24,40,.04),0 18px 36px -18px rgba(16,24,40,.28)}
  .d2-tile .go{font-size:14px;font-weight:750;color:${C.brand};margin-top:8px;opacity:.0;transform:translateX(-4px);transition:opacity .2s,transform .2s}
  .d2-tile[data-goto]:hover .go{opacity:1;transform:none}
  .d2-sk{background:linear-gradient(90deg,#eef2f5 25%,#f8fafb 37%,#eef2f5 63%);background-size:400% 100%;animation:d2sh 1.4s ease infinite;border-radius:10px}
  @keyframes d2sh{0%{background-position:100% 50%}100%{background-position:0 50%}}
  /* Everything is visible at rest and only animates FROM hidden (fill: backwards).
     The cards used to rest at opacity 0 and rely on the animation to show them:
     on the owner's iPhone it never ran, so the dashboard was blank (10/24). */
  @keyframes d2in{from{opacity:0;transform:translateY(14px)}}
  @keyframes d2grow{from{transform:scaleX(0)}}
  @keyframes d2growx{from{transform:scaleX(0)}}
  @keyframes d2rise{from{transform:scaleY(0)}}
  @keyframes d2draw{from{stroke-dashoffset:var(--len)}}
  @keyframes d2fade{from{opacity:0}}
  @keyframes d2pulse{0%{box-shadow:0 0 0 0 rgba(12,163,12,.45)}70%{box-shadow:0 0 0 8px rgba(12,163,12,0)}100%{box-shadow:0 0 0 0 rgba(12,163,12,0)}}
  @media (max-width:1180px){.s8,.s7{grid-column:span 12}.s4,.s5{grid-column:span 12}.d2-hero{grid-template-columns:1fr}.d2-tiles{grid-template-columns:repeat(2,minmax(0,1fr))}}
  @media (max-width:1180px) and (min-width:760px){.s6{grid-column:span 6}}
  @media (max-width:900px){
    .d2,.d2.collapsed{grid-template-columns:1fr;--side:auto}
    .d2-side{position:sticky;top:var(--d2top,0px);z-index:6;min-height:0;flex-direction:row;align-items:center;padding:8px;border-radius:14px;overflow-x:auto}
    .d2-brand,.d2-foot .d2-collapse{display:none}
    .d2-nav{flex-direction:row;flex:0 0 auto}.d2-nav button{padding:8px 12px}.d2-nav button.on::before{display:none}
    .d2.collapsed .d2-lbl{opacity:1;transform:none}
    .d2-foot{border:0;padding:0;flex-direction:row}
  }
  @media (max-width:1180px){.d2-periods{grid-template-columns:repeat(3,minmax(0,1fr))}.d2-metrics{grid-template-columns:repeat(4,minmax(0,1fr))}.d2-met:nth-child(5){border-left:0}.d2-met:nth-child(n+5){border-top:1px solid #e9eef2}}
  @media (max-width:760px){.d2-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.d2-met:nth-child(odd){border-left:0}.d2-met:nth-child(n+3){border-top:1px solid #e9eef2}.d2-periods{grid-template-columns:repeat(2,minmax(0,1fr))}.s6,.s3{grid-column:span 12}.d2-legend{grid-template-columns:repeat(2,minmax(0,1fr))}.d2-hval{font-size:48px}.d2-tiles{grid-template-columns:1fr 1fr;gap:12px}}
  .d2-top10{margin:0 0 16px;border:1px solid #e6ecf0;border-radius:14px;background:#fff;overflow:hidden}
  .d2-top10>summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:10px;padding:12px 16px;font-size:16.5px;font-weight:800;color:${C.ink}}
  .d2-top10>summary::-webkit-details-marker{display:none}
  .d2-top10>summary .chev{transition:transform .25s;color:${C.muted}}.d2-top10[open]>summary .chev{transform:rotate(180deg)}
  .d2-top10>summary .sub{font-size:14px;font-weight:600;color:${C.muted}}
  .d2-top10 .body{padding:0 16px 14px}
  .d2-t10{width:100%;border-collapse:collapse;table-layout:fixed;font-size:15.5px}
  .d2 table.d2-t10 th{background:#f8fafb!important;font-size:12px;letter-spacing:.6px;text-transform:uppercase;color:${C.muted};font-weight:800;padding:8px 6px;text-align:center;border-bottom:1px solid #e9eef2;cursor:pointer;user-select:none}
  .d2 table.d2-t10 th:nth-child(2),.d2-t10 td:nth-child(2){text-align:left}
  .d2 table.d2-t10 th.on{color:${C.brand}}.d2 table.d2-t10 th:hover{color:${C.ink}}
  .d2-t10 td{padding:9px 6px;border-bottom:1px solid #f1f4f6;text-align:center;font-variant-numeric:tabular-nums;vertical-align:middle;overflow-wrap:anywhere}
  .d2-t10 td.n{font-weight:800}
  .d2-t10 .rk{display:inline-grid;place-items:center;width:26px;height:26px;border-radius:50%;background:#eef3f6;font-size:13px;font-weight:850;color:${C.ink2}}
  .d2-t10 tr:nth-child(2) .rk{background:#ff9900;color:#131921}.d2-t10 tr:nth-child(3) .rk{background:#ffc266;color:#131921}.d2-t10 tr:nth-child(4) .rk{background:#ffe0b3;color:#131921}
  .d2-t10 .bar{height:6px;border-radius:3px;background:#eef3f6;margin-top:5px;overflow:hidden}.d2-t10 .bar i{display:block;height:100%;background:${C.blue};border-radius:3px}
  .d2-per .t10{display:inline-block;margin-top:7px;font-size:13px;font-weight:800;color:${C.brand};background:#eaf3f5;border-radius:999px;padding:3px 10px}
  .d2-per .t10:hover{background:#d6eaee}
  @media (max-width:760px){.d2-t10{font-size:14.5px}.d2-t10 col.crk{width:34px!important}.d2-t10 td{padding:9px 3px}.d2-top10 .body{padding:0 8px 12px}.d2-t10 .rk{width:22px;height:22px;font-size:12px}}
  .d2-pullbar{display:flex;gap:14px;align-items:center;border:1.5px solid #9cc7d0;background:#f0f8fa;border-radius:14px;padding:14px 16px;margin:0 0 14px;font-size:16px;color:${C.ink}}
  .d2-spin{width:26px;height:26px;flex:0 0 26px;border-radius:50%;border:3px solid #cfe3e8;border-top-color:${C.brand};animation:d2spin 0.9s linear infinite}
  @keyframes d2spin{to{transform:rotate(360deg)}}
  .d2-pulltrack{height:6px;border-radius:3px;background:#dcebef;margin-top:9px;overflow:hidden;position:relative}
  .d2-pulltrack i{position:absolute;top:0;bottom:0;width:30%;border-radius:3px;background:${C.brand};animation:d2slide 1.6s ease-in-out infinite}
  .d2-pullbar.pro{display:block;padding:14px 16px 12px;box-shadow:0 6px 18px -10px rgba(13,68,80,.35)}
  .d2-pull-head{display:flex;gap:12px;align-items:center}
  .d2-pull-pct{font-size:20px;font-weight:850;color:${C.brand};font-variant-numeric:tabular-nums;min-width:52px;text-align:right}
  .d2-pulltrack.det{height:8px;margin-top:11px;border-radius:4px}
  .d2-pulltrack.det i{position:absolute;left:0;top:0;bottom:0;animation:none;border-radius:4px;transition:width .9s ease;background:linear-gradient(90deg,${C.brand},#1d8a9c);background-size:200% 100%}
  .d2-pulltrack.det i::after{content:'';position:absolute;inset:0;border-radius:4px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.45),transparent);animation:d2shine 1.4s linear infinite}
  @keyframes d2shine{0%{transform:translateX(-100%)}100%{transform:translateX(100%)}}
  .d2-pull-steps{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;font-size:13px}
  .d2-pull-steps span{padding:3px 10px;border-radius:999px;background:#e6f0f3;color:${C.muted};font-weight:700}
  .d2-pull-steps span.now{background:${C.brand};color:#fff}
  .d2-pull-steps span.done{background:#e3f4ea;color:#1e8449}
  .d2-pullbar.ok{border-color:#a8d8bb;background:#f1faf4}.d2-pullbar.ok .d2-pulltrack.det i{background:#1e8449}.d2-pullbar.ok .d2-pulltrack.det i::after{display:none}
  .d2-pullbar.bad{border-color:#f0b7b0;background:#fdf3f2}.d2-pullbar.bad .d2-pulltrack.det i{background:${C.crit}}.d2-pullbar.bad .d2-pulltrack.det i::after{display:none}
  .d2-pull-ic{width:28px;height:28px;flex:0 0 28px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:900;color:#fff;background:#1e8449}
  .d2-pullbar.bad .d2-pull-ic{background:${C.crit}}
  /* THE SALES BAR (owner 11/14: "a cool interactive loading bar … something cool
     and fun"; two tries with a runner on / in a thin bar "got a little worse";
     then a reference: a chunky pill slider filled with a pixel-art scene, lit on
     one side of a glass knob and night on the other). So the bar is a pill
     window onto a pixel desert road: our warehouse at the left, the Amazon building
     at the right. What is still to load is NIGHT; what has loaded is DAY. A
     glass lens with a dollar coin in it rides the edge between them and our
     delivery truck drives right behind it. Tap the truck: it hops. Tap the
     lens: the coin pays out. All our own drawings. Visible at rest; motion
     stops under Reduce Motion. --p = how far it has got (0-100). */
  /* .slim, not .mini: .mini is the app's small-button class, and the Bold look's
     pill rule for it turned this card into an oval that cut off its corners on a
     phone (owner 11/14). */
  .d2-pullbar.slim{padding:9px 14px 9px}
  .d2-pullbar.slim .d2-pull-head{gap:9px}
  .d2-pullbar.slim .d2-pull-tx{flex:1;min-width:0;display:flex;gap:2px 10px;align-items:baseline;flex-wrap:wrap}
  .d2-pullbar.slim .d2-pull-tx b{font-size:15px}
  .d2-pullbar.slim .d2-sub{font-size:13px;margin:0}
  .d2-pullbar.slim .d2-spin{width:16px;height:16px;flex:0 0 16px;border-width:2px}
  .d2-pullbar.slim .d2-pull-ic{width:20px;height:20px;flex:0 0 20px;font-size:12px}
  .d2-pullbar.slim .d2-pull-pct{font-size:16px;min-width:40px}
  .d2-pullbar.slim .d2-pull-steps{margin-top:7px;font-size:11.5px;gap:5px}
  .d2-pullbar.slim .d2-pull-steps span{padding:1px 8px}
  .d2-lane{--p:0;--e:calc(30px + (100% - 60px) * var(--p) / 100);position:relative;height:56px;margin-top:9px;border-radius:28px;overflow:hidden;cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent;
    box-shadow:inset 0 2px 5px rgba(0,0,0,.35),0 0 0 3px #fff,0 0 0 4px #cfdde2,0 6px 14px -8px rgba(13,68,80,.5)}
  .d2-sky{position:absolute;inset:0;image-rendering:pixelated;background-repeat:no-repeat,no-repeat,no-repeat,repeat-x;background-position:left bottom,right bottom,22% 0,left bottom;background-size:auto 100%}
  .d2-sky.night{background-position:left bottom,right bottom,78% 0,left bottom}
  .d2-lane.won .d2-sky.day{clip-path:none}
  .d2-sky.day{clip-path:inset(0 calc(100% - var(--e)) 0 0);transition:clip-path 1s linear}
  .d2-sky.night::after{content:"";position:absolute;inset:0;background:radial-gradient(circle,#fff 0 1px,transparent 1.5px) 7px 6px/46px 23px,radial-gradient(circle,#fff 0 1px,transparent 1.5px) 29px 13px/61px 19px;opacity:.7;animation:d2twinkle 2.2s ease-in-out infinite alternate;height:45%}
  .d2-truck,.d2-lens{position:absolute;transition:left 1s linear;will-change:left}
  .d2-truck{bottom:3px;left:max(4px,calc(var(--e) - 76px));width:48px;height:30px}
  .d2-rj{display:block;width:100%;height:100%}
  .d2-rj.jump{animation:d2jump .5s cubic-bezier(.3,.7,.4,1)}
  .d2-truck svg{display:block;width:100%;height:100%;image-rendering:pixelated;animation:d2bob .22s steps(2) infinite alternate}
  .d2-lens{top:3px;left:calc(var(--e) - 25px);width:50px;height:50px;border-radius:50%;border:2px solid rgba(255,255,255,.85);display:grid;place-items:center;
    background:radial-gradient(circle at 32% 28%,rgba(255,255,255,.75),rgba(255,255,255,.12) 38%,rgba(255,255,255,.04) 70%);backdrop-filter:brightness(1.18) saturate(1.35) blur(.4px);-webkit-backdrop-filter:brightness(1.18) saturate(1.35) blur(.4px);
    box-shadow:0 3px 10px rgba(0,0,0,.35),inset 0 -6px 12px rgba(255,255,255,.18),inset 0 0 0 1px rgba(0,0,0,.08)}
  .d2-lens svg{width:24px;height:24px;display:block;animation:d2coin 1.1s ease-in-out infinite}
  .d2-lens.hit svg{animation:d2flip .5s ease-out}
  .d2-plus{position:absolute;top:2px;transform:translateX(-50%);font-size:14px;font-weight:900;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.6);pointer-events:none;animation:d2plus .8s ease-out forwards}
  .d2-lane.won .d2-truck svg{animation:none}
  .d2-lane.won .d2-rj{animation:d2jump .5s cubic-bezier(.3,.7,.4,1) 2}
  .d2-burst{position:absolute;right:30px;top:24px;width:0;height:0;pointer-events:none}
  .d2-burst b{position:absolute;width:7px;height:7px;background:#ffc93c;border:1.5px solid #d99a00;animation:d2burst .9s ease-out forwards;animation-delay:.15s;opacity:0}
  @keyframes d2bob{from{transform:translateY(0)}to{transform:translateY(-1px)}}
  @keyframes d2twinkle{from{opacity:.35}to{opacity:.85}}
  @keyframes d2coin{0%,100%{transform:scaleX(1)}25%,75%{transform:scaleX(.25)}50%{transform:scaleX(1)}}
  @keyframes d2flip{0%{transform:translateY(0) rotate(0)}50%{transform:translateY(-10px) rotate(180deg)}100%{transform:translateY(0) rotate(360deg)}}
  @keyframes d2jump{0%,100%{transform:translateY(0)}45%{transform:translateY(-12px) rotate(-6deg)}}
  @keyframes d2plus{0%{opacity:1;transform:translate(-50%,0)}100%{opacity:0;transform:translate(-50%,-18px)}}
  @keyframes d2burst{0%{opacity:1;transform:translate(0,0) scale(1)}100%{opacity:0;transform:translate(var(--x),var(--y)) scale(.4)}}
  @media (prefers-reduced-motion:reduce){.d2-lane *,.d2-lane *::after{animation:none!important}.d2-truck,.d2-lens,.d2-sky.day{transition:none}}
  .d2-btn.busy{opacity:.6;cursor:progress}
  @keyframes d2slide{0%{left:-30%}100%{left:100%}}
  @media (prefers-reduced-motion:reduce){.d2 *,.d2 *::before{animation-duration:1ms!important;animation-delay:0ms!important;transition:none!important}}
  `;
  function injectCss() { if (document.getElementById('d2css')) return; const s = document.createElement('style'); s.id = 'd2css'; s.textContent = CSS; document.head.appendChild(s); }

  // ---------- icons (stroke, 24 grid) ----------
  const I = {
    overview: '<path d="M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z"/>',
    box: '<path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>',
    chart: '<path d="M4 19V5"/><path d="M4 19h16"/><path d="M8 15l4-4 3 3 5-6"/>',
    ops: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z"/>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>',
    chev: '<path d="M15 18l-6-6 6-6"/>',
    back: '<path d="M3 12h18M3 6h18M3 18h18"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>',
    inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z"/>',
    truck: '<path d="M1 3h15v13H1z"/><path d="M16 8h4l3 3v5h-7z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/>',
    alert: '<path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    off: '<circle cx="12" cy="12" r="10"/><path d="M4.9 4.9l14.2 14.2"/>',
    dollar: '<path d="M12 1v22"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>'
  };
  const svg = (k, extra) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' + (extra || '') + '>' + I[k] + '</svg>';

  // ---------- small pieces ----------
  const sk = (h, w, mt) => '<div class="d2-sk" style="height:' + h + 'px;width:' + (w || '100%') + ';margin-top:' + (mt || 0) + 'px"></div>';
  const skChart = h => '<div style="display:flex;align-items:flex-end;gap:10px;height:' + h + 'px;padding-top:10px">' +
    [55, 72, 40, 86, 64, 92, 70, 58, 80, 66].map(p => '<div class="d2-sk" style="flex:1;height:' + p + '%"></div>').join('') + '</div>';
  function empty(icon, title, text, action) {
    return '<div class="d2-empty"><div class="ill">' + svg(icon) + '</div><b>' + E(title) + '</b><span>' + E(text) + '</span>' +
      (action ? '<button class="d2-btn ghost" data-go="' + E(action.go) + '">' + E(action.label) + '</button>' : '') + '</div>';
  }
  function countUp(el, to, fmt) {
    if (!el) return;
    if (REDUCED || !isFinite(to)) { el.textContent = fmt(to); return; }
    const t0 = performance.now(), dur = 1100;
    const step = t => { const p = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - p, 3); el.textContent = fmt(to * e); if (p < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  }
  function niceTicks(max, n) {
    if (!(max > 0)) return [0, 1];
    const raw = max / n, mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / mag;
    const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
    const out = []; for (let v = 0; v <= max + step * 0.001; v += step) out.push(v);
    if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
    return out;
  }
  function tipAt(card, html, x, y) {
    let t = card.querySelector('.d2-tip'); if (!t) { t = document.createElement('div'); t.className = 'd2-tip'; card.appendChild(t); }
    t.innerHTML = html; t.classList.add('on');
    const cw = card.clientWidth, tw = t.offsetWidth;
    t.style.left = Math.max(8, Math.min(cw - tw - 8, x - tw / 2)) + 'px'; t.style.top = Math.max(8, y - t.offsetHeight - 14) + 'px';
  }
  function tipOff(card) { const t = card.querySelector('.d2-tip'); if (t) t.classList.remove('on'); }
  const tipRow = (color, label, val) => '<div class="r"><i style="background:' + color + '"></i>' + E(label) + '&nbsp; <b>' + E(val) + '</b></div>';

  // ---------- charts ----------
  // Line/area: one axis, 2px lines, end dots ringed in the surface, area wash
  // on the first series only, crosshair + tooltip.
  function lineChart(box, o) {
    const W = Math.max(260, box.clientWidth), H = o.h || 230, L = 44, R = 16, T = 10, B = 26;
    const n = o.labels.length, all = o.series.flatMap(s => s.values).filter(v => v != null), max = Math.max(1, ...all);
    const ticks = niceTicks(max, 4), top = ticks[ticks.length - 1];
    const x = i => L + (n <= 1 ? (W - L - R) / 2 : i * (W - L - R) / (n - 1)), y = v => T + (H - T - B) * (1 - v / top);
    let g = '';
    ticks.forEach(t => { g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(t) + '" y2="' + y(t) + '" stroke="' + (t === 0 ? C.base : C.grid) + '" stroke-width="1"/><text x="' + (L - 8) + '" y="' + (y(t) + 4) + '" text-anchor="end" font-size="11" fill="' + C.muted + '" style="font-variant-numeric:tabular-nums">' + E(o.fmtAxis ? o.fmtAxis(t) : compact(t)) + '</text>'; });
    const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 70))));
    o.labels.forEach((lb, i) => { if ((i % every === 0 && n - 1 - i >= every * 0.75) || i === n - 1) g += '<text x="' + x(i) + '" y="' + (H - 6) + '" text-anchor="' + (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle') + '" font-size="11" fill="' + C.muted + '">' + E(o.fmtLabel ? o.fmtLabel(lb) : lb) + '</text>'; });
    let paths = '';
    o.series.forEach((s, si) => {
      const pts = s.values.map((v, i) => v == null ? null : [x(i), y(v)]).filter(Boolean);
      const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
      if (si === 0 && o.area !== false && pts.length > 1) paths += '<path class="d2-area" d="' + d + ' L' + pts[pts.length - 1][0] + ' ' + y(0) + ' L' + pts[0][0] + ' ' + y(0) + 'Z" fill="' + s.color + '" fill-opacity=".10"/>';
      paths += '<path class="d2-line ' + (REDUCED ? '' : 'd2-draw') + '" data-s="' + si + '" d="' + d + '" stroke="' + s.color + '" style="--d:' + (150 + si * 180) + 'ms' + (s.width ? ';stroke-width:' + s.width : '') + '"/>';
      const last = pts[pts.length - 1];
      if (last) paths += '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="4.5" fill="' + s.color + '" stroke="#fff" stroke-width="2" class="d2-area"/>';
    });
    box.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + E(o.aria || '') + '">' + g + paths +
      '<line class="xh" x1="0" x2="0" y1="' + T + '" y2="' + (H - B) + '" stroke="' + C.base + '" stroke-width="1" opacity="0"/>' +
      o.series.map((s, si) => '<circle class="hd' + si + '" r="4.5" fill="' + s.color + '" stroke="#fff" stroke-width="2" opacity="0"/>').join('') +
      '<rect x="' + L + '" y="0" width="' + (W - L - R) + '" height="' + H + '" fill="transparent" class="hit"/></svg>';
    box.querySelectorAll('.d2-draw').forEach(p => { try { p.style.setProperty('--len', Math.ceil(p.getTotalLength()) + 1); } catch (e) {} });
    const sv = box.querySelector('svg'), hit = box.querySelector('.hit'), xh = box.querySelector('.xh'), card = box.closest('.d2-card');
    const move = ev => {
      const r = sv.getBoundingClientRect(), mx = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left;
      const i = Math.max(0, Math.min(n - 1, Math.round((mx - L) / ((W - L - R) / Math.max(1, n - 1)))));
      xh.setAttribute('x1', x(i)); xh.setAttribute('x2', x(i)); xh.setAttribute('opacity', 1);
      o.series.forEach((s, si) => { const c = sv.querySelector('.hd' + si), v = s.values[i]; if (v == null) { c.setAttribute('opacity', 0); return; } c.setAttribute('cx', x(i)); c.setAttribute('cy', y(v)); c.setAttribute('opacity', 1); });
      const cr = card.getBoundingClientRect(), ys = o.series.map(s => s.values[i]).filter(v => v != null).map(y);
      tipAt(card, '<div style="color:#9fb3bd;font-size:13px;margin-bottom:3px">' + E(o.fmtLabel ? o.fmtLabel(o.labels[i]) : o.labels[i]) + '</div>' + o.series.map(s => tipRow(s.color, s.name, s.values[i] == null ? '—' : (o.fmt || n0)(s.values[i]))).join('') + (o.tipExtra ? o.tipExtra(i) : ''), r.left - cr.left + x(i), r.top - cr.top + (ys.length ? Math.min(...ys) : H / 2));
    };
    const out = () => { xh.setAttribute('opacity', 0); o.series.forEach((s, si) => sv.querySelector('.hd' + si).setAttribute('opacity', 0)); tipOff(card); };
    hit.addEventListener('mousemove', move); hit.addEventListener('touchstart', move, { passive: true }); hit.addEventListener('mouseleave', out);
  }
  // Columns (grouped when several series): ≤24px, 4px rounded data end,
  // square at the baseline, 2px surface gap between neighbours; negatives
  // hang below the baseline.
  function columnChart(box, o) {
    const W = Math.max(260, box.clientWidth), H = o.h || 230, L = 48, R = 10, T = 12, B = 26;
    const n = o.labels.length, k = o.series.length, all = o.series.flatMap(s => s.values);
    const maxV = Math.max(0, ...all), minV = Math.min(0, ...all);
    const ticks = niceTicks(Math.max(maxV, -minV) || 1, 4), top = maxV > 0 ? ticks[ticks.length - 1] : 0;
    const bot = minV < 0 ? -niceTicks(-minV, 2).slice(-1)[0] : 0, span = (top - bot) || 1;
    const y = v => T + (H - T - B) * (top - v) / span;
    const band = (W - L - R) / Math.max(1, n), bw = Math.min(24, Math.max(2, (band * 0.62 - (k - 1) * 2) / k)), groupW = k * bw + (k - 1) * 2;
    let g = '';
    const tickVals = [...new Set([...ticks.filter(t => t <= top), ...(bot < 0 ? [bot, bot / 2] : [])])].sort((a, b) => a - b);
    tickVals.forEach(t => { g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(t) + '" y2="' + y(t) + '" stroke="' + (t === 0 ? C.base : C.grid) + '"/><text x="' + (L - 8) + '" y="' + (y(t) + 4) + '" text-anchor="end" font-size="11" fill="' + C.muted + '" style="font-variant-numeric:tabular-nums">' + E((o.fmtAxis || compact)(t)) + '</text>'; });
    const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 56))));
    let bars = '';
    o.labels.forEach((lb, i) => {
      const gx = L + i * band + (band - groupW) / 2;
      if ((i % every === 0 && n - 1 - i >= every * 0.75) || i === n - 1) g += '<text x="' + (L + i * band + band / 2) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="11" fill="' + C.muted + '">' + E(o.fmtLabel ? o.fmtLabel(lb) : lb) + '</text>';
      o.series.forEach((s, si) => {
        const v = s.values[i] || 0, bx = gx + si * (bw + 2), y0 = y(0), y1 = y(v), h = Math.abs(y1 - y0);
        if (h < 0.5) return;
        const r = Math.min(4, h, bw / 2), neg = v < 0;
        const d = neg
          ? 'M' + bx + ' ' + y0 + 'H' + (bx + bw) + 'V' + (y1 - r) + 'Q' + (bx + bw) + ' ' + y1 + ' ' + (bx + bw - r) + ' ' + y1 + 'H' + (bx + r) + 'Q' + bx + ' ' + y1 + ' ' + bx + ' ' + (y1 - r) + 'Z'
          : 'M' + bx + ' ' + y0 + 'V' + (y1 + r) + 'Q' + bx + ' ' + y1 + ' ' + (bx + r) + ' ' + y1 + 'H' + (bx + bw - r) + 'Q' + (bx + bw) + ' ' + y1 + ' ' + (bx + bw) + ' ' + (y1 + r) + 'V' + y0 + 'Z';
        bars += '<path class="d2-bar' + (neg ? ' neg' : '') + '" d="' + d + '" fill="' + s.color + '" style="--d:' + (i * 45 + si * 70) + 'ms"/>';
      });
      bars += '<rect class="hb" data-i="' + i + '" x="' + (L + i * band) + '" y="' + T + '" width="' + band + '" height="' + (H - T - B) + '" fill="transparent"/>';
    });
    box.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + E(o.aria || '') + '">' + g + bars + '</svg>';
    const sv = box.querySelector('svg'), card = box.closest('.d2-card');
    sv.querySelectorAll('.hb').forEach(rc => {
      rc.addEventListener('mousemove', () => {
        const i = +rc.dataset.i, r = sv.getBoundingClientRect(), cr = card.getBoundingClientRect();
        sv.querySelectorAll('.hb').forEach(z => z.setAttribute('fill', 'transparent')); rc.setAttribute('fill', 'rgba(13,68,80,.04)');
        tipAt(card, '<div style="color:#9fb3bd;font-size:13px;margin-bottom:3px">' + E(o.fmtLabel ? o.fmtLabel(o.labels[i]) : o.labels[i]) + '</div>' + o.series.map(s => tipRow(s.color, s.name, s.values[i] == null ? '—' : (o.fmt || n0)(s.values[i]))).join('') + (o.tipExtra ? o.tipExtra(i) : ''),
          r.left - cr.left + L + i * band + band / 2, r.top - cr.top + Math.min(...o.series.map(s => y(Math.max(0, s.values[i] || 0)))));
      });
      rc.addEventListener('mouseleave', () => { rc.setAttribute('fill', 'transparent'); tipOff(card); });
    });
  }
  // Horizontal bars, one series (slot 1), value at the tip.
  function hBars(box, items, o) {
    const max = Math.max(1, ...items.map(i => i.value));
    box.innerHTML = '<div style="display:flex;flex-direction:column;gap:11px">' + items.map((it, i) =>
      '<div><div style="display:flex;justify-content:space-between;gap:10px;font-size:15px;margin-bottom:5px"><span style="min-width:0;font-weight:650;line-height:1.5' + (it.html ? '' : ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap') + '" title="' + E(it.title || it.label) + '">' + (it.html || E(it.label)) + '</span><b style="font-variant-numeric:tabular-nums">' + E((o.fmt || n0)(it.value)) + '</b></div>' +
      '<svg width="100%" height="8" preserveAspectRatio="none" viewBox="0 0 100 8"><rect x="0" y="0" width="100" height="8" rx="4" fill="#eef3f6"/><rect class="d2-hb" x="0" y="0" width="' + (100 * it.value / max).toFixed(2) + '" height="8" rx="4" fill="' + C.blue + '" style="--d:' + (i * 70) + 'ms"/></svg></div>').join('') + '</div>';
  }
  function sparkline(box, values, color) {
    const W = Math.max(120, box.clientWidth), H = 46, n = values.length, max = Math.max(1, ...values), min = Math.min(...values);
    const x = i => 2 + i * (W - 8) / Math.max(1, n - 1), y = v => 4 + (H - 10) * (1 - (v - min) / Math.max(1, max - min));
    const d = values.map((v, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1)).join(' ');
    box.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '"><path class="d2-area" d="' + d + ' L' + x(n - 1) + ' ' + H + ' L' + x(0) + ' ' + H + 'Z" fill="' + color + '" fill-opacity=".10"/><path class="d2-line ' + (REDUCED ? '' : 'd2-draw') + '" d="' + d + '" stroke="' + color + '"/><circle cx="' + x(n - 1) + '" cy="' + y(values[n - 1]) + '" r="4" fill="' + color + '" stroke="#fff" stroke-width="2" class="d2-area"/></svg>';
    box.querySelectorAll('.d2-draw').forEach(p => { try { p.style.setProperty('--len', Math.ceil(p.getTotalLength()) + 1); } catch (e) {} });
  }

  // ---------- data ----------
  async function inventory() {
    const [prods, fc, iv, sc] = await Promise.all([
      api('/api/products').catch(() => null),
      window._fbaData ? Promise.resolve(null) : api('/api/cache/fba_inventory').catch(() => null),
      window._fbaPrices ? Promise.resolve(null) : ownerApi('/api/cache/inventory_value').catch(() => null),
      window._stockCosts ? Promise.resolve(null) : ownerApi('/api/stock-costs').catch(() => null)
    ]);
    if (sc && sc.ok) { window._stockCosts = sc.cost; window._stockCostBottles = sc.missingBottles || {}; state.costErr = null; }
    else if (!window._stockCosts) {
      // One failed request (a redeploy's 502, a dropped phone connection) used
      // to hide "At cost" and its list until a full reload (owner 10/28:
      // "now its not letting me add the missing costs"). Try once more, then
      // say why, with a Try again button.
      const again = await ownerApi('/api/stock-costs').catch(e => ({ error: e.message || String(e) }));
      if (again && again.ok) { window._stockCosts = again.cost; window._stockCostBottles = again.missingBottles || {}; state.costErr = null; }
      else state.costErr = (again && again.error) || (sc && sc.error) || 'no reply';
    }   // what each unit cost us, for "at cost" (owner 10/27)
    if (Array.isArray(prods)) products = prods;   // the page's live product list (fresh counts)
    if (fc && fc.cached && fc.data) {
      window._fbaData = Array.isArray(fc.data) ? fc.data : (fc.data.items || []);
      window._fbaSort = window._fbaSort || { col: 'grand_total', dir: -1 };
      window._fbaLoadedAt = new Date(fc.updated_at);
    }
    if (iv) { const m = {}; for (const v of ((iv.cached && Array.isArray(iv.data)) ? iv.data : [])) if (v.amazon_price) m[v.asin] = parseFloat(v.amazon_price); window._fbaPrices = m; }
    if (!window._fbaData) return null;
    fbaNormalize();
    const rows = window._fbaData, V = fbaRowValues(rows);
    const t = { w: 0, pp: 0, pr: 0, t: 0, f: 0, g: 0 };
    rows.forEach(x => { t.w += x.warehouse || 0; t.pp += x.pending_prep || 0; t.pr += x.prepped || 0; t.t += x.transit || 0; t.f += x.fba_total || 0; t.g += x.grand_total || 0; });
    return { t, V, at: window._fbaLoadedAt };
  }

  // ---------- render ----------
  let state = null, ro = null;
  const SECTIONS = [['overview', 'Overview', 'overview'], ['inventory', 'Inventory', 'box'], ['sales', 'Sales & money', 'chart'], ['ops', 'Operations', 'ops'], ['alerts', 'Alerts', 'bell']];

  function shell() {
    const collapsed = store.get('d2Side') === '1';
    const now = new Date(), hr = now.getHours(), hello = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
    return '<div class="d2' + (collapsed ? ' collapsed' : '') + '" id="d2root">' +
      '<aside class="d2-side"><div class="d2-brand"><div class="d2-logo">E</div><div class="d2-lbl"><b>Elevate</b><span>Business overview</span></div></div>' +
      '<nav class="d2-nav">' + SECTIONS.map((s, i) => '<button data-sec="' + s[0] + '" class="' + (i ? '' : 'on') + '" title="' + s[1] + '">' + svg(s[2]) + '<span class="d2-lbl">' + s[1] + '</span></button>').join('') + '</nav>' +
      '<div class="d2-foot"><button data-act="classic" title="Back to the classic dashboard">' + svg('back') + '<span class="d2-lbl">Classic view</span></button>' +
      '<button class="d2-collapse" data-act="collapse" title="Collapse / expand">' + svg('chev', ' class="d2-chev"') + '<span class="d2-lbl">Collapse</span></button></div></aside>' +
      '<main class="d2-main">' +
      '<div class="d2-head"><div><h2>' + hello + '</h2><p>' + E(now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })) + ' · everything from the warehouse floor to Amazon, in one place</p></div>' +
      '<div style="display:flex;gap:8px;align-items:center"><span class="d2-live"><span class="d2-dot"></span><span id="d2upd">Live</span></span><button class="d2-btn" data-act="refresh">' + svg('refresh', ' style="width:14px;height:14px;vertical-align:-2px;margin-right:6px"') + 'Refresh</button></div></div>' +
      // gross sales first (owner), then what the inventory is worth
      // gross sales
      '<section id="d2-overview" class="d2-card s12" style="--d:40ms"><div class="d2-ch"><div><h3>Gross sales</h3><div class="d2-sub">Ordered product sales, like Amazon’s app · Pacific time · pending orders included · history refreshes itself every morning</div></div>' +
      '<div style="display:flex;gap:10px;align-items:center"><span class="d2-meta" id="d2sasof"></span><button class="d2-btn ghost" data-act="sales-quick" id="d2squick">' + svg('refresh', ' style="width:13px;height:13px;vertical-align:-2px;margin-right:5px"') + 'Update today</button></div></div>' +
      '<div id="d2periods" class="d2-periods">' + [0, 1, 2, 3, 4, 5].map(() => '<div class="d2-per" style="cursor:default">' + sk(12, '60%') + sk(24, '75%', 8) + sk(16, '55%', 8) + '</div>').join('') + '</div>' +
      '<div id="d2pull"></div><div id="d2snote"></div><div id="d2metrics" class="d2-metrics"></div><div id="d2top10"></div><div id="d2best" class="d2-best"></div><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:10px;flex-wrap:wrap"><div class="d2-sub" id="d2stitle"></div><div class="d2-keys" id="d2skeys"></div></div><div class="d2-chart" id="d2sales">' + skChart(240) + '</div></section>' +
      // overview: hero
      '<section id="d2-value" class="d2-card d2-hero s12" style="--d:90ms"><div><div class="d2-eyebrow">Total retail value</div><div class="d2-hval" id="d2hv">' + sk(52, '70%') + '</div><div class="d2-hsub" id="d2hs">' + sk(14, '60%') + '</div><div id="d2spark" style="margin-top:14px;height:46px">' + sk(46) + '</div></div>' +
      '<div><div style="display:flex;justify-content:space-between;align-items:baseline"><div class="d2-eyebrow">Where every unit is</div><div class="d2-meta" id="d2pipeat"></div></div><div id="d2pipe">' + sk(16, '100%', 10) + '<div class="d2-legend" style="margin-top:18px">' + [1, 2, 3, 4, 5].map(() => '<div>' + sk(12, '70%') + sk(22, '80%', 8) + sk(11, '60%', 6) + '</div>').join('') + '</div></div></div></section>' +
      // tiles
      '<div class="d2-tiles" id="d2tiles">' + [0, 1, 2, 3].map(i => '<div class="d2-card d2-tile" style="--d:' + (120 + i * 60) + 'ms">' + sk(14, '55%') + sk(30, '40%', 12) + sk(11, '70%', 8) + '</div>').join('') + '</div>' +
      // inventory
      '<section id="d2-inventory" class="d2-card s8" style="--d:220ms"><div class="d2-ch"><div><h3>Units at Amazon</h3><div class="d2-sub">Daily snapshot from each FBA Inventory pull · last 90 days</div></div><div class="d2-keys" id="d2fbakeys"></div></div><div class="d2-chart" id="d2fba">' + skChart(230) + '</div></section>' +
      '<section class="d2-card s4" style="--d:280ms"><div class="d2-ch"><div><h3>Top sellers</h3><div class="d2-sub" id="d2topsub">Units sold</div></div></div><div id="d2top" class="d2-top">' + [0, 1, 2, 3, 4, 5].map(() => sk(12, '70%', 6) + sk(8, '100%', 7)).join('') + '</div></section>' +
      // sales
      '<section id="d2-sales" class="d2-card s6" style="--d:320ms"><div class="d2-ch"><div><h3>Units sold per week</h3><div class="d2-sub">From Amazon settlements · last 12 weeks</div></div><div class="d2-meta" id="d2wkmeta"></div></div><div class="d2-chart" id="d2wk">' + skChart(220) + '</div></section>' +
      '<section class="d2-card s6" style="--d:360ms"><div class="d2-ch"><div><h3>Monthly P&amp;L</h3><div class="d2-sub">Net sales vs. net profit · last 6 months</div></div><div class="d2-keys" id="d2pnlkeys"></div></div><div class="d2-chart" id="d2pnl">' + skChart(220) + '</div></section>' +
      // ops
      '<section id="d2-ops" class="d2-card s8" style="--d:400ms"><div class="d2-ch"><div><h3>Warehouse flow</h3><div class="d2-sub">Units received, prepped and shipped per day · last 30 days</div></div><div class="d2-keys" id="d2flowkeys"></div></div><div class="d2-chart" id="d2flow">' + skChart(230) + '</div></section>' +
      '<section class="d2-card s4" style="--d:440ms"><div class="d2-ch"><div><h3>Amazon deposits</h3><div class="d2-sub">Last settlements paid out</div></div><div class="d2-meta" id="d2depmeta"></div></div><div class="d2-chart" id="d2dep">' + skChart(230) + '</div></section>' +
      // alerts
      '<section id="d2-alerts" class="d2-card s12" style="--d:480ms"><div class="d2-ch"><div><h3>Needs attention</h3><div class="d2-sub" id="d2nasub">Stock here and at Amazon, best sellers first</div></div><div id="d2natabs" style="display:flex;gap:8px;flex-wrap:wrap"></div></div><div id="d2alerts">' + [0, 1, 2, 3, 4].map(() => sk(14, '100%', 14)).join('') + '</div></section>' +
      '<section class="d2-card s12" style="--d:520ms"><div class="d2-ch"><div><h3>Recent activity</h3><div class="d2-sub" id="d2actsub">What moved in the warehouse</div></div></div><div id="d2act">' + [0, 1, 2, 3, 4].map(() => sk(14, '100%', 14)).join('') + '</div></section>' +
      '</main></div>';
  }

  function paintInventory(inv) {
    const hv = document.getElementById('d2hv'), hs = document.getElementById('d2hs'), pipe = document.getElementById('d2pipe');
    if (!hv) return;
    if (!inv) {
      hv.textContent = '—'; hs.textContent = 'No FBA Inventory pull yet';
      pipe.innerHTML = empty('box', 'No inventory snapshot yet', 'Pull FBA Inventory once and this shows every unit — shelf, prep, on the way and at Amazon — with its retail value.', { go: 'fbainv', label: 'Open FBA Inventory' });
      return;
    }
    const { t, V } = inv, hasV = V && V.havePrices;
    hv.textContent = '$0'; countUp(hv, hasV ? V.grandTotal : t.g, v => hasV ? '$' + n0(v) : n0(v));
    hs.innerHTML = '<b>' + n0(t.g) + '</b> units across the shelf, prep, transit and Amazon' + (hasV ? '' : ' · <span style="color:' + C.serious + '">no prices yet — values hidden</span>')
      // what the same units cost us (owner 10/27)
      + (V.haveCosts ? '<div style="margin-top:6px">At cost: <b style="font-size:20px;color:' + C.ink + '">$' + n0(V.costTotal) + '</b> · what you paid for them' + '</div>' + (V.costMissing && typeof stockCostMissingHtml === 'function' ? '<div style="margin-top:4px;font-size:14px;max-height:340px;overflow:auto">' + stockCostMissingHtml(V) + '</div>' : '')
        : state.costErr ? '<div style="margin-top:6px;color:' + C.serious + '">At cost couldn’t load (' + E(state.costErr) + ') <button class="d2-btn ghost" data-act="cost-retry" style="margin-left:6px">Try again</button></div>' : '');
    const segs = [['Available', t.w, V.availValue, C.blue, V.availCost], ['Pending prep', t.pp, V.pendingValue, C.orange, V.pendingCost], ['Prepped', t.pr, V.preppedValue, C.aqua, V.preppedCost], ['In transit', t.t, V.transitValue, C.yellow, V.transitCost], ['At FBA', t.f, V.fbaValue, C.magenta, V.fbaCost]];
    const tot = Math.max(1, t.g);
    document.getElementById('d2pipeat').textContent = inv.at ? 'Amazon counts ' + dShort(inv.at.toISOString().slice(0, 10)) : '';
    pipe.innerHTML = '<div class="d2-pipe">' + segs.filter(s => s[1] > 0).map((s, i) => '<i title="' + E(s[0] + ': ' + n0(s[1]) + ' units') + '" style="flex:' + s[1] / tot + ';background:' + s[3] + ';--d:' + (200 + i * 120) + 'ms"></i>').join('') + '</div>' +
      '<div class="d2-legend">' + segs.map(s => '<div class="d2-lg"><div class="k"><i style="background:' + s[3] + '"></i>' + s[0] + '</div><div class="v" data-c="' + s[1] + '">0</div><div class="m">' + (hasV ? money(s[2]) + ' retail' : Math.round(100 * s[1] / tot) + '% of units') + (V.haveCosts ? '<br>' + money(s[4]) + ' cost' : '') + '</div></div>').join('') + '</div>';
    pipe.querySelectorAll('.v[data-c]').forEach(el => countUp(el, +el.dataset.c, n0));
  }
  function paintTiles(d) {
    const box = document.getElementById('d2tiles'); if (!box) return;
    const GO = ['checkin', 'transit', 'onhand-low', 'onhand-out'], GOTXT = ['Open Order Check-In →', 'Open In Transit →', 'Show low stock in On Hand →', 'Show out of stock in On Hand →'];
    const tile = (i, label, icon, tone, value, foot) => '<div class="d2-card d2-tile" role="button" tabindex="0" data-goto="' + GO[i] + '" style="--d:' + (120 + i * 60) + 'ms"><div class="t">' + label + '<span class="d2-ico" style="background:' + tone[0] + ';color:' + tone[1] + '">' + svg(icon) + '</span></div><div class="v" data-c="' + value + '">0</div><div class="f">' + foot + '</div><div class="go">' + GOTXT[i] + '</div></div>';
    if (!d) { box.innerHTML = '<div class="d2-card s12" style="grid-column:1/-1">' + empty('alert', 'Counts didn’t load', 'The warehouse summary couldn’t be reached. Refresh to try again.', null) + '</div>'; return; }
    const okT = ['#e9f7ec', '#0b7a0b'], warnT = ['#fff5e0', '#a86b00'], badT = ['#fdecec', '#b42d2d'], infoT = ['#e8f1fc', '#1f5fae'];
    box.innerHTML =
      tile(0, 'Invoices to check in', 'inbox', d.pendingInvoices ? infoT : okT, d.pendingInvoices || 0, d.pendingUnits ? n0(d.pendingUnits) + ' units on the way from Cosmoprof' : 'Nothing waiting — all caught up') +
      tile(1, 'Open FBA shipments', 'truck', infoT, d.openShipments || 0, 'Shipped, waiting for Amazon to receive') +
      tile(2, 'Low stock', 'alert', d.lowStock ? warnT : okT, d.lowStock || 0, d.lowStock ? '20 units or fewer on the shelf' : 'Every product above 20 units') +
      tile(3, 'Out of stock', 'off', d.outStock ? badT : okT, d.outStock || 0, (d.skus ? n0(d.skus) + ' SKUs tracked' : 'Products with none on the shelf'));
    box.querySelectorAll('.v[data-c]').forEach(el => countUp(el, +el.dataset.c, n0));
  }
  function paintFbaTrend(x) {
    const box = document.getElementById('d2fba'); if (!box) return;
    const rows = (x && x.fbaDaily) || [];
    if (rows.length < 2) {
      box.innerHTML = empty('chart', rows.length ? 'One day recorded — the line starts tomorrow' : 'Your history starts with the next pull', 'Every FBA Inventory pull saves a daily snapshot. After two days you’ll see units at Amazon and on the way, over time.', { go: 'fbainv', label: 'Open FBA Inventory' });
      document.getElementById('d2spark').innerHTML = '<div class="d2-sub" style="padding-top:14px">Trend appears after two FBA pulls</div>';
      return;
    }
    const keys = document.getElementById('d2fbakeys');
    keys.innerHTML = '<span><i style="background:' + C.blue + '"></i>At Amazon</span><span><i style="background:' + C.orange + '"></i>Inbound</span>';
    const draw = () => lineChart(box, { labels: rows.map(r => r.day), fmtLabel: dShort, aria: 'Units at Amazon and inbound by day',
      series: [{ name: 'At Amazon', color: C.blue, values: rows.map(r => r.onhand) }, { name: 'Inbound', color: C.orange, values: rows.map(r => r.inbound) }] });
    draw(); box._draw = draw;
    const sp = document.getElementById('d2spark'); sparkline(sp, rows.map(r => r.onhand + r.inbound), C.blue);
  }
  function paintTop(x) {
    // Fallback only: the card follows the chosen period once that loads (paintTopCard).
    const box = document.getElementById('d2top'); if (!box || state.topCardLive) return;
    const items = (x && x.topSellers) || [];
    if (!items.length) { box.innerHTML = empty('chart', 'No sales pulled yet', 'Load Velocity once and your best sellers line up here, by units sold.', { go: 'velocity', label: 'Open Velocity' }); return; }
    document.getElementById('d2topsub').textContent = 'Units sold' + (x.topSellersDays ? ' · last ' + x.topSellersDays + ' days' : '');
    hBars(box, items.map(i => ({ label: shortName(i.name || i.asin), html: sized(i.asin, i.name), title: i.name, value: i.sold })), {});
  }
  function paintWeekly(x) {
    const box = document.getElementById('d2wk'); if (!box) return;
    const rows = (x && x.salesWeekly) || [];
    if (!rows.length) { box.innerHTML = empty('dollar', 'No settlements imported yet', 'Import Amazon settlements in Data Sources and weekly units sold chart themselves here.', { go: 'fsrc', label: 'Open Data Sources' }); return; }
    const units = rows.reduce((t, r) => t + r.units, 0), sales = rows.reduce((t, r) => t + r.sales, 0);
    document.getElementById('d2wkmeta').textContent = n0(units) + ' units · ' + money(sales);
    const draw = () => columnChart(box, { labels: rows.map(r => r.week), fmtLabel: dShort, aria: 'Units sold per week', series: [{ name: 'Units sold', color: C.blue, values: rows.map(r => r.units) }] });
    draw(); box._draw = draw;
  }
  function paintPnl(p) {
    const box = document.getElementById('d2pnl'); if (!box) return;
    const months = ((p && p.months) || []).filter(m => m.hasData);
    if (!months.length) { box.innerHTML = empty('dollar', 'No P&L months yet', 'Once settlements are in, each month’s net sales and net profit show here side by side.', { go: 'fpnl', label: 'Open P&L' }); return; }
    document.getElementById('d2pnlkeys').innerHTML = '<span><i class="sq" style="background:' + C.blue + '"></i>Net sales</span><span><i class="sq" style="background:' + C.orange + '"></i>Net profit</span>';
    const draw = () => columnChart(box, { labels: months.map(m => m.month), fmtLabel: mShort, fmt: money, fmtAxis: money, aria: 'Net sales and net profit by month',
      series: [{ name: 'Net sales', color: C.blue, values: months.map(m => m.netSales || 0) }, { name: 'Net profit', color: C.orange, values: months.map(m => m.net || 0) }] });
    draw(); box._draw = draw;
  }
  function paintFlow(x) {
    const box = document.getElementById('d2flow'); if (!box) return;
    const rows = (x && x.flow) || [];
    if (!rows.some(r => r.received || r.prepped || r.shipped)) { box.innerHTML = empty('box', 'A quiet 30 days', 'Nothing was received, prepped or shipped in the last 30 days. Activity charts itself as soon as the floor gets moving.', null); return; }
    document.getElementById('d2flowkeys').innerHTML = '<span><i style="background:' + C.blue + '"></i>Received</span><span><i style="background:' + C.orange + '"></i>Prepped</span><span><i style="background:' + C.aqua + '"></i>Shipped</span>';
    const draw = () => lineChart(box, { labels: rows.map(r => r.day), fmtLabel: dShort, area: false, aria: 'Units received, prepped and shipped by day',
      series: [{ name: 'Received', color: C.blue, values: rows.map(r => r.received) }, { name: 'Prepped', color: C.orange, values: rows.map(r => r.prepped) }, { name: 'Shipped', color: C.aqua, values: rows.map(r => r.shipped) }] });
    draw(); box._draw = draw;
  }
  function paintDeposits(x) {
    const box = document.getElementById('d2dep'); if (!box) return;
    const rows = (x && x.deposits) || [];
    if (!rows.length) { box.innerHTML = empty('dollar', 'No deposits on file', 'Amazon deposits appear here once settlement reports are imported.', { go: 'fsrc', label: 'Open Data Sources' }); return; }
    document.getElementById('d2depmeta').textContent = money(rows.reduce((t, r) => t + r.amount, 0)) + ' total';
    const draw = () => columnChart(box, { labels: rows.map(r => r.date), fmtLabel: dShort, fmt: money, fmtAxis: money, aria: 'Amazon deposits', series: [{ name: 'Deposit', color: C.blue, values: rows.map(r => r.amount) }] });
    draw(); box._draw = draw;
  }
  // Short name + size tag (the page's amzLinkSized): most products come in
  // 4-5 sizes, so the size must show wherever a product is named (owner).
  // The ASIN beside a name, click to copy (owner 10/23, Top 50). Stops the
  // click so it doesn't also open the row's breakdown.
  const asinCopy = asin => asin ? ' <span data-asin="' + E(asin) + '" onclick="event.stopPropagation();copyAsin(this)" title="Click to copy the ASIN" style="cursor:pointer;font-family:monospace;font-size:11.5px;color:#2563a8;font-weight:700;border:1px dashed #b8c7da;border-radius:4px;padding:0 4px;white-space:nowrap;vertical-align:1px">' + E(asin) + ' ⧉</span>' : '';
  const sized = (asin, name) => (asin && typeof amzLinkSized === 'function') ? amzLinkSized(asin, name) : E(shortName(name || asin));
  function shortName(s) { s = String(s || '').trim(); if (!s) return 'Unnamed product'; const c = s.split(',')[0].trim(); return c.length >= 12 ? c : s; }
  // NEEDS ATTENTION (owner 12/29: "we may have zero on the shelf but 1000 at
  // amazon. i need to know that number to make a decision … whats the top 25
  // sellers and if its low on hand and low at amazon"). It used to list shelf
  // counts alone, and a duo always read "0 left" (duos aren't shelved as duos).
  // Rows are Order Watch's own (owRows), so the counts match that screen: a
  // duo's On hand is how many its bottles build. Display only.
  const NA_LOW = 21, NA_SOON = 45, NA_SHOW = 12;   // Order Watch's red and amber lines, in days
  // Pace: our own units sold in 30 days; with none (it may be sold out), the
  // 3P average. "Low at Amazon" leaves out what's prepped: it can't sell yet.
  function stockNeed(r) {
    const mo = r.sold > 0 ? r.sold : (r.avg > 0 ? r.avg : 0);
    if (!mo) return { k: 'none', rank: 5, cover: null, attn: false, label: 'No sales', tone: 'mute' };
    const days = u => u / (mo / 30), sent = r.at + r.way, here = (r.free || 0) + r.pend + r.prep;
    const o = { cover: days(sent + r.prep) };
    const as = (k, rank, attn, label, tone) => Object.assign(o, { k, rank, attn, label, tone });
    if (days(sent) < NA_LOW) {
      if (days(sent + here) < NA_LOW) return as('both', 0, true, 'Low here and at Amazon', 'bad');
      if (days(sent + r.prep) >= NA_LOW) return as('ship', 1, true, 'Low at Amazon: ship prepped', 'warn');
      return as('prep', 2, true, 'Low at Amazon: prep more', 'warn');
    }
    if (days(here) < NA_LOW) return days(sent) < NA_SOON ? as('soon', 3, true, 'Low here, Amazon under 45d', 'warn') : as('shelf', 4, false, 'Low here, Amazon OK', 'ok');
    return as('ok', 5, false, 'Good', 'ok');
  }
  function needRows() {
    const by = new Map((products || []).map(p => [p.asin, p])), stopped = window._stopped || {};
    return owRows().map(r => {
      const p = by.get(r.asin) || {};
      const x = Object.assign({}, r, { pend: (r.duo ? p.pending_as_duo : p.pending_single) || 0, stopped: !!stopped[r.asin] });
      return Object.assign(x, { need: stockNeed(x) });
    });
  }
  // The counts Order Watch reads. A failed load says so: zeros here would read
  // as "sold out everywhere".
  async function loadNeed(mine) {
    try {
      const wants = [api('/api/our-sold30?to=today').then(d => { if (d && d.ok) window._soldNow = d; }).catch(() => {})];
      if (typeof ssAvg !== 'undefined' && !ssAvg && typeof loadSsAvg === 'function') wants.push(loadSsAvg());
      await Promise.all(wants);
      if (state !== mine) return;
      if (!(products || []).length) throw new Error('the product list didn’t load');
      if (!window._soldNow) throw new Error('sales didn’t load');
      if (!products.some(p => p.fba_as_of)) throw new Error('no Amazon stock count has been pulled yet');
      state.need = needRows(); loadNeedProfit(mine); paintNeed();
    } catch (e) { if (state === mine) paintNeed(e.message || String(e)); }
  }
  // Net per listing over the very days "Sold 30d" counts: sales − Amazon's fees
  // − what the item cost us, nothing else (owner 12/29: "i dont need payroll or
  // overhead. just literally for the item its cog - net after amazon fees").
  // Sales, fees and cost are the Top 50's own (lib/top-profit.js); the Top 50
  // also takes off supplies, labor and freight, so its profit reads lower.
  // state.np: null while loading, { error } when it failed, else the reply.
  function loadNeedProfit(mine) {
    const to = window._soldNow.endDay, from = to && new Date(Date.parse(to + 'T00:00:00Z') - 29 * 864e5).toISOString().slice(0, 10);
    mine.np = null;
    mine.npReady = (to ? ownerApi('/api/finance/top-sellers?limit=500&from=' + from + '&to=' + to) : Promise.reject(new Error('no sales dates')))
      .then(r => { if (!r || !r.ok) throw new Error((r && r.error) || 'no reply'); 
        const items = r.items.map(i => { const b = i.breakdown, ok = i.profit != null && b && b.amazon != null && b.product != null, net = ok ? i.sales + (b.amazon - b.product) * i.units : null;
          return Object.assign({}, i, { profit: net, profitPerUnit: ok && i.units ? net / i.units : null }); });
        r.by = new Map(items.map(i => [i.asin, i])); r.netSum = items.reduce((t, i) => t + (i.profit || 0), 0); mine.np = r; })
      .catch(e => { mine.np = { error: e.message || String(e) }; })
      .then(() => { if (state === mine) paintNeed(); });
  }
  const npOf = r => (state.np && state.np.by && state.np.by.get(r.asin)) || null;
  const usd0 = v => (v < 0 ? '−$' : '$') + n0(Math.abs(Math.round(v)));
  const usd2 = v => (v < 0 ? '−$' : '$') + Math.abs(v).toFixed(2);
  // The rows a view shows, in the order picked: the card and the PDF share it.
  function needList() {
    const attn = state.need.filter(r => r.need.attn && !r.stopped && !(r.amazonOnly && !(r.sold > 0)));
    const top = state.need.filter(r => r.sold > 0).sort((a, b) => b.sold - a.sold).slice(0, 25);
    top.forEach((r, i) => { r.pos = i + 1; });
    const view = store.get('d2NaView') === 'top' ? 'top' : 'attn';
    const st = state.naSort || (state.naSort = { col: 'sold', dir: -1 });
    const get = { name: r => String(r.name || r.asin).toLowerCase(), sold: r => r.sold, profit: r => { const x = npOf(r); return x ? x.profit : null; }, free: r => r.free, prep: r => r.prep, way: r => r.way, at: r => r.at, cover: r => r.need.cover, need: r => r.need.rank }[st.col];
    const list = (view === 'top' ? top : attn).slice().sort((a, b) => { const x = get(a), y = get(b); if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1; return (typeof x === 'string' ? x.localeCompare(y) : x - y) * st.dir || (b.sold || 0) - (a.sold || 0); });
    return { attn, top, view, st, list };
  }
  const naAge = () => { const p = products.find(p => p.fba_as_of); return p && typeof ageText === 'function' ? ageText(p.fba_as_of) : null; };
  const kind = r => r.pack ? 'Pack of ' + r.pack : r.duo ? 'Duo' : 'Single';
  // PRINT / PDF (owner 12/29: "give me an option to print this as pdf and also
  // include our net profit after amazon fees using our real data"): every row
  // of the view showing, not just the first 12. The browser's own print window
  // saves the PDF. The window opens on the click (a later one is blocked as a
  // pop-up) and fills in once the profit is in.
  async function printNeed() {
    const w = window.open('', '_blank');
    if (!w) { if (typeof toast === 'function') toast('Allow pop-ups to print', true); return; }
    w.document.write('<!doctype html><meta charset="utf-8"><title>Preparing…</title><body style="font-family:Arial,sans-serif;margin:24px">Preparing the report…</body>'); w.document.close();
    await state.npReady;
    if (w.closed) return;
    const { view, list } = needList(), np = state.np && state.np.by ? state.np : null, age = naAge();
    const priced = list.map(npOf).filter(x => x && x.profit != null), miss = list.filter(r => { const x = npOf(r); return x && x.profit == null; }).length;
    const cog = x => x.breakdown && x.breakdown.product != null ? -x.breakdown.product * x.units : null, fee = x => x.breakdown && x.breakdown.amazon != null ? x.breakdown.amazon * x.units : null;
    const sum = f => priced.reduce((t, x) => t + (f(x) || 0), 0);
    const title = view === 'top' ? 'Top 25 sellers: stock and net profit' : 'Needs attention: stock and net profit';
    const td = (v, st) => '<td' + (st ? ' style="' + st + '"' : '') + '>' + v + '</td>', n = v => v == null ? '—' : n0(v);
    const TONE = { bad: '#b42d2d', warn: '#8a5700', ok: '#0b7a0b', mute: '#5a6472' };
    const day = new Date().toISOString().slice(0, 10);
    w.document.open();
    w.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Elevate ' + (view === 'top' ? 'top 25 sellers' : 'needs attention') + ' ' + day + '</title><style>@page{size:letter landscape;margin:.4in}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}body{font-family:Arial,sans-serif;font-size:11px;color:#111;margin:18px}h1{font-size:19px;margin:0 0 3px}p{margin:0 0 10px;color:#444}.big{font-size:14px;color:#111;font-weight:700}table{width:100%;border-collapse:collapse}th{background:#0d4450;color:#fff;font-size:10px;padding:6px 4px}td{padding:5px 4px;border-bottom:1px solid #d9e0e5;text-align:center;font-variant-numeric:tabular-nums}th:first-child,td:first-child{text-align:left}td.a{background:#eef4fa;font-weight:700}tr{break-inside:avoid}a{color:#111!important;text-decoration:none!important;border:0!important;font-weight:700}small{display:block;color:#555;font-size:9.5px}tfoot{display:table-row-group}tfoot td{font-weight:700;background:#f3f6f8;border-top:2px solid #0d4450}@media print{body{margin:0}}</style></head><body><h1>' + title + '</h1>'
      + '<p>' + E(new Date().toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' })) + ' · ' + list.length + ' product' + (list.length === 1 ? '' : 's') + (np ? ' · Sales ' + E(dShort(np.from)) + ' – ' + E(dShort(np.to)) : '') + (age ? ' · Amazon stock counts from ' + E(age) : '') + '</p>'
      + (np ? '<p class="big">Net profit, these products: ' + usd0(sum(x => x.profit)) + ' &nbsp;·&nbsp; All products sold: ' + usd0(np.netSum) + '</p>' : '<p class="big" style="color:#b42d2d">Net profit didn’t load' + E(state.np && state.np.error ? ': ' + state.np.error : '') + '</p>')
      + '<table><thead><tr>' + ['Product', 'Sold 30d', 'Sales', 'Amazon fees', 'Item cost', 'Net profit', 'Profit each', 'On hand', 'Prepped', 'On the way', 'At Amazon', 'Days left', 'Status'].map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>'
      + list.map(r => { const x = npOf(r), c = r.need.cover, ok = x && x.profit != null;
        return '<tr><td>' + (view === 'top' ? r.pos + '. ' : '') + sized(r.asin, r.name) + '<small>' + kind(r) + ' · ' + E(r.asin) + (r.stopped ? ' · Amazon stopped this listing' : '') + '</small></td>' + td(n0(r.sold || 0)) + td(x ? usd0(x.sales) : '—') + td(ok ? usd0(fee(x)) : '—') + td(ok ? usd0(cog(x)) : '—')
          + td(ok ? (x.profitBasis === 'store' ? '≈' : '') + usd0(x.profit) : x ? (x.profitMissing === 'product cost' ? 'no cost yet' : 'no fees yet') : '—', 'font-weight:700' + (ok ? ';color:' + (x.profit < 0 ? '#b42d2d' : '#0b7a0b') : '')) + td(ok ? usd2(x.profitPerUnit) : '—')
          + td(n(r.free) + (r.duo ? '<small>can build</small>' : '')) + td(n(r.prep) + (r.pend ? '<small>+' + n0(r.pend) + ' to prep</small>' : '')) + td(n(r.way)) + '<td class="a">' + n(r.at) + '</td>'
          + td(c == null ? '—' : c > 365 ? '365+' : Math.floor(c) + 'd', 'font-weight:700') + td(E(r.need.label), 'font-weight:700;color:' + TONE[r.need.tone]) + '</tr>'; }).join('')
      + '</tbody>' + (np ? '<tfoot><tr><td>Total</td>' + td(n0(sum(x => x.units))) + td(usd0(sum(x => x.sales))) + td(usd0(sum(fee))) + td(usd0(sum(cog))) + td(usd0(sum(x => x.profit))) + '<td colspan="7" style="text-align:left;font-weight:400">' + (miss ? miss + ' product' + (miss === 1 ? '' : 's') + ' with no cost or fees on file ' + (miss === 1 ? 'is' : 'are') + ' left out of the totals' : '') + '</td></tr></tfoot>' : '') + '</table>'
      + '<p style="margin-top:10px;font-size:10px">Net profit = sales − Amazon’s fees, refunds and promotions − item cost (our average price paid). Labor, supplies, freight, royalty and overhead are not taken out. Fees come from our own Amazon settlements; sales not settled yet use each listing’s recent rates (≈ = store average). Days left = (prepped + on the way + at Amazon) ÷ our 30-day pace.</p></body></html>');
    w.document.close(); w.focus(); setTimeout(() => { if (!w.closed) w.print(); }, 250);
  }
  function paintNeed(err) {
    const box = document.getElementById('d2alerts'); if (!box) return;
    const tabs = document.getElementById('d2natabs'), sub = document.getElementById('d2nasub');
    if (err || !state.need) { if (tabs) tabs.innerHTML = ''; box.innerHTML = empty('alert', 'Stock counts didn’t load', 'Reason: ' + (err || 'no data') + '. Press Refresh to try again.', null); return; }
    const { attn, top, view, st, list } = needList(), topLow = top.filter(r => r.need.attn).length;
    tabs.innerHTML = [['attn', 'Needs attention (' + attn.length + ')'], ['top', 'Top 25 sellers' + (topLow ? ' · ' + topLow + ' low' : '')]].map(t => '<button class="d2-nabtn' + (view === t[0] ? ' on' : '') + '" aria-pressed="' + (view === t[0]) + '" data-naview="' + t[0] + '">' + t[1] + '</button>').join('');
    const age = naAge();
    sub.textContent = 'Days left = prepped + on the way + at Amazon, at our 30-day sales pace' + (age ? ' · Amazon counts from ' + age : '') + '. Net profit = sales − Amazon fees − item cost.' + (state.np && state.np.error ? ' Net profit didn’t load: ' + state.np.error + '.' : '');
    if (!list.length) { box.innerHTML = view === 'top' ? empty('chart', 'No sales yet', 'Your 25 best sellers show here once 30 days of sales are saved.', null) : empty('bell', 'All clear', 'Everything that sells has at least three weeks of stock at Amazon and enough here behind it.', null); return; }
    const shown = view === 'top' || state.naAll ? list : list.slice(0, NA_SHOW);
    const TONE = { bad: ['#fdecec', '#b42d2d'], warn: ['#fff5e0', '#a86b00'], ok: ['#e9f7ec', '#0b7a0b'], mute: ['#eef3f6', C.muted] };
    const badge = (t, txt) => '<span class="d2-badge" style="background:' + TONE[t][0] + ';color:' + TONE[t][1] + '">' + E(txt) + '</span>';
    const th = (c, l) => { const on = st.col === c; return '<th scope="col" tabindex="0" data-nasort="' + c + '" class="' + (on ? 'on' : '') + '" aria-sort="' + (on ? (st.dir < 0 ? 'descending' : 'ascending') : 'none') + '">' + l + (on ? (st.dir < 0 ? ' ▼' : ' ▲') : '') + '</th>'; };
    const num = (l, v, cls, more) => '<td data-l="' + l + '" class="' + (cls || '') + (v === 0 && (l === 'On hand' || l === 'At Amazon') ? ' zero' : '') + '">' + (v == null ? '—' : n0(v)) + (more || '') + '</td>';
    // A listing with sales and no cost reads "no cost", never $0.
    const profitTd = r => { const x = npOf(r), l = '<td data-l="Net profit"';
      if (!state.np) return l + '>…</td>';
      if (!x) return l + '>—</td>';
      if (x.profit == null) return l + '><small style="color:#b45309">' + E(x.profitMissing === 'product cost' ? 'no cost yet' : 'no fees yet') + '</small></td>';
      return l + ' style="color:' + (x.profit < 0 ? '#b42d2d' : '#0b7a0b') + '">' + (x.profitBasis === 'store' ? '≈' : '') + usd0(x.profit) + '<small>' + usd2(x.profitPerUnit) + ' each</small></td>'; };
    box.innerHTML = '<table class="d2-na"><colgroup><col style="width:28%"><col><col style="width:10%"><col><col><col><col><col><col style="width:19%"></colgroup><thead><tr>' +
      th('name', 'Product') + th('sold', 'Sold 30d') + th('profit', 'Net profit') + th('free', 'On hand') + th('prep', 'Prepped') + th('way', 'On the way') + th('at', 'At Amazon') + th('cover', 'Days left') + th('need', 'Status') + '</tr></thead><tbody>' +
      shown.map(r => { const c = r.need.cover;
        return '<tr data-na="' + E(r.asin) + '"><td>' + (view === 'top' ? '<b style="color:' + C.muted + '">' + r.pos + '.</b> ' : '') + sized(r.asin, r.name) + '<small>' + kind(r) + (r.stopped ? ' · Amazon stopped this listing' : '') + '</small></td>' +
          num('Sold 30d', r.sold || 0, 'sold') + profitTd(r) +
          num('On hand', r.free, '', r.duo ? '<small>can build</small>' : '') +
          num('Prepped', r.prep, '', r.pend ? '<small>+' + n0(r.pend) + ' to prep</small>' : '') +
          num('On the way', r.way, 'way') + num('At Amazon', r.at, 'amz') +
          '<td data-l="Days left">' + (c == null ? '—' : c > 365 ? '365+' : badge(c < NA_LOW ? 'bad' : c < NA_SOON ? 'warn' : 'ok', Math.floor(c) + 'd')) + (c != null && !(r.sold > 0) ? '<small>at the 3P pace</small>' : '') + '</td>' +
          '<td class="st">' + badge(r.need.tone, r.need.label) + '</td></tr>'; }).join('') + '</tbody></table>' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px">' + (view === 'attn' && list.length > NA_SHOW ? '<button class="d2-btn ghost" data-naall="1">' + (state.naAll ? 'Show fewer' : 'Show all ' + list.length) + '</button>' : '') +
      '<button class="d2-btn ghost" data-naprint="1">🖨 Print / PDF</button><button class="d2-btn ghost" data-go="orderwatch">Open Order Watch</button></div>';
  }
  function needClick(t) {
    const v = t.closest('[data-naview]'), h = t.closest('[data-nasort]');
    if (t.closest('[data-naprint]')) { printNeed(); return true; }
    if (v) store.set('d2NaView', v.dataset.naview);
    else if (h) { const c = h.dataset.nasort, st = state.naSort; if (st.col === c) st.dir = -st.dir; else state.naSort = { col: c, dir: c === 'name' || c === 'need' || c === 'cover' ? 1 : -1 }; }
    else if (t.closest('[data-naall]')) state.naAll = !state.naAll;
    else return false;
    paintNeed(); return true;
  }
  function paintActivity(d) {
    const box = document.getElementById('d2act'); if (!box) return;
    const ev = (d && d.recent) || [];
    if (!ev.length) { box.innerHTML = empty('clock', 'No activity yet today', 'Receiving, prep and shipping show up here the moment they happen.', null); return; }
    document.getElementById('d2actsub').textContent = (d.todayActivity || 0) + ' moves today';
    const KIND = { in: ['Received', C.blue], checkin: ['Checked in at FBA', C.aqua], out: ['Shipped', C.orange], prep: ['Prepped', C.magenta], adjust: ['Count adjusted', C.muted], undo: ['Undone', C.muted] };
    const kind = a => KIND[a.direction] || ['Moved', C.muted];
    const ago = ts => { const s = (Date.now() - new Date(ts)) / 1000; return s < 3600 ? Math.max(1, Math.round(s / 60)) + 'm ago' : s < 86400 ? Math.round(s / 3600) + 'h ago' : new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); };
    box.innerHTML = '<div class="d2-tl">' + ev.slice(0, 8).map(a => { const k = kind(a); return '<div class="d2-ev" style="--c:' + k[1] + '"><span><b>' + E(k[0]) + '</b> · ' + n0(a.qty) + ' × ' + sized(a.asin, a.name) + '</span><span class="w">' + E(ago(a.ts)) + '</span></div>'; }).join('') + '</div>';
  }

  // ---------- tiles → the screens behind them ----------
  function goTo(where) {
    const tabBtn = id => [...document.querySelectorAll('.tab')].find(t => (t.getAttribute('onclick') || '').indexOf("showTab('" + id + "'") >= 0);
    const open = id => { const b = tabBtn(id); if (typeof showTab === 'function' && b) showTab(id, { currentTarget: b, target: b }); window.scrollTo({ top: 0, behavior: REDUCED ? 'auto' : 'smooth' }); };
    if (where === 'checkin') open('reconcile');
    else if (where === 'transit') { if (typeof showSubTab === 'function') showSubTab('transit'); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    else if (where === 'onhand-low' || where === 'onhand-out') {
      const f = document.getElementById('filterOnhand'); if (f) f.value = where === 'onhand-out' ? 'outstock' : 'lowstock';
      const q = document.getElementById('searchOnhand'); if (q) q.value = '';
      open('onhand');
    }
  }

  // ---------- gross sales ----------
  // Pick a period (Today / 7 days / 30 days / MTD / YTD / Custom); every
  // metric for it lines up underneath, each against the period before; click
  // a metric to chart it. Refunds, fees and returns are judged as a rate
  // (of sales or units), so a busy week isn't "worse" for being busy, and
  // settlement lag is compared like for like (only days settled in both).
  const PT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
  const ptDay = ms => PT.format(new Date(ms));
  const addD = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const span = (a, b) => { const o = []; for (let d = a; d <= b; d = addD(d, 1)) o.push(d); return o; };
  const nDays = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000) + 1;
  const hourLbl = h => (h % 12 || 12) + (h < 12 ? 'a' : 'p');
  const money2 = v => '$' + (v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct = v => (v * 100).toFixed(1) + '%';
  const METRICS = [
    { k: 'sales', l: 'Gross sales', f: v => '$' + n0(v), chart: money },
    { k: 'orders', l: 'Orders', f: n0, chart: n0 },
    { k: 'units', l: 'Units sold', f: n0, chart: n0 },
    { k: 'aov', l: 'Avg order', f: money2, chart: money2 },
    { k: 'aup', l: 'Avg unit price', f: money2, chart: money2 },
    { k: 'refunds', l: 'Refunds', f: v => '$' + n0(v), chart: money, rate: 'of sales', bad: true },
    { k: 'fees', l: 'Amazon fees', f: v => '$' + n0(v), chart: money, rate: 'of sales', bad: true },
    { k: 'returns', l: 'Returns', f: v => n0(v) + ' units', chart: n0, rate: 'of units', bad: true }
  ];
  function dataMaps(x) {
    const M = {}, S = {}, R = {}, F = {};
    ((x && x.finDaily) || []).forEach(r => F[r.day] = r);
    ((x && x.salesDaily) || []).forEach(r => M[r.day] = r);
    ((x && x.settleDaily) || []).forEach(r => S[r.day] = r);
    ((x && x.returnsDaily) || []).forEach(r => R[r.day] = r);
    const sd = Object.keys(S).sort();
    return { M, S, R, F, finFrom: (x && x.finEvents && x.finEvents.from) || null, finAsOf: (x && x.finEvents && x.finEvents.asOf) || null, settleFrom: sd[0] || null, settledThrough: (x && x.settledThrough) || null, returnsFrom: (x && x.returnsFrom) || null, T: ptDay(Date.now()) };
  }
  // value of every metric over a set of days (null = not covered)
  function measure(D, days) {
    const all = days.length && days.every(d => D.M[d]);
    const sum = f => days.reduce((t, d) => t + (D.M[d] ? (+D.M[d][f] || 0) : 0), 0);
    const out = {};
    out.sales = all ? sum('sales') : null; out.units = all ? sum('units') : null;
    out.orders = all && days.every(d => D.M[d].orders != null) ? sum('orders') : null;
    out.aov = out.orders ? out.sales / out.orders : null; out.aup = out.units ? out.sales / out.units : null;
    out.est = all ? sum('est') : 0;
    return out;
  }
  const settled = (D, d) => D.settleFrom && d >= D.settleFrom && D.settledThrough && d <= D.settledThrough;
  // Refunds and fees: the on-time financial events where they cover the day,
  // settlements anywhere else.
  const finCov = (D, d) => D.finFrom && d >= D.finFrom && d <= D.T && !!D.F[d];
  const moneyCov = (D, d) => finCov(D, d) || settled(D, d);
  const moneyAmt = (D, d, kind) => finCov(D, d) ? (D.F[d][kind] || 0) : (D.S[d] ? D.S[d][kind] : 0);
  const returnsCovered = (D, d) => D.returnsFrom && d >= D.returnsFrom && d <= D.T;
  function lagged(D, cur, prev, kind) {
    // only the days covered in the current period, matched day-for-day in the previous one
    const ok = kind === 'returns' ? d => returnsCovered(D, d) : d => moneyCov(D, d);
    const c = cur.filter(ok), p = prev.slice(0, c.length).filter(ok);
    if (!c.length) return { cur: null, prev: null, curRate: null, prevRate: null, through: kind === 'returns' ? null : D.settledThrough };
    const amt = days => kind === 'returns' ? days.reduce((t, d) => t + (D.R[d] ? D.R[d].units : 0), 0) : Math.abs(days.reduce((t, d) => t + moneyAmt(D, d, kind), 0));
    const base = days => { const m = measure(D, days); return kind === 'returns' ? m.units : m.sales; };
    const cA = amt(c), pA = p.length === c.length ? amt(p) : null, cB = base(c), pB = p.length === c.length ? base(p) : null;
    return { cur: cA, prev: pA, curRate: cB ? cA / cB : null, prevRate: pB ? pA / pB : null, partial: c.length < cur.length, through: c[c.length - 1], days: c.length };
  }
  function periods(x) {
    const D = dataMaps(x), T = D.T, Y = addD(T, -1), td = +T.slice(8), ty = +T.slice(0, 4);
    const mk = (k, label, cur, prev, curLbl, prevLbl) => {
      const c = measure(D, cur), pv = measure(D, prev), m = {};
      ['sales', 'orders', 'units', 'aov', 'aup'].forEach(f => m[f] = { cur: c[f], prev: pv[f] });
      ['refunds', 'fees', 'returns'].forEach(f => m[f] = lagged(D, cur, prev, f));
      return { k, label, curDays: cur, prevDays: prev, cur: c.sales, prev: pv.sales, est: c.est, m, curLbl, prevLbl, D };
    };
    const out = [];
    const st = x && x.salesToday, ok = st && st.today === T, h = ok ? st.nowHour : null;
    const upto = a => a ? a.slice(0, h + 1).reduce((s, v) => s + v, 0) : null;
    const tS = ok && st.todayStats, yS = ok && st.ydayStats;
    const tm = { sales: { cur: ok ? upto(st.todayHourly) : null, prev: ok ? upto(st.ydayHourly) : null },
                 orders: { cur: tS ? upto(tS.orders) : null, prev: yS ? upto(yS.orders) : null },
                 units: { cur: tS ? upto(tS.units) : null, prev: yS ? upto(yS.units) : null } };
    tm.aov = { cur: tm.orders.cur ? tm.sales.cur / tm.orders.cur : null, prev: tm.orders.prev ? tm.sales.prev / tm.orders.prev : null };
    tm.aup = { cur: tm.units.cur ? tm.sales.cur / tm.units.cur : null, prev: tm.units.prev ? tm.sales.prev / tm.units.prev : null };
    tm.returns = { cur: null, prev: null, sameDay: true };
    ['refunds', 'fees'].forEach(f => { tm[f] = finCov(D, T) ? { cur: Math.abs(D.F[T][f] || 0), prev: null, todaySoFar: true, curRate: tm.sales.cur ? Math.abs(D.F[T][f] || 0) / tm.sales.cur : null } : { cur: null, prev: null, sameDay: true }; });
    out.push({ k: 'today', label: 'Today', cur: tm.sales.cur, prev: tm.sales.prev, m: tm, hourly: ok ? st : null, D,
               curLbl: 'so far', prevLbl: ok ? 'yesterday by ' + hourLbl((h + 1) % 24) : 'yesterday', est: ok && D.M[T] ? D.M[T].est : 0 });
    out.push(mk('7', '7 days', span(addD(T, -7), Y), span(addD(T, -14), addD(T, -8)), 'through yesterday', 'the 7 days before'));
    out.push(mk('30', '30 days', span(addD(T, -30), Y), span(addD(T, -60), addD(T, -31)), 'through yesterday', 'the 30 days before'));
    // Month and Year to date run through today once today has a saved day;
    // before that (the small hours, before the first order is pulled) through
    // yesterday. They needed every day, today included, so at 1:39 AM both read
    // "—" / "no comparison yet" (owner's screenshot 11/20). The period before is
    // cut to the same number of days.
    const EN = D.M[T] ? T : Y, ed = +EN.slice(8), thru = EN === T ? 'through today' : 'through yesterday';
    const m1 = T.slice(0, 8) + '01', pm1 = addD(m1, -1).slice(0, 8) + '01', pmEnd = addD(m1, -1);
    out.push(mk('mtd', 'Month to date', EN >= m1 ? span(m1, EN) : [], EN >= m1 ? span(pm1, pm1.slice(0, 8) + String(Math.min(ed, +pmEnd.slice(8))).padStart(2, '0')) : [], thru, 'same days last month'));
    const y1 = ty + '-01-01', yE = EN.slice(5) === '02-29' ? '28' : EN.slice(8);
    out.push(mk('ytd', 'Year to date', EN >= y1 ? span(y1, EN) : [], EN >= y1 ? span((ty - 1) + '-01-01', (ty - 1) + '-' + EN.slice(5, 7) + '-' + yE) : [], thru, 'same stretch last year'));
    // Custom: any from/to; compared with the same number of days just before
    let cf = store.get('d2From'), ct = store.get('d2To');
    if (!(cf && ct && cf <= ct)) { ct = Y; cf = addD(T, -14); }
    if (ct > T) ct = T;
    const len = nDays(cf, ct);
    out.push(mk('custom', 'Custom', span(cf, ct), span(addD(cf, -len), addD(cf, -1)), dShort(cf) + ' – ' + dShort(ct), 'the ' + len + ' days before'));
    return { list: out, D, rows: (x && x.salesDaily) || [] };
  }
  function deltaChip(cur, prev, bad, rate) {
    if (cur == null || prev == null) return '<span class="d2-delta flat">no comparison yet</span>';
    if (rate) {   // change in the rate, in points; up is bad
      const d = (cur - prev) * 100; if (Math.abs(d) < 0.05) return '<span class="d2-delta flat">— even</span>';
      const worse = d > 0; return '<span class="d2-delta ' + (worse ? 'down' : 'up') + '">' + (d > 0 ? '▲ ' : '▼ ') + Math.abs(d).toFixed(1) + ' pts</span>';
    }
    const d = cur - prev, p = prev > 0 ? d / prev * 100 : null, up = d >= 0, good = bad ? !up : up;
    if (Math.abs(d) < 0.005 || (p != null && Math.abs(p) < 0.05)) return '<span class="d2-delta flat">— even</span>';
    return '<span class="d2-delta ' + (good ? 'up' : 'down') + '">' + (up ? '▲' : '▼') + ' ' + (p != null ? Math.abs(p).toFixed(1) + '%' : '') + '</span>';
  }
  function moneyDelta(cur, prev) {
    if (cur == null || prev == null) return '';
    const d = cur - prev; return (d >= 0 ? '+' : '−') + '$' + n0(Math.abs(d));
  }
  function paintSales(x) {
    const per = document.getElementById('d2periods'); if (!per) return;
    state.sales = x;
    const P = periods(x), job = x && x.salesJob;
    const asof = document.getElementById('d2sasof'), note = document.getElementById('d2snote');
    // an update already running (another tab, the morning sync, a reload): show its bar and follow it
    if (job && job.running) { asof.textContent = 'updating…'; document.getElementById('d2squick').disabled = true; if (!state.watching) state.watchMode = job.mode === 'full' || job.queuedFull ? 'full' : 'today'; paintPull(job); watchPull(state.watchMode); }
    else { const st = x && x.salesToday; asof.textContent = st && st.asOf ? 'as of ' + new Date(st.asOf).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''; }
    const strip = document.getElementById('d2metrics');
    if (!P.rows.length) {
      per.style.display = 'block'; if (strip) strip.innerHTML = '';
      per.innerHTML = empty('dollar', job && job.running ? 'Reading your orders from Amazon…' : 'Your sales history starts here',
        job && job.running ? (job.progress || 'This takes a few minutes. It keeps going if you leave the page.') : 'One pull reads your orders and returns back to January last year, so every period can be compared. It takes a few minutes and runs in the background.',
        job && job.running ? null : { go: '', label: 'Pull sales history' });
      const btn = per.querySelector('[data-go]'); if (btn) { btn.removeAttribute('data-go'); btn.dataset.act = 'sales-full'; }
      ['d2sales', 'd2stitle', 'd2skeys', 'd2best'].forEach(id => document.getElementById(id).innerHTML = '');
      return;
    }
    per.style.display = '';
    const sel = store.get('d2Per') || '30';
    per.innerHTML = P.list.map(p => '<button class="d2-per' + (p.k === sel ? ' on' : '') + (p.k === 'custom' ? ' custom' : '') + '" data-per="' + p.k + '"><div class="l">' + p.label + ' <span>· ' + E(p.curLbl) + '</span></div>' +
      '<div class="v">' + (p.cur == null ? '—' : '$' + n0(p.cur)) + '</div>' +
      '<div class="dl">' + deltaChip(p.cur, p.prev) + '<b class="' + (p.cur != null && p.prev != null ? (p.cur >= p.prev ? 'pos' : 'neg') : '') + '">' + moneyDelta(p.cur, p.prev) + '</b></div>' +
      '<div class="p">' + (p.prev == null ? 'vs ' + E(p.prevLbl) + ': not pulled yet' : 'vs $' + n0(p.prev) + ' ' + E(p.prevLbl)) + '</div>' +
      '<span class="t10" data-top="' + p.k + '" title="Top 50 sellers for ' + E(p.label) + '">Top 50 ▾</span></button>').join('');
    const p = P.list.find(z => z.k === sel) || P.list[2];
    // custom range picker
    let nt = '';
    if (p.k === 'custom') nt += '<div class="d2-note"><span style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>Custom range</b> <input type="date" id="d2cf" value="' + p.curDays[0] + '" max="' + P.D.T + '"> to <input type="date" id="d2ct" value="' + p.curDays[p.curDays.length - 1] + '" max="' + P.D.T + '"></span><span style="font-size:14px;color:' + C.muted + '">compared with the ' + p.curDays.length + ' days just before</span><button class="d2-btn" data-act="custom-apply">Apply</button></div>';
    const missingPrev = P.list.some(z => z.k !== 'today' && z.k !== 'custom' && z.prev == null);
    if (state.pullNote) nt += '<div class="d2-note" style="' + (state.pullNote.ok ? '' : 'border-color:#f3c98b;background:#fff8ec') + '"><span>' + E(state.pullNote.text) + '</span>' + (state.pullNote.ok ? '' : '<button class="d2-btn ghost" data-act="sales-full">Pull again</button>') + '</div>';
    if (missingPrev && !(job && job.running) && !state.watching) nt += '<div class="d2-note"><span>Some comparisons need older orders than the app has read yet.</span><button class="d2-btn ghost" data-act="sales-full">Pull full history (a few minutes)</button></div>';
    note.innerHTML = nt;
    // metrics for the chosen period
    const mSel = store.get('d2Metric') || 'sales';
    if (strip) strip.innerHTML = METRICS.map(mt => {
      const v = p.m[mt.k] || {}; let val, chip, sub;
      if (mt.rate) {
        if (v.todaySoFar) { val = mt.f(v.cur); chip = '<span class="d2-delta flat">so far today</span>'; sub = v.curRate != null ? pct(v.curRate) + ' ' + mt.rate : ''; }
        else if (v.sameDay) { val = '—'; chip = '<span class="d2-delta flat">not same-day</span>'; sub = mt.k === 'returns' ? 'Amazon reports returns daily' : 'Update today to read them'; }
        else if (v.cur == null) { val = '—'; chip = '<span class="d2-delta flat">not pulled yet</span>'; sub = mt.k === 'returns' ? 'pulled each morning' : 'pulled each morning, or Update today'; }
        else { val = mt.f(v.cur); chip = deltaChip(v.curRate, v.prevRate, true, true); sub = (v.curRate != null ? pct(v.curRate) + ' ' + mt.rate : '') + (v.partial ? ' · through ' + dShort(v.through) : (mt.k !== 'returns' && finCov(P.D, v.through) ? ' · up to date' : '')); }
      } else { val = v.cur == null ? '—' : mt.f(v.cur); chip = deltaChip(v.cur, v.prev); sub = v.prev == null ? 'no comparison' : 'vs ' + mt.f(v.prev); }
      return '<button class="d2-met' + (mt.k === mSel ? ' on' : '') + '" data-met="' + mt.k + '"><div class="l">' + mt.l + '</div><div class="v">' + val + '</div>' + chip + '<div class="p">' + E(sub) + '</div></button>';
    }).join('');
    drawSales(p, METRICS.find(z => z.k === mSel) || METRICS[0]);
    paintTop10(p);
    const st = x.salesToday, age = st && st.asOf ? Date.now() - Date.parse(st.asOf) : Infinity;
    if (!(job && job.running) && age > 3600000 && !state.autoPulled) { state.autoPulled = true; salesPull('today'); }
  }
  // Top 50 sellers for the chosen period (owner: a drop-down under each
  // period; 10 → 20 → 50, net profit, margin, and a worth-reordering rank by
  // profit per day with ROI beside it, all added 10/18). Per-listing units, sales and
  // estimated net profit from /api/finance/top-sellers (lib/top-profit.js),
  // kept per range for this visit; the table sorts by any column (owner's
  // standing ask).
  const topCache = {};
  // A cost typed on a Top 50 row: saved as the manual cost (Data Sources →
  // Enter missing costs), then every period's list is drawn again with it.
  function addTopCost(asin) {
    const v = prompt('What does one unit of ' + asin + ' cost you? ($)\n(A Cosmoprof invoice replaces this when one arrives.)');
    if (v == null) return;
    const c = Number(String(v).replace(/[$,\s]/g, ''));
    if (!(c > 0 && c <= 1000)) { alert('Enter a cost between $0.01 and $1,000.'); return; }
    ownerApi('/api/finance/manual-cost', { method: 'POST', body: JSON.stringify({ asin, unit_cost: c }) }).then(r => {
      if (!r || r.ok === false || r.error) { alert('Not saved: ' + ((r && r.error) || 'error')); return; }
      if (typeof toast === 'function') toast(r.cost != null ? 'Cost saved: $' + c.toFixed(2) : 'Saved, but it isn\'t counted yet for ' + asin, r.cost == null);
      for (const k of Object.keys(topCache)) delete topCache[k];
      window._stockCosts = null;
      if (state.topP) paintTop10(state.topP);
    }).catch(e => alert('Not saved: ' + e.message));
  }
  // The "Top sellers" card follows the period picked above (owner 10/26: on
  // the phone it stayed on the last 60 days and looked like a broken Top 50).
  // Its best 8 by units, and a button that opens the full Top 50 below.
  function paintTopCard(p, d, from, to) {
    const box = document.getElementById('d2top'), sub = document.getElementById('d2topsub');
    if (!box || !d || d.loading || d.error) return;
    state.topCardLive = true;
    if (sub) sub.textContent = 'Units sold · ' + p.label + ' · ' + dShort(from) + (from !== to ? ' – ' + dShort(to) : '');
    const items = (d.items || []).filter(i => i.units > 0).sort((a, b) => b.units - a.units).slice(0, 8);
    if (!items.length) { box.innerHTML = '<div class="d2-sub" style="padding:6px 0">No sales saved for this period yet.</div>'; return; }
    hBars(box, items.map(i => ({ label: shortName(i.name || i.asin), html: sized(i.asin, i.name), title: i.name, value: i.units })), {});
    box.insertAdjacentHTML('beforeend', '<button class="d2-btn ghost" data-top="' + E(p.k) + '" style="margin-top:12px;width:100%;box-sizing:border-box">See all ' + n0((d.items || []).length) + ' · ' + E(p.label) + ' ▾</button>');
  }
  function topRange(p) { return p.k === 'today' ? [p.D.T, p.D.T] : [p.curDays[0], p.curDays[p.curDays.length - 1]]; }
  function paintTop10(p) {
    const box = document.getElementById('d2top10'); if (!box) return;
    state.topP = p;
    const [from, to] = topRange(p), key = from + '|' + to, open = store.get('d2TopOpen') === '1';
    const d = topCache[key];
    let body;
    if (!d || d.loading) body = '<div class="d2-sub" style="padding:6px 0">Loading…</div>';
    else if (d.error) body = '<div class="d2-sub" style="padding:6px 0;color:' + C.crit + '">Couldn’t load: ' + E(d.error) + '</div>';
    else if (!d.items.length) body = '<div class="d2-sub" style="padding:6px 0">' + (d.since ? 'No sales saved for ' + E(dShort(from)) + (from !== to ? ' – ' + E(dShort(to)) : '') + ' yet.' : 'Sales per product start with the next update. Press <b>Update today</b> above; the morning sync fills the last 60 days.') + '</div>';
    else {
      // # = worth-reordering rank: profit per day (owner 10/18), best first
      const st = state.topSort || (state.topSort = { col: 'score', dir: 1 });
      const rows = d.items.map((it, i) => Object.assign({ rank: i + 1 }, it));
      const g = { rank: r => r.rank, name: r => String(r.name || r.asin).toLowerCase(), units: r => r.units, sales: r => r.sales, share: r => r.units,
                  profit: r => r.profit == null ? -1e12 : r.profit, margin: r => r.margin == null ? -1e12 : r.margin,
                  score: r => r.scoreRank == null ? 1e9 : r.scoreRank, perday: r => r.profitPerDay == null ? -1e12 : r.profitPerDay,
                  trend: r => !r.trend ? -1e12 : r.trend.dir === 'new' ? 1e6 : r.trend.dir === 'gone' ? -1e6 : r.trend.pct,
                  roi: r => r.roi == null ? -1e12 : r.roi };
      const pd = r => r.profitPerDay == null ? '<span style="color:' + C.muted + '">—</span>'
        : '<span style="color:' + (r.profitPerDay < 0 ? C.crit : '#1e8449') + '">' + (r.profitPerDay < 0 ? '−$' : '$') + Math.abs(r.profitPerDay).toFixed(Math.abs(r.profitPerDay) < 100 ? 2 : 0) + '</span>';
      // rising or fading: profit per day against the same-length stretch before (owner 10/18); not for Today (a part day)
      const showTr = p.k !== 'today' && d.prev && d.prev.days > 0;
      const tr = (r, short) => {
        const t = r.trend; if (!t) return '<span style="color:' + C.muted + '">—</span>';
        const was = r.prevPerDay != null ? 'was ' + (r.prevPerDay < 0 ? '−$' : '$') + Math.abs(r.prevPerDay).toFixed(Math.abs(r.prevPerDay) < 100 ? 2 : 0) + '/day' : '';
        const lbl = t.dir === 'new' ? '<span style="color:#1e8449">new</span>' : t.dir === 'gone' ? '<span style="color:' + C.crit + '">none sold</span>'
          : t.dir === 'flat' ? '<span style="color:' + C.muted + '">= flat</span>'
          : '<span style="color:' + (t.dir === 'up' ? '#1e8449' : C.crit) + '">' + (t.dir === 'up' ? '▲ ' : '▼ ') + (Math.abs(t.pct) * 100).toFixed(0) + '%</span>';
        return short ? lbl : lbl + (was ? '<div style="font-size:11.5px;font-weight:600;color:' + C.muted + '">' + was + '</div>' : '');
      };
      const ri = r => r.roi == null ? '<span style="color:' + C.muted + '">—</span>'
        : '<span style="color:' + (r.roi < 0 ? C.crit : '#1e8449') + '">' + (100 * r.roi).toFixed(0) + '%</span>';
      // margin = net profit ÷ sales (owner 10/18)
      rows.forEach(r => { r.margin = r.profit != null && r.sales > 0 ? 100 * r.profit / r.sales : null; });
      const mg = r => r.margin == null ? '<span style="color:' + C.muted + '">—</span>'
        : '<span style="color:' + (r.margin < 0 ? C.crit : '#1e8449') + '">' + (r.profitBasis === 'store' ? '≈' : '') + r.margin.toFixed(1) + '%</span>';
      // tap a row: where its profit comes from, per unit (owner checks duos against the invoices)
      const m2 = v => '$' + Math.abs(v).toFixed(2);
      const bdHtml = r => {
        const b = r.breakdown;
        if (!b) return 'No product cost yet' + (r.profitMissing ? ' (needs ' + E(r.profitMissing) + ')' : '') + ', so there is no profit to break down.';
        const part = (l, v, note) => '<span style="white-space:nowrap">− ' + l + ' ' + (v == null ? '<i style="color:' + C.crit + '">not set</i>' : m2(v)) + '</span>' + (note ? ' <span style="color:' + C.muted + '">(' + note + ')</span>' : '');
        const prodNote = b.costFrom === 'set' ? 'bought as a set, from its own invoices'
          : b.bottles ? b.bottles.map(x => (x.qty > 1 ? x.qty + '× ' : '') + sized(x.asin, x.name) + ' ' + (x.cost == null ? 'no cost' : '$' + Number(x.cost).toFixed(2))).join(' + ') : '';
        return 'Per unit: <b>sold at ' + (b.priceEach != null ? m2(b.priceEach) : '—') + '</b> '
          + (b.amazon == null ? part('Amazon', null) : part('Amazon', b.amazon, r.profitBasis === 'store' ? 'store average, few settled sales on this listing'
              : 'referral, refunds &amp; promos ' + (b.pctShare != null ? (Math.abs(b.pctShare) * 100).toFixed(1) + '% of price = ' + m2(b.amazonPct || 0) : '') + ' + FBA &amp; flat fees ' + m2(b.amazonFixed || 0) + (b.perUnitFrom === '60d' ? ' (last 60 days)' : ' (6 months)'))) + ' '
          + part('product', b.product, prodNote) + ' ' + part('supplies', b.supplies) + ' ' + part('labor', b.labor) + ' ' + part('freight', b.freight, b.freight == null ? 'no shipment cost yet' : '')
          + (r.profitPerUnit != null ? ' = <b>' + (r.profitPerUnit < 0 ? '−' : '') + m2(r.profitPerUnit) + ' profit</b>' + (r.margin != null ? ' (' + r.margin.toFixed(1) + '% margin)' : '') : '')
          // ROI is profit over what the unit cost you, not over the price (owner asked why 132%)
          + (r.roi != null && b.total ? '<br><b>ROI</b>: ' + m2(r.profitPerUnit) + ' profit ÷ ' + m2(b.total) + ' landed cost = <b>' + (100 * r.roi).toFixed(0) + '%</b>, every $1 spent on it comes back plus $' + r.roi.toFixed(2) + ' profit' : '')
          + (showTr && r.prevPerDay != null ? '<br><b>Before</b> (' + E(dShort(d.prev.from)) + ' – ' + E(dShort(d.prev.to)) + '): ' + (r.prevUnits || 0) + ' sold, ' + (r.prevPerDay < 0 ? '−' : '') + m2(r.prevPerDay) + ' profit/day' : '');
      };
      const openBd = state.topBd || (state.topBd = {});
      // net profit: estimate (see the note under the table); ≈ = the store's average Amazon fees, not this listing's own
      const pf = r => r.profit == null ? '<span title="' + E('Needs ' + (r.profitMissing || 'data')) + '" style="color:' + C.muted + '">—</span>'
        : '<span style="color:' + (r.profit < 0 ? C.crit : '#1e8449') + '" title="' + E((r.profitPerUnit != null ? '$' + r.profitPerUnit.toFixed(2) + ' per unit' : '') + (r.profitBasis === 'store' ? ' · Amazon fees at the store average (few settled sales on this listing yet)' : '')) + '">'
          + (r.profitBasis === 'store' ? '≈' : '') + (r.profit < 0 ? '−$' : '$') + n0(Math.abs(r.profit)) + '</span>';
      rows.sort((a, b) => { const x = g[st.col](a), y = g[st.col](b); return (typeof x === 'string' ? x.localeCompare(y) : x - y) * st.dir; });
      const maxU = Math.max(1, ...d.items.map(r => r.units));
      const th = (c, l, cls) => '<th data-tsort="' + c + '" class="' + (st.col === c ? 'on ' : '') + (cls || '') + '" title="Sort">' + l + (st.col === c ? (st.dir < 0 ? ' ▼' : ' ▲') : '') + '</th>';
      const wide = window.innerWidth > 760;   // phones: no Share column, so names have room
      // phones: units and sales share a column (both still sort), no Share
      const arrow = c => st.col === c ? (st.dir < 0 ? ' ▼' : ' ▲') : '';
      body = '<table class="d2-t10"><colgroup><col class="crk" style="width:46px"><col>' + (wide ? '<col style="width:64px"><col style="width:84px"><col style="width:96px"><col style="width:72px"><col style="width:92px">' + (showTr ? '<col style="width:104px">' : '') + '<col style="width:76px">' : '<col style="width:118px">') + '</colgroup><tr>' +
        th('score', '#') + th('name', 'Product') + (wide ? th('units', 'Units') + th('sales', 'Sales') + th('profit', 'Net profit') + th('margin', 'Margin') + th('perday', 'Profit/day') + (showTr ? th('trend', 'vs before') : '') + th('roi', 'ROI on cost')
          : '<th class="' + (['units', 'sales', 'profit', 'margin', 'perday', 'roi', 'trend'].includes(st.col) ? 'on' : '') + '"><span data-tsort="units">Units' + arrow('units') + '</span> · <span data-tsort="sales">$' + arrow('sales') + '</span><br><span data-tsort="profit">Profit' + arrow('profit') + '</span> · <span data-tsort="margin">%' + arrow('margin') + '</span><br><span data-tsort="perday">/day' + arrow('perday') + '</span> · <span data-tsort="roi">ROI' + arrow('roi') + '</span>' + (showTr ? '<br><span data-tsort="trend">vs before' + arrow('trend') + '</span>' : '') + '</th>') + '</tr>' +
        rows.map(r => '<tr data-bd="' + E(r.asin) + '" style="cursor:pointer" title="Tap for the numbers behind the profit"><td><span class="rk">' + (r.scoreRank == null ? '—' : r.scoreRank) + '</span></td><td>' + sized(r.asin, r.name) + asinCopy(r.asin)
          // no product cost: type it here, in any period (owner 10/29: "it's not letting me see which ones")
          + (r.profitMissing === 'product cost' ? ' <button class="d2-btn ghost" data-addcost="' + E(r.asin) + '" style="padding:2px 9px;font-size:12px;color:' + C.crit + '">+ add cost</button>' : '')
          + '<div class="bar"><i style="width:' + (100 * r.units / maxU).toFixed(1) + '%"></i></div></td>' +
          (wide ? '<td class="n">' + n0(r.units) + '</td><td class="n">$' + n0(r.sales) + '</td><td class="n">' + pf(r) + '</td><td class="n">' + mg(r) + '</td><td class="n">' + pd(r) + '</td>' + (showTr ? '<td class="n">' + tr(r) + '</td>' : '') + '<td class="n">' + ri(r) + '</td>'
            : '<td class="n">' + n0(r.units) + ' <span style="font-size:12.5px;font-weight:600;color:' + C.muted + '">· $' + n0(r.sales) + '</span><div style="font-size:12px;font-weight:700;white-space:nowrap">' + pf(r) + ' · ' + mg(r) + '</div><div style="font-size:12px;font-weight:700;white-space:nowrap">' + pd(r) + '/d · ' + ri(r) + '</div>' + (showTr ? '<div style="font-size:12px;font-weight:700;white-space:nowrap">' + tr(r, true) + ' vs before</div>' : '') + '</td>') + '</tr>'
          + (openBd[r.asin] ? '<tr><td></td><td colspan="' + (wide ? (showTr ? 8 : 7) : 2) + '" style="font-size:13px;line-height:1.6;text-align:left;background:#f7f9fb;padding:8px 10px">' + bdHtml(r) + '</td></tr>' : '')).join('') + '</table>'
        + '<div class="d2-sub" style="margin-top:8px">' + (d.profitRows ? 'Net profit, these ' + d.profitRows + ' listings: <b>' + (d.profitSum < 0 ? '−$' : '$') + n0(Math.abs(d.profitSum)) + '</b>'
          + (() => { const s = d.items.filter(r => r.profit != null).reduce((t, r) => t + (r.sales || 0), 0); return s > 0 ? ' · <b>' + (100 * d.profitSum / s).toFixed(1) + '%</b> margin' : ''; })() + '. ' : '')
        + '<b>#</b> = rank by <b>profit per day</b> (units sold per day × net profit per unit) over ' + (d.days || 1) + ' day' + (d.days === 1 ? '' : 's') + (d.days <= 1 ? ' (today so far: pick 30 days for steadier numbers)' : '') + '. '
        // how many are ranked, so a small seller ranking high is explained (owner: "i sold 5 and 6 … hows that good ranking")
        + (() => { const ranked = rows.filter(r => r.scoreRank != null).length, miss = rows.length - ranked;
            return '<b>Ranked: ' + ranked + ' of ' + rows.length + '</b>' + (miss ? ' · <span style="color:' + C.crit + '">' + miss + ' have no cost yet (—), so they aren’t ranked and everything below them moves up</span>' : '') + '. '; })()
        + 'Tap a row to see its numbers.'
        + '<details style="margin-top:4px"><summary style="cursor:pointer;font-weight:700">How it’s worked out</summary>'
        + '<b>Profit/day</b> = net profit ÷ days in the period, the same as margin × sales per day. <b>ROI on cost</b> = profit per unit ÷ what one unit costs you landed (product, supplies, labor, freight); over 100% means the profit is bigger than the cost (margin divides by the price instead). '
        + (showTr ? '<b>vs before</b> = profit per day now against ' + E(dShort(d.prev.from)) + ' – ' + E(dShort(d.prev.to)) + ', the same number of days just before' + (d.prev.partial ? ' (only partly saved, so fewer days count)' : '') + ', with the same costs and Amazon rates, so the change is the selling. ' : '')
        + ' Margin = net profit ÷ sales. Estimate: sales − Amazon (referral, refunds &amp; promos as each listing’s own % of price from 6 months of payouts, plus its FBA fee per unit from the last 60 days) − landed cost (product, supplies, labor, freight, as in Product Profit). — = a cost is missing · ≈ = store-average Amazon fees.</details></div>';
      if (d.since && from < d.since) body += '<div class="d2-note" style="margin-top:10px"><span>Sales per product are saved from ' + E(dShort(d.since)) + ', so this list covers ' + E(dShort(d.since)) + ' – ' + E(dShort(to)) + '.</span><button class="d2-btn ghost" data-act="sales-full">Pull full history (a few minutes)</button></div>';
    }
    box.innerHTML = '<details class="d2-top10" id="d2top10d"' + (open ? ' open' : '') + '><summary>🏆 Top 50 sellers <span class="sub">· ' + E(p.label) + ' · ' + E(dShort(from)) + (from !== to ? ' – ' + E(dShort(to)) : '') + (d && d.items && d.items.length ? ' · ' + n0(d.total.units) + ' units in all' : '') + '</span><span style="flex:1"></span><svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 9l6 6 6-6"/></svg></summary><div class="body">' + body + '</div></details>';
    box.querySelector('details').addEventListener('toggle', e => { store.set('d2TopOpen', e.target.open ? '1' : '0'); if (e.target.open && !topCache[key]) paintTop10(p); });
    paintTopCard(p, d, from, to);
    // Loaded even while the drop-down is shut: the Top sellers card uses it too.
    if (!d) {
      topCache[key] = { loading: true };
      ownerApi('/api/finance/top-sellers?limit=50&from=' + from + '&to=' + to).then(r => { topCache[key] = (r && r.ok) ? r : { error: (r && r.error) || 'no reply' }; })
        .catch(e => { topCache[key] = { error: e.message }; })
        .then(() => { if (state.topP === p) paintTop10(p); });
    }
  }

  // Best day (owner 11/17: "top sales day number for whatever i select: 7 day,
  // 30 day, mtd, ytd, custom … show the date and the sales … so we know what
  // the current record is"): the period's highest gross-sales day, counted
  // like every other figure here (inv_sales_daily, ordered product sales), and
  // the all-time record over every saved day, so a period's best can be read
  // against it. Today has no "best day" of its own: it shows the record and how
  // far today is from it. Only fully saved days count (measure needs the day).
  function paintBest(p) {
    const box = document.getElementById('d2best'); if (!box) return;
    const D = p.D; if (!D || !D.M) { box.innerHTML = ''; return; }
    const day = d => { const m = measure(D, [d]); return m.sales != null ? { d, sales: m.sales, orders: m.orders } : null; };
    const top = days => days.map(day).filter(Boolean).reduce((b, x) => (!b || x.sales > b.sales ? x : b), null);
    const nowY = new Date().getFullYear();
    const when = d => { const t = new Date(d + 'T12:00:00'); return t.toLocaleDateString('en-US', { weekday: 'short' }) + ', ' + dShort(d) + (t.getFullYear() !== nowY ? ', ' + t.getFullYear() : ''); };
    const amt = v => '$' + Math.round(v).toLocaleString();
    const rec = top(Object.keys(D.M).sort());
    if (!rec) { box.innerHTML = ''; return; }
    const pill = (lbl, x, extra) => '<span class="d2-best-p"><b>' + lbl + '</b> ' + E(when(x.d)) + ' · <b class="v">' + amt(x.sales) + '</b>' + (x.orders ? ' · ' + x.orders.toLocaleString() + ' orders' : '') + (extra || '') + '</span>';
    let h = '';
    // Best month (owner 11/20: "best month ytd and best month ever"): every
    // saved day's gross sales added up by calendar month; this month counts so
    // far. A month the history only partly covers counts what's saved.
    const mon = {};
    for (const d of Object.keys(D.M)) { const v = +D.M[d].sales; if (isFinite(v)) mon[d.slice(0, 7)] = (mon[d.slice(0, 7)] || 0) + v; }
    const topM = keys => keys.reduce((b, k) => (!b || mon[k] > mon[b] ? k : b), null);
    const curM = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }).slice(0, 7);
    const mName = k => { const [y, m] = k.split('-'); return new Date(+y, +m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) + (k === curM ? ' (so far)' : ''); };
    const mAll = topM(Object.keys(mon)), mYtd = topM(Object.keys(mon).filter(k => k.slice(0, 4) === String(nowY)));
    const mPill = (lbl, k, extra) => '<span class="d2-best-p mo"><b>' + lbl + '</b> ' + E(mName(k)) + ' · <b class="v">' + amt(mon[k]) + '</b>' + (extra || '') + '</span>';
    let months = '';
    if (mYtd && mYtd === mAll) months = mPill('📅 Best month this year', mYtd, ' · <span class="new">best ever</span>');
    else { if (mYtd) months += mPill('📅 Best month this year', mYtd); if (mAll) months += mPill('Best month ever', mAll, mYtd ? ' <span class="gap">(this year\'s is ' + Math.round(100 * mon[mYtd] / mon[mAll]) + '% of it)</span>' : ''); }
    if (p.k === 'today') {
      const t = day(p.curDays && p.curDays[p.curDays.length - 1] || '');
      h = pill('🏆 Record day', rec, t && t.sales >= rec.sales && t.d === rec.d ? ' · <span class="new">today!</span>' : '');
    } else {
      const best = top(p.curDays || []);
      if (best) h = pill('🏆 Best day', best, best.d === rec.d ? ' · <span class="new">all-time record</span>' : '');
      if (best && best.d !== rec.d) h += pill('Record', rec, ' <span class="gap">(' + Math.round(100 * best.sales / rec.sales) + '% of it)</span>');
      if (!best) h = pill('🏆 Record day', rec);
    }
    box.innerHTML = h + (months ? '<span class="d2-best-br"></span>' + months : '');
  }

  // Bars: this period beside the previous one. Today by hour; long ranges
  // (Year to date, a custom range over 3 months) by month.
  function drawSales(p, mt) {
    const box = document.getElementById('d2sales'), title = document.getElementById('d2stitle'), keys = document.getElementById('d2skeys');
    paintBest(p);
    // this period in Amazon orange (owner), the previous one gray
    const GRAY = '#b4bec7', CUR = '#ff9900', D = p.D;
    box._draw = null;
    const KN = { today: ['Today', 'Yesterday'], ytd: ['This year', 'Last year'] }[p.k] || ['This period', 'Previous period'];
    keys.innerHTML = '<span><i class="sq" style="background:' + CUR + '"></i>' + KN[0] + '</span><span><i class="sq" style="background:' + GRAY + '"></i>' + KN[1] + '</span>';
    let o;
    if (p.k === 'today') {
      const H = p.hourly;
      if (!H) { title.textContent = ''; box.innerHTML = empty('clock', 'Today’s numbers are on the way', 'Press Update today to read today’s orders from Amazon (about a minute).', null); return; }
      if (!['sales', 'orders', 'units', 'aov', 'aup'].includes(mt.k)) { title.textContent = ''; box.innerHTML = empty('clock', mt.l + ' don’t come same-day', mt.k === 'returns' ? 'Amazon reports returns once a day; pick 7 days or longer to see them.' : 'They post by the day, not the hour; today’s total is in the row above. Pick 7 days or longer for the chart.', null); return; }
      const T = H.todayStats || { sales: H.todayHourly }, Yd = H.ydayStats || { sales: H.ydayHourly };
      const ser = (s) => mt.k === 'aov' ? s.sales.map((v, i) => s.orders[i] ? v / s.orders[i] : null) : mt.k === 'aup' ? s.sales.map((v, i) => s.units[i] ? v / s.units[i] : null) : s[mt.k];
      title.textContent = mt.l + ' by hour · today vs. yesterday';
      o = { labels: [...Array(24).keys()], fmtLabel: hourLbl, aria: mt.l + ' by hour', fmt: mt.chart,
        series: [{ name: 'Today', color: CUR, values: (ser(T) || []).map((v, i) => i <= H.nowHour ? v : null) }, { name: 'Yesterday', color: GRAY, values: ser(Yd) || [] }] };
    } else {
      const monthly = p.k === 'ytd' || p.curDays.length > 92;
      // buckets of the current period; the previous period is cut into the same sizes, in order
      const cb = [];
      if (monthly) { let cur = null; p.curDays.forEach(d => { const m = d.slice(0, 7); if (!cur || cur.key !== m) cb.push(cur = { key: m, days: [] }); cur.days.push(d); }); }
      else p.curDays.forEach(d => cb.push({ key: d, days: [d] }));
      let i0 = 0; const pb = cb.map(b => { const ds = p.prevDays.slice(i0, i0 + b.days.length); i0 += b.days.length; return ds; });
      const val = days => {
        if (!days.length) return null;
        if (mt.k === 'refunds' || mt.k === 'fees') { if (!days.every(d => moneyCov(D, d))) return null; return Math.abs(days.reduce((t, d) => t + moneyAmt(D, d, mt.k), 0)); }
        if (mt.k === 'returns') { if (!days.every(d => returnsCovered(D, d))) return null; return days.reduce((t, d) => t + (D.R[d] ? D.R[d].units : 0), 0); }
        const m = measure(D, days); return m[mt.k];
      };
      title.textContent = mt.l + (monthly ? ' by month · ' : ' by day · ') + dShort(p.curDays[0]) + ' – ' + dShort(p.curDays[p.curDays.length - 1]) + ' vs. ' + dShort(p.prevDays[0]) + ' – ' + dShort(p.prevDays[p.prevDays.length - 1]) +
        ((mt.k === 'refunds' || mt.k === 'fees') ? (D.finFrom ? ' · up to date (Amazon money events)' : (D.settledThrough ? ' · settled through ' + dShort(D.settledThrough) : '')) : '');
      o = { labels: cb.map(b => b.key), fmtLabel: monthly ? mShort : dShort, aria: mt.l + ', this period vs previous', fmt: mt.chart,
        series: [{ name: KN[0], color: CUR, values: cb.map(b => val(b.days)) }, { name: KN[1], color: GRAY, values: pb.map(val) }],
        tipExtra: i => { const pd = pb[i]; const a = !monthly && D.M[cb[i].days[0]]; return '<div style="color:#9fb3bd;font-size:13px;margin-top:3px">' + (pd && pd.length ? 'previous: ' + (monthly ? mShort(pd[0].slice(0, 7)) + ' ' + pd[0].slice(0, 4) : dShort(pd[0])) : '') + (a && a.est && mt.k === 'sales' ? '<br>incl. ' + money(a.est) + ' pending, at list price' : '') + '</div>'; } };
    }
    o.fmtAxis = mt.chart === money2 ? money : mt.chart;
    const draw = () => columnChart(box, o);
    draw(); box._draw = draw;
  }
  // Pulls from Amazon. A full pull takes minutes, so it gets a progress bar
  // under the periods (it used to change only the small text in the corner,
  // and a full pull asked for during the automatic quick update never ran;
  // the server now queues it). The bar picks the pull up again on reload.
  // The update bar (owner 10/19: "when i click update today, it seems like
  // nothing happens … have a bar showing its loading"): the server's named
  // steps, a bar that fills by step (a report Amazon is still building fills
  // toward a typical time, never to 100% until it's done; "3 of 22 months"
  // fills exactly), the elapsed time, and a done line when it finishes.
  const PULL_STEPS = { today: ['Today’s orders', 'Saving sales', 'Refunds & fees'], full: ['Order history', 'Saving sales', 'Returns', 'Refunds & fees'] };
  const PULL_EXPECT = { today: [75, 4, 25], full: [600, 15, 240, 180] };   // typical seconds per step
  function pullView(j) {
    const kind = j.mode === 'full' ? 'full' : 'today', steps = j.steps || PULL_STEPS[kind], n = steps.length;
    const i = Math.max(1, Math.min(n, j.step || 1)) - 1;
    const ps = state.pullStep;   // when this step started, on this device's clock
    if (!ps || ps.step !== i || ps.mode !== kind) state.pullStep = { step: i, mode: kind, at: Date.now() };
    const m = /(\d+) of (\d+)/.exec(j.progress || '');
    const exp = steps.map((_, k) => (PULL_EXPECT[kind] || [])[k] || 60), total = exp.reduce((a, b) => a + b, 0);
    let within = m && +m[2] ? +m[1] / +m[2] : 1 - Math.exp(-((Date.now() - state.pullStep.at) / 1000) / exp[i]);
    within = Math.min(0.95, Math.max(0, within));
    // each step fills its share of the bar by how long it usually takes
    const before = exp.slice(0, i).reduce((a, b) => a + b, 0);
    return { steps, i, pct: Math.max(3, Math.min(99, 100 * (before + within * exp[i]) / total)), waitedInStep: Date.now() - state.pullStep.at };
  }
  // The sales bar's pixel art, drawn here as rectangles (2px to the unit).
  // One desert road, two palettes: day for what has loaded, night for what hasn't.
  const PXR = a => a.map(r => '<rect x="' + r[0] + '" y="' + r[1] + '" width="' + r[2] + '" height="' + r[3] + '" fill="' + r[4] + '"/>').join('');
  const pxUri = (w, h, body) => 'url("data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + w + ' ' + h + '" shape-rendering="crispEdges">' + body + '</svg>') + '")';
  const PAL = {
    day: { sky: '#aedff3', glow: '#fbe3bd', far: '#e2a878', mesa: '#c96f43', shade: '#a95631', sand: '#ecd29a', sand2: '#d8b671', road: '#5b6570', line: '#f4f6f8', cac: '#3f9d56', cac2: '#63bd77', shrub: '#a3a552', cloud: '#ffffff', sun: '#ffd34d',
      wh: '#e9a23b', wh2: '#c9822a', roof: '#7a4a1e', door: '#cfd6db', doorL: '#aab4bb', lit: '#fff4c2', hub: '#3b82c4', hub2: '#2f6aa3', hubRoof: '#1f4a78', coin: '#ffc93c', coin2: '#d99a00' },
    night: { sky: '#121836', glow: '#2f2763', far: '#3b3577', mesa: '#2a2560', shade: '#1d1947', sand: '#463e63', sand2: '#373051', road: '#232838', line: '#69708c', cac: '#17503a', cac2: '#1f6248', shrub: '#3a4234', moon: '#f3f1d8',
      wh: '#7a5a2a', wh2: '#5e4520', roof: '#3a2712', door: '#59606e', doorL: '#444b58', lit: '#ffd966', hub: '#1f3f73', hub2: '#18325c', hubRoof: '#0f2342', coin: '#e0ad2e', coin2: '#a67800' },
  };
  // The Sonoran desert, since the warehouse is in Phoenix (owner 11/14: the first
  // street was a city skyline, "make it more desert"): a warm band on the
  // horizon, far mountains, red-rock buttes, saguaros, sand, the road.
  function pxTile(c, night) {     // 96 x 28, repeats along the road; nothing crosses the tile's edge
    const r = [[0, 0, 96, 28, c.sky], [0, 15, 96, 7, c.glow]];
    if (!night) r.push([44, 3, 9, 2, c.cloud], [46, 2, 5, 1, c.cloud]);
    // far mountains: one humped like Camelback, one low ridge
    r.push([3, 19, 24, 3, c.far], [6, 17, 17, 2, c.far], [9, 15, 9, 2, c.far], [16, 16, 5, 1, c.far], [11, 14, 4, 1, c.far]);
    r.push([50, 19, 28, 3, c.far], [55, 17, 18, 2, c.far], [60, 16, 9, 1, c.far]);
    // red-rock buttes: flat tops, a banded face, the right side in shade
    r.push([28, 18, 20, 4, c.mesa], [31, 10, 14, 8, c.mesa], [31, 13, 14, 1, c.shade], [31, 16, 14, 1, c.shade], [42, 10, 3, 8, c.shade], [45, 18, 3, 4, c.shade]);
    r.push([79, 19, 13, 3, c.mesa], [81, 13, 9, 6, c.mesa], [81, 16, 9, 1, c.shade], [88, 13, 2, 6, c.shade]);
    r.push([0, 22, 96, 2, c.sand]);
    [[5, 23], [14, 22], [37, 23], [53, 22], [63, 23], [76, 22], [93, 23]].forEach(d => r.push([d[0], d[1], 2, 1, c.sand2]));
    r.push([0, 24, 96, 4, c.road]);
    for (let x = 2; x < 96; x += 8) r.push([x, 26, 4, 1, c.line]);
    // saguaros: a tall one with both arms up, a younger one, a barrel cactus, a shrub
    r.push([20, 10, 2, 12, c.cac], [20, 10, 1, 12, c.cac2], [17, 13, 1, 5, c.cac], [17, 17, 3, 1, c.cac], [24, 11, 1, 5, c.cac], [22, 15, 3, 1, c.cac]);
    r.push([68, 14, 2, 8, c.cac], [68, 14, 1, 8, c.cac2], [66, 16, 1, 3, c.cac], [66, 18, 2, 1, c.cac], [71, 15, 1, 3, c.cac], [70, 17, 2, 1, c.cac]);
    r.push([49, 20, 3, 2, c.cac], [50, 19, 1, 1, c.cac2], [58, 21, 2, 1, c.shade], [8, 20, 3, 2, c.shrub], [9, 19, 2, 1, c.shrub], [93, 20, 2, 2, c.shrub]);
    return pxUri(96, 28, PXR(r));
  }
  function pxWarehouse(c) {       // ours, at the left end
    return pxUri(40, 28, PXR([[2, 9, 34, 15, c.wh], [2, 21, 34, 3, c.wh2], [0, 6, 38, 3, c.roof], [7, 13, 12, 11, c.door], [7, 15, 12, 1, c.doorL], [7, 18, 12, 1, c.doorL], [7, 21, 12, 1, c.doorL],
      [24, 12, 8, 5, c.lit], [27, 12, 1, 5, c.wh2], [24, 14, 8, 1, c.wh2], [0, 24, 40, 4, c.road]]));
  }
  function pxHub(c) {             // the Amazon building, at the right end (no logo: a plain blue hub with a coin sign)
    return pxUri(46, 28, PXR([[4, 5, 40, 19, c.hub], [4, 20, 40, 4, c.hub2], [2, 3, 44, 3, c.hubRoof], [8, 14, 7, 10, c.door], [18, 14, 7, 10, c.door], [28, 14, 7, 10, c.door],
      [8, 17, 7, 1, c.doorL], [18, 17, 7, 1, c.doorL], [28, 17, 7, 1, c.doorL], [37, 7, 5, 5, c.coin], [38, 6, 3, 7, c.coin], [36, 8, 7, 3, c.coin], [39, 8, 1, 3, c.coin2], [0, 24, 46, 4, c.road]]));
  }
  // one sun, one moon (in the street tile they repeated: five suns in a row)
  const pxOrb = (c, night) => pxUri(9, 28, PXR(night ? [[2, 3, 5, 5, c.moon], [3, 2, 3, 7, c.moon], [1, 4, 7, 3, c.moon], [5, 3, 2, 2, c.sky]] : [[2, 2, 5, 5, c.sun], [3, 1, 3, 7, c.sun], [1, 3, 7, 3, c.sun]]));
  const PXBG = {};
  const pxBg = k => PXBG[k] || (PXBG[k] = pxWarehouse(PAL[k]) + ',' + pxHub(PAL[k]) + ',' + pxOrb(PAL[k], k === 'night') + ',' + pxTile(PAL[k], k === 'night'));
  const CHASE_TRUCK = '<svg viewBox="0 0 24 15" shape-rendering="crispEdges" aria-hidden="true">' + PXR([[0, 1, 15, 10, '#f7f3e8'], [0, 1, 15, 1, '#d9d2bf'], [0, 8, 15, 3, '#1e8449'],
    [6, 3, 3, 1, '#1e8449'], [6, 4, 1, 1, '#1e8449'], [6, 5, 3, 1, '#1e8449'], [8, 6, 1, 1, '#1e8449'], [6, 7, 3, 1, '#1e8449'], [7, 2, 1, 7, '#1e8449'],
    [15, 4, 7, 7, '#1e8449'], [17, 5, 4, 3, '#bfe6f5'], [22, 8, 2, 3, '#145c33'], [23, 8, 1, 1, '#ffe58a'], [0, 11, 24, 1, '#2a323b'],
    [3, 11, 4, 4, '#20262d'], [4, 12, 2, 2, '#9aa6b1'], [16, 11, 4, 4, '#20262d'], [17, 12, 2, 2, '#9aa6b1']]) + '</svg>';
  const CHASE_COIN = '<svg viewBox="0 0 26 26" aria-hidden="true"><circle cx="13" cy="13" r="11.5" fill="#ffc93c" stroke="#d99a00" stroke-width="2"/>'
    + '<circle cx="13" cy="13" r="8" fill="none" stroke="#f0b21b" stroke-width="1.2"/><text x="13" y="18.2" text-anchor="middle" font-size="15" font-weight="900" font-family="Arial,sans-serif" fill="#9a6a00">$</text></svg>';
  function chaseHtml(pct, won) {
    return '<div class="d2-lane' + (won ? ' won' : '') + '" data-nodark style="--p:' + pct.toFixed(1) + '" title="Tap the truck to make it hop. Tap the lens to cash the coin.">'
      + '<div class="d2-sky night" style=\'background-image:' + pxBg('night') + '\'></div><div class="d2-sky day" style=\'background-image:' + pxBg('day') + '\'></div>'
      + '<div class="d2-truck"><span class="d2-rj">' + CHASE_TRUCK + '</span></div>'
      + '<div class="d2-lens d2-coin">' + CHASE_COIN + '</div>'
      + (won ? '<div class="d2-burst">' + [[-22, -16], [-8, -20], [10, -18], [20, -8], [-26, 4], [22, 8]].map(v => '<b style="--x:' + v[0] + 'px;--y:' + v[1] + 'px"></b>').join('') + '</div>' : '')
      + '</div>';
  }
  function chaseTap(e) {
    const ch = e.currentTarget, coin = e.target.closest('.d2-coin');
    if (coin) {   // the coin flips and pays out
      coin.classList.remove('hit'); void coin.offsetWidth; coin.classList.add('hit');
      const p = document.createElement('span'); p.className = 'd2-plus'; p.textContent = '+$'; p.style.left = (coin.offsetLeft + coin.offsetWidth / 2) + 'px'; ch.appendChild(p);
      setTimeout(() => p.remove(), 800); return;
    }
    const rj = ch.querySelector('.d2-rj'); if (!rj) return;
    rj.classList.remove('jump'); void rj.offsetWidth; rj.classList.add('jump');
  }
  const clock = ms => { const s2 = Math.max(0, Math.round(ms / 1000)); return Math.floor(s2 / 60) + ':' + String(s2 % 60).padStart(2, '0'); };
  function paintPull(j) {
    const box = document.getElementById('d2pull'); if (!box) return;
    clearInterval(state.pullTick); state.pullTick = null;
    if (!j) { box.innerHTML = ''; state.pullJob = null; state.pullStart = null; return; }
    if (j.doneView) {   // finished: a full bar and what happened, then it goes away
      // done well: the box has the coin; a failure keeps the plain red bar
      box.innerHTML = '<div class="d2-pullbar pro ' + (j.ok ? 'ok slim' : 'bad') + '"><div class="d2-pull-head"><span class="d2-pull-ic">' + (j.ok ? '✓' : '!') + '</span><div class="d2-pull-tx" style="flex:1;min-width:0"><b>' + E(j.title) + '</b><div class="d2-sub">' + E(j.text || '') + '</div></div></div>'
        + (j.ok ? chaseHtml(100, true) : '<div class="d2-pulltrack det"><i style="width:100%"></i></div>') + '</div>';
      const won = box.querySelector('.d2-lane'); if (won) won.addEventListener('click', chaseTap);
      state.pullJob = null; state.pullStart = null;
      if (j.ok) setTimeout(() => { if (!state.pullJob && box.querySelector('.d2-pullbar.ok')) box.innerHTML = ''; }, 6000);
      return;
    }
    state.pullJob = j; if (!state.pullStart) state.pullStart = Date.now();
    const waiting = state.watchMode === 'full' && j.mode !== 'full';
    const v = pullView(j);
    const title = waiting ? 'Finishing today’s update, then your full history' : j.mode === 'full' ? 'Reading your order history from Amazon' : 'Updating today’s sales';
    // Amazon builds the orders report before sending it; say so while it does
    const say = j.mode !== 'full' && v.i === 0 && v.waitedInStep > 6000 ? 'Amazon is preparing today’s orders report…' : (j.progress || 'asking Amazon…');
    const sub = say.charAt(0).toUpperCase() + say.slice(1) + ' · ' + clock(Date.now() - state.pullStart)
      + (j.mode === 'full' ? ' · takes several minutes, keeps going if you leave' : ' · usually about a minute');
    const stepsHtml = v.steps.map((l, k) => '<span class="' + (k < v.i ? 'done' : k === v.i ? 'now' : '') + '">' + (k < v.i ? '✓ ' : '') + E(l) + '</span>').join('');
    // Built once, then only the numbers move: redrawing the card every second
    // (as it used to) would restart the chase's animation each time.
    let bar = box.querySelector('.d2-pullbar.run');
    if (!bar) {
      box.innerHTML = '<div class="d2-pullbar pro run slim" role="status" aria-live="polite"><div class="d2-pull-head"><div class="d2-spin"></div><div class="d2-pull-tx"><b class="d2-pull-t"></b><div class="d2-sub"></div></div><div class="d2-pull-pct"></div></div>'
        + chaseHtml(v.pct, false) + '<div class="d2-pull-steps"></div></div>';
      bar = box.querySelector('.d2-pullbar.run');
      bar.querySelector('.d2-lane').addEventListener('click', chaseTap);
    }
    const set = (q, t) => { const e = bar.querySelector(q); if (e && e.textContent !== t) e.textContent = t; };
    set('.d2-pull-t', title); set('.d2-sub', sub); set('.d2-pull-pct', Math.round(v.pct) + '%');
    const lane = bar.querySelector('.d2-lane'); lane.style.setProperty('--p', v.pct.toFixed(1));
    const st = bar.querySelector('.d2-pull-steps'); if (st.innerHTML !== stepsHtml) st.innerHTML = stepsHtml;
    // keep the bar and clock moving between server checks
    state.pullTick = setInterval(() => { if (state.pullJob && document.getElementById('d2pull')) paintPull(state.pullJob); else { clearInterval(state.pullTick); state.pullTick = null; } }, 1000);
  }
  function watchPull(mode) {
    // already watching the quick update: switch it to watching for the full pull
    if (state.watching) { if (mode === 'full') state.watchMode = 'full'; return; }
    state.watching = true; state.watchMode = mode;
    const btn = document.getElementById('d2squick'); if (btn) { btn.disabled = true; btn.classList.add('busy'); }
    const poll = () => ownerApi('/api/sales/history/status').then(j => {
      if (!document.getElementById('d2sasof')) { state.watching = false; clearInterval(state.pullTick); return; }
      // a full pull queued behind a quick update starts the moment it ends (server)
      const wantFull = state.watchMode === 'full';
      if (j && j.running) {
        paintPull(j);
        document.getElementById('d2sasof').textContent = 'updating…';
        setTimeout(poll, 2000); return;
      }
      state.watching = false;
      const took = state.pullStart ? ' · took ' + clock(Date.now() - state.pullStart) : '';
      const b2 = document.getElementById('d2squick'); if (b2) { b2.disabled = false; b2.classList.remove('busy'); }
      if (j && j.error) {
        document.getElementById('d2sasof').textContent = 'Update failed';
        paintPull({ doneView: true, ok: false, title: 'The update didn’t finish', text: j.error + ' · press Update today to try again' });
        if (wantFull) state.pullNote = { ok: false, text: 'The history pull stopped: ' + j.error };
      } else if (wantFull && !(j && j.mode === 'full')) {
        paintPull(null);
        state.pullNote = { ok: false, text: 'The history pull didn’t start (the server may have restarted). Press Pull full history again.' };
      } else if (j && j.done && wantFull) {
        paintPull(null);
        // what the pull read, and any month Amazon couldn't build
        state.pullNote = { ok: !j.note, text: j.note || ('Order history read: ' + n0(j.orders || 0) + ' order lines since ' + dShort(j.from) + ', ' + n0(j.days || 0) + ' days saved.') };
      } else {
        paintPull({ doneView: true, ok: !(j && j.note), title: j && j.note ? 'Updated, with a gap' : 'Today’s sales are up to date',
          text: j && j.note ? j.note : (n0((j && j.orders) || 0) + ' order lines read' + took) });
      }
      ownerApi('/api/dash2').then(x => { paintSales(x); if (!wantFull) settle(document.getElementById('d2sales')); });
    }).catch(() => setTimeout(poll, 6000));
    setTimeout(poll, 1500);
  }
  function salesPull(mode) {
    const btn = document.getElementById('d2squick'); if (btn) btn.disabled = true;
    const asof = document.getElementById('d2sasof'); if (asof) asof.textContent = mode === 'full' ? 'reading your order history…' : 'reading today’s orders…';
    // the bar shows the moment the button is pressed, before the server answers
    state.pullStart = Date.now(); state.pullStep = null;
    if (!state.watching) state.watchMode = mode;
    paintPull({ mode, progress: 'asking Amazon…', step: 1 });
    if (btn) btn.classList.add('busy');
    if (mode === 'full') { state.pullNote = null; document.querySelectorAll('[data-act="sales-full"]').forEach(b => { b.disabled = true; b.textContent = 'Pulling…'; }); }
    ownerApi('/api/sales/history', { method: 'POST', body: JSON.stringify({ mode }) }).then(r => {
      if (r && r.ok === false) throw new Error(r.error || 'refused');
      watchPull(mode);
    }).catch(e => { if (btn) { btn.disabled = false; btn.classList.remove('busy'); } paintPull({ doneView: true, ok: false, title: 'The update didn’t start', text: (e.message || String(e)) + ' · try again' }); if (asof) asof.textContent = 'Update failed — try again'; if (mode === 'full') { state.pullNote = { ok: false, text: 'Couldn’t start the history pull: ' + (e.message || e) }; if (state.sales) paintSales(state.sales); } });
  }

  function wire(root) {
    root.addEventListener('click', e => {
      if (needClick(e.target)) return;
      const t = e.target.closest('[data-goto]'); if (t && !e.target.closest('a')) { goTo(t.dataset.goto); return; }
      const ac = e.target.closest('[data-addcost]');
      if (ac) { e.stopPropagation(); addTopCost(ac.dataset.addcost); return; }
      const t10 = e.target.closest('[data-top]');
      if (t10) { store.set('d2Per', t10.dataset.top); store.set('d2TopOpen', '1'); if (state && state.sales) paintSales(state.sales);
        const dt = document.getElementById('d2top10'); if (dt) dt.scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'nearest' }); return; }
      const ts = e.target.closest('[data-tsort]');
      const bdr = !ts && !e.target.closest('a') && e.target.closest('[data-bd]');
      if (bdr) { const o = state.topBd || (state.topBd = {}), a = bdr.dataset.bd; o[a] = !o[a]; if (state.topP) paintTop10(state.topP); return; }
      if (ts) { const st = state.topSort || (state.topSort = { col: 'units', dir: -1 }), c = ts.dataset.tsort;
        if (st.col === c) st.dir = -st.dir; else { st.col = c; st.dir = (c === 'name' || c === 'rank' || c === 'score') ? 1 : -1; }
        if (state.topP) paintTop10(state.topP); return; }
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.per) { store.set('d2Per', b.dataset.per); if (state && state.sales) paintSales(state.sales); return; }
      if (b.dataset.met) { store.set('d2Metric', b.dataset.met); if (state && state.sales) paintSales(state.sales); return; }
      if (b.dataset.act === 'custom-apply') {
        const f = (document.getElementById('d2cf') || {}).value, t = (document.getElementById('d2ct') || {}).value;
        if (f && t && f <= t) { store.set('d2From', f); store.set('d2To', t); if (state && state.sales) paintSales(state.sales); }
        return;
      }
      if (b.dataset.act === 'sales-quick' || b.dataset.act === 'sales-full') { salesPull(b.dataset.act === 'sales-full' ? 'full' : 'today'); return; }
      if (b.dataset.sec) {
        root.querySelectorAll('.d2-nav button').forEach(x => x.classList.toggle('on', x === b));
        const t = document.getElementById('d2-' + b.dataset.sec); if (t) t.scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'start' });
      } else if (b.dataset.act === 'collapse') {
        const c = !root.classList.contains('collapsed'); root.classList.toggle('collapsed', c); store.set('d2Side', c ? '1' : '0');
        setTimeout(redraw, 480);
      } else if (b.dataset.act === 'classic') { window.Dash2.setOn(false); }
      else if (b.dataset.act === 'refresh') { window._fbaData = null; render(state.el); }
      else if (b.dataset.act === 'cost-retry') { window._stockCosts = null; window.Dash2.repaintStock(); }
      else if (b.dataset.go && typeof showSubTab === 'function') showSubTab(b.dataset.go);
    });
    root.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('[data-nasort]')) { e.preventDefault(); needClick(e.target); return; } const t = e.target.closest && e.target.closest('[data-goto]'); if (t && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); goTo(t.dataset.goto); } });
    // scroll-spy: highlight the section in view
    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver(es => es.forEach(en => { if (en.isIntersecting) { const id = en.target.id.replace('d2-', ''); root.querySelectorAll('.d2-nav button').forEach(x => x.classList.toggle('on', x.dataset.sec === id)); } }), { rootMargin: '-30% 0px -60% 0px' });
      SECTIONS.forEach(s => { const el = document.getElementById('d2-' + s[0]); if (el) io.observe(el); });
    }
    if (ro) ro.disconnect();
    if ('ResizeObserver' in window) { let tm; ro = new ResizeObserver(() => { clearTimeout(tm); tm = setTimeout(redraw, 160); }); ro.observe(root.querySelector('.d2-main')); }
  }
  // Show a chart in its final state (no entrance replay).
  function settle(box) { if (box) box.querySelectorAll('.d2-draw,.d2-area,.d2-bar').forEach(z => { z.style.animation = 'none'; z.style.opacity = 1; z.style.strokeDashoffset = 0; z.style.transform = 'none'; }); }
  // Redraw charts at the new width without replaying the entrance.
  function redraw() {
    const root = document.getElementById('d2root'); if (!root) return;
    // only charts still showing a chart (an empty state replaced the svg)
    root.querySelectorAll('.d2-chart').forEach(b => { if (b._draw && b.querySelector('svg')) { b._draw(); b.querySelectorAll('.d2-draw,.d2-area,.d2-bar').forEach(z => { z.style.animation = 'none'; z.style.opacity = 1; z.style.strokeDashoffset = 0; z.style.transform = 'none'; }); } });
    const sp = document.getElementById('d2spark'); if (sp && sp.querySelector('svg') && state && state.spark) sparkline(sp, state.spark, C.blue);
  }

  function render(el) {
    injectCss();
    state = { el };
    el.innerHTML = shell();
    // sit below the app's sticky header, not under it
    const hd = document.querySelector('header'); el.querySelector('#d2root').style.setProperty('--d2top', (typeof stickyTop === 'function' ? stickyTop() + 12 : ((hd && getComputedStyle(hd).position === 'sticky') ? hd.offsetHeight + 12 : 12)) + 'px');
    const root = el.querySelector('#d2root'); wire(root);
    const stamp = () => { const u = document.getElementById('d2upd'); if (u) u.textContent = 'Updated ' + new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
    // An error reply ({ok:false,error}) must read as "didn't load", not as zeros.
    const ok = d => { if (!d || d.ok === false || d.error) throw new Error((d && d.error) || 'no data'); return d; };
    const mine = state;
    inventory().then(paintInventory).catch(() => paintInventory(null)).then(() => loadNeed(mine));   // after it: inventory() refreshes the product list
    api('/api/dashboard').then(ok).then(d => { paintTiles(d); paintActivity(d); stamp(); }).catch(() => { paintTiles(null); paintActivity(null); });
    ownerApi('/api/dash2').then(ok).then(x => { if (x && x.fbaDaily && x.fbaDaily.length > 1) state.spark = x.fbaDaily.map(r => r.onhand + r.inbound); paintSales(x); paintFbaTrend(x); paintTop(x); paintWeekly(x); paintFlow(x); paintDeposits(x); })
      .catch(() => { paintSales(null); paintFbaTrend(null); paintTop(null); paintWeekly(null); paintFlow(null); paintDeposits(null); });
    ownerApi('/api/finance/pnl?months=6').then(ok).then(paintPnl).catch(() => paintPnl(null));
  }

  window.Dash2 = {
    render, stockNeed,
    // a cost typed in the "no cost yet" list: redraw the value card with it
    repaintStock() { inventory().then(paintInventory).catch(() => {}); },
    isOn() { return store.get('dashView') !== 'classic'; },
    setOn(on) { store.set('dashView', on ? 'new' : 'classic'); if (typeof loadDashboard === 'function') loadDashboard(); }
  };
})();
