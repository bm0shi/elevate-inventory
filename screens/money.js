// Reimbursements and Stuck at Amazon (Admin → Money), and the hazmat storage request.
//
// Moved out of index.html as it was (owner 12/19: "continue extracting … move
// screen-specific rendering out of the giant index.html into separate
// files"), so the floor's devices no longer load the owner's screens. Loaded
// the first time one of its screens is opened: index.html `needScreen('money')`
// (see showSubTab). A plain script, not a module: its functions are globals
// like before, because the page's buttons call them by name, and it uses
// index.html's helpers (ownerApi, esc, toast, sortTh, amzLinkSized, ...).
// Owner screens only; the routes behind them check ownerAuth.
// ---- REIMBURSEMENTS (Admin → Money): money Amazon owes, with the case text ----
// Finder rules in lib/claims.js. The app finds and writes; filing is a paste
// into Seller Central (Amazon has no API to open a case).
const CL_CSS = `
#sub-claims .cl-hero{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:14px;margin-bottom:14px}
#sub-claims .cl-big{background:linear-gradient(135deg,#0b2a30,#0d4450);color:#fff;border-radius:16px;padding:20px 22px;position:relative;overflow:hidden}
#sub-claims .cl-big .l{font-size:12px;font-weight:800;letter-spacing:.8px;text-transform:uppercase;color:#9fd3dc}
#sub-claims .cl-big .v{font-size:40px;font-weight:850;letter-spacing:-1px;margin:6px 0 2px}
#sub-claims .cl-big .s{font-size:13px;color:#c7dde1}
#sub-claims .cl-big .acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
#sub-claims .cl-big button{all:unset;cursor:pointer;font-size:13px;font-weight:800;border-radius:10px;padding:10px 14px;background:#ff9900;color:#131921}
#sub-claims .cl-big button.g{background:rgba(255,255,255,.1);color:#fff;border:1px solid rgba(255,255,255,.2)}
#sub-claims .cl-big button[disabled]{opacity:.6;pointer-events:none}
#sub-claims .cl-how{background:#fff;border:1px solid #e3e9ee;border-radius:16px;padding:16px 18px;font-size:13px;color:#45545f;line-height:1.5}
#sub-claims .cl-how b{color:#0b1f24}
#sub-claims .cl-how ol{margin:8px 0 0 18px;padding:0}
#sub-claims .cl-how li{margin:3px 0}
#sub-claims .cl-chips{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 12px}
#sub-claims .cl-sec{font-size:15px;font-weight:800;color:#0b1f24;margin:16px 2px 4px}
#sub-claims .cl-sub{font-size:12.5px;color:#7d8b97;margin:0 2px 10px}
#sub-claims .cl-tbl{width:100%;border-collapse:separate;border-spacing:0;background:#fff;border:1px solid #e3e9ee;border-radius:14px;overflow:hidden;font-size:13px;table-layout:fixed}
#sub-claims .cl-tbl th{font-size:11px;letter-spacing:.6px;color:#7d8b97;background:#f8fafb;padding:9px 10px;text-align:center;font-weight:750}
#sub-claims .cl-tbl th:first-child,#sub-claims .cl-tbl td:first-child{text-align:left}
#sub-claims .cl-tbl td{padding:10px;border-top:1px solid #eef2f5;text-align:center;vertical-align:middle}
#sub-claims .cl-tbl td.num{font-variant-numeric:tabular-nums;font-weight:700}
#sub-claims .cl-tbl .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#1f5fae}
#sub-claims .cl-st{display:inline-block;font-size:11px;font-weight:800;border-radius:999px;padding:3px 9px;white-space:nowrap}
#sub-claims .cl-acts{display:flex;gap:6px;justify-content:center;flex-wrap:wrap}
#sub-claims .cl-empty{background:#fff;border:1px dashed #cdd8df;border-radius:14px;padding:26px;text-align:center;color:#45545f;font-size:13.5px}
@media (max-width:900px){#sub-claims .cl-hero{grid-template-columns:1fr}#sub-claims .cl-tbl{table-layout:auto}#sub-claims .cl-wrap{overflow-x:auto}#sub-claims .cl-tbl{min-width:760px}}`;
const CL_STATUS = { open:['To file','#a86b00','#fff4dc'], filed:['Filed','#1f5fae','#e8f1fc'], paid:['Paid','#0b7a0b','#e8f6ea'], dismissed:['Dismissed','#7d8b97','#eef2f5'] };
let _claims=null, _claimsFilter='open', _claimsPoll=null;
function loadClaims(){
  if(!document.getElementById('clCss')){ const st=document.createElement('style'); st.id='clCss'; st.textContent=CL_CSS; document.head.appendChild(st); }
  const el=document.getElementById('claimsBody'); if(!el) return;
  if(!_claims) el.innerHTML='<div class="hint" style="padding:16px">Loading…</div>';
  ownerApi('/api/claims').then(d=>{
    if(!d||d.ok===false){ el.innerHTML='<div class="box" style="color:#b42d2d">Could not load: '+esc((d&&d.error)||'no reply')+'</div>'; return; }
    _claims=d; renderClaims();
  }).catch(e=>{ el.innerHTML='<div class="box" style="color:#b42d2d">Could not load: '+esc(e.message)+'</div>'; });
  ownerApi('/api/claims/scan/status').then(j=>{ if(j&&j.running) claimsWatch(); }).catch(()=>{});
}
function claimsScan(full){
  ownerApi('/api/claims/scan/start',{method:'POST',body:JSON.stringify({full:!!full})}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Could not start',true); return; }
    claimsWatch();
  }).catch(e=>toast(e.message,true));
}
let _claimsPhase=0;
function claimsWatch(){
  clearInterval(_claimsPoll); _claimsPhase=0;
  const tick=()=>ownerApi('/api/claims/scan/status').then(j=>{
    const s=document.getElementById('clScanState'), b=document.getElementById('clScanBtn');
    // how long it has been going, so a long step reads as working, not stuck
    const mins=j.startedAt?Math.floor((Date.now()-new Date(j.startedAt))/60000):0;
    if(s) s.textContent=j.running?'⏳ '+j.step+(mins?' · '+mins+' min so far':''):!j.done?'Not running: tap Check for money owed':(j.error?'Finished with problems: '+j.error:'Done');
    if(b) b.disabled=!!j.running;
    // each part's claims show as soon as it finishes
    if(j.running && (j.phase||0)>_claimsPhase){ _claimsPhase=j.phase; ownerApi('/api/claims').then(d=>{ if(d&&d.ok!==false){ _claims=d; renderClaims(); } }).catch(()=>{}); }
    if(!j.running){ clearInterval(_claimsPoll); _claimsPoll=null; if(j.done){ toast(j.error?'Check finished with problems':'Check finished', !!j.error); loadClaims(); } }
  }).catch(()=>{});
  _claimsPoll=setInterval(tick,3000); tick();
}
// One row per case: a shipment's short products together, or one order
// (lib/claims.js groupClaims). "File them" walks the open cases one at a
// time; "Let Claude file them" hands the same queue to Claude in Chrome.
const SC_SUPPORT='https://sellercentral.amazon.com/help/hub/support';
function renderClaims(){
  const d=_claims, el=document.getElementById('claimsBody'); if(!d||!el) return;
  const T=d.totals, scan=d.scan, G=d.groups||[];
  const money=v=>v==null?'—':'$'+Number(v).toLocaleString(undefined,{minimumFractionDigits:0,maximumFractionDigits:0});
  const counts={}; G.forEach(g=>{ counts[g.status]=(counts[g.status]||0)+1; });
  const open=G.filter(g=>g.status==='open');
  let h='<div class="cl-hero"><div class="cl-big"><div class="l">Amazon likely owes you</div><div class="v">'+money(T.owed)+'</div>'
    +'<div class="s">'+open.length+' case'+(open.length===1?'':'s')+' to file ('+T.open+' claim'+(T.open===1?'':'s')+')'+(T.unvalued?' · '+T.unvalued+' without a cost, not counted':'')+' · Amazon paid you '+money(T.recovered90)+' in the last 90 days</div>'
    +'<div class="s" style="margin-top:6px;font-weight:700;color:#fff">'+[T.ready?'✅ '+T.ready+' ready to file now ('+money(T.readyValue)+')':'', T.soon?'⏰ '+T.soon+' due within 14 days ('+money(T.soonValue)+')':'', T.late?T.late+' past the usual window ('+money(T.lateValue)+')':'', T.followUp?'📨 '+T.followUp+' filed 3+ weeks ago, not paid':''].filter(Boolean).join(' · ')+'</div>'
    +'<div class="acts">'+(open.length?'<button onclick="claimsQueue()" style="font-size:15px;padding:12px 18px">▶ File them ('+open.length+')</button>':'')
    +'<button id="clScanBtn" class="g" onclick="claimsScan(false)">↻ Check for money owed</button>'+(scan&&scan.deepAt?'<button class="g" onclick="claimsScan(true)" title="Re-read 18 months of reimbursements and returns">Deep check (18 months)</button>':'')+'</div>'
    +'<div class="s" id="clScanState" style="margin-top:8px">'+(scan&&scan.at?'Last checked '+ageText(scan.at)+(scan.deepAt?'':' · the first check reads 18 months (usually 5–15 minutes)'):'Never checked: the first check reads 18 months from Amazon (usually 5–15 minutes; claims show as each part finishes)')+'</div></div>'
    +'<div class="cl-how"><b>Three ways to file</b><ol>'
    +'<li><b>▶ File them</b>: one case at a time, about 30 seconds each. Copy, paste into Seller Central, type the case ID, next.</li>'
    +'<li><b>Copy case</b> on any row below to file just that one.</li>'
    +'<li><b>Let Claude do it</b>: on your computer, Claude in Chrome files them in your browser while you watch. <a href="#" onclick="claimsClaude();return false">How</a></li></ol>'
    +'<div style="margin-top:8px;font-size:12.5px;color:#7d8b97">One case covers a whole shipment (every short product in it) or one order. When Amazon pays a case it turns <b>Paid</b> by itself. File soon: Amazon only accepts these for a limited time. Values are estimates.</div></div></div>';
  // FILE FIRST (owner 12/19: "surface the highest-value open claims more
  // prominently"): the three open cases worth the most once how sure we are
  // and how close Amazon's deadline is are counted (lib/claims.js assess).
  const W=d.windows||{};
  const leftChip=g=>g.daysLeft==null?'':g.daysLeft<0?'<span class="cl-st" style="color:#7d8b97;background:#eef2f5" title="Past the window you set for Amazon. It may still pay: file it last.">'+(-g.daysLeft)+' d past window</span>'
    :'<span class="cl-st" style="color:'+(g.daysLeft<=14?'#b42d2d':g.daysLeft<=30?'#a86b00':'#0b7a0b')+';background:'+(g.daysLeft<=14?'#fdecea':g.daysLeft<=30?'#fff4dc':'#e8f6ea')+'">'+g.daysLeft+' d left</span>';
  const readyChip=g=>g.readiness==='ready'?'<span class="cl-st" style="color:#0b7a0b;background:#e8f6ea">✅ Ready to file</span>'
    :g.readiness==='needs'?'<span class="cl-st" style="color:#a86b00;background:#fff4dc" title="'+esc((g.needs||[]).join(' · '))+'">⚠ '+esc(((g.needs||[])[0]||'check first').replace(/:.*$/,''))+'</span>':'';
  const top=open.filter(g=>g.readiness!=='late'&&(g.value||0)>0).slice(0,3);
  if(top.length) h+='<div class="cl-sec" style="margin-top:4px">File these first</div><div class="cl-sub">Ranked by what it\'s worth, how sure the numbers are and how close Amazon\'s deadline is.</div>'
    +'<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px;margin-bottom:14px">'+top.map((g,k)=>{ const i=G.indexOf(g);
      return '<div style="background:#fff;border:1px solid #e3e9ee;border-left:5px solid #ff9900;border-radius:14px;padding:12px 14px"><div style="display:flex;justify-content:space-between;gap:8px;align-items:baseline"><span style="font-size:12px;font-weight:800;color:#7d8b97">#'+(k+1)+' · '+(g.type==='inbound'?'SHIPMENT SHORT':'REFUND, NOT RETURNED')+'</span>'+leftChip(g)+'</div>'
        +'<div style="font-size:26px;font-weight:850;margin:4px 0 0">'+money(g.value)+'</div>'
        +'<div class="mono" style="font-family:ui-monospace,Menlo,monospace;font-size:12.5px;color:#1f5fae">'+esc(g.type==='inbound'?g.shipment_id:g.order)+'</div>'
        +'<div class="hint" style="margin:3px 0 8px">'+g.owed+' unit'+(g.owed===1?'':'s')+' · '+g.items.length+' product'+(g.items.length===1?'':'s')+' · '+Math.round((g.confidence||0)*100)+'% sure</div>'
        +'<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">'+readyChip(g)+'<button class="mini" onclick="claimsCopyG('+i+',this)">Copy case</button><button class="mini" onclick="claimsMarkG('+i+',\'filed\')">Filed</button></div></div>'; }).join('')+'</div>';
  h+='<div class="hint" style="margin:0 2px 10px">Amazon\'s claim windows used here: short shipments <b>'+(W.inboundDays||60)+' days</b> after receiving finished · refunds <b>'+(W.refundFromDays||45)+'–'+(W.refundToDays||105)+' days</b> after the refund. <a href="#" onclick="claimsWindows();return false">✎ Change</a> <span style="color:#8a97a6">(Amazon has changed these more than once: check its FBA inventory reimbursement policy page)</span></div>';
  const chip=(k,l)=>'<button class="mini" onclick="_claimsFilter=\''+k+'\';renderClaims()" style="'+(_claimsFilter===k?'background:#0d4450;color:#fff;border-color:#0d4450':'')+'">'+l+' · '+(k==='all'?G.length:(counts[k]||0))+'</button>';
  h+='<div class="cl-chips">'+chip('open','To file')+chip('filed','Filed')+chip('paid','Paid')+chip('dismissed','Dismissed')+chip('all','All')+'</div>';
  const list=G.map((g,i)=>({g,i})).filter(x=>_claimsFilter==='all'||x.g.status===_claimsFilter);
  const pname=c=>c.asin?amzLinkSized(c.asin, c.product||c.sku):esc(c.product||c.sku);
  const prods=g=>g.items.map(c=>'<div style="margin:2px 0">'+pname(c)+' <span class="hint" style="margin:0">· '+(c.type==='inbound'?c.owed+' of '+c.missing+' missing':c.owed+' not returned')+'</span></div>').join('');
  const st=g=>{ const x=CL_STATUS[g.status]; return '<span class="cl-st" style="color:'+x[1]+';background:'+x[2]+'">'+x[0]+(g.status==='paid'&&g.paid!=null?' '+money(g.paid):'')+'</span>'+(g.caseId?'<div class="hint" style="margin:3px 0 0">case '+esc(g.caseId)+'</div>':'')+(g.followUp?'<div style="margin:3px 0 0;font-size:11.5px;font-weight:800;color:#b42d2d" title="Open the case in Seller Central and ask for an update">filed '+g.filedDays+' d ago: follow up</div>':g.filedDays!=null?'<div class="hint" style="margin:3px 0 0">filed '+g.filedDays+' d ago</div>':''); };
  const acts=(g,i)=>'<div class="cl-acts"><button class="mini" onclick="claimsCopyG('+i+',this)">Copy case</button>'
    +(g.status!=='filed'&&g.status!=='paid'?'<button class="mini" onclick="claimsMarkG('+i+',\'filed\')">Filed</button>':'')
    +(g.status==='open'?'<button class="mini" title="Not worth filing / already handled" onclick="claimsMarkG('+i+',\'dismissed\')">Dismiss</button>':'<button class="mini" onclick="claimsMarkG('+i+',\'open\')">Reopen</button>')+'</div>';
  const age=ms=>ms?Math.max(0,Math.round((Date.now()-ms)/86400000))+' d':'—';
  // Every column sorts (the owner's standing ask); the default is the filing
  // order (priority), which is how the cases arrive.
  const table=(rows,first,empty,key)=>{ if(!rows.length) return '<div class="cl-empty">'+empty+'</div>';
    const th=(c,l)=>sortTh(key,c,l,'renderClaims');
    if(_sorts[key]&&_sorts[key].col) rows=sortRows(key, rows, { id:x=>String(x.g.type==='inbound'?x.g.shipment_id:x.g.order), owed:x=>x.g.owed, value:x=>x.g.value, age:x=>x.g.since?Date.now()-x.g.since:null, left:x=>x.g.daysLeft, status:x=>x.g.status });
    return '<div class="cl-wrap"><table class="cl-tbl"><colgroup><col style="width:15%"><col style="width:31%"><col><col><col><col style="width:11%"><col style="width:11%"><col style="width:15%"></colgroup><tr>'+th('id',first)+'<th>Products</th>'+th('owed','Owed')+th('value','Worth')+th('age','Age')+th('left','File by')+th('status','Status')+'<th></th></tr>'
    +rows.map(({g,i})=>'<tr><td><span class="mono">'+esc(g.type==='inbound'?g.shipment_id:g.order)+'</span>'+(g.shipment_name?'<div class="hint" style="margin:2px 0 0">'+esc(g.shipment_name)+'</div>':'')+'</td><td style="text-align:left">'+prods(g)+'</td><td class="num" style="color:#b42d2d">'+g.owed+'</td><td class="num">'+money(g.value)+'</td><td>'+age(g.since)+'</td><td>'+(g.status==='open'?(leftChip(g)||'—')+(g.readiness==='needs'?'<div style="margin-top:3px">'+readyChip(g)+'</div>':''):'—')+'</td><td>'+st(g)+'</td><td>'+acts(g,i)+'</td></tr>').join('')+'</table></div>'; };
  h+='<div class="cl-sec">Shipments short at Amazon</div><div class="cl-sub">Amazon finished receiving with fewer units than you sent, less what it already reimbursed. One case per shipment.</div>';
  h+=table(list.filter(x=>x.g.type==='inbound'),'Shipment','Nothing here'+(_claimsFilter==='open'?': every closed shipment came in complete, or Amazon already paid.':'.'),'cl_in');
  h+='<div class="cl-sec">Refunded, nothing returned</div><div class="cl-sub">The customer got their money back over '+(W.refundFromDays||45)+' days ago and nothing came back to Amazon, and Amazon hasn\'t paid you for it. One case per order.</div>';
  h+=table(list.filter(x=>x.g.type==='refund'),'Order','Nothing here'+(_claimsFilter==='open'?': every refund came back or was paid.':'.'),'cl_rf');
  el.innerHTML=h;
  if(_claimsPoll){ const b=document.getElementById('clScanBtn'); if(b) b.disabled=true; const st2=document.getElementById('clScanState'); if(st2) st2.textContent='⏳ Checking… results fill in as each part finishes'; }
}
// Amazon's claim windows, as the owner reads them in Seller Central: they
// set "File by" and the ranking, never whether a claim is listed.
function claimsWindows(){
  const W=(_claims&&_claims.windows)||{};
  const a=prompt('Short shipments: how many days after Amazon finishes receiving can you still file?', W.inboundDays||60); if(a===null) return;
  const b=prompt('Refunds with nothing returned: how many days after the refund before you can file?', W.refundFromDays||45); if(b===null) return;
  const c=prompt('Refunds with nothing returned: how many days after the refund is the last day to file?', W.refundToDays||105); if(c===null) return;
  ownerApi('/api/claims/windows',{method:'POST',body:JSON.stringify({inboundDays:a, refundFromDays:b, refundToDays:c})}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Not saved',true); return; }
    toast('Saved: shipments '+d.windows.inboundDays+' days, refunds '+d.windows.refundFromDays+'–'+d.windows.refundToDays+' days'); loadClaims();
  }).catch(e=>toast(e.message,true));
}
function claimsCopyText(text, btn){
  const done=()=>{ if(btn){ const t=btn.textContent; btn.textContent='Copied ✓'; setTimeout(()=>{ btn.textContent=t; },1500); } };
  if(navigator.clipboard&&navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done,()=>prompt('Copy the case text:',text));
  else prompt('Copy the case text:',text);
}
function claimsCopyG(i, btn){ const g=_claims&&_claims.groups&&_claims.groups[i]; if(g) claimsCopyText(g.text, btn); }
// Mark every claim in a case at once; the snapshots keep a paid case showing.
function claimsMarkGroup(g, status, caseId){
  const snaps={}; g.items.forEach(c=>{ snaps[c.key]=c; });
  return ownerApi('/api/claims/mark',{method:'POST',body:JSON.stringify({keys:g.keys,status,caseId:caseId||null,snaps})});
}
function claimsMarkG(i, status){
  const g=_claims&&_claims.groups&&_claims.groups[i]; if(!g) return;
  let caseId=null;
  if(status==='filed'){ caseId=prompt('Case ID from Seller Central (so it turns Paid by itself when Amazon pays):',''); if(caseId===null) return; }
  claimsMarkGroup(g,status,caseId).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Not saved',true); return; }
    loadClaims();
  }).catch(e=>toast(e.message,true));
}
// ---- ▶ File them: the open cases one at a time ----
let _clQ=null;
function claimsQueue(){
  const open=((_claims&&_claims.groups)||[]).filter(g=>g.status==='open');
  if(!open.length){ toast('Nothing left to file'); return; }
  _clQ={list:open, i:0, filed:0, worth:0};
  let m=document.getElementById('clQueue');
  if(!m){ m=document.createElement('div'); m.id='clQueue'; document.body.appendChild(m); }
  m.setAttribute('style','position:fixed;inset:0;z-index:900;background:rgba(11,31,36,.5);display:flex;align-items:flex-start;justify-content:center;padding:5vh 14px;overflow:auto');
  claimsQPaint();
}
function claimsQClose(){ const m=document.getElementById('clQueue'); if(m) m.remove(); const q=_clQ; _clQ=null; if(q&&q.filed) toast(q.filed+' case'+(q.filed===1?'':'s')+' filed'); loadClaims(); }
function claimsQPaint(){
  const m=document.getElementById('clQueue'), q=_clQ; if(!m||!q) return;
  const money=v=>v==null?'—':'$'+Number(v).toLocaleString(undefined,{maximumFractionDigits:0});
  const box='background:#fff;border-radius:18px;max-width:760px;width:100%;box-shadow:0 30px 80px -20px rgba(0,0,0,.5);padding:24px 26px;color:#0b1f24';
  if(q.i>=q.list.length){
    m.innerHTML='<div style="'+box+';text-align:center"><div style="font-size:44px">✅</div><div style="font-size:24px;font-weight:800;margin:6px 0">All done</div>'
      +'<div style="font-size:16px;color:#45545f">'+q.filed+' case'+(q.filed===1?'':'s')+' filed this time'+(q.worth?', about '+money(q.worth)+'':'')+'. They turn Paid by themselves when Amazon pays.</div>'
      +'<button class="action" style="margin-top:18px" onclick="claimsQClose()">Close</button></div>';
    return;
  }
  const g=q.list[q.i], left=q.list.slice(q.i).reduce((n,x)=>n+(x.value||0),0);
  const pct=Math.round(q.i/q.list.length*100);
  m.innerHTML='<div style="'+box+'">'
    +'<div style="display:flex;align-items:center;gap:12px"><div style="font-size:14px;font-weight:800;color:#7d8b97;letter-spacing:.6px">CASE '+(q.i+1)+' OF '+q.list.length+'</div>'
    +'<div style="flex:1;height:8px;border-radius:999px;background:#eef2f5;overflow:hidden"><div style="height:100%;width:'+pct+'%;background:#ff9900"></div></div>'
    +'<div style="font-size:14px;color:#45545f">'+money(left)+' left</div><button class="mini" onclick="claimsQClose()" title="Stop (you can come back any time)">✕</button></div>'
    +'<div style="margin:16px 0 4px;font-size:13px;font-weight:800;color:'+(g.type==='inbound'?'#1f5fae':'#a86b00')+'">'+(g.type==='inbound'?'SHIPMENT SHORT AT AMAZON':'REFUNDED, NOTHING RETURNED')+'</div>'
    +'<div style="font-size:22px;font-weight:800;font-family:ui-monospace,Menlo,monospace">'+esc(g.type==='inbound'?g.shipment_id:'Order '+g.order)+'</div>'
    +'<div style="font-size:15px;color:#45545f;margin:4px 0 10px">'+g.items.length+' product'+(g.items.length===1?'':'s')+' · '+g.owed+' unit'+(g.owed===1?'':'s')+' · worth about '+money(g.value)+(g.daysLeft!=null?(g.daysLeft<0?' · <b style="color:#7d8b97">'+(-g.daysLeft)+' days past the usual window</b>':' · <b style="color:'+(g.daysLeft<=14?'#b42d2d':'#45545f')+'">'+g.daysLeft+' days left to file</b>'):'')+'</div>'
    +((g.needs||[]).length?'<div style="font-size:13.5px;font-weight:700;color:#a86b00;background:#fff4dc;border-radius:10px;padding:8px 12px;margin-bottom:10px">⚠ Before filing: '+esc(g.needs.join(' · '))+'</div>':'')
    +'<textarea readonly id="clQText" style="width:100%;height:190px;font:13.5px/1.5 ui-monospace,Menlo,monospace;border:1px solid #e3e9ee;border-radius:12px;padding:12px;background:#f8fafb;color:#0b1f24">'+esc(g.text)+'</textarea>'
    +'<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-top:12px">'
    +'<button class="action" id="clQCopy" onclick="claimsCopyText(_clQ.list[_clQ.i].text,this)" style="font-size:17px!important;padding:16px!important">1 · 📋 Copy case text</button>'
    +'<a class="action" href="'+SC_SUPPORT+'" target="_blank" rel="noopener" style="display:flex;align-items:center;justify-content:center;text-decoration:none;font-size:17px;padding:16px;background:#ff9900!important;color:#131921!important">2 · ↗ Open Seller Central</a></div>'
    +'<div style="font-size:13.5px;color:#45545f;margin-top:8px;line-height:1.5">In Seller Central: Get support → Fulfillment by Amazon → '+(g.type==='inbound'?'the inbound shipment / missing units issue (if the shipment\'s own page has a Reconcile tab, that works too)':'the customer return / refund issue')+'. Paste, attach the Cosmoprof invoice it names, submit.</div>'
    +'<div style="display:flex;gap:10px;align-items:center;margin-top:16px;flex-wrap:wrap"><input id="clQCase" placeholder="3 · Case ID from Amazon" style="flex:1;min-width:200px;font-size:18px;padding:14px 16px;border:1.5px solid #c6d4dc;border-radius:12px" onkeydown="if(event.key===\'Enter\')claimsQSave()">'
    +'<button class="action" onclick="claimsQSave()" style="font-size:17px!important;padding:15px 22px!important">Save & next →</button></div>'
    +'<div style="display:flex;gap:16px;margin-top:12px;font-size:14px"><a href="#" onclick="claimsQSkip();return false">Skip for now</a><a href="#" onclick="claimsQDismiss();return false" style="color:#7d8b97">Not worth filing</a></div></div>';
  setTimeout(()=>{ const b=document.getElementById('clQCopy'); if(b) b.focus(); },50);
}
function claimsQSave(){
  const q=_clQ, g=q&&q.list[q.i]; if(!g) return;
  const id=(document.getElementById('clQCase').value||'').trim();
  if(!id){ toast('Type the case ID Amazon gave you (or Skip)',true); return; }
  claimsMarkGroup(g,'filed',id).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Not saved',true); return; }
    q.filed++; q.worth+=(g.value||0); q.i++; claimsQPaint();
  }).catch(e=>toast(e.message,true));
}
function claimsQSkip(){ if(_clQ){ _clQ.i++; claimsQPaint(); } }
function claimsQDismiss(){
  const q=_clQ, g=q&&q.list[q.i]; if(!g) return;
  claimsMarkGroup(g,'dismissed').then(d=>{ if(!d||d.ok===false){ toast((d&&d.error)||'Not saved',true); return; } q.i++; claimsQPaint(); }).catch(e=>toast(e.message,true));
}
// ---- Let Claude file them (Claude in Chrome, on the owner's computer) ----
function claimsClaude(){
  const text='Please file my Amazon reimbursement cases, one at a time, while I watch.\n\n'
    +'1. In this Chrome window open my Elevate Inventory app ('+location.origin+'), go to Admin → Money → Reimbursements and click "▶ File them". If it asks for the Admin password, ask me for it.\n'
    +'2. For each case: click "Copy case text". In a second tab open Seller Central → Get support → Fulfillment by Amazon and choose the matching issue (an inbound shipment with missing units, or a customer refund with nothing returned). Paste the text and submit. If it asks for proof, tell me which Cosmoprof invoice the text names so I can attach it.\n'
    +'3. Copy the case ID Amazon shows, go back to the app tab, type it in the "Case ID" box and click "Save & next".\n'
    +'4. Stop and ask me if Amazon asks anything you can\'t answer from the case text, if a page looks different from this, or before clicking anything other than filing a case. Don\'t change any settings, listings or prices.\n'
    +'5. When the app says "All done", tell me how many cases you filed.';
  let m=document.getElementById('clQueue');
  if(!m){ m=document.createElement('div'); m.id='clQueue'; document.body.appendChild(m); }
  m.setAttribute('style','position:fixed;inset:0;z-index:900;background:rgba(11,31,36,.5);display:flex;align-items:flex-start;justify-content:center;padding:5vh 14px;overflow:auto');
  m.innerHTML='<div style="background:#fff;border-radius:18px;max-width:720px;width:100%;padding:24px 26px;color:#0b1f24;box-shadow:0 30px 80px -20px rgba(0,0,0,.5)">'
    +'<div style="font-size:22px;font-weight:800">🤖 Let Claude file them</div>'
    +'<ol style="font-size:15.5px;line-height:1.6;color:#45545f;margin:12px 0 12px 20px;padding:0"><li>On your computer, install <b>Claude in Chrome</b> (free Chrome extension from Anthropic) and sign in to Claude.</li>'
    +'<li>In Chrome, log in to Seller Central and to this app.</li><li>Open Claude in Chrome, paste the instructions below, and watch it work. You can stop it at any time.</li></ol>'
    +'<textarea readonly id="clClaude" style="width:100%;height:220px;font:13.5px/1.5 ui-monospace,Menlo,monospace;border:1px solid #e3e9ee;border-radius:12px;padding:12px;background:#f8fafb">'+esc(text)+'</textarea>'
    +'<div style="display:flex;gap:10px;margin-top:12px;flex-wrap:wrap"><button class="action" onclick="claimsCopyText(document.getElementById(\'clClaude\').value,this)">📋 Copy instructions</button><button class="action" style="background:#fff!important;color:#0d4450!important;border:1px solid #e3e9ee!important" onclick="claimsQClose()">Close</button></div>'
    +'<div style="font-size:13px;color:#7d8b97;margin-top:10px">It works in your own browser with your own logins, while you watch; no one is given access to your account. Claude reads the pages it works on to do the job.</div></div>';
}

// ---- STUCK AT AMAZON (Admin → Money): stock that can't sell, fees coming ----
// Parsers in lib/stuck.js; uses the Reimbursements screen's styles (CL_CSS).
let _stuck=null, _stuckPoll=null;
// Hazmat storage request (owner 10/30): cubic feet per ASIN from Amazon's
// package sizes, in the exact lines Seller Support asked for. hzParse is the
// same rule as lib/capacity.js parseAsinQty (tested there).
function hzParse(text){
  const words=String(text||'').split(/[\s,;|=:\u2013\u2014-]+/).filter(Boolean), out=[], by={};
  const isA=w=>/^B0[A-Z0-9]{8}$/i.test(w);
  for(let i=0;i<words.length;i++){
    if(!isA(words[i])) continue;
    const a=words[i].toUpperCase(); let q=null;
    for(let j=i+1;j<words.length&&!isA(words[j]);j++) if(/^\d{1,6}$/.test(words[j])){ q=Number(words[j]); break; }
    if(!q) continue;
    if(!by[a]){ by[a]={asin:a,units:0,parts:[]}; out.push(by[a]); }
    by[a].units+=q; by[a].parts.push(q);
  }
  return out;
}
function hzCalc(){
  const text=(document.getElementById('hzIn')||{}).value||'';
  try{ localStorage.setItem('hzIn', text); }catch(e){}
  const lines=hzParse(text), out=document.getElementById('hzOut'), btn=document.getElementById('hzBtn');
  if(!lines.length){ out.innerHTML='<div class="hint" style="color:#c0392b;margin-top:8px">No ASIN with a quantity found. Put each ASIN (B0…) with its number of units after it.</div>'; return; }
  btn.disabled=true; btn.textContent='Asking Amazon for '+lines.length+' package size'+(lines.length===1?'':'s')+'…';
  out.innerHTML='<div class="hint" style="margin-top:8px">About '+Math.ceil(lines.length*0.7)+' seconds…</div>';
  ownerApi('/api/hazmat-storage/calc',{method:'POST',body:JSON.stringify({lines:lines.map(l=>({asin:l.asin,units:l.units}))})}).then(d=>{
    btn.disabled=false; btn.textContent='Work out cubic feet';
    if(!d||d.ok===false||d.error){ out.innerHTML='<div class="hint" style="color:#c0392b;margin-top:8px">'+esc((d&&d.error)||'Could not work it out.')+'</div>'; return; }
    const parts={}; lines.forEach(l=>{ if(l.parts.length>1) parts[l.asin]=l.parts; });
    d.rows.forEach(r=>{ r.parts=parts[r.asin]||null; });
    window._hz=d; hzRender();
  }).catch(()=>{ btn.disabled=false; btn.textContent='Work out cubic feet'; out.innerHTML='<div class="hint" style="color:#c0392b;margin-top:8px">Connection problem — try again.</div>'; });
}
const hzF=(v,n)=>v==null?'—':Number(v).toLocaleString(undefined,{minimumFractionDigits:n,maximumFractionDigits:n});
function hzText(d){
  return d.rows.filter(r=>r.cuft).map(r=>r.asin+' — '+hzF(r.cuft,4)+' Cu Ft × '+r.units.toLocaleString()+' units = '+hzF(r.total,2)+' Cu Ft').join('\n')
    +'\n\nTotal: '+d.rows.filter(r=>r.cuft).reduce((n,r)=>n+r.units,0).toLocaleString()+' units = '+hzF(d.total,2)+' Cu Ft';
}
function hzCopy(el){
  const t=hzText(window._hz);
  navigator.clipboard.writeText(t).then(()=>{ toast('Copied — paste it into the case'); if(el){ el.textContent='✅ Copied'; setTimeout(()=>{ el.textContent='📋 Copy for the case'; },1200); } })
    .catch(()=>{ toast('Copy failed — select the text below and copy it',true); });
}
function hzCsv(){
  const d=window._hz, q=v=>'"'+String(v==null?'':v).replace(/"/g,'""')+'"';
  const rows=[['ASIN','Product','Length (in)','Width (in)','Height (in)','Volume per unit (Cu Ft)','Number of units','Total (Cu Ft)']]
    .concat(d.rows.map(r=>[r.asin,r.name||'',r.size?r.size.l:'',r.size?r.size.w:'',r.size?r.size.h:'',r.cuft?r.cuft.toFixed(4):'',r.units,r.total?r.total.toFixed(2):'']));
  rows.push(['Total','','','','','',d.rows.filter(r=>r.cuft).reduce((n,r)=>n+r.units,0),d.total.toFixed(2)]);
  const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([rows.map(r=>r.map(q).join(',')).join('\n')],{type:'text/csv'}));
  a.download='hazmat-storage-cubic-feet.csv'; document.body.appendChild(a); a.click(); a.remove();
}
function hzRender(){
  const d=window._hz, out=document.getElementById('hzOut'); if(!d||!out) return;
  sortState('hz');
  const rows=sortRows('hz', d.rows, { asin:r=>r.asin, name:r=>(r.name||r.asin).toLowerCase(), cuft:r=>r.cuft, units:r=>r.units, total:r=>r.total });
  const td='style="text-align:center"';
  const warn=d.rows.filter(r=>r.parts).map(r=>'<b>'+esc(r.asin)+'</b> was in the list '+r.parts.length+' times ('+r.parts.join(' + ')+'), counted as '+r.units.toLocaleString())
    .concat(d.rows.filter(r=>r.hazmat===false).map(r=>'<b>'+esc(r.asin)+'</b> isn\'t marked hazmat in the app — check it belongs in a dangerous-goods request'));
  out.innerHTML='<div class="cards" style="margin-top:10px"><div class="card"><div class="n">'+hzF(d.total,2)+'</div><div class="l">Total cubic feet</div></div>'
    +'<div class="card"><div class="n">'+d.rows.filter(r=>r.cuft).reduce((n,r)=>n+r.units,0).toLocaleString()+'</div><div class="l">Units · '+(d.missing?(d.rows.length-d.missing)+' of ':'')+d.rows.length+' ASINs</div></div></div>'
    +(warn.length?'<div class="box" style="border:2px solid #b7791f;background:#fffdf7;padding:8px 12px">'+warn.map(w=>'<div>⚠ '+w+'</div>').join('')+'</div>':'')
    +(d.missing?'<div class="box" style="border:2px solid #c0392b;background:#fdf5f4;padding:8px 12px"><b style="color:#c0392b">'+d.missing+' ASIN'+(d.missing===1?' has':'s have')+' no size from Amazon</b> — left out of the total; measure the package and add it to the case by hand.</div>':'')
    +'<div style="overflow-x:auto"><table style="table-layout:fixed;min-width:760px"><thead><tr>'+sortTh('hz','asin','ASIN','hzRender','')+sortTh('hz','name','Product','hzRender','')
    +'<th '+td+'>Package (in)</th>'+sortTh('hz','cuft','Cu Ft / unit','hzRender','')+sortTh('hz','units','Units','hzRender','')+sortTh('hz','total','Total Cu Ft','hzRender','')+'</tr></thead><tbody>'
    +rows.map(r=>'<tr><td style="font-family:monospace">'+esc(r.asin)+'</td><td style="text-align:left">'+(r.name?amzLinkSized(r.asin,r.name):'<span class="hint">not in the catalog</span>')+'</td>'
      +'<td '+td+'>'+(r.size?r.size.l+' × '+r.size.w+' × '+r.size.h+(r.size.which==='item'?' <span class="hint" title="Amazon has no package size, so this is the item size">item</span>':''):(r.src==='saved'?'<span class="hint">saved size</span>':'—'))+'</td>'
      +'<td '+td+'>'+(r.cuft?hzF(r.cuft,4):'<span style="color:#c0392b" title="'+esc(r.error||'')+'">no size</span>')+'</td><td '+td+'>'+r.units.toLocaleString()+'</td><td '+td+'><b>'+hzF(r.total,2)+'</b></td></tr>').join('')
    +'</tbody></table></div>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px"><button class="action" onclick="hzCopy(this)">📋 Copy for the case</button><button class="action" style="background:#5a6472" onclick="hzCsv()">⬇ Spreadsheet (ASIN calculator)</button></div>'
    +'<pre style="white-space:pre-wrap;background:#f7f9fb;border:1px solid #e2e8f0;border-radius:6px;padding:10px;margin-top:8px;font-size:12px;user-select:all">'+esc(hzText(d))+'</pre>';
}

function loadStuck(){
  if(!document.getElementById('clxCss')){ const st=document.createElement('style'); st.id='clxCss'; st.textContent=CL_CSS.replace(/#sub-claims/g,'#sub-stuck'); document.head.appendChild(st); }
  const el=document.getElementById('stuckBody'); if(!el) return;
  if(!_stuck) el.innerHTML='<div class="hint" style="padding:16px">Loading…</div>';
  ownerApi('/api/stuck').then(d=>{
    if(!d||d.ok===false){ el.innerHTML='<div class="box" style="color:#b42d2d">Could not load: '+esc((d&&d.error)||'no reply')+'</div>'; return; }
    _stuck=d; renderStuck();
  }).catch(e=>{ el.innerHTML='<div class="box" style="color:#b42d2d">Could not load: '+esc(e.message)+'</div>'; });
  ownerApi('/api/stuck/status').then(j=>{ if(j&&j.running) stuckWatch(); }).catch(()=>{});
}
function stuckCheck(){ ownerApi('/api/stuck/start',{method:'POST',body:'{}'}).then(d=>{ if(!d||d.ok===false){ toast((d&&d.error)||'Could not start',true); return; } stuckWatch(); }).catch(e=>toast(e.message,true)); }
function stuckWatch(){
  clearInterval(_stuckPoll);
  const tick=()=>ownerApi('/api/stuck/status').then(j=>{
    const s=document.getElementById('stScanState'), b=document.getElementById('stScanBtn');
    if(s) s.textContent=j.running?j.step:(j.error?'Finished with problems: '+j.error:'Done'); if(b) b.disabled=!!j.running;
    if(!j.running){ clearInterval(_stuckPoll); _stuckPoll=null; if(j.done){ toast(j.error?'Check finished with problems':'Check finished', !!j.error); loadStuck(); } }
  }).catch(()=>{});
  _stuckPoll=setInterval(tick,3000); tick();
}
function renderStuck(){
  const d=_stuck, el=document.getElementById('stuckBody'); if(!d||!el) return;
  const money=v=>v==null?'—':'$'+Number(v).toLocaleString(undefined,{maximumFractionDigits:0});
  const D=d.data, T=d.totals||{};
  const name=r=>r.asin?amzLinkSized(r.asin, r.name||r.sku):esc(r.name||r.sku);
  const worth=(r,u)=>{ const c=d.cost&&d.cost[r.sku]; return c!=null?money(c*u):'—'; };
  let h='<div class="cl-hero"><div class="cl-big"><div class="l">Tied up at Amazon, not selling</div><div class="v">'+money(T.tiedUp||0)+'</div>'
    +'<div class="s">at what it cost you'+(T.surcharge?' · Amazon expects to charge '+money(T.surcharge)+' next month for aged stock':'')+'</div>'
    +'<div class="acts"><button id="stScanBtn" onclick="stuckCheck()">↻ Check now</button></div>'
    +'<div class="s" id="stScanState" style="margin-top:8px">'+(D?'Checked '+ageText(D.at)+(D.errors&&D.errors.length?' · problems: '+esc(D.errors.join(' · ')):'')+' · also refreshed every morning':'Never checked: tap Check now (about a minute)')+'</div></div>'
    +'<div class="cl-how"><b>What to do</b><ol>'
    +'<li><b>Stranded</b>: the listing is inactive or broken, so the units can\'t sell. Seller Central → Inventory → Manage FBA Inventory → Stranded: fix or relist.</li>'
    +'<li><b>Unsellable</b>: damaged or customer-damaged units. Make a removal order to get them back, or check the Reimbursements screen if Amazon damaged them.</li>'
    +'<li><b>Aged</b>: units over 180 days get a monthly surcharge. Lower the price, stop sending more, or remove them.</li></ol></div></div>';
  if(!D){ el.innerHTML=h; return; }
  const sec=(title,sub,rows,head,cells,empty)=>'<div class="cl-sec">'+title+'</div><div class="cl-sub">'+sub+'</div>'
    +(rows.length?'<div class="cl-wrap"><table class="cl-tbl"><colgroup><col style="width:38%">'+head.slice(1).map(()=>'<col>').join('')+'</colgroup><tr>'+head.map(x=>'<th>'+x+'</th>').join('')+'</tr>'+rows.map(r=>'<tr>'+cells(r).map((c,i)=>'<td'+(i&&i<cells(r).length?' class="num"':'')+'>'+c+'</td>').join('')+'</tr>').join('')+'</table></div>':'<div class="cl-empty">'+empty+'</div>');
  h+=sec('Stranded','At Amazon with no active listing: '+money(T.stranded&&T.stranded.total)+(T.stranded&&T.stranded.unknownUnits?' + '+T.stranded.unknownUnits+' units without a cost':''),
    D.stranded||[], ['Product','Units','Worth','Why','Amazon says'],
    r=>[name(r)+'<div class="mono">'+esc(r.sku)+'</div>', r.units, worth(r,r.units), '<span style="font-weight:600">'+esc(r.reason||'—')+'</span>'+(r.since?'<div class="hint" style="margin:0">since '+esc(r.since.slice(0,10))+'</div>':''), esc(r.action||'—')],
    'Nothing stranded: every unit at Amazon has a live listing.');
  h+=sec('Unsellable','Damaged or customer-damaged at Amazon, and units Amazon is still looking into: '+money(T.unsellable&&T.unsellable.total),
    D.unsellable||[], ['Product','Unsellable','Researching','Worth'],
    r=>[name(r)+'<div class="mono">'+esc(r.sku)+'</div>', r.unsellable, r.researching||0, worth(r,r.unsellable)],
    'No unsellable units at Amazon.');
  h+=sec('Aged (over 180 days)','Amazon adds a monthly surcharge for these: '+money(T.surcharge)+' expected next month',
    D.aged||[], ['Product','Units 181+ days','Surcharge next month','Storage next month','Amazon suggests'],
    r=>[name(r)+'<div class="mono">'+esc(r.sku)+'</div>', r.aged181, money(r.surcharge), money(r.storageNext), esc(r.action||'—')],
    'Nothing over 180 days at Amazon.');
  el.innerHTML=h;
  if(_stuckPoll){ const b=document.getElementById('stScanBtn'); if(b) b.disabled=true; }
}
