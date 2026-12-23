// FBM (Admin → FBM): the Amazon access check and the account lock.
//
// Loaded when opened (index.html needScreen('fbm')); a plain script using
// index.html's helpers. It reads Amazon and runs a test that publishes
// nothing. Owner only: the routes behind it check ownerAuth (fbm-access.js).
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
