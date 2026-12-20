// Products to Add, Brand Finder and Price List Check (Admin → Planning).
//
// Moved out of index.html as it was (owner 12/19: "continue extracting … move
// screen-specific rendering out of the giant index.html into separate
// files"), so the floor's devices no longer load the owner's screens. Loaded
// the first time one of its screens is opened: index.html `needScreen('planning')`
// (see showSubTab). A plain script, not a module: its functions are globals
// like before, because the page's buttons call them by name, and it uses
// index.html's helpers (ownerApi, esc, toast, sortTh, amzLinkSized, ...).
// Owner screens only; the routes behind them check ownerAuth.
// ==================== PRODUCTS TO ADD ====================
// ---- BRAND FINDER (owner 11/8) ----
// Cosmoprof brands worth adding on Amazon: listings open to 3+ third-party
// sellers and 100+ a day between them. The brand list is pasted (Cosmoprof
// needs the owner's login: Claude in Chrome on their computer can copy it);
// Keepa does the Amazon side on the server. /api/brand-finder.
const BF_CHROME_PROMPT='Open cosmoprofbeauty.com (I am logged in). Go to the Brands page (Shop → Brands, or the A–Z brand list). Copy the name of EVERY brand listed, A to Z, one brand per line, with nothing else — no counts, no headings. If the list is split into letters or pages, go through all of them. Then give me the full list in one block I can copy.';
let _bfSort={col:'passPerDay',dir:-1}, _bfPoll=null, _bfOpen=new Set();
// Filters (owner 11/8, "I need to filter more"): which brands, Amazon itself
// selling on them or not, minimum units a day, a name search; per device.
let _bfF=(()=>{ const d={show:'all',amazon:'any',brand:'any',minDay:'',minPrice:'',q:'',ours:'any'}; try{ return Object.assign(d, JSON.parse(localStorage_get('bfFilters')||'{}')); }catch(e){ return d; } })();
// The brand counted again without its listings under the price floor (owner
// 11/9, "filter out low cost ones"); same as lib/brand-finder.js priceCut. A
// listing with no price is kept, since it can't be told cheap.
function bfPriceCut(r, minPrice, minPerDay){
  if(!(minPrice>0)||!r||r.error||!Array.isArray(r.listings)) return r;
  const keep=r.listings.filter(l=>!(l.price>0)||l.price>=minPrice), open=keep.filter(l=>l.open);
  const sum=list=>Math.round(list.reduce((n,x)=>n+(x.perDay||0),0)*10)/10;
  const tps=open.map(x=>x.thirdParty).filter(x=>x!=null);
  const med=list=>{ const a=list.filter(x=>x>0).sort((x,y)=>x-y); if(!a.length) return null; const m=Math.floor(a.length/2); return Math.round((a.length%2?a[m]:(a[m-1]+a[m])/2)*100)/100; };
  return Object.assign({},r,{checked:keep.length,open:open.length,openPerDay:sum(open),allPerDay:sum(keep),
    estimated:keep.filter(x=>x.est).length,noFigure:keep.filter(x=>!(x.perDay>0)).length,
    avgSellers:tps.length?Math.round(tps.reduce((n,x)=>n+x,0)/tps.length*10)/10:null,
    amazonOn:keep.filter(x=>x.amazonSelling).length,
    openRevenuePerDay:Math.round(open.reduce((n,x)=>n+x.perDay*(x.price||0),0)),
    ...bfPassTotals(keep,minPerDay),
    medianPrice:med((keep.some(bfPasses)?keep.filter(bfPasses):open.length?open:keep).map(x=>x.price)),cheapOut:r.listings.length-keep.length});
}
// The owner's three rules (12/19): the brand not selling, enough third-party
// sellers, Amazon's Buy Box share at or under the limit; lib/brand-finder.js
// failsRule sets `pass` on each listing. A result saved before the rules has
// no flag: its open listings stand in until the brand is checked again.
function bfPasses(l){ return 'pass' in l ? !!l.pass : !!l.open; }
function bfPassTotals(list, minPerDay){
  const pass=list.filter(bfPasses), sum=Math.round(pass.reduce((n,x)=>n+(x.perDay||0),0)*10)/10, az=pass.map(x=>x.amazonPct).filter(x=>x!=null);
  return { pass:pass.length, passPerDay:sum, passRevenuePerDay:Math.round(pass.reduce((n,x)=>n+(x.perDay||0)*(x.price||0),0)),
    passAmazonPct:az.length?Math.round(az.reduce((n,x)=>n+x,0)/az.length):null, passEst:pass.filter(x=>x.amazonSrc==='instock').length, qualifies:pass.length>0&&sum>=minPerDay };
}
// Passing listings of the brands on screen, best sellers first, for the CSV
// and the ASIN copy (the same rows as lib/brand-finder.js exportRows).
function bfExportRows(){
  const floor=Number(_bfF.minPrice)||0, out=[];
  for(const r of (window._bfShown||[])) for(const l of (r.listings||[])){
    if(!bfPasses(l)||(floor>0&&l.price>0&&l.price<floor)) continue;
    out.push({brand:r.brand, asin:l.asin, title:l.title||'', unitsMonth:Math.round((l.perDay||0)*30), est:!!l.est, thirdParty:l.thirdParty, sellersRead:!!l.sellersRead, amazonPct:l.amazonPct, amazonSrc:l.amazonSrc, price:l.price,
      brandSells:l.brandSells===true?'yes':l.brandSells===false?(l.brandSellsRead?'no':'no (from its other listings)'):'not read', rank:l.rank, checked:r.at||''});
  }
  return out.sort((a,b)=>b.unitsMonth-a.unitsMonth);
}
function bfExportCsv(){
  const rows=bfExportRows(); if(!rows.length){ toast('No passing listings to export',true); return; }
  const c=v=>{ const t=v==null?'':String(v); return /[",\n]/.test(t)?'"'+t.replace(/"/g,'""')+'"':t; };
  const src={keepa:'Keepa 90-day',instock:'estimate (Amazon in-stock days)',none:'Amazon not selling'};
  const csv=['Brand,ASIN,Title,Units / month,Units estimated,3P sellers,Sellers read from Amazon,Amazon Buy Box %,Amazon % source,Price,Brand selling,Sales rank,Checked']
    .concat(rows.map(r=>[r.brand,r.asin,r.title,r.unitsMonth,r.est?'yes':'',r.thirdParty,r.sellersRead?'yes':'',r.amazonPct,src[r.amazonSrc]||'',r.price,r.brandSells,r.rank,String(r.checked).slice(0,10)].map(c).join(','))).join('\n');
  const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'})); a.download='brand-finder-passing-'+new Date().toISOString().slice(0,10)+'.csv'; document.body.appendChild(a); a.click(); a.remove();
  toast('Exported '+rows.length+' listing'+(rows.length===1?'':'s'));
}
function bfCopyAsins(){ const rows=bfExportRows(); if(!rows.length){ toast('No passing listings',true); return; } copyText(rows.map(r=>String(r.asin).replace(/[^A-Za-z0-9]/g,'')).join('\n')); }
// The Amazon name(s) for a brand Keepa didn't find under its Cosmoprof name
function bfAlias(brand, ev){
  if(ev) ev.stopPropagation();
  const cur=((window._bf&&window._bf.marks&&window._bf.marks.aliases)||{})[String(brand).toLowerCase()]||[];
  const v=prompt('Amazon brand name(s) for '+brand+'\n\nAs it shows on the Amazon listing ("Brand: …"), several separated by commas. Leave empty to go back to the automatic spellings.', cur.join(', '));
  if(v==null) return;
  ownerApi('/api/brand-finder/mark',{method:'POST',body:JSON.stringify({brand, alias:v})}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Not saved',true); return; }
    if(window._bf) window._bf.marks=d.marks; toast('Saved — press Re-check all (or Check on Amazon) to look again'); renderBrands();
  }).catch(e=>toast('Not saved: '+e.message,true));
}
function bfFilter(k,v){ _bfF[k]=v; try{ localStorage_set('bfFilters',JSON.stringify(_bfF)); }catch(e){} renderBrands(); }
// ✓ potential / ✕ no potential / back to the list (null)
function bfMark(brand, mark, ev){
  if(ev) ev.stopPropagation();
  ownerApi('/api/brand-finder/mark',{method:'POST',body:JSON.stringify({brand, mark})}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Not saved',true); return; }
    if(window._bf) window._bf.marks=d.marks;
    toast(mark==='potential'?'✓ '+brand+' moved to Potential':mark==='removed'?'✕ '+brand+' removed — it won\'t be checked again':brand+' back in the list');
    renderBrands();
  }).catch(e=>toast('Not saved: '+e.message,true));
}
function loadBrands(){
  ownerApi('/api/brand-finder').then(d=>{ if(!d||d.ok===false){ document.getElementById('brandsBody').innerHTML='<div class="hint" style="color:#c0392b;padding:16px">'+esc((d&&d.error)||'Could not load')+'</div>'; return; }
    window._bf=d; renderBrands(); if(d.job&&d.job.running) bfPoll(); }).catch(e=>{ document.getElementById('brandsBody').innerHTML='<div class="hint" style="color:#c0392b;padding:16px">Could not load: '+esc(e.message)+'</div>'; });
}
// ---- PRICE LIST CHECK (owner 11/20) ----
// A distributor's price list (Excel or CSV) → every item's Amazon listing and
// its profit per unit after Amazon's fees, for each of the list's cost columns
// (dealer / salon / volume…). The server matches UPCs to listings (Amazon's
// catalog) and reads them from Keepa (about 1 token a listing); the result is
// saved, and the cost column, extra cost and filters change here with no new run.
let _pc=null, _pcRead=null, _pcPoll=null;
const _pcF=(()=>{ const d={cost:'',minProfit:'',minRoi:'',hideNotFound:true,hideAmz:false,hideOdd:false,showRemoved:false,q:'',list:'',brand:''}; try{ return Object.assign(d, JSON.parse(localStorage_get('pcFilters')||'{}')); }catch(e){ return d; } })();
function pcSave(){ try{ localStorage_set('pcFilters', JSON.stringify(_pcF)); }catch(e){} }
function loadPriceCheck(){
  ownerApi('/api/price-check').then(d=>{ if(!d||d.ok===false){ document.getElementById('pcBody').innerHTML='<div class="hint" style="color:#c0392b;padding:16px">'+esc((d&&d.error)||'Could not load.')+'</div>'; return; }
    _pc=d; renderPriceCheck(); if(d.job&&d.job.running) pcPollOn(); }).catch(e=>{ document.getElementById('pcBody').innerHTML='<div class="hint" style="color:#c0392b;padding:16px">Could not load: '+esc(e.message)+'</div>'; });
}
function pcPollOn(){ clearTimeout(_pcPoll); _pcPoll=setTimeout(()=>ownerApi('/api/price-check').then(d=>{ if(d&&d.ok){ _pc=d; renderPriceCheck(); if(d.job&&d.job.running) pcPollOn(); else if(d.job&&d.job.error) toast('Price check stopped: '+d.job.error,true); else toast('Price check done'); } }).catch(()=>pcPollOn()), 3000); }
function pcReadFile(inp){
  const f=inp&&inp.files&&inp.files[0]; if(!f) return;
  const fd=new FormData(); fd.append('file', f);
  document.getElementById('pcReadOut').innerHTML='<span class="hint">Reading '+esc(f.name)+'…</span>';
  ownerApi('/api/price-check/read',{method:'POST',body:fd}).then(pcGotRead).catch(e=>toast('Could not read: '+e.message,true));
}
function pcReadPaste(){
  const t=(document.getElementById('pcPaste')||{}).value||''; if(!t.trim()){ toast('Paste the price list first',true); return; }
  ownerApi('/api/price-check/read',{method:'POST',body:JSON.stringify({text:t})}).then(pcGotRead).catch(e=>toast('Could not read: '+e.message,true));
}
function pcGotRead(d){
  const el=document.getElementById('pcReadOut');
  if(!d||d.ok===false){ el.innerHTML='<span style="color:#c0392b;font-weight:700">'+esc((d&&d.error)||'Could not read the list.')+'</span>'; _pcRead=null; return; }
  _pcRead=d;
  const noUpc=d.rows.filter(r=>!r.upc).length;
  el.innerHTML='<div style="padding:10px 12px;border-radius:10px;background:#eef7f2;margin-top:8px"><b>'+d.rows.length.toLocaleString()+' items</b>'+(noUpc?' ('+noUpc+' with no UPC: found on Amazon by name)':'')+' in “'+esc(d.name)+'” · cost columns: '+d.costCols.map(c=>'<b>'+esc(c)+'</b>').join(', ')
    // no header row (a pasted web order form): show the first items so a wrong read is plain before any tokens are spent
    +(d.guessed?'<div style="margin-top:6px;font-size:12.5px"><b>No header row</b>, so each item was read from its UPC. Check the first few:'+d.rows.slice(0,3).map(r=>'<div class="hint">• '+esc(r.name||'(no name)')+' · UPC '+esc(r.upc)+(r.item?' · #'+esc(r.item):'')+' · '+(r.costs&&r.costs.Price!=null?'$'+r.costs.Price.toFixed(2):'no price')+'</div>').join('')+'</div>':'')
    // a list with no barcodes is all name searches (owner 12/2, the pallet deal sheet)
    +'<div class="hint" style="margin-top:4px">'+(noUpc<d.rows.length?'Each UPC is found on Amazon first (free)'+(noUpc?', the '+noUpc+' with no UPC by name (about half a second each; type the BRAND to help)':''):'No barcodes in this list: each item is found on Amazon by its name (about half a second each; type the BRAND to help)')+', then each listing found is read from Keepa: about 1 token a listing, so roughly '+d.rows.length.toLocaleString()+'–'+Math.round(d.rows.length*1.5).toLocaleString()+' tokens. Keepa waits for tokens when it runs low; it keeps going if you leave the page.</div>'
    +'<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px"><label class="hint" style="font-weight:800">LIST NAME <input id="pcListName" value="'+esc(pcDefaultName(d))+'" style="padding:6px 8px;min-width:220px"></label>'
    // owner 12/2: items with no UPC (or one Amazon doesn't know) are searched by name; the brand helps
    +'<label class="hint" style="font-weight:800" title="Added to the name when an item has no UPC, or Amazon doesn\'t know its UPC">BRAND <input id="pcBrand" placeholder="e.g. Hair Polisher" style="padding:6px 8px;min-width:160px"></label>'
    +'<button class="action" onclick="pcStart()" style="background:#008296">Check on Amazon →</button></div>'
    +'<div class="hint" style="margin-top:4px">Added beside the lists already here. A list checked again under the same name replaces only its own lines.</div></div>';
}
// The name a new list goes in under (owner 12/1: lists are kept together now):
// the file's name; a paste gets the brand most of its names start with + the date.
function pcDefaultName(d){
  if(d.name && d.name!=='Pasted list') return d.name;
  const n={}; for(const r of d.rows||[]){ const w=String(r.name||'').split(/\s+/)[0]; if(w) n[w]=(n[w]||0)+1; }
  const top=Object.entries(n).sort((a,b)=>b[1]-a[1])[0];
  const day=new Date().toLocaleDateString('en-US',{month:'short',day:'numeric'});
  return (top&&top[1]>=(d.rows||[]).length*0.5?top[0]+' ':'')+'(pasted '+day+')';
}
function pcStart(){
  if(!_pcRead) return;
  const other=(document.getElementById('pcOther')||{}).value||0;
  const name=((document.getElementById('pcListName')||{}).value||'').trim()||pcDefaultName(_pcRead);
  const brand=((document.getElementById('pcBrand')||{}).value||'').trim();
  ownerApi('/api/price-check/start',{method:'POST',body:JSON.stringify({rows:_pcRead.rows, name, brand, costCols:_pcRead.costCols, other})}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Could not start',true); return; }
    toast(d.already?'A check is already running':'Checking '+d.total+' items on Amazon…'); _pcRead=null; loadPriceCheck();
  }).catch(e=>toast('Could not start: '+e.message,true));
}
function pcSet(k,v){ _pcF[k]=v; pcSave(); renderPriceCheck(); }
function pcRows(){
  const d=(_pc&&_pc.data)||{}, col=_pcF.cost&&(d.costCols||[]).includes(_pcF.cost)?_pcF.cost:(d.costCols||[])[(d.costCols||[]).length-1];
  // a multipack listing's cost is the list price × the pack (owner 12/1); byCost carries it
  // lists side by side carry different cost columns (Ardell: Dealer / Salon / Volume; a paste: Price):
  // a row without the column picked uses its own list's last one (costCol says which)
  const rows=(d.rows||[]).map(r=>{ const cs=r.costs||{}, c=(col in cs)?col:Object.keys(cs).slice(-1)[0], b=(r.byCost||{})[c]||null, c0=cs[c];
    return Object.assign({},r,{costCol:c, unitCost:c0, cost:b&&b.cost!=null?b.cost:(c0!=null?c0*(r.mult||1):c0), p:b}); })
    .filter(r=>(!_pcF.list||r.list===_pcF.list)&&(!_pcF.brand||String(r.brand||'')===_pcF.brand));
  // removed lines (wrong matches, owner 12/1) leave every count, the CSV and the ASIN copy
  const nRemoved=rows.filter(r=>r.removed).length;
  return {d, col, rows:_pcF.showRemoved?rows:rows.filter(r=>!r.removed), nRemoved};
}
function pcDelete(what){
  const msg=what.all?'Clear every list from the Price List Check?':what.list?'Delete the list “'+what.list+'” and all its lines?':'Delete every line whose Amazon brand is “'+what.brand+'”?';
  if(!confirm(msg+'\n\nOnly the saved results go. Nothing else in the app changes.')) return;
  ownerApi('/api/price-check/delete',{method:'POST',body:JSON.stringify(what)}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Not deleted',true); return; }
    if(what.list&&_pcF.list===what.list) _pcF.list=''; if(what.brand) _pcF.brand=''; if(what.all){ _pcF.list=''; _pcF.brand=''; } pcSave();
    toast('Deleted '+d.removed+' line'+(d.removed===1?'':'s')); loadPriceCheck();
  }).catch(e=>toast(e.message||'Not deleted',true));
}
function pcRemove(upc, removed){
  ownerApi('/api/price-check/remove',{method:'POST',body:JSON.stringify({upcs:[upc], removed})}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Not changed',true); return; }
    const r=((_pc&&_pc.data&&_pc.data.rows)||[]).find(x=>String(x.key||x.upc).replace(/'/g,'')===String(upc)); if(r) r.removed=removed;
    toast(removed?'Line removed':'Line restored'); renderPriceCheck();
  }).catch(e=>toast(e.message||'Not changed',true));
}
function pcShown(rows){
  const minP=_pcF.minProfit===''?null:Number(_pcF.minProfit), minR=_pcF.minRoi===''?null:Number(_pcF.minRoi)/100, q=String(_pcF.q||'').toLowerCase();
  return rows.filter(r=>{
    if(_pcF.hideNotFound && !r.found) return false;
    if(_pcF.hideAmz && r.amazonSelling) return false;
    if(_pcF.hideOdd && r.mismatch) return false;
    if(minP!=null && !(r.p && r.p.profit>=minP)) return false;
    if(minR!=null && !(r.p && r.p.roi>=minR)) return false;
    if(q && !((r.name+' '+(r.title||'')+' '+r.upc+' '+(r.asin||'')+' '+(r.section||'')).toLowerCase().includes(q))) return false;
    return true;
  });
}
function renderPriceCheck(){
  const el=document.getElementById('pcBody'); if(!el) return;
  const J=(_pc&&_pc.job)||{}, {d, col, rows, nRemoved}=pcRows();
  const m2=v=>v==null?'—':(v<0?'−$':'$')+Math.abs(v).toFixed(2), n0=v=>v==null?'—':Math.round(v).toLocaleString(), pct=v=>v==null?'—':Math.round(v*100)+'%';
  let h='<div class="box"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline"><b style="font-size:18px">🧾 Price List Check</b><span class="hint">A distributor\'s price list → each item on Amazon, and the profit per unit after Amazon\'s fees</span></div>'
    +'<div style="display:flex;gap:14px;flex-wrap:wrap;align-items:flex-end;margin-top:12px">'
    +'<label style="font-size:12px;font-weight:800;color:#5a6472">1. PRICE LIST (EXCEL .XLSX OR .CSV)<input type="file" accept=".xlsx,.csv,.txt" onchange="pcReadFile(this)" style="display:block;margin-top:4px"></label>'
    +'<label style="font-size:12px;font-weight:800;color:#5a6472" title="Your own cost per unit on top of the list price: prep, labels, shipping it in. Applied on the next check.">EXTRA COST PER UNIT $<input id="pcOther" type="number" min="0" step="0.05" value="'+esc(String((d&&d.other)||0))+'" style="display:block;width:90px;margin-top:4px;padding:7px"></label>'
    +'</div><details style="margin-top:8px"><summary class="hint" style="cursor:pointer">…or paste it from Excel</summary><textarea id="pcPaste" rows="5" style="width:100%;box-sizing:border-box;margin-top:6px;padding:8px;font-size:13px" placeholder="Copy the whole sheet in Excel (with its header row) and paste here"></textarea><button class="action" onclick="pcReadPaste()" style="background:#5a6472;margin-top:6px">Read pasted list</button></details>'
    +'<div id="pcReadOut"></div>';
  if(J.running) h+='<div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:#eef4fb;font-weight:700;color:#0d4450">⏳ '+esc(J.step||'')+(J.tokensLeft!=null?' · '+J.tokensLeft+' Keepa tokens left':'')+'<div class="hint" style="font-weight:600">Keeps going on the server. This page updates by itself.</div></div>';
  else if(J.error) h+='<div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:#fdecea;color:#c0392b;font-weight:700">Stopped: '+esc(J.error)+'</div>';
  h+='</div>';
  if(d&&d.rows&&d.rows.length){
    const found=rows.filter(r=>r.found), shown=pcShown(rows), good=found.filter(r=>r.p&&r.p.profit>0);
    const st=sortState('pc','pmo',-1), get={name:r=>String(r.title||r.name||'').toLowerCase(), cost:r=>r.cost, price:r=>r.price, fees:r=>r.p?r.price-r.p.profit-r.cost:null, profit:r=>r.p?r.p.profit:null, margin:r=>r.p?r.p.margin:null, roi:r=>r.p?r.p.roi:null, mo:r=>r.perMo, sellers:r=>r.sellers, our:r=>r.ourMo, pmo:r=>r.p?r.p.profitMo:null, rank:r=>r.rank};
    const list=sortRows('pc', shown, get), T=(c,l,cls)=>sortTh('pc',c,l,'renderPriceCheck',cls);
    h+='<div class="box" style="overflow-x:auto"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline"><b style="font-size:16px">'+(_pcF.list?esc(_pcF.list):(d.lists||[]).length>1?(d.lists.length+' lists'):esc(((d.lists||[])[0]||{}).name||'Price list'))+(_pcF.brand?' · '+esc(_pcF.brand):'')+' · '+found.length+' of '+rows.length+' on Amazon · '+good.length+' profitable at '+esc(col||'')+'</b><span class="hint">last checked '+new Date(d.at).toLocaleString()+'</span></div>'
      // the lists kept together (owner 12/1): tap one to see only it, ✕ deletes it; a brand can be picked and deleted the same way
      +'<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:10px"><span class="hint" style="font-weight:800">LISTS</span>'
      +'<button class="mini" onclick="pcSet(\'list\',\'\')" style="'+(!_pcF.list?'background:#0d4450;color:#fff':'')+'">All</button>'
      +(d.lists||[]).map(l=>'<span style="display:inline-flex;align-items:center;border:1px solid #d0d7e2;border-radius:999px;overflow:hidden;'+(_pcF.list===l.name?'background:#0d4450;color:#fff':'background:#fff')+'">'
        +'<span onclick="pcSet(\'list\',\''+esc(String(l.name).replace(/'/g,"\\'"))+'\')" title="'+esc('Checked '+new Date(l.at).toLocaleString()+(l.other?' · +$'+Number(l.other).toFixed(2)+' a unit of your own costs':'')+(l.keepaFailed?' · '+l.keepaFailed+' Keepa batch(es) failed: check it again':''))+'" style="cursor:pointer;padding:5px 10px;font-size:12.5px;font-weight:700">'+esc(l.name)+' · '+l.count+(l.keepaFailed?' ⚠':'')+'</span>'
        +'<span onclick="pcDelete({list:\''+esc(String(l.name).replace(/'/g,"\\'"))+'\'})" title="Delete this list" style="cursor:pointer;padding:5px 9px;border-left:1px solid #d0d7e2;color:'+(_pcF.list===l.name?'#ffd7d2':'#b42318')+';font-weight:800">✕</span></span>').join('')
      +(()=>{ const bc={}; for(const r of (d.rows||[])) if(r.brand && (!_pcF.list||r.list===_pcF.list)) bc[r.brand]=(bc[r.brand]||0)+1; const B=Object.entries(bc).sort((a,b)=>a[0].localeCompare(b[0]));
          return '<label class="hint" style="font-weight:800;margin-left:8px">BRAND <select onchange="pcSet(\'brand\',this.value)" style="padding:5px 8px;font-weight:700"><option value="">All brands</option>'+B.map(([b,n])=>'<option'+(b===_pcF.brand?' selected':'')+' value="'+esc(b)+'">'+esc(b)+' ('+n+')</option>').join('')+'</select></label>'
            +(_pcF.brand?'<button class="mini" onclick="pcDelete({brand:_pcF.brand})" style="color:#b42318">🗑 Delete '+esc(_pcF.brand)+'</button>':''); })()
      +'<button class="mini" onclick="pcDelete({all:true})" style="margin-left:auto;color:#b42318">Clear everything</button></div>'
      +'<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:10px">'
      +'<label class="hint" style="font-weight:800">COST <select onchange="pcSet(\'cost\',this.value)" style="padding:6px 8px;font-weight:700">'+(d.costCols||[]).map(c=>'<option'+(c===col?' selected':'')+'>'+esc(c)+'</option>').join('')+'</select></label>'
      +'<label class="hint" style="font-weight:800">PROFIT ≥ $<input type="number" step="0.5" value="'+esc(_pcF.minProfit)+'" placeholder="any" onchange="pcSet(\'minProfit\',this.value)" style="width:84px;padding:6px"></label>'
      +'<label class="hint" style="font-weight:800">ROI ≥ <input type="number" step="5" value="'+esc(_pcF.minRoi)+'" placeholder="any" onchange="pcSet(\'minRoi\',this.value)" style="width:84px;padding:6px">%</label>'
      +'<label class="hint"><input type="checkbox" '+(_pcF.hideNotFound?'checked':'')+' onchange="pcSet(\'hideNotFound\',this.checked)"> Hide not on Amazon</label>'
      +'<label class="hint"><input type="checkbox" '+(_pcF.hideAmz?'checked':'')+' onchange="pcSet(\'hideAmz\',this.checked)"> Hide where Amazon sells</label>'
      +'<label class="hint" title="The Amazon listing found for the UPC shares no word with the price list\'s name (a wrong barcode on Amazon)"><input type="checkbox" '+(_pcF.hideOdd?'checked':'')+' onchange="pcSet(\'hideOdd\',this.checked)"> Hide name mismatches ('+rows.filter(r=>r.mismatch&&!r.removed).length+')</label>'
      +(nRemoved?'<label class="hint"><input type="checkbox" '+(_pcF.showRemoved?'checked':'')+' onchange="pcSet(\'showRemoved\',this.checked)"> Show '+nRemoved+' removed</label>':'')
      +'<input placeholder="Find…" value="'+esc(_pcF.q)+'" oninput="_pcF.q=this.value;clearTimeout(window._pcQ);window._pcQ=setTimeout(()=>{pcSave();renderPriceCheck();},300)" style="flex:1;min-width:140px;padding:6px 10px">'
      +'<button class="mini" onclick="pcCopyAsins()">📋 Copy '+list.filter(r=>r.asin).length+' ASINs</button><button class="mini" onclick="pcCsv()">⬇ CSV</button></div>'
      +'<table style="width:100%;border-collapse:collapse;margin-top:10px;font-size:13px"><thead><tr>'+T('name','Item')+'<th>UPC / ASIN</th>'+T('cost',esc(col||'Cost'))+T('price','Amazon price')+T('fees',d.other?'Fees + your $'+Number(d.other).toFixed(2):'Amazon fees')+T('profit','Profit / unit')+T('margin','Margin')+T('roi','ROI')+T('mo','Sells / mo')+T('sellers','Sellers')+T('our','Our share / mo')+T('pmo','Profit / mo')+T('rank','Rank')+'<th></th></tr></thead><tbody>'
      +list.map(r=>{
        const pr=r.p, pc=pr?(pr.profit>0?'#1e8449':'#c0392b'):'#8a97a6';
        const why=!r.found?'not on Amazon':r.price==null?'no price on Amazon':r.fba==null?'no FBA fee from Keepa':'';
        return '<tr style="border-top:1px solid #eef2f6'+(r.removed?';opacity:.45':'')+'">'
          +'<td style="padding:7px 6px;text-align:left;max-width:340px"><div style="font-weight:700">'+(r.found?amzLinkSized(r.asin, r.title||r.name):esc(r.name))+'</div><div class="hint" style="font-size:11.5px">List: '+esc(r.name)+(r.section?' · '+esc(r.section):'')+(r.casePack?' · case '+r.casePack:'')+'</div>'
            +(r.mismatch?'<div style="font-size:11.5px;color:#b42318;font-weight:700">⚠ Amazon\'s listing doesn\'t match the list\'s name: likely a wrong barcode on Amazon</div>':'')
            +(r.byName&&r.found?'<div style="font-size:11.5px;color:#b45309;font-weight:700">🔎 Found by name ('+(r.upc?'Amazon doesn\'t know this UPC':'no UPC on the list')+'): check it\'s the same item</div>':'')
            +(r.mult>1?'<div style="font-size:11.5px;color:#2563a8;font-weight:700">📦 Pack of '+r.pack+': cost = '+r.mult+' × '+m2(r.unitCost)+(r.rowPack>1?' (the list item is a '+r.rowPack+' pk)':'')+'</div>'
              :r.packOdd?'<div style="font-size:11.5px;color:#b45309;font-weight:700">⚠ Listing is a pack of '+r.pack+', the list item a '+r.rowPack+' pk: cost not multiplied, check it</div>'
              :r.pack>1&&r.mult==null?'<div style="font-size:11.5px;color:#b45309;font-weight:700">⚠ Listing looks like a pack of '+r.pack+': run the check again to price it as '+r.pack+' units</div>':'')+(r.others?'<div class="hint" style="font-size:11.5px">+'+r.others+' other listing'+(r.others===1?'':'s')+' with this UPC</div>':'')+(r.amazonSelling?'<div style="font-size:11.5px;color:#b45309;font-weight:700">Amazon sells it</div>':'')+'</td>'
          +'<td style="padding:7px 6px;text-align:center;font-family:monospace;font-size:11.5px">'+(r.upc?esc(r.upc):'<span class="hint">no UPC</span>')+(r.asin?'<br><span class="idchip" style="cursor:pointer;color:#008296" onclick="copyText(\''+esc(r.asin)+'\')" title="Copy">'+esc(r.asin)+'</span>':'')+'</td>'
          +'<td style="text-align:center">'+m2(r.cost)+(r.costCol&&r.costCol!==col?'<div class="hint" style="font-size:10.5px">'+esc(r.costCol)+'</div>':'')+'</td><td style="text-align:center">'+m2(r.price)+'</td>'
          +'<td style="text-align:center" title="'+(r.found&&r.price!=null?esc('Referral '+(r.referralPct||15)+'% '+(r.refEst?'(est.) ':'')+'= $'+(r.referral||0).toFixed(2)+(r.fba!=null?' · FBA $'+r.fba.toFixed(2):' · FBA fee unknown')+(d.other?' · your own $'+Number(d.other).toFixed(2):'')):'')+'">'+(pr?m2(r.price-pr.profit-r.cost):(why?'<span class="hint">'+esc(why)+'</span>':'—'))+'</td>'
          +'<td style="text-align:center;font-weight:900;color:'+pc+'">'+(pr?m2(pr.profit):'—')+'</td><td style="text-align:center">'+(pr?pct(pr.margin):'—')+'</td><td style="text-align:center">'+(pr?pct(pr.roi):'—')+'</td>'
          +'<td style="text-align:center">'+n0(r.perMo)+(r.perMoEst?'<span class="hint"> ≈</span>':'')+'</td><td style="text-align:center">'+n0(r.sellers)+'</td><td style="text-align:center">'+n0(r.ourMo)+'</td>'
          +'<td style="text-align:center;font-weight:800">'+(pr&&pr.profitMo!=null?m2(pr.profitMo):'—')+'</td><td style="text-align:center" class="hint">'+n0(r.rank)+'</td>'
          +'<td style="text-align:center">'+(r.removed?'<button class="mini" onclick="pcRemove(\''+esc(String(r.key||r.upc).replace(/'/g,''))+'\',false)" title="Put this line back">↩ Restore</button>':'<button onclick="pcRemove(\''+esc(String(r.key||r.upc).replace(/'/g,''))+'\',true)" title="Remove this line (a wrong match)" style="all:unset;cursor:pointer;padding:4px 8px;border-radius:6px;color:#b42318;font-weight:800;font-size:15px">✕</button>')+'</td></tr>';
      }).join('')+(list.length?'':'<tr><td colspan="14" class="hint" style="padding:14px;text-align:center">Nothing matches these filters.</td></tr>')+'</tbody></table>'
      +'<div class="hint" style="margin-top:8px">Amazon price = the lowest FBA offer now, else the Buy Box / lowest new offer. Amazon fees = the listing\'s referral % (15% if unknown, at least $0.30) + its FBA fee (Keepa)'+(d.other?' + your extra cost':'')+'. Sells / mo = Amazon\'s "bought in past month" (a floor), ≈ = from sales-rank drops. Our share = an even split with the sellers already there, plus us; Profit / mo = that × profit per unit. Check the pack size before buying: a UPC can sit on a multipack listing.</div></div>';
  }
  el.innerHTML=h;
}
function pcCopyAsins(){ const {rows}=pcRows(); const a=[...new Set(pcShown(rows).map(r=>r.asin).filter(Boolean))]; if(!a.length){ toast('No ASINs to copy'); return; } copyText(a.join('\n')); }
function pcCsv(){
  const {d, col, rows}=pcRows(), q=v=>{ v=v==null?'':String(v); return /[",\n]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v; }, f=v=>v==null?'':Number(v).toFixed(2);
  const L=[['List','Brand (Amazon)','Item (list)','Section','UPC','ASIN','Amazon title','Case pack','Amazon pack of',col+' each',col+' for the listing','Amazon price','Referral','FBA fee','Profit / unit','Margin %','ROI %','Sells / mo','Sellers','Amazon sells','Our share / mo','Profit / mo','Rank'].map(q).join(',')];
  for(const r of pcShown(rows)) L.push([r.list||'',r.brand||'',r.name,r.section,r.upc,r.asin||'',r.title||'',r.casePack||'',r.pack>1?r.pack:'',f(r.unitCost),f(r.cost),f(r.price),f(r.referral),f(r.fba),r.p?f(r.p.profit):'',r.p?Math.round(r.p.margin*100):'',r.p?Math.round(r.p.roi*100):'',r.perMo==null?'':Math.round(r.perMo),r.sellers==null?'':r.sellers,r.found?(r.amazonSelling?'yes':'no'):'',r.ourMo==null?'':Math.round(r.ourMo),r.p&&r.p.profitMo!=null?f(r.p.profitMo):'',r.rank||''].map(q).join(','));
  const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob(['﻿'+L.join('\r\n')],{type:'text/csv'})); a.download=(_pcF.list||_pcF.brand||'Price lists')+' - Amazon check.csv'; document.body.appendChild(a); a.click(); a.remove();
}
function bfPoll(){ clearTimeout(_bfPoll); _bfPoll=setTimeout(()=>{ ownerApi('/api/brand-finder').then(d=>{ if(d&&d.ok){ window._bf=d; renderBrands(); if(d.job&&d.job.running) bfPoll(); else toast(d.job&&d.job.error?'Brand Finder stopped: '+d.job.error:'Brand Finder done',!!(d.job&&d.job.error)); } }).catch(()=>bfPoll()); }, 4000); }
function bfStart(recheck){
  const v=id=>(document.getElementById(id)||{}).value;
  const text=v('bfText')||'';
  if(!text.trim()){ toast('Paste the Cosmoprof brand list first',true); return; }
  ownerApi('/api/brand-finder/start',{method:'POST',body:JSON.stringify({text, minSellers:v('bfSellers'), minPerDay:v('bfPerDay'), perBrand:v('bfPer'), maxAmazonPct:v('bfAmz'), bbRead:v('bfBb'), recheck:!!recheck})}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Could not start',true); return; }
    toast(d.already?'Already running':'Checking '+d.total+' brand'+(d.total===1?'':'s')+(d.skipped?' ('+d.skipped+' checked this week, kept)':''));
    loadBrands();
  }).catch(e=>toast('Could not start: '+e.message,true));
}
function bfSortBy(c){ _bfSort=_bfSort.col===c?{col:c,dir:-_bfSort.dir}:{col:c,dir:c==='brand'?1:-1}; renderBrands(); }
function bfToggle(k){ if(_bfOpen.has(k)) _bfOpen.delete(k); else _bfOpen.add(k); renderBrands(); }
function renderBrands(){
  const el=document.getElementById('brandsBody'); if(!el) return;
  const d=window._bf||{}, D=d.data||{}, J=d.job||{}, opt=Object.assign({minSellers:3,minPerDay:100,perBrand:30,maxAmazonPct:75,bbRead:10},D.opt||{});
  const ours=new Set(d.ourBrands||[]);
  const keep=document.getElementById('bfText'), txt=keep?keep.value:(D.brands||[]).join('\n');
  const floor=Number(_bfF.minPrice)||0;
  const rows=Object.values(D.results||{}).filter(r=>!D.brands||D.brands.some(b=>b.toLowerCase()===String(r.brand).toLowerCase())).map(r=>bfPriceCut(r,floor,Number(opt.minPerDay)||100));
  const n=v=>v==null?'—':Number(v).toLocaleString(undefined,{maximumFractionDigits:1});
  let h='<div class="box"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline"><b style="font-size:18px">🔎 Brand Finder</b><span class="hint">Cosmoprof brands worth adding. A listing passes when <b>the brand isn\'t selling on it</b>, it has <b>'+opt.minSellers+'+ third-party sellers</b> and <b>Amazon has '+opt.maxAmazonPct+'% or less of the Buy Box</b>; a brand qualifies when its passing listings sell '+opt.minPerDay+'+ a day together</span></div>'
    +'<div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:#f3f8fd;border:1px solid #cfe0f5;font-size:13px;line-height:1.5"><b>1. Get the brand list from Cosmoprof.</b> The app can\'t log in there, so copy it yourself from the Brands page, or let <b>Claude in Chrome</b> do it on your computer (logged in to Cosmoprof): <button class="mini" onclick="copyText(BF_CHROME_PROMPT);toast(\'Copied — paste it into Claude in Chrome\')">📋 Copy the instruction for Claude in Chrome</button></div>'
    +'<div style="margin-top:10px"><b style="font-size:13px">2. Paste the brands here</b> <span class="hint">one per line or comma-separated; counts like “(312)” are fine</span>'
    +'<textarea id="bfText" rows="6" style="width:100%;box-sizing:border-box;margin-top:4px;padding:10px;font-size:14px;border:2px solid #e2e8f0;border-radius:8px" placeholder="Paul Mitchell&#10;Redken&#10;Joico&#10;…">'+esc(txt)+'</textarea></div>'
    +'<div style="display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;margin-top:8px">'
    +'<label style="font-size:12px;font-weight:800;color:#5a6472">3P SELLERS AT LEAST<input id="bfSellers" type="number" min="1" max="20" value="'+opt.minSellers+'" style="display:block;width:90px;margin-top:3px;padding:7px;font-size:15px"></label>'
    +'<label style="font-size:12px;font-weight:800;color:#5a6472" title="Amazon\'s share of the Buy Box over 90 days (Keepa). A listing over this is left out.">AMAZON BUY BOX AT MOST<span style="display:block;margin-top:3px"><input id="bfAmz" type="number" min="0" max="100" value="'+opt.maxAmazonPct+'" style="width:70px;padding:7px;font-size:15px"> %</span></label>'
    +'<label style="font-size:12px;font-weight:800;color:#5a6472">UNITS A DAY AT LEAST<input id="bfPerDay" type="number" min="1" value="'+opt.minPerDay+'" style="display:block;width:100px;margin-top:3px;padding:7px;font-size:15px"></label>'
    +'<label style="font-size:12px;font-weight:800;color:#5a6472">LISTINGS READ PER BRAND<input id="bfPer" type="number" min="10" max="100" value="'+opt.perBrand+'" style="display:block;width:100px;margin-top:3px;padding:7px;font-size:15px"></label>'
    +'<label style="font-size:12px;font-weight:800;color:#5a6472" title="How many of a brand\'s candidate listings get Keepa\'s real 90-day Buy Box % (3 tokens each). The rest use an estimate from Amazon\'s in-stock days, marked ≈. 0 = estimates only.">REAL BUY BOX % READS<input id="bfBb" type="number" min="0" max="30" value="'+opt.bbRead+'" style="display:block;width:90px;margin-top:3px;padding:7px;font-size:15px"></label>'
    +'<button class="action" onclick="bfStart(false)" style="background:#008296"'+(J.running?' disabled':'')+'>3. Check on Amazon →</button>'
    +'<button class="action" onclick="bfStart(true)" style="background:#5a6472"'+(J.running?' disabled':'')+' title="Check every brand again, including ones checked this week">↻ Re-check all</button></div>'
    +'<div class="hint" style="margin-top:6px">Uses Keepa: about '+(10+Number(opt.perBrand||30)+3*Number(opt.bbRead||0))+' tokens a brand (its best-selling listings with '+opt.minSellers+'+ offers, then each one\'s sales and sellers). Brands checked this week are kept. Each brand is searched under several spellings (Cosmoprof\'s “John Paul Mitchell Systems” is “Paul Mitchell” on Amazon); one still not found gets ✎ Amazon name. Units a day = Amazon\'s “bought in past month” ÷ 30, else Keepa\'s sales-rank drops (≈). The real sellers on each brand\'s top 8 listings are read from Amazon: resellers counted exactly, and the brand\'s own store spotted. Retail price = the Buy Box on those 8, else the lowest FBA offer (Keepa); the brand\'s is its open listings\' middle price. “Listings $ and up” recounts each brand without its cheaper listings.</div>';
  if(J.running) h+='<div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:#eef4fb;font-weight:700;color:#0d4450">⏳ '+esc(J.step||'')+' · '+J.done+' of '+J.total+' brands'+(J.tokensLeft!=null?' · '+J.tokensLeft+' Keepa tokens left':'')+'<div class="hint" style="font-weight:600">Keeps going on the server; Keepa waits for tokens when it runs low. Results show as each brand finishes.</div></div>';
  else if(J.error) h+='<div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:#fdecea;color:#c0392b;font-weight:700">Stopped: '+esc(J.error)+'</div>';
  h+='</div>';
  if(rows.length){
    const s=_bfSort, val=(r,c)=>c==='brand'?String(r.brand).toLowerCase():(r[c]??-1);
    rows.sort((a,b)=>(b.qualifies?1:0)-(a.qualifies?1:0)||(val(a,s.col)<val(b,s.col)?-1:val(a,s.col)>val(b,s.col)?1:0)*(s.col==='brand'?s.dir:-s.dir));
    const M=d.marks||{potential:[],removed:[]}, pot=new Set(M.potential), rem=new Set(M.removed), keyOf=r=>String(r.brand).toLowerCase();
    // the filters (not applied to Potential: what the owner picked always shows)
    // Why a brand is hidden (owner 11/17: "its not showing me brands sometimes",
    // REDAVID checked and then nowhere: "0 of 1 brands qualify · showing 0").
    // The filters used to drop a brand without a word, and also hid one Keepa
    // didn't find or whose sellers weren't read, which is the brand that needs
    // its ✎ Amazon name. Now every hidden brand is listed under the table with
    // the filter that hid it, and a name typed in Find a brand shows that brand
    // whatever the other filters say.
    const F=_bfF, hiddenBy=r=>{
      const w=[];
      if(F.show==='qual'&&!r.qualifies) w.push('not qualifying');
      if(F.show==='not'&&r.qualifies) w.push('qualifies');
      if(F.amazon==='no'&&(r.error||r.amazonOn>0)) w.push(r.error?'not read':'Amazon sells');
      if(F.amazon==='yes'&&(r.error||!r.amazonOn)) w.push(r.error?'not read':'Amazon not selling');
      if(F.brand==='no'&&(r.error||r.brandSells!==false)) w.push(r.brandSells===true?'brand sells itself':'brand\'s own selling not read');
      if(F.brand==='yes'&&(r.error||r.brandSells!==true)) w.push(r.brandSells===false?'brand not selling itself':'brand\'s own selling not read');
      if(F.ours==='new'&&ours.has(keyOf(r))) w.push('already selling');
      if(F.ours==='ours'&&!ours.has(keyOf(r))) w.push('a new brand');
      if(F.minDay!==''&&!(Number(r.passPerDay!=null?r.passPerDay:r.openPerDay)>=Number(F.minDay))) w.push(r.found===0?'not found on Amazon':'under '+F.minDay+' a day'+(floor?' at $'+floor+' and up':''));
      return w;
    }, passes=r=>F.q ? keyOf(r).includes(String(F.q).toLowerCase()) : !hiddenBy(r).length;
    const potRows=rows.filter(r=>pot.has(keyOf(r))), remRows=rows.filter(r=>rem.has(keyOf(r)));
    const listRows=rows.filter(r=>!pot.has(keyOf(r))&&!rem.has(keyOf(r))), shown=listRows.filter(passes);
    const q=listRows.filter(r=>r.qualifies), th=(c,t)=>prodTh('<a href="#" onclick="bfSortBy(\''+c+'\');return false" style="color:inherit;text-decoration:none">'+t+(s.col===c?(s.dir<0?' ▼':' ▲'):'')+'</a>');
    const sel=(k,opts)=>'<select onchange="bfFilter(\''+k+'\',this.value)" style="padding:7px 10px;font-size:13px;font-weight:700;border:2px solid #e2e8f0;border-radius:8px">'+opts.map(o=>'<option value="'+o[0]+'"'+(String(F[k])===o[0]?' selected':'')+'>'+o[1]+'</option>').join('')+'</select>';
    const head='<tr>'+prodTh('')+th('brand','BRAND')+th('passPerDay','UNITS/DAY · PASSING')+th('pass','PASSING LISTINGS')+th('passAmazonPct','AMAZON BUY BOX')+th('avgSellers','AVG 3P SELLERS')+th('medianPrice','RETAIL PRICE')+th('passRevenuePerDay','$/DAY · PASSING')+th('brandSells','BRAND SELLS ITSELF')+th('allPerDay','UNITS/DAY · ALL READ')+'</tr>';
    window._bfShown=potRows.concat(shown);
    const rowHtml=(r, where)=>{
      const k=keyOf(r), mine=ours.has(k), b=jsq(r.brand);
      const acts=where==='list'?'<button onclick="bfMark(\''+b+'\',\'potential\',event)" title="Has potential: move to the Potential section" style="cursor:pointer;width:34px;height:34px;border-radius:999px;border:2px solid #1e8449;background:#fff;color:#1e8449;font-weight:900;font-size:16px">✓</button> <button onclick="bfMark(\''+b+'\',\'removed\',event)" title="No potential: remove it (it won\'t be checked again)" style="cursor:pointer;width:34px;height:34px;border-radius:999px;border:2px solid #e2e8f0;background:#fff;color:#c0392b;font-weight:900;font-size:15px">✕</button>'
        :where==='potential'?'<button onclick="bfMark(\''+b+'\',null,event)" title="Take it out of Potential" style="cursor:pointer;width:34px;height:34px;border-radius:999px;border:2px solid #1e8449;background:#1e8449;color:#fff;font-weight:900;font-size:16px">✓</button>'
        :'<button onclick="bfMark(\''+b+'\',null,event)" style="cursor:pointer;padding:6px 12px;border-radius:999px;border:2px solid #e2e8f0;background:#fff;font-weight:800;font-size:12px">↩ Restore</button>';
      if(r.error) return '<tr style="border-top:1px solid #eef2f6">'+prodTd(acts,'center','white-space:nowrap')+prodTd('<b>'+esc(r.brand)+'</b>','left')+'<td colspan="8" style="color:#c0392b;font-size:12px;padding:8px">'+esc(r.error)+'</td></tr>';
      const al=((M.aliases||{})[k]||[]);
      // where Amazon has it, or that it wasn't found under any spelling tried
      const onAmz=r.found===0?'<div style="font-size:11px;color:#b45309;font-weight:700">Not found on Amazon as: '+esc((r.tried||[r.brand]).join(' · '))+'</div>'
        :(r.amazonBrands&&r.amazonBrands.length?'<div class="hint" style="font-size:11px">On Amazon as: '+esc(r.amazonBrands.join(' · '))+'</div>':'');
      const fix='<a href="#" onclick="bfAlias(\''+b+'\',event);return false" style="font-size:11px;color:#008296;font-weight:700">✎ '+(al.length?'Amazon name: '+esc(al.join(', ')):'Amazon name')+'</a>';
      const bs=r.brandSells===true?'<b style="color:#c0392b">YES</b><div style="font-size:11px;color:#5a6472">'+esc((r.brandStores||[]).map(x=>x.name+' · '+x.listings+' listing'+(x.listings===1?'':'s')+(x.buyBox?', Buy Box on '+x.buyBox:'')).join('; ').slice(0,90))+'</div>'
        :r.brandSells===false?'<span style="color:#1e8449;font-weight:800">no</span><div class="hint" style="font-size:11px">'+r.sellersChecked+' listing'+(r.sellersChecked===1?'':'s')+' checked</div>'
        :'<span class="hint">'+(r.sellersError?'not read':'—')+'</span>';
      let x='<tr style="border-top:1px solid #eef2f6;cursor:pointer;background:'+(where==='potential'?'#f3fbf6':r.qualifies?'#f0faf4':'')+'" onclick="bfToggle(\''+jsq(k)+'\')">'
        +prodTd(acts,'center','white-space:nowrap')
        +prodTd('<b>'+esc(r.brand)+'</b>'+(r.qualifies?' <span style="color:#1e8449;font-weight:900;font-size:12px">QUALIFIES</span>':'')+(mine?' <span style="font-size:11px;padding:2px 7px;border-radius:999px;background:#eef2f6;color:#5a6472;font-weight:800">already selling</span>':'')+'<div class="hint" style="font-size:11px">'+(r.found!=null?r.found.toLocaleString()+' listings with '+opt.minSellers+'+ offers on Amazon · '+(r.listings?r.listings.length:r.checked)+' read':'')+'</div>'+onAmz+fix,'left')
        +prodTd('<b style="font-size:16px;color:'+(r.qualifies?'#1e8449':'#1f2733')+'">'+n(r.passPerDay)+'</b>'+(r.estimated?'<div class="hint" style="font-size:11px">'+r.estimated+' from rank drops ≈</div>':'')+(!('pass' in ((r.listings||[])[0]||{pass:1}))?'<div style="font-size:11px;color:#b45309;font-weight:700">checked before the 3 rules: re-check</div>':''))
        +prodTd('<b>'+r.pass+'</b> <span class="hint">of '+r.checked+'</span>'+(r.open>r.pass?'<div class="hint" style="font-size:11px">'+r.open+' with '+opt.minSellers+'+ sellers</div>':'')+(r.noFigure?'<div class="hint" style="font-size:11px">'+r.noFigure+' with no sales seen</div>':''))
        +prodTd(r.passAmazonPct!=null?'<b style="color:'+(r.passAmazonPct<=25?'#1e8449':'#b45309')+'">'+r.passAmazonPct+'%</b><div class="hint" style="font-size:11px">avg on passing'+(r.passEst?' · '+r.passEst+' estimated ≈':'')+'</div>':(r.amazonOn?'<span class="hint">'+r.amazonOn+' of '+r.checked+' have Amazon</span>':'<span style="color:#1e8449;font-weight:800">none</span>'))
        +prodTd(n(r.avgSellers))+prodTd(r.medianPrice?'<b>$'+Number(r.medianPrice).toFixed(2)+'</b>'+(r.minPrice&&r.maxPrice&&r.maxPrice>r.minPrice?'<div class="hint" style="font-size:11px">$'+Math.round(r.minPrice)+'–$'+Math.round(r.maxPrice)+'</div>':'')+(r.cheapOut?'<div class="hint" style="font-size:11px">'+r.cheapOut+' under $'+floor+' left out</div>':''):'<span class="hint">'+(r.cheapOut?'all '+r.cheapOut+' under $'+floor:'medianPrice' in r?'—':'re-check')+'</span>')+prodTd(r.passRevenuePerDay?'$'+Number(r.passRevenuePerDay).toLocaleString():'—')
        +prodTd(bs)+prodTd(n(r.allPerDay))+'</tr>';
      if(_bfOpen.has(k)) x+=bfListings(r);
      return x;
    };
    if(potRows.length) h+='<div class="box" style="overflow-x:auto;border:2px solid #1e8449"><b style="font-size:16px;color:#1e8449">⭐ Potential · '+potRows.length+' brand'+(potRows.length===1?'':'s')+'</b><span class="hint"> — the ones you ticked. Tap ✓ again to put one back in the list.</span>'
      +'<table style="width:100%;border-collapse:collapse;margin-top:8px;box-shadow:none;border-radius:0">'+head+potRows.map(r=>rowHtml(r,'potential')).join('')+'</table></div>';
    h+='<div class="box" style="overflow-x:auto"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline"><b style="font-size:16px">'+q.length+' of '+listRows.length+' brands qualify'+(shown.length<listRows.length?' · showing '+shown.length:'')+'</b><span class="hint">✓ = has potential (moves it up) · ✕ = no potential (removes it) · tap a brand for its listings</span></div>'
      +'<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px"><button class="action" onclick="bfExportCsv()" style="background:#008296;padding:8px 14px;font-size:13px">⬇ Export passing listings (CSV)</button><button class="action" onclick="bfCopyAsins()" style="background:#5a6472;padding:8px 14px;font-size:13px">📋 Copy their ASINs</button><span class="hint">Every passing listing of the brands shown (Potential included): ASIN, units a month, 3P sellers, Amazon Buy Box %, price, brand selling.</span></div>'
      +'<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">'
      +sel('show',[['all','All brands'],['qual','Qualifying only'],['not','Not qualifying']])
      +sel('amazon',[['any','Amazon sells: any'],['no','Amazon not selling'],['yes','Amazon sells on some']])
      +sel('brand',[['any','Brand sells itself: any'],['no','Brand not selling itself'],['yes','Brand sells itself']])
      +sel('ours',[['any','Ours and new'],['new','New brands only'],['ours','Already selling']])
      +'<label style="font-size:12px;font-weight:800;color:#5a6472;display:flex;align-items:center;gap:6px">AT LEAST <input type="number" min="0" value="'+esc(F.minDay)+'" onchange="bfFilter(\'minDay\',this.value)" placeholder="any" style="width:80px;padding:7px;font-size:13px"> / DAY</label>'
      +'<label style="font-size:12px;font-weight:800;color:#5a6472;display:flex;align-items:center;gap:6px" title="Listings under this price are left out of each brand\'s numbers">LISTINGS $<input type="number" min="0" step="1" value="'+esc(F.minPrice)+'" onchange="bfFilter(\'minPrice\',this.value)" placeholder="any" style="width:80px;padding:7px;font-size:13px"> AND UP</label>'
      +'<input placeholder="Find a brand…" value="'+esc(F.q)+'" oninput="_bfF.q=this.value;clearTimeout(window._bfQ);window._bfQ=setTimeout(()=>bfFilter(\'q\',_bfF.q),300)" style="flex:1;min-width:160px;padding:7px 10px;font-size:13px;border:2px solid #e2e8f0;border-radius:8px">'
      +'</div>'
      +'<table style="width:100%;border-collapse:collapse;margin-top:8px;box-shadow:none;border-radius:0">'+head;
    for(const r of shown){ h+=rowHtml(r,'list');
    }
    const hidden=F.q?[]:listRows.filter(r=>!passes(r));
    if(!shown.length) h+='<tr><td colspan="10" class="hint" style="padding:14px;text-align:center">'+(hidden.length?'Every brand here is hidden by the filters above. They\'re listed below with the reason.':'No brands match these filters.')+'</td></tr>';
    h+='</table>';
    if(hidden.length){
      h+='<details'+(shown.length?'':' open')+' style="margin-top:10px"><summary style="cursor:pointer;font-weight:800;color:#b45309">'+hidden.length+' brand'+(hidden.length===1?'':'s')+' hidden by your filters <span class="hint" style="font-weight:600">· <a href="#" onclick="_bfF=Object.assign(_bfF,{show:\'all\',amazon:\'any\',brand:\'any\',ours:\'any\',minDay:\'\'});bfFilter(\'q\',\'\');return false" style="color:#008296">show everything</a></span></summary>'
        +'<table style="width:100%;border-collapse:collapse;margin-top:8px;box-shadow:none;border-radius:0">'+head
        +hidden.map(r=>rowHtml(r,'list')+'<tr><td></td><td colspan="9" style="padding:0 8px 10px;font-size:12px;color:#b45309;font-weight:700">Hidden by: '+esc(hiddenBy(r).join(' · '))+'</td></tr>').join('')
        +'</table></details>';
    }
    h+='</div>';
    if(remRows.length) h+='<details class="box" style="overflow-x:auto"><summary style="cursor:pointer;font-weight:800">✕ Removed · '+remRows.length+' brand'+(remRows.length===1?'':'s')+' with no potential <span class="hint" style="font-weight:600">— not checked again; Restore puts one back</span></summary>'
      +'<table style="width:100%;border-collapse:collapse;margin-top:8px;box-shadow:none;border-radius:0">'+head+remRows.map(r=>rowHtml(r,'removed')).join('')+'</table></details>';
  }
  el.innerHTML=h;
}
// One brand's listings, under its row
function bfListings(r){
  const n=v=>v==null?'—':Number(v).toLocaleString(undefined,{maximumFractionDigits:1});
  const floor=Number(_bfF.minPrice)||0;
  // ASINs to copy (owner 11/12, "need asins here for each listing, copyable"):
  // a tap-to-copy chip per listing, and every ASIN at once, one per line
  // (just the ones at or over the price floor when one is set).
  const okAsin=a=>String(a||'').replace(/[^A-Za-z0-9]/g,'');
  const kept=(r.listings||[]).filter(l=>!(floor>0&&l.price>0&&l.price<floor)).map(l=>okAsin(l.asin)).filter(Boolean);
  const all=(r.listings||[]).map(l=>okAsin(l.asin)).filter(Boolean);
  const btn=(list,label)=>'<button class="mini" onclick="event.stopPropagation();copyText(\''+list.join('\\n')+'\');" style="margin-right:6px">📋 '+label+'</button>';
  const copyBar='<tr><td colspan="9" style="padding:8px 4px 6px;text-align:left">'+btn(all,'Copy all '+all.length+' ASINs')+(floor>0&&kept.length<all.length?btn(kept,'Copy the '+kept.length+' at $'+floor+' and up'):'')+'<span class="hint" style="font-size:11px">one per line · tap an ASIN to copy just that one</span></td></tr>';
  const chip=a=>'<span onclick="event.stopPropagation();copyText(\''+okAsin(a)+'\')" title="Tap to copy" style="display:inline-block;cursor:pointer;font-family:monospace;font-size:12px;font-weight:700;padding:3px 8px;border-radius:6px;background:#eef4fb;color:#1d64c8;border:1px solid #cfe0f5;text-decoration:none;user-select:all">'+esc(okAsin(a))+' 📋</span>';
  return '<tr><td colspan="10" style="padding:0 0 10px 18px;background:#fafcfd"><table style="width:100%;border-collapse:collapse;box-shadow:none;border-radius:0;font-size:12px">'+copyBar+'<tr>'+prodTh('LISTING','left')+prodTh('ASIN')+prodTh('UNITS/DAY')+prodTh('3P SELLERS')+prodTh('AMAZON BUY BOX')+prodTh('BRAND')+prodTh('PRICE')+prodTh('RANK')+prodTh('RESULT','left')+'</tr>'
    +(r.listings||[]).map(l=>{ const cheap=floor>0&&l.price>0&&l.price<floor; const ok=bfPasses(l)&&!cheap, az=l.amazonPct==null?(l.amazonSelling?'<span class="hint">sells · % not read</span>':'—'):l.amazonSrc==='none'?'<span style="color:#1e8449;font-weight:800">0%</span>':'<b style="color:'+(l.amazonPct<=(Number((((window._bf||{}).data||{}).opt||{}).maxAmazonPct)||75)?'#1e8449':'#c0392b')+'">'+l.amazonPct+'%</b>'+(l.amazonSrc==='instock'?' <span class="hint" title="Estimated from how much of the last 90 days Amazon was in stock; Keepa\'s real Buy Box % wasn\'t read for this listing">≈</span>':'');
      return '<tr style="'+(ok?'':'color:#8a97a6')+(cheap?';text-decoration:line-through':'')+'">'+prodTd('<a href="https://www.amazon.com/dp/'+esc(l.asin)+'" target="_blank" style="color:#008296">'+esc(String(l.title||l.asin).slice(0,90))+'</a>','left')
      +prodTd(chip(l.asin),'center','white-space:nowrap')+prodTd(l.perDay>0?n(l.perDay)+(l.est?' <span class="hint" title="From Keepa\'s sales-rank drops: no Amazon badge on this listing">≈</span>':''):'<span class="hint">none seen</span>')+prodTd(l.thirdParty==null?'—':'<b style="color:'+(l.open?'#1e8449':'#c0392b')+'">'+l.thirdParty+'</b>'+(l.sellersRead?'':' <span class="hint" title="Keepa\'s offer count; the real sellers are read on the brand\'s top 8">≈</span>'))+prodTd(az)+prodTd(l.brandSells===true?'<b style="color:#c0392b">sells</b>':l.brandSells===false?'<span style="color:#1e8449">no</span>'+(l.brandSellsRead===false?' <span class="hint" title="Not read on this listing: the brand\'s store wasn\'t on any of its listings that were">≈</span>':''):'<span class="hint">not read</span>')+prodTd(l.price?'$'+Number(l.price).toFixed(2)+(cheap?' <span style="text-decoration:none;font-size:11px">under $'+floor+'</span>':''):'—')+prodTd(l.rank?'#'+Number(l.rank).toLocaleString():'—')+prodTd(!('pass' in l)?'<span class="hint">re-check</span>':l.pass?'<b style="color:#1e8449">✓ passes</b>':'<span style="text-decoration:none">'+esc(l.fails||'')+'</span>','left')+'</tr>'; }).join('')+'</table></td></tr>';
}
function loadToAdd(){
  const btn=document.getElementById('toaddBtn'); if(btn){btn.textContent='Loading...';btn.disabled=true;}
  ownerApi('/api/products-to-add').then(d=>{
    if(btn){btn.textContent='Load';btn.disabled=false;}
    if(d.error){ document.getElementById('toaddBody').innerHTML='<div class="hint" style="color:#c0392b">Error: '+esc(d.error)+'</div>'; return; }
    window._toaddData=d; window._toaddSort={col:'_profitMo',dir:-1};
    ownerApi('/api/products-to-add/hidden').then(h=>{ window._toaddHidden=new Set((h&&h.asins)||[]); renderToAdd(); }).catch(()=>{});
    renderToAdd();
  }).catch(()=>{ if(btn){btn.textContent='Load';btn.disabled=false;} });
}
// ---- selection + export ----
window._toaddSelected = window._toaddSelected || {};
function toaddUpdateCount(){
  const n = Object.keys(window._toaddSelected).filter(k=>window._toaddSelected[k]).length;
  const el = document.getElementById('toaddSelCount');
  if(el) el.textContent = n + ' selected';
}
function toaddToggleOne(asin, on){
  if(on) window._toaddSelected[asin]=true; else delete window._toaddSelected[asin];
  toaddUpdateCount();
}
function toaddToggleAll(on){
  document.querySelectorAll('.toaddChk').forEach(c=>{
    c.checked = on;
    const a = c.getAttribute('data-asin');
    if(on) window._toaddSelected[a]=true; else delete window._toaddSelected[a];
  });
  toaddUpdateCount();
}
function toaddSelectAllShown(){
  const sa=document.getElementById('toaddSelectAll'); if(sa) sa.checked=true;
  toaddToggleAll(true);
}
function toaddClearSel(){
  window._toaddSelected = {};
  const sa=document.getElementById('toaddSelectAll'); if(sa) sa.checked=false;
  document.querySelectorAll('.toaddChk').forEach(c=>c.checked=false);
  toaddUpdateCount();
}
function exportToadd(){
  const sel = Object.keys(window._toaddSelected).filter(k=>window._toaddSelected[k]);
  if(!sel.length){ toast('Select at least one product first', true); return; }
  const all = window._toaddData || [];
  const byAsin = {}; for(const x of all) byAsin[x.asin]=x;

  const esc = v => '"' + String(v==null?'':v).replace(/"/g,'""') + '"';
  let csv = 'Item Name,ASIN,Amazon Link\r\n';
  let n = 0;
  for(const asin of sel){
    const x = byAsin[asin]; if(!x) continue;
    csv += [ esc(x.title||''), esc(asin), esc('https://www.amazon.com/dp/'+asin) ].join(',') + '\r\n';
    n++;
  }
  // BOM so Excel reads UTF-8 correctly
  const blob = new Blob(['\ufeff'+csv], {type:'text/csv;charset=utf-8;'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  const stamp = d.getFullYear()+String(d.getMonth()+1).padStart(2,'0')+String(d.getDate()).padStart(2,'0');
  a.href = url; a.download = 'products-to-add-'+stamp+'.csv';
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast('Exported '+n+' products');
}
// Hide / bring back one ASIN (saved on the server, same on every device).
function toaddHide(asin, hidden){
  const H=window._toaddHidden=window._toaddHidden||new Set();
  if(hidden) H.add(asin); else H.delete(asin);
  renderToAdd();
  ownerApi('/api/products-to-add/hidden',{method:'POST',body:JSON.stringify({asin,hidden})}).then(d=>{
    if(!d||d.ok===false){ toast((d&&d.error)||'Not saved',true); if(hidden) H.delete(asin); else H.add(asin); renderToAdd(); }
  }).catch(()=>{ toast('Not saved — connection problem',true); if(hidden) H.delete(asin); else H.add(asin); renderToAdd(); });
}
function toaddSort(col){
  const s=window._toaddSort;
  if(s.col===col) s.dir=-s.dir; else { s.col=col; s.dir=(col==='rank')?1:-1; }
  renderToAdd();
}
function renderToAdd(){
  let d=window._toaddData||[]; const s=window._toaddSort||{col:'salesRank',dir:1};
  const b=document.getElementById('toaddBody');
  if(!d.length){ b.innerHTML='<div class="hint" style="padding:16px;text-align:center">Click Load. (Refresh Market Data first if empty — this pulls from Keepa.)</div>'; return; }
  const filter=document.getElementById('toaddFilter').value;
  const q=(document.getElementById('toaddSearch').value||'').toLowerCase();
  const minPrice=parseFloat((document.getElementById('toaddMinPrice')||{}).value)||0;
  const minUnits=parseInt((document.getElementById('toaddMinUnits')||{}).value)||0;
  const minProfit=parseFloat((document.getElementById('toaddMinProfit')||{}).value)||0;
  const margin=(parseFloat((document.getElementById('marginPct')||{}).value)||15)/100;
  const coverMonths=parseFloat((document.getElementById('coverMonths')||{}).value)||3;
  // Owner's model: the pie = what Amazon leaves for the other sellers each
  // month (SmartScout); we get our share of it (default 25%, one of four
  // sellers), adjustable to see what happens. Amazon's own numbers aren't used.
  const sharePct=(()=>{ const v=parseFloat((document.getElementById('capturePct')||{}).value); return isNaN(v)?25:Math.max(0,Math.min(100,v)); })();
  const share=sharePct/100;
  const defRefPct=parseFloat((document.getElementById('refPct')||{}).value)||15;
  const defFbaFee=parseFloat((document.getElementById('fbaFee')||{}).value);
  d.forEach(x=>{
    // The pie; without SmartScout data for the listing, Keepa's listing total
    // stands in (marked *, it includes Amazon's sales).
    x._pieEst = x.pie==null;
    const u = x.pie!=null ? x.pie : (x.keepaMonthly||0);
    x._units = u;
    const price = x.buyBoxPrice||0;
    // ---- NET DEPOSIT = price − Amazon referral fee − FBA fulfillment fee ----
    const refPct = (x.referralPct!=null ? x.referralPct : defRefPct)/100;
    const fbaFee = (x.pickPackFee!=null ? x.pickPackFee : (isNaN(defFbaFee)?null:defFbaFee));
    x._refFee = price * refPct;
    x._fbaFee = fbaFee;
    x._netDeposit = (price>0 && fbaFee!=null) ? Math.max(0, price - x._refFee - fbaFee) : (price>0 ? Math.max(0, price - x._refFee) : 0);
    x._feesEstimated = (x.referralPct==null) || (x.pickPackFee==null);
    x._netDepositMo = x._netDeposit * u;

    x._profitUnit = price*margin;
    x._capture = share;
    x._capSrc = sharePct+'% of '+(x._pieEst?'listing*':'pie');
    x._unitsReal = u * share;
    x._profitMo = x._profitUnit * x._unitsReal;        // REALISTIC profit (filters/sorts use this)
    x._netDepositMoReal = x._netDeposit * x._unitsReal; // REALISTIC monthly Amazon deposit
    // ---- ORDER QTY: cover N months of realistic demand, minus everything we already have ----
    const have = (x.available||0) + (x.pendingPrep||0) + (x.prepped||0) + (x.transit||0) + (x.fba||0);
    x._have = have;
    x._orderQty = Math.max(0, Math.ceil(x._unitsReal * coverMonths - have));
  });
  // Hazmat can arrive as true/false/null, or be absent entirely if the server
  // build predates the hazmat columns. Normalise once so an ABSENT field is
  // treated as unknown rather than silently failing every comparison.
  const hzOf = x => (x.hazmat===true||x.hazmat==='true') ? true
                  : (x.hazmat===false||x.hazmat==='false') ? false : null;
  const hz=(document.getElementById('toaddHaz')||{}).value||'all';

  // Live counts, so an empty result is explainable instead of just blank.
  let nHaz=0,nOk=0,nUnk=0;
  for(const x of d){ const v=hzOf(x); if(v===true)nHaz++; else if(v===false)nOk++; else nUnk++; }
  const hzSel=document.getElementById('toaddHaz');
  if(hzSel){
    const labels={all:'Hazmat: show all ('+d.length+')','nonhaz':'✅ Non-hazmat only ('+nOk+')','haz':'⚠️ Hazmat only ('+nHaz+')','unknown':'❓ Unknown only ('+nUnk+')','safe':'✅ Non-hazmat + ❓ unknown ('+(nOk+nUnk)+')'};
    for(const o of hzSel.options){ if(labels[o.value]) o.textContent=labels[o.value]; }
  }

  let list=d.filter(x=>{
    if(filter==='notcarried' && x.carried) return false;
    if(filter==='carried' && !x.carried) return false;
    // UNKNOWN is never folded into "safe" — it gets its own bucket.
    const v=hzOf(x);
    if(hz==='nonhaz'  && v!==false) return false;
    if(hz==='haz'     && v!==true)  return false;
    if(hz==='unknown' && v!==null)  return false;
    if(hz==='safe'    && v===true)  return false;
    if(q && !(x.title||'').toLowerCase().includes(q) && !(x.asin||'').toLowerCase().includes(q) && !(x.brand||'').toLowerCase().includes(q)) return false;
    if(minPrice>0 && !(x.buyBoxPrice && x.buyBoxPrice>=minPrice)) return false;
    if(minUnits>0 && (x._units||0)<minUnits) return false;
    if(minProfit>0 && (x._profitMo||0)<minProfit) return false;
    return true;
  });
  const HID=window._toaddHidden||new Set();
  list.sort((a,b2)=>{
    const ha=HID.has(a.asin)?1:0, hb=HID.has(b2.asin)?1:0; if(ha!==hb) return ha-hb;   // hidden ones sink to the bottom
    if(s.col==='title'){ const av=(a.title||'').toLowerCase(),bv=(b2.title||'').toLowerCase(); return av<bv?s.dir:av>bv?-s.dir:0; }
    let av=a[s.col], bv=b2[s.col];
    av=(av==null)?(s.dir>0?1e12:-1):av; bv=(bv==null)?(s.dir>0?1e12:-1):bv;
    return (av-bv)*s.dir;
  });
  const arrow=c=>s.col===c?(s.dir<0?' \u25bc':' \u25b2'):'';
  // Top cards = the rows shown, so they follow the filter (owner: switching
  // Not carried / All products didn't change them — they always counted the
  // not-carried rows, which made them unclear). Read left to right:
  // the pie (100%, all sellers) → our share of it → after Amazon's fees → profit.
  const scope=filter==='notcarried'?'not carried':filter==='carried'?'carried':'all shown';
  // Hidden ASINs (crossed out below) are left out of every total.
  const counted=list.filter(x=>!HID.has(x.asin)), nHid=list.length-counted.length;
  const sum=f=>counted.reduce((t,x)=>t+(f(x)||0),0);
  const pieRev=sum(x=>(x._units||0)*(x.buyBoxPrice||0));
  const ourSales=sum(x=>(x._unitsReal||0)*(x.buyBoxPrice||0));
  const nd=sum(x=>x._netDepositMoReal), pp=sum(x=>x._profitMo);
  const card=(n,l,sub,top)=>'<div class="card"'+(top?' style="border-top:3px solid '+top+'"':'')+'><div class="n">'+n+'</div><div class="l">'+l+'</div>'+(sub?'<div style="font-size:10.5px;color:#8a97a6;margin-top:3px">'+sub+'</div>':'')+'</div>';
  const $=v=>'$'+Math.round(v).toLocaleString();
  let h='<div class="cards" style="flex-wrap:wrap">'
    +card(counted.length.toLocaleString(),'Products · '+scope,d.length+' tracked · '+d.filter(x=>x.carried).length+' carried'+(nHid?' · <b>'+nHid+' hidden</b>':''),'#c0392b')
    +card($(pieRev),'Pie / mo · 100%','what all the other sellers sell, after Amazon')
    +card($(ourSales),'Our sales / mo · '+sharePct+'% of pie','our share, before Amazon\'s fees','#b7791f')
    +card($(nd),'Net deposit / mo','our sales − referral & FBA fees','#2563a8')
    +card($(pp),'Our profit / mo','our sales × '+(margin*100).toFixed(0)+'% margin','#1e8449')
    +'</div>';
  h+='<div style="display:flex;gap:10px;align-items:center;margin-bottom:10px;flex-wrap:wrap;padding:10px 12px;background:#eef4fb;border-radius:8px">'+
     '<span style="font-weight:700;font-size:13px;color:#2563a8" id="toaddSelCount">0 selected</span>'+
     '<button onclick="toaddSelectAllShown()" style="padding:7px 13px;font-size:12px;font-weight:700;background:#fff;color:#2563a8;border:1px solid #c9d4e0;border-radius:6px;cursor:pointer">Select all shown ('+list.length+')</button>'+
     '<button onclick="toaddClearSel()" style="padding:7px 13px;font-size:12px;font-weight:700;background:#fff;color:#5a6472;border:1px solid #c9d4e0;border-radius:6px;cursor:pointer">Clear</button>'+
     '<button onclick="exportToadd()" style="padding:8px 16px;font-size:13px;font-weight:800;background:#1e8449;color:#fff;border:none;border-radius:6px;cursor:pointer;margin-left:auto">⬇ Export to Excel</button>'+
     '</div>';
  h+='<div class="hint" style="margin-bottom:8px">Showing '+list.length+' products. <b>Our units / mo</b> = the pie (what Amazon leaves for the other sellers) × <b>'+sharePct+'%</b>, our share. <b>Order Qty</b> = our units × the months you set, minus everything you already have (warehouse + pending prep + prepped + in transit + at FBA). <b>Net Deposit/mo</b> = (price − referral fee − FBA fee) × our units, before your product cost; "est" means Keepa had no fees for that ASIN, so the defaults above were used. <b>Our Profit/mo</b> = price × margin % × our units. Filters and sorting use our units.</div>';
  h+='<table><thead><tr>'+
    '<th style="width:36px;text-align:center"><input type="checkbox" id="toaddSelectAll" onclick="toaddToggleAll(this.checked)" style="width:17px;height:17px;cursor:pointer" title="Select all shown"></th>'+
    // Hide sits up front: at the far right it fell off the screen on an iPad / phone (owner couldn't find it).
    '<th style="width:70px;text-align:center" title="Hide an ASIN: crossed out and left out of the totals. Click again to bring it back.">Hide</th>'+
    '<th style="cursor:pointer" onclick="toaddSort(\'title\')">Product'+arrow('title')+'</th>'+
    '<th style="cursor:pointer" onclick="toaddSort(\'salesRank\')">Sales Rank'+arrow('salesRank')+'</th>'+
    '<th style="cursor:pointer" onclick="toaddSort(\'_units\')" title="What Amazon leaves for the other sellers each month (SmartScout: listing sales minus Amazon\'s share)">Pie / mo'+arrow('_units')+'</th>'+
    '<th style="cursor:pointer" onclick="toaddSort(\'sellerAvg\')" title="What each competitor sells on it now: average of the Smart Scout seller files that actually sell it">Avg seller / mo'+arrow('sellerAvg')+'</th>'+
    '<th style="cursor:pointer" onclick="toaddSort(\'buyBoxPrice\')">Buy Box'+arrow('buyBoxPrice')+'</th>'+
    '<th style="cursor:pointer" onclick="toaddSort(\'sellers\')">Sellers'+arrow('sellers')+'</th>'+
    '<th style="cursor:pointer;background:#c0392b" onclick="toaddSort(\'_orderQty\')">Order Qty'+arrow('_orderQty')+'</th>'+
    '<th style="cursor:pointer;background:#2563a8" onclick="toaddSort(\'_netDepositMoReal\')">Net Deposit/mo'+arrow('_netDepositMoReal')+'</th>'+
    '<th style="cursor:pointer;background:#1e8449" onclick="toaddSort(\'_profitMo\')">Our Profit/mo'+arrow('_profitMo')+'</th>'+
    '<th style="cursor:pointer" onclick="toaddSort(\'hazmat\')">Hazmat</th>'+
    '<th style="cursor:pointer" onclick="toaddSort(\'_have\')">On Hand<div style="font-weight:400;font-size:10px;opacity:.75">avail·pend·prep·transit·FBA</div></th>'+
    '</tr></thead><tbody>';
  // Only 300 rows are drawn, but hidden ones sort last and would fall past the
  // cap, so they'd vanish with no way to bring them back; always draw them.
  const shownRows=counted.slice(0,300).concat(list.filter(x=>HID.has(x.asin)));
  h+=shownRows.map(x=>{
    const link=`<a href="https://www.amazon.com/dp/${x.asin}" target="_blank" style="color:#008296;text-decoration:none;font-weight:600">${esc(x.title||x.asin)}</a><div style="font-family:monospace;font-size:12px;color:#2563a8;font-weight:700">${x.asin}</div>`;
    const rank=x.salesRank!=null?x.salesRank.toLocaleString():'—';
    const units=x.pie!=null?Math.round(x.pie).toLocaleString():(x.keepaMonthly!=null?x.keepaMonthly.toLocaleString()+'*':'—');
    const avgCell=x.sellerAvg!=null?'<b>'+Math.round(x.sellerAvg).toLocaleString()+'</b><div style="font-size:10px;color:#9db0c9">'+esc((x.sellerAbbrs||[]).join(' · '))+'</div>':'<span style="color:#9db0c9">—</span>';
    const bb=x.buyBoxPrice!=null?'$'+x.buyBoxPrice.toFixed(2):'—';
    const sellers=x.sellers!=null?x.sellers:'—';
    // Hazmat. Click to override — your call outranks Amazon's declaration.
    const hzv = (x.hazmat===true||x.hazmat==='true') ? true : ((x.hazmat===false||x.hazmat==='false') ? false : null);
    const hzLabel = hzv===true?'⚠️ HAZMAT':(hzv===false?'✅ OK':'❓');
    const hzBg    = hzv===true?'#fdeceb':(hzv===false?'#eafaf1':'#f4f6f9');
    const hzFg    = hzv===true?'#c0392b':(hzv===false?'#1e8449':'#8a97a6');
    const hazCell = '<span onclick="cycleHazmat(\''+x.asin+'\')" title="'+(x.hazmatSource?'source: '+x.hazmatSource:'not checked yet')+' — click to change" '
      +'style="cursor:pointer;display:inline-block;background:'+hzBg+';color:'+hzFg+';padding:3px 9px;border-radius:10px;font-size:11px;font-weight:800;white-space:nowrap">'+hzLabel+'</span>';

    // Everything already held for this ASIN, in one cell. _have is exactly what
    // _orderQty subtracts, so the two columns can never disagree.
    const _hp=[];
    if(x.available) _hp.push(x.available+' avail');
    if(x.pendingPrep) _hp.push(x.pendingPrep+' pend');
    if(x.prepped) _hp.push(x.prepped+' prep');
    if(x.transit) _hp.push(x.transit+' transit');
    if(x.fba) _hp.push(x.fba+' FBA');
    const haveCell = x._have
      ? '<b>'+x._have.toLocaleString()+'</b><div style="font-size:10px;color:#9db0c9">'+_hp.join(' · ')+'</div>'
      : (x.carried
          ? '<b style="color:#c0392b">0</b><div style="font-size:10px;color:#9db0c9">carried, none held</div>'
          : '<span style="color:#9db0c9">\u2014</span><div style="font-size:10px;color:#c0392b;font-weight:700">not carried</div>');
    const status=x.carried?'<span style="background:#eafaf1;color:#1e8449;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:700">CARRIED</span>':'<span style="background:#fdeceb;color:#c0392b;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:700">ADD</span>';
    const orderCell = x._orderQty>0
      ? `<span style="font-weight:800;color:#c0392b;font-size:17px">${x._orderQty.toLocaleString()}</span><div style="font-size:10px;color:#9db0c9">${coverMonths}mo cover${x._have>0?' · have '+x._have:''}</div>`
      : (x._unitsReal>0 ? '<span style="color:#1e8449;font-weight:700">✓ stocked</span>' : '<span style="color:#9db0c9">—</span>');
    const netCell = x._netDepositMoReal>0
      ? `<span style="font-weight:800;color:#2563a8;font-size:16px">$${Math.round(x._netDepositMoReal).toLocaleString()}</span><div style="font-size:10px;color:#9db0c9">$${x._netDeposit.toFixed(2)}/unit × ~${Math.round(x._unitsReal)} u${x._feesEstimated?' <span style="color:#b7791f">est</span>':''}</div>`
      : '<span style="color:#9db0c9">—</span>';
    const realCell = x._profitMo>0
      ? `<span style="font-weight:800;color:#1e8449;font-size:16px">$${Math.round(x._profitMo).toLocaleString()}</span><div style="font-size:10px;color:#b7791f;font-weight:700">~${Math.round(x._unitsReal)} u/mo · ${esc(x._capSrc||(Math.round(x._capture*100)+'% capture'))}</div>`
      : '<span style="color:#9db0c9">—</span>';
    const checked = (window._toaddSelected && window._toaddSelected[x.asin]) ? 'checked' : '';
    const isHid=HID.has(x.asin);
    const hideCell=`<td style="text-align:center"><button onclick="toaddHide('${x.asin}',${!isHid})" title="${isHid?'Bring it back into the totals':'Hide: cross it out and leave it out of the totals'}" style="padding:4px 9px;font-size:12px;font-weight:800;border-radius:6px;cursor:pointer;border:1px solid ${isHid?'#1e8449':'#c9d4e0'};background:${isHid?'#eafaf1':'#fff'};color:${isHid?'#1e8449':'#8a97a6'}">${isHid?'↺ Show':'✕'}</button></td>`;
    return `<tr${isHid?' style="text-decoration:line-through;opacity:.45;background:#f4f6f9"':''}><td style="text-align:center"><input type="checkbox" class="toaddChk" data-asin="${x.asin}" ${checked} onclick="toaddToggleOne('${x.asin}',this.checked)" style="width:17px;height:17px;cursor:pointer"></td>${hideCell}<td style="max-width:300px">${link}</td><td class="onhand-num">${rank}</td><td style="text-align:center">${units}</td><td style="text-align:center">${avgCell}</td><td>${bb}</td><td>${sellers}</td><td>${orderCell}</td><td>${netCell}</td><td>${realCell}</td><td>${hazCell}</td><td>${haveCell}</td></tr>`;
  }).join('');
  h+='</tbody></table>';
  if(!list.length){
    h+='<div class="box" style="border:2px solid #b7791f;background:#fffdf7">'
      +'<b style="color:#b7791f">Nothing matches the current filters.</b>'
      +'<div class="hint">Hazmat buckets in the full list: <b>'+nHaz+'</b> hazmat · <b>'+nOk+'</b> non-hazmat · <b>'+nUnk+'</b> unknown.'
      +((nHaz===0&&nOk===0)?' <b style="color:#c0392b">No product carries a hazmat flag at all</b> — if you have been tagging them, the flags are not saving. Check that the newest server.js is deployed.':'')
      +((filter==='notcarried'&&(nHaz+nOk)>0&&(hz==='nonhaz'||hz==='haz'))?' <b style="color:#c0392b">Every flagged product is one you already carry</b>, so combining <i>Not carried</i> with a hazmat-only filter can never match. Switch to <b>✅ Non-hazmat + ❓ unknown</b>, or tag some not-carried ASINs first.':'')
      +' Other filters may also be excluding rows: min price, min units, min profit, search box, and the carried filter.</div></div>';
  }
  if(list.length>300) h+='<div class="hint">Showing top 300 of '+list.length+'. Use search/filter to narrow.</div>';
  h+='<div class="hint" style="margin-top:6px"><b>Pie / mo</b> = what Amazon leaves for the other sellers each month (Smart Scout). <b>Avg seller / mo</b> = what each competitor sells on it now (Smart Scout seller files; only sellers that sell it). <b>Our units</b> = pie × <b>'+sharePct+'%</b> (Our share of the pie, above). * = no Smart Scout data for that listing: Keepa\'s listing total, which includes Amazon.</div>';
  b.innerHTML=h;
  toaddUpdateCount();
}

// ==================== PRODUCTS TO ADD END ====================
