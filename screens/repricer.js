// Repricer (Admin → Prices): the night price drop.
//
// Moved out of index.html as it was (owner 12/19: "continue extracting … move
// screen-specific rendering out of the giant index.html into separate
// files"), so the floor's devices no longer load the owner's screens. Loaded
// the first time one of its screens is opened: index.html `needScreen('repricer')`
// (see showSubTab). A plain script, not a module: its functions are globals
// like before, because the page's buttons call them by name, and it uses
// index.html's helpers (ownerApi, esc, toast, sortTh, amzLinkSized, ...).
// Owner screens only; the routes behind them check ownerAuth.
// ---- REPRICER (Admin → Prices): the night price drop, owner only ----
// Rules in lib/reprice.js, scheduler in repricer.js. The screen only edits
// the settings (on/off, drop $, time slots) and shows what happened.
const RP_CSS = `
#sub-reprice{--rp-ink:#0b1f24;--rp-mute:#5e6d79;--rp-line:#e3e9ee}
#sub-reprice .rp-hero{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr);gap:16px;margin-bottom:16px}
#sub-reprice .rp-sw{border-radius:18px;padding:22px 24px;color:#fff;background:linear-gradient(135deg,#3b4650,#59646e)}
#sub-reprice .rp-sw.on{background:linear-gradient(135deg,#0d5b2c,#178a45)}
#sub-reprice .rp-sw .l{font-size:13px;font-weight:800;letter-spacing:.8px;text-transform:uppercase;opacity:.8}
#sub-reprice .rp-sw .row{display:flex;align-items:center;gap:18px;margin:10px 0 6px;flex-wrap:wrap}
#sub-reprice .rp-sw .v{font-size:40px;font-weight:850;letter-spacing:-1px}
#sub-reprice .rp-tog{all:unset;cursor:pointer;width:96px;height:52px;border-radius:30px;background:rgba(255,255,255,.25);position:relative;flex:none;transition:background .2s}
#sub-reprice .rp-tog::after{content:'';position:absolute;top:6px;left:6px;width:40px;height:40px;border-radius:50%;background:#fff;box-shadow:0 2px 6px rgba(0,0,0,.25);transition:left .2s}
#sub-reprice .rp-sw.on .rp-tog{background:#5fe08f}
#sub-reprice .rp-sw.on .rp-tog::after{left:50px}
#sub-reprice .rp-tog[disabled]{opacity:.6;pointer-events:none}
#sub-reprice .rp-sw .s{font-size:16px;line-height:1.45;opacity:.95}
#sub-reprice .rp-tz{display:flex;gap:6px 18px;flex-wrap:wrap;margin-top:6px;font-size:14px;font-weight:600;opacity:.92}
#sub-reprice .rp-tz span{white-space:nowrap}
#sub-reprice .rp-tz b{font-weight:800;font-size:11.5px;letter-spacing:.5px;text-transform:uppercase;opacity:.8;margin-right:4px}
#sub-reprice .rp-tz.in{margin:-2px 0 10px 2px;font-size:13px;color:var(--rp-mute)}
#sub-reprice .rp-sw .acts{margin-top:14px;display:flex;gap:10px;flex-wrap:wrap}
#sub-reprice .rp-sw .acts button{all:unset;cursor:pointer;font-size:15px;font-weight:800;border-radius:12px;padding:12px 16px;background:#fff;color:#0b1f24}
#sub-reprice .rp-sw .acts button[disabled]{opacity:.6;pointer-events:none}
#sub-reprice .rp-now{background:#fff;border:1px solid var(--rp-line);border-radius:18px;padding:18px 20px;font-size:15.5px;color:var(--rp-mute);line-height:1.5}
#sub-reprice .rp-now b{color:var(--rp-ink)}
#sub-reprice .rp-now .big{font-size:22px;font-weight:850;color:var(--rp-ink);margin:2px 0 6px}
#sub-reprice .rp-now .warn{margin-top:10px;background:#fff4e5;border:1px solid #ffd699;border-radius:10px;padding:10px 12px;color:#7a4600;font-size:14.5px}
#sub-reprice .rp-card{background:#fff;border:1px solid var(--rp-line);border-radius:18px;padding:20px 22px;margin-bottom:16px}
#sub-reprice .rp-card h3{margin:0 0 4px;font-size:20px;color:var(--rp-ink)}
#sub-reprice .rp-card .sub{font-size:14.5px;color:var(--rp-mute);margin:0 0 14px}
#sub-reprice .rp-set{display:grid;grid-template-columns:minmax(0,260px) minmax(0,1fr);gap:22px;align-items:start}
#sub-reprice .rp-lab{display:block;font-size:13px;font-weight:800;letter-spacing:.6px;text-transform:uppercase;color:var(--rp-mute);margin-bottom:8px}
#sub-reprice .rp-money{display:flex;align-items:center;gap:8px;font-size:26px;font-weight:800;color:var(--rp-ink)}
#sub-reprice .rp-money input{width:130px;font-size:24px !important;font-weight:800;text-align:center}
#sub-reprice .rp-money.sm{font-size:17px;justify-content:center;gap:4px;white-space:nowrap}
#sub-reprice .rp-money.sm input{width:96px;font-size:17px !important;padding:8px 10px !important}
#sub-reprice .rp-ov{margin-bottom:12px}
#sub-reprice .rp-ovlist{margin-top:18px}
#sub-reprice .rp-ovst .stk-sm{display:none;margin-top:5px;font-size:13.5px;color:#45545f}
#sub-reprice .rp-ovst .stk-sm b{color:#0b1f24}
#sub-reprice .rp-ovadd{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
#sub-reprice .rp-ovadd #rpOvProd{flex:1 1 280px;min-width:0}
#sub-reprice .rp-slot{display:grid;grid-template-columns:auto auto auto auto 1fr auto;gap:10px;align-items:center;padding:10px 12px;border:1px solid var(--rp-line);border-radius:14px;margin-bottom:10px;background:#f8fafb}
#sub-reprice .rp-slot.off{opacity:.55}
#sub-reprice .rp-slot input[type=time]{font-size:19px;font-weight:700;padding:10px 12px;border:1px solid #cfd9e0;border-radius:10px;background:#fff;color:var(--rp-ink);font-family:inherit}
#sub-reprice .rp-slot .to{font-size:15px;color:var(--rp-mute);font-weight:700}
#sub-reprice .rp-slot .len{font-size:14px;color:var(--rp-mute)}
#sub-reprice .rp-slot label{display:flex;align-items:center;gap:6px;font-size:15px;font-weight:700;color:var(--rp-ink);cursor:pointer}
#sub-reprice .rp-slot label input{width:20px;height:20px}
#sub-reprice .rp-x{all:unset;cursor:pointer;font-size:14px;font-weight:800;color:#b42d2d;padding:8px 10px;border-radius:8px}
#sub-reprice .rp-x:hover{background:#fdecec}
#sub-reprice .rp-add{all:unset;cursor:pointer;font-size:15.5px;font-weight:800;color:#1f5fae;padding:10px 14px;border:1.5px dashed #9cbbe0;border-radius:12px}
#sub-reprice .rp-save{display:flex;gap:12px;align-items:center;margin-top:16px;flex-wrap:wrap}
#sub-reprice details{margin-top:16px;font-size:15px;color:var(--rp-mute)}
#sub-reprice details summary{cursor:pointer;font-weight:800;color:var(--rp-ink)}
#sub-reprice .rp-more{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,220px),1fr));gap:14px;margin-top:12px}
#sub-reprice .rp-more textarea{width:100%;min-height:70px;box-sizing:border-box}
#sub-reprice .rp-chips{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 12px}
#sub-reprice .rp-chip{font-size:14px;font-weight:700;padding:6px 12px;border-radius:20px;background:#eef3f6;color:#33424d}
#sub-reprice .rp-chip b{color:var(--rp-ink)}
#sub-reprice .rp-tbl{width:100%;border-collapse:separate;border-spacing:0;border:1px solid var(--rp-line);border-radius:14px;overflow:hidden;font-size:15px;table-layout:fixed}
#sub-reprice .rp-tbl th{font-size:12px;letter-spacing:.6px;text-transform:uppercase;color:#7d8b97;background:#f8fafb;padding:10px;text-align:center;font-weight:800}
#sub-reprice .rp-tbl th:first-child,#sub-reprice .rp-tbl td:first-child{text-align:left}
#sub-reprice .rp-tbl td{padding:11px 10px;border-top:1px solid #eef2f5;text-align:center;vertical-align:middle;overflow-wrap:anywhere}
#sub-reprice .rp-tbl td.n{font-variant-numeric:tabular-nums;font-weight:700}
#sub-reprice .rp-tbl .sku{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;color:#7d8b97}
#sub-reprice .rp-pill{display:inline-block;font-size:13px;font-weight:800;padding:4px 10px;border-radius:20px}
@media (max-width:820px){
  #sub-reprice .rp-hero,#sub-reprice .rp-set{grid-template-columns:1fr}
  #sub-reprice .rp-slot{grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);row-gap:10px;column-gap:6px;padding:10px 8px}
  #sub-reprice .rp-slot input[type=time]{width:100%;min-width:0;box-sizing:border-box;font-size:15px;padding:8px 4px}
  #sub-reprice .rp-slot .to{font-size:13px}
  #sub-reprice .rp-slot .len{text-align:center}
  #sub-reprice .rp-x{justify-self:end}
  #sub-reprice .rp-tbl{font-size:14px}
  #sub-reprice .rp-tbl .hide-sm{display:none}
  #sub-reprice .rp-tbl td.n{white-space:nowrap;font-size:13.5px}
  #sub-reprice .rp-tbl col.c1{width:36% !important} #sub-reprice .rp-tbl col.c4{width:32% !important}
  #sub-reprice .rp-tbl .note{display:none}
  #sub-reprice .rp-ovst .stk{display:none} #sub-reprice .rp-ovst .stk-sm{display:block} #sub-reprice .rp-ovst col.cd{width:96px !important}
  #sub-reprice .rp-ov col.cd{width:104px !important} #sub-reprice .rp-ov col.cx{width:72px !important}
  #sub-reprice .rp-ov td{padding:10px 6px}
  #sub-reprice .rp-ov .rp-money.sm input{width:68px;padding:8px 4px !important}
  #sub-reprice .rp-ov .rp-x{padding:8px 2px}
}`;
let _rp=null, _rpEdit=null, _rpPoll=null;
const rpMoney=v=>v==null?'—':'$'+Number(v).toFixed(2);
function rpLabel(t){ const m=/^(\d+):(\d+)$/.exec(t||''); if(!m) return t||''; const h=+m[1]; return (h%12===0?12:h%12)+':'+m[2]+(h<12?' AM':' PM'); }
function rpLen(s){ const a=s.drop.split(':'), b=s.back.split(':'); const n=((+b[0]*60+ +b[1])-(+a[0]*60+ +a[1])+1440)%1440; return n<60?n+' min':(Math.round(n/6)/10)+' h'; }
// The same moment in California and New York (owner 11/14: "time changed for
// the rest of the nation but AZ stayed the same"). Arizona never moves its
// clocks, so it is always UTC-7; the other two are worked out for the day in
// question, so the gap follows daylight saving by itself (Pacific = Arizona in
// summer and an hour behind in winter, Eastern 3 hours ahead in summer and 2
// in winter). A slot's HH:MM is taken on today's date.
const RP_ZONES=[['California','America/Los_Angeles'],['New York','America/New_York']];
function rpInZone(t, tz){ const m=/^(\d+):(\d+)$/.exec(t||''); if(!m) return ''; const n=new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), +m[1]+7, +m[2])).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',timeZone:tz}); }
function rpSlotZones(s){ return RP_ZONES.map(z=>'<span><b>'+z[0]+'</b> '+rpInZone(s.drop,z[1])+' → '+rpInZone(s.back,z[1])+'</span>').join(''); }
function rpTimeZones(iso){ return RP_ZONES.map(z=>'<span><b>'+z[0]+'</b> '+new Date(iso).toLocaleString('en-US',{weekday:'short',hour:'numeric',minute:'2-digit',timeZone:z[1]})+'</span>').join(''); }
// Arizona time, like the slots (the owner's device may be elsewhere).
function rpTime(iso){ return new Date(iso).toLocaleString([], {weekday:'short',hour:'numeric',minute:'2-digit',timeZone:'America/Phoenix'}); }
function loadReprice(){
  if(!document.getElementById('rpCss')){ const st=document.createElement('style'); st.id='rpCss'; st.textContent=RP_CSS; document.head.appendChild(st); }
  const el=document.getElementById('repriceBody'); if(!el) return;
  if(!_rp) el.innerHTML='<div class="hint" style="padding:16px">Loading…</div>';
  // Product names for the per-product drops
  if(!(products||[]).length) loadProducts().then(()=>{ if(_rp) renderReprice(); }).catch(()=>{});
  // Stock for the per-product list: the last FBA Inventory pull
  if(!window._fbaData) api('/api/cache/fba_inventory').then(c=>{
    if(c&&c.cached&&c.data&&!window._fbaData){ window._fbaData=Array.isArray(c.data)?c.data:(c.data.items||[]); window._fbaVal=Array.isArray(c.data)?null:(c.data.valuation||null);
      window._fbaSort=window._fbaSort||{col:'grand_total',dir:-1}; window._fbaLoadedAt=new Date(c.updated_at); if(_rp) renderReprice(); }
  }).catch(()=>{});
  ownerApi('/api/reprice').then(d=>{
    if(!d||d.ok===false){ el.innerHTML='<div class="box" style="color:#b42d2d">Could not load: '+esc((d&&d.error)||'no reply')+'</div>'; return; }
    _rp=d; if(!_rpEdit) _rpEdit=JSON.parse(JSON.stringify(d.settings)); renderReprice();
    // While a drop or restore runs, refresh every few seconds.
    clearTimeout(_rpPoll); if(d.job&&d.job.running&&document.getElementById('sub-reprice').classList.contains('active')) _rpPoll=setTimeout(loadReprice, 4000);
  }).catch(e=>{ el.innerHTML='<div class="box" style="color:#b42d2d">Could not load: '+esc(e.message)+'</div>'; });
}
function renderReprice(){
  const d=_rp, S=d.settings, E=_rpEdit, el=document.getElementById('repriceBody'); if(!d||!el) return;
  const pending=d.rows.filter(r=>r.restore_status==='pending');
  const onSlots=S.slots.filter(s=>s.on);
  let h='<div class="rp-hero"><div class="rp-sw'+(S.enabled?' on':'')+'"><div class="l">Repricer</div><div class="row">'
    +'<button class="rp-tog" id="rpTog" title="Turn the repricer '+(S.enabled?'off':'on')+'" onclick="rpToggle()"></button><div class="v">'+(S.enabled?'ON':'OFF')+'</div></div>'
    +'<div class="s">'+(S.enabled
      ? 'Drops prices <b>'+rpMoney(S.drop)+'</b> '+(onSlots.length?onSlots.map(s=>rpLabel(s.drop)+' → '+rpLabel(s.back)).join(', '):'(no time slot switched on)')+' Arizona time, then puts them back.'+onSlots.map(s=>'<div class="rp-tz">'+rpSlotZones(s)+'</div>').join('')
      : 'No prices are lowered. Anything still lowered goes back within a minute.')+'</div>'
    +(pending.length?'<div class="acts"><button id="rpBackBtn" onclick="rpRestoreNow()">↩ Put '+pending.length+' price'+(pending.length===1?'':'s')+' back now</button></div>':'')
    +'</div><div class="rp-now">';
  if(d.job&&d.job.running) h+='<div class="big">'+(d.job.running==='drop'?'Dropping prices now':'Putting prices back now')+'</div>'+esc(d.job.progress||'Starting…');
  else if(d.active) h+='<div class="big">Inside the '+esc(d.active.label)+' slot</div>'+(pending.length?'<b>'+pending.length+'</b> price'+(pending.length===1?' is':'s are')+' lowered right now; they go back at '+rpTime(d.active.end)+'.':'This slot\'s drop has run. Prices go back at '+rpTime(d.active.end)+'.')+'<div class="rp-tz">Back at '+rpTimeZones(d.active.end)+'</div>';
  else if(d.next) h+='<div class="big">Next drop: '+rpTime(d.next.start)+'</div>Back at '+rpTime(d.next.end)+' (Arizona time).<div class="rp-tz">Drop '+rpTimeZones(d.next.start)+'</div>'+(pending.length?'<br><b>'+pending.length+'</b> price'+(pending.length===1?' is':'s are')+' waiting to go back.':'');
  else h+='<div class="big">'+(S.enabled?'No time slot is switched on':'Switched off')+'</div>'+(pending.length?'<b>'+pending.length+'</b> price'+(pending.length===1?' is':'s are')+' waiting to go back (within a minute).':'Nothing is lowered.');
  if(d.job&&d.job.lastError) h+='<div class="warn">Last problem ('+new Date(d.job.lastError.at).toLocaleString([], {month:'numeric',day:'numeric',hour:'numeric',minute:'2-digit'})+'): '+esc(d.job.lastError.message)+'</div>';
  if(!d.sellerKnown) h+='<div class="warn">The app doesn\'t know your Amazon seller id yet, so it can\'t change prices. Add <b>SELLER_ID</b> in Railway (Seller Central → Settings → Account Info → Merchant Token).</div>';
  h+='</div></div>';
  // settings
  h+='<div class="rp-card"><h3>Settings</h3><p class="sub">Only listings with stock at Amazon where someone else has the Buy Box are lowered. Listings on sale, not buyable, or where we already have the Buy Box are left alone.</p><div class="rp-set">'
    +'<div><span class="rp-lab">Price drop</span><div class="rp-money">− $<input type="number" id="rpDrop" min="0.01" max="50" step="0.01" value="'+Number(E.drop).toFixed(2)+'" oninput="_rpEdit.drop=this.value;rpNote()"></div></div>'
    +'<div><span class="rp-lab">Time slots (Arizona time)</span>'
    +E.slots.map((s,i)=>'<div class="rp-slot'+(s.on?'':' off')+'"><input type="time" value="'+esc(s.drop)+'" onchange="_rpEdit.slots['+i+'].drop=this.value;renderReprice()" aria-label="Drop at"><span class="to">back at</span><input type="time" value="'+esc(s.back)+'" onchange="_rpEdit.slots['+i+'].back=this.value;renderReprice()" aria-label="Back at">'
      +'<label><input type="checkbox"'+(s.on?' checked':'')+' onchange="_rpEdit.slots['+i+'].on=this.checked;renderReprice()"> On</label><span class="len">'+rpLen(s)+'</span><button class="rp-x" onclick="_rpEdit.slots.splice('+i+',1);renderReprice()">Remove</button></div><div class="rp-tz in">'+rpSlotZones(s)+'</div>').join('')
    +(E.slots.length<6?'<button class="rp-add" onclick="rpAddSlot()">+ Add time slot</button>':'')+'</div></div>'
    +rpOverridesList(S)
    +rpOverridesHtml(E)
    +'<details'+(_rpMoreOpen?' open':'')+' ontoggle="_rpMoreOpen=this.open"><summary>More settings</summary><div class="rp-more">'
    +'<div><span class="rp-lab">Min. units at Amazon</span><input type="number" min="1" value="'+E.minStock+'" oninput="_rpEdit.minStock=this.value"></div>'
    +'<div><span class="rp-lab">Never more than (% off)</span><input type="number" min="1" max="50" value="'+E.maxPct+'" oninput="_rpEdit.maxPct=this.value"></div>'
    +'<div style="grid-column:1/-1"><span class="rp-lab">Never drop these SKUs</span><textarea placeholder="SKUs, separated by commas or lines" oninput="_rpEdit.exclude=this.value">'+esc((Array.isArray(E.exclude)?E.exclude.join(', '):E.exclude)||'')+'</textarea></div>'
    +'</div></details>'
    +'<div class="rp-save"><button class="action" id="rpSave" onclick="rpSave()">Save settings</button><span class="hint" id="rpSaveNote" style="color:#b42d2d;font-weight:800;font-size:15px">'+(rpDirty()?'Not saved yet':'')+'</span></div></div>';
  // last drop
  const L=d.last;
  const shown=d.rows.filter(r=>r.dropped_at||r.restore_status);
  h+='<div class="rp-card"><h3>Last drop'+(L&&L.cycle?' · '+esc(rpNight(L.cycle)):'')+'</h3>';
  if(L) h+='<div class="rp-chips">'+[['Dropped',L.dropped],['Already had the Buy Box',L.ownedBB],['Out of stock',L.outOfStock],['Not buyable',L.notBuyable],['On sale',L.salePrice],['Over the % cap',L.blocked],['Amazon errors',(L.bbErrors||0)+(L.listingErrors||0)],['Failed',L.failed]]
      .filter(x=>x[1]).map(x=>'<span class="rp-chip">'+x[0]+' <b>'+x[1]+'</b></span>').join('')+(L.stopped?'<span class="rp-chip" style="background:#fff4e5;color:#7a4600">Stopped early: '+esc(L.stopped)+'</span>':'')+'</div>';
  if(shown.length){
    sortState('rplast');
    const shownS=sortRows('rplast', shown, { name:r=>String(r.name||r.sku||'').toLowerCase(), price:r=>r.original, drop:r=>r.drop, status:r=>rpState(r)[0] });
    h+='<table class="rp-tbl"><colgroup><col class="c1" style="width:40%"><col style="width:15%"><col style="width:15%"><col class="c4" style="width:30%"></colgroup><tr>'
      +sortTh('rplast','name','Listing','renderReprice')+sortTh('rplast','price','Price','renderReprice')+sortTh('rplast','drop','Dropped to','renderReprice')+sortTh('rplast','status','Now','renderReprice')+'</tr>'
      +shownS.map(r=>{ const st=rpState(r);
        return '<tr><td>'+(r.asin?amzLinkSized(r.asin, r.name||r.sku):esc(r.sku))+'<div class="sku">'+esc(r.sku)+(r.cycle!==(L&&L.cycle)?' · '+esc(rpNight(r.cycle)):'')+'</div>'
          +(r.original!=null&&r.drop!=null&&Math.abs((r.original-r.drop)-S.drop)>0.005?'<span class="rp-pill" style="background:#eaf1fb;color:#1f5fae;margin-top:4px">own drop − '+rpMoney(r.original-r.drop)+'</span>':'')
          +'</td><td class="n">'+rpMoney(r.original)+'</td><td class="n">'+rpMoney(r.drop)+'</td><td><span class="rp-pill" style="background:'+st[1]+';color:'+st[2]+'">'+esc(st[0])+'</span>'+(st[3]?'<div class="sku note" style="margin-top:4px" title="'+esc(st[3])+'">'+esc(st[3].length>90?st[3].slice(0,90)+'…':st[3])+'</div>':'')+'</td></tr>'; }).join('')+'</table>';
  } else h+='<div class="hint" style="font-size:15px">'+(L?'No prices were lowered.':'The repricer hasn\'t run in this app yet.')+'</div>';
  h+='</div>';
  if(d.history.length){
    sortState('rphist','night',-1);   // newest night first
    const histS=sortRows('rphist', d.history, { night:x=>x.cycle, dropped:x=>x.dropped, owned:x=>x.owned, back:x=>x.back, pending:x=>x.pending, left:x=>x.left_alone });
    h+='<div class="rp-card"><h3>Past nights</h3><table class="rp-tbl"><tr>'+sortTh('rphist','night','Night','renderReprice')+sortTh('rphist','dropped','Dropped','renderReprice')+sortTh('rphist','owned','Had the Buy Box','renderReprice','hide-sm')
      +sortTh('rphist','back','Put back','renderReprice')+sortTh('rphist','pending','Still lowered','renderReprice')+sortTh('rphist','left','Left alone','renderReprice','hide-sm')+'</tr>'
      +histS.map(x=>'<tr><td>'+esc(rpNight(x.cycle))+'</td><td class="n">'+x.dropped+'</td><td class="n hide-sm">'+x.owned+'</td><td class="n">'+x.back+'</td><td class="n" style="color:'+(x.pending?'#b42d2d':'inherit')+'">'+x.pending+'</td><td class="n hide-sm">'+x.left_alone+'</td></tr>').join('')+'</table></div>';
  }
  el.innerHTML=h;
}
function rpNight(cycle){ const [day,id]=String(cycle||'').split('/'); const p=day.split('-'); const s=(_rp&&_rp.settings.slots||[]).find(x=>x.id===id);
  const dt=new Date(+p[0], +p[1]-1, +p[2]); return dt.toLocaleDateString([], {weekday:'short',month:'numeric',day:'numeric'})+(s?' · '+rpLabel(s.drop):''); }
function rpState(r){
  if(r.restore_status==='pending') return r.restore_attempts?['Lowered: retrying (failed '+r.restore_attempts+'×)','#fdecec','#b42d2d',r.note]:['Lowered','#fff4e5','#7a4600',r.outcome==='drop_failed'?'the drop may not have gone through: '+(r.note||''):''];
  if(r.restore_status==='restored') return ['Back to '+rpMoney(r.original),'#e7f6ec','#0d6b30',''];
  if(r.restore_status==='cleared') return ['Back to '+rpMoney(r.original),'#e7f6ec','#0d6b30',r.note||''];
  if(r.restore_status==='left_alone') return ['Left alone: check it','#fdecec','#b42d2d',r.note||''];
  return [r.outcome,'#eef3f6','#33424d',r.note||''];
}
// Per-product drops (owner: "some ASINs more or less than $1, the rest stay at the main drop").
let _rpMoreOpen=false, _rpOvOpen=false;
function rpOverridesHtml(E){
  const ov=E.overrides||[];
  const nm=a=>{ const p=(products||[]).find(x=>x.asin===a); return p?p.name:''; };
  let h='<details'+(_rpOvOpen?' open':'')+' ontoggle="_rpOvOpen=this.open"><summary>Different drop for some products'+(ov.length?' ('+ov.length+')':'')+'</summary>'
    +'<p class="sub" style="margin:8px 0 10px">Products listed here drop by their own amount. Everything else drops the main price drop above (now <b>'+rpMoney(E.drop)+'</b>). The safety cap still applies to all. Adding, changing or removing a product here saves it right away.</p>';
  if(ov.length) h+='<table class="rp-tbl rp-ov"><colgroup><col><col class="cd" style="width:150px"><col class="cx" style="width:110px"></colgroup><tr><th>Product</th><th>Drop</th><th></th></tr>'
    +ov.map((o,i)=>'<tr><td>'+amzLinkSized(o.asin, nm(o.asin)||o.asin)+'<div class="sku">'+esc(o.asin)+'</div></td>'
      +'<td><div class="rp-money sm">− $<input type="number" min="0.01" max="50" step="0.01" value="'+Number(o.drop).toFixed(2)+'" onchange="_rpEdit.overrides['+i+'].drop=this.value;rpSaveOverrides()" aria-label="Drop for '+esc(o.asin)+'"></div></td>'
      +'<td><button class="rp-x" onclick="_rpEdit.overrides.splice('+i+',1);rpSaveOverrides()">Remove</button></td></tr>').join('')+'</table>';
  h+='<div class="rp-ovadd"><input type="text" id="rpOvProd" list="rpProdList" placeholder="Product name or ASIN" autocomplete="off">'
    +'<div class="rp-money sm">− $<input type="number" id="rpOvAmt" min="0.01" max="50" step="0.01" placeholder="'+Number(E.drop).toFixed(2)+'"></div>'
    +'<button class="rp-add" onclick="rpAddOverride()">+ Add product</button></div>'
    +'<datalist id="rpProdList">'+(products||[]).filter(p=>p.asin).map(p=>'<option value="'+esc(p.asin)+'" label="'+esc(p.name||'')+'"></option>').join('')+'</datalist></details>';
  return h;
}
// The saved per-product drops, always in view (owner: "list the items I adjusted in case I forget").
function rpOverridesList(S){
  const ov=(S.overrides||[]).slice();
  if(!ov.length) return '<div class="rp-ovlist"><span class="rp-lab">Products with their own drop</span><div class="hint" style="font-size:15px">None saved. Every product drops '+rpMoney(S.drop)+'. Add some under "Different drop for some products" below.</div></div>';
  const nm=a=>{ const p=(products||[]).find(x=>x.asin===a); return p?p.name:''; };
  sortState('rpov','name',1);
  // Stock at Amazon and on the way, the same figures as FBA Inventory
  // (fbaNormalize: FBA = units physically at Amazon, Transit = our shipments).
  if(window._fbaData) fbaNormalize();
  const st=a=>(window._fbaData||[]).find(x=>x.asin===a);
  const q=v=>v==null?'<span style="color:#9db0c9">—</span>':Number(v).toLocaleString();
  let tF=0, tT=0;
  const sF=o=>{ const r=st(o.asin); return r?(r.fba_total||0):null; }, sT=o=>{ const r=st(o.asin); return r?(r.transit||0):null; };
  const sorted=sortRows('rpov', ov, { name:o=>(nm(o.asin)||o.asin).toLowerCase(), fba:sF, transit:sT, total:o=>{ const f=sF(o); return f==null?null:f+sT(o); }, drop:o=>Number(o.drop) });
  const rows=sorted.map(o=>{ const r=st(o.asin), f=r?(r.fba_total||0):null, t=r?(r.transit||0):null; if(r){ tF+=f; tT+=t; }
    return '<tr><td>'+amzLinkSized(o.asin, nm(o.asin)||o.asin)+'<div class="sku">'+esc(o.asin)+'</div>'
      +(r?'<div class="stk-sm">At FBA <b>'+q(f)+'</b> · In transit <b>'+q(t)+'</b> · Total <b>'+q(f+t)+'</b></div>':'')
      +'</td><td class="n stk">'+q(f)+'</td><td class="n stk">'+q(t)+'</td><td class="n stk" style="font-weight:850">'+q(r?f+t:null)+'</td><td class="n">− '+rpMoney(o.drop)+'</td></tr>'; }).join('');
  return '<div class="rp-ovlist"><span class="rp-lab">Products with their own drop ('+ov.length+') · everything else drops '+rpMoney(S.drop)+'</span>'
    +'<table class="rp-tbl rp-ovst"><colgroup><col><col class="cq stk" style="width:100px"><col class="cq stk" style="width:100px"><col class="cq stk" style="width:110px"><col class="cd" style="width:110px"></colgroup>'
    +'<tr>'+sortTh('rpov','name','Product','renderReprice')+sortTh('rpov','fba','At FBA','renderReprice','stk')+sortTh('rpov','transit','In transit','renderReprice','stk')+sortTh('rpov','total','FBA + transit','renderReprice','stk')+sortTh('rpov','drop','Drop','renderReprice')+'</tr>'+rows
    +(ov.length>1?'<tr style="background:#f8fafb"><td style="font-weight:800">Total<div class="stk-sm">At FBA <b>'+tF.toLocaleString()+'</b> · In transit <b>'+tT.toLocaleString()+'</b> · Total <b>'+(tF+tT).toLocaleString()+'</b></div></td><td class="n stk">'+tF.toLocaleString()+'</td><td class="n stk">'+tT.toLocaleString()+'</td><td class="n stk" style="font-weight:850">'+(tF+tT).toLocaleString()+'</td><td></td></tr>':'')
    +'</table>'+(window._fbaData?'<div class="hint" style="margin-top:6px">Stock from the last FBA Inventory pull'+(window._fbaLoadedAt?' ('+ageText(window._fbaLoadedAt)+')':'')+'.</div>':'<div class="hint" style="margin-top:6px">No FBA Inventory pull yet. Load it on Admin → FBA Inventory to see stock here.</div>')+'</div>';
}
function rpAddOverride(){
  const t=(document.getElementById('rpOvProd').value||'').trim(), amt=parseFloat(document.getElementById('rpOvAmt').value);
  if(!t){ toast('Pick a product',true); return; }
  let asin=null;
  if(/^[A-Z0-9]{10}$/i.test(t)) asin=t.toUpperCase();
  else {
    const words=t.toLowerCase().split(/\s+/).filter(Boolean);
    const hits=(products||[]).filter(p=>p.asin&&words.every(w=>String(p.name||'').toLowerCase().includes(w)));
    if(hits.length!==1){ toast(hits.length?hits.length+' products match. Pick one from the list.':'No product matches "'+t+'"', true); return; }
    asin=hits[0].asin;
  }
  if(!(amt>=0.01&&amt<=50)){ toast('Enter how much to take off ($0.01 to $50)',true); return; }
  const ov=_rpEdit.overrides=(_rpEdit.overrides||[]).filter(o=>o.asin!==asin);
  ov.push({asin, drop:Math.round(amt*100)/100}); _rpOvOpen=true; rpSaveOverrides();
}
// Per-product drops save on their own, right away: they used to wait for "Save
// settings", and products added without it were lost when the page was left.
// Only the list is sent; other unsaved edits on the screen stay as they are.
function rpSaveOverrides(){
  const ov=(_rpEdit.overrides||[]).map(o=>({asin:o.asin, drop:o.drop}));
  rpPost('/api/reprice/settings', {overrides:ov}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Could not save',true); return; }
    _rp.settings.overrides=d.settings.overrides; _rpEdit.overrides=JSON.parse(JSON.stringify(d.settings.overrides)); window._rpOv=d.settings.overrides;
    toast('Saved · '+d.settings.overrides.length+' product'+(d.settings.overrides.length===1?'':'s')+' with their own drop'); renderReprice();
  }).catch(e=>toast(e.message,true));
}
function rpNote(){ const n=document.getElementById('rpSaveNote'); if(n) n.textContent=rpDirty()?'Not saved yet':''; }
function rpDirty(){ if(!_rp||!_rpEdit) return false; const a=_rp.settings, b=_rpEdit;
  const ovs=x=>JSON.stringify((x||[]).map(o=>[o.asin, Number(o.drop)]));
  return ovs(a.overrides)!==ovs(b.overrides)||Number(a.drop)!==Number(b.drop)||String(a.minStock)!==String(b.minStock)||String(a.maxPct)!==String(b.maxPct)||JSON.stringify(a.slots)!==JSON.stringify(b.slots)
    ||(Array.isArray(b.exclude)?b.exclude.join(','):String(b.exclude||'').split(/[\s,]+/).filter(Boolean).join(','))!==a.exclude.join(','); }
function rpAddSlot(){
  // Starts right after the last slot ends, an hour long, so it doesn't overlap.
  const last=_rpEdit.slots[_rpEdit.slots.length-1]; const [h,m]=(last?last.back:'01:00').split(':').map(Number);
  const t=x=>String(Math.floor(x/60)%24).padStart(2,'0')+':'+String(x%60).padStart(2,'0');
  _rpEdit.slots.push({drop:t(h*60+m), back:t(h*60+m+60), on:true}); renderReprice();
}
function rpPost(path, body){ return ownerApi(path,{method:'POST',body:JSON.stringify(body||{})}); }
function rpSave(){
  const b=document.getElementById('rpSave'); b.disabled=true;
  const body=Object.assign({}, _rpEdit); delete body.enabled;
  rpPost('/api/reprice/settings', body).then(d=>{ b.disabled=false;
    if(!d||d.ok===false){ toast((d&&d.error)||'Could not save',true); return; }
    _rpEdit=JSON.parse(JSON.stringify(d.settings)); window._rpOv=d.settings.overrides; window._rpMain=d.settings.drop; toast('Saved'); loadReprice();
  }).catch(e=>{ b.disabled=false; toast(e.message,true); });
}
function rpToggle(){
  const on=!_rp.settings.enabled;
  if(on && !confirm('Turn the repricer ON?\n\nIt changes your prices on Amazon: '+rpMoney(_rp.settings.drop)+' off during the switched-on time slots, then puts them back.\n\nIf the old repricer (the separate amazon-pricing app on Railway) is still running, switch it off first, or both will lower the same prices.')) return;
  if(!on && !confirm('Turn the repricer OFF?\n\nNo more drops. Any price lowered right now goes back within a minute.')) return;
  const t=document.getElementById('rpTog'); if(t) t.disabled=true;
  rpPost('/api/reprice/settings', {enabled:on}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Could not switch',true); if(t) t.disabled=false; return; }
    toast(on?'Repricer is ON':'Repricer is OFF'); loadReprice();
  }).catch(e=>{ if(t) t.disabled=false; toast(e.message,true); });
}
function rpRestoreNow(){
  if(!confirm('Put every lowered price back now?')) return;
  const b=document.getElementById('rpBackBtn'); if(b) b.disabled=true;
  rpPost('/api/reprice/restore-now').then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Could not start',true); if(b) b.disabled=false; return; }
    toast(d.count?'Putting '+d.count+' price'+(d.count===1?'':'s')+' back…':'Nothing to put back'); setTimeout(loadReprice, 1200);
  }).catch(e=>{ if(b) b.disabled=false; toast(e.message,true); });
}
