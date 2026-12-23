// FBM (Admin → FBM): what is listed, its sales, pause and remove; the "Send to FBM" window; the Amazon access check and account lock.
//
// Loaded when opened (index.html needScreen('fbm')); a plain script using
// index.html's helpers. Owner only: the routes behind it check ownerAuth
// (fbm-listings.js, fbm-access.js). Nothing goes on Amazon before Publish.
let _fbmAcc=null, _fbmAccBusy=false;
const FBM_ST={ ok:['Yes','#e6f4ea','#1b6b35'], warn:['Check','#fff4e0','#8a5200'], no:['No','#fdeceb','#b42318'], unknown:['Not sure','#eef2f6','#45545f'] };
function loadFbmAccess(){
  const el=document.getElementById('fbmAccBody'); if(!el) return;
  if(!_fbmAcc) el.innerHTML='<div class="hint" style="padding:16px;text-align:center">Loading…</div>';
  ownerApi('/api/fbm-access').then(d=>{
    if(!d||d.ok===false||d.error) throw new Error((d&&d.error)||'Could not load');
    _fbmAcc=d; renderFbmAccess();
  }).catch(e=>{ el.innerHTML='<div class="hint" style="padding:16px;color:#b42318">'+esc(e.message)+'</div>'; });
}
function fbmPill(st){ const p=FBM_ST[st]||FBM_ST.unknown; return '<span style="display:inline-block;min-width:74px;text-align:center;padding:4px 10px;border-radius:999px;font-weight:800;font-size:13px;background:'+p[1]+';color:'+p[2]+'">'+p[0]+'</span>'; }
function renderFbmAccess(){
  const el=document.getElementById('fbmAccBody'); if(!el||!_fbmAcc) return;
  const c=_fbmAcc.check, L=_fbmAcc.lock||{}, locked=L.state==='locked', bad=L.state==='wrong'||L.state==='changed';
  let h='<div class="box"><div style="font-weight:800;font-size:18px">📦 FBM access check</div>'
    +'<div class="hint" style="margin:4px 0 12px">Shows which Amazon account the app is connected to and whether it may create FBM listings. It only reads, and tests a listing without publishing it. Your listings, prices, stock and repricer are not touched.</div>'
    +'<button class="action" id="fbmAccBtn" onclick="fbmAccessCheck()"'+(_fbmAccBusy?' disabled':'')+'>'+(_fbmAccBusy?'Checking with Amazon…':'Check FBM access')+'</button>'
    +(c?'<span class="hint" style="margin-left:10px">Last checked '+esc(new Date(c.at).toLocaleString([], {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}))+'</span>':'')+'</div>';
  if(c){
    h+='<div class="box" style="margin-top:14px"><div class="hint" style="font-weight:800;margin:0">CONNECTED TO</div>'
      +'<div style="font-size:24px;font-weight:850;margin-top:2px">'+esc(c.storeName||'Store name not available')+'</div>'
      +'<div style="font-size:16px;margin-top:2px">Seller ID <b style="font-family:monospace">'+esc(c.sellerId||'not known')+'</b></div>'
      +(c.current?'':'<div style="margin-top:8px;color:#b42318;font-weight:700">The app’s Amazon login changed after this check. Run it again.</div>')
      +'<div style="margin-top:12px">'+c.steps.map(s=>'<div style="display:flex;gap:12px;align-items:flex-start;padding:10px 0;border-top:1px solid #e3e9ee">'+fbmPill(s.state)
        +'<div style="min-width:0;flex:1"><b>'+esc(s.title)+'</b><div class="hint" style="margin:2px 0 0;overflow-wrap:anywhere">'+esc(s.text)+'</div></div></div>').join('')+'</div></div>';
  }
  h+='<div class="box" style="margin-top:14px"><div style="font-weight:800;font-size:16px">'+(locked?'🔒 Account locked':bad?'⛔ FBM blocked':'🔓 Account not confirmed')+'</div>'
    +'<div class="hint" style="margin:4px 0 0'+(bad?';color:#b42318':'')+'">'+esc(L.text||'')+'</div>';
  if(c&&c.verified&&c.current&&L.state!=='locked') h+='<div style="margin-top:10px">Compare the seller ID above with the Merchant Token in the Paul Mitchell Seller Central (Settings → Account Info). If they match:</div>'
    +'<button class="action" style="margin-top:10px" onclick="fbmAccessConfirm()">Yes, '+esc(c.sellerId)+' is Paul Mitchell</button>';
  el.innerHTML=h+'</div>';
}
function fbmAccessCheck(){
  if(_fbmAccBusy) return; _fbmAccBusy=true; renderFbmAccess();
  ownerApi('/api/fbm-access/check',{method:'POST',body:'{}'}).then(d=>{
    if(!d||d.ok===false||d.error) throw new Error((d&&d.error)||'The check did not run');
    _fbmAcc=d;
  }).catch(e=>toast('Check failed: '+e.message,true)).finally(()=>{ _fbmAccBusy=false; renderFbmAccess(); });
}
function fbmAccessConfirm(){
  const id=_fbmAcc&&_fbmAcc.check&&_fbmAcc.check.sellerId; if(!id) return;
  if(!confirm('Lock FBM to seller ID '+id+'?\n\nOnly do this if it matches the Merchant Token in the Paul Mitchell Seller Central.')) return;
  ownerApi('/api/fbm-access/confirm',{method:'POST',body:JSON.stringify({sellerId:id})}).then(d=>{
    if(!d||d.ok===false||d.error) throw new Error((d&&d.error)||'Could not save');
    _fbmAcc=d; renderFbmAccess(); toast('FBM is locked to '+id);
  }).catch(e=>toast(e.message,true));
}

// ---------- Send to FBM (from an On Hand card) ----------
function fbmBox(html, wide){
  let m=document.getElementById('fbmModal');
  if(!m){ m=document.createElement('div'); m.id='fbmModal'; m.style.cssText='position:fixed;inset:0;background:rgba(15,27,45,0.6);display:flex;align-items:flex-start;justify-content:center;z-index:9999;padding:16px;overflow:auto'; m.onclick=e=>{ if(e.target===m&&!_fbmSending&&!m._keep) fbmClose(); }; document.body.appendChild(m); }
  m._keep=!!wide;   // a stray tap must not throw away a filled-in list
  m.innerHTML='<div class="box" style="background:#fff;max-width:'+(wide?980:560)+'px;width:100%;margin:auto;padding:20px">'+html+'</div>';
}
let _fbmSending=false, _fbmPlan=null, _fbmReq=0;
function fbmClose(){ _fbmReq++; const m=document.getElementById('fbmModal'); if(m) m.remove(); }
const fbmPost=(p,b)=>ownerApi('/api/fbm/listings/'+p,{method:'POST',body:JSON.stringify(b)}).then(d=>{ if(!d||d.ok===false||d.error) throw new Error((d&&d.error)||'It did not work'); return d; });
function fbmSend(asin){
  const p=(products||[]).find(x=>x.asin===asin); if(!p) return;
  const L=window._fbmLive||{}, rows=listingRows(p), open=rows.filter(r=>!L[r.asin]);
  if(!open.length) return toast('Already on FBM. See Admin → FBM.');
  if(open.length===1) return fbmPlan(open[0].asin);
  // a card can hold a single, its duos and its packs: each is its own listing
  fbmBox('<div style="font-weight:850;font-size:19px">🚚 Send to FBM</div><div class="hint" style="margin:4px 0 12px">Which one? They share the same bottles, and the app never lists a bottle twice.</div>'
    +rows.map(r=>{ const nm=r.asin===p.asin?p.name:(r.name||((products||[]).find(x=>x.asin===r.asin)||{}).name||r.asin), on=L[r.asin];
      return '<div style="display:flex;gap:12px;align-items:center;padding:11px 0;border-top:1px solid #e3e9ee"><div style="flex:1;min-width:0"><b>'+(r.pack?'Pack of '+r.pack:r.label)+'</b><div style="font-size:14px">'+amzLinkSized(r.asin,nm)+'</div></div>'
        +(on?'<span class="hint" style="margin:0">On FBM</span>':'<button class="action" onclick="fbmPlan(\''+jsq(r.asin)+'\')">Choose</button>')+'</div>'; }).join('')
    +'<div style="text-align:right;margin-top:12px"><button class="mini" onclick="fbmClose()">Cancel</button></div>');
}
function fbmPlan(asin, max, sku){
  const req=++_fbmReq, was=document.getElementById('fbmShip'), ship=was?was.value:'';   // keep what was typed
  fbmBox('<div style="padding:26px;text-align:center"><b>Checking with Amazon…</b><div class="hint">The FBA price, the shipping template and free stock. Nothing is listed yet.</div></div>');
  fbmPost('check',{asin,maxQty:max||null,sku:sku||null}).then(d=>{ if(req!==_fbmReq) return; _fbmPlan=d; fbmPlanDraw(max, ship); })
    .catch(e=>{ if(req===_fbmReq) fbmBox('<div style="font-weight:850;font-size:19px">Can’t send this to FBM</div><div style="margin:10px 0 16px;color:#b42318;overflow-wrap:anywhere">'+esc(e.message)+'</div><div style="text-align:right"><button class="action" onclick="fbmClose()">Close</button></div>'); });
}
function fbmPlanDraw(max, ship){
  const d=_fbmPlan, line=(a,b,s)=>'<div style="display:flex;justify-content:space-between;gap:14px;padding:9px 0;border-top:1px solid #e3e9ee"><span>'+a+(s?'<div class="hint" style="margin:0">'+s+'</div>':'')+'</span><b style="text-align:right">'+b+'</b></div>';
  const inp='style="width:110px;padding:9px;font-size:16px;text-align:center;border:1px solid #b9c6d0;border-radius:8px"', none=!(d.qty>0), stop=none||d.refused||d.skuError;
  fbmBox('<div style="font-weight:850;font-size:19px">🚚 Send to FBM</div><div style="margin:4px 0 12px">'+amzLinkSized(d.asin,d.name||d.asin)+'</div>'
    +line('Price','<span style="font-size:20px">'+money(d.price)+'</span>','Same as your FBA price, and follows it, the overnight drop included.')
    +line('Will list',(d.pausedAll?'0 (FBM is paused)':d.qty.toLocaleString()),'Free: '+d.parts.map(p=>p.free.toLocaleString()+(p.per>1?' (uses '+p.per+' each)':'')+(d.parts.length>1?' of '+esc(p.asin):'')).join(', ')+'. Goes up and down with what is available on On Hand.')
    +line('Shipping template',esc(d.template)) 
    +'<div style="padding:9px 0;border-top:1px solid #e3e9ee"><div style="display:flex;justify-content:space-between"><span>FBM SKU</span><span class="hint" style="margin:0" id="fbmSkuN">'+d.sku.length+' of '+d.skuMax+'</span></div>'
    +'<input id="fbmSku" value="'+esc(d.sku)+'" maxlength="'+d.skuMax+'" autocapitalize="characters" autocomplete="off" spellcheck="false" oninput="document.getElementById(\'fbmSkuN\').textContent=this.value.length+\' of '+d.skuMax+'\'" onchange="fbmPlan(_fbmPlan.asin,document.getElementById(\'fbmMax\').value,this.value)" style="width:100%;box-sizing:border-box;margin-top:6px;padding:10px;font:700 15px monospace;border:1px solid '+(d.skuError?'#b42318':'#b9c6d0')+';border-radius:8px">'
    +(d.skuError?'<div style="color:#b42318;font-weight:700;margin-top:4px">'+esc(d.skuError)+'</div>':'<div class="hint" style="margin:4px 0 0">What your workers see on the order. You can change it now, but not after publishing.</div>')+'</div>'
    +line('List at most','<input id="fbmMax" type="number" inputmode="numeric" min="1" placeholder="Match" value="'+(max||'')+'" onchange="fbmPlan(_fbmPlan.asin,this.value,document.getElementById(\'fbmSku\').value)" '+inp+'>','Empty = matches On Hand, up and down.')
    +line('What shipping one costs you','<input id="fbmShip" type="number" inputmode="decimal" min="0" step="0.01" placeholder="$" value="'+esc(ship||'')+'" oninput="fbmProfit()" '+inp+'>','Optional. Only used to estimate profit.')
    +'<div id="fbmProfit"></div>'
    +(d.hazmat?'<div style="margin-top:10px;padding:10px;border-radius:8px;background:#fff4e0;color:#8a5200;font-weight:700">This is marked hazmat. Check that your carrier will take it before listing.</div>':'')
    +(none?'<div style="margin-top:10px;color:#b42318;font-weight:700">No free stock to list.</div>':'')
    +(d.refused?'<div style="margin-top:10px;color:#b42318;font-weight:700;overflow-wrap:anywhere">Amazon would refuse this: '+esc(d.refused)+'</div>':'')
    +'<div style="display:flex;justify-content:flex-end;gap:10px;margin-top:16px"><button class="mini" onclick="fbmClose()">Cancel</button><button class="action" id="fbmPub" onclick="fbmPublish()"'+(stop?' disabled':'')+'>Publish on Amazon</button></div>');
  fbmProfit();
}
function fbmProfit(){
  const el=document.getElementById('fbmProfit'), d=_fbmPlan; if(!el||!d) return;
  const v=document.getElementById('fbmShip').value; if(v==='') { el.innerHTML=''; return; }
  if(d.cost==null){ el.innerHTML='<div class="hint">No cost saved for this product, so profit can’t be estimated.</div>'; return; }
  const fee=Math.max(0.3,d.price*d.referralPct/100), n=d.price-fee-d.cost-Number(v);
  el.innerHTML='<div style="padding:9px 0;border-top:1px solid #e3e9ee;display:flex;justify-content:space-between"><span>Estimated profit each<div class="hint" style="margin:0">'+money(d.price)+' − '+money(fee)+' Amazon − '+money(d.cost)+' cost − '+money(Number(v))+' shipping</div></span><b style="color:'+(n>0?'#1b6b35':'#b42318')+'">'+(n<0?'−'+money(-n):money(n))+'</b></div>';
}
function fbmPublish(){
  if(_fbmSending||!_fbmPlan) return;
  const d=_fbmPlan, b=document.getElementById('fbmPub'), body={asin:d.asin,sku:document.getElementById('fbmSku').value,price:d.price,maxQty:document.getElementById('fbmMax').value||null,shipCost:document.getElementById('fbmShip').value||null};
  _fbmSending=true; b.disabled=true; b.textContent='Sending to Amazon…';
  fbmPost('publish',body).then(r=>{ fbmClose(); toast(r.unsure?'Amazon didn’t answer clearly. The app is checking; see Admin → FBM.':'Sent to Amazon. It shows Live here once Amazon has it up.', !!r.unsure); fbmChanged(); })
    .catch(e=>{ b.disabled=false; b.textContent='Publish on Amazon'; alert('Not published: '+e.message); }).finally(()=>{ _fbmSending=false; });
}
function fbmChanged(){ loadFbmMarks._at=0; loadFbmMarks(); if(document.getElementById('fbmListBody')) loadFbmListings(); }

// ---------- Many at once ----------
// Each one is checked and published by the same routes as a single one, one after
// the other: one that Amazon refuses says why and doesn't stop the rest.
let _fbmB=null;
function fbmBulk(asins){
  const L=window._fbmLive||{}, seen=new Set(), rows=[];
  for(const a of asins){ const p=(products||[]).find(x=>x.asin===a); if(!p) continue;
    const open=listingRows(p).filter(r=>!L[r.asin]);
    // the card's own item is ticked; its duos are offered, not assumed
    for(const r of open){ const own=r.asin===p.asin||open.length===1; if(seen.has(r.asin)){ if(own) rows.find(x=>x.asin===r.asin).on=true; continue; } seen.add(r.asin);
      rows.push({asin:r.asin,name:r.asin===p.asin?p.name:(r.name||((products||[]).find(x=>x.asin===r.asin)||{}).name||r.asin),kind:r.label==='Duo'?(r.pack?'Pack of '+r.pack:'Duo'):'Single',on:own,max:'',ship:'',st:'wait'}); } }
  if(!rows.length) return toast('Those are already on FBM.');
  _fbmB={rows,req:++_fbmReq,phase:'check'}; fbmBulkDraw(); fbmBulkCheck();
}
async function fbmBulkCheck(){
  const B=_fbmB;
  for(const r of B.rows){
    if(B.req!==_fbmReq) return;
    if(!r.on||r.st!=='wait') continue;
    r.st='checking'; fbmBulkRow(r);
    try{ const d=await fbmPost('check',{asin:r.asin,avoid:B.rows.map(x=>x.sku).filter(Boolean)});
      Object.assign(r,{sku:d.sku,price:d.price,qty:d.qty,hazmat:d.hazmat,msg:d.skuError||(d.refused?'Amazon would refuse this: '+d.refused:!(d.qty>0)?'No free stock':'')}); r.st=d.refused||!(d.qty>0)?'no':'ready'; }
    catch(e){ r.st='no'; r.msg=e.message; }
    if(B.req!==_fbmReq) return;
    fbmBulkRow(r);
  }
  if(B.rows.some(r=>r.on&&r.st==='wait')) return fbmBulkCheck();
  B.phase='ready'; fbmBulkFoot();
}
const FBM_BST={wait:['Not picked','#667784'],checking:['Checking…','#1d4f86'],ready:['Ready','#1b6b35'],no:['Can’t list','#b42318'],sending:['Sending…','#1d4f86'],done:['✓ Sent','#1b6b35'],unsure:['Checking with Amazon','#8a5200'],fail:['Not listed','#b42318']};
function fbmBulkRowHtml(r){
  const i=_fbmB.rows.indexOf(r), s=FBM_BST[r.st], lock=['sending','done','unsure','no'].includes(r.st)||_fbmSending, dis=lock?' disabled':'', inp='padding:8px;font-size:15px;text-align:center;border:1px solid #b9c6d0;border-radius:8px;box-sizing:border-box;';
  const f=(l,x)=>'<label style="font-size:12px;font-weight:700;color:#667784;text-align:center">'+l+'<br>'+x+'</label>';
  return '<div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"><input type="checkbox" aria-label="Include" style="width:22px;height:22px;accent-color:#18794e;flex:none"'+(r.on&&r.st!=='no'?' checked':'')+dis+' onchange="fbmBulkOn('+i+',this.checked)">'
    +'<div style="flex:1 1 230px;min-width:0"><b>'+esc(r.kind)+'</b> · '+amzLinkSized(r.asin,r.name)+'<div style="font-weight:800;font-size:13px;color:'+(r.st==='wait'&&r.on?'#667784':s[1])+'">'+(r.st==='wait'&&r.on?'Waiting…':s[0])+(r.price?' · '+money(r.price)+' · '+(r.qty||0).toLocaleString()+' available':'')+(r.hazmat?' · <span style="color:#8a5200">hazmat: check your carrier</span>':'')+'</div>'
    +(r.msg?'<div style="color:#b42318;font-size:13px;overflow-wrap:anywhere">'+esc(r.msg)+'</div>':'')+'</div>'
    +(r.price&&r.st!=='no'?f('List at most','<input type="number" min="1" inputmode="numeric" placeholder="Match" value="'+esc(r.max)+'" oninput="_fbmB.rows['+i+'].max=this.value"'+dis+' style="'+inp+'width:86px">')+f('Shipping $','<input type="number" min="0" step="0.01" inputmode="decimal" value="'+esc(r.ship)+'" oninput="_fbmB.rows['+i+'].ship=this.value"'+dis+' style="'+inp+'width:86px">')
      +'<input aria-label="SKU" maxlength="40" value="'+esc(r.sku||'')+'" oninput="_fbmB.rows['+i+'].sku=this.value" spellcheck="false" autocapitalize="characters"'+dis+' style="'+inp+'text-align:left;flex:1 1 100%;font:700 14px monospace">':'')+'</div>';
}
function fbmBulkRow(r){ const el=document.getElementById('fbmB'+_fbmB.rows.indexOf(r)); if(el) el.innerHTML=fbmBulkRowHtml(r); fbmBulkFoot(); }
function fbmBulkDraw(){
  const B=_fbmB, inp='style="width:86px;padding:8px;font-size:15px;text-align:center;border:1px solid #b9c6d0;border-radius:8px"';
  fbmBox('<div style="font-weight:850;font-size:19px">🚚 Send several to FBM</div><div class="hint" style="margin:4px 0 12px">Price = your FBA price, template = Migrated Template. Leave “List at most” empty to match On Hand. SKUs can’t be changed after publishing. Nothing is listed until you tap Publish.</div>'
    +'<div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:10px 12px;border-radius:10px;background:#f1f6f8;margin-bottom:6px"><b>Fill in all:</b><label>List at most <input id="fbmAllMax" type="number" min="1" placeholder="Match" '+inp+'></label><label>Shipping $ <input id="fbmAllShip" type="number" min="0" step="0.01" '+inp+'></label><button class="mini" onclick="fbmBulkFill()">Fill in</button></div>'
    +B.rows.map((r,i)=>'<div id="fbmB'+i+'" style="padding:12px 0;border-top:1px solid #e3e9ee">'+fbmBulkRowHtml(r)+'</div>').join('')
    +'<div id="fbmBFoot" style="position:sticky;bottom:-20px;background:#fff;padding:12px 0;border-top:1px solid #e3e9ee"></div>', true);
  fbmBulkFoot();
}
function fbmBulkFoot(){
  const el=document.getElementById('fbmBFoot'), B=_fbmB; if(!el) return;
  const go=B.rows.filter(r=>r.on&&r.st==='ready').length, wait=B.rows.filter(r=>r.on&&(r.st==='wait'||r.st==='checking')).length, sent=B.rows.filter(r=>r.st==='done'||r.st==='unsure').length, bad=B.rows.filter(r=>r.st==='fail').length;
  el.innerHTML='<div style="display:flex;justify-content:flex-end;gap:10px;align-items:center;flex-wrap:wrap"><span class="hint" style="margin:0;flex:1">'+(_fbmSending?'Sending to Amazon, keep this open…':wait?'Checking with Amazon: '+wait+' to go':B.phase==='sent'?sent+' sent'+(bad?', '+bad+' not listed (see why above)':'')+'. Each shows Live once Amazon has it up.':'')+'</span>'
    +'<button class="mini" onclick="fbmClose()"'+(_fbmSending?' disabled':'')+'>'+(sent?'Close':'Cancel')+'</button>'+(go||!sent?'<button class="action" onclick="fbmBulkPublish()"'+(!go||wait||_fbmSending?' disabled':'')+'>Publish '+go+' on Amazon</button>':'')+'</div>';
}
function fbmBulkOn(i,on){ const B=_fbmB, r=B.rows[i]; r.on=on; if(r.st==='fail'&&on) r.st='ready'; fbmBulkRow(r); if(on&&r.st==='wait'&&B.phase!=='check'){ B.phase='check'; fbmBulkCheck(); } }
function fbmBulkFill(){ const m=document.getElementById('fbmAllMax').value, s=document.getElementById('fbmAllShip').value; for(const r of _fbmB.rows) if(!['done','unsure','no'].includes(r.st)){ r.max=m; if(s!=='') r.ship=s; fbmBulkRow(r); } }
async function fbmBulkPublish(){
  const B=_fbmB, go=B.rows.filter(r=>r.on&&r.st==='ready'); if(_fbmSending||!go.length) return;
  if(!confirm('Publish '+go.length+' FBM listing'+(go.length===1?'':'s')+' on Amazon now?')) return;
  _fbmSending=true; B.rows.forEach(fbmBulkRow);
  try{ for(const r of go){
    r.st='sending'; r.msg=''; fbmBulkRow(r);
    try{ const d=await fbmPost('publish',{asin:r.asin,sku:r.sku,price:r.price,maxQty:r.max||null,shipCost:r.ship===''?null:r.ship}); r.st=d.unsure?'unsure':'done'; }
    catch(e){ r.st='fail'; r.on=false; r.msg=e.message; }
    fbmBulkRow(r);
  } } finally { _fbmSending=false; B.phase='sent'; B.rows.forEach(fbmBulkRow); }
  fbmPickNone(); fbmChanged();
}

// ---------- What is on FBM ----------
let _fbmL=null, _fbmBusy='';
function loadFbmListings(){
  const el=document.getElementById('fbmListBody'); if(!el) return;
  if(!_fbmL) el.innerHTML='<div class="hint" style="padding:16px;text-align:center">Loading…</div>';
  ownerApi('/api/fbm/listings').then(d=>{ if(!d||d.ok===false||d.error) throw new Error((d&&d.error)||'Could not load'); _fbmL=d; renderFbmListings(); })
    .catch(e=>{ el.innerHTML='<div class="box" style="color:#b42318">Could not load the FBM listings: '+esc(e.message)+'</div>'; });
}
function fbmStatus(r){ const c=FBM_LOOK[r.state]||FBM_LOOK.waiting; return '<span style="display:inline-block;padding:4px 10px;border-radius:999px;font-weight:800;font-size:12.5px;white-space:nowrap;background:'+c[0]+';color:'+c[1]+'">'+esc(r.text)+'</span>'; }
const fbmDays=t=>t?Math.max(0,Math.floor((Date.now()-new Date(t).getTime())/86400000)):null;
function renderFbmListings(){
  const el=document.getElementById('fbmListBody'), d=_fbmL; if(!el||!d) return;
  const R=d.listings, sum=(L,k)=>L.reduce((n,r)=>n+(r[k]||0),0), all=R.concat(d.others), at=t=>t?new Date(t).toLocaleString([], {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'not yet';
  const tile=(l,v,s,c)=>'<div class="box" style="flex:1 1 150px;text-align:center;padding:14px;margin:0"><div class="hint" style="margin:0;font-weight:800">'+l+'</div><div style="font-size:26px;font-weight:850'+(c?';color:'+c:'')+'">'+v+'</div><div class="hint" style="margin:0">'+(s||'&nbsp;')+'</div></div>';
  const sale=(k)=>[sum(all,k).toLocaleString()+' sold', money(sum(all,k+'_usd'))];
  // not selling: up two weeks or more and nothing sold in 14 days
  const idle=r=>{ const n=fbmDays(r.last), up=fbmDays(r.since); return r.state==='live'&&up>=14&&(n==null||n>=14); };
  let h='<div class="box"><div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"><div style="flex:1;min-width:220px"><div style="font-weight:850;font-size:19px">🚚 FBM listings</div><div class="hint" style="margin:3px 0 0">Shipped by you, from free stock. Price follows your FBA price. To add one: On Hand → Send to FBM.</div></div>'
    +'<button class="'+(d.pausedAll?'action':'mini')+'" onclick="fbmPauseAll('+(!d.pausedAll)+')"'+(_fbmBusy?' disabled':'')+'>'+(_fbmBusy==='all'?'Telling Amazon…':d.pausedAll?'▶ Resume all FBM':'⏸ Pause all FBM')+'</button></div>'
    +(d.pausedAll?'<div style="margin-top:10px;padding:10px;border-radius:8px;background:#fff4e0;color:#8a5200;font-weight:800">All FBM is paused: every listing is set to 0 on Amazon.</div>':'')
    +(d.sync&&d.sync.error?'<div style="margin-top:10px;color:#b42318;font-weight:700">Listings are not being updated: '+esc(d.sync.error)+'</div>':'')
    +(d.orders&&d.orders.error?'<div style="margin-top:10px;color:#b42318;font-weight:700">FBM orders could not be read: '+esc(d.orders.error)+'. Quantities won’t go up until they can.</div>':'')
    +'<div class="hint" style="margin:8px 0 0">Listings checked '+at(d.sync&&d.sync.at)+' · orders read '+at(d.orders&&d.orders.at)+'</div></div>';
  const live=R.filter(r=>r.state==='live').length, t=sale('d1'), w=sale('d7'), m=sale('d30'), ship=sum(all,'to_ship');
  h+='<div style="display:flex;gap:12px;flex-wrap:wrap;margin:14px 0">'+tile('LIVE',live,'of '+R.length+' on FBM',live?'#1b6b35':'')+tile('TODAY',t[1],t[0])+tile('7 DAYS',w[1],w[0])+tile('30 DAYS',m[1],m[0])+tile('TO SHIP',ship.toLocaleString(),'<a href="#" onclick="event.preventDefault();fbmGo()">see the orders</a>',ship?'#8a5200':'')+'</div>';
  sortState('fbmL','d30');
  const rr='renderFbmListings', th=(k,l)=>sortTh('fbmL',k,l,rr), get={name:r=>r.name||r.asin,status:r=>r.text,qty:r=>r.qty,free:r=>r.free,price:r=>r.price,d1:r=>r.d1,d7:r=>r.d7,d30:r=>r.d30,usd:r=>r.d30_usd,last:r=>fbmDays(r.last),ship:r=>r.to_ship,profit:r=>r.profit};
  const c=(v,x)=>'<td style="text-align:center'+(x?';'+x:'')+'">'+v+'</td>', ago=r=>{ const n=fbmDays(r.last); return n==null?'<span class="hint">none yet</span>':n===0?'today':n+'d ago'; };
  if(!R.length) h+='<div class="box" style="text-align:center;padding:26px"><b>Nothing on FBM yet.</b><div class="hint">Open On Hand and tap “Send to FBM” at the bottom of a card.</div></div>';
  else h+='<div class="box" style="overflow-x:auto"><table style="width:100%;min-width:1080px"><thead><tr>'+sortTh('fbmL','name','Product',rr)+th('status','Status')+th('qty','Listed')+th('free','Free')+th('price','Price')+th('d1','Today')+th('d7','7 days')+th('d30','30 days')+th('usd','Sales 30d')+th('last','Last sale')+th('ship','To ship')+th('profit','Profit each')+'<th></th></tr></thead><tbody>'
    +sortRows('fbmL',R,get).map(r=>'<tr><td style="min-width:230px"><div>'+amzLinkSized(r.asin,r.name||r.asin)+'</div><div class="hint" style="margin:2px 0 0">'+esc(r.asin)+' · '+esc(r.sku)+'</div>'
      +(r.error?'<div style="color:#b42318;font-size:12.5px;font-weight:700;overflow-wrap:anywhere">'+esc(r.error)+'</div>':'')+'</td>'
      +c(fbmStatus(r)+(idle(r)?'<div style="margin-top:4px;color:#8a5200;font-weight:800;font-size:12px">Not selling</div>':''))
      +c((r.qty==null?'…':r.qty.toLocaleString())+'<div class="hint" style="margin:0">'+(r.max?'most '+r.max:'matches On Hand')+'</div>','font-weight:800')+c(r.free.toLocaleString())
      +c(r.price==null?'…':money(r.price)+(r.error?'':'<div class="hint" style="margin:0">= FBA</div>'))+c(r.d1)+c(r.d7)+c(r.d30,'font-weight:800')+c(money(r.d30_usd)+(r.unpriced?'<div class="hint" style="margin:0" title="Amazon gave no price for these yet">'+r.unpriced+' not priced</div>':''))+c(ago(r))+c(r.to_ship||'—')
      +c(r.profit==null?'<a href="#" onclick="event.preventDefault();fbmEdit(\''+jsq(r.asin)+'\')">add shipping</a>':(r.profit<0?'−'+money(-r.profit):money(r.profit)),r.profit<0?'color:#b42318;font-weight:800':'')
      +'<td style="white-space:nowrap;text-align:center"><button class="mini" onclick="fbmPause(\''+jsq(r.asin)+'\','+(!r.paused)+')"'+(_fbmBusy?' disabled':'')+'>'+(_fbmBusy===r.asin?'…':r.paused?'Resume':'Pause')+'</button> <button class="mini" onclick="fbmEdit(\''+jsq(r.asin)+'\')">Edit</button> <button class="mini" onclick="fbmRemove(\''+jsq(r.asin)+'\')"'+(_fbmBusy?' disabled':'')+'>Remove</button></td></tr>').join('')+'</tbody></table></div>';
  const slow=R.filter(idle);
  if(slow.length) h+='<div class="box" style="margin-top:14px"><b>Not selling</b><div class="hint" style="margin:2px 0 8px">Live two weeks or more with no FBM sale in 14 days.</div>'+slow.map(r=>'<div style="padding:7px 0;border-top:1px solid #e3e9ee;display:flex;justify-content:space-between;gap:12px"><span>'+amzLinkSized(r.asin,r.name||r.asin)+'</span><b style="white-space:nowrap">'+ago(r)+'</b></div>').join('')+'</div>';
  if(d.others.length) h+='<div class="box" style="margin-top:14px;overflow-x:auto"><b>Other FBM sales</b><div class="hint" style="margin:2px 0 8px">FBM SKUs that sold but were not listed from this app. The app doesn’t change their price or quantity.</div><table style="width:100%"><thead><tr><th>Product</th>'+['Today','7 days','30 days','Sales 30d','To ship'].map(x=>'<th style="text-align:center">'+x+'</th>').join('')+'</tr></thead><tbody>'
    +d.others.map(r=>'<tr><td>'+(r.asin?amzLinkSized(r.asin,r.name||r.asin):'Not matched to a product')+'<div class="hint" style="margin:0">'+esc(r.sku)+'</div></td>'+c(r.d1)+c(r.d7)+c(r.d30)+c(money(r.d30_usd))+c(r.to_ship||'—')+'</tr>').join('')+'</tbody></table></div>';
  el.innerHTML=h;
}
function fbmDo(key, path, body, done){
  if(_fbmBusy) return; _fbmBusy=key; renderFbmListings();
  fbmPost(path,body).then(d=>{ if(d.stillUp) alert('Amazon has not taken the pause for '+d.stillUp+' listing(s) yet, so they can still sell. The app keeps trying every minute.'); else toast(done); })
    .catch(e=>alert('That did not work: '+e.message)).finally(()=>{ _fbmBusy=''; fbmChanged(); });
}
function fbmPauseAll(on){ if(confirm(on?'Pause all FBM? Every FBM listing goes to 0 on Amazon. FBA is not touched.':'Resume all FBM? Listings go back up with the free stock you have now.')) fbmDo('all','pause-all',{paused:on},on?'All FBM paused':'FBM is back on'); }
function fbmPause(asin,on){ fbmDo(asin,'pause',{asin,paused:on},on?'Paused':'Back on'); }
function fbmRemove(asin){ if(confirm('Remove this FBM listing from Amazon? Your FBA listing stays. Orders already placed still have to ship.')) fbmDo(asin,'remove',{asin},'Removed from FBM'); }
function fbmEdit(asin){
  const r=_fbmL.listings.find(x=>x.asin===asin); if(!r) return; const inp='style="width:130px;padding:9px;font-size:16px;text-align:center;border:1px solid #b9c6d0;border-radius:8px"';
  fbmBox('<div style="font-weight:850;font-size:19px">Edit FBM listing</div><div style="margin:4px 0 14px">'+amzLinkSized(r.asin,r.name||r.asin)+'</div><label style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding:8px 0">List at most (empty = match On Hand)<input id="fbmEMax" type="number" min="1" value="'+(r.max||'')+'" '+inp+'></label><label style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding:8px 0">What shipping one costs you<input id="fbmEShip" type="number" min="0" step="0.01" value="'+(r.shipCost==null?'':r.shipCost)+'" '+inp+'></label><div class="hint">The price isn’t here on purpose: it always matches FBA.</div><div style="display:flex;justify-content:flex-end;gap:10px;margin-top:14px"><button class="mini" onclick="fbmClose()">Cancel</button><button class="action" onclick="fbmSave(\''+jsq(asin)+'\')">Save</button></div>');
}
function fbmSave(asin){ const b={asin,maxQty:document.getElementById('fbmEMax').value||null,shipCost:document.getElementById('fbmEShip').value===''?null:document.getElementById('fbmEShip').value}; fbmClose(); fbmDo(asin,'update',b,'Saved'); }
