// On Hand — the new look (owner: "premium, polished, production ready";
// Classic stays one click away). Its own file, like dash2.js: the classic
// screen in index.html is untouched, and renderOnhand still does all the
// filtering and sorting; this only draws. Every action calls the same
// function as before (requestPrep, ohAdjust, editLocation, setCaseQty,
// copyText, amazonCheck, syncFba, pullImages, addProduct), so nothing about
// how stock moves changes.
//
// Design system (scoped under .oh2):
//   ink #0b1f24 / ink-2 #45545f / muted #7d8b97 on surface #fff, page #f4f7f9,
//   sunken #f6f9fb; hairlines #e3e9ee / #eef2f5. Brand teal #0d4450 for
//   chrome and secondary buttons; Amazon orange #ff9900 (dark text, 9:1) for
//   the one primary action per card (Prep). Status only for status: good
//   #0b7a0b, warn #a86b00, critical #b42d2d, each on its own tint, always with
//   an icon or word. Stock colors match the dashboard: shelf blue, pending
//   orange, prepped aqua, transit yellow, Amazon magenta.
//   Type: system sans; 11px caps labels, 12.5 meta, 14 body, 15.5 names,
//   30 the Available number. Radius 14 cards / 10 controls / 999 pills.
(function () {
  'use strict';
  const K = { ink: '#0b1f24', ink2: '#45545f', muted: '#7d8b97', line: '#e3e9ee', line2: '#eef2f5', brand: '#0d4450', amz: '#ff9900',
              good: '#0b7a0b', goodBg: '#e8f6ea', warn: '#a86b00', warnBg: '#fff4dc', crit: '#b42d2d', critBg: '#fdecec', info: '#1f5fae', infoBg: '#e8f1fc',
              // One colour per meaning across the app (owner 11/5, readability):
              // warehouse = teal family, Amazon = blue family, sales = purple;
              // red / amber / green only for status.
              shelf: '#0f766e', pend: '#4fb3a9', prep: '#a3dbd3', way: '#93b8ee', fba: '#1d64c8', sales: '#6d3fc0' };
  const store = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };
  const E = s => (typeof esc === 'function' ? esc(String(s == null ? '' : s)) : String(s == null ? '' : s));
  const n0 = v => Math.round(v || 0).toLocaleString();
  const q1 = s => String(s).replace(/'/g, "\\'");

  const CSS = `
  .oh2{color:${K.ink}}
  /* READABILITY PASS (owner 11/5: "max readability and still keep our important info") */
  .oh2-ids{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
  .oh2-ids span{display:inline-flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;background:#f3f6f8;border:1px solid ${K.line};border-radius:7px;padding:3px 9px;font-size:12.5px;line-height:1.3}
  .oh2-ids span:hover{border-color:#c6d4dc;background:#fff}
  .oh2-ids b{font-size:10px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:${K.muted}}
  .oh2-ids i{font-style:normal;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:${K.ink};font-weight:650;letter-spacing:.2px}
  .oh2-ids span:hover i{color:${K.brand}}
  .st-chip{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:750;border-radius:999px;padding:4px 10px;white-space:nowrap;line-height:1.2}
  .st-chip i{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}
  .st-chip.good{background:#ecf8f0;color:#18794e}.st-chip.warn{background:#fff4dc;color:#a15c07}.st-chip.crit{background:#fdecea;color:#b42318}
  .st-chip.duo{background:#f5f1fd;color:#5b34a8}
  .oh2 .sa tr.grp th{padding:4px 6px 3px;border-bottom:0;font-size:10px;letter-spacing:1.2px}
  .oh2 .sa tr.grp th.gs{color:${K.sales}!important;box-shadow:inset 0 -2px 0 ${K.sales}}
  .oh2 .sa tr.grp th.ga{color:${K.fba}!important;box-shadow:inset 0 -2px 0 ${K.fba}}
  .oh2 .sa tr.grp th.gh{color:${K.ink2}!important;box-shadow:inset 0 -2px 0 #c3ccd4}
  .oh2 .sa td.bs{box-shadow:inset 0 0 0 999px rgba(109,63,192,.045)}
  .oh2 .sa td.ba{box-shadow:inset 0 0 0 999px rgba(29,100,200,.05)}
  .oh2 .sa td.g1{border-left:1px solid ${K.line}}
  .h-crit{box-shadow:inset 0 0 0 999px rgba(180,35,24,.08)!important}
  .h-warn{box-shadow:inset 0 0 0 999px rgba(201,130,0,.09)!important}
  .h-good{box-shadow:inset 0 0 0 999px rgba(24,121,78,.06)!important}
  .sa-bf{all:unset;box-sizing:border-box;cursor:pointer;display:inline-flex;align-items:center;gap:7px;white-space:nowrap;max-width:100%;margin-top:8px;font-size:12.5px;font-weight:650;color:${K.ink2};background:#fff;border:1px solid ${K.line};border-radius:999px;padding:4px 11px}
  .sa-bf:hover{border-color:#c6d4dc;color:${K.ink}}
  .sa-bf .ok{color:#18794e;font-weight:800}.sa-bf .no{color:#b42318;font-weight:800}
  .sa-bf .car{display:inline-block;transition:transform .2s;font-size:10px}
  .sa-bf.open .car{transform:rotate(180deg)}
  .oh2 .sa tr.pr{display:none}.oh2 .sa tr.pr.show{display:table-row}
  .oh2 .sa tr.top td{border-bottom:1px solid ${K.line2}}.oh2 .sa tr.top.open td{border-bottom:0}
  .oh2-tbl thead tr.grp th{top:0;z-index:3;font-size:10.5px;letter-spacing:1.2px;padding:6px 8px 4px;border-bottom:0;background:#fff;height:26px}
  .oh2-tbl thead tr.cols th{top:26px}
  .oh2-tbl th.gw{color:${K.shelf};box-shadow:inset 0 -2px 0 ${K.shelf}}
  .oh2-tbl th.ga{color:${K.fba};box-shadow:inset 0 -2px 0 ${K.fba}}
  .oh2-tbl th.gt{color:${K.brand};box-shadow:inset 0 -2px 0 ${K.brand}}
  .oh2-tbl th.gs{color:${K.sales};box-shadow:inset 0 -2px 0 ${K.sales}}
  .oh2-tbl td.bw{box-shadow:inset 0 0 0 999px rgba(15,118,110,.045)}
  .oh2-tbl td.ba{box-shadow:inset 0 0 0 999px rgba(29,100,200,.05)}
  .oh2-tbl td.bs{box-shadow:inset 0 0 0 999px rgba(109,63,192,.045)}
  .oh2-tbl td.bp{box-shadow:inset 0 0 0 999px rgba(13,68,80,.04)}
  .oh2-tbl th.gp{color:${K.brand};box-shadow:inset 0 -2px 0 ${K.brand}}
  .oh2-tbl td.z{color:${K.muted}}
  .oh2-rs{min-width:900px}
  .oh2-rs-head{display:flex;justify-content:space-between;align-items:center;gap:10px 20px;flex-wrap:wrap;margin:4px 2px 12px;font-size:15px;color:${K.ink2}}
  .oh2-rs-head b{color:${K.ink}}
  .oh2-rs-head input{width:64px;padding:5px 8px;border:1px solid ${K.line};border-radius:8px;font:inherit;font-weight:800;text-align:center}
  .oh2-rs-sum{font-size:15px}
  .oh2-rs-kind{display:inline-block;font-size:10.5px;font-weight:800;letter-spacing:.6px;text-transform:uppercase;padding:1px 6px;border-radius:5px;margin-right:7px;background:#eef3f6;color:${K.ink2};vertical-align:2px}
  .oh2-rs-kind.duo{background:#fdecea;color:#c0392b}
  .oh2-rs-foot{font-size:13px;color:${K.muted};margin:8px 2px 0}
  @media (max-width:760px){.oh2-rs{min-width:820px}.oh2-rs col.c1{width:170px!important}.oh2-rs td:first-child .t{font-size:14px}.oh2-rs .big{font-size:17px}}
  .oh2-tbl td.g1,.oh2-tbl th.g1{border-left:1px solid ${K.line}}
  .oh2-tbl tr td:first-child{position:sticky;left:0;z-index:1;background:#fff}
  .oh2-tbl thead th:first-child{position:sticky;left:0;z-index:4}
  .oh2-tbl th.srt{cursor:pointer;user-select:none}.oh2-tbl th.srt:hover{color:${K.ink}}
  .oh2-tbl th.srt.on{color:${K.brand}}
  .oh2-tbl.compact td{padding:5px 8px}.oh2-tbl.compact .big{font-size:16px}
  .oh2-tbl.compact .nm img,.oh2-tbl.compact .nm .ph{width:26px;height:26px;flex-basis:26px}
  .oh2-tbl.compact .nm .t div{display:none}
  .oh2 *{box-sizing:border-box}
  .oh2-head{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;flex-wrap:wrap;margin:2px 2px 14px}
  .oh2-head h2{margin:0;font-size:28px;font-weight:800;letter-spacing:-.3px}
  .oh2-head p{margin:3px 0 0;color:${K.ink2};font-size:16px}
  .oh2-acts{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .oh-btn{all:unset;box-sizing:border-box;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;font-size:16px;font-weight:750;border-radius:10px;padding:9px 14px;line-height:1.1;white-space:nowrap;transition:transform .15s,box-shadow .2s,background .2s,border-color .2s}
  .oh-btn:focus-visible{outline:2px solid ${K.brand};outline-offset:2px}
  .oh-btn.primary{background:${K.amz};color:#131921;box-shadow:0 4px 14px -6px rgba(255,153,0,.8)}
  .oh-btn.primary:hover{background:#ffad33;transform:translateY(-1px)}
  .oh-btn.secondary{background:${K.brand};color:#fff;box-shadow:0 4px 14px -6px rgba(13,68,80,.7)}
  .oh-btn.secondary:hover{background:#145c6c;transform:translateY(-1px)}
  .oh-btn.ghost{background:#fff;color:${K.brand};border:1px solid ${K.line}}
  .oh-btn.ghost:hover{border-color:#c6d4dc;background:#fbfdfe}
  .oh-btn.oh2-pre{background:#7a4fb5;color:#fff}
  .oh-btn.oh2-pre:hover{background:#6a3fa5;transform:translateY(-1px)}
  .oh-btn.quiet{color:${K.ink2};padding:7px 10px;font-weight:700}
  .oh-btn.quiet:hover{background:#f1f5f8;color:${K.ink}}
  .oh-btn.sm{font-size:14px;padding:7px 11px;border-radius:9px}
  .oh-btn[disabled]{opacity:.55;pointer-events:none}
  .oh2-pill{display:inline-flex;align-items:center;gap:7px;font-size:14px;font-weight:700;border-radius:999px;padding:7px 12px;background:#fff;border:1px solid ${K.line};color:${K.ink2};cursor:pointer}
  .oh2-pill i{width:8px;height:8px;border-radius:50%;background:${K.good}}
  .oh2-pill.warn{border-color:#f1d9a6;background:${K.warnBg};color:${K.warn}}.oh2-pill.warn i{background:${K.warn}}
  .oh2-pill.run i{background:${K.info};animation:ohp 1.2s infinite}
  @keyframes ohp{0%,100%{opacity:1}50%{opacity:.3}}
  .oh2-syncbox{display:none;margin:-6px 0 14px;background:#fff;border:1px solid ${K.line};border-radius:12px;padding:12px 14px;font-size:15px;color:${K.ink2}}
  .oh2-syncbox.on{display:block}
  .oh2-tiles{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:12px;margin-bottom:14px}
  .oh2-tile{all:unset;box-sizing:border-box;cursor:pointer;background:#fff;border:1px solid ${K.line};border-radius:14px;padding:13px 15px;box-shadow:0 1px 2px rgba(16,24,40,.04);transition:transform .2s,box-shadow .2s,border-color .2s;min-width:0;position:relative;overflow:hidden}
  .oh2-tile::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--c,${K.line})}
  .oh2-tile:hover{transform:translateY(-1px);border-color:#c6d4dc;box-shadow:0 14px 28px -20px rgba(16,24,40,.35)}
  .oh2-tile.on{border-color:${K.brand};box-shadow:0 0 0 3px rgba(13,68,80,.08)}
  .oh2-tile .l{font-size:14px;font-weight:750;color:${K.ink2};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .oh2-tile .v{font-size:28px;font-weight:850;letter-spacing:-.5px;margin-top:4px;font-variant-numeric:normal}
  .oh2-tile .s{font-size:13px;color:${K.muted};margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  /* #ohTop wraps the head, tiles and toolbar; display:contents lets the toolbar
     stick for the whole list instead of only inside that wrapper (it never stuck) */
  .oh2 #ohTop{display:contents}
  .oh2-bar{position:sticky;top:var(--ohtop,0px);z-index:5;display:flex;gap:10px;align-items:center;flex-wrap:wrap;background:rgba(244,247,249,.92);backdrop-filter:saturate(1.4) blur(8px);-webkit-backdrop-filter:saturate(1.4) blur(8px);padding:10px 0;margin-bottom:12px;border-bottom:1px solid transparent}
  .oh2-bar.stuck{border-bottom-color:${K.line}}
  .oh2-search{position:relative;flex:1 1 260px;min-width:200px}
  .oh2-search input{width:100%;font:inherit;font-size:17px;padding:11px 36px 11px 38px;border:1px solid ${K.line};border-radius:10px;background:#fff;color:${K.ink};outline:none;transition:border-color .2s,box-shadow .2s}
  .oh2-search input:focus{border-color:${K.brand};box-shadow:0 0 0 3px rgba(13,68,80,.1)}
  .oh2-search svg{position:absolute;left:12px;top:50%;width:16px;height:16px;transform:translateY(-50%);color:${K.muted}}
  .oh2-search kbd{position:absolute;right:10px;top:50%;transform:translateY(-50%);font:600 11px/1 ui-monospace,monospace;color:${K.muted};border:1px solid ${K.line};border-bottom-width:2px;border-radius:5px;padding:3px 6px;background:#fff}
  .oh2-chips{display:flex;gap:6px;flex-wrap:wrap}
  .oh2-chip{all:unset;cursor:pointer;font-size:15px;font-weight:700;color:${K.ink2};background:#fff;border:1px solid ${K.line};border-radius:999px;padding:7px 12px;white-space:nowrap;transition:all .15s}
  .oh2-chip:hover{border-color:#c6d4dc;color:${K.ink}}
  .oh2-chip.on{background:${K.brand};border-color:${K.brand};color:#fff}
  .oh2-sel{font:inherit;font-size:16px;font-weight:650;color:${K.ink};padding:10px 12px;border:1px solid ${K.line};border-radius:10px;background:#fff;max-width:240px}
  .oh2-seg{display:inline-flex;background:#e9eff3;border-radius:10px;padding:3px}
  .oh2-seg button{all:unset;cursor:pointer;font-size:15px;font-weight:750;color:${K.ink2};padding:7px 12px;border-radius:8px}
  .oh2-seg button.on{background:#fff;color:${K.ink};box-shadow:0 1px 2px rgba(16,24,40,.12)}
  .oh2-count{font-size:14px;color:${K.muted};margin:0 2px 10px}
  .oh2-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
  .oh2-card{background:#fff;border:1px solid ${K.line};border-radius:14px;box-shadow:0 1px 2px rgba(16,24,40,.04);padding:20px 20px 14px;min-width:0;display:flex;flex-direction:column;gap:14px;transition:box-shadow .2s,border-color .2s;animation:ohin .45s cubic-bezier(.2,.7,.2,1) both;animation-delay:var(--d,0ms)}
  .oh2-grid.still .oh2-card{animation:none}
  .oh2-card:hover{border-color:#d3dde4;box-shadow:0 16px 32px -22px rgba(16,24,40,.35)}
  @keyframes ohin{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  .oh2-top{display:grid;grid-template-columns:96px minmax(0,1fr) auto;gap:16px;align-items:start}
  .oh2-img{width:96px;height:96px;border-radius:12px;background:#f3f6f8;display:grid;place-items:center;overflow:hidden;border:1px solid ${K.line2}}
  .oh2-img img{width:100%;height:100%;object-fit:contain;background:#fff;cursor:zoom-in}
  .oh2-img span{font-size:28px;opacity:.55}
  .oh2-name{font-size:19px;font-weight:750;line-height:1.35}
  .oh2-name a{color:${K.ink}!important;border-bottom:0!important;font-weight:750!important}
  .oh2-name a:hover{color:${K.brand}!important}
  .oh2-tags{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
  .oh2-tag{display:inline-flex;align-items:center;gap:5px;font-size:14px;font-weight:700;border-radius:8px;padding:4px 8px;background:#f3f6f8;color:${K.ink2};border:1px solid ${K.line2};cursor:pointer;white-space:nowrap}
  .oh2-tag:hover{border-color:#c6d4dc;color:${K.ink}}
  .oh2-tag b{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:750;color:${K.ink};letter-spacing:.2px}
  .oh2-tag.loc b{font-family:inherit}
  .oh2-tag.loc.none{background:${K.critBg};border-color:#f5cccc;color:${K.crit}}
  .oh2-tag.duo{background:#fff1f6;border-color:#f6d3e1;color:#a3305d;cursor:default}
  .oh2-av{text-align:right;min-width:92px}
  .oh2-av .n{font-size:34px;font-weight:850;letter-spacing:-.8px;line-height:1}
  .oh2-av .n.zero{color:${K.crit}}
  .oh2-av .l{font-size:13px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:${K.muted};margin-top:4px}
  .oh2-av .c{display:inline-block;margin-top:6px;font-size:14px;font-weight:750;color:${K.brand};cursor:pointer;white-space:nowrap}
  .oh2-av .c small{display:block;font-size:13px;font-weight:600;color:${K.muted}}
  .oh2-stock{display:flex;height:8px;border-radius:999px;overflow:hidden;gap:2px;background:#fff}
  .oh2-stock i{display:block;height:100%}
  .oh2-stock.empty{background:#eef2f5}
  .oh2-gt{background:#eef4f6}
  .oh2-gt .v{color:${K.brand}}
  .oh2-st.oh2-gt .x{font-size:10px;font-weight:700;letter-spacing:0;overflow:visible;text-overflow:clip}
  .oh2-stats{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));border:1px solid ${K.line2};border-radius:12px;background:#f8fafb;overflow:hidden}
  .oh2-st{padding:9px 6px 8px;text-align:center;border-left:1px solid ${K.line2};min-width:0}
  .oh2-st:first-child{border-left:0}
  .oh2-st .k{display:flex;align-items:center;justify-content:center;gap:5px;font-size:13px;font-weight:750;color:${K.muted};white-space:nowrap}
  .oh2-st .k i{width:7px;height:7px;border-radius:2px}
  .oh2-st .v{font-size:18px;font-weight:800;margin-top:3px;white-space:nowrap}
  .oh2-st .v.dim{color:#a8b4be;font-weight:700}
  .oh2-st .x{font-size:13px;color:${K.muted};margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .oh2-lines{display:flex;flex-direction:column;gap:10px}
  .oh2-lh{display:flex;align-items:center;gap:8px;min-width:0;font-size:13.5px;font-weight:700;margin:0 2px 5px}
  .oh2-lh .sa-kind{margin:0;flex:none}.oh2-lh .nm{min-width:0}.oh2-lh .u{flex:none;margin-left:auto;font-size:12px;color:${K.muted}}
  .oh2-badge{display:inline-flex;align-items:center;gap:4px;font-size:14px;font-weight:800;border-radius:999px;padding:2px 8px}
  .oh2-badge.good{background:${K.goodBg};color:${K.good}}.oh2-badge.warn{background:${K.warnBg};color:${K.warn}}.oh2-badge.crit{background:${K.critBg};color:${K.crit}}
  .oh2-alert{display:flex;gap:10px;align-items:flex-start;font-size:15px;border-radius:10px;padding:9px 11px;line-height:1.45}
  .oh2-alert.crit{background:${K.critBg};color:${K.crit}}.oh2-alert.warn{background:${K.warnBg};color:${K.warn}}
  .oh2-alert > div{min-width:0}
  .oh2-alert .shr{display:contents}
  .oh2-alert .shr > div{border:0!important;background:none!important;padding:0!important;margin:0!important;color:inherit!important}
  .oh2-more{border-top:1px solid ${K.line2};padding-top:2px}
  /* SELLS AS — one calm table: light header, one ink colour for numbers,
     a three-line listing cell, duo parts as tiles (owner 11/5: "make it look
     professional"). Classes are .sa-* so nothing else on the page restyles
     them (the old ones shared .oh2-pill with the sync pill, and the page's
     dark table header leaked in). */
  .oh2 .sa{width:100%;border-collapse:separate;border-spacing:0;table-layout:fixed;margin:4px 0 8px;font-variant-numeric:tabular-nums}
  .oh2 .sa th{background:transparent!important;color:${K.muted}!important;font-size:11px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;text-align:center;padding:6px 6px 8px;border:0;border-bottom:1px solid ${K.line};line-height:1.25;vertical-align:bottom}
  .oh2 .sa th:first-child{width:38%;text-align:left;padding-left:14px}
  .oh2 .sa td{padding:12px 6px;text-align:center;vertical-align:middle;font-size:15px;font-weight:650;color:${K.ink};border-bottom:1px solid ${K.line2};background:#fff}
  .oh2 .sa td.z{color:#b4bec7;font-weight:500}
  .oh2 .sa td.lst{text-align:left;padding-left:14px;border-left:3px solid transparent}
  .oh2 .sa tr.g-duo td{background:#fffafa}
  .oh2 .sa tr.g-duo td.lst,.oh2 .sa tr.g-duo td.pt{border-left-color:#e5484d}
  .oh2 .sa tr.g-single td.lst{border-left-color:${K.brand}}
  .oh2 .sa tr.top td{border-bottom:0}
  .sa-kind{display:inline-block;font-size:10.5px;font-weight:800;letter-spacing:.8px;padding:2px 7px;border-radius:4px;margin-bottom:5px}
  .sa-kind.duo{background:#fdecea;color:#b42318}
  .sa-kind.single{background:#eef2f5;color:${K.ink2}}
  .sa-name{font-size:14.5px;font-weight:650;color:${K.ink};line-height:1.3}
  .sa-name a,.sa-tn a{color:inherit!important;border-bottom:0!important}
  .sa-name a:hover,.sa-tn a:hover{text-decoration:underline!important}
  .sa-meta{display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:5px;font-size:12px;color:${K.muted}}
  .sa-meta b{font-weight:600;letter-spacing:.3px;margin-right:4px;font-size:10.5px;text-transform:uppercase}
  .sa-meta .m{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:${K.ink2};cursor:pointer}
  .sa-meta .e{color:${K.brand};cursor:pointer;font-weight:600}
  .oh2 .sa td.pt{text-align:left;padding:0 14px 14px 14px;border-left:3px solid transparent}
  .sa-ptl{font-size:10.5px;font-weight:800;letter-spacing:.8px;color:${K.muted};text-transform:uppercase;margin-bottom:6px}
  .sa-parts{display:grid;grid-template-columns:1fr 1fr minmax(150px,auto);gap:8px;align-items:stretch}
  .sa-tile{display:flex;align-items:center;gap:10px;background:#fff;border:1px solid ${K.line};border-radius:10px;padding:9px 12px;min-width:0}
  .sa-ab{flex:none;width:22px;height:22px;border-radius:50%;background:#fdecea;color:#b42318;font-size:11.5px;font-weight:800;display:flex;align-items:center;justify-content:center}
  .sa-tn{flex:1;min-width:0;font-size:13.5px;font-weight:600;color:${K.ink};line-height:1.3}
  .sa-tn small{display:block;font-size:11.5px;font-weight:500;color:${K.muted}}
  .sa-free{flex:none;text-align:right;line-height:1.1}
  .sa-free b{display:block;font-size:19px;font-weight:750}
  .sa-free span{font-size:10.5px;font-weight:700;letter-spacing:.6px;color:${K.muted};text-transform:uppercase}
  .sa-res{border-radius:10px;padding:9px 14px;display:flex;flex-direction:column;justify-content:center;text-align:center}
  .sa-res.ok{background:#ecf8f0;border:1px solid #bfe6cc;color:#18794e}
  .sa-res.no{background:#fdf0ef;border:1px solid #f4cfcb;color:#b42318}
  .sa-res span{font-size:10.5px;font-weight:800;letter-spacing:.8px;text-transform:uppercase}
  .sa-res b{font-size:20px;font-weight:800;line-height:1.15}
  .sa-res small{font-size:11.5px;font-weight:600}
  .oh2 .sa tr.tot td{background:#f7f9fb;font-weight:750;border-bottom:0}
  .oh2 .sa tr.tot td.lst{font-size:11px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:${K.muted}}
  @media (max-width:640px){
    .oh2 .sa thead{display:none}
    .oh2 .sa,.oh2 .sa tbody{display:block}
    .oh2 .sa tr{display:grid;grid-template-columns:repeat(3,1fr)}
    .oh2 .sa td{border-bottom:0;padding:8px 4px}
    .oh2 .sa td.lst,.oh2 .sa td.pt{grid-column:1/-1}
    .oh2 .sa td[data-l]::before{content:attr(data-l);display:block;font-size:10px;font-weight:700;color:${K.muted};text-transform:uppercase;letter-spacing:.5px;margin-bottom:2px}
    .oh2 .sa tr{border-left:3px solid transparent;border-bottom:1px solid ${K.line2}}
    .oh2 .sa tr.g-duo{border-left-color:#e5484d;background:#fffafa}.oh2 .sa tr.g-single{border-left-color:${K.brand}}
    .oh2 .sa td.lst,.oh2 .sa td.pt{border-left:0}
    .oh2 .sa tr.top{border-bottom:0}
    .oh2 .sa tr.pr{display:none}.oh2 .sa tr.pr.show{display:block}
    .sa-parts{grid-template-columns:1fr}
    .oh2 .sa td:empty{display:none}
  }
  .oh2-more summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;font-size:15px;font-weight:750;color:${K.ink2};padding:8px 2px}
  .oh2-more summary::-webkit-details-marker{display:none}
  .oh2-more summary::before{content:"";width:7px;height:7px;border-right:2px solid ${K.muted};border-bottom:2px solid ${K.muted};transform:rotate(-45deg);transition:transform .2s;margin:0 3px 0 2px}
  .oh2-more[open] summary::before{transform:rotate(45deg)}
  .oh2-more summary .cnt{font-weight:650;color:${K.muted}}
  .oh2-duo{width:100%;border-collapse:collapse;font-size:15px;margin:2px 0 6px;table-layout:fixed}
  .oh2-duo th{font-size:13px;font-weight:750;color:${K.muted};text-align:center;padding:4px 6px;white-space:normal;line-height:1.25}
  .oh2-duo th:first-child{width:27%}
  .oh2-duo th:nth-child(3),.oh2-duo th:nth-child(4){width:18%}
  .oh2-duo td:first-child{overflow-wrap:anywhere}
  .oh2-duo td .oh2-mono{white-space:nowrap}
  .oh2-duo th:first-child{text-align:left}
  .oh2-duo td{padding:7px 6px;border-top:1px solid ${K.line2};text-align:center;vertical-align:middle}
  .oh2-duo td:first-child{text-align:left}
  .oh2-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px;font-weight:700;color:${K.info};cursor:pointer}
  .oh2-amz{margin:2px 0 6px}
  .oh2-amz > div{background:#f8fafb!important;border:1px solid ${K.line2};border-radius:12px!important;padding:8px 4px!important;margin:0!important}
  .oh2-foot{display:flex;gap:8px;align-items:center;flex-wrap:wrap;border-top:1px solid ${K.line2};padding-top:10px;margin-top:-2px}
  .oh2-foot .sp{flex:1}
  .oh2-foot .meta{font-size:14px;color:${K.muted}}
  .oh2-tblwrap{background:#fff;border:1px solid ${K.line};border-radius:14px;overflow:auto;box-shadow:0 1px 2px rgba(16,24,40,.04);max-height:calc(100vh - 160px)}
  .oh2-tbl{width:100%;border-collapse:separate;border-spacing:0;font-size:16px;table-layout:fixed;min-width:1080px}
  .oh2-tbl th{position:sticky;top:0;z-index:1;background:#f6f9fb;font-size:13px;font-weight:800;letter-spacing:.3px;color:${K.ink2};text-align:center;padding:10px 8px;border-bottom:1px solid ${K.line};white-space:nowrap}
  .oh2-tbl th:first-child{text-align:left;padding-left:16px}
  .oh2-tbl td{padding:10px 8px;border-bottom:1px solid ${K.line2};text-align:center;font-variant-numeric:tabular-nums;vertical-align:middle}
  .oh2-tbl td:first-child{text-align:left;padding-left:16px}
  .oh2-tbl tr:hover td{background:#fafcfd}
  .oh2-tbl .big{font-size:19px;font-weight:850}
  .oh2-tbl .nm{display:flex;gap:10px;align-items:center;min-width:0}
  .oh2-tbl .nm img,.oh2-tbl .nm .ph{width:36px;height:36px;border-radius:8px;object-fit:contain;background:#f3f6f8;border:1px solid ${K.line2};flex:0 0 36px}
  .oh2-tbl .nm .t{min-width:0}
  .oh2-tbl .nm a{color:${K.ink}!important;border-bottom:0!important;font-weight:700!important}
  .oh2-empty{grid-column:1/-1;display:flex;flex-direction:column;align-items:center;text-align:center;gap:8px;padding:48px 16px;background:#fff;border:1px dashed #d5e0e6;border-radius:14px}
  .oh2-empty .ill{width:60px;height:60px;border-radius:18px;background:linear-gradient(135deg,#f1f6f8,#e6eff3);display:grid;place-items:center;font-size:30px}
  .oh2-empty b{font-size:18px}.oh2-empty span{font-size:16px;color:${K.ink2};max-width:380px}
  .oh2-sk{background:linear-gradient(90deg,#eef2f5 25%,#f8fafb 37%,#eef2f5 63%);background-size:400% 100%;animation:ohsh 1.4s ease infinite;border-radius:8px}
  @keyframes ohsh{0%{background-position:100% 50%}100%{background-position:0 50%}}
  .oh2-classic-link{font-size:14px;font-weight:700;color:${K.muted};cursor:pointer;text-decoration:underline;text-underline-offset:3px}
  @media (max-width:1280px){.oh2-tiles{grid-template-columns:repeat(4,minmax(0,1fr))}}
  @media (max-width:1100px){.oh2-grid{grid-template-columns:1fr}}
  @media (max-width:760px){
    .oh2-tiles{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
    .oh2-tile .v{font-size:23px}
    .oh2-top{grid-template-columns:64px minmax(0,1fr)}
    .oh2-img{width:64px;height:64px;border-radius:10px}
    .oh2-av{grid-column:1/-1;display:flex;align-items:baseline;gap:10px;text-align:left}
    .oh2-av .l{margin:0}.oh2-av .c{margin:0 0 0 auto;text-align:right}
    .oh2-stats{grid-template-columns:repeat(3,minmax(0,1fr))}
    .oh2-st:nth-child(4),.oh2-st:nth-child(7){border-left:0}.oh2-st:nth-child(n+4){border-top:1px solid ${K.line2}}
    .oh2-bar{position:static}
    .oh2-search kbd{display:none}
    .oh2-chips{flex-wrap:nowrap;overflow-x:auto;width:100%;padding-bottom:2px;scrollbar-width:none}
    .oh2-chips::-webkit-scrollbar{display:none}
    .oh2-sel{flex:1;max-width:none}
  }
  @media (prefers-reduced-motion:reduce){.oh2 *{animation:none!important;transition:none!important}}
  `;
  function injectCss() { if (document.getElementById('oh2css')) return; const s = document.createElement('style'); s.id = 'oh2css'; s.textContent = CSS; document.head.appendChild(s); }

  const FILTERS = [['all', 'All'], ['instock', 'In stock'], ['lowstock', 'Low (1–20)'], ['outstock', 'Out of stock'], ['pending', 'Pending prep'], ['duoonly', 'Duo items'], ['duobuildable', 'Duos I can build'], ['sspicks', '⭐ Smart Scout picks'], ['hidden', '🙈 Hidden']];
  const searchIco = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>';

  // ---------- chrome: header, tiles, sticky toolbar ----------
  function chrome() {
    const top = document.getElementById('ohTop'); if (!top) return;
    if (top.dataset.built === '1') return;
    top.dataset.built = '1';
    const sortSrc = document.getElementById('sortOnhand');
    const sortOpts = sortSrc ? [...sortSrc.options].map(o => '<option value="' + E(o.value) + '">' + E(o.text) + '</option>').join('') : '';
    top.innerHTML =
      '<div class="oh2-head"><div><h2>On hand</h2><p>Every product on the shelf, in prep, on the way and at Amazon</p></div>' +
      '<div class="oh2-acts"><span class="oh2-pill" id="oh2Sync" title="Amazon sync — click for details"><i></i><span>Checking sync…</span></span>' +
      '<button class="oh-btn ghost sm" id="oh2Add">＋ Add product</button>' +
      '<button class="oh-btn ghost sm" id="oh2Img">Pull images</button>' +
      '<button class="oh-btn secondary sm" id="oh2SyncBtn">↻ Sync with Amazon</button>' +
      '<span class="oh2-classic-link" id="oh2Classic" title="Back to the classic On Hand screen">Classic view</span></div></div>' +
      '<div class="oh2-syncbox" id="oh2SyncBox"></div>' +
      '<div id="oh2AddWrap"></div>' +
      '<div class="oh2-tiles" id="oh2Tiles">' + [0, 1, 2, 3, 4, 5, 6].map(() => '<div class="oh2-tile" style="cursor:default">' + '<div class="oh2-sk" style="height:11px;width:60%"></div><div class="oh2-sk" style="height:22px;width:45%;margin-top:8px"></div></div>').join('') + '</div>' +
      '<div class="oh2-bar" id="oh2Bar"><div class="oh2-search">' + searchIco + '<input id="oh2Q" type="search" placeholder="Search name or ASIN" autocomplete="off"><kbd>/</kbd></div>' +
      '<div class="oh2-chips" id="oh2Chips">' + FILTERS.map(f => '<button class="oh2-chip" data-f="' + f[0] + '">' + f[1] + '</button>').join('') + '</div>' +
      '<select class="oh2-sel" id="oh2Sort" title="Sort">' + sortOpts + '</select>' +
      '<span class="oh2-seg" id="oh2Lay"><button data-lay="cards">Cards</button><button data-lay="table">Table</button><button data-lay="restock" title="What each listing needs to reach a target number of days at Amazon">Restock</button></span>' +
      '<span class="oh2-seg" id="oh2Den" title="Row height in the table"><button data-den="roomy">Roomy</button><button data-den="compact">Compact</button></span></div>' +
      '<div class="oh2-count" id="oh2Count"></div>';
    // the classic "add product" box moves up here while the new look is on
    const box = document.getElementById('addProductBox'); if (box) document.getElementById('oh2AddWrap').appendChild(box);
    wire(top);
    syncPill();
    const ss = document.getElementById('syncStatus');
    if (ss && 'MutationObserver' in window) new MutationObserver(syncPill).observe(ss, { childList: true, subtree: true, characterData: true });
  }
  function wire(top) {
    const q = document.getElementById('oh2Q'), src = document.getElementById('searchOnhand');
    q.value = src ? src.value : '';
    q.addEventListener('input', () => { if (src) src.value = q.value; renderOnhand(); });
    document.addEventListener('keydown', e => {
      if (e.key !== '/' || !document.getElementById('onhand').classList.contains('active') || !document.getElementById('onhand').classList.contains('oh2')) return;
      const t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      e.preventDefault(); q.focus(); q.select();
    });
    document.getElementById('oh2Chips').addEventListener('click', e => { const b = e.target.closest('[data-f]'); if (b) setFilter(b.dataset.f); });
    const sort = document.getElementById('oh2Sort'), sortSrc = document.getElementById('sortOnhand');
    if (sortSrc) sort.value = sortSrc.value;
    sort.addEventListener('change', () => { if (sortSrc) sortSrc.value = sort.value; renderOnhand(); });
    document.getElementById('oh2Lay').addEventListener('click', e => { const b = e.target.closest('[data-lay]'); if (!b) return; store.set('ohLayout', b.dataset.lay); renderOnhand(); });
    document.getElementById('oh2Den').addEventListener('click', e => { const b = e.target.closest('[data-den]'); if (!b) return; store.set('ohDensity', b.dataset.den); renderOnhand(); });
    document.getElementById('oh2Tiles').addEventListener('click', e => { const t = e.target.closest('[data-go]'); if (t) tileGo(t.dataset.go); });
    document.getElementById('oh2Add').addEventListener('click', () => { if (typeof toggleAddProduct === 'function') toggleAddProduct(); });
    document.getElementById('oh2Img').addEventListener('click', () => { if (typeof pullImages === 'function') pullImages(); });
    document.getElementById('oh2SyncBtn').addEventListener('click', () => { if (typeof syncFba === 'function') syncFba(); });
    document.getElementById('oh2Sync').addEventListener('click', () => document.getElementById('oh2SyncBox').classList.toggle('on'));
    document.getElementById('oh2Classic').addEventListener('click', () => window.OH2.setOn(false));
    // the toolbar sticks under the app header; a hairline appears once it does
    const hd = document.querySelector('header');
    const bar = document.getElementById('oh2Bar');
    const topPx = typeof stickyTop === 'function' ? stickyTop() : ((hd && getComputedStyle(hd).position === 'sticky') ? hd.offsetHeight : 0);
    bar.style.setProperty('--ohtop', topPx + 'px');
    window.addEventListener('scroll', () => { const r = bar.getBoundingClientRect(); bar.classList.toggle('stuck', r.top <= topPx + 1); }, { passive: true });
  }
  function setFilter(f) {
    const src = document.getElementById('filterOnhand'); if (src) src.value = f;
    renderOnhand();
  }
  function tileGo(go) {
    if (go === 'pendingprep' || go === 'prep') {
      const b = [...document.querySelectorAll('.tab')].find(t => (t.getAttribute('onclick') || '').indexOf("showTab('" + go + "'") >= 0);
      if (b && typeof showTab === 'function') { showTab(go, { currentTarget: b, target: b }); window.scrollTo({ top: 0, behavior: 'smooth' }); }
      return;
    }
    if (go === 'transit') { const s = document.getElementById('sortOnhand'); if (s) s.value = 'transit_desc'; const f = document.getElementById('filterOnhand'); if (f) f.value = 'all'; renderOnhand(); return; }
    setFilter(go);
  }
  // Sync status as a pill (the classic red wall of text, folded away).
  function syncPill() {
    const pill = document.getElementById('oh2Sync'), box = document.getElementById('oh2SyncBox'), ss = document.getElementById('syncStatus');
    if (!pill || !ss) return;
    const txt = ss.textContent || '';
    const running = /syncing|reading|step|…/i.test(txt) && !/last synced/i.test(txt);
    const bad = /ECONN|error|failed|refused|denied|timed out/i.test(txt);
    const ago = (txt.match(/\(([^)]*ago)\)/) || [])[1];
    pill.className = 'oh2-pill' + (running ? ' run' : bad ? ' warn' : '');
    pill.querySelector('span').textContent = running ? 'Syncing with Amazon…' : (bad ? 'Synced with problems' + (ago ? ' · ' + ago : '') : (ago ? 'Synced ' + ago : (txt.trim() ? 'Amazon sync' : 'Not synced yet')));
    box.innerHTML = ss.innerHTML || '<span>No sync has run yet.</span>';
  }

  // ---------- tiles ----------
  function paintTiles(filter) {
    const box = document.getElementById('oh2Tiles'); if (!box) return;
    let on = 0, held = 0, pend = 0, prep = 0, way = 0, low = 0, out = 0, skus = 0;
    for (const x of (products || [])) {
      skus++;
      const o = x.onhand || 0;
      if (o > 0 && o <= 20) low++; if (o <= 0) out++;
      if (x.is_bundle) continue;   // components carry a duo's bottles already
      on += o; held += x.fbm_held || 0; pend += x.pending_prep || 0; prep += x.prepped || 0; way += x.transit || 0;
    }
    const avail = Math.max(0, on - pend - prep - held);
    const T = [
      ['all', 'Products', n0(skus), 'tracked in the catalog', K.brand],
      ['instock', 'Available', n0(avail), 'of ' + n0(on) + ' on the shelf', K.shelf],
      ['pendingprep', 'Pending prep', n0(pend), 'open Pending Prep →', K.pend],
      ['prep', 'Prepped', n0(prep), 'open Prepped & Ready →', K.prep],
      ['transit', 'On the way', n0(way), 'sort by on the way', K.way],
      ['lowstock', 'Low stock', n0(low), '1–20 on the shelf', K.warn],
      ['outstock', 'Out of stock', n0(out), 'none on the shelf', K.crit]
    ];
    box.innerHTML = T.map(t => '<button class="oh2-tile' + (t[0] === filter && ['all', 'instock', 'lowstock', 'outstock'].includes(filter) ? ' on' : '') + '" data-go="' + t[0] + '" style="--c:' + t[4] + '"><div class="l">' + t[1] + '</div><div class="v">' + t[2] + '</div><div class="s">' + t[3] + '</div></button>').join('');
  }

  // ---------- one product ----------
  // FBA TOTAL (owner 12/8: "the 1036 is throwing me off. can we seperate the
  // on the shelf/available stock from that count because i see we have 600
  // available so i dont need it to count it twice"): the tile beside FBA cover
  // shows exactly what the cover counts, prepped + on the way (Amazon's
  // inbound) + at Amazon. The shelf is the big Available number on the card.
  function fbaTotal(p) {
    const lt = typeof listingTotals === 'function' ? listingTotals(p) : { at: 0, way: 0, prep: 0 };
    return (lt.at || 0) + (lt.way || 0) + (lt.prep || 0);
  }
  function stockBar(p, available) {
    const lt = typeof listingTotals === 'function' ? listingTotals(p) : { at: p.fba_total || 0, way: 0 };
    const seg = [[available, K.shelf, 'On the shelf, available'], [p.fbm_held || 0, '#5b8fc7', 'Held for FBM orders'], [p.pending_prep || 0, K.pend, 'Pending prep'], [p.prepped || 0, K.prep, 'Prepped'], [p.transit || 0, K.way, 'On the way to Amazon'], [lt.at || 0, K.fba, 'At Amazon (bottles)']];
    const tot = seg.reduce((t, s) => t + s[0], 0);
    if (!tot) return '<div class="oh2-stock empty" title="Nothing anywhere"></div>';
    return '<div class="oh2-stock">' + seg.filter(s => s[0] > 0).map(s => '<i title="' + E(s[2] + ': ' + n0(s[0])) + '" style="flex:' + s[0] + ';background:' + s[1] + '"></i>').join('') + '</div>';
  }
  function coverBadge(days) {
    if (days == null) return '<span class="v dim">—</span>';
    const d = Math.round(days), cls = d < 21 ? 'crit' : d < 45 ? 'warn' : 'good';
    return '<span class="oh2-badge ' + cls + '">' + (cls === 'crit' ? '▼ ' : '') + d + 'd</span>';
  }
  function stats(p, t) {
    const lt = typeof listingTotals === 'function' ? listingTotals(p) : { rows: [], at: 0, way: 0, rate: 0 };
    const split = (s, d) => (typeof sdSplit === 'function' && d != null) ? sdSplit(s, d) : '';
    const x = p.transit_split;
    // ONE LINE PER LISTING (owner 12/21: "the line that shows pending / prepped
    // / on the way, for duos it needs a second line .. make the top one for
    // single bottle, second line for the duo. do that for all duos"). The top
    // line is the bottle on its own, then each duo (or pack) in ITS units, all
    // from the figures the Sells as table uses, so the two always agree.
    const rows = (lt.rows || []).filter(r => !(p.pack_cards && r.pack && r.asin !== p.asin));
    if (!p.is_bundle && !p.is_part && rows.length > 1) {
      return '<div class="oh2-lines">' + rows.map(r => {
        const d = r.label === 'Duo' ? (products || []).find(q => q.asin === r.asin) || {} : null, ts = d && d.transit_split;
        const R = typeof coverRate === 'function' ? coverRate(r.asin, r.sold) : { mo: 0 }, unit = r.pack ? 'packs' : 'duos';
        // bottles known to be inside duos are on the duo's line; what can't be told apart stays here, said as "other"
        const way = d ? (ts && ts.asDuo) || 0 : Math.max(0, t - ((x && x.duo) || 0));
        const head = d
          ? '<span class="sa-kind duo">' + (r.pack ? 'PACK OF ' + r.pack : 'DUO') + '</span><span class="nm">' + (typeof amzLinkSized === 'function' ? amzLinkSized(r.asin, r.name || d.name || r.asin) : E(r.name || r.asin)) + '</span><span class="u">in ' + unit + '</span>'
          : '<span class="sa-kind single">SINGLE</span><span class="nm">This bottle on its own</span>';
        return '<div class="oh2-ln' + (d ? ' duo' : '') + '"><div class="oh2-lh">' + head + '</div>' +
          strip(p, { pend: d ? d.pending_as_duo || 0 : p.pending_single || 0, prep: r.prep || 0, way, waySub: !d && x && x.other ? x.other + ' other' : '', at: r.at, amzWay: r.way, allWay: lt.way, rate: R.mo,
            atTitle: d ? 'This listing at Amazon, in ' + unit : 'Single bottles at Amazon (not the ones inside duos)' }) + '</div>';
      }).join('') + '</div>';
    }
    return strip(p, { pend: p.pending_prep || 0, prep: p.prepped || 0, fbaPrep: lt.prep || 0, pendSub: split(p.pending_single, p.pending_duo), prepSub: split(p.prepped_single, p.prepped_duo), way: t,
      waySub: x ? [x.single ? x.single + ' single' : '', x.duo ? x.duo + ' in duos' : '', x.other ? x.other + ' other' : ''].filter(Boolean).join(' · ') : '',
      at: lt.at, amzWay: lt.way || 0, allWay: lt.way || 0, rate: lt.rate, atTitle: 'Bottles at Amazon across this product’s listings (single + duos)' });
  }
  // The seven tiles for one set of figures: L = { pend, prep, way, at, amzWay (Amazon's inbound), rate (a month) }
  function strip(p, L) {
    const fba = L.at + L.amzWay + (L.fbaPrep != null ? L.fbaPrep : L.prep), days = n => L.rate > 0 ? n / (L.rate / 30) : null;
    const cell = (k, c, v, sub, title) => '<div class="oh2-st"' + (title ? ' title="' + E(title) + '"' : '') + '><div class="k">' + (c ? '<i style="background:' + c + '"></i>' : '') + k + '</div><div class="v' + (v === 0 || v === '0' ? ' dim' : '') + '">' + v + '</div>' + (sub ? '<div class="x">' + E(sub) + '</div>' : '') + '</div>';
    // COVER WITH PENDING (owner 12/21, the empty seventh slot circled on a
    // screenshot: "id like that area to calculate, with pending prep + on the
    // way to amazon + at amazon = day of cover … if pending prep = present,
    // then do the calculation"): what FBA cover becomes once the jobs in
    // Pending Prep are sent. FBA cover's own count (prepped + on the way + at
    // Amazon) plus Pending Prep, at the same pace. Only where there is
    // pending prep; the slot stays empty otherwise.
    const withPending = L.pend > 0 ? '<div class="oh2-st" title="Days the stock lasts once Pending Prep is sent: pending prep + prepped + on the way + at Amazon (' + n0(L.pend + fba) + ' in all), at the same pace as FBA cover."><div class="k"><i style="background:' + K.pend + '"></i>With pending</div><div class="v">' + coverBadge(days(L.pend + fba)) + '</div><div class="x" style="font-size:10px;font-weight:700;overflow:visible;text-overflow:clip">(PENDING + FBA)</div></div>' : '';
    return '<div class="oh2-stats">' +
      cell('Pending', K.pend, n0(L.pend), L.pendSub) +
      cell('Prepped', K.prep, n0(L.prep), L.prepSub) +
      // tap: the shipments behind it, with Amazon's status (owner 11/30). When
      // the app says more is on the way than Amazon's own inbound count, say
      // so on the tile: a shipment Amazon received may not be cleared yet.
      '<div class="oh2-st" style="cursor:pointer" onclick="ohTransit(\'' + q1(p.asin) + '\',' + (L.allWay || 0) + ')" title="Left the warehouse, not checked in at Amazon yet. Tap for the shipments."><div class="k"><i style="background:' + K.way + '"></i>On the way</div><div class="v' + (L.way ? '' : ' dim') + '">' + n0(L.way) + '</div>' +
        (L.way > L.amzWay ? '<div class="x" style="color:#b7791f;font-weight:700" title="Amazon\'s own inbound count is lower. Tap to see which shipments.">⚠ Amz ' + n0(L.amzWay) + '</div>' : (L.waySub ? '<div class="x">' + E(L.waySub) + '</div>' : '')) + '</div>' +
      cell('At Amazon', K.fba, n0(L.at), L.amzWay ? L.amzWay + ' inbound' : '', L.atTitle) +
      '<div class="oh2-st oh2-gt" title="What FBA cover counts: prepped + on the way + at Amazon. The shelf (Available) is not in it."><div class="k">FBA total</div><div class="v">' + n0(fba) + '</div><div class="x">(PREP + WAY + AMZ)</div></div>' +
      '<div class="oh2-st" title="Days the stock lasts: prepped (labelled, ready to ship) + on the way + at Amazon, ÷ the 3P avg a month (the best estimate when there is no 3P avg). Loose stock and Pending Prep are not counted."><div class="k">FBA cover</div><div class="v">' + coverBadge(days(fba)) + '</div></div>' +
      withPending +
      '</div>';
  }
  // SELLS AS (owner 11/5: "it's getting hard to read what items I can make
  // into duos … this item is a DUO, part A has this many, part B has this
  // many, then the data on the duo: 3P avg, our sold, total, at Amazon / on
  // the way"). One table per product, one row per way it sells (the single,
  // then each duo), the same columns all the way down; under each duo, what
  // it's made of: each part's free bottles and how many duos that builds.
  // Replaces the two tables that repeated the duos ("Pairs into duos" and
  // "At Amazon by listing").
  function sellsAs(p, available) {
    // packs on their own cards leave this card's table (owner 12/1: "easier … than one giant card")
    const rows = (typeof listingRows === 'function' ? listingRows(p) : []).filter(r => !(p.pack_cards && r.pack && r.asin !== p.asin));
    if (!rows.length) return '';
    const byAsin = a => (products || []).find(x => x.asin === a) || {};
    const freeOf = a => { if (a === p.asin) return available; const x = byAsin(a); return Math.max(0, (x.onhand || 0) - (x.pending_prep || 0) - (x.prepped || 0) - (x.fbm_held || 0)); };
    const N = window._soldNow; if (!N && typeof loadSoldNow === 'function') loadSoldNow();
    const named = (a, nm) => typeof amzLinkSized === 'function' ? amzLinkSized(a, nm || byAsin(a).name || a) : E(nm || a);
    // Columns in shaded groups (owner 11/5): SALES (purple) | AT AMAZON (blue) | HEALTH.
    const num = (v, l, cls) => { const dl = l ? ' data-l="' + l + '"' : '', c = [cls || '', v == null || v === 0 ? 'z' : ''].join(' ').trim(); return '<td' + dl + (c ? ' class="' + c + '"' : '') + '>' + (v == null ? '—' : n0(v)) + '</td>'; };
    const metrics = (r) => {
      const sold = N ? (N.sold && N.sold[r.asin]) || 0 : null;
      const s3 = typeof ss3p === 'function' ? ss3p(r.asin) : null;
      const R = typeof coverRate === 'function' ? coverRate(r.asin, r.sold) : { mo: 0 }, tot = r.at + r.way;
      const cover = R.mo > 0 ? (tot + (r.prep || 0)) / (R.mo / 30) : null;
      return '<td data-l="We sold 30d" class="bs g1' + (sold ? '' : ' z') + '" title="' + E('Our own units sold, the last 30 days' + (r.sold != null ? ' · whole listing (all sellers, Keepa) ~' + n0(r.sold) + '/mo' : '')) + '">' + (sold == null ? '…' : n0(sold)) + '</td>' +
        (((T => T ? '<td data-l="Total / mo" class="bs' + (T.none ? ' z' : '') + '" title="' + E(T.t) + '">' + (T.none ? '<span style="font-size:11.5px;font-weight:700;color:#8a6d1f">' + E(T.s) + '</span>' : E(T.s) + '<div style="font-size:10.5px;font-weight:700;color:' + K.muted + '">total / mo</div>') + '</td>' : null)(typeof ssTotal === 'function' ? ssTotal(r.asin) : null)) ||
        (s3 ? '<td data-l="3P avg / mo" class="bs" title="' + E(s3.t) + '">~' + n0(s3.v) + '</td>'
          : (W => '<td data-l="3P avg / mo" class="bs z"' + (W ? ' title="' + E(W.t) + '"><span style="font-size:11.5px;font-weight:700;color:#8a6d1f">' + E(W.s) + '</span>' : '>—') + '</td>')(typeof ss3pWhy === 'function' ? ss3pWhy(r.asin) : null))) +
        num(r.at, 'At Amazon', 'ba g1') + num(r.way, 'On the way', 'ba') + num(tot, 'Total', 'ba') +
        '<td data-l="FBA cover" class="g1 ' + heat(cover) + '"' + (R.note ? ' title="' + E(R.note) + '"' : '') + '>' + coverBadge(cover) + '</td>';
    };
    const copy = (label, v, t) => v ? '<span><b>' + label + '</b><span class="m" onclick="copyText(\'' + q1(v) + '\',this)" title="' + t + '">' + E(v) + '</span></span>' : '';
    const parts = (duoAsin) => {
      const b = (typeof _bundles !== 'undefined' && _bundles || []).find(x => x.bundle_asin === duoAsin);
      // a pack of this item (owner 12/1): the one part is this bottle × n
      const pk = (p.packs || []).find(k => k.bundle_asin === duoAsin), word = pk ? 'pack' : 'duo';
      let L = pk ? [{ asin: p.asin, per: Math.max(1, pk.qty || 1) }] : b ? b.components.map(c => ({ asin: c.asin, per: c.qty || 1, name: c.name })) : null;
      if (!L) L = [{ asin: p.asin, per: 1 }].concat((p.partners || []).filter(pt => pt.bundle_asin === duoAsin).map(pt => ({ asin: pt.asin, per: 1, name: pt.name })));
      // this bottle first, as part A
      L.sort((x, y) => (y.asin === p.asin) - (x.asin === p.asin));
      const each = L.map(c => ({ c, f: freeOf(c.asin), can: Math.floor(freeOf(c.asin) / (c.per || 1)) }));
      const build = each.length ? Math.max(0, Math.min(...each.map(x => x.can))) : 0;
      const short = each.filter(x => x.can === build && build === 0).map((x, i) => 'ABCD'.charAt(each.indexOf(x)));
      const tiles = each.map((x, i) => '<div class="sa-tile"><span class="sa-ab">' + 'ABCD'.charAt(i) + '</span>' +
        '<div class="sa-tn">' + (x.c.asin === p.asin ? 'This bottle' : named(x.c.asin, x.c.name)) + '<small>' + (x.c.asin === p.asin ? 'the product on this card' : E(x.c.asin)) + (x.c.per > 1 ? ' · ×' + x.c.per + ' per ' + word : '') + '</small></div>' +
        '<div class="sa-free"><b style="color:' + (x.f > 0 ? '#18794e' : '#b42318') + '">' + n0(x.f) + '</b><span>free</span></div></div>').join('');
      const res = build > 0
        ? '<div class="sa-res ok"><span>Can build</span><b>' + n0(build) + '</b><small>' + word + (build === 1 ? '' : 's') + ' now</small></div>'
        : '<div class="sa-res no"><span>Can’t build</span><b>0</b><small>part ' + short.join(' & ') + ' is short</small></div>';
      return { html: '<div class="sa-ptl">Built from</div><div class="sa-parts">' + tiles + res + '</div>',
        sum: '<span>' + each.map((x, i) => '<b>' + 'ABCD'.charAt(i) + '</b> ' + n0(x.f)).join(' · ') + ' → ' + (build > 0 ? '<span class="ok">can build ' + n0(build) + '</span>' : '<span class="no">can’t build</span>') + '</span>' };
    };
    const nPack = rows.filter(r => r.label === 'Duo' && r.pack).length, nDuo = rows.filter(r => r.label === 'Duo').length - nPack, nSingle = rows.length - nDuo - nPack;
    const body = rows.map(r => {
      const d = byAsin(r.asin);
      if (r.label !== 'Duo') return '<tr class="g-single"><td class="lst"><span class="sa-kind single">SINGLE</span>' +
        '<div class="sa-name">This bottle on its own</div><div class="sa-meta">' + copy('ASIN', r.asin, 'Copy ASIN') + copy('FNSKU', p.fnsku, 'Copy FNSKU') + '</div></td>' + metrics(r) + '</tr>';
      const cq = typeof caseQtyOf === 'function' ? caseQtyOf(Object.assign({ is_bundle: true }, d)) : 6;
      // The parts fold away to one line (owner 11/5): tap it for the tiles.
      const withParts = !p.is_bundle, key = p.asin + '|' + r.asin, open = !!(window._saOpen && window._saOpen.has(key));
      const pt = withParts ? parts(r.asin) : null;
      return '<tr class="g-duo' + (withParts ? ' top' + (open ? ' open' : '') : '') + '" data-sak="' + E(key) + '"><td class="lst"><span class="sa-kind duo">' + (r.pack ? 'MULTI-PACK · ' + r.pack : (p.is_part || ((typeof _bundles !== 'undefined' && _bundles || []).find(x => x.bundle_asin === r.asin) || { components: [] }).components.some(c => ((products || []).find(q => q.asin === c.asin) || {}).is_part)) ? 'MULTI-PACK' : 'DUO') + '</span>' + (typeof stoppedChip === 'function' ? stoppedChip(r.asin) : '') +
        '<div class="sa-name">' + named(r.asin, r.name || d.name) + '</div><div class="sa-meta">' + copy('ASIN', r.asin, 'Copy duo ASIN') + copy('FNSKU', d.fnsku, 'Copy duo FNSKU') +
        '<span><b>Case</b><span class="e" onclick="setCaseQty(\'' + q1(r.asin) + '\',true)" title="Tap to change ' + (r.pack ? 'packs' : 'duos') + ' per case">' + cq + (r.pack ? ' packs' : ' duos') + ' ✎</span></span></div>' +
        (pt ? '<button class="sa-bf' + (open ? ' open' : '') + '" onclick="ohSaToggle(\'' + q1(key) + '\',this)" title="Show the bottles it\'s built from"><span style="color:' + K.muted + ';font-size:11px;font-weight:700;letter-spacing:.4px;text-transform:uppercase">Parts</span>' + pt.sum + '<span class="car">▾</span></button>' : '') +
        '</td>' + metrics(r) + '</tr>' +
        (pt ? '<tr class="g-duo pr' + (open ? ' show' : '') + '" data-sak="' + E(key) + '"><td class="pt" colspan="7">' + pt.html + '</td></tr>' : '');
    }).join('');
    const tAt = rows.reduce((n, r) => n + r.at * r.per, 0), tWay = rows.reduce((n, r) => n + r.way * r.per, 0);
    const foot = rows.length > 1 ? '<tr class="tot"><td class="lst">All listings · in bottles</td><td class="bs g1"></td><td class="bs"></td>' + num(tAt, 'At Amazon', 'ba g1') + num(tWay, 'On the way', 'ba') + num(tAt + tWay, 'Total', 'ba') + '<td class="g1"></td></tr>' : '';
    return '<details class="oh2-more" open data-k="sells-' + E(p.asin) + '"><summary>Sells as <span class="cnt">· ' +
      [nSingle ? nSingle + ' single' : '', nPack ? nPack + ' pack' + (nPack === 1 ? '' : 's') : '', nDuo ? nDuo + ' duo' + (nDuo === 1 ? '' : 's') : ''].filter(Boolean).join(' + ') + '</span>' +
      (p.fba_as_of ? '<a href="#" onclick="event.preventDefault();amazonCheck(\'' + q1(p.asin) + '\')" style="margin-left:auto;font-size:12.5px;font-weight:700;color:#2563a8">Check with Amazon</a>' : '') + '</summary>' +
      '<table class="sa"><thead><tr class="grp"><th></th><th colspan="2" class="gs">Sales</th><th colspan="3" class="ga">At Amazon</th><th class="gh">Health</th></tr><tr><th>Listing</th><th title="Our own units sold, the last 30 days">Sold<br>30d</th><th title="What one third-party seller sells a month, all of them on the listing">3P avg<br>/ mo</th><th>At<br>Amazon</th><th>On the<br>way</th><th title="At Amazon + on the way">Total</th><th title="Days at Amazon + on the way lasts at the best-estimate sales rate">FBA<br>cover</th></tr></thead><tbody>' +
      body + foot + '</tbody></table></details>';
  }
  // IDs on one quiet line, each tap-to-copy (they were three big chips).
  function idLine(pairs) {
    const L = pairs.filter(x => x[1]);
    return L.length ? '<div class="oh2-ids">' + L.map(([k, v]) => '<span onclick="copyText(\'' + q1(v) + '\')" title="Tap to copy ' + k + '"><b>' + k + '</b><i>' + E(v) + '</i></span>').join('') + '</div>' : '';
  }
  // The one-glance answer for the card: how long the stock at Amazon (+ on
  // the way) lasts. Red under 21 days, amber under 45, green beyond.
  function coverOf(p) {
    const lt = typeof listingTotals === 'function' ? listingTotals(p) : { at: 0, way: 0, rate: 0 };
    return lt.rate > 0 ? (lt.at + lt.way + (lt.prep || 0)) / (lt.rate / 30) : null;
  }
  function healthChip(p) {
    const c = coverOf(p); if (c == null) return '';
    const d = Math.round(c), cls = d < 21 ? 'crit' : d < 45 ? 'warn' : 'good';
    return '<span class="st-chip ' + cls + '" title="Days the stock lasts at the best-estimate sales rate: prepped + on the way + at Amazon"><i></i>' + (cls === 'crit' ? 'Low at Amazon' : cls === 'warn' ? 'Watch' : 'Healthy') + ' · ' + n0(d) + 'd</span>';
  }
  function duoChip(p, available) {
    // a pack / kit / duo on its own card: how many its parts build now (owner 12/1, packs as own cards)
    if (p.is_bundle && typeof bundleCanBuild === 'function') { const B = bundleCanBuild(p.asin); return '<span class="st-chip duo" title="How many of this listing its parts build from free stock right now">Can build ' + n0(B.n) + '</span>'; }
    let best = 0;
    for (const pt of (p.partners || [])) best = Math.max(best, Math.min(available, pt.onhand || 0));
    return best > 0 ? '<span class="st-chip duo" title="Duos you can build from free bottles right now (the best one)">Can build ' + n0(best) + ' duo' + (best === 1 ? '' : 's') + '</span>' : '';
  }
  const heat = d => d == null ? '' : d < 21 ? 'h-crit' : d < 45 ? 'h-warn' : 'h-good';
  window.ohTblSort = function (e) {
    const th = e.target.closest && e.target.closest('th[data-srt]'); if (!th) return;
    const sel = document.getElementById('sortOnhand'); if (!sel) return;
    let k = th.dataset.srt;
    if (k === 'name' && sel.value === 'name') k = 'name_desc';
    else if (k === 'onhand_desc' && sel.value === 'onhand_desc') k = 'onhand_asc';
    sel.value = k; const s2 = document.getElementById('oh2Sort'); if (s2) s2.value = k;
    renderOnhand();
  };
  window.ohSaToggle = function (k, btn) {
    const S = window._saOpen = window._saOpen || new Set(), on = !S.has(k);
    if (on) S.add(k); else S.delete(k);
    document.querySelectorAll('[data-sak="' + (window.CSS && CSS.escape ? CSS.escape(k) : k) + '"]').forEach(el => el.classList.toggle(el.classList.contains('pr') ? 'show' : 'open', on));
    if (btn) btn.classList.toggle('open', on);
  };
  // The big number in the listing's own unit (owner 12/1, Ardell: "the 112 is
  // for the single pack, and 56 is the right count since theyre pack of twos").
  // A part sold only as one pack size reads in packs, with its singles under;
  // a part with several packs lists each; a pack / kit card of its own with
  // nothing loose under its ASIN reads what its parts can build (it read a red 0).
  function headline(p, available) {
    const big = (n, label, zero) => '<div class="n' + (zero ? ' zero' : '') + '">' + n0(n) + '</div><div class="l">' + label + '</div>';
    const small = t => '<div class="l" style="text-transform:none;letter-spacing:0;font-weight:700;margin-top:2px">' + t + '</div>';
    const packs = p.is_part ? (p.packs || []) : [];
    if (packs.length === 1 && !(p.partners || []).length) {
      const k = Math.max(1, packs[0].qty || 1), n = Math.floor(available / k);
      return big(n, 'Packs of ' + k, n <= 0) + small(n0(available) + ' single' + (available === 1 ? '' : 's') + ' on the shelf');
    }
    if (packs.length > 1) return big(available, 'Singles', available <= 0) + small('= ' + packs.map(k => n0(Math.floor(available / Math.max(1, k.qty || 1))) + ' packs of ' + k.qty).join(' or '));
    if (p.is_bundle && available <= 0 && typeof bundleCanBuild === 'function') { const n = bundleCanBuild(p.asin).n; return big(n, 'Can build', n <= 0); }
    return big(available, 'Available', available <= 0);
  }
  function card(p, i) {
    const o = p.onhand || 0, t = p.transit || 0, pend = p.pending_prep || 0, prep = p.prepped || 0;
    const available = Math.max(0, o - pend - prep - (p.fbm_held || 0));
    const img = p.image ? '<img src="' + E(p.image) + '" alt="" loading="lazy" onerror="this.parentNode.innerHTML=\'<span>📦</span>\'" onmouseenter="picZoom(this,420)" onmouseleave="picZoomOff()">' : '<span>📦</span>';
    const name = typeof amzLinkSized === 'function' ? amzLinkSized(p.asin, p.name) : E(p.name || p.asin);
    const tag = (cls, label, val, onclick, title) => '<span class="oh2-tag ' + cls + '" onclick="' + onclick + '" title="' + E(title) + '">' + label + ' <b>' + E(val) + '</b></span>';
    const cases = p.is_bundle ? '' : '<span class="c" onclick="setCaseQty(\'' + q1(p.asin) + '\')" title="Tap to change the case size">' + E(typeof casesParts === 'function' ? casesParts(available, caseQtyOf(p)).main : '') + '<small>' + caseQtyOf(p) + ' per case ✎</small></span>';
    const shr = typeof shrinkNote === 'function' ? shrinkNote(p) : '';
    const alerts = (shr ? '<div class="oh2-alert crit"><b>⚠</b><div class="shr">' + shr + '</div></div>' : '') +
      (p.fba_amazon_asin ? '<div class="oh2-alert warn"><b>ⓘ</b><div>Amazon files this SKU under ASIN <b>' + E(p.fba_amazon_asin) + '</b>, not ' + E(p.asin) + ' — matched by SKU.</div></div>' : '');
    return '<article class="oh2-card" style="--d:' + Math.min(i, 12) * 30 + 'ms">' +
      '<div class="oh2-top"><div class="oh2-img">' + img + '</div>' +
      '<div style="min-width:0"><div class="oh2-name">' + name + '</div><div class="oh2-tags">' +
        '<span class="oh2-tag loc' + (p.location ? '' : ' none') + '" onclick="editLocation(\'' + q1(p.asin) + '\')" title="Pallet location — tap to change">📍 <b>' + E(p.location || 'Set location') + '</b></span>' +
        healthChip(p) + duoChip(p, available) +
        (p.is_bundle ? (pk => '<span class="oh2-tag duo">' + (pk ? 'Multi-pack · ' + pk : 'This is a duo') + '</span>')(typeof packOfAsin === 'function' ? packOfAsin(p.asin) : null) : '') +
        (p.is_part ? '<span class="oh2-tag" title="Counted on the shelf, sold only inside its bundles; never sent to Amazon">Part · no Amazon listing</span>' : '') +
        (typeof fbmMark === 'function' ? fbmMark(p.asin) : '') + (typeof fbmLiveChip === 'function' ? fbmLiveChip(p) : '') +
      '</div>' + idLine([['ASIN', p.asin], ['SKU', p.sku], ['FNSKU', p.fnsku]]) + '</div>' +
      '<div class="oh2-av">' + headline(p, available) + cases + '</div></div>' +
      stockBar(p, available) + stats(p, t) + alerts + sellsAs(p, available) +
      '<div class="oh2-foot"><button class="oh-btn primary sm" onclick="requestPrep(\'' + q1(p.asin) + '\',' + (p.is_component || p.is_bundle ? 'true' : 'false') + ')">Prep</button><button class="oh-btn sm oh2-pre" onclick="requestPrep(\'' + q1(p.asin) + '\',' + (p.is_component || p.is_bundle ? 'true' : 'false') + ',true)" title="Label now, not part of any shipment">Prelabeling only</button>' +
      '<button class="oh-btn ghost sm" onclick="ohAdjust(\'' + q1(p.asin) + '\')" title="Units missing on the floor (or found again): corrects On Hand and keeps a log on this card">Fix count</button>' +
      (p.fba_as_of ? '<button class="oh-btn quiet sm" onclick="amazonCheck(\'' + q1(p.asin) + '\')">Check with Amazon</button>' : '') +
      ((p.packs || []).length ? '<button class="oh-btn quiet sm" onclick="ohPackCards(\'' + q1(p.asin) + '\',' + (p.pack_cards ? 'false' : 'true') + ')" title="' + (p.pack_cards ? 'Show its packs on this card again' : 'Give each of its packs (2-pack, 3-pack…) a card of its own') + '">' + (p.pack_cards ? '▣ Packs on this card' : '▦ Packs as own cards') + '</button>' : '') +
      '<button class="oh-btn quiet sm" onclick="ohHide(\'' + q1(p.asin) + '\',' + (p.hidden_onhand ? 'false' : 'true') + ')" title="' + (p.hidden_onhand ? 'Put this card back on On Hand' : 'Hide this card from On Hand (its stock still counts everywhere)') + '">' + (p.hidden_onhand ? '👁 Unhide' : '🙈 Hide') + '</button>' +
      (typeof editVariant === 'function' ? '<button class="oh-btn quiet sm" onclick="editVariant(\'' + q1(p.asin) + '\')" title="Scent, size or variant shown beside the name (when the name doesn\'t say it)">🏷 Scent / size</button>' : '') +
      (typeof ppSetFnsku === 'function' && !p.is_part ? '<button class="oh-btn quiet sm" onclick="ppSetFnsku(\'' + q1(p.asin) + '\')" title="Type the FNSKU of this listing (a new listing of your own, or the wrong one is showing)">✎ FNSKU</button>' : '') +
      '<span class="sp"></span><span class="meta">' + n0(o) + ' in the warehouse</span>' + (typeof fbmSendBtn === 'function' ? fbmSendBtn(p, 'oh-btn ghost sm') : '') + '</div>' +
      '</article>';
  }
  function row(p) {
    const o = p.onhand || 0, pend = p.pending_prep || 0, prep = p.prepped || 0, available = Math.max(0, o - pend - prep - (p.fbm_held || 0));
    const lt = typeof listingTotals === 'function' ? listingTotals(p) : { at: 0, way: 0, rate: 0 };
    const cover = lt.rate > 0 ? (lt.at + lt.way + (lt.prep || 0)) / (lt.rate / 30) : null;
    const s3 = typeof ss3p === 'function' ? ss3p(p.asin) : null;
    const img = p.image ? '<img src="' + E(p.image) + '" alt="" loading="lazy" onerror="this.style.visibility=\'hidden\'">' : '<span class="ph"></span>';
    return '<tr><td><div class="nm">' + img + '<div class="t">' + (typeof amzLinkSized === 'function' ? amzLinkSized(p.asin, p.name) : E(p.name)) +
      '<div style="font-size:14px;color:' + K.muted + ';margin-top:2px">📍 ' + E(p.location || '—') + ' · <span class="oh2-mono" onclick="copyText(\'' + q1(p.asin) + '\',this)">' + E(p.asin) + '</span>' + (typeof fbmMark === 'function' ? ' ' + fbmMark(p.asin) : '') + '</div></div></div></td>' +
      '<td class="big bw g1" style="color:' + (available <= 0 ? K.crit : K.ink) + '">' + n0(available) + '</td>' +
      '<td class="bw">' + (p.is_bundle ? '—' : E(typeof casesParts === 'function' ? casesParts(available, caseQtyOf(p)).main : '')) + '</td>' +
      '<td class="bw">' + n0(pend) + '</td><td class="bw">' + n0(prep) + '</td><td class="ba g1">' + n0(p.transit) + '</td><td class="ba">' + n0(lt.at) + '</td>' +
      '<td class="g1" title="What FBA cover counts: prepped + on the way + at Amazon (the shelf is in Available)"><div class="big" style="color:' + K.brand + '">' + n0(fbaTotal(p)) + '</div></td>' +
      '<td class="bs g1 ' + heat(cover) + '">' + coverBadge(cover) + '</td><td class="bs"' + ((T => T ? ' title="' + E(T.t) + '">' + (T.none ? '—' : E(T.s) + ' <small style="color:' + K.muted + ';font-weight:700">total</small>') : '>' + (s3 ? '~' + n0(s3.v) : '—'))(typeof ssTotal === 'function' ? ssTotal(p.asin) : null)) + '</td>' +
      '<td><div style="display:flex;gap:6px;justify-content:center;flex-wrap:wrap"><button class="oh-btn primary sm" onclick="requestPrep(\'' + q1(p.asin) + '\',' + (p.is_component || p.is_bundle ? 'true' : 'false') + ')">Prep</button><button class="oh-btn sm oh2-pre" onclick="requestPrep(\'' + q1(p.asin) + '\',' + (p.is_component || p.is_bundle ? 'true' : 'false') + ',true)" title="Prelabeling only: label now, not part of any shipment">Prelabel</button><button class="oh-btn ghost sm" onclick="ohAdjust(\'' + q1(p.asin) + '\')">Fix</button></div></td></tr>';
  }
  function emptyState(filter, q) {
    const M = {
      lowstock: ['✓', 'Nothing low on stock', 'Every product has more than 20 on the shelf.'],
      outstock: ['✓', 'Nothing out of stock', 'Every product has at least one unit on the shelf.'],
      pending: ['✓', 'Nothing in Pending Prep', 'Tap Prep on a card and pick a quantity: the product shows here until the job is done or sent back.'],
      sspicks: ['⭐', 'No Smart Scout picks yet', 'Tick products on Admin → Smart Scout Orders and they line up here.'],
      duoonly: ['🧴', 'No duo items', 'Products that pair into duos show here.'],
      hidden: ['🙈', 'No hidden cards', 'Tap 🙈 Hide on a card to keep it off On Hand; it shows here.']
    };
    const m = q ? ['🔍', 'No match for “' + q + '”', 'Try part of the name, or the ASIN.'] : (M[filter] || ['📦', 'No products yet', 'Add a product to the catalog, or sync with Amazon.']);
    return '<div class="oh2-empty"><div class="ill">' + m[0] + '</div><b>' + E(m[1]) + '</b><span>' + E(m[2]) + '</span></div>';
  }
  function skeleton() {
    const c = '<div class="oh2-card" style="animation:none"><div class="oh2-top"><div class="oh2-sk" style="width:64px;height:64px;border-radius:12px"></div><div><div class="oh2-sk" style="height:14px;width:70%"></div><div class="oh2-sk" style="height:12px;width:45%;margin-top:10px"></div><div class="oh2-sk" style="height:22px;width:80%;margin-top:10px"></div></div><div class="oh2-sk" style="width:80px;height:34px"></div></div><div class="oh2-sk" style="height:8px"></div><div class="oh2-sk" style="height:52px;border-radius:12px"></div><div class="oh2-sk" style="height:30px;width:40%"></div></div>';
    return '<div class="oh2-grid">' + c.repeat(6) + '</div>';
  }

  // ---------- Restock view (owner 11/16) ----------
  // "When it says FBA cover … it might be easier to read if it shows just what's
  // at Amazon and in transit, so I know how much more we need to add … make it a
  // separate view." One row per Amazon listing (a single, or a duo, once even
  // when both its bottles are in the list): what Amazon has and has inbound
  // (Amazon's own count, the same figures FBA cover uses), the best-estimate
  // sales rate (demandRate, the number Send Next plans with), the cover, and
  // what it takes to reach the target: Need = rate × target days − (at Amazon +
  // inbound); Still to add = Need − what's already in Pending Prep or Prepped
  // for that listing. Free = what could still be prepped now (a duo: duos
  // buildable from free bottles; a bottle a single and its duo share is counted
  // under both). Display only: nothing here moves stock.
  const RS_COLS = [['Listing', 'name'], ['At Amazon', 'at', 'ba g1'], ['Inbound', 'way', 'ba'], ['FBA cover', 'cover', 'ba'],
    ['Selling / mo', 'mo', 'bs g1'], ['Need', 'need', 'bp g1'], ['In prep', 'prep', 'bp'], ['Still to add', 'add', 'bp'], ['Free on shelf', 'free', 'bw g1']];
  function rsTarget() { const v = Number(store.get('ohTarget')); return v >= 7 && v <= 365 ? Math.round(v) : 60; }
  function restockRows(list) {
    const byAsin = a => (products || []).find(x => x.asin === a) || null;
    const freeOf = a => { const x = byAsin(a); return x ? Math.max(0, (x.onhand || 0) - (x.pending_prep || 0) - (x.prepped || 0) - (x.fbm_held || 0)) : 0; };
    const days = rsTarget(), out = [], seen = new Set();
    for (const p of list) {
      for (const r of (typeof listingRows === 'function' ? listingRows(p) : [])) {
        if (seen.has(r.asin)) continue; seen.add(r.asin);
        const duo = r.label === 'Duo', own = byAsin(r.asin);
        const R = typeof demandRate === 'function' ? demandRate(r.asin, r.sold) : { mo: 0 };
        const tot = (r.at || 0) + (r.way || 0), mo = R.mo || 0;
        const need = mo > 0 ? Math.max(0, Math.ceil(mo / 30 * days - tot)) : null;
        let prep, free;
        if (duo) {
          prep = own ? (own.pending_as_duo || 0) + (own.prepped_single || 0) : 0;
          const comp = (typeof _bundles !== 'undefined' && _bundles || []).find(b => b.bundle_asin === r.asin);
          free = comp && comp.components && comp.components.length ? Math.min(...comp.components.map(c => Math.floor(freeOf(c.asin) / (c.qty || 1)))) : null;
        } else {
          prep = (p.pending_single || 0) + (p.prepped_single || 0);
          free = freeOf(r.asin);
        }
        out.push({ asin: r.asin, duo, name: duo ? (r.name || (own && own.name) || 'Duo ' + r.asin) : p.name, at: r.at || 0, way: r.way || 0,
          cover: mo > 0 ? (tot + (r.prep || 0)) / (mo / 30) : null, mo, est: !!R.est, note: R.note || '', need, prep, add: need == null ? null : Math.max(0, need - prep), free });
      }
    }
    const st = (() => { try { return JSON.parse(store.get('ohRsSort') || '') || {}; } catch (e) { return {}; } })();
    const k = st.k || 'add', dir = st.dir || (k === 'name' || k === 'cover' ? 1 : -1);
    out.sort((a, b) => {
      if (k === 'name') return dir * String(a.name).localeCompare(String(b.name));
      const x = a[k], y = b[k];
      if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
      return dir * (x - y);
    });
    return { rows: out, k, dir, days };
  }
  window.ohRsSort = function (e) {
    const th = e.target.closest('th[data-rs]'); if (!th) return;
    const k = th.dataset.rs; let st = {}; try { st = JSON.parse(store.get('ohRsSort') || '') || {}; } catch (x) {}
    const first = (k === 'name' || k === 'cover') ? 1 : -1;
    store.set('ohRsSort', JSON.stringify({ k, dir: st.k === k ? -(st.dir || first) : first }));
    renderOnhand();
  };
  window.ohRsTarget = function (v) {
    v = Math.round(Number(v)); if (!(v >= 7 && v <= 365)) { toast('Pick a target from 7 to 365 days', true); return; }
    store.set('ohTarget', String(v)); renderOnhand();
  };
  function restockView(list) {
    const { rows, k, dir, days } = restockRows(list);
    const sum = f => rows.reduce((n, r) => n + (r[f] || 0), 0);
    const toAdd = rows.filter(r => r.add > 0);
    const head = '<div class="oh2-rs-head"><div><b>Restock</b> · what each listing needs to reach ' +
      '<input id="ohRsDays" type="number" min="7" max="365" value="' + days + '" aria-label="Target days" onchange="ohRsTarget(this.value)" onkeydown="if(event.key===\'Enter\')ohRsTarget(this.value)"> days at Amazon</div>' +
      '<div class="oh2-rs-sum">' + (toAdd.length ? '<b>' + n0(toAdd.length) + '</b> listing' + (toAdd.length === 1 ? '' : 's') + ' to add to · <b>' + n0(sum('add')) + '</b> units' : 'Every listing here reaches ' + days + ' days') + '</div></div>';
    const num = (v, cls, title) => '<td class="' + cls + (v == null || v === 0 ? ' z' : '') + '"' + (title ? ' title="' + E(title) + '"' : '') + '>' + (v == null ? '—' : n0(v)) + '</td>';
    const tr = r => {
      const short = r.add > 0 && r.free != null && r.free < r.add;
      return '<tr><td><div class="t"><span class="oh2-rs-kind' + (r.duo ? ' duo' : '') + '">' + (r.duo ? 'Duo' : 'Single') + '</span>' +
        (typeof amzLinkSized === 'function' ? amzLinkSized(r.asin, r.name) : E(r.name)) +
        '<div style="font-size:13px;color:' + K.muted + ';margin-top:2px"><span class="oh2-mono" onclick="copyText(\'' + q1(r.asin) + '\')">' + E(r.asin) + '</span></div></div></td>' +
        num(r.at, 'ba g1') + num(r.way, 'ba', 'Amazon’s own inbound count for this listing') +
        '<td class="ba ' + heat(r.cover) + '">' + coverBadge(r.cover) + '</td>' +
        '<td class="bs g1"' + (r.note ? ' title="' + E(r.note) + '"' : '') + '>' + (r.mo > 0 ? '~' + n0(Math.round(r.mo)) + (r.est ? '*' : '') : '—') + '</td>' +
        num(r.need, 'bp g1', 'Selling rate × ' + days + ' days, less what Amazon has and has inbound') +
        num(r.prep, 'bp', 'Already in Pending Prep or Prepped & Ready for this listing') +
        '<td class="bp' + (r.add ? '' : ' z') + '"><span class="big"' + (r.add ? ' style="color:' + K.brand + '"' : '') + '>' + (r.add == null ? '—' : n0(r.add)) + '</span></td>' +
        '<td class="bw g1' + (r.free ? '' : ' z') + '"' + (short ? ' style="color:' + K.crit + ';font-weight:800" title="Not enough free on the shelf for all of it"' : '') + '>' + (r.free == null ? '—' : n0(r.free)) + '</td></tr>';
    };
    const th = ([t, key, c]) => { const on = key === k; return '<th class="' + [c || '', 'srt', on ? 'on' : ''].join(' ').trim() + '" data-rs="' + key + '" title="Sort">' + t + (on ? (dir > 0 ? ' ▲' : ' ▼') : '') + '</th>'; };
    return head + '<div class="oh2-tblwrap"><table class="oh2-tbl oh2-rs" onclick="ohRsSort(event)"><colgroup><col class="c1" style="width:30%"><col><col><col><col><col><col><col><col></colgroup>' +
      '<thead><tr class="grp"><th></th><th colspan="3" class="ga g1">At Amazon</th><th class="gs g1">Sales</th><th colspan="3" class="gp g1">To reach ' + days + ' days</th><th class="gw g1">Warehouse</th></tr>' +
      '<tr class="cols">' + RS_COLS.map(th).join('') + '</tr></thead><tbody>' + (rows.length ? rows.map(tr).join('') : '<tr><td colspan="9" style="text-align:center;color:' + K.muted + '">No listings in this list</td></tr>') + '</tbody></table></div>' +
      '<div class="oh2-rs-foot">Inbound is Amazon’s own count. Selling / mo is the best estimate Send Next uses (* = rough, no estimate yet). The list follows the search and filter above.</div>';
  }

  // ---------- render (called by renderOnhand with its filtered, sorted list) ----------
  function render(body, list, ctx) {
    injectCss();
    const panel = document.getElementById('onhand'); panel.classList.add('oh2');
    const cl = document.getElementById('ohClassic'); if (cl) cl.style.display = 'none';
    chrome();
    const filter = ctx.filter || 'all', q = ctx.q || '';
    paintTiles(filter);
    document.querySelectorAll('#oh2Chips .oh2-chip').forEach(b => b.classList.toggle('on', b.dataset.f === filter));
    // the Pending prep chip says how many products have a quantity picked for prep
    const pc = document.querySelector('#oh2Chips .oh2-chip[data-f="pending"]');
    if (pc) { const n = (products || []).filter(x => (x.pending_prep || 0) > 0 && !x.hidden_onhand && !x.pack_of).length; pc.textContent = 'Pending prep' + (n ? ' (' + n + ')' : ''); }
    const s = document.getElementById('oh2Sort'), ss = document.getElementById('sortOnhand'); if (s && ss && s.value !== ss.value) s.value = ss.value;
    const lay = ['table', 'restock'].includes(store.get('ohLayout')) ? store.get('ohLayout') : 'cards';
    document.querySelectorAll('#oh2Lay button').forEach(b => b.classList.toggle('on', b.dataset.lay === lay));
    const den = store.get('ohDensity') === 'compact' ? 'compact' : 'roomy', dn = document.getElementById('oh2Den');
    if (dn) { dn.style.display = lay === 'table' ? '' : 'none'; dn.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.den === den)); }
    const cnt = document.getElementById('oh2Count');
    if (ctx.custom) { if (cnt) cnt.textContent = ''; return; }   // a screen that draws itself (Duos I can build)
    if (!(products || []).length) { body.innerHTML = skeleton(); if (cnt) cnt.textContent = 'Loading products…'; return; }
    if (cnt) cnt.textContent = 'Showing ' + n0(list.length) + ' of ' + n0((products || []).length) + ' products';
    const pre = ctx.pickBar || '';
    if (!list.length) { body.innerHTML = pre + '<div class="oh2-grid">' + emptyState(filter, q) + '</div>'; return; }
    if (lay === 'restock') { body.innerHTML = pre + restockView(list); return; }
    if (lay === 'table') {
      body.innerHTML = pre + '<div class="oh2-tblwrap"><table class="oh2-tbl' + (store.get('ohDensity') === 'compact' ? ' compact' : '') + '" onclick="ohTblSort(event)"><colgroup><col style="width:23%"><col style="width:7%"><col style="width:9%"><col style="width:6%"><col style="width:6%"><col style="width:7%"><col style="width:7%"><col style="width:8%"><col style="width:7%"><col style="width:7%"><col style="width:13%"></colgroup>' +
        '<thead><tr class="grp"><th></th><th colspan="4" class="gw g1">In the warehouse</th><th colspan="2" class="ga g1">Amazon</th><th class="gt g1">Everything</th><th colspan="2" class="gs g1">Sales &amp; health</th><th></th></tr>' +
        '<tr class="cols">' + [['Product', 'name'], ['Available', 'onhand_desc', 'g1'], ['Cases'], ['Pending'], ['Prepped'], ['On the way', 'transit_desc', 'g1'], ['At Amazon', 'fba_asc'], ['FBA total', null, 'g1'], ['FBA cover', 'fbacover_asc', 'g1'], ['3P avg / mo'], ['']]
          .map(([t, k, c]) => { const cur = (document.getElementById('sortOnhand') || {}).value || ''; const on = k && (cur === k || (k === 'name' && cur === 'name_desc') || (k === 'onhand_desc' && cur === 'onhand_asc'));
            return '<th class="' + [c || '', k ? 'srt' : '', on ? 'on' : ''].join(' ').trim() + '"' + (k ? ' data-srt="' + k + '" title="Sort"' : '') + '>' + t + (on ? (cur === 'name_desc' || cur === 'onhand_asc' ? ' ▲' : ' ▼') : '') + '</th>'; }).join('') + '</tr></thead><tbody>' +
        list.map(row).join('') + '</tbody></table></div>';
      return;
    }
    // "Pairs into duos" and "At Amazon by listing" start open (owner 10/20:
    // scan everything at a glance). A live refresh (every 30 s) redraws the
    // cards: keep shut what was shut, and don't replay the entrance.
    const htmls = list.map(card), keys = list.map(p => p.asin).join('|');
    // The same cards in the same order (a live refresh every 30 s, or an
    // action on one product): only the cards whose content changed are
    // replaced (owner 12/19, speed: the whole grid, about 14,000 elements,
    // used to be rebuilt each time). The page doesn't jump, pictures don't
    // reload, and a section someone shut stays shut. `drawn` lives on the
    // grid element itself, so anything else that redraws the body (table,
    // Restock, Duos I can build, classic) starts from a full draw again.
    const grid = body.querySelector(':scope > .oh2-grid'), was = grid && grid._drawn;
    if (was && was.pre === pre && was.keys === keys && grid.children.length === htmls.length) {
      for (let i = 0; i < htmls.length; i++) {
        if (htmls[i] === was.htmls[i]) continue;
        const old = grid.children[i], t = document.createElement('template');
        t.innerHTML = htmls[i];
        const nw = t.content.firstElementChild;
        const shutHere = new Set([...old.querySelectorAll('details.oh2-more:not([open])')].map(d => d.dataset.k));
        if (shutHere.size) nw.querySelectorAll('details.oh2-more').forEach(d => { if (shutHere.has(d.dataset.k)) d.open = false; });
        old.replaceWith(nw);
      }
      grid.classList.add('still');
      was.htmls = htmls;
      return;
    }
    const shut = new Set([...body.querySelectorAll('details.oh2-more:not([open])')].map(d => d.dataset.k));
    const again = !!body.querySelector('.oh2-grid');
    body.innerHTML = pre + '<div class="oh2-grid' + (again ? ' still' : '') + '">' + htmls.join('') + '</div>';
    if (shut.size) body.querySelectorAll('details.oh2-more').forEach(d => { if (shut.has(d.dataset.k)) d.open = false; });
    const g = body.querySelector(':scope > .oh2-grid'); if (g) g._drawn = { pre, keys, htmls };
  }
  // Leave the new look: hand the page back to the classic screen untouched.
  function teardown() {
    const panel = document.getElementById('onhand'); if (panel) panel.classList.remove('oh2');
    const cl = document.getElementById('ohClassic'); if (cl) cl.style.display = '';
    const top = document.getElementById('ohTop'); if (top) { const box = document.getElementById('addProductBox'), home = document.getElementById('addProdHome'); if (box && home) home.appendChild(box); top.innerHTML = ''; top.dataset.built = ''; }
  }

  window.OH2 = {
    render, teardown,
    isOn() { return store.get('ohView') !== 'classic'; },
    setOn(on) { store.set('ohView', on ? 'new' : 'classic'); if (!on) teardown(); if (typeof renderOnhand === 'function') renderOnhand(); }
  };
})();
