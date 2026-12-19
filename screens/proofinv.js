// Invoices for Amazon (Admin → Planning).
//
// Moved out of index.html as it was (owner 12/19: "continue extracting … move
// screen-specific rendering out of the giant index.html into separate
// files"), so the floor's devices no longer load the owner's screens. Loaded
// the first time one of its screens is opened: index.html `needScreen('proofinv')`
// (see showSubTab). A plain script, not a module: its functions are globals
// like before, because the page's buttons call them by name, and it uses
// index.html's helpers (ownerApi, esc, toast, sortTh, amzLinkSized, ...).
// Owner screens only; the routes behind them check ownerAuth.
// ---- Invoices for Amazon (owner 12/11) ----
// Account Health's listing violations ask for supplier invoices per ASIN that
// "show the exact configuration you have listed for sale". For each ASIN this
// lists the invoices that ARE that listing, and, kept apart, the invoices of
// the bottles a duo / pack is built from, because two single bottles on an
// invoice do not show a duo. The app keeps lines, not PDFs: the numbers here are
// what to download from the supplier. Owner only (/api/proof-invoices).
let _piData=null;
function piAsinsSaved(){ try{ return localStorage.getItem('piAsins')||''; }catch(e){ return ''; } }
function loadProofInv(){
  const el=document.getElementById('piBody'); if(!el) return;
  el.innerHTML='<div class="box">'
    +'<div style="font-weight:800;font-size:16px">🧾 Invoices for Amazon</div>'
    +'<div class="hint" style="margin:4px 0 10px">For Account Health\'s "upload invoices" requests. Paste the ASINs Amazon named (any separator). Amazon wants invoices <b>for each ASIN</b>, from the last 365 days, that show the <b>exact listing</b> (a duo as a duo). A Letter of Authorization from the brand is the other route, once per brand.</div>'
    +'<textarea id="piAsins" rows="2" style="width:100%;font-family:monospace" placeholder="B07N63LGXJ B07Q9H8NHP …">'+esc(piAsinsSaved())+'</textarea>'
    +'<div style="margin-top:8px"><button class="action" onclick="findProofInv()" style="padding:8px 14px">🔎 Find invoices</button></div></div>'
    +'<div id="piOut"></div>';
  if(_piData) renderProofInv(); else if(piAsinsSaved()) findProofInv();
}
function findProofInv(){
  const t=(document.getElementById('piAsins')||{}).value||'';
  try{ localStorage.setItem('piAsins', t); }catch(e){}
  const out=document.getElementById('piOut'); if(out) out.innerHTML='<div class="hint" style="padding:16px;text-align:center">Looking through every invoice…</div>';
  ownerApi('/api/proof-invoices?asins='+encodeURIComponent(t)).then(d=>{
    if(!d||d.ok===false||d.error){ if(out) out.innerHTML='<div class="hint" style="padding:16px;color:#b42318">'+esc((d&&d.error)||'Could not look them up.')+'</div>'; return; }
    _piData=d; renderProofInv();
  }).catch(e=>{ if(out) out.innerHTML='<div class="hint" style="padding:16px;color:#b42318">'+esc(e.message)+'</div>'; });
}
function piTable(key, rows, showProduct){
  if(!rows.length) return '';
  const th=(c,l,cls)=>sortTh(key,c,l,'renderProofInv',cls);
  sortState(key,'date',-1);
  const dv=r=>{ const m=String(r.date||'').match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/); return m?Date.UTC(m[3].length===2?2000+ +m[3]:+m[3],m[1]-1,+m[2]):(Date.parse(r.date)||0); };
  const sorted=sortRows(key, rows, {date:dv, invoice:r=>r.invoice, item:r=>r.item, name:r=>(r.name||r.description||'').toLowerCase(), shipped:r=>r.shipped||0, received:r=>r.received||0, cost:r=>r.unitCost});
  return '<div style="overflow-x:auto"><table style="width:100%;min-width:760px;border-collapse:collapse;table-layout:fixed;font-size:13.5px;margin-top:6px"><colgroup><col style="width:13%"><col style="width:10%"><col style="width:10%"><col style="width:10%"><col style="width:30%"><col><col><col></colgroup><thead><tr>'
    +th('invoice','Invoice #')+th('date','Date')+'<th>Supplier</th>'+th('item','Item #')+th('name',showProduct?'Bottle':'Invoice line','')
    +th('shipped','Shipped')+th('received','Received')+th('cost','Unit cost')+'</tr></thead><tbody>'
    +sorted.map(r=>'<tr style="border-top:1px solid #eef2f6'+(r.recent?'':';opacity:.55')+'"'+(r.recent?'':' title="Older than 365 days: Amazon may not accept it"')+'>'
      +'<td style="text-align:center;font-family:monospace;font-weight:700">'+esc(r.invoice)+(r.status==='pending'?'<div class="hint">not checked in</div>':'')+'</td>'
      +'<td style="text-align:center">'+esc(r.date||'—')+(r.recent?'':'<div class="hint">over a year</div>')+'</td>'
      +'<td style="text-align:center">'+esc(r.supplier)+'</td>'
      +'<td style="text-align:center;font-family:monospace">'+esc(itemNo(r.item)||'—')+'</td>'
      +'<td style="padding:8px 6px;text-align:left">'+(showProduct&&r.name?amzLinkSized(r.asin,r.name):esc(r.description||''))+'</td>'
      +'<td style="text-align:center">'+(r.shipped==null?'—':r.shipped)+'</td>'
      +'<td style="text-align:center">'+(r.received==null?'—':r.received)+'</td>'
      +'<td style="text-align:center">'+(r.unitCost==null?'—':'$'+r.unitCost.toFixed(2))+'</td></tr>').join('')
    +'</tbody></table></div>';
}
// The fewest recent invoices that cover a listing. Exact lines win; for a duo
// built from singles, an invoice holding every bottle, else the newest invoice
// per missing bottle. Newest first, then the most units, so the strongest
// invoice is the one offered.
function piPick(l){
  const byInv=rows=>{ const m=new Map(); rows.filter(r=>r.recent).forEach(r=>{ const x=m.get(r.invoice)||{inv:r.invoice, t:0, units:0, asins:new Set()};
    const d=String(r.date||'').match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/); const t=d?Date.UTC(d[3].length===2?2000+ +d[3]:+d[3],d[1]-1,+d[2]):(Date.parse(r.date)||0);
    x.t=Math.max(x.t,t); x.units+=r.shipped||0; x.asins.add(r.asin); m.set(r.invoice,x); }); return [...m.values()].sort((a,b)=>b.t-a.t||b.units-a.units); };
  const own=byInv(l.own);
  if(own.length) return { kind:'exact', use:[own[0].inv], alt:own.slice(1).map(x=>x.inv) };
  if(!l.built) return { kind:'none', use:[], alt:[] };
  const need=l.components.map(c=>c.asin), inv=byInv(l.bottles);
  const full=inv.filter(x=>need.every(a=>x.asins.has(a)));
  if(full.length) return { kind:'bottles', use:[full[0].inv], alt:full.slice(1).map(x=>x.inv), note:'Has both bottles on one invoice' };
  const use=[], left=new Set(need);
  for(const x of inv){ if(!left.size) break; if([...x.asins].some(a=>left.has(a))){ use.push(x.inv); x.asins.forEach(a=>left.delete(a)); } }
  if(!use.length) return { kind:'none', use:[], alt:[] };
  const miss=l.components.filter(c=>left.has(c.asin));
  return { kind:'bottles', use, alt:inv.map(x=>x.inv).filter(v=>!use.includes(v)).slice(0,6),
    note:miss.length?'No invoice in the app for '+miss.map(c=>c.name||c.asin).join(' / '):'One invoice per bottle' };
}
function piStop(asin, stop){
  if(stop && !confirm('Mark '+asin+' as stopped by Amazon?\n\nPending Prep will refuse new jobs for it and the screens will mark it. Jobs already on the list stay (use Send back to On Hand).')) return;
  ownerApi('/api/stopped',{method:'POST',body:JSON.stringify({asin, stop, reason:'Amazon listing policy violation', deadline:null})}).then(d=>{
    if(!d||d.ok===false||d.error){ toast((d&&d.error)||'Could not save',true); return; }
    toast(stop?'Marked stopped: no new prep for '+asin:'Prep allowed again for '+asin);
    loadStopped().then(renderProofInv);
  }).catch(e=>toast('Could not save: '+e.message,true));
}
function renderProofInv(){
  const out=document.getElementById('piOut'); if(!out||!_piData) return;
  const L=_piData.listings||[];
  // The summary up top (owner 12/11: "for this asin / item name - you need this
  // invoice"): one row per listing with the fewest invoices that cover it, the
  // rest as alternates. A duo built from singles needs every bottle on the
  // invoice(s): one invoice holding all of them beats one per bottle.
  const h0='<div class="box" style="margin-top:10px"><b style="font-size:16px">What to upload, per listing</b>'
    +'<div class="hint" style="margin:2px 0 8px">Upload the invoice(s) under "Upload this" on that listing\'s Submit screen. Any one row in "Also works" can replace it. The app keeps the lines, not the PDFs: get the PDFs from Cosmoprof (your texts or emails, or ask your rep) and upload them unchanged.</div>'
    +'<div style="overflow-x:auto"><table style="width:100%;min-width:760px;border-collapse:collapse;table-layout:fixed;font-size:13.5px"><colgroup><col style="width:34%"><col style="width:22%"><col style="width:26%"><col style="width:18%"></colgroup>'
    +'<thead><tr><th style="text-align:left">Listing</th><th>Upload this</th><th>Also works</th><th>What it proves</th></tr></thead><tbody>'
    +L.map(l=>{
      const pick=piPick(l), all=pick.use.concat(pick.alt);
      const num=v=>'<span style="font-family:monospace;font-weight:800">'+esc(v)+'</span>';
      const use=pick.use.length?pick.use.map(num).join(' + ')+' <button class="action" style="padding:3px 8px;font-size:11.5px" onclick="copyText(\''+jsq(pick.use.join(', '))+'\',this)">📋</button>'
        +(pick.note?'<div class="hint" style="margin:2px 0 0">'+esc(pick.note)+'</div>':''):'<span style="color:#b42318;font-weight:700">None in the app</span><div class="hint" style="margin:2px 0 0">Ask Cosmoprof for one from the last 12 months</div>';
      const proves=pick.kind==='exact'?'<span style="color:#166534;font-weight:800">✅ This exact listing</span>'
        :pick.kind==='bottles'?'<span style="color:#92400e;font-weight:800">⚠ The bottles only</span><div class="hint" style="margin:2px 0 0">May not be accepted; a brand letter (LOA) covers it</div>'
        :'<span style="color:#b42318;font-weight:800">—</span>';
      return '<tr style="border-top:1px solid #eef2f6"><td style="padding:8px 6px;text-align:left">'+(l.name?amzLinkSized(l.asin,l.name):esc(l.asin))+'<div class="hint" style="font-size:11px;margin:1px 0 0;font-family:monospace">'+esc(l.asin)+'</div></td>'
        +'<td style="text-align:center">'+use+'</td>'
        +'<td style="text-align:center;font-family:monospace;font-size:12.5px">'+(pick.alt.length?pick.alt.map(a=>esc(Array.isArray(a)?a.join(' + '):a)).join('<br>'):'<span class="hint">—</span>')+'</td>'
        +'<td style="text-align:center">'+proves+'</td></tr>';
    }).join('')
    +'</tbody></table></div>';
  const every=[...new Set(L.flatMap(l=>piPick(l).use))];
  let h=h0+(every.length?'<div style="margin-top:10px">All the invoices to get, '+every.length+': <span style="font-family:monospace">'+every.map(esc).join(', ')+'</span> <button class="action" style="padding:5px 10px;font-size:12px" onclick="copyText(\''+jsq(every.join(', '))+'\',this)">📋 Copy all</button></div>':'')+'</div>'
    +'<div class="hint" style="margin:14px 4px 0">The details for each listing are below.</div>';
  h+=L.map(l=>{
    const own=l.own, recentOwn=own.filter(r=>r.recent), bottles=l.bottles;
    let chip, say;
    if(recentOwn.length){ chip='<span style="font-size:11px;font-weight:800;padding:2px 8px;border-radius:999px;background:#dcfce7;color:#166534">✅ INVOICES SHOW THIS LISTING</span>';
      say=recentOwn.length+' invoice line'+(recentOwn.length>1?'s':'')+' in the last year, '+l.ownRecent+' units'+(l.sold365!=null?' (we sold '+l.sold365.toLocaleString()+' in the last year)':'')+'. Upload these.'; }
    else if(own.length){ chip='<span style="font-size:11px;font-weight:800;padding:2px 8px;border-radius:999px;background:#fef3c7;color:#92400e">⚠ ONLY OLDER THAN A YEAR</span>'; say='Invoices for this exact listing are all over a year old. Amazon usually wants the last 365 days.'; }
    else if(l.built){ chip='<span style="font-size:11px;font-weight:800;padding:2px 8px;border-radius:999px;background:#fee2e2;color:#991b1b">⚠ BUILT FROM SINGLES</span>';
      say='We build this '+(l.components.length>1?'duo / kit':'pack')+' from '+l.components.map(c=>(c.qty>1?c.qty+' × ':'')+esc(c.name||c.asin)).join(' + ')+'. No invoice shows it as one item, so the bottle invoices below do <b>not</b> show "the exact configuration" Amazon asks for. Route: a Letter of Authorization from the brand allowing the bundle, or buy the brand\'s own set (its own item #) and invoice that.'; }
    else { chip='<span style="font-size:11px;font-weight:800;padding:2px 8px;border-radius:999px;background:#fee2e2;color:#991b1b">NO INVOICES IN THE APP</span>'; say='No checked-in invoice line is linked to this ASIN.'; }
    return '<div class="box" style="margin-top:10px">'
      +'<div>'+chip+'</div>'
      +'<div style="font-weight:700;margin-top:6px">'+(l.name?amzLinkSized(l.asin,l.name):esc(l.asin))+'</div>'
      +'<div class="hint">ASIN '+esc(l.asin)+(l.sku?' · SKU '+esc(l.sku):'')+'</div>'
      +'<div style="margin-top:6px">'+(stoppedOf(l.asin)?stoppedChip(l.asin)+' <button class="action" style="padding:4px 9px;font-size:12px;background:#5a6472" onclick="piStop(\''+jsq(l.asin)+'\',false)">Allow prep again</button>':'<button class="action" style="padding:4px 9px;font-size:12px;background:#b42318" onclick="piStop(\''+jsq(l.asin)+'\',true)">⛔ Amazon stopped it: no more prep</button>')+'</div>'
      +'<div style="margin-top:6px">'+say+'</div>'
      +piTable('pi_'+l.asin, own, false)
      +(bottles.length?(()=>{ const bn=[...new Set(bottles.filter(r=>r.recent).map(r=>r.invoice))];
        return '<div style="margin-top:10px;font-weight:700">The bottles it\'s built from</div><div class="hint">Proof we bought genuine product, not proof of the set.'
          +(bn.length?' Their '+bn.length+' invoice'+(bn.length>1?'s':'')+' from the last year: <span style="font-family:monospace">'+bn.map(esc).join(', ')+'</span> <button class="action" style="padding:4px 9px;font-size:12px" onclick="copyText(\''+jsq(bn.join(', '))+'\',this)">📋 Copy</button>':'')+'</div>'; })()+piTable('pib_'+l.asin, bottles, true):'')
      +'</div>';
  }).join('');
  out.innerHTML=h;
}
