// Weekly Plan (Admin → Planning): the Monday buying plan (owner 1/1: "lets do
// weekly"). What to buy, what to send to Amazon, what to stop buying, and the
// order for the next Cosmoprof sale. Numbers from GET /api/weekly-plan
// (weekly-plan.js, lib/weekly-plan.js). Loaded when opened (needScreen). Reads
// only: nothing on this screen orders or ships.
let _wp=null, _wpTab='buy';
const WP_CSS=`#sub-weeklyplan{--wi:var(--k-ink,#0b1f24);--wm:var(--k-muted,#5a6773);--wl:var(--k-line,#e3e9ee);--wb:var(--k-brand,#0d4450);--wc:var(--b-card,#fff);color:var(--wi)}
#sub-weeklyplan .wtop{display:flex;flex-wrap:wrap;gap:12px 20px;align-items:end;justify-content:space-between;margin:4px 0 14px}
#sub-weeklyplan h2{margin:0;font-size:24px;letter-spacing:-.02em}#sub-weeklyplan .wsub{color:var(--wm);font-size:14px;margin-top:2px}
#sub-weeklyplan button{font:inherit;cursor:pointer}#sub-weeklyplan .wbtn{min-height:44px;padding:0 16px;border-radius:10px;border:1px solid var(--wl);background:var(--wc);color:var(--wi);font-weight:650}
#sub-weeklyplan .wbtn.main{background:var(--wb);border-color:var(--wb);color:#fff}
#sub-weeklyplan .wtabs{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-bottom:14px}
#sub-weeklyplan .wtabs button{text-align:left;border:1px solid var(--wl);background:var(--wc);color:var(--wi);border-radius:12px;padding:10px 12px;min-height:72px}
#sub-weeklyplan .wtabs button[aria-pressed=true]{border-color:var(--wb);box-shadow:inset 0 0 0 1px var(--wb)}
#sub-weeklyplan .wtabs b{display:block;font-size:20px;font-variant-numeric:tabular-nums}#sub-weeklyplan .wtabs span{font-size:13px;color:var(--wm)}
#sub-weeklyplan .wal{border:1px solid #e0b4a8;background:#fdf3ef;color:#5f2413;border-radius:12px;padding:12px 14px;margin-bottom:10px;font-size:14px}#sub-weeklyplan .wal b{display:block;font-size:15px}
#sub-weeklyplan table{width:100%;border-collapse:collapse;background:var(--wc);border:1px solid var(--wl);border-radius:12px}
#sub-weeklyplan th,#sub-weeklyplan td{padding:10px 8px;text-align:center;border-top:1px solid var(--wl);font-variant-numeric:tabular-nums;font-size:14px}
#sub-weeklyplan th:first-child,#sub-weeklyplan td:first-child{text-align:left;padding-left:14px;min-width:190px}#sub-weeklyplan td small{display:block;color:var(--wm);font-size:13px}
#sub-weeklyplan td.q{font-weight:800;font-size:17px}#sub-weeklyplan .wnote{color:var(--wm);font-size:14px;margin:10px 2px}
#sub-weeklyplan .wset{display:flex;flex-wrap:wrap;gap:12px;align-items:end;border:1px solid var(--wl);border-radius:12px;background:var(--wc);padding:14px;margin-top:18px}
#sub-weeklyplan .wset label{font-size:13px;color:var(--wm);display:grid;gap:4px}#sub-weeklyplan .wset input{font:inherit;font-size:16px;min-height:44px;width:150px;padding:0 10px;border:1px solid var(--wl);border-radius:8px;background:transparent;color:var(--wi)}
#sub-weeklyplan .wscroll{overflow-x:auto}@media(max-width:640px){#sub-weeklyplan .wtabs{grid-template-columns:repeat(2,minmax(0,1fr))}#sub-weeklyplan .hm{display:none}#sub-weeklyplan td:first-child,#sub-weeklyplan th:first-child{min-width:0}#sub-weeklyplan .wset label,#sub-weeklyplan .wset input{width:100%}}`;
const wpMoney=v=>v==null?'—':'$'+Math.round(v).toLocaleString('en-US');
const wpNum=v=>v==null?'—':Math.round(v).toLocaleString('en-US');
const wpCover=d=>d==null?'not selling':(d>730?'2+ years':d>120?Math.round(d/30)+' months':Math.round(d)+' days');

function loadWeeklyPlan(){
  if(!document.getElementById('wpCss')){ const s=document.createElement('style'); s.id='wpCss'; s.textContent=WP_CSS; document.head.appendChild(s); }
  const el=document.getElementById('weeklyPlanBody'); if(!el) return;
  if(!_wp) el.innerHTML='<div class="hint" style="padding:16px">Loading…</div>';
  ownerApi('/api/weekly-plan').then(d=>{
    if(!d||d.ok===false||!d.plan) throw new Error((d&&d.error)||'no reply');
    _wp=d; renderWeeklyPlan();
  }).catch(e=>{ el.innerHTML='<div class="box" style="color:#b42d2d">Could not load: '+esc(e.message)+'</div>'; });
}
function wpTab(t){ _wpTab=t; renderWeeklyPlan(); }
// Each list: its columns as [sort key, label, how to show it, hide on phones].
function wpLists(d){
  const P=d.plan, rule=r=>{ const i=d.info[r.asin]; return i&&i.ruleMonthly!=null?i.ruleMonthly:null; };
  const mo=['perDay','Sells a month',r=>wpNum(r.perDay*30)], held=['held','You hold',r=>wpNum(r.held)], cover=['coverDays','Lasts',r=>wpCover(r.coverDays)];
  return {
    buy:{ rows:P.buy, cols:[['qty','Buy',r=>wpNum(r.qty),0,'q'],['cost','Cost',r=>wpMoney(r.cost)],mo,held.concat([1]),cover.concat([1])], empty:'Nothing to buy this week.',
      note:P.leftOut.length?P.leftOut.length+' more did not fit under your '+wpMoney(d.settings.cashLimit)+' limit, '+wpMoney(P.leftOut.reduce((n,r)=>n+(r.cost||0),0))+' in all. What runs out first was kept.':'' },
    send:{ rows:P.send.map(r=>Object.assign({},r,{rule:rule(r)})), cols:[['qty','Send',r=>wpNum(r.qty),0,'q'],['coverDays','Amazon lasts',r=>wpCover(r.coverDays)],mo,['rule','Old plan used',r=>wpNum(r.rule)+(r.rule==null?'':' a month'),1],['short','Still short',r=>r.short?wpNum(r.short):'—',1]], empty:'Nothing needs sending this week.',
      note:'Old plan is what Suggested Orders counts on: 75% of what the other sellers average.' },
    stop:{ rows:P.stop, cols:[['cash','Cash sitting',r=>wpMoney(r.cash),0,'q'],['extra','Extra bottles',r=>wpNum(r.extra)],mo.concat([1]),held.concat([1]),cover], empty:'Nothing is overstocked.', note:'Extra means more than six months of sales.' },
    sale:{ rows:P.saleOrder, cols:[['qty','Buy',r=>wpNum(r.qty),0,'q'],['cost','Sale cost',r=>wpMoney(r.cost)],mo,held.concat([1]),cover.concat([1])], empty:d.settings.sale?'The sale is more than 45 days away, or nothing is worth stocking up on.':'Enter the next Cosmoprof sale below and its order shows here.',
      note:P.saleLeftOut.length?P.saleLeftOut.length+' more did not fit under your '+wpMoney(d.settings.cashLimit)+' limit.':'' },
  };
}
function renderWeeklyPlan(){
  const d=_wp, el=document.getElementById('weeklyPlanBody'); if(!d||!el) return;
  const P=d.plan, L=wpLists(d), T=L[_wpTab], t=P.totals;
  const tab=(k,big,small)=>'<button aria-pressed="'+(k===_wpTab)+'" onclick="wpTab(\''+k+'\')"><b>'+big+'</b><span>'+small+'</span></button>';
  const warn={ stopped:a=>'Sold '+a.sold+' in '+a.days+' days, when about '+a.due+' was normal. '+wpNum(a.held)+' are in stock at Amazon. Check the listing in Seller Central.',
    runout:a=>'About '+a.daysLeft+' days left at Amazon, and a shipment takes about '+a.sendDays+'. You have '+wpNum(a.free)+' ready to send.',
    amazonout:a=>'Amazon ran out. You have '+wpNum(a.held)+' there, so those sales can come to you.' };
  const rows=sortRows('wp_'+_wpTab, T.rows, Object.fromEntries(['name'].concat(T.cols.map(c=>c[0])).map(k=>[k, r=>r[k]])));
  let h='<div class="wtop"><div><h2>Weekly Plan</h2><div class="wsub">Sales through '+esc(d.asOf)+'. '+(d.on?'A new plan comes every Monday morning.':'Automatic plans and alerts are off.')+'</div></div>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="wbtn" onclick="wpCsv()">Download list</button><button class="wbtn '+(d.on?'':'main')+'" onclick="wpSave({on:'+(!d.on)+'})">'+(d.on?'Turn off Mondays':'Turn on Mondays')+'</button></div></div>';
  h+=d.alerts.map(a=>'<div class="wal" role="alert"><b>'+esc(a.name)+'</b>'+esc(warn[a.kind](a))+'</div>').join('');
  h+='<div class="wtabs">'+tab('buy',wpMoney(t.buy),'Buy now, '+P.buy.length+' products')+tab('send',wpNum(t.sendUnits),'Units to send, '+P.send.length+' listings')
    +tab('stop',wpMoney(t.stuck),'Stop buying, '+P.stop.length+' products')+tab('sale',d.settings.sale?wpMoney(t.sale):'No date','Next sale order')+'</div>';
  if(!rows.length) h+='<div class="box hint">'+esc(T.empty)+'</div>';
  else h+='<div class="wscroll"><table><thead><tr>'+sortTh('wp_'+_wpTab,'name','Product','renderWeeklyPlan','')+T.cols.map(c=>sortTh('wp_'+_wpTab,c[0],c[1],'renderWeeklyPlan',c[3]?'hm':'')).join('')+'</tr></thead><tbody>'
    +rows.map(r=>'<tr><td>'+amzLinkSized(r.asin,r.name)+(r.waitForSale?'<small>Just enough to reach the sale</small>':'')+(r.labeled?'<small>'+wpNum(r.labeled)+' from your pre-labeled</small>':'')+'</td>'+T.cols.map(c=>'<td class="'+(c[3]?'hm ':'')+(c[4]||'')+'">'+c[2](r)+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
  if(T.note) h+='<div class="wnote">'+esc(T.note)+'</div>';
  if(P.unknown.length) h+='<div class="wnote">'+P.unknown.length+' listings have no sales to go on yet, so they are not in the plan.</div>';
  const s=d.settings;
  h+='<div class="wset"><label>Most to spend ($)<input id="wpCash" inputmode="decimal" value="'+esc(s.cashLimit||'')+'" placeholder="No limit"></label>'
    +'<label>Next sale starts<input id="wpSale" type="date" value="'+esc(s.sale?s.sale.start:'')+'"></label><label>Sale discount (%)<input id="wpOff" inputmode="decimal" value="'+esc(s.sale?s.sale.discount:'')+'"></label>'
    +'<button class="wbtn main" onclick="wpSaveForm()">Save</button></div>';
  el.innerHTML=h;
}
function wpSave(body){
  ownerApi('/api/weekly-plan/settings',{method:'POST',body:JSON.stringify(body)}).then(d=>{ if(!d||d.ok===false){ toast((d&&d.error)||'Could not save',true); return; } toast('Saved'); loadWeeklyPlan(); }).catch(e=>toast(e.message,true));
}
function wpSaveForm(){
  const v=id=>document.getElementById(id).value.trim();
  wpSave({ cashLimit:v('wpCash')?v('wpCash').replace(/[$,]/g,''):null, sale:v('wpSale')?{start:v('wpSale'),discount:v('wpOff')}:null });
}
function wpCsv(){
  const d=_wp, q=x=>{ x=String(x??''); if(/^[=+\-@]/.test(x)) x="'"+x; return '"'+x.replace(/"/g,'""')+'"'; };
  const num=a=>((d.info[a]&&d.info[a].cosmo)||[]).join(' ');
  const out=[['List','Product','ASIN','Cosmoprof #','Quantity','Cost','Sells a month','You hold']];
  const put=(n,rows,k)=>rows.forEach(r=>out.push([n,r.name,r.asin,num(r.asin),r[k],r.cost??r.cash??'',Math.round((r.perDay||0)*30),r.held??r.have]));
  put('Buy',d.plan.buy,'qty'); put('Send',d.plan.send,'qty'); put('Stop buying',d.plan.stop,'extra'); put('Sale order',d.plan.saleOrder,'qty');
  const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob(['\ufeff'+out.map(r=>r.map(q).join(',')).join('\r\n')],{type:'text/csv'})); a.download='weekly-plan-'+d.asOf+'.csv'; a.click(); URL.revokeObjectURL(a.href);
}
