// Suggested Orders (Cosmoprof), Smart Scout Orders, the Smart Scout screen and its uploads, Item Locations, and the order sheet / CSV (Admin → Planning).
//
// Moved out of index.html as it was (owner 12/19: "continue extracting … move
// screen-specific rendering out of the giant index.html into separate
// files"), so the floor's devices no longer load the owner's screens. Loaded
// the first time one of its screens is opened: index.html `needScreen('orders')`
// (see showSubTab). A plain script, not a module: its functions are globals
// like before, because the page's buttons call them by name, and it uses
// index.html's helpers (ownerApi, esc, toast, sortTh, amzLinkSized, ...).
// Owner screens only; the routes behind them check ownerAuth.
// ---- SUGGESTED ORDERS (COSMOPROF) ----
// Per bottle: daily demand = sum over every listing it's sold in (a duo uses
// one of each bottle). Bottles we have = warehouse on hand + at Amazon + on
// the way (each duo counted as its bottles). Order enough to cover the whole
// lead time (Cosmoprof delivery + prep + Amazon check-in) plus the target.
// mode 'ss' = Admin → Smart Scout Orders: same screen, demand from the
// SmartScout pie (ssDemand) instead of our sales / Keepa.
function renderOrders(boxId, mode){
  const st=planSet(), d=_plan, box=document.getElementById(boxId||'ordersBody'), isSS=mode==='ss';
  const lead=st.cosmoDays+st.prepDays+st.amazonDays, horizon=lead+st.target;
  const b={}; d.bottles.forEach(x=>b[x.asin]=Object.assign({},x,{perDay:0, atAmz:0, way:0, via:[], lines:[], profit:null, price:null, sel:{}}));
  // Smart Scout Orders: a column per seller file (US, Hyp, SD, SB…) with
  // what each sells of the bottle per month, singles and duos counted as bottles.
  const selCols=isSS?(d.ssSellers||[]):[];
  // Profit per bottle, from its own (single) listing: Amazon price − referral
  // fee − FBA fee − our cost. Bottles only sold inside duos have no single
  // price, so they show "—" and aren't hidden by the profit filter.
  for(const l of d.listings){
    const t=b[l.asin]; if(!t || l.isDuo || l.price==null) continue;
    t.price=l.price;
    if(t.unitCost!=null){
      const ref=l.referralPct!=null ? l.price*l.referralPct/100 : l.price*0.15;
      t.profit=l.price-ref-(l.pickPackFee||0)-t.unitCost;
      t.profitEst=l.referralPct==null||l.pickPackFee==null;
    }
  }
  // Buying is where over-estimating costs money, so orders plan on only
  // planPct of expected sales (default 80%).
  const pf=Math.min(100,Math.max(1,Number(st.planPct)||100))/100;
  for(const l of d.listings){
    const dm=isSS?ssDemand(l,st):planDemand(l, st.basis), perDay=dm.perDay*pf;
    for(const c of l.components){
      const t=b[c.asin]; if(!t) continue;
      t.perDay+=perDay*c.per; t.atAmz+=l.atAmazon*c.per; t.way+=l.onTheWay*c.per;
      for(const a in (l.ssSellers||{})) if(l.ssSellers[a]!=null) t.sel[a]=(t.sel[a]||0)+l.ssSellers[a]*c.per;
      if(isSS && l.ourSold!=null) t.pace=(t.pace||0)+l.ourSold/(l.ourDays||30)*c.per;
      if(isSS){ const rb=recBlend(l); if(rb.monthly!=null){ t.recPerDay=(t.recPerDay||0)+rb.monthly/30*pf*c.per; (t.recLines=t.recLines||[]).push({l, rb, per:c.per}); } }
      if(perDay>0) t.via.push((l.isDuo?'duo ':'single ')+Math.round(perDay*30*c.per)+'/mo ('+planSrcNote(l,dm)+')');
      // One sub-row per listing the bottle is sold in (its single, each duo).
      if(perDay>0 || l.atAmazon || l.onTheWay) t.lines.push({l, dm, perDay, per:c.per});
    }
  }
  const rows=Object.values(b).map(x=>{
    const have=x.onhand+x.atAmz+x.way;
    const cover=x.perDay>0?have/x.perDay:null;
    let qty=x.perDay>0?Math.max(0,Math.ceil(x.perDay*horizon-have)):0;
    if(qty && st.packOf>1) qty=Math.ceil(qty/st.packOf)*st.packOf;
    const lasts=x.perDay>0?(have+qty)/x.perDay:null;
    let recQty=null;
    if(isSS && x.recPerDay!=null){ recQty=Math.max(0,Math.ceil(x.recPerDay*horizon-have)); if(recQty && st.packOf>1) recQty=Math.ceil(recQty/st.packOf)*st.packOf; }
    return Object.assign(x,{have,cover,qty,lasts,recQty,cost:x.unitCost!=null?qty*x.unitCost:null});
  }).filter(x=>x.perDay>0||x.have>0);
  // Filters: hide cheap or unprofitable bottles. Hidden rows leave the total
  // and the download too.
  const minCost=Number(st.minUnitCost)||0, minProfit=st.minProfit===''||st.minProfit==null?null:Number(st.minProfit);
  const hiddenBy=r=> (minCost>0 && r.unitCost!=null && r.unitCost<minCost) ? 'cost'
                   : (minProfit!=null && r.profit!=null && r.profit<minProfit) ? 'profit' : null;
  const hidden=rows.filter(r=>r.perDay>0 && hiddenBy(r)); 
  const shown=rows.filter(r=>!hiddenBy(r));
  // Sort by any column; nulls always last.
  const SORTS={ name:r=>String(r.name||'').toLowerCase(), sold:r=>r.perDay,
                ...Object.fromEntries(selCols.map(c=>['sel_'+c.abbr, r=>r.sel[c.abbr]??null])), wh:r=>r.onhand, amz:r=>r.atAmz, way:r=>r.way, tot:r=>r.onhand+r.atAmz+r.way, cover:r=>r.cover,
                qty:r=>r.qty, rec:r=>r.recQty, lasts:r=>r.lasts, unit:r=>r.unitCost, profit:r=>r.profit, cost:r=>r.cost };
  const key=SORTS[st.ordSort]?st.ordSort:'cover', dir=st.ordDir===-1?-1:1, get=SORTS[key];
  shown.sort((a,c)=>{ const x=get(a), y=get(c); if(x==null&&y==null) return 0; if(x==null) return 1; if(y==null) return -1; return (x<y?-1:x>y?1:0)*dir; });
  const rowsAll=rows; 
  window._orderRows=shown.filter(r=>r.qty>0||(isSS&&r.recQty>0));
  window._orderCtx={st, lead, horizon, pf, selCols, isSS};
  const total=shown.reduce((n,r)=>n+(r.cost||0),0), units=shown.reduce((n,r)=>n+r.qty,0), noCost=shown.filter(r=>r.qty>0&&r.cost==null).length;
  const byListing=st.ordView==='listing';
  const td='padding:6px 8px;border-top:1px solid #eef2f6;text-align:right';
  const money=v=>v==null?'—':'$'+v.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
  let h='<div class="box"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center"><div><b style="font-size:16px">'+(isSS?'🥧 Smart Scout Suggested Orders':'🧾 Suggested Orders (CosmoProf)')+'</b>'
    +'<div class="hint">What to buy so every bottle lasts through the '+lead+'-day lead time plus '+st.target+' days. <b>'+units.toLocaleString()+'</b> bottles · <b>'+money(total)+'</b>'+(noCost?' (+'+noCost+' without a cost)':'')+'</div></div>'
    +(units?'<span style="display:inline-flex;gap:8px;flex-wrap:wrap"><button class="action" onclick="orderReport()" style="background:#6d3fc0" title="A page to present: summary, charts and every line, with quantities you can change. Save it as a PDF from there.">📊 Order report (PDF)</button><button class="action" onclick="ordersCsv()" style="background:#0d4450" title="For Excel or Google Sheets: every number, plus formulas for the days a quantity covers">⬇ Download order list</button></span>':'')+'</div>'
    +'<div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:8px;align-items:center">'+(isSS?ssTargetPicker(st):planBasisPicker(st))+planNum('planPct','Plan on % of expected sales',st)+planNum('target','Target days',st)+planNum('cosmoDays','Cosmoprof delivery days',st)+planNum('prepDays','Prep days',st)+planNum('amazonDays','Amazon check-in days'+(_plan&&_plan.checkIn&&_plan.checkIn.typical!=null?(st.amazonDaysManual?' (yours: '+Math.round(_plan.checkIn.typical)+')':' (your real typical)'):''),st)+planNum('packOf','Round up to',st)+'</div>'
    +'<div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:8px;align-items:center;background:#f7f9fb;border-radius:8px;padding:8px 10px"><b class="hint" style="color:#0d4450">FILTER</b>'
      +'<label class="hint">Hide unit cost under $<input type="number" min="0" step="0.5" value="'+(st.minUnitCost||'')+'" placeholder="0" onchange="planSave(\'minUnitCost\',Math.max(0,parseFloat(this.value)||0))" style="width:70px;padding:6px"></label>'
      +'<label class="hint">Hide profit / bottle under $<input type="number" step="0.5" value="'+(st.minProfit===''||st.minProfit==null?'':st.minProfit)+'" placeholder="off" onchange="planSave(\'minProfit\',this.value===\'\'?\'\':parseFloat(this.value))" style="width:70px;padding:6px"></label>'
      +(hidden.length?'<span class="hint" style="color:#b7791f"><b>'+hidden.length+'</b> hidden by filters</span>':'')
    +'</div>'
    +'<div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:8px;align-items:center"><span class="hint" style="font-weight:700">VIEW</span>'
      +'<span style="display:inline-flex;border:1px solid #cfd8e3;border-radius:8px;overflow:hidden">'
        +['bottle','listing'].map(v=>'<button onclick="planSave(\'ordView\',\''+v+'\')" style="border:0;padding:6px 12px;cursor:pointer;font-weight:700;'+((byListing?'listing':'bottle')===v?'background:#0d4450;color:#fff':'background:#fff;color:#0d4450')+'">'+(v==='bottle'?'By bottle (to order)':'By listing (singles + duos)')+'</button>').join('')
      +'</span>'
      +(!byListing?'<label class="hint"><input type="checkbox" '+(st.showLines!==false?'checked':'')+' onchange="planSave(\'showLines\',this.checked)"> Show each listing under its bottle</label>':'')
      +(isSS?'<span style="background:#fff6bf;border:1px solid #d4a500;border-radius:8px;padding:5px 10px;font-size:13px">⭐ <b class="ssPickCount">'+ssPicks.size+'</b> selected for On Hand <button onclick="ssPickClear()" style="margin-left:6px;background:none;border:1px solid #c0392b;color:#c0392b;border-radius:6px;padding:2px 8px;cursor:pointer">Clear all</button></span>':'')
    +'</div>'
    +'<div class="hint" style="margin-top:6px">'+esc(planAsOf(d))+'</div></div>';
  if(isSS){
    const F=d.forecast||{}, W=F.weights||{};
    const since=F.since?new Date(F.since).toLocaleDateString('en-US',{month:'short',day:'numeric'}):'today';
    h+='<div class="box" style="background:#f7f2fd;border:1px solid #d9c7f3;font-size:13px"><b style="color:#5b2d9e">Rec. Order</b> blends '
      +REC_KEYS.map(k=>esc(REC_LABELS[k])+' <b>'+Math.round((W[k]||0)*100)+'%</b>'+(F.stats&&F.stats[k]&&F.stats[k].n?' <span class="hint">('+F.stats[k].n+' checks, off by '+Math.round(F.stats[k].err*100)+'%)</span>':'')).join(' · ')
      +'<div class="hint" style="margin-top:4px">'+(F.learned?'Weights learned from how close each signal came to what you actually sold 30 days later.':'Starting weights — the app logs every signal daily (since '+esc(since)+') and, once it can compare them with what you really sold 30 days later, shifts weight to whichever is most accurate.')
      +' Then: blended sales × '+Math.round(pf*100)+'% × ('+lead+' lead + '+st.target+' target days) − what you have. Click any Rec. Order number for its breakdown.</div></div>';
  }
  if(byListing){ box.innerHTML=h+ordersByListing(d, st, isSS, selCols, pf, lead, horizon); return; }
  h+='<div class="box" style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13px;min-width:'+(900+selCols.length*60)+'px"><tr style="font-size:11px;color:#5a6472;text-transform:uppercase">'
    +[['name','Bottle',0],['sold','Sells / mo',1]].concat(selCols.map(c=>['sel_'+c.abbr,c.abbr,1,(c.isUs?'You — your real sales, last 30 days (Amazon orders, not SmartScout)':c.name+' — sells / mo (SmartScout, estimated 30 days)')]),(isSS
      // Smart Scout: On hand, Order, Rec. Order side by side (owner's layout).
      ? [['wh','On hand',1,'Bottles in the warehouse. Tick a row to list it under On Hand → ⭐ Smart Scout selections'],['qty','Order',1,'Order for the share picked in "Plan on" (fair share by default)'],['rec','Rec. Order',1,'Recommended order: a blend of your sales, SmartScout, Keepa and fair share, weighted by how accurate each has been. Click a number for the breakdown.'],['amz','At Amazon',1],['way','On the way',1],['tot','Total',1,'Everything you have of it: on hand + on the way + at Amazon (owner 11/5: to see where you\'re lacking)'],['cover','Days covered',1]]
      : [['wh','Warehouse',1],['amz','At Amazon',1],['way','On the way',1],['tot','Total',1,'Everything you have of it: on hand + on the way + at Amazon (owner 11/5: to see where you\'re lacking)'],['cover','Days covered',1],['qty','Order',1]]
    ).concat([['lasts','Lasts',1],['unit','Unit cost',1],['profit','Profit / bottle',1],['cost','Cost',1]]))
      .map(([k,t,right,tip])=>'<td onclick="ordersSort(\''+k+'\')" title="'+esc(tip||'Sort')+'" style="padding:6px 8px;cursor:pointer;user-select:none;vertical-align:bottom;line-height:1.25;'+(right?'text-align:right;':'')+(isSS&&k==='wh'?'background:#ffe066;color:#0d4450;font-weight:900;':'')+(k==='rec'?'background:#efe7fb;color:#5b2d9e;font-weight:900;':'')+(key===k?'color:#0d4450;font-weight:900':t==='US'?'color:#008296;font-weight:800':'')+'">'+esc(t)+(key===k?(dir===1?' ▲':' ▼'):'')+(k==='unit'?'<div style="font-size:9px;text-transform:none;font-weight:700;color:#b7791f">non-sale price</div>':'')+(k==='rec'?'<div style="font-size:9px;text-transform:none;font-weight:700;color:#7a4fb5">learns over time</div>':'')+'</td>').join('')+'</tr>'
    +shown.filter(r=>r.perDay>0).map(r=>{
      const cc=r.cover==null?'#8a97a6':r.cover<lead?'#c0392b':r.cover<horizon?'#b7791f':'#1e8449';
      const showLines=st.showLines!==false && r.lines.length;
      return '<tr><td style="padding:6px 8px;border-top:1px solid #eef2f6;min-width:260px"><b>'+amzLinkSized(r.asin, r.name)+'</b><div class="hint">'+(r.cosmo.length?'Cosmo # '+r.cosmo.map(esc).join(', '):'<span style="color:#c0392b">no Cosmo # linked</span>')+' · '+asinChip(r.asin)+(!showLines&&r.via.length?' · '+esc(r.via.join(', ')):'')+'</div></td>'
        +'<td style="'+td+'">'+(r.perDay?Math.round(r.perDay*30).toLocaleString():'—')+'</td>'
        +(()=>{ const top=Math.max(0,...selCols.map(c=>r.sel[c.abbr]||0));
            return selCols.map(c=>{ const v=r.sel[c.abbr];
              return '<td style="'+td+';'+(c.isUs?'color:#008296;background:#f0f8f8;':'')+(v&&v===top?'font-weight:800':'')+'" title="'+esc(c.name)+'">'+(v==null?'<span class="hint">—</span>':Math.round(v).toLocaleString())+'</td>'; }).join(''); })()
        +(()=>{
          const oh=isSS?ssPickCell(r.asin,'<b style="font-size:14px">'+r.onhand+'</b>'+(r.free!=null&&r.free<r.onhand?'<span class="hint" style="font-size:11px"> ('+r.free+' free)</span>':''),td):'<td style="'+td+'">'+r.onhand+'</td>';
          const amzWay='<td style="'+td+'">'+r.atAmz+'</td><td style="'+td+';color:#2563a8">'+r.way+'</td><td style="'+td+';font-weight:900;color:#0d4450;background:#e8f4f6" title="On hand + on the way + at Amazon">'+(r.onhand+r.atAmz+r.way).toLocaleString()+'</td>';
          const cov='<td style="'+td+';font-weight:800;color:'+cc+'">'+fmtDays(r.cover)
            +(isSS&&st.ssMode!=='current'?'<div class="hint" style="font-weight:400" title="At the rate you actually sell it now">at your pace: '+(r.pace>0?fmtDays(r.have/r.pace):'no sales')+'</div>':'')+'</td>';
          const ord='<td style="'+td+';font-weight:900;font-size:15px;color:'+(r.qty?'#008296':'#8a97a6')+'">'+(r.qty||'—')+'</td>';
          const rec=isSS?'<td style="'+td+';background:#f7f2fd;font-weight:900;font-size:15px;color:'+(r.recQty?'#5b2d9e':'#8a97a6')+';cursor:pointer" onclick="recBreakdown(\''+esc(r.asin)+'\')" title="Why this number — click">'+(r.recQty==null?'—':r.recQty||'0')+'</td>':'';
          return isSS ? oh+ord+rec+amzWay+cov : oh+amzWay+cov+ord;
        })()
        +'<td style="'+td+'" title="How long what you have plus this order lasts at this rate">'+(r.lasts==null?'—':r.lasts>=60?(r.lasts/30).toFixed(1)+' mo':Math.round(r.lasts)+'d')+'</td><td style="'+td+'">'+money(r.unitCost)+'</td>'
        +'<td style="'+td+';font-weight:700;color:'+(r.profit==null?'#8a97a6':r.profit<0?'#c0392b':r.profit<3?'#b7791f':'#1e8449')+'" title="'+(r.price!=null?'Amazon price $'+r.price.toFixed(2)+(r.profitEst?' · fees estimated (15% referral)':''):'Sold only in duos — no single price')+'">'+(r.profit==null?'—':money(r.profit))+'</td>'
        +'<td style="'+td+'">'+(r.qty?money(r.cost):'')+'</td></tr>'
        +(showLines?ordersLineRows(r, isSS, st, selCols):'');
    }).join('')+'</table>';
  if(hidden.length) h+='<details style="margin-top:8px"><summary class="hint" style="cursor:pointer;color:#b7791f">Hidden by filters ('+hidden.length+')</summary><div class="hint" style="margin-top:4px">'
    +hidden.map(r=>esc(String(r.name||r.asin))+' ('+money(r.unitCost)+(r.profit!=null?', profit '+money(r.profit):'')+(r.qty?', would order '+r.qty:'')+')').join(' · ')+'</div></details>';
  const idle=rowsAll.filter(r=>!(r.perDay>0));
  if(idle.length) h+='<details style="margin-top:8px"><summary class="hint" style="cursor:pointer">No sales data yet ('+idle.length+') — nothing to order from</summary><div class="hint" style="margin-top:4px">'
    +idle.map(r=>esc(String(r.name||r.asin))+' ('+r.onhand+' in warehouse)').join(' · ')+'</div></details>';
  h+='</div>';
  h+='<div class="box hint"><b>How this is calculated.</b><br>'
    +(isSS?'• <b>Smart Scout demand</b> per listing = the pie Amazon leaves (SmartScout monthly units × (1 − Amazon\'s Buy Box share)) × the share you picked above. <b>Fair share</b> (default) = pie ÷ the third-party FBA sellers — what you can sell once you win your piece; "at your pace" under Days covered shows how long the stock lasts at what you sell now. <b>Your current share</b> = your own sales; where you sold none it plans on half a fair share. Amazon\'s share is capped by the sellers\' own Buy Box %: Amazon can\'t hold more than they leave. Listings SmartScout doesn\'t cover fall back to your sales / Keepa. Upload fresh files in Admin → Smart Scout.<br>'
      +(selCols.length?'• <b>'+selCols.map(c=>esc(c.abbr)).join(', ')+'</b> = what each seller sells of the bottle per month (listing sales × their Buy Box %, singles and duos counted as bottles; '+selCols.map(c=>esc(c.abbr)+' = '+esc(c.name)).join(', ')+'). The biggest seller on each row is bold; "—" = that seller\'s file doesn\'t list it.<br>':'• Upload the sellers\' "Offers" files in Admin → Smart Scout to compare what each seller sells here.<br>'):'')
    +'• <b>Sells / mo</b> per bottle = its sales as a single plus its sales inside every duo (a duo uses one of each bottle). Source: your own sales over the last '+d.asOf.salesDays+' days per listing (Admin → Velocity). Where you had none, Keepa\'s monthly sales for the whole listing × <b>your share</b>: measured from your sales when possible; otherwise <b>your own Buy Box %</b> over the last 90 days (Keepa, matched to your seller id); if you won none, the Buy Box Amazon doesn\'t win split between the third-party sellers who won it, you included (e.g. Amazon 95%, 3 others + you → ~1.25%). The small print under each bottle shows the share used.<br>'
    +'• Orders plan on <b>'+(Math.round(pf*100))+'%</b> of those expected sales, to stay conservative — change it above.<br>'
    +'• <b>Bottles you have</b> = warehouse on hand (including prepped and on work orders) + at Amazon + on the way to Amazon, counting each duo as its bottles. Your own "transit" count isn\'t added again — it\'s the same bottles as Amazon\'s "on the way".<br>'
    +'• <b>Days covered</b> = bottles you have ÷ daily sales. Red = runs out before a new order could reach Amazon ('+lead+' days); amber = before '+horizon+' days.<br>'
    +'• <b>Order</b> = daily sales × ('+st.cosmoDays+' Cosmoprof + '+st.prepDays+' prep + '+st.amazonDays+' Amazon check-in + '+st.target+' target days) − bottles you have'+(st.packOf>1?', rounded up to '+st.packOf:'')+'.<br>'
    +(isSS?'• <b style="background:#ffe066;padding:0 4px">On hand</b> = bottles in your warehouse ("free" = not already on a work order or prepped); on a duo line, how many duos you can build. Tick a row to list it under <b>On Hand → ⭐ Smart Scout selections</b>, where you can prep it; clear them all here or there.<br>':'')
    +'• <b>Lasts</b> = how long what you have plus this order lasts at that rate.<br>'
    +'• <b>Profit / bottle</b> = Amazon price of the single listing (Keepa Buy Box) − Amazon referral fee − FBA fee − unit cost. Bottles sold only inside duos show "—". Hover a figure to see the price used.<br>'
    +'• <b>Unit cost</b> = the <b>non-sale price</b>: your own figure if you set one (click a Net / unit figure → set your own), otherwise the highest price you paid in the last 12 months. Order cost and profit use it, so a Cosmoprof sale only makes things better than shown. Your P&amp;L and Product Profit still use the average you actually paid.</div>';
  box.innerHTML=h;
}
// Sub-rows under a bottle: each listing it's sold in. Sells / mo and the
// seller columns are in LISTING units (a duo sale = one duo); the bottle row
// above adds them up as bottles.
function ordersLineRows(r, isSS, st, selCols){
  const td='padding:3px 8px;text-align:right;color:#5a6472';
  const nAfter=10+(isSS?1:0); // Warehouse … Cost columns after the sellers (+ Rec. Order, Total)
  return r.lines.slice().sort((a,b)=>b.perDay-a.perDay).map(x=>{
    const l=x.l, have=l.atAmazon+l.onTheWay+(l.queued||0), cover=x.perDay>0?have/x.perDay:null;
    return '<tr style="background:#fafbfc;font-size:12px"><td style="padding:3px 8px 3px 24px"><div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start"><div>↳ <b style="color:'+(l.isDuo?'#c0392b':'#0d4450')+'">'+(l.isDuo?'DUO':'SINGLE')+'</b> '+amzLinkSized(l.asin, l.name)+' '+asinChip(l.asin)
      +'<div class="hint" style="font-size:11px">'+esc(planSrcNote(l,x.dm))+'</div></div>'+netBadge(l)+'</div></td>'
      +'<td style="'+td+'">'+(x.perDay>0?Math.round(x.perDay*30).toLocaleString():'—')+'</td>'
      +selCols.map(c=>{ const v=(l.ssSellers||{})[c.abbr]; return '<td style="'+td+(c.isUs?';color:#008296;background:#eef6f6':'')+'">'+(v==null?'—':Math.round(v).toLocaleString())+'</td>'; }).join('')
      +(isSS?ssPickCell(l.asin, ssListingOnhand(l), td)+listingOrderCell(l, st, td)+recCell(l, st, td):'<td style="'+td+'"></td>')+'<td style="'+td+'">'+l.atAmazon+'</td><td style="'+td+';color:#2563a8">'+l.onTheWay+'</td><td style="'+td+';font-weight:800;color:#0d4450">'+listingTotal(l).toLocaleString()+'</td>'
      +'<td style="'+td+'">'+fmtDays(cover)+'</td>'
      +'<td colspan="'+(isSS?nAfter-7:nAfter-5)+'"></td></tr>';
  }).join('');
}
// "By listing" view: every single and duo as its own row, to compare sellers
// listing by listing. Ordering stays in the bottle view (Cosmoprof sells bottles).
function ordersByListing(d, st, isSS, selCols, pf, lead, horizon){
  const rows=d.listings.map(l=>{
    const dm=isSS?ssDemand(l,st):planDemand(l, st.basis), perDay=dm.perDay*pf;
    const have=l.atAmazon+l.onTheWay+(l.queued||0), pace=l.ourSold!=null?l.ourSold/(l.ourDays||30):0;
    // AVG = what the OTHER sellers (not us) sell of this listing per month,
    // averaged over those whose file lists it.
    const sel=l.ssSellers||{}, others=selCols.filter(c=>!c.isUs).map(c=>sel[c.abbr]).filter(v=>v!=null);
    return {l, dm, perDay, have, cover:perDay>0?have/perDay:null, pace, sel, avg3:others.length?others.reduce((a,b)=>a+b,0)/others.length:null, avgN:others.length};
  }).filter(r=>r.perDay>0||r.have>0);
  const S={ name:r=>String(r.l.name||'').toLowerCase(), net:r=>{ const n=listingNet(r.l); return n?n.v:null; }, avg:r=>r.avg3, sold:r=>r.perDay, amz:r=>r.l.atAmazon, way:r=>r.l.onTheWay, prep:r=>r.l.queued||0, tot:r=>listingTotal(r.l),
            cover:r=>r.cover, rec:r=>listingRec(r.l, st).qty, ord:r=>listingOrder(r.l, st), pie:r=>r.l.ss?r.l.ss.pie:null, price:r=>r.l.price, oh:r=>Number((ssListingOnhand(r.l).match(/<b>(\d+)<\/b>/)||[])[1]||0),
            ...Object.fromEntries(selCols.map(c=>['sel_'+c.abbr, r=>r.sel[c.abbr]??null])) };
  const key=S[st.lstSort]?st.lstSort:'sold', dir=st.lstDir===1?1:-1, get=S[key];
  rows.sort((a,c)=>{ const x=get(a), y=get(c); if(x==null&&y==null) return 0; if(x==null) return 1; if(y==null) return -1; return (x<y?-1:x>y?1:0)*dir; });
  const td='padding:6px 8px;border-top:1px solid #eef2f6;text-align:right';
  const cols=[['name','Listing',0],['net','Net / unit',1,'Price − product cost − Amazon fees − supplies − labor per piece. Click a figure for the breakdown'],['sold','Sells / mo',1]].concat(selCols.map(c=>['sel_'+c.abbr,c.abbr,1,(c.isUs?'You — your real sales, last 30 days (Amazon orders, not SmartScout)':c.name+' — sells / mo of this listing (SmartScout, estimated 30 days)')]),
    selCols.some(c=>!c.isUs)?[['avg','AVG',1,'Average sells / mo of the other sellers ('+selCols.filter(c=>!c.isUs).map(c=>c.abbr).join(', ')+') — not you']]:[],
    isSS?[['oh','On hand',1,'Singles: bottles in the warehouse. Duos: how many you can build from free bottles. Tick to list it under On Hand → ⭐ Smart Scout selections'],
          ['ord','Order',1,'Order for this listing for the share picked in "Plan on", in its own units (a duo = 1)'],
          ['rec','Rec. Order',1,'Recommended for this listing, in its own units (a duo = 1). Click a number for the breakdown.']]:[],
    [['amz','At Amazon',1],['way','On the way',1],['prep','In prep',1],['tot','Total',1,'Everything you have of it: on hand + on the way + at Amazon (owner 11/5: to see where you\'re lacking). A duo: duos you can build from free bottles + duos in prep + on the way + at Amazon'],['cover','Days covered',1]], isSS?[['pie','Pie / mo',1]]:[], [['price','Price',1]]);
  let h='<div class="box" style="overflow-x:auto"><div class="hint" style="margin-bottom:6px">Every listing on its own row, duos included, in <b>listing units</b> (one duo = one sale). Switch back to "By bottle" for the order quantities. <b style="color:#008296">US</b> = your real sales from Amazon orders over the same 30 days as SmartScout\'s estimates (to the day of your last SmartScout upload).</div>'
    +'<table style="width:100%;border-collapse:collapse;font-size:13px;min-width:'+(920+selCols.length*60)+'px"><tr style="font-size:11px;color:#5a6472;text-transform:uppercase">'
    +cols.map(([k,t,right,tip])=>'<td onclick="listSort(\''+k+'\')" title="'+esc(tip||'Sort')+'" style="padding:6px 8px;cursor:pointer;user-select:none;vertical-align:bottom;line-height:1.25;'+(right?'text-align:right;':'')+(k==='oh'?'background:#ffe066;color:#0d4450;font-weight:900;':'')+(k==='rec'?'background:#efe7fb;color:#5b2d9e;font-weight:900;':'')+(k==='avg'?'background:#eef2f6;':'')+(key===k?'color:#0d4450;font-weight:900':t==='US'?'color:#008296;font-weight:800':'')+'">'+esc(t)+(key===k?(dir===1?' ▲':' ▼'):'')+'</td>').join('')+'</tr>'
    +rows.map(r=>{
      const l=r.l, cc=r.cover==null?'#8a97a6':r.cover<lead?'#c0392b':r.cover<horizon?'#b7791f':'#1e8449';
      const top=Math.max(0,...selCols.map(c=>r.sel[c.abbr]||0));
      // Duos: the whole row tinted light orange-red (replaces the Type column).
      return '<tr style="'+(l.isDuo?'background:#fdebe6':'')+'" title="'+(l.isDuo?'Duo':'Single')+'"><td style="padding:6px 8px;border-top:1px solid #eef2f6;min-width:260px"><b>'+amzLinkSized(l.asin, l.name)+'</b><div class="hint">'+asinChip(l.asin)+(l.sku?' · '+esc(l.sku):'')+' · '+esc(planSrcNote(l,r.dm))+'</div></td>'
        +'<td style="'+td+';background:'+(l.isDuo?'#f3efe6':'#f4fbf6')+'">'+netBadge(l)+'</td>'
        +'<td style="'+td+'">'+(r.perDay>0?Math.round(r.perDay*30).toLocaleString():'—')+'</td>'
        +selCols.map(c=>{ const v=r.sel[c.abbr]; return '<td style="'+td+';'+(c.isUs?'color:#008296;background:#f0f8f8;':'')+(v&&v===top?'font-weight:800':'')+'" title="'+esc(c.isUs?'Your real sales, last 30 days (Amazon orders)':c.name)+'">'+(v==null?'<span class="hint">—</span>':Math.round(v).toLocaleString())+'</td>'; }).join('')
        +(selCols.some(c=>!c.isUs)?'<td style="'+td+';font-weight:800;color:#0d4450" title="Average of '+r.avgN+' seller'+(r.avgN===1?'':'s')+'">'+(r.avg3==null?'<span class="hint">—</span>':Math.round(r.avg3).toLocaleString()+(r.avgN<selCols.filter(c=>!c.isUs).length?'<span class="hint" style="font-size:10px"> ('+r.avgN+')</span>':''))+'</td>':'')
        +(isSS?ssPickCell(l.asin, ssListingOnhand(l), td)+listingOrderCell(l, st, td)+recCell(l, st, td):'')
        +'<td style="'+td+'">'+l.atAmazon+'</td><td style="'+td+';color:#2563a8">'+l.onTheWay+'</td><td style="'+td+';color:#7a4fb5">'+(l.queued||'')+'</td><td style="'+td+';font-weight:900;color:#0d4450;background:#e8f4f6" title="On hand + on the way + at Amazon">'+listingTotal(l).toLocaleString()+'</td>'
        +'<td style="'+td+';font-weight:800;color:'+cc+'">'+fmtDays(r.cover)+(isSS&&st.ssMode!=='current'?'<div class="hint" style="font-weight:400">at your pace: '+(r.pace>0?fmtDays(r.have/r.pace):'no sales')+'</div>':'')+'</td>'
        +(isSS?'<td style="'+td+'">'+(l.ss?Math.round(l.ss.pie).toLocaleString():'—')+'</td>':'')
        +'<td style="'+td+'">'+(l.price!=null?'$'+Number(l.price).toFixed(2):'—')+'</td></tr>';
    }).join('')+'</table></div>';
  return h;
}
function listSort(k){
  const st=planSet();
  if(st.lstSort===k) planSave('lstDir', st.lstDir===1?-1:1);
  else { st.lstSort=k; st.lstDir=(k==='name'||k==='cover')?1:-1; localStorage_set('planSettings', JSON.stringify(st)); renderPlan(window._planView); }
}
function ordersSort(k){
  const st=planSet();
  if(st.ordSort===k) planSave('ordDir', st.ordDir===-1?1:-1);
  else { st.ordSort=k; st.ordDir=(k==='name'||k==='cover')?1:-1; localStorage_set('planSettings', JSON.stringify(st)); renderPlan(window._planView); }
}
// ============================================================
// SMART SCOUT: uploads + the pie. A listing's monthly units split between
// Amazon and the third-party FBA sellers; what Amazon leaves is the pie we
// and the other sellers fight over (lib/smartscout.js). This screen shows
// how big our slice is next to a fair share, and where we're missing most.
// ============================================================
function ssKindChange(){
  const seller=document.querySelector('input[name=ssKind]:checked').value==='seller';
  document.getElementById('ssSellerBox').style.display=document.querySelector('input[name=ssKind]:checked').value==='brand'?'none':'inline-flex';
}
function loadSmartScout(){
  loadSsUploads();
  const box=document.getElementById('ssBody'); box.innerHTML='<div class="box hint">Loading…</div>';
  ownerApi('/api/smartscout/data').then(d=>{ if(!d||!d.ok){ box.innerHTML='<div class="box" style="color:#c0392b">'+esc((d&&d.error)||'Could not load')+'</div>'; return; } window._ss=d; renderSmartScout(); })
    .catch(e=>{ box.innerHTML='<div class="box" style="color:#c0392b">Could not load: '+esc(e.message)+'</div>'; });
}
function loadSsUploads(){
  const box=document.getElementById('ssUploads');
  ownerApi('/api/smartscout/uploads').then(d=>{
    if(!d||!d.ok){ box.innerHTML='<div class="box" style="color:#c0392b">'+esc((d&&d.error)||'Could not load uploads')+'</div>'; return; }
    const names=[...new Set(d.uploads.filter(u=>u.kind==='seller').map(u=>u.seller))];
    document.getElementById('ssSellerList').innerHTML=names.map(n=>'<option value="'+esc(n)+'">').join('');
    if(!d.uploads.length){ box.innerHTML=''; return; }
    const f=x=>new Date(x).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
    box.innerHTML='<div class="box"><b>Uploaded files</b><table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:6px">'
      +d.uploads.map(u=>'<tr><td style="padding:5px 8px;border-top:1px solid #eef2f6"><b style="color:'+(u.kind==='brand'?'#0d4450':'#7a4fb5')+'">'+(u.kind==='brand'?'BRAND':'SELLER')+'</b> '
        +(u.kind==='seller'?esc(u.seller)+(u.is_us?' <span class="hint">(us)</span>':''):esc((u.brands||[]).filter(Boolean).join(', ')))+'<div class="hint">'+esc(u.filename||'')+'</div></td>'
        +'<td style="padding:5px 8px;border-top:1px solid #eef2f6;text-align:right">'+u.row_count+' products</td>'
        +'<td style="padding:5px 8px;border-top:1px solid #eef2f6;text-align:right" class="hint">'+f(u.uploaded_at)+'</td>'
        +'<td style="padding:5px 8px;border-top:1px solid #eef2f6;text-align:right"><button onclick="ssDelete('+u.id+')" style="background:none;border:1px solid #c0392b;color:#c0392b;border-radius:6px;padding:3px 8px;cursor:pointer">Delete</button></td></tr>').join('')
      +'</table></div>';
  }).catch(e=>{ box.innerHTML='<div class="box" style="color:#c0392b">Could not load uploads: '+esc(e.message)+'</div>'; });
}
function ssUpload(){
  const kind=document.querySelector('input[name=ssKind]:checked').value;
  const files=document.getElementById('ssFiles').files, msg=document.getElementById('ssUploadMsg');
  const seller=document.getElementById('ssSeller').value.trim();
  if(!files.length){ msg.innerHTML='<span style="color:#c0392b">Choose one or more CSV files first.</span>'; return; }
  const fd=new FormData(); fd.append('kind',kind); fd.append('seller',seller); fd.append('isUs',document.getElementById('ssIsUs').checked?'true':'false');
  for(const f of files) fd.append('file',f);
  msg.innerHTML='<span class="hint">Uploading…</span>';
  ownerApi('/api/smartscout/upload',{method:'POST',body:fd}).then(d=>{
    if(!d || (d.ok===false && !d.results)){ msg.innerHTML='<span style="color:#c0392b">'+esc((d&&d.error)||'Upload failed')+'</span>'; return; }
    msg.innerHTML=d.results.map(r=>r.ok
      ? '<div style="color:#1e8449">✓ '+esc(r.file)+': '+(r.kind==='seller'?'seller file for <b>'+esc(r.seller)+'</b>, ':'brand file, ')+r.rows+' products'+(r.brands&&r.brands.length?' ('+esc(r.brands.join(', '))+')':'')+(r.skipped?' · '+r.skipped+' rows skipped':'')+'</div>'
      : '<div style="color:#c0392b">✗ '+esc(r.file)+': '+esc(r.error)+'</div>').join('')
      +(d.salesUpdate?'<div class="hint" id="ssSalesNote">⏳ Pulling your latest sales from Amazon so your 30 days line up with this file…</div>':'');
    if(d.salesUpdate) ssWaitSales();
    document.getElementById('ssFiles').value=''; document.getElementById('ssSeller').value=''; document.getElementById('ssIsUs').checked=false;
    loadSmartScout();
  }).catch(e=>{ msg.innerHTML='<span style="color:#c0392b">Upload failed: '+esc(e.message)+'</span>'; });
}
// After a seller upload the server pulls today's orders; reload when it's done
// so US shows our real 30 days up to this upload.
function ssWaitSales(){
  setTimeout(()=>ownerApi('/api/sales/history/status').then(j=>{
    const el=document.getElementById('ssSalesNote');
    if(j&&j.running) return ssWaitSales();
    if(el) el.innerHTML=j&&j.error?'<span style="color:#c0392b">Couldn\'t pull your latest sales: '+esc(j.error)+'. US shows what was saved.</span>':'<span style="color:#1e8449">✓ Your sales are up to date.</span>';
    loadSmartScout();
  }).catch(()=>{}), 4000);
}
function ssDelete(id){
  if(!confirm('Delete this uploaded file? Its numbers leave the Smart Scout screens.')) return;
  ownerApi('/api/smartscout/uploads/'+id,{method:'DELETE'}).then(d=>{ if(!d||!d.ok){ alert('Could not delete: '+((d&&d.error)||'unknown error')); return; } loadSmartScout(); })
    .catch(e=>alert('Could not delete: '+e.message));
}
function ssMarkUs(name){
  if(!confirm('Mark "'+name+'" as your store?')) return;
  ownerApi('/api/smartscout/us',{method:'POST',body:JSON.stringify({seller:name})}).then(d=>{ if(!d||!d.ok){ alert('Could not save: '+((d&&d.error)||'unknown error')); return; } loadSmartScout(); })
    .catch(e=>alert('Could not save: '+e.message));
}
// A seller's units on a listing: listing units × their Buy Box % (so every
// seller is measured against the same listing total), else their revenue ÷
// offer price.
function ssSellerUnits(listing, row){
  if(row.buyBoxPct!=null && listing && listing.pie) return listing.pie.units*row.buyBoxPct/100;
  return row.units;
}
const SS_COLORS=['#008296','#e0a33a','#7a4fb5','#c0392b','#2563a8','#1e8449'];
// Donut chart: parts = [{v, color, label}]
function ssDonut(parts){
  const tot=parts.reduce((n,p)=>n+Math.max(0,p.v),0)||1, R=70, r=42, C=90;
  let a=-Math.PI/2, paths='';
  for(const p of parts){
    const frac=Math.max(0,p.v)/tot; if(frac<=0) continue;
    const a2=a+frac*2*Math.PI-(frac>=1?0.0001:0), large=frac>0.5?1:0;
    const pt=(rad,ang)=>(C+rad*Math.cos(ang)).toFixed(2)+' '+(C+rad*Math.sin(ang)).toFixed(2);
    paths+='<path d="M'+pt(R,a)+' A'+R+' '+R+' 0 '+large+' 1 '+pt(R,a2)+' L'+pt(r,a2)+' A'+r+' '+r+' 0 '+large+' 0 '+pt(r,a)+' Z" fill="'+p.color+'"><title>'+esc(p.label)+': '+Math.round(p.v).toLocaleString()+'/mo</title></path>';
    a=a2;
  }
  return '<svg viewBox="0 0 180 180" width="180" height="180" role="img">'+paths+'</svg>';
}
// Each seller's Buy Box % on one listing, biggest first, with their price.
function ssSplit(l, sellers){
  const xs=sellers.map(sl=>({sl, r:sl.by[l.asin]})).filter(x=>x.r).sort((a,b)=>(b.r.buyBoxPct||0)-(a.r.buyBoxPct||0));
  if(!xs.length) return '<span class="hint">no seller files on this listing</span>';
  return xs.map(x=>'<div style="white-space:nowrap'+(x.sl.isUs?';font-weight:800;color:#008296':'')+'"><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:'+x.sl.color+'"></span> '
    +(x.r.buyBoxPct!=null?x.r.buyBoxPct.toFixed(1)+'%':'—')+' '+esc(x.sl.isUs?'You':x.sl.seller.slice(0,18))+(x.r.price!=null?' <span class="hint">$'+Number(x.r.price).toFixed(2)+'</span>':'')+'</div>').join('');
}
// Sortable Smart Scout tables: click a header to sort (biggest first), again
// to flip. Blanks always sort last. State per table, kept for the session.
function ssTh(tbl,key,label,al){
  const s=(window._ssSorts||{})[tbl]||{}, on=s.k===key;
  return '<th onclick="ssSortBy(\''+tbl+'\',\''+key+'\')" title="Sort" style="cursor:pointer;user-select:none;padding:9px 8px;font-weight:900;font-size:11px;letter-spacing:0.3px;color:'+(on?'#008296':'#1f2733')+';background:#eef2f6;position:static;white-space:normal;vertical-align:bottom;line-height:1.25;border-bottom:2px solid #1f2733;text-align:'+(al||'right')+'">'+label+(on?(s.d<0?'&nbsp;▼':'&nbsp;▲'):'&nbsp;<span style="color:#b6c0cb">↕</span>')+'</th>';
}
function ssSortBy(tbl,key){ const S=window._ssSorts=window._ssSorts||{}, s=S[tbl]; S[tbl]=s&&s.k===key?{k:key,d:-s.d}:{k:key,d:-1}; renderSmartScout(); }
function ssSortRows(tbl,rows,get,def){
  const S=window._ssSorts=window._ssSorts||{}; if(!S[tbl]) S[tbl]=def; const s=S[tbl], g=get[s.k]; if(!g) return rows;
  return rows.sort((a,b)=>{ const x=g(a), y=g(b);
    if(x==null&&y==null) return 0; if(x==null) return 1; if(y==null) return -1;
    return typeof x==='string'?-s.d*String(x).localeCompare(String(y)):s.d*(x-y); });
}
const ssMoney=v=>v==null||!isFinite(v)?'—':'$'+Math.round(v).toLocaleString();
// One competitor's products, biggest earners first, with ours beside each:
// where to attack first. Their revenue is SmartScout's; ours is our units
// (Velocity) × our price (our seller file, else the listing price) — est.
function ssAttackHtml(d, sellers, us){
  const comp=sellers.filter(s=>!s.isUs); if(!comp.length) return '';
  const all={}; d.listings.forEach(l=>all[l.asin]=l);
  const sel=comp.find(s=>s.seller===window._ssAtk)||comp[0];
  // An Offers export's "Monthly Revenue" is that SELLER's own revenue on the
  // product (checked against the brand file: ours read $19.9k on a $136k/mo
  // listing at a 12.7% Buy Box). Listing revenue comes from the brand file.
  const rowsOf=sl=>sl.rows.map(r=>{
    const l=all[r.asin], price=r.price, bbc=r.buyBoxPct!=null?Math.min(100,r.buyBoxPct):null;
    const listRev=l&&l.revenue!=null?l.revenue:null;
    const units=l&&l.pie?ssSellerUnits(l,r):r.units;
    const rev=r.revenue!=null?r.revenue:(units!=null&&price!=null?units*price:null);
    const o=(d.ours||{})[r.asin], ourUnits=o?o.monthly:(l&&l.carried?l.ourMonthly:null), carried=!!o||!!(l&&l.carried);
    const ur=us&&us.by[r.asin], ourPrice=(ur&&ur.price)||price||(l&&l.pie&&l.pie.price)||null;
    const ourRev=ourUnits!=null&&ourPrice!=null?ourUnits*ourPrice:null;
    return {asin:r.asin, title:(l&&l.title)||r.title||(o&&o.name)||r.asin, brand:(l&&l.brand)||r.brand||'', units, rev, listRev, price, bb:bbc,
      ourUnits, ourRev, ourBB:ur&&ur.buyBoxPct!=null?Math.min(100,ur.buyBoxPct):null, carried, gap:rev!=null?rev-(ourRev||0):null};
  });
  // Hidden ASINs / brands (saved for the owner) drop out of the list and the totals.
  const H=d.hidden||{asins:[],brands:[]}, hA=new Set(H.asins||[]), hB=new Set(H.brands||[]);
  const isHidden=r=>hA.has(r.asin)||hB.has(r.brand||'(no brand)');
  const rowsVis=sl=>rowsOf(sl).filter(r=>!isHidden(r));
  const tot=sl=>rowsVis(sl).reduce((t,r)=>t+(r.rev||0),0);
  const brands=[...new Set(comp.flatMap(sl=>rowsOf(sl).map(r=>r.brand||'(no brand)')))].sort();
  let h='<div class="box" style="overflow-x:auto"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-end">'
    +'<div><b style="font-size:17px">🎯 Attack list — one seller at a time</b><div class="hint">Their products, biggest monthly revenue first, with your sales right beside each. Go after the top of each list first.</div></div></div>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">'+comp.map(sl=>'<button class="action" onclick="window._ssAtk=window._ssSellers['+sellers.indexOf(sl)+'].seller;renderSmartScout()" style="padding:8px 14px;font-size:13px;border:2px solid '+sl.color+';background:'+(sl===sel?sl.color:'#fff')+';color:'+(sl===sel?'#fff':'#1f2733')+'">'+esc(sl.seller)+' <span style="opacity:0.8;font-weight:600">'+ssMoney(tot(sl))+'/mo</span></button>').join('')+'</div>';
  h+='<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:10px"><span class="hint" style="font-weight:800">Brands:</span>'
    +brands.map(b=>{ const off=hB.has(b); return '<button onclick="ssHideBrand(decodeURIComponent(\''+encodeURIComponent(b)+'\'))" title="'+(off?'Show':'Hide')+' every '+esc(b)+' product" style="cursor:pointer;border-radius:999px;padding:4px 11px;font-size:12px;font-weight:800;border:1.5px solid '+(off?'#cfd8e3':'#008296')+';background:'+(off?'#fff':'#e3f4f4')+';color:'+(off?'#9aa6b2':'#008296')+';text-decoration:'+(off?'line-through':'none')+'">'+(off?'':'✓ ')+esc(b)+'</button>'; }).join('')
    +(hA.size?' <button onclick="window._ssShowHidden=!window._ssShowHidden;renderSmartScout()" style="cursor:pointer;margin-left:8px;border:1px solid #c0392b;color:#c0392b;background:#fff;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:800">'+(window._ssShowHidden?'Done':'Hidden ('+hA.size+')')+'</button>':'')+'</div>';
  if(window._ssShowHidden&&hA.size){
    const nm={}; comp.forEach(sl=>rowsOf(sl).forEach(r=>nm[r.asin]=r.title));
    h+='<div style="margin-top:8px;padding:10px;border:1px dashed #c0392b;border-radius:8px;background:#fff8f7"><b style="font-size:13px">Hidden products</b> <span class="hint">tap to bring one back</span>'
      +[...hA].map(a=>'<div style="display:flex;gap:8px;align-items:center;margin-top:5px;font-size:12.5px"><button onclick="ssHideAsin(\''+esc(a)+'\',false)" style="cursor:pointer;border:1px solid #008296;color:#008296;background:#fff;border-radius:6px;padding:2px 8px;font-weight:800">↩ Restore</button> <span style="font-family:monospace">'+esc(a)+'</span> '+esc(String(nm[a]||'').slice(0,80))+'</div>').join('')+'</div>';
  }
  const rows=ssSortRows('atk',rowsVis(sel),{title:r=>r.title,listRev:r=>r.listRev,rev:r=>r.rev,units:r=>r.units,bb:r=>r.bb,price:r=>r.price,ourUnits:r=>r.ourUnits,ourRev:r=>r.ourRev,ourBB:r=>r.ourBB,gap:r=>r.gap,carried:r=>r.carried?1:0},{k:'rev',d:-1});
  const T=k=>rows.reduce((t,r)=>t+(r[k]||0),0);
  const td='padding:8px;border-top:1px solid #eef2f6;text-align:right;white-space:nowrap';
  h+='<table style="width:100%;border-collapse:collapse;font-size:13px;min-width:1200px;margin-top:12px;box-shadow:none;border-radius:0"><tr>'
    +'<th style="padding:9px 8px;background:#eef2f6;position:static;border-bottom:2px solid #1f2733;color:#1f2733;font-size:11px">#</th>'
    +ssTh('atk','title','PRODUCT','left')+ssTh('atk','listRev','LISTING REVENUE / MO')+ssTh('atk','rev','THEIR REVENUE / MO')+ssTh('atk','units','THEIR UNITS / MO')+ssTh('atk','bb','THEIR BUY BOX')+ssTh('atk','price','THEIR PRICE')
    +ssTh('atk','ourUnits','YOUR UNITS / MO')+ssTh('atk','ourRev','YOUR REVENUE / MO')+ssTh('atk','ourBB','YOUR BUY BOX')+ssTh('atk','gap','GAP / MO')+ssTh('atk','carried','YOU SELL IT?','center')+'<th style="padding:9px 8px;background:#eef2f6;position:static;border-bottom:2px solid #1f2733;color:#1f2733;font-size:11px">HIDE</th></tr>'
    +rows.map((r,i)=>'<tr style="'+(r.carried?'':'background:#fbf7ff')+'"><td style="'+td+';text-align:center;color:#8a97a6;font-weight:800">'+(i+1)+'</td>'
      +'<td style="padding:8px;border-top:1px solid #eef2f6;min-width:280px">'+amzLinkSized(r.asin,r.title)+'<div class="hint">'+asinChip(r.asin)+(r.brand?' · '+esc(r.brand):'')+'</div></td>'
      +'<td style="'+td+';color:#5a6472">'+ssMoney(r.listRev)+'</td><td style="'+td+';font-weight:900;font-size:14px;color:'+sel.color+'">'+ssMoney(r.rev)+'</td><td style="'+td+'">'+(r.units==null?'—':Math.round(r.units).toLocaleString())+'</td>'
      +'<td style="'+td+'">'+(r.bb==null?'—':r.bb.toFixed(1)+'%')+'</td><td style="'+td+'">'+(r.price==null?'—':'$'+Number(r.price).toFixed(2))+'</td>'
      +'<td style="'+td+';color:#008296;font-weight:800">'+(r.ourUnits==null?(r.carried?'0':'—'):Math.round(r.ourUnits).toLocaleString())+'</td>'
      +'<td style="'+td+';color:#008296;font-weight:800">'+(r.ourRev==null?(r.carried?'$0':'—'):ssMoney(r.ourRev))+'</td>'
      +'<td style="'+td+'">'+(r.ourBB==null?'—':r.ourBB.toFixed(1)+'%')+'</td>'
      +'<td style="'+td+';font-weight:800;color:'+(r.gap>0?'#c0392b':'#1e8449')+'">'+(r.gap==null?'—':(r.gap>0?'':'+')+ssMoney(Math.abs(r.gap)))+'</td>'
      +'<td style="'+td+';text-align:center">'+(r.carried?'<span style="color:#1e8449;font-weight:800">✓ yes</span>':'<span style="color:#7a4fb5;font-weight:800">not yet</span>')+'</td>'
      +'<td style="'+td+';text-align:center"><button onclick="ssHideAsin(\''+esc(r.asin)+'\',true)" title="Hide this product from the attack list (every seller)" style="cursor:pointer;border:1px solid #d5d9d9;background:#fff;color:#8a8f9a;border-radius:999px;width:32px;height:32px;font-weight:900">✕</button></td></tr>').join('')
    +'<tr style="background:#f6f8fa"><td style="'+td+';border-top:2px solid #1f2733"></td><td style="padding:8px;border-top:2px solid #1f2733;font-weight:900">TOTAL · '+rows.length+' products</td>'
      +'<td style="'+td+';border-top:2px solid #1f2733;font-weight:800;color:#5a6472">'+ssMoney(T('listRev'))+'</td><td style="'+td+';border-top:2px solid #1f2733;font-weight:900;font-size:15px">'+ssMoney(T('rev'))+'</td><td style="'+td+';border-top:2px solid #1f2733;font-weight:800">'+Math.round(T('units')).toLocaleString()+'</td><td style="'+td+';border-top:2px solid #1f2733"></td><td style="'+td+';border-top:2px solid #1f2733"></td>'
      +'<td style="'+td+';border-top:2px solid #1f2733;font-weight:900;color:#008296">'+Math.round(T('ourUnits')).toLocaleString()+'</td><td style="'+td+';border-top:2px solid #1f2733;font-weight:900;color:#008296">'+ssMoney(T('ourRev'))+'</td><td style="'+td+';border-top:2px solid #1f2733"></td>'
      +'<td style="'+td+';border-top:2px solid #1f2733;font-weight:900;color:#c0392b">'+ssMoney(rows.reduce((t,r)=>t+Math.max(0,r.gap||0),0))+'</td><td style="'+td+';border-top:2px solid #1f2733"></td><td style="'+td+';border-top:2px solid #1f2733"></td></tr>'
    +'</table><div class="hint" style="margin-top:6px">Their revenue is SmartScout\'s monthly estimate for that seller on the product (their Offers file); listing revenue is the whole listing (brand file: all sellers + Amazon); their units = listing units × their Buy Box %. Your units are your real sales (last '+d.salesDays+' days, per month); your revenue = your units × your price (from your own seller file when you\'ve uploaded one, else their price), so it\'s an estimate. Gap = their revenue − yours (red = they out-earn you). Purple rows are products you don\'t sell yet. Click any header to sort.</div></div>';
  return h;
}
// Hide / restore on the attack list; saved on the server for the owner.
function ssSaveHidden(h){
  window._ss.hidden=h; renderSmartScout();
  ownerApi('/api/smartscout/hidden',{method:'POST',body:JSON.stringify(h)}).then(d=>{ if(!d||d.ok===false) toast('Not saved: '+((d&&d.error)||'error'),true); })
    .catch(e=>toast('Not saved: '+e.message,true));
}
function ssHideAsin(asin, hide){
  const h=Object.assign({asins:[],brands:[]}, window._ss.hidden||{}), s=new Set(h.asins);
  hide?s.add(asin):s.delete(asin); h.asins=[...s]; if(!h.asins.length) window._ssShowHidden=false; ssSaveHidden(h);
}
function ssHideBrand(b){
  const h=Object.assign({asins:[],brands:[]}, window._ss.hidden||{}), s=new Set(h.brands);
  s.has(b)?s.delete(b):s.add(b); h.brands=[...s]; ssSaveHidden(h);
}
function renderSmartScout(){
  const d=window._ss, box=document.getElementById('ssBody');
  if(!d.listings.length){
    // No brand files: the attack list still works from the seller files alone.
    const sl0=[...d.sellers].sort((a,b)=>(b.isUs-a.isUs)||a.seller.localeCompare(b.seller));
    sl0.forEach((sl,i)=>{ sl.color=sl.isUs?SS_COLORS[0]:SS_COLORS[1+((i-(sl0[0]&&sl0[0].isUs?1:0))%(SS_COLORS.length-1))]; sl.by={}; sl.rows.forEach(r=>sl.by[r.asin]=r); });
    window._ssSellers=sl0;
    box.innerHTML='<div class="box hint">No brand files yet. Upload the SmartScout "Products" export for each brand above for the pie and listing views.</div>'+ssAttackHtml(d, sl0, sl0.find(x=>x.isUs));
    return;
  }
  const n=v=>Math.round(v||0).toLocaleString(), pct=v=>(v==null||!isFinite(v))?'—':(v<0.1?(v*100).toFixed(1):Math.round(v*100))+'%';
  const mine=d.listings.filter(l=>l.carried && l.pie);
  const sum=(arr,f)=>arr.reduce((t,x)=>t+(f(x)||0),0);
  const T={ units:sum(mine,l=>l.pie.units), amz:sum(mine,l=>l.pie.amazonUnits), pie:sum(mine,l=>l.pie.pie), fair:sum(mine,l=>l.pie.fair),
            ours:sum(mine,l=>Math.min(l.ourMonthly||0, l.pie.pie)) };
  const keepaN=mine.filter(l=>l.pie.amazonSrc==='keepa').length;
  // Sellers, us first. Each gets a colour, used in the donut and the tables.
  const sellers=[...d.sellers].sort((a,b)=>(b.isUs-a.isUs)||a.seller.localeCompare(b.seller));
  sellers.forEach((sl,i)=>{ sl.color=sl.isUs?SS_COLORS[0]:SS_COLORS[1+((i-(sellers[0]&&sellers[0].isUs?1:0))%(SS_COLORS.length-1))]; sl.by={}; sl.rows.forEach(r=>sl.by[r.asin]=r); });
  const byAsin={}; mine.forEach(l=>byAsin[l.asin]=l);
  sellers.forEach(sl=>{ sl.onOurs=sl.rows.filter(r=>byAsin[r.asin]); sl.u=sum(sl.onOurs,r=>ssSellerUnits(byAsin[r.asin],r)); sl.p=sum(sl.onOurs,r=>byAsin[r.asin].pie.pie); });
  const us=sellers.find(x=>x.isUs); window._ssSellers=sellers;
  const sw=(c,t)=>'<div style="display:flex;align-items:center;gap:6px;margin:3px 0"><span style="width:12px;height:12px;border-radius:3px;background:'+c+';display:inline-block;flex:none"></span>'+t+'</div>';
  let parts, legend;
  if(sellers.length){
    // Every seller file's units on our listings; whatever's left of the pie
    // belongs to sellers we have no file for.
    const known=sum(sellers,x=>x.u), rest=Math.max(0,T.pie-known);
    parts=[{v:T.amz,color:'#9aa5b1',label:'Amazon'}].concat(sellers.map(x=>({v:x.u,color:x.color,label:x.seller})),[{v:rest,color:'#d9dee5',label:'Sellers without a file'}]);
    legend=sw('#9aa5b1','Amazon: <b>'+n(T.amz)+'</b>/mo ('+pct(T.amz/T.units)+' of all sales)')
      +sellers.map(x=>sw(x.color,(x.isUs?'<b>You</b> ('+esc(x.seller)+')':esc(x.seller))+': <b>'+n(x.u)+'</b>/mo · '+pct(T.pie?x.u/T.pie:null)+' of the pie')).join('')
      +(rest>0?sw('#d9dee5','Sellers without a file: '+n(rest)+'/mo'):'');
  } else {
    const others=Math.max(0,T.pie-T.ours);
    parts=[{v:T.amz,color:'#9aa5b1',label:'Amazon'},{v:others,color:'#e0a33a',label:'Other sellers'},{v:T.ours,color:'#008296',label:'You'}];
    legend=sw('#9aa5b1','Amazon: <b>'+n(T.amz)+'</b>/mo ('+pct(T.amz/T.units)+' of all sales)')+sw('#e0a33a','Other sellers: <b>'+n(others)+'</b>/mo')+sw('#008296','You: <b>'+n(T.ours)+'</b>/mo');
  }
  let h='<div class="box"><b style="font-size:16px">The pie on your '+mine.length+' listings</b>'
    +'<div class="hint">Monthly units on the listings you carry, from SmartScout. Amazon\'s piece uses Keepa\'s 90-day Buy Box % per product where Market Data has it ('+keepaN+' of '+mine.length+'), otherwise SmartScout\'s Amazon in-stock rate × 95%.'+(sellers.length?' Each seller\'s piece = listing sales × their Buy Box % (seller files).':'')+'</div>'
    +'<div style="display:flex;gap:24px;flex-wrap:wrap;align-items:center;margin-top:10px">'+ssDonut(parts)
    +'<div style="font-size:14px">'+legend
      +'<div style="margin-top:8px">The pie Amazon leaves: <b>'+n(T.pie)+'</b>/mo. '+(us?'SmartScout puts you at <b style="color:#008296">'+n(us.u)+'</b>/mo, '+pct(us.u/T.pie)+'. ':'')+'Your actual sales there: <b style="color:#008296">'+n(T.ours)+'</b>/mo ('+pct(T.ours/T.pie)+').</div>'
      +'<div>A fair share (pie ÷ sellers on each listing) would be <b>'+n(T.fair)+'</b>/mo, <b>'+pct(T.fair/T.pie)+'</b>. '
      +(T.fair>T.ours?'You\'re <b style="color:#c0392b">'+n(T.fair-T.ours)+'</b>/mo short of it.':'You\'re above it.')+'</div>'
    +'</div></div>'
    +(d.salesReport&&!d.salesReport.units?'<div style="margin-top:6px;padding:8px;border-radius:6px;background:#fdeceb;color:#c0392b;font-weight:700">⚠ Your last sales pull from Amazon came back empty, so "Your units" reads 0. Reload it in Admin → Velocity.</div>':'')
    +(!d.salesReport?'<div style="margin-top:6px;padding:8px;border-radius:6px;background:#fdf6e3;color:#b7791f;font-weight:700">⚠ Your sales here are from an older pull. Reload Admin → Velocity (60 days) to refresh them.</div>':'')
    +'<div class="hint" style="margin-top:6px">Your sales: last '+d.salesDays+' days (Admin → Velocity'+(d.asOf&&d.asOf.sales?', pulled '+new Date(d.asOf.sales).toLocaleString('en-US',{month:'numeric',day:'numeric',hour:'numeric',minute:'2-digit'}):'')+(d.salesReport?', '+d.salesReport.units.toLocaleString()+' units in the report':'')+'). Brand files cover '+d.listings.length+' listings in total; '+d.listings.filter(l=>l.carried).length+' of them are in your catalog.'+(sellers.length&&!us?' <b style="color:#c0392b">None of the seller files is marked as you</b> — use "This is you" in the Sellers table.':'')+'</div></div>';

  // Seller files
  if(sellers.length){
    h+='<div class="box" style="overflow-x:auto"><b>Sellers</b><div class="hint">From each seller\'s latest "Offers" file, on the listings you carry.</div><table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:6px;min-width:760px"><tr class="hint" style="text-transform:uppercase;font-size:11px"><td style="padding:5px 8px">Seller</td><td style="padding:5px 8px;text-align:right">Products</td><td style="padding:5px 8px;text-align:right">On your listings</td><td style="padding:5px 8px;text-align:right">Units / mo there</td><td style="padding:5px 8px;text-align:right">Share of pie</td><td style="padding:5px 8px;text-align:right">Avg Buy Box %</td><td style="padding:5px 8px;text-align:right">On listings you don\'t carry</td><td></td></tr>'
      +sellers.map(sl=>{
        const bb=sl.onOurs.filter(r=>r.buyBoxPct!=null), avgBB=bb.length?sum(bb,r=>r.buyBoxPct)/bb.length:null;
        const notOurs=sl.rows.filter(r=>!byAsin[r.asin]).length;
        const tdr='padding:5px 8px;border-top:1px solid #eef2f6;text-align:right';
        return '<tr><td style="padding:5px 8px;border-top:1px solid #eef2f6"><span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:'+sl.color+'"></span> <b>'+esc(sl.seller)+'</b>'+(sl.isUs?' <span style="color:#008296;font-weight:700">(you)</span>':'')+'<div class="hint">'+esc(sl.filename||'')+'</div></td>'
          +'<td style="'+tdr+'">'+sl.rows.length+'</td><td style="'+tdr+'">'+sl.onOurs.length+'</td>'
          +'<td style="'+tdr+'">'+n(sl.u)+'</td><td style="'+tdr+';font-weight:700">'+(sl.p?pct(sl.u/sl.p):'—')+'</td>'
          +'<td style="'+tdr+'">'+(avgBB==null?'—':avgBB.toFixed(1)+'%')+'</td><td style="'+tdr+'">'+notOurs+'</td>'
          +'<td style="'+tdr+'">'+(sl.isUs?'':'<button onclick="ssMarkUs(window._ssSellers['+sellers.indexOf(sl)+'].seller)" style="background:none;border:1px solid #008296;color:#008296;border-radius:6px;padding:3px 8px;cursor:pointer;white-space:nowrap">This is you</button>')+'</td></tr>';
      }).join('')+'</table><div class="hint" style="margin-top:6px">"Share of pie" = their units on your listings ÷ the pie on those listings. "Avg Buy Box %" is their share of the whole listing, Amazon included.</div></div>';
  }

  h+=ssAttackHtml(d, sellers, us);

  // Your slice by listing (click a header to sort)
  const rows=ssSortRows('slice', mine.map(l=>{ const ours=l.ourMonthly||0; return Object.assign({},l,{ours, share:l.pie.pie>0?ours/l.pie.pie:null, missing:l.pie.fair-ours}); }),
    {title:r=>r.title||r.asin, units:r=>r.pie.units, amz:r=>r.pie.amazonPct, pie:r=>r.pie.pie, s3p:r=>r.pie.sellers3P, fair:r=>r.pie.fair, you:r=>r.ourMonthly, share:r=>r.share, missing:r=>r.missing, price:r=>r.pie.price}, {k:'missing',d:-1});
  const td='padding:6px 8px;border-top:1px solid #eef2f6;text-align:right';
  h+='<div class="box" style="overflow-x:auto"><div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center"><b>Your slice, listing by listing</b><span class="hint">Click any header to sort</span></div>'
    +'<table style="width:100%;border-collapse:collapse;font-size:13px;min-width:900px;margin-top:6px;box-shadow:none;border-radius:0"><tr>'
    +ssTh('slice','title','LISTING','left')+ssTh('slice','units','LISTING SELLS / MO')+ssTh('slice','amz','AMAZON')+ssTh('slice','pie','PIE / MO')+ssTh('slice','s3p','3P SELLERS')+ssTh('slice','fair','FAIR / MO')+ssTh('slice','you','YOU / MO')+ssTh('slice','share','YOUR SHARE')+ssTh('slice','missing','MISSING / MO')+ssTh('slice','price','PRICE')+(sellers.length?'<th style="padding:9px 8px;background:#eef2f6;position:static;border-bottom:2px solid #1f2733;color:#1f2733;font-size:11px;text-align:left">BUY BOX SPLIT</th>':'')+'</tr>'
    +rows.map(r=>{
      const fairPct=1/r.pie.sellers3P, sc=r.share==null?'#8a97a6':r.share>=fairPct?'#1e8449':r.share>=fairPct/2?'#b7791f':'#c0392b';
      return '<tr><td style="padding:6px 8px;border-top:1px solid #eef2f6;min-width:260px">'+amzLinkSized(r.asin, r.title)+'<div class="hint">'+asinChip(r.asin)+(r.brand?' · '+esc(r.brand):'')+'</div></td>'
        +'<td style="'+td+'">'+n(r.pie.units)+'</td>'
        +'<td style="'+td+'" title="'+(r.pie.amazonSrc==='keepa'?'Keepa 90-day Buy Box %':r.pie.amazonSrc==='sellers'?'What the sellers\' Buy Box % leave (seller files)':'Estimated: SmartScout Amazon in-stock rate × 95%')+'">'+Math.round(r.pie.amazonPct)+'%<div class="hint">'+(r.pie.amazonSrc==='keepa'?'Keepa 90d':r.pie.amazonSrc==='sellers'?'from sellers':'est.')+'</div></td>'
        +'<td style="'+td+';font-weight:700">'+n(r.pie.pie)+'</td><td style="'+td+'">'+r.pie.sellers3P+'</td><td style="'+td+'">'+n(r.pie.fair)+'</td>'
        +'<td style="'+td+';color:#008296;font-weight:700">'+(r.ourMonthly==null?'—':n(r.ours))+'</td>'
        +'<td style="'+td+';font-weight:800;color:'+sc+'">'+pct(r.share)+'<div class="hint">fair '+pct(fairPct)+'</div></td>'
        +'<td style="'+td+';font-weight:700;color:'+(r.missing>0?'#c0392b':'#1e8449')+'">'+(r.missing>0?n(r.missing):'—')+'</td>'
        +'<td style="'+td+'">'+(r.pie.price!=null?'$'+Number(r.pie.price).toFixed(2):'—')+'</td>'
        +(sellers.length?'<td style="padding:6px 8px;border-top:1px solid #eef2f6;min-width:170px;font-size:12px">'+ssSplit(r,sellers)+'</td>':'')+'</tr>';
    }).join('')+'</table>'
    +'<div class="hint" style="margin-top:6px">Red share = under half a fair share; amber = under fair; green = at or above. "Missing" = fair share − what you sell now. Big pies where you\'re red are where to push first (stock, price, Buy Box).</div></div>';

  // Not carried: biggest fair shares
  const opp=d.listings.filter(l=>!l.carried && l.pie && l.pie.fair>=20).sort((a,b)=>b.pie.fair-a.pie.fair).slice(0,30);
  if(opp.length) h+='<div class="box" style="overflow-x:auto"><b>Listings you don\'t carry with the biggest fair share</b><div class="hint">Top '+opp.length+' by what a fair share would be (20+/mo).</div>'
    +'<table style="width:100%;border-collapse:collapse;font-size:13px;min-width:760px;margin-top:6px"><tr class="hint" style="text-transform:uppercase;font-size:11px"><td style="padding:6px 8px">Listing</td><td style="padding:6px 8px;text-align:right">Listing sells / mo</td><td style="padding:6px 8px;text-align:right">Amazon</td><td style="padding:6px 8px;text-align:right">Pie / mo</td><td style="padding:6px 8px;text-align:right">3P sellers</td><td style="padding:6px 8px;text-align:right">Fair / mo</td><td style="padding:6px 8px;text-align:right">Price</td></tr>'
    +opp.map(l=>'<tr><td style="padding:6px 8px;border-top:1px solid #eef2f6;min-width:260px">'+amzLinkSized(l.asin, l.title)+'<div class="hint">'+asinChip(l.asin)+(l.brand?' · '+esc(l.brand):'')+'</div></td><td style="'+td+'">'+n(l.pie.units)+'</td><td style="'+td+'">'+Math.round(l.pie.amazonPct)+'%</td><td style="'+td+'">'+n(l.pie.pie)+'</td><td style="'+td+'">'+l.pie.sellers3P+'</td><td style="'+td+';font-weight:700">'+n(l.pie.fair)+'</td><td style="'+td+'">'+(l.pie.price!=null?'$'+Number(l.pie.price).toFixed(2):'—')+'</td></tr>').join('')
    +'</table></div>';
  box.innerHTML=h;
}
// ============================================================
// ITEM LOCATIONS: every bottle and its pallet spot, the rack layout, and
// suggested spots that keep duo partners side by side (lib/locations.js on
// the server). Suggestions are only saved when you apply them.
// ============================================================
let _il=null, _ilSug=null;
function ilState(){ const D={view:'list',filter:'all',q:'',stocked:true,idleDays:30}; try{ return Object.assign(D, JSON.parse(localStorage_get('itemLocs')||'{}')); }catch(e){ return D; } }
function ilSet(k,v){ const st=ilState(); st[k]=v; localStorage_set('itemLocs', JSON.stringify(st)); renderItemLocs(); }
function loadItemLocs(){
  const box=document.getElementById('itemLocsBody'); box.innerHTML='<div class="box hint">Loading…</div>';
  api('/api/item-locations').then(d=>{ if(!d||!d.ok){ box.innerHTML='<div class="box" style="color:#c0392b">'+esc((d&&d.error)||'Could not load')+'</div>'; return; } _il=d; renderItemLocs(); loadLocations(); ilLoadIdle(); })
    .catch(e=>{ box.innerHTML='<div class="box" style="color:#c0392b">Could not load: '+esc(e.message)+'</div>'; });
}
// Product photo for the location screens; a box when there's no image yet.
function ilImg(it, size){
  return it.image
    ? '<img src="'+esc(it.image)+'" loading="lazy" alt="" onerror="this.replaceWith(Object.assign(document.createElement(\'div\'),{textContent:\'📦\',style:\'font-size:'+Math.round(size/2)+'px\'}))" style="width:'+size+'px;height:'+size+'px;object-fit:contain;background:#fff;border:1px solid #e2e8f0;border-radius:8px">'
    : '<div style="width:'+size+'px;height:'+size+'px;display:flex;align-items:center;justify-content:center;font-size:'+Math.round(size/2.5)+'px;background:#f7f9fb;border:1px solid #e2e8f0;border-radius:8px">📦</div>';
}
// Spots empty for N+ days, with replacements (owner only — ranked by sales).
function ilLoadIdle(){
  const days=ilState().idleDays||30;
  ownerApi('/api/item-locations/idle?days='+days).then(d=>{ window._ilIdle=(d&&d.ok)?d:null; renderItemLocs(); }).catch(()=>{ window._ilIdle=null; });
}
function ilIdleDays(loc){ const u=_il&&_il.usage&&_il.usage[loc]; return u&&u.emptySince?Math.floor((Date.now()-new Date(u.emptySince).getTime())/86400000):null; }
function ilIdleBox(){
  const d=window._ilIdle, st=ilState(); if(!d) return '';
  const inp='<label class="hint">Alert after <input type="number" min="1" max="365" value="'+(st.idleDays||30)+'" onchange="ilSet(\'idleDays\',Math.max(1,parseInt(this.value)||30));ilLoadIdle()" class="qtyin" style="width:56px;padding:4px"> days empty</label>';
  if(!d.spots.length) return '<div class="box" style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center"><span class="hint">⏳ No spot has been empty for '+d.days+'+ days. (Tracking started when this feature went live.)</span>'+inp+'</div>';
  return '<div class="box" style="background:#fff4e5;border:1px solid #e0a33a"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center"><b style="font-size:15px">⏳ '+d.spots.length+' spot'+(d.spots.length>1?'s have':' has')+' been empty '+d.days+'+ days — put something that sells there?</b>'+inp+'</div>'
    +d.spots.map(sp=>'<div style="border-top:1px solid #f0d9b5;margin-top:8px;padding-top:8px"><b style="font-size:15px">'+esc(sp.location)+'</b> <span class="hint">empty '+sp.days+' days'
      +(sp.occupants.length?' · assigned to '+sp.occupants.map(o=>esc(String(o.name).slice(0,40))+' ('+o.onhand+' on hand)').join(', '):' · nothing assigned')+'</span>'
      +'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">'
      +(sp.candidates.length?sp.candidates.map(c=>'<button onclick="ilPutHere(\''+esc(sp.location)+'\',\''+esc(c.asin)+'\')" title="'+esc(c.name)+'" style="display:flex;gap:8px;align-items:center;text-align:left;border:1px solid '+(c.kind==='nospot'?'#008296':'#cfd8e3')+';background:#fff;border-radius:8px;padding:6px 8px;cursor:pointer;max-width:320px">'
          +ilImg(c,44)+'<span style="font-size:12px;line-height:1.25"><b>'+esc(String(c.name).slice(0,44))+'</b><br>'
          +'<span style="color:'+(c.kind==='nospot'?'#008296':'#5a6472')+'">'+(c.kind==='nospot'?'no spot yet · '+c.onhand+' on hand':'fast seller · now at '+esc(c.from))+'</span>'
          +(c.perMonth?' · <b>'+c.perMonth+'/mo</b>':'')+(c.besidePartner?' · <b style="color:#c0392b">◆ beside its duo partner</b>':'')+'</span></button>').join('')
        :'<span class="hint">No bottles with stock are waiting for a spot.</span>')
      +'</div></div>').join('')
    +'<div class="hint" style="margin-top:8px">Tap one to put it on that spot. Bottles still assigned there with 0 on hand lose the spot. Bottles without a spot come first (best sellers first); a bottle whose duo partner sits right beside the spot goes to the top.</div></div>';
}
function ilPutHere(loc, asin){
  const d=window._ilIdle, sp=d&&d.spots.find(x=>x.location===loc); if(!sp) return;
  const c=sp.candidates.find(x=>x.asin===asin)||{name:asin};
  const out=sp.occupants.filter(o=>o.asin!==asin);
  if(!confirm('Put '+c.name+' on '+loc+'?'+(c.kind==='fast'&&c.from?'\nIt moves from '+c.from+'.':'')+(out.length?'\n'+out.map(o=>o.name).join(', ')+' ('+out.map(o=>o.onhand).join(', ')+' on hand) will lose this spot.':''))) return;
  const setLoc=(a,l)=>api('/api/location',{method:'POST',body:JSON.stringify({asin:a, location:l})}).then(r=>{ if(!r||r.ok===false||r.error) throw new Error((r&&r.error)||'Could not save'); return r; });
  out.reduce((p,o)=>p.then(()=>setLoc(o.asin,'')), Promise.resolve())
    .then(()=>setLoc(asin, loc))
    .then(()=>{ toast('Saved: '+loc); loadItemLocs(); })
    .catch(e=>{ toast('Could not save: '+e.message,true); loadItemLocs(); });
}
const ilPos=l=>{ const m=String(l||'').match(/^([A-Z])-(\d+)$/); return m?{r:m[1],n:+m[2]}:null; };
const ilNext=(a,b)=>{ const x=ilPos(a), y=ilPos(b); return x&&y&&x.r===y.r&&Math.abs(x.n-y.n)===1; };
function renderItemLocs(){
  const d=_il, st=ilState(), box=document.getElementById('itemLocsBody'); if(!d) return;
  const sug={}; (_ilSug&&_ilSug.assignments||[]).forEach(a=>sug[a.asin]=a);
  const locOf=a=>{ const it=d.items.find(x=>x.asin===a); return (sug[a]&&sug[a].on!==false&&sug[a].location)||(it&&it.location)||null; };
  const assigned=d.items.filter(x=>x.location).length, stocked=d.items.filter(x=>x.onhand>0||x.transit>0), stockedNo=stocked.filter(x=>!x.location).length;
  const rowsTxt=Object.entries(d.rows).map(([r,n])=>r+'-1…'+r+'-'+n).join(' · ');
  let h='<div class="box"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-start"><div><b style="font-size:16px">📍 Item Locations</b>'
    +'<div class="hint">Every bottle and its pallet spot. <b>'+assigned+'</b> of '+d.items.length+' have a spot'+(stockedNo?' · <b style="color:#c0392b">'+stockedNo+'</b> with stock have none':'')+'. Rack: '+esc(rowsTxt)+' ('+d.slots.length+' spots).</div></div>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap">'
      +'<button class="action" onclick="ilSuggest()" style="background:#008296">💡 Suggest locations</button>'
      +'<button class="action" onclick="ilPrint()" style="background:#0d4450">🖨 Print list</button>'
      +'<button class="action" onclick="ilClearAll()" style="background:#c0392b">Clear all locations</button></div></div>'
    // layout editor
    +'<details style="margin-top:10px"'+(Object.keys(d.rows).join()==='A,B'&&d.slots.length===40?' open':'')+'><summary style="cursor:pointer;font-weight:700">Rack layout (new warehouse? set your rows here)</summary>'
      +'<div class="hint" style="margin:6px 0">One letter per row of pallet spots, and how many spots in that row. Spots are named row-number: A-1, A-2 … Duo partners are kept next to each other in the same row. <b>L turn</b>: for an L-shaped row, how many spots go up the side before it turns right — e.g. row A with L turn 4 = A-1…A-4 up the left side, then A-5, A-6… along the top. Leave 0 for a straight row.</div>'
      +'<div id="ilRows" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
      +Object.entries(d.rows).map(([r,n])=>'<span class="ilRow" style="display:inline-flex;gap:4px;align-items:center;background:#f7f9fb;border:1px solid #e2e8f0;border-radius:8px;padding:4px 8px"><input class="ilLetter" value="'+esc(r)+'" maxlength="1" style="width:30px;padding:5px;text-transform:uppercase;font-weight:800;text-align:center"> × <input type="number" class="qtyin" min="1" max="200" value="'+n+'" style="width:64px;padding:5px"> <span class="hint" title="L-shaped row: how many spots go up the side before it turns right (0 = straight)">L turn</span> <input type="number" class="qtyin" min="0" max="199" value="'+((d.bends||{})[r]||0)+'" style="width:52px;padding:5px"> <button onclick="this.parentNode.remove()" title="Remove row" style="background:none;border:0;color:#c0392b;cursor:pointer;font-size:16px">✕</button></span>').join('')
      +'</div><div style="margin-top:8px;display:flex;gap:8px"><button class="action" onclick="ilAddRow()" style="background:#5a6472;padding:6px 12px">+ Add row</button><button class="action" onclick="ilSaveLayout()" style="background:#008296;padding:6px 12px">Save layout</button></div></details>'
    // controls
    +'<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px;align-items:center">'
      +'<span style="display:inline-flex;border:1px solid #cfd8e3;border-radius:8px;overflow:hidden">'+['list','map'].map(v=>'<button onclick="ilSet(\'view\',\''+v+'\')" style="border:0;padding:6px 12px;cursor:pointer;font-weight:700;'+(st.view===v?'background:#0d4450;color:#fff':'background:#fff;color:#0d4450')+'">'+(v==='list'?'List':'Rack map')+'</button>').join('')+'</span>'
      +'<select onchange="ilSet(\'filter\',this.value)" style="padding:6px">'+[['all','All bottles'],['none','No spot yet'],['has','Has a spot'],['duo','Duo bottles only']].map(([v,t])=>'<option value="'+v+'"'+(st.filter===v?' selected':'')+'>'+t+'</option>').join('')+'</select>'
      +'<label class="hint"><input type="checkbox" '+(st.stocked?'checked':'')+' onchange="ilSet(\'stocked\',this.checked)"> Only bottles with stock (on hand or on the way)</label>'
      +'<input placeholder="Search name, ASIN, spot" value="'+esc(st.q)+'" oninput="window._ilQ=this.value;clearTimeout(window._ilT);window._ilT=setTimeout(()=>ilSet(\'q\',window._ilQ),300)" style="padding:6px;min-width:220px">'
    +'</div></div>';
  h+=ilIdleBox();
  // suggestions bar
  if(_ilSug){
    const on=_ilSug.assignments.filter(a=>a.on!==false);
    h+='<div class="box" style="background:#fff6bf;border:1px solid #d4a500"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center"><div><b>💡 '+_ilSug.assignments.length+' suggested spots</b> — yellow below. Untick any you don\'t want, or type your own spot instead.'
      +(_ilSug.unplaced.length?'<div style="color:#c0392b;margin-top:4px">'+_ilSug.unplaced.length+' didn\'t fit — add spots or a row to the rack layout: '+esc(_ilSug.unplacedNames.slice(0,6).join(', '))+(_ilSug.unplaced.length>6?'…':'')+'</div>':'')+'</div>'
      +'<div style="display:flex;gap:8px"><button class="action" onclick="ilApply()" style="background:#008296">✓ Apply '+on.length+'</button><button class="action" onclick="_ilSug=null;renderItemLocs()" style="background:#5a6472">Discard</button></div></div></div>';
  }
  // filter rows
  const q=(st.q||'').toLowerCase();
  let rows=d.items.filter(it=>{
    if(st.stocked && !(it.onhand>0||it.transit>0) && !it.location && !sug[it.asin]) return false;
    const L=locOf(it.asin);
    if(st.filter==='none' && L) return false;
    if(st.filter==='has' && !L) return false;
    if(st.filter==='duo' && !it.partners.length) return false;
    if(q && !((it.name||'').toLowerCase().includes(q)||(it.sku||'').toLowerCase().includes(q)||it.asin.toLowerCase().includes(q)||String(L||'').toLowerCase().includes(q))) return false;
    return true;
  });
  const key=l=>{ const p=ilPos(l); return p?p.r.charCodeAt(0)*1000+p.n:1e9; };
  rows.sort((a,b)=>key(locOf(a.asin))-key(locOf(b.asin))||String(a.name).localeCompare(String(b.name)));
  h+='<datalist id="ilSlots">'+d.slots.map(x=>'<option value="'+x+'">').join('')+'</datalist>';
  h+=st.view==='map'?ilMap(d, locOf, sug):ilList(rows, locOf, sug);
  box.innerHTML=h;
}
function ilList(rows, locOf, sug){
  const td='padding:6px 8px;border-top:1px solid #eef2f6';
  return '<div class="box" style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13px;min-width:820px"><tr class="hint" style="font-size:11px;text-transform:uppercase"><td style="padding:6px 8px">Spot</td><td style="padding:6px 8px">Photo</td><td style="padding:6px 8px">Product</td><td style="padding:6px 8px;text-align:right">On hand</td><td style="padding:6px 8px">Duo partner(s)</td></tr>'
    +rows.map(it=>{
      const s=sug[it.asin], L=locOf(it.asin);
      const cell=s?'<label style="display:flex;gap:6px;align-items:center;cursor:pointer" title="'+esc(s.reason||'')+'"><input type="checkbox" '+(s.on!==false?'checked':'')+' onchange="_ilSug.assignments.find(x=>x.asin===\''+esc(it.asin)+'\').on=this.checked;renderItemLocs()"><b style="font-size:15px">'+esc(s.location)+'</b><span class="hint" style="font-size:10px">suggested</span></label>'
        :'<input list="ilSlots" value="'+esc(it.location||'')+'" placeholder="—" onchange="ilSetLoc(\''+esc(it.asin)+'\',this)" style="width:78px;padding:5px;font-weight:800;'+(it.location&&!it.onRack?'border-color:#c0392b':'')+'" title="'+(it.location&&!it.onRack?'Not on the rack map any more':'Type a spot like A-6, or clear it')+'">';
      const parts=it.partners.map(p=>{ const pl=locOf(p.asin), ok=L&&pl&&ilNext(L,pl);
        return '<div style="white-space:nowrap"><b style="color:'+(ok?'#1e8449':pl?'#b7791f':'#8a97a6')+'">'+(pl?esc(pl):'no spot')+(ok?' ✓':pl&&L?' ⚠':'')+'</b> '+esc(String(p.name||p.asin).slice(0,48))+'<span class="hint"> · '+esc(String(p.duoName||'duo').slice(0,30))+'</span></div>'; }).join('');
      const idle=L?ilIdleDays(L):null, thr=ilState().idleDays||30;
      return '<tr style="'+(s&&s.on!==false?'background:#fff9d6':'')+'"><td style="'+td+';vertical-align:middle">'+cell+(idle!=null&&idle>=1?'<div style="font-size:10px;font-weight:700;color:'+(idle>=thr?'#c0392b':'#b7791f')+'">empty '+idle+'d</div>':'')+'</td><td style="'+td+';width:128px">'+ilImg(it,120)+'</td>'
        +'<td style="'+td+';min-width:260px"><b>'+amzLink(it.asin,it.name)+'</b><div class="hint">'+asinChip(it.asin)+'</div></td>'
        +'<td style="'+td+';text-align:right;font-weight:700">'+it.onhand+(it.transit?'<div class="hint" style="font-weight:400">+'+it.transit+' on the way</div>':'')+'</td>'
        +'<td style="'+td+';font-size:12px">'+(parts||'<span class="hint">single</span>')+'</td></tr>';
    }).join('')+'</table><div class="hint" style="margin-top:6px">✓ = duo partner right next to it · ⚠ = partner is elsewhere. Type a spot to change it (saved right away); clear it to remove.</div></div>';
}
// Rack map drawn the way the rows stand. A row with a bend of K is an L:
// spots 1..K go up the left side (1 at the bottom, K at the top, facing
// right), then K+1… run to the right from the corner, facing you — the
// owner's row A: A-1..A-4 up the side, A-5, A-6, A-7… along the top.
function ilSpot(k, its, sug, face){
  const isSug=its.some(it=>sug[it.asin]&&sug[it.asin].on!==false);
  return '<div style="border:1px solid '+(its.length?'#cfd8e3':'#e6ebf1')+';border-radius:8px;padding:6px;min-height:58px;font-size:11px;background:'+(isSug?'#fff9d6':its.length?'#fff':'#f7f9fb')+'">'
    +'<div style="display:flex;justify-content:space-between;align-items:center"><b style="font-size:13px">'+k+'</b>'+((()=>{ const n=ilIdleDays(k), thr=ilState().idleDays||30; return n!=null&&n>=1?'<span style="font-size:10px;font-weight:800;color:'+(n>=thr?'#c0392b':'#b7791f')+'">empty '+n+'d</span>':''; })())+(face?'<span class="hint" title="Faces this way" style="font-size:14px">'+face+'</span>':'')+'</div>'
    +its.map(it=>'<div title="'+esc(it.name)+'" style="margin-top:4px;line-height:1.2;text-align:center">'+ilImg(it,96)+'<div style="text-align:left;margin-top:3px">'+(it.partners.length?'<span style="color:#c0392b;font-weight:800">◆</span> ':'')+esc(String(it.name).slice(0,40))+'<div class="hint" style="font-size:10px">'+esc(it.asin)+' · '+it.onhand+' on hand</div></div></div>').join('')
    +'</div>';
}
function ilMap(d, locOf, sug){
  const at={}; d.items.forEach(it=>{ const L=locOf(it.asin); if(L) (at[L]=at[L]||[]).push(it); });
  const W=150;
  let h='<div class="box" style="overflow-x:auto">';
  for(const [r,n] of Object.entries(d.rows)){
    const k=(d.bends||{})[r]||0, spot=i=>ilSpot(r+'-'+i, at[r+'-'+i]||[], sug, k?(i<=k?'→':'↓'):'');
    h+='<div style="font-weight:900;margin:12px 0 4px">Row '+esc(r)+(k?' <span class="hint" style="font-weight:400">— '+r+'-1…'+r+'-'+k+' up the side, then '+r+'-'+(k+1)+'…'+r+'-'+n+' to the right</span>':'')+'</div>';
    if(!k){
      h+='<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax('+W+'px,1fr));gap:6px">';
      for(let i=1;i<=n;i++) h+=spot(i);
      h+='</div>'; continue;
    }
    // L: column 1 holds 1..k (k on top); the top line holds k+1..n.
    const across=n-k;
    h+='<div style="display:grid;grid-template-columns:'+W+'px 18px repeat('+across+','+W+'px);grid-auto-rows:auto;gap:6px;width:max-content">';
    for(let i=k;i>=1;i--) h+='<div style="grid-column:1;grid-row:'+(k-i+1)+'">'+spot(i)+'</div>';
    for(let j=1;j<=across;j++) h+='<div style="grid-column:'+(j+2)+';grid-row:1">'+spot(k+j)+'</div>';
    if(k>1) h+='<div style="grid-column:3 / span '+across+';grid-row:2 / span '+(k-1)+';border:2px dashed #e2e8f0;border-radius:10px;display:flex;align-items:center;justify-content:center;color:#b8c2cf;font-weight:700;min-height:60px">floor / aisle — you stand here facing '+r+'-'+(k+1)+'</div>';
    h+='</div>';
  }
  const off=d.items.filter(it=>it.location&&!it.onRack);
  if(off.length) h+='<div class="hint" style="margin-top:10px;color:#c0392b">Not on the rack map ('+off.length+'): '+off.map(it=>esc(it.location)+' '+esc(String(it.name).slice(0,30))).join(' · ')+'</div>';
  return h+'<div class="hint" style="margin-top:8px"><span style="color:#c0392b;font-weight:800">◆</span> = part of a duo · yellow = suggested, not saved yet · → ↓ = which way the spot faces. Set a row\'s L turn in Rack layout.</div></div>';
}
function ilSetLoc(asin, el){
  const v=el.value.trim();
  api('/api/location',{method:'POST',body:JSON.stringify({asin, location:v})}).then(d=>{
    if(!d||d.ok===false||d.error){ toast(esc((d&&d.error)||'Could not save'),true); el.style.borderColor='#c0392b'; return; }
    const it=_il.items.find(x=>x.asin===asin); if(it){ it.location=d.location; it.onRack=true; }
    toast(d.location?'Saved: '+d.location:'Spot cleared'); renderItemLocs();
  }).catch(e=>toast('Could not save: '+e.message,true));
}
function ilSuggest(){
  const st=ilState();
  api('/api/item-locations/suggest',{method:'POST',body:JSON.stringify({onlyStocked:st.stocked})}).then(d=>{
    if(!d||!d.ok){ toast('Could not suggest: '+((d&&d.error)||'server error'),true); return; }
    if(!d.assignments.length && !d.unplaced.length){ toast('Everything already has a spot'); return; }
    _ilSug=d; renderItemLocs();
  }).catch(e=>toast('Could not suggest: '+e.message,true));
}
function ilApply(){
  const on=_ilSug.assignments.filter(a=>a.on!==false).map(a=>({asin:a.asin, location:a.location}));
  if(!on.length){ toast('Nothing ticked'); return; }
  if(!confirm('Save '+on.length+' spots?')) return;
  ownerApi('/api/item-locations/apply',{method:'POST',body:JSON.stringify({assignments:on})}).then(d=>{
    if(!d||d.ok===false){ toast('Could not apply: '+((d&&d.error)||'server error'),true); return; }
    toast('Saved '+d.applied+' spots'); _ilSug=null; loadItemLocs();
  }).catch(e=>toast('Could not apply: '+e.message,true));
}
function ilClearAll(){
  if(!confirm('Remove EVERY bottle\'s spot? Use this when moving to a new warehouse. It can\'t be undone.')) return;
  ownerApi('/api/item-locations/clear',{method:'POST'}).then(d=>{
    if(!d||d.ok===false){ toast('Could not clear: '+((d&&d.error)||'server error'),true); return; }
    toast('Cleared '+d.cleared+' spots'); _ilSug=null; loadItemLocs();
  }).catch(e=>toast('Could not clear: '+e.message,true));
}
function ilAddRow(){
  const used=[...document.querySelectorAll('#ilRows .ilRow input:first-child')].map(i=>i.value.toUpperCase());
  const next=[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find(c=>!used.includes(c))||'';
  const sp=document.createElement('span'); sp.className='ilRow'; sp.style.cssText='display:inline-flex;gap:4px;align-items:center;background:#f7f9fb;border:1px solid #e2e8f0;border-radius:8px;padding:4px 8px';
  sp.innerHTML='<input class="ilLetter" value="'+next+'" maxlength="1" style="width:30px;padding:5px;text-transform:uppercase;font-weight:800;text-align:center"> × <input type="number" class="qtyin" min="1" max="200" value="20" style="width:64px;padding:5px"> <span class="hint" title="L-shaped row: how many spots go up the side before it turns right (0 = straight)">L turn</span> <input type="number" class="qtyin" min="0" max="199" value="0" style="width:52px;padding:5px"> <button onclick="this.parentNode.remove()" title="Remove row" style="background:none;border:0;color:#c0392b;cursor:pointer;font-size:16px">✕</button>';
  document.getElementById('ilRows').appendChild(sp);
}
function ilSaveLayout(){
  const rows={}, bends={};
  for(const sp of document.querySelectorAll('#ilRows .ilRow')){ const [a,b,c]=sp.querySelectorAll('input'); const r=a.value.trim().toUpperCase(); if(r){ rows[r]=parseInt(b.value,10); const k=parseInt(c&&c.value,10); if(k>0) bends[r]=k; } }
  ownerApi('/api/rack-layout',{method:'POST',body:JSON.stringify({rows, bends})}).then(d=>{
    if(!d||d.ok===false){ toast('Could not save: '+((d&&d.error)||'server error'),true); return; }
    toast('Rack saved: '+d.slots+' spots'+(d.offMap?' · '+d.offMap+' bottles are on spots that no longer exist':''));
    if(d.offMap) alert(d.offMap+' bottles have spots that aren\'t on the new rack map. They\'re listed with a red border — give them new spots, or use Clear all locations and Suggest.');
    loadLocations(); loadItemLocs();
  }).catch(e=>toast('Could not save: '+e.message,true));
}
function ilPrint(){
  const d=_il; if(!d) return;
  const rows=d.items.filter(it=>it.location).sort((a,b)=>{ const x=ilPos(a.location)||{r:'~',n:0}, y=ilPos(b.location)||{r:'~',n:0}; return x.r.localeCompare(y.r)||x.n-y.n; });
  const w=window.open('','_blank'); if(!w){ alert('Allow pop-ups to print.'); return; }
  w.document.write('<html><head><title>Item Locations</title><style>body{font-family:Arial,sans-serif;font-size:12px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:4px 6px;text-align:left}th{background:#eee}.loc{font-weight:bold;font-size:14px;white-space:nowrap}</style></head><body><h2>Item Locations — '+new Date().toLocaleDateString()+'</h2><table><tr><th>Spot</th><th>Photo</th><th>Product</th><th>ASIN</th><th>On hand</th><th>Duo partner</th></tr>'
    +rows.map(it=>'<tr><td class="loc">'+esc(it.location)+'</td><td>'+(it.image?'<img src="'+esc(it.image)+'" style="width:70px;height:70px;object-fit:contain">':'')+'</td><td>'+esc(it.name||'')+'</td><td>'+esc(it.asin)+'</td><td>'+it.onhand+'</td><td>'+it.partners.map(p=>esc((p.location||'—')+' '+String(p.name||'').slice(0,30))).join('<br>')+'</td></tr>').join('')
    +'</table></body></html>');
  w.document.close(); w.focus();
  // wait for the photos before printing
  const imgs=[...w.document.images]; Promise.all(imgs.map(i=>i.complete?1:new Promise(r=>{i.onload=i.onerror=r;}))).then(()=>w.print());
}
// The order list to share (owner 11/17: "add more data … so i can share it
// with our partner and he can clearly see what's going on … 3p avg sold/mo,
// revenue / mo, days covered and a formula that shows, if you order 60
// units, you will get this many days of coverage … order and rec order, what's
// the diff? very confusing … maybe a PDF with graphs, so it looks
// professional"). One set of numbers per bottle feeds both the download and
// the report, worked out the same way as the screen:
//   Planned sales / day = the screen's demand × "Plan on %" (Order's basis),
//   Days covered = (warehouse + at Amazon + on the way) ÷ that,
//   Order = SmartScout basis, Rec. order = the learned blend (recBlend), each
//   enough for the lead time + target days, less what we have.
//   3P avg / mo = the other sellers' average (their SmartScout files), in
//   bottles; Revenue / mo = per listing, that average × its price, a duo's
//   split between its bottles.
function orderShareRows(){
  const C=window._orderCtx||{}, pf=C.pf||1, others=(C.selCols||[]).filter(c=>!c.isUs);
  const avgOf=sel=>{ const v=others.map(c=>(sel||{})[c.abbr]).filter(x=>x!=null); return v.length?v.reduce((a,b)=>a+b,0)/v.length:null; };
  return (window._orderRows||[]).map(r=>{
    let rev=null;
    for(const ln of (r.lines||[])){
      const l=ln.l, a=avgOf(l.ssSellers); if(a==null||l.price==null) continue;
      const tot=(l.components||[]).reduce((n,c)=>n+(c.per||1),0)||1;
      rev=(rev||0)+a*l.price*(ln.per||1)/tot;
    }
    const recDay=r.recPerDay||null;
    return { r, cosmo:(r.cosmo||[]).join(' / '), name:r.name||r.asin, asin:r.asin, price:r.price, profit:r.profit, unitCost:r.unitCost,
      avg3:avgOf(r.sel), ours:r.pace!=null?r.pace*30:null, rev, wh:r.onhand||0, amz:r.atAmz||0, way:r.way||0, have:r.have,
      perDay:r.perDay, planMo:r.perDay*30, recDay, cover:r.cover, qty:r.qty, rec:r.recQty,
      afterQty:r.perDay>0?(r.have+r.qty)/r.perDay:null, afterRec:recDay&&r.recQty!=null?(r.have+r.recQty)/recDay:null };
  });
}
const ORDER_EXPLAIN=[
  'Order = enough to last the lead time plus the target days, if this listing sells the SmartScout way (the share you picked on the screen).',
  'Rec. order = the same, but with the app\'s best estimate: a blend of our own sales, Keepa × our Buy Box share and an even split of the listing, weighted by which has been most accurate.',
  'Both plan on the "Plan on %" of expected sales and take off what we already have (warehouse + at Amazon + on the way).',
  'Days covered = units we have ÷ planned sales per day. Days with N more units = (units we have + N) ÷ planned sales per day.'];
function ordersCsv(){
  const q=v=>/[",\n]/.test(String(v))?'"'+String(v).replace(/"/g,'""')+'"':String(v);
  const R=orderShareRows(), C=window._orderCtx||{}, st=C.st||{};
  const f2=v=>v==null?'':Number(v).toFixed(2), f0=v=>v==null?'':Math.round(v);
  const cols=['Cosmo #','Product','ASIN','Price','Net profit / unit','Unit cost','3P avg sold / mo','Our sales / mo','Revenue / mo (3P avg)',
    'Warehouse','At Amazon','On the way','Total stock','Planned sales / day','Days covered now','Order qty','Days after Order','Rec. order qty','Days after Rec. order',
    'Days with +60','Days with +120','Your qty','Days with your qty','Cost of your qty'];
  const L=n=>{ let s=''; n++; while(n>0){ const m=(n-1)%26; s=String.fromCharCode(65+m)+s; n=Math.floor((n-1)/26); } return s; };
  const col=k=>L(cols.indexOf(k));
  const lines=[cols.map(q).join(',')];
  R.forEach((x,i)=>{
    const row=i+2, tot=col('Total stock')+row, rate=col('Planned sales / day')+row, yours=col('Your qty')+row;
    const days=add=>'=IFERROR(ROUND(('+tot+'+'+add+')/'+rate+',0),"")';
    lines.push([q(x.cosmo),q(x.name),x.asin,f2(x.price),f2(x.profit),f2(x.unitCost),f0(x.avg3),f0(x.ours),f0(x.rev),
      x.wh,x.amz,x.way,x.have,x.perDay>0?x.perDay.toFixed(3):'',f0(x.cover),x.qty,f0(x.afterQty),x.rec==null?'':x.rec,f0(x.afterRec),
      q(days(60)),q(days(120)),x.qty,q(days(yours)),q(x.unitCost!=null?'=ROUND('+yours+'*'+col('Unit cost')+row+',2)':'')].join(','));
  });
  const last=R.length+1;
  lines.push(['','TOTAL','','','','','','',q('=SUM('+col('Revenue / mo (3P avg)')+'2:'+col('Revenue / mo (3P avg)')+last+')'),'','','','','','',q('=SUM('+col('Order qty')+'2:'+col('Order qty')+last+')'),'',q('=SUM('+col('Rec. order qty')+'2:'+col('Rec. order qty')+last+')'),'','','',q('=SUM('+col('Your qty')+'2:'+col('Your qty')+last+')'),'',q('=SUM('+col('Cost of your qty')+'2:'+col('Cost of your qty')+last+')')].join(','));
  lines.push('');
  lines.push(q('Lead time '+(C.lead||'?')+' days (Cosmoprof '+st.cosmoDays+' + prep '+st.prepDays+' + Amazon check-in '+st.amazonDays+') + target '+st.target+' days; planned on '+(st.planPct||100)+'% of expected sales.'));
  lines.push(q('Change "Your qty" on any line: "Days with your qty" and "Cost of your qty" update by themselves.'));
  ORDER_EXPLAIN.forEach(t=>lines.push(q(t)));
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob(['﻿'+lines.join('\r\n')],{type:'text/csv'}));
  a.download='cosmoprof-order-'+new Date().toISOString().slice(0,10)+'.csv';
  document.body.appendChild(a); a.click(); a.remove();
}
// The report: a page of its own (new window) to present or save as a PDF.
// Quantities can be changed on it (and set to Order or Rec. order in one tap);
// days covered, cost, the totals and the chart follow. Nothing is saved.
function orderReport(){
  const R=orderShareRows(); if(!R.length){ toast('Nothing to order in this list',true); return; }
  const C=window._orderCtx||{}, st=C.st||{};
  const w=window.open('','_blank'); if(!w){ alert('Allow pop-ups to open the report.'); return; }
  // Short name + size (owner's rule: never cut a name before its size); the
  // charts shorten the name part only.
  const parts=x=>{ const full=String(x.name||x.asin), size=listingSize(full); let sh=full.split(',')[0].trim(); if(sh.length<12) sh=full; return {sh, size:size&&!sh.includes(size)?size:''}; };
  const data=R.map(x=>({cosmo:x.cosmo,name:parts(x).sh+(parts(x).size?' · '+parts(x).size:''),short:parts(x).sh,size:parts(x).size,asin:x.asin,price:x.price,profit:x.profit,unitCost:x.unitCost,avg3:x.avg3,ours:x.ours,rev:x.rev,have:x.have,wh:x.wh,amz:x.amz,way:x.way,perDay:x.perDay,cover:x.cover,qty:x.qty,rec:x.rec}));
  const meta={date:new Date().toLocaleDateString('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric'}),lead:C.lead,target:st.target,cosmo:st.cosmoDays,prep:st.prepDays,amazon:st.amazonDays,pct:st.planPct||100,horizon:C.horizon};
  const json=JSON.stringify({data,meta,explain:ORDER_EXPLAIN}).replace(/</g,'\\u003c');
  w.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Cosmoprof order · '+esc(meta.date)+'</title><meta name="viewport" content="width=device-width,initial-scale=1">'
    +'<style>'+ORDER_REPORT_CSS+'</style></head><body><div id="app"></div><script>window.__R='+json+';<\/script><script>('+orderReportPage.toString()+')();<\/script></body></html>');
  w.document.close(); w.focus();
}
const ORDER_REPORT_CSS=`
*{box-sizing:border-box}body{margin:0;background:#eef2f5;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#0b1f24}
.pg{max-width:1180px;margin:24px auto;background:#fff;border-radius:18px;padding:34px 38px;box-shadow:0 10px 30px -18px rgba(13,68,80,.35)}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;border-bottom:3px solid #0d4450;padding-bottom:16px}
.brand{display:flex;gap:12px;align-items:center}.mark{width:44px;height:44px;border-radius:11px;background:#f59e0b;color:#0d4450;font-weight:900;font-size:24px;display:grid;place-items:center}
h1{margin:0;font-size:26px;letter-spacing:-.4px}.sub{color:#5a6472;font-size:14px;margin-top:3px}
.tools{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.seg{display:inline-flex;background:#eef2f5;border-radius:999px;padding:3px}.seg button{border:0;background:none;padding:7px 14px;border-radius:999px;font-weight:700;cursor:pointer;color:#4a5a66}.seg button.on{background:#0d4450;color:#fff}
.btn{border:0;border-radius:999px;padding:9px 16px;font-weight:800;cursor:pointer;background:#6d3fc0;color:#fff}
.tiles{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin:20px 0}
.tile{background:#f5f8fa;border-radius:14px;padding:14px 16px}.tile .k{font-size:11.5px;font-weight:800;letter-spacing:.7px;color:#5a6472;text-transform:uppercase}.tile .v{font-size:26px;font-weight:850;margin-top:4px;letter-spacing:-.5px}.tile .x{font-size:12px;color:#8a97a6;margin-top:2px}
.t1{background:#e7f4f2}.t2{background:#e8f0fc}.t3{background:#f1ebfa}.t4{background:#fff5e0}
.grid2{display:grid;grid-template-columns:1.25fr 1fr;gap:18px;margin-bottom:18px}
.card{border:1px solid #e3e9ee;border-radius:14px;padding:16px 18px}.card h2{font-size:15px;margin:0 0 4px}.card .hint{font-size:12.5px;color:#8a97a6;margin-bottom:10px}
.how{background:#f7f9fb;border-radius:14px;padding:14px 18px;margin-bottom:18px;font-size:13.5px;line-height:1.55;color:#33424c}.how b{color:#0b1f24}.how ul{margin:6px 0 0;padding-left:18px}
table{width:100%;border-collapse:collapse;font-size:12.5px;table-layout:fixed}th{font-size:10px;letter-spacing:.4px;text-transform:uppercase;color:#5a6472;padding:7px 4px;border-bottom:2px solid #0d4450;text-align:center;vertical-align:bottom;line-height:1.25}
th:first-child,td:first-child{text-align:left}td{padding:7px 6px;border-bottom:1px solid #eef2f5;text-align:center;font-variant-numeric:tabular-nums}
th:first-child{width:23%}th:last-child{width:7.5%}td:last-child{white-space:nowrap}td.nm b{display:block;font-size:12.5px}td.nm span{color:#8a97a6;font-size:11px}
tr.tot td{font-weight:850;border-top:2px solid #0d4450;border-bottom:0;background:#f5f8fa}
input.q{width:70px;padding:5px;border:1.5px solid #cfd8df;border-radius:8px;text-align:center;font:inherit;font-weight:800}
.d{display:inline-block;min-width:44px;padding:2px 7px;border-radius:999px;font-weight:800}.d.r{background:#fdecea;color:#c0392b}.d.a{background:#fff5e0;color:#b45309}.d.g{background:#e7f6ec;color:#1e8449}
.foot{font-size:11.5px;color:#8a97a6;margin-top:14px}
@media (max-width:900px){.tiles{grid-template-columns:repeat(2,1fr)}.grid2{grid-template-columns:1fr}.pg{padding:20px}}
@media print{@page{size:landscape;margin:10mm}body{background:#fff}.pg{box-shadow:none;margin:0;max-width:none;padding:0}.tools{display:none}
 input.q{border:0;padding:0;width:auto;max-width:60px}.card,.how,.tiles,tr{break-inside:avoid}}
`;
// Runs inside the report window (no access to the app's functions).
function orderReportPage(){
  const {data,meta,explain}=window.__R, el=document.getElementById('app');
  const n0=v=>v==null||!isFinite(v)?'—':Math.round(v).toLocaleString(), $=v=>v==null||!isFinite(v)?'—':'$'+Math.round(v).toLocaleString(), $2=v=>v==null?'—':'$'+Number(v).toFixed(2);
  const E=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  let plan='qty'; data.forEach(x=>x.mine=x.qty);
  const days=(x,add)=>x.perDay>0?(x.have+add)/x.perDay:null;
  const badge=d=>d==null?'—':'<span class="d '+(d<meta.lead?'r':d<meta.horizon?'a':'g')+'">'+n0(d)+'d</span>';
  function bars(rows, val, max, color, label, extra){
    const W=560, rowH=22, H=rows.length*rowH+24, x0=230;
    const lbl=x=>{ const tail=x.size?' · '+x.size:'', room=40-tail.length; return (x.short.length>room?x.short.slice(0,Math.max(8,room-1))+'…':x.short)+tail; };
    const sx=v=>x0+(W-x0-46)*Math.min(1,(v||0)/(max||1));
    let g='<svg viewBox="0 0 '+W+' '+H+'" width="100%" role="img" aria-label="'+E(label)+'" style="font-family:inherit">';
    if(extra) g+=extra(sx,H);
    rows.forEach((x,i)=>{ const y=i*rowH+4, v=val(x);
      g+='<text x="'+(x0-8)+'" y="'+(y+14)+'" text-anchor="end" font-size="11" fill="#33424c">'+E(lbl(x))+'</text>';
      if(Array.isArray(v)){ g+='<rect x="'+x0+'" y="'+(y+3)+'" width="'+Math.max(1,sx(v[1])-x0)+'" height="14" rx="4" fill="#b9d2f3"/><rect x="'+x0+'" y="'+(y+3)+'" width="'+Math.max(1,sx(v[0])-x0)+'" height="14" rx="4" fill="'+color+'"/><text x="'+(sx(v[1])+5)+'" y="'+(y+14)+'" font-size="11" font-weight="700" fill="#0b1f24">'+n0(v[1])+'d</text>'; }
      else { g+='<rect x="'+x0+'" y="'+(y+3)+'" width="'+Math.max(1,sx(v)-x0)+'" height="14" rx="4" fill="'+color+'"/><text x="'+(sx(v)+5)+'" y="'+(y+14)+'" font-size="11" font-weight="700" fill="#0b1f24">'+$(v)+'</text>'; }
    });
    return g+'</svg>';
  }
  function paint(){
    const units=data.reduce((a,x)=>a+(x.mine||0),0), cost=data.reduce((a,x)=>a+(x.unitCost!=null?x.mine*x.unitCost:0),0), noCost=data.filter(x=>x.mine>0&&x.unitCost==null).length;
    const rev=data.reduce((a,x)=>a+(x.rev||0),0), lines=data.filter(x=>x.mine>0).length;
    const after=data.filter(x=>x.perDay>0&&x.mine>0).map(x=>days(x,x.mine)), med=after.length?after.sort((a,b)=>a-b)[Math.floor(after.length/2)]:null;
    const covRows=data.filter(x=>x.perDay>0).sort((a,b)=>(a.cover||0)-(b.cover||0)).slice(0,14);
    const maxD=Math.max(meta.horizon*1.3, ...covRows.map(x=>days(x,x.mine)||0));
    const revRows=data.filter(x=>x.rev>0).sort((a,b)=>b.rev-a.rev).slice(0,10), maxR=Math.max(1,...revRows.map(x=>x.rev));
    const line=(sx,H)=>'<line x1="'+sx(meta.horizon)+'" x2="'+sx(meta.horizon)+'" y1="0" y2="'+(H-14)+'" stroke="#1e8449" stroke-dasharray="4 3"/><text x="'+sx(meta.horizon)+'" y="'+(H-2)+'" text-anchor="middle" font-size="10" fill="#1e8449">goal '+meta.horizon+'d</text>';
    el.innerHTML='<div class="pg"><div class="top"><div class="brand"><div class="mark">E</div><div><h1>Cosmoprof order</h1><div class="sub">Elevate · '+E(meta.date)+' · lead time '+meta.lead+' days + target '+meta.target+' days · planned on '+meta.pct+'% of expected sales</div></div></div>'
      +'<div class="tools"><span class="seg"><button data-p="qty" class="'+(plan==='qty'?'on':'')+'">Use Order</button><button data-p="rec" class="'+(plan==='rec'?'on':'')+'">Use Rec. order</button><button data-p="mine" class="'+(plan==='mine'?'on':'')+'">My numbers</button></span><button class="btn" onclick="window.print()">⬇ Save as PDF</button></div></div>'
      +'<div class="tiles"><div class="tile t1"><div class="k">Units to order</div><div class="v">'+n0(units)+'</div><div class="x">'+lines+' products</div></div>'
      +'<div class="tile t2"><div class="k">Order cost</div><div class="v">'+$(cost)+'</div><div class="x">'+(noCost?noCost+' without a cost':'at our unit cost')+'</div></div>'
      +'<div class="tile t3"><div class="k">Revenue / month</div><div class="v">'+$(rev)+'</div><div class="x">these products, at the 3P average</div></div>'
      +'<div class="tile t4"><div class="k">Typical cover after</div><div class="v">'+(med==null?'—':n0(med)+' days')+'</div><div class="x">goal: '+meta.horizon+' days</div></div>'
      +'<div class="tile"><div class="k">Lead time</div><div class="v">'+meta.lead+' days</div><div class="x">Cosmoprof '+meta.cosmo+' · prep '+meta.prep+' · Amazon '+meta.amazon+'</div></div></div>'
      +'<div class="grid2"><div class="card"><h2>Days of stock: now and after this order</h2><div class="hint">Lowest cover first. Dark = what we have now, light = after the order. The dashed line is the goal (lead time + target).</div>'+bars(covRows,x=>[x.cover||0,days(x,x.mine)||0],maxD,'#1d64c8','Days covered now and after',line)+'</div>'
      +'<div class="card"><h2>Top revenue per month</h2><div class="hint">What each product sells for a month at the 3P sellers\' average × its price.</div>'+(revRows.length?bars(revRows,x=>x.rev,maxR,'#6d3fc0','Revenue per month'):'<div class="hint">No 3P averages yet.</div>')+'</div></div>'
      +'<div class="how"><b>How to read this</b><ul>'+explain.map(t=>'<li>'+E(t)+'</li>').join('')+'<li><b>+60 / +120</b> = the days of stock we\'d have if we ordered 60 or 120 units instead. Change any quantity in the table: everything on this page follows.</li></ul></div>'
      +'<table><thead><tr><th>Product</th><th>Price</th><th>Net / unit</th><th>3P avg / mo</th><th>Our sales / mo</th><th>Revenue / mo</th><th>Stock now</th><th>Days now</th><th>+60</th><th>+120</th><th>Order</th><th>Rec. order</th><th>This order</th><th>Days after</th><th>Cost</th></tr></thead><tbody>'
      +data.map((x,i)=>'<tr><td class="nm"><b>'+E(x.name)+'</b><span>'+E(x.asin)+(x.cosmo?' · Cosmo # '+E(x.cosmo):'')+'</span></td><td>'+$2(x.price)+'</td><td>'+$2(x.profit)+'</td><td>'+n0(x.avg3)+'</td><td>'+n0(x.ours)+'</td><td>'+$(x.rev)+'</td>'
        +'<td title="Warehouse '+x.wh+' · at Amazon '+x.amz+' · on the way '+x.way+'">'+n0(x.have)+'</td><td>'+badge(x.cover)+'</td><td>'+badge(days(x,60))+'</td><td>'+badge(days(x,120))+'</td><td>'+n0(x.qty)+'</td><td>'+n0(x.rec)+'</td>'
        +'<td><input class="q" type="number" min="0" data-i="'+i+'" value="'+(x.mine||0)+'"></td><td>'+badge(days(x,x.mine))+'</td><td>'+(x.unitCost!=null?$(x.mine*x.unitCost):'—')+'</td></tr>').join('')
      +'<tr class="tot"><td>Total</td><td></td><td></td><td></td><td></td><td>'+$(rev)+'</td><td></td><td></td><td></td><td></td><td>'+n0(data.reduce((a,x)=>a+(x.qty||0),0))+'</td><td>'+n0(data.reduce((a,x)=>a+(x.rec||0),0))+'</td><td>'+n0(units)+'</td><td></td><td>'+$(cost)+'</td></tr></tbody></table>'
      +'<div class="foot">Days: red = runs out before this order can arrive and be checked in ('+meta.lead+' days); amber = short of the goal; green = covered. Stock now = warehouse + at Amazon + on the way. Revenue counts a duo\'s sales half to each bottle. Prepared by Elevate.</div></div>';
    el.querySelectorAll('.seg button').forEach(b=>b.onclick=()=>{ plan=b.dataset.p; if(plan!=='mine') data.forEach(x=>x.mine=plan==='rec'?(x.rec||0):x.qty); paint(); });
    el.querySelectorAll('input.q').forEach(inp=>inp.onchange=()=>{ const v=Math.max(0,Math.round(Number(inp.value)||0)); data[+inp.dataset.i].mine=v; plan='mine'; paint(); });
  }
  paint();
}
