// Finance screens (Admin → Money): P&L, Product Profit, Cash & Draws, Data Sources, the weekly auto-refresh card, the missing-cost worklist, fees from Amazon, the monthly P&L and settlements.
//
// Moved out of index.html as it was (owner 12/19: "continue extracting … move
// screen-specific rendering out of the giant index.html into separate
// files"), so the floor's devices no longer load the owner's screens. Loaded
// the first time one of its screens is opened: index.html `needScreen('finance')`
// (see showSubTab). A plain script, not a module: its functions are globals
// like before, because the page's buttons call them by name, and it uses
// index.html's helpers (ownerApi, esc, toast, sortTh, amzLinkSized, ...).
// Owner screens only; the routes behind them check ownerAuth.
// ==================== FINANCE SCREENS ====================
const fin$ = (v, dp) => v == null ? null
  : (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: dp == null ? 0 : dp, maximumFractionDigits: dp == null ? 0 : dp });
const finDot = st => '<span title="' + ({ ok: 'Complete', partial: 'Partial — some products missing data', missing: 'Not tracked yet' }[st] || '') + '" style="display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:'
  + ({ ok: '#1e8449', partial: '#d69e2e', missing: '#c0392b' }[st] || '#cfd8e3') + '"></span>';
const finMonthLabel = m => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }) + ' ' + y; };

// ---------- P&L ----------
function loadFinPnl() {
  const b = document.getElementById('fpnlBody'); if (!b) return;
  b.innerHTML = '<div class="hint" style="padding:16px">Building your P&amp;L…</div>';
  const n = (document.getElementById('fpnlMonths') || {}).value || 12;
  ownerApi('/api/finance/pnl?months=' + n + (window._finPnlAll ? '&all=1' : '')).then(d => {
    const st = document.getElementById('fpnlStart'); if (st && d) st.value = d.startMonth || '';
    if (!d || d.error || !d.months) { b.innerHTML = '<div class="box hint" style="color:#c0392b">' + (esc((d && d.error) || 'Could not load. Deploy finance.js and server.js.')) + '</div>'; return; }
    window._finPnl = d; renderFinPnl();
  }).catch(() => { b.innerHTML = '<div class="box hint" style="color:#c0392b">Could not load the P&amp;L.</div>'; });
}

// Day by day after the last settlement: the dashboard's ordered sales, the
// settled sales, what Amazon's money events hold and what the estimate took,
// so a short estimate shows where it falls short (owner 10/29, "still says 121").
function finEstCheckHtml(c) {
  if (!c) return '';
  if (c.error) return '<div class="hint" style="color:#c0392b">Day-by-day check failed: ' + esc(c.error) + '</div>';
  const r = c.read || {}, n = v => v == null ? '—' : fin$(v), td = 'style="text-align:center;padding:3px 8px"';
  const when = iso => { try { return new Date(iso).toLocaleString([], { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch (e) { return iso; } };
  const read = r.error ? '<span style="color:#c0392b">last read FAILED ' + esc(when(r.at)) + ': ' + esc(r.error) + '</span>'
    : r.at ? 'last read ' + esc(when(r.at)) + ' · ' + Number(r.lines || 0).toLocaleString() + ' lines from ' + esc(String(r.from || '').slice(5).replace('-', '/')) + ' · ' + (r.pages || 0) + ' page(s) from Amazon'
    : '<span style="color:#c0392b">not read yet since this update</span>';
  return '<details style="margin-top:6px"><summary style="cursor:pointer;color:#2563a8;font-weight:700">Day-by-day check</summary>'
    + '<div class="hint" style="margin:4px 0">Amazon\'s money events: ' + read + '</div>'
    + '<div style="overflow-x:auto"><table style="border-collapse:collapse;font-size:12px;table-layout:fixed;min-width:620px"><thead><tr>'
    + ['Day', 'Ordered (dashboard)', 'Settled', 'In money events', 'Orders', 'Not settled → estimate'].map(h => '<th ' + td + '>' + h + '</th>').join('')
    + '</tr></thead><tbody>'
    + c.days.map(d => '<tr><td ' + td + '>' + d.day.slice(5).replace('-', '/') + '</td><td ' + td + '>' + n(d.ordered) + '</td><td ' + td + '>' + n(d.settled)
      + '</td><td ' + td + '>' + n(d.events) + '</td><td ' + td + '>' + (d.eventOrders || 0) + '</td><td ' + td + '><b>' + n(d.open) + '</b></td></tr>').join('')
    + '</tbody></table></div><div class="hint">Item sales before refunds and promotions, tax left out. Settled and money events are by the day Amazon posted them (UTC), the dashboard by order day (Pacific).</div></details>';
}

function renderFinPnl() {
  const d = window._finPnl, b = document.getElementById('fpnlBody'); if (!d || !b) return;
  const all = d.months;
  const months = all.filter((m, i) => m.hasData || i === all.length - 1);   // hide empty months before your data starts
  const hiddenNote = (d.hiddenMonths && d.hiddenMonths.length)
    ? '<div class="hint" style="padding:0 4px 8px">Showing from <b>' + finMonthLabel(d.startMonth) + '</b>. Earlier months are kept, just hidden — '
      + '<a href="#" onclick="window._finPnlAll=true;loadFinPnl();return false">show them</a>.</div>'
    : (d.showingAll && d.startMonth ? '<div class="hint" style="padding:0 4px 8px">Showing <b>all</b> months, including before ' + finMonthLabel(d.startMonth) + ' — '
      + '<a href="#" onclick="window._finPnlAll=false;loadFinPnl();return false">hide them again</a>.</div>' : '');
  if (!months.some(m => m.hasData)) {
    b.innerHTML = '<div class="box" style="border:2px solid #b7791f;background:#fffdf7"><b style="color:#b7791f">No sales data yet</b><div class="hint">Import Amazon settlements from <a href="#" onclick="showSubTab(\'fsrc\');return false">Data Sources</a>.</div></div>';
    return;
  }
  const cur = months[months.length - 1];

  // headline cards for the latest month with data
  const last = [...months].reverse().find(m => m.hasData) || cur;
  const avg3 = months.filter(m => m.hasData).slice(-3);
  const avgNet = avg3.length ? avg3.reduce((n, m) => n + m.net, 0) / avg3.length : null;
  const incomplete = months.filter(m => m.hasData && !m.complete).length;

  let h = hiddenNote + '<div class="cards" style="flex-wrap:wrap">'
    + '<div class="card" style="border-top:3px solid #2563a8"><div class="n">' + (last.paidToBank == null ? '—' : fin$(last.paidToBank)) + '</div><div class="l">Amazon paid you · ' + finMonthLabel(last.month) + '</div></div>'
    + '<div class="card" style="border-top:3px solid ' + (last.net >= 0 ? '#1e8449' : '#c0392b') + '"><div class="n" style="color:' + (last.net >= 0 ? '#1e8449' : '#c0392b') + '">' + fin$(last.net) + '</div><div class="l">' + (last.loan ? 'Left over after loan' : 'Net profit') + ' · ' + finMonthLabel(last.month) + '</div></div>'
    + '<div class="card" style="border-top:3px solid #008296"><div class="n">' + (last.marginPct == null ? (last.marginWithheld ? '<span style="font-size:14px;color:#b7791f">needs costs</span>' : '—') : last.marginPct.toFixed(1) + '%') + '</div><div class="l">Net margin</div></div>'
    + '<div class="card" style="border-top:3px solid #7d3c98"><div class="n">' + (avgNet == null ? '—' : fin$(avgNet)) + '</div><div class="l">Avg net profit · last ' + avg3.length + ' mo</div></div>'
    + '</div>';

  const partials = months.filter(m => m.coverage && m.coverage.partial && !m.coverage.isCurrent);
  if (partials.length) {
    h += '<div class="box" style="border:2px solid #2563a8;background:#f7fafd;padding:10px 14px"><b style="color:#2563a8">'
      + partials.map(m => finMonthLabel(m.month)).join(', ') + (partials.length > 1 ? ' are' : ' is') + ' only partly covered</b>'
      + ' <span class="hint">— Amazon only provides about 90 days of settlements, so the oldest month starts mid-way. Compare full months only.</span></div>';
  }
  // Not yet settled: estimated from Amazon's daily money events (owner 10/29)
  const estM = months.filter(m => m.estimate && (Math.abs(m.estimate.netSales) >= 0.5 || m.estimate.gap));
  if (estM.length) {
    const md = d => d.slice(5).replace('-', '/');
    h += '<div class="box" style="border:2px solid #2563a8;background:#f7fafd;padding:10px 14px"><b style="color:#2563a8">Includes an estimate for what Amazon hasn\'t settled yet</b>'
      + estM.map(m => '<div style="margin-top:4px"><b>' + finMonthLabel(m.month) + ':</b> ' + fin$(m.estimate.netSales) + ' of sales'
        + (m.estimate.settledTo ? ' (orders after the last settlement, ' + m.estimate.settledTo.slice(5).replace('-', '/') + ')' : '')
        + ' and ' + fin$(Math.abs(m.estimate.fees)) + ' of Amazon fees on them, from its daily money events.'
        + (m.estimate.gap ? ' <b style="color:#c0392b">' + md(m.estimate.gap.from) + (m.estimate.gap.to !== m.estimate.gap.from ? '–' + md(m.estimate.gap.to) : '')
          + ' isn\'t in it yet</b> <span class="hint">— Amazon\'s money events for those days haven\'t been read in. They fill in on their own (a few minutes after a restart, and every morning), or press ↻ Sync with Amazon on On Hand.</span>' : '')
        + finEstCheckHtml(m.estimate.check) + '</div>').join('')
      + '<div class="hint" style="margin-top:4px">Each order switches to its real settlement line automatically once Amazon settles it (checked every morning), so the month moves up or down to the exact number within a day of each payout. Storage and other monthly fees only arrive with the settlement.</div></div>';
  }
  if (months.some(m => m.marginWithheld)) {
    h += '<div class="box" style="border:2px solid #c0392b;background:#fdf5f4;padding:10px 14px"><b style="color:#c0392b">Profit is badly overstated until more products have a cost</b>'
      + ' <span class="hint">— sales without a cost are counted as if the goods were free. Margin is hidden until at least 90% of sales are costed. <a href="#" onclick="showSubTab(\'fsrc\');return false">Import invoice costs →</a></span></div>';
  }
  if (incomplete) {
    // Say which lines and why, each with its own fix (owner 10/29: the banner
    // sent everyone to product costs, which were complete, while the amber
    // lines were freight).
    const LINE = { sales: ['Sales', 'settlements'], fees: ['Amazon fees', 'settlements'], cogs: ['Product cost', 'costs'], royalty: ['Royalty', 'royalty'],
      supplies: ['Supplies', 'supplies'], labor: ['Labor', 'labor'], freight: ['Inbound freight / placement', 'freight'], overhead: ['Overhead', 'overhead'] };
    const why = (m, k) => k === 'cogs' ? (m.uncostedCount ? m.uncostedCount + ' listing' + (m.uncostedCount === 1 ? '' : 's') + ' sold with no cost: '
          + (m.uncosted || []).slice(0, 4).map(u => esc(String(u.name || u.asin).slice(0, 48))).join(', ') + (m.uncostedCount > 4 ? '…' : '') : 'no product costs')
      : k === 'freight' ? (m.freightNoFeeUnits ? m.freightNoFeeUnits.toLocaleString() + ' unit' + (m.freightNoFeeUnits === 1 ? '' : 's') + ' sold from ' + m.noFeeShipCount + ' shipment' + (m.noFeeShipCount === 1 ? '' : 's') + ' with no freight / placement fee on file: '
          + (m.noFeeShips || []).slice(0, 6).map(esc).join(', ') + (m.noFeeShipCount > 6 ? '…' : '') + ' (pull from Amazon, then Apply; or type them)' : 'fees still waiting on shipments not yet received')
      : k === 'overhead' ? 'none entered for the month' : k === 'labor' ? 'no timesheets for the month'
      : k === 'supplies' ? 'some sizes have no supply cost' : k === 'royalty' ? 'no Cosmoprof purchases on file for the month' : 'no settlement for the month';
    h += '<div class="box" style="border:2px solid #b7791f;background:#fffdf7;padding:10px 14px"><b style="color:#b7791f">' + incomplete + ' month(s) have lines that aren\'t complete</b>'
      + ' <span class="hint">— amber = partly there, red = missing; their profit may read a little high.</span>'
      + months.filter(m => m.hasData && !m.complete).map(m => '<div style="margin-top:6px"><b>' + finMonthLabel(m.month) + ':</b> '
        + Object.keys(m.lineStatus || {}).filter(k => m.lineStatus[k] !== 'ok').map(k => '<span style="display:inline-block;margin:2px 10px 2px 0">' + finDot(m.lineStatus[k]) + ' <b>' + (LINE[k] ? LINE[k][0] : k) + '</b> <span class="hint">' + why(m, k) + '</span>'
          + (LINE[k] && FIN_SRC_ACTIONS[LINE[k][1]] ? ' <a href="#" onclick="finGoFix(\'' + LINE[k][1] + '\');return false">' + FIN_SRC_ACTIONS[LINE[k][1]][0] + ' →</a>' : '') + '</span>').join('') + '</div>').join('')
      + '</div>';
  }

  // trend chart
  const maxAbs = Math.max(1, ...months.map(m => Math.max(Math.abs(m.net), Math.abs(m.contribution))));
  const W = Math.max(360, months.length * 64), H = 170, zero = 110, scale = 90 / maxAbs;
  let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;max-height:190px">'
    + '<line x1="0" y1="' + zero + '" x2="' + W + '" y2="' + zero + '" stroke="#cfd8e3"/>';
  months.forEach((m, i) => {
    const x = i * 64 + 14, hN = Math.abs(m.net) * scale, hC = Math.abs(m.contribution) * scale;
    svg += '<rect x="' + x + '" y="' + (m.contribution >= 0 ? zero - hC : zero) + '" width="16" height="' + hC + '" fill="#cfe0f5" rx="2"><title>Contribution ' + fin$(m.contribution) + '</title></rect>'
      + '<rect x="' + (x + 18) + '" y="' + (m.net >= 0 ? zero - hN : zero) + '" width="16" height="' + hN + '" fill="' + (m.net >= 0 ? '#1e8449' : '#c0392b') + '" rx="2"' + (m.complete ? '' : ' opacity="0.55"') + '><title>Net ' + fin$(m.net) + '</title></rect>'
      + '<text x="' + (x + 17) + '" y="' + (H - 36) + '" text-anchor="middle" font-size="11" fill="#5a6472">' + finMonthLabel(m.month) + '</text>'
      + '<text x="' + (x + 17) + '" y="' + (H - 20) + '" text-anchor="middle" font-size="10" font-weight="700" fill="' + (m.net >= 0 ? '#1e8449' : '#c0392b') + '">' + (m.hasData ? fin$(m.net / 1000, 1).replace('$', '$') + 'k' : '') + '</text>';
  });
  svg += '</svg>';
  h += '<div class="box"><div style="display:flex;gap:14px;font-size:12px;color:#5a6472;margin-bottom:4px">'
    + '<span><span style="display:inline-block;width:10px;height:10px;background:#cfe0f5;border-radius:2px"></span> Contribution (before overhead)</span>'
    + '<span><span style="display:inline-block;width:10px;height:10px;background:#1e8449;border-radius:2px"></span> Net profit</span>'
    + '<span style="color:#9db0c9">faded = incomplete month</span></div><div style="overflow-x:auto">' + svg + '</div></div>';

  // the statement
  const rows = [
    // Gross, refunds and promotions on their own lines (owner 11/4: Amazon
    // said $161,745 for October and the P&L one line of $150,594 "already
    // less refunds", so the difference had nowhere to be seen).
    ['Gross sales', 'sales', null, { note: 'item price + shipping Amazon charged, before refunds & promotions · tax excluded' }],
    ['Refunds', 'refunds', null, { hideZero: true, note: 'money returned to customers' }],
    ['Promotions & coupons', 'promotions', null, { hideZero: true, note: 'discounts taken off the price (coupons, deals, promotions)' }],
    ['Net sales', 'netSales', 'sales', { total: true, note: 'what you keep from sales' }],
    ['Amazon fees', 'amazonFees', 'fees', { note: 'referral, FBA, storage — as Amazon billed' }],
    ['Reimbursements', 'reimbursements', 'fees', { hideZero: true, note: 'lost / damaged inventory paid back' }],
    ['NET AFTER AMAZON FEES', 'deposited', null, { total: true, note: 'earned on this month\'s sales — Amazon pays it out on its own schedule' }],
    ['Product cost (COGS)', 'cogs', 'cogs', { neg: true, note: 'cost of units sold' }],
    ['Supplies', 'supplies', 'supplies', { neg: true }],
    ['Labor', 'labor', 'labor', { neg: true }],
    ['Inbound freight', 'carrier', 'freight', { neg: true, note: 'carrier cost · per unit, charged as units sell' }],
    ['Placement fees', 'placement', 'freight', { neg: true, note: 'Amazon inbound placement · per unit, charged as units sell' }],
    ['CONTRIBUTION', 'contribution', null, { total: true }],
    ['Rent & overhead', 'overhead', 'overhead', { neg: true }],
    ['Royalty', 'royalty', 'royalty', { neg: true, note: '% of (deposits − Cosmoprof spend) · see worksheet below' }],
    ['Amazon loan payment', 'loan', null, { neg: true, hideZero: true, note: 'the monthly repayment from the bank · set in Rent & overhead (category Loan payment)' }],
    [months.some(m => m.loan) ? 'NET (WHAT\'S LEFT OVER)' : 'NET PROFIT', 'net', null, { total: true, big: true, note: months.some(m => m.loan) ? 'after loan payments' : '' }],
    ['Net margin', 'marginPct', null, { pct: true }]
  ];
  let t = '<div class="box" style="overflow-x:auto;padding:0"><table style="min-width:' + (220 + months.length * 96) + 'px;border-collapse:collapse">'
    + '<thead><tr><th style="text-align:left;position:sticky;left:0;background:#1a2a3a;min-width:200px">&nbsp;</th>'
    + months.map(m => {
        const c = m.coverage;
        const md = d => d.slice(5).replace('-', '/');
        const sub = (c && c.partial ? '<div style="font-size:9px;font-weight:600;color:#f6c667;text-transform:none">'
          + (c.isCurrent ? 'to date · ' : 'partial · ') + md(c.from) + '–' + md(c.to) + '</div>' : '')
          + (m.estimate ? '<div style="font-size:9px;font-weight:600;color:#9fd3ff;text-transform:none" title="Orders Amazon hasn\'t settled yet, from its daily money events">'
            + (m.estimate.settledTo ? 'settled to ' + md(m.estimate.settledTo) + ' · ' : '') + (m.estimate.to ? 'est. to ' + md(m.estimate.to) : 'estimate') + '</div>' : '');
        return '<th style="text-align:right;cursor:pointer;vertical-align:bottom" onclick="finDrillMonth(\'' + m.month + '\')" title="See products for ' + finMonthLabel(m.month) + '">'
          + finMonthLabel(m.month) + sub + '</th>';
      }).join('')
    + '</tr></thead><tbody>';
  for (const [label, key, stKey, o] of rows) {
    if (o.hideZero && !months.some(m => m[key])) continue;
    const style = o.total ? 'border-top:2px solid #1a2a3a;font-weight:800;background:#f7f9fb;' : '';
    t += '<tr style="' + style + '"><td style="position:sticky;left:0;background:' + (o.total ? '#f7f9fb' : '#fff') + ';padding:9px 12px;' + (o.big ? 'font-size:15px;' : '') + '">'
      + esc(label) + (o.note ? '<div style="font-size:10px;color:#9db0c9;font-weight:400">' + esc(o.note) + '</div>' : '') + '</td>';
    for (const m of months) {
      let v = m[key], cell;
      if (!m.hasData) cell = '<span style="color:#cfd8e3">—</span>';
      else if (o.pct) cell = v == null ? (m.marginWithheld ? '<span style="font-size:11px;color:#b7791f" title="Less than 90% of sales have a product cost">needs costs</span>' : '—') : '<b style="color:' + (v >= 0 ? '#1e8449' : '#c0392b') + '">' + v.toFixed(1) + '%</b>';
      else if (v == null) cell = (stKey ? finDot('missing') : '') + '<span style="color:#c0392b;font-size:11px">not tracked</span>';
      else {
        const shown = o.neg ? -v : v;
        cell = (stKey && m.lineStatus[stKey] !== 'ok' ? finDot(m.lineStatus[stKey]) : '')
          + '<span style="' + (shown < 0 ? 'color:#c0392b;' : '') + (o.total ? 'color:' + (shown >= 0 ? '#1e8449' : '#c0392b') + ';' : '') + (o.big ? 'font-size:15px;' : '') + '">' + fin$(shown) + '</span>';
        if (key === 'royalty' && m.royaltyCalc && m.royaltyCalc.agreed && m.royaltyCalc.calculated != null && Math.abs(m.royaltyCalc.agreed.difference || 0) >= 0.01)
          cell = '<div style="font-size:11px;color:#9db0c9;text-decoration:line-through">' + fin$(-m.royaltyCalc.calculated) + '</div>' + cell
            + '<div style="font-size:10px;color:#1e8449">agreed</div>';
        const lineNote = key === 'carrier' ? m.carrierNote : (key === 'placement' ? m.placementNote : null);
        if (lineNote)
          cell += '<div style="font-size:10px;color:#2563a8;white-space:normal;max-width:150px;margin-left:auto">' + lineNote + '</div>';
        if (key === 'netSales' && m.estimate && Math.abs(m.estimate.netSales) >= 0.5)
          cell += '<div style="font-size:10px;color:#2563a8">incl. ' + fin$(m.estimate.netSales) + ' est.</div>';
        if (key === 'cogs' && m.costCoverage != null && m.costCoverage < 0.98)
          cell += '<div style="font-size:10px"><a href="#" onclick="finShowUncosted(\'' + m.month + '\');return false" style="color:#b7791f;text-decoration:underline dotted">'
            + Math.round(m.costCoverage * 100) + '% of sales costed — what\'s missing?</a></div>';
      }
      t += '<td style="text-align:right;padding:9px 12px;white-space:nowrap">' + cell + '</td>';
    }
    t += '</tr>';
  }
  // Cash check: what Amazon actually paid into the bank each month.
  t += '<tr style="border-top:3px double #cfd8e3;background:#f7fafd"><td style="position:sticky;left:0;background:#f7fafd;padding:9px 12px;font-weight:800">'
    + '🏦 Amazon paid into your bank<div style="font-size:10px;color:#9db0c9;font-weight:400">by deposit date · should match your bank statement</div></td>'
    + months.map(m => {
        if (m.paidToBank == null) return '<td style="text-align:right;padding:9px 12px;color:#cfd8e3">—</td>';
        const tip = (m.payouts || []).map(p => 'paid ' + p.paid + ': ' + fin$(p.amount, 2) + ' (sales ' + p.from + ' → ' + p.to + ')').join('\n');
        return '<td style="text-align:right;padding:9px 12px;white-space:nowrap" title="' + tip + '"><b style="color:#2563a8">' + fin$(m.paidToBank, 2) + '</b>'
          + '<div style="font-size:10px;color:#9db0c9">' + m.payouts.length + ' payout' + (m.payouts.length === 1 ? '' : 's') + '</div></td>';
      }).join('') + '</tr>';
  t += '</tbody></table></div>';
  h += t;
  // From the dashboard's sales to the P&L's, line by line (owner 11/4:
  // "P&L for October is 150k but Amazon and the dashboard say more").
  const brM = months.filter(m => m.bridge);
  if (brM.length) {
    const md = d => d ? d.slice(5).replace('-', '/') : '';
    const BR = [
      ['Ordered (dashboard)', m => m.bridge.ordered, 'item price when the customer ORDERED, like Seller Central\'s “Ordered product sales”, through ' , true],
      ['− Not charged this month', m => -m.bridge.timing, 'ordered but shipped / charged later, cancelled, or not in Amazon\'s money data yet, less last month\'s orders charged this month'],
      ['= Item sales Amazon charged', m => m.bridge.principal, 'when the order SHIPPED', true],
      ['+ Shipping & gift wrap charged', m => m.bridge.otherCharges, ''],
      ['− Refunds', m => m.bridge.refunds, ''],
      ['− Promotions & coupons', m => m.bridge.promotions, 'discounts Amazon took off the price'],
      ['= Sales on this P&L', m => m.bridge.netSales, '', true]
    ];
    h += '<div class="box" style="overflow-x:auto;padding:0"><div style="padding:12px 14px 4px"><b style="font-size:15px">Why Sales here differ from the dashboard</b>'
      + '<div class="hint">The dashboard (and Seller Central\'s Business Reports) count an order the day it\'s placed, at full price. The P&L counts what Amazon actually charged when it shipped, less refunds and promotions.</div></div>'
      + '<table style="min-width:' + (220 + brM.length * 120) + 'px;border-collapse:collapse;table-layout:fixed"><thead><tr><th style="text-align:left;min-width:260px">&nbsp;</th>'
      + brM.map(m => '<th style="text-align:center">' + finMonthLabel(m.month) + '<div style="font-size:9px;font-weight:600;text-transform:none">ordered to ' + md(m.bridge.orderedTo) + '</div></th>').join('') + '</tr></thead><tbody>'
      + BR.map(([label, f, note, bold]) => '<tr style="' + (bold ? 'background:#f7f9fb;font-weight:800;' : '') + '"><td style="padding:8px 12px">' + esc(label)
          + (note ? '<div style="font-size:10px;color:#9db0c9;font-weight:400">' + esc(note) + (label.startsWith('Ordered') ? 'the dates under each month' : '') + '</div>' : '') + '</td>'
          + brM.map(m => { const v = f(m); return '<td style="text-align:center;padding:8px 12px;' + (v < 0 ? 'color:#c0392b;' : '') + '">' + fin$(v) + '</td>'; }).join('') + '</tr>').join('')
      + '</tbody></table></div>';
  }
  // payout detail, so a missing settlement is obvious
  const paidMonths = months.filter(m => (m.payouts || []).length);
  if (paidMonths.length) {
    h += '<div class="box" style="padding:10px 14px"><b style="font-size:14px">🏦 Amazon payouts by month</b>'
      + '<div class="hint">Each settlement Amazon paid, with the sales period it covers. If a month here doesn\'t match your bank, a settlement is missing — pull settlements again.</div>'
      + '<div style="display:flex;gap:18px;flex-wrap:wrap;margin-top:6px">'
      + paidMonths.map(m => '<div style="min-width:220px"><div style="font-weight:800;font-size:13px">' + finMonthLabel(m.month) + ' · ' + fin$(m.paidToBank, 2) + '</div>'
          + m.payouts.map(p => '<div style="font-size:12px;color:#5a6472">' + p.paid.slice(5).replace('-', '/') + ' — <b>' + fin$(p.amount, 2) + '</b>'
            + ' <span style="color:#9db0c9">for ' + p.from.slice(5).replace('-', '/') + '–' + p.to.slice(5).replace('-', '/') + '</span></div>').join('') + '</div>').join('')
      + '</div></div>';
  }
  const w = d.inboundWaiting;
  if (w && w.list && w.list.length) {
    h += '<div class="box" style="padding:10px 14px;border:2px solid #2563a8;background:#f7fafd"><b style="font-size:14px">🚚 Shipping costs not charged yet</b>'
      + '<div class="hint">These shipments haven\'t been received at Amazon, so none of their units have sold — their freight and placement will come onto the P&amp;L as those units sell.</div>'
      + '<table style="margin-top:6px;font-size:13px"><thead><tr><th>Shipment</th><th>Created</th><th style="text-align:right">Freight</th><th style="text-align:right">Placement</th><th style="text-align:right">Total</th></tr></thead><tbody>'
      + w.list.map(x => '<tr><td style="font-family:monospace">' + x.id + '</td><td>' + (x.created || '') + '</td><td style="text-align:right">' + fin$(x.freight, 2) + '</td>'
          + '<td style="text-align:right">' + fin$(x.placement, 2) + '</td><td style="text-align:right;font-weight:800">' + fin$(x.freight + x.placement, 2) + '</td></tr>').join('')
      + (w.list.length > 1 ? '<tr style="border-top:2px solid #1a2a3a;font-weight:800"><td colspan="2">Waiting</td><td style="text-align:right">' + fin$(w.freight, 2) + '</td><td style="text-align:right">' + fin$(w.placement, 2) + '</td><td style="text-align:right">' + fin$(w.freight + w.placement, 2) + '</td></tr>' : '')
      + '</tbody></table></div>';
  }
  h += '<div id="finUncosted"></div>';
  h += '<div id="finRoyaltyWs"></div>';
  h += '<div class="hint" style="padding:4px 4px 12px">' + finDot('ok') + 'complete ' + finDot('partial') + 'partial ' + finDot('missing') + 'not tracked yet · Sales tax Amazon collects for you and reserve holds are excluded — neither is your money or your expense.'
    + (d.laborInfo && d.laborInfo.rate != null ? ' · Labor per unit is <b>$' + d.laborInfo.rate.toFixed(2) + '</b> (last ' + d.laborInfo.days + ' days of timesheets ÷ units shipped).' : '') + '</div>';
  b.innerHTML = h;
  loadRoyaltyWorksheet(months.map(m => m.month));
}

// Royalty worksheet — every number behind the royalty line, month by month.
function loadRoyaltyWorksheet(showMonths) {
  const box = document.getElementById('finRoyaltyWs'); if (!box) return;
  ownerApi('/api/finance/royalty').then(d => {
    if (!d || !d.months) return;
    const st = d.settings || {};
    const cols = d.months.filter(r => !showMonths || showMonths.includes(r.month));
    window._royRows = d.months;
    if (!cols.length) return;
    const inp = 'padding:4px 6px;border:1px solid #cfd8e3;border-radius:4px;width:110px;text-align:right;font-size:12px';
    const cell = 'text-align:right;padding:9px 12px;vertical-align:top;white-space:nowrap';
    const label = (t, note) => '<td style="position:sticky;left:0;background:#fff;padding:9px 12px;font-weight:700;vertical-align:top;min-width:170px">' + t
      + (note ? '<div style="font-size:10px;color:#9db0c9;font-weight:400">' + esc(note) + '</div>' : '') + '</td>';

    let h = '<div class="box" style="border:2px solid #b7791f;overflow-x:auto;padding:14px 0 10px">'
      + '<div style="padding:0 16px"><b style="font-size:15px">Royalty worksheet</b><div class="hint">'
      + (st.royaltyPct == null ? '<b style="color:#c0392b">Royalty % not set</b> — <a href="#" onclick="finOpenEditor(\'royalty\');showSubTab(\'fsrc\');return false">set it</a>. '
                              : '<b>' + st.royaltyPct + '%</b> of (Amazon deposits received − Cosmoprof spend) in the same month' + (st.royaltyCarry ? ', negative months carried forward' : ', negative months pay no royalty') + '. ')
      + 'Deposits are counted by the day Amazon paid.</div></div>'
      + '<table style="margin-top:8px;min-width:' + (190 + cols.length * 150) + 'px;border-collapse:collapse"><thead><tr>'
      + '<th style="position:sticky;left:0;background:#1a2a3a"></th>'
      + cols.map(r => '<th style="text-align:right">' + finMonthLabel(r.month) + '</th>').join('') + '</tr></thead><tbody>';

    // Amazon deposits
    h += '<tr>' + label('Amazon deposits', 'paid into your bank') + cols.map(r =>
      '<td style="' + cell + '">' + fin$(r.deposits, 2) + '<div style="font-size:10px;color:#9db0c9">' + r.depositCount + ' deposit' + (r.depositCount === 1 ? '' : 's') + '</div></td>').join('') + '</tr>';

    // Cosmoprof spend
    h += '<tr>' + label('Cosmoprof spend', 'every invoice that month') + cols.map(r => {
      const nInv = (r.orderList || []).filter(o => !o.excluded).length;
      const link = (r.orderList || []).length ? '<a href="#" onclick="finToggleInv(\'' + r.month + '\');return false" style="color:#1e8449;font-weight:700;font-size:11px">'
                   + nInv + ' invoice' + (nInv === 1 ? '' : 's') + ' ▾</a>' : '';
      let c;
      if (r.purchasesSource === 'orders') {
        c = '<div style="font-weight:700;color:#c0392b">-' + fin$(r.purchases, 2) + '</div><div>' + link + '</div>'
          + (r.incomplete ? '<div style="font-size:10px;color:#b7791f">' + r.incomplete + ' may be short</div>' : '')
          + '<a href="#" style="font-size:10px;color:#9db0c9" onclick="this.nextElementSibling.style.display=\'\';this.style.display=\'none\';return false">override</a>'
          + '<input type="number" step="0.01" style="' + inp + ';display:none" placeholder="' + r.purchases.toFixed(2) + '" onchange="finSetPurchases(\'' + r.month + '\',this.value)">';
      } else if (r.purchasesSource === 'manual') {
        c = '<input type="number" step="0.01" style="' + inp + '" value="' + r.purchases + '" onchange="finSetPurchases(\'' + r.month + '\',this.value)">'
          + '<div style="font-size:10px;color:#7d3c98">entered by you</div>'
          + (link ? '<div>' + link + ' <span style="font-size:10px;color:#9db0c9">= ' + fin$(r.fromOrders, 2) + '</span></div>' : '')
          + '<div style="font-size:10px;color:#9db0c9">clear to use invoices</div>';
      } else {
        c = '<input type="number" step="0.01" style="' + inp + '" placeholder="0.00" onchange="finSetPurchases(\'' + r.month + '\',this.value)">'
          + '<div style="font-size:10px;color:#c0392b">no invoices this month</div>';
      }
      return '<td style="' + cell + '">' + c + '</td>';
    }).join('') + '</tr>';

    // Base
    h += '<tr style="border-top:2px solid #1a2a3a;background:#f7f9fb">' + label('Base', 'deposits − spend').replace('background:#fff', 'background:#f7f9fb')
      + cols.map(r => '<td style="' + cell + ';font-weight:800;color:' + (r.base >= 0 ? '#1a2a3a' : '#c0392b') + '">' + fin$(r.base, 2)
        + (r.base < 0 && !st.royaltyCarry ? '<div style="font-size:10px;color:#9db0c9;font-weight:400">below zero — no royalty</div>' : '') + '</td>').join('') + '</tr>';

    if (st.royaltyCarry) h += '<tr>' + label('Carried in') + cols.map(r => '<td style="' + cell + ';color:#c0392b">' + (r.carryIn ? fin$(r.carryIn, 2) : '—') + '</td>').join('') + '</tr>';

    // Royalty
    h += '<tr style="border-top:2px solid #b7791f;background:#fffdf7">' + label('Royalty', st.royaltyPct != null ? st.royaltyPct + '% of base' : '').replace('background:#fff', 'background:#fffdf7')
      + cols.map(r => '<td style="' + cell + ';white-space:normal;min-width:150px">' + finRoyaltyCell(r) + '</td>').join('') + '</tr>';

    h += '</tbody></table>';

    // invoice lists, one per month, opened from the "invoices ▾" links
    for (const r of cols) {
      if (!(r.orderList || []).length) continue;
      h += '<div id="finInv_' + r.month + '" style="display:none;background:#f7f9fb;margin:10px 16px 0;padding:10px 14px;border-radius:6px">'
        + '<div style="font-size:11px;font-weight:800;color:#5a6472;margin-bottom:4px">COSMOPROF INVOICES — ' + finMonthLabel(r.month).toUpperCase() + '</div>'
          + '<table style="font-size:12px;width:100%"><thead><tr style="background:none"><th style="background:#e8edf3;color:#1a2a3a">Order #</th><th style="background:#e8edf3;color:#1a2a3a">Date</th>'
          + '<th style="background:#e8edf3;color:#1a2a3a;text-align:right">Lines</th><th style="background:#e8edf3;color:#1a2a3a;text-align:right">Total</th>'
          + '<th style="background:#e8edf3;color:#1a2a3a">From</th><th style="background:#e8edf3;color:#1a2a3a">Count it?</th></tr></thead><tbody>'
          + r.orderList.map(o => '<tr style="' + (o.excluded ? 'opacity:.45;text-decoration:line-through' : '') + '">'
              + '<td style="font-family:monospace">' + o.order_number + '</td><td>' + (o.date || '—') + (o.dateGuessed ? '<div style="font-size:10px;color:#b7791f">upload date — invoice had none</div>' : '') + '</td>'
              + '<td style="text-align:right">' + (o.lines || 0) + '</td>'
              + '<td style="text-align:right;font-weight:700">' + fin$(o.total, 2) + (o.tax ? '<div style="font-size:10px;color:#9db0c9">incl. ' + fin$(o.tax, 2) + ' tax</div>' : '') + '</td>'
              + '<td>' + esc(o.source)
                + (o.oms && !o.isStoreOrder ? ' <span style="color:#5a6472">· bills store order ' + o.oms + '</span>' : '')
                + (o.unpriced ? ' <span style="color:#b7791f">· ' + o.unpriced + ' unpriced line(s)</span>' : '') + (o.note ? ' <span style="color:#b7791f">· ' + esc(o.note) + '</span>' : '') + '</td>'
              + '<td>' + (o.replacedBy
                  ? (o.forced
                      ? '<span style="font-size:11px;color:#c0392b;font-weight:700">counted anyway</span> <a href="#" style="font-size:11px" onclick="finForceOrder(\'' + o.order_number + '\',false);return false">undo</a>'
                      : '<span style="font-size:11px;color:#1e8449;font-weight:700;display:inline-block">✓ filled by invoice ' + o.replacedBy.join(', ') + ' — not counted twice</span>'
                        + ' <a href="#" style="font-size:10px;color:#9db0c9" onclick="if(confirm(\'Only do this if your card statement shows BOTH this store order and the invoice charged, with no refund.\\n\\nCount this store order as a separate purchase?\'))finForceOrder(\'' + o.order_number + '\',true);return false">count anyway</a>')
                  : '<label style="font-size:11px"><input type="checkbox"' + (o.excluded ? '' : ' checked') + ' onchange="finExcludeOrder(\'' + o.order_number + '\',!this.checked)"> counted</label>')
              + '</td></tr>').join('')
          + '</tbody></table><div class="hint" style="margin-top:4px">Store orders are dropped automatically once their final invoice is here — the invoice\'s <b>FS D0…</b> number names the store order it bills. Untick anything else you don\'t want counted.</div>' + '</div>';
    }
    h += '<div class="hint" style="margin:8px 16px 0">A month with no Cosmoprof spend recorded is treated as $0 spent — which makes that month\'s royalty look higher than it should. Import the invoices or type the total.</div></div>';
    box.innerHTML = h;
  }).catch(() => {});
}

// Royalty cell: the agreed amount, with the formula figure struck through.
function finRoyaltyCell(r) {
  const edit = '<a href="#" style="font-size:10px;color:#008296" onclick="finEditRoyalty(\'' + r.month + '\');return false">' + (r.agreed ? 'change' : 'edit amount paid') + '</a>';
  let h;
  if (r.agreed) {
    const d = r.agreed.difference;
    h = (r.calculated != null ? '<div style="font-size:12px;color:#9db0c9;text-decoration:line-through">' + fin$(r.calculated, 2) + '</div>' : '')
      + '<div style="font-weight:800;color:#b7791f">' + fin$(r.agreed.paid, 2) + '</div>'
      + (d != null && Math.abs(d) >= 0.01 ? '<div style="font-size:10px;font-weight:700;color:' + (d < 0 ? '#1e8449' : '#c0392b') + '">'
          + (d < 0 ? 'deduction accepted ' + fin$(-d, 2) : 'paid ' + fin$(d, 2) + ' more') + '</div>' : '')
      + (r.agreed.note ? '<div style="font-size:10px;color:#5a6472;font-style:italic;max-width:200px;margin-left:auto">' + String(r.agreed.note).replace(/</g, '&lt;') + '</div>' : '');
  } else {
    h = '<div style="font-weight:800;color:#b7791f">' + (r.royalty == null ? '—' : fin$(r.royalty, 2)) + '</div>';
  }
  return h + '<div>' + edit + '</div><div id="royEd_' + r.month + '"></div>';
}
function finEditRoyalty(m) {
  const box = document.getElementById('royEd_' + m); if (!box) return;
  const r = ((window._royRows || []).find(x => x.month === m)) || {};
  const inp = 'padding:5px;border:1px solid #cfd8e3;border-radius:4px;font-size:12px';
  box.innerHTML = '<div style="background:#fffdf7;border:1px solid #f0d9a8;border-radius:6px;padding:8px;margin-top:6px;text-align:left">'
    + '<div style="font-size:11px;color:#5a6472">Formula says <b>' + (r.calculated == null ? '—' : fin$(r.calculated, 2)) + '</b>. What was actually paid?</div>'
    + '<input type="number" step="0.01" min="0" id="royAmt_' + m + '" value="' + (r.agreed ? r.agreed.paid : '') + '" placeholder="0.00" style="' + inp + ';width:110px;margin-top:4px">'
    + '<input id="royNote_' + m + '" value="' + (esc(r.agreed && r.agreed.note ? String(r.agreed.note) : '')) + '" placeholder="Reason (e.g. agreed deduction for …)" style="' + inp + ';width:100%;margin-top:4px">'
    + '<div style="display:flex;gap:6px;margin-top:6px">'
    + '<button class="mini" style="background:#b7791f;color:#fff;border-color:#b7791f" onclick="finSaveRoyaltyAdj(\'' + m + '\')">Save</button>'
    + (r.agreed ? '<button class="mini" onclick="document.getElementById(\'royAmt_' + m + '\').value=\'\';finSaveRoyaltyAdj(\'' + m + '\')">Use formula again</button>' : '')
    + '<button class="mini" onclick="this.closest(\'div[id^=royEd_]\').innerHTML=\'\'">Cancel</button></div></div>';
}
function finSaveRoyaltyAdj(m) {
  const v = (document.getElementById('royAmt_' + m) || {}).value;
  const note = (document.getElementById('royNote_' + m) || {}).value;
  ownerApi('/api/finance/royalty-adjust', { method: 'POST', body: JSON.stringify({ month: m, amount: v === '' ? null : v, note }) })
    .then(d => { if (d && d.ok) { toast(d.cleared ? 'Back to the formula for ' + m : 'Royalty paid saved for ' + m); loadFinPnl(); } else alert((d && d.error) || 'Failed'); });
}
function finToggleInv(m) { const r = document.getElementById('finInv_' + m); if (r) r.style.display = r.style.display === 'none' ? '' : 'none'; }
function finForceOrder(order, force) {
  ownerApi('/api/finance/spend-force', { method: 'POST', body: JSON.stringify({ order_number: order, force }) })
    .then(d => { if (d && d.ok) { toast(force ? order + ' counted separately' : order + ' back to not counted'); loadFinPnl(); } else alert((d && d.error) || 'Failed'); });
}
function finExcludeOrder(order, exclude) {
  ownerApi('/api/finance/spend-exclude', { method: 'POST', body: JSON.stringify({ order_number: order, exclude }) })
    .then(d => { if (d && d.ok) { toast(exclude ? order + ' left out of spend' : order + ' counted again'); loadFinPnl(); } else alert((d && d.error) || 'Failed'); });
}
function finSetPurchases(month, val) {
  ownerApi('/api/finance/purchases', { method: 'POST', body: JSON.stringify({ month, amount: val === '' ? null : val }) })
    .then(d => { if (d && d.ok) { toast(val === '' ? 'Using imported orders for ' + month : 'Spend saved for ' + month); loadFinPnl(); } else alert((d && d.error) || 'Failed'); });
}
// What's uncosted in a month, and the fix for each.
function finShowUncosted(month) {
  const d = window._finPnl; const box = document.getElementById('finUncosted'); if (!d || !box) return;
  const m = d.months.find(x => x.month === month); if (!m) return;
  const list = m.uncosted || [];
  const total = list.reduce((n, x) => n + x.sales, 0);
  const inp = 'padding:5px;border:1px solid #cfd8e3;border-radius:5px;font-family:monospace;font-size:12px;width:120px';
  let h = '<div class="box" style="border:2px solid #b7791f;background:#fffdf7">'
    + '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><div><b style="font-size:15px">Uncosted sales — ' + finMonthLabel(month) + '</b>'
    + '<div class="hint">' + (m.uncostedCount || list.length) + ' item(s), ' + fin$(total) + ' of sales counted with no product cost. Fix these and COGS reaches 100%.</div></div>'
    + '<button class="mini" onclick="document.getElementById(\'finUncosted\').innerHTML=\'\'">Close</button></div>'
    + '<table style="margin-top:8px;min-width:640px"><thead><tr><th>Sold as</th><th style="text-align:right">Units</th><th style="text-align:right">Sales</th><th>Why no cost</th><th>Fix</th></tr></thead><tbody>';
  for (const x of list) {
    let fix = '';
    if (x.fix === 'link-sku') {
      const id = 'lk_' + btoa(x.sku).replace(/[^A-Za-z0-9]/g, '');
      fix = '<input id="' + id + '" placeholder="ASIN it belongs to" style="' + inp + '"> <button class="mini" onclick="finLinkSku(' + JSON.stringify(x.sku).replace(/"/g, '&quot;') + ',\'' + id + '\',\'' + month + '\')">link</button>';
    } else if (x.fix === 'cost') {
      fix = '<a href="#" onclick="window._finCostQ=\'' + x.asin + '\';window._finCostAll=true;showSubTab(\'fsrc\');setTimeout(()=>finOpenEditor(\'costs\'),300);return false" style="color:#008296;font-weight:700">add cost →</a>';
    } else if (x.fix === 'duo') {
      fix = (x.missingParts || []).map(c => '<div><a href="#" onclick="window._finCostQ=\'' + c.asin + '\';window._finCostAll=true;showSubTab(\'fsrc\');setTimeout(()=>finOpenEditor(\'costs\'),300);return false" style="color:#008296;font-weight:700">cost ' + esc(String(c.name || c.asin).slice(0, 40)) + ' →</a></div>').join('')
        || '<span class="hint">save any cost to recalculate</span>';
    } else {
      fix = '<span class="hint">add it under Products to Add, then give it a cost</span>';
    }
    h += '<tr><td style="max-width:320px"><div style="font-size:13px;font-weight:600">' + (esc(x.name || x.sku || x.asin)) + '</div>'
      + '<div style="font-family:monospace;font-size:11px;color:#2563a8">' + (x.asin || ('SKU ' + x.sku)) + '</div></td>'
      + '<td style="text-align:right">' + x.units + '</td><td style="text-align:right;font-weight:700">' + fin$(x.sales) + '</td>'
      + '<td style="font-size:12px;color:#b7791f;font-weight:700">' + esc(x.reason) + '</td><td>' + fix + '</td></tr>';
  }
  if (!list.length) h += '<tr><td colspan="5" class="hint">Nothing uncosted in this month.</td></tr>';
  h += '</tbody></table>'
    + '<div class="hint" style="margin-top:6px">The costs list only shows sales from the last 90 days, and only products in your catalog. Seller SKUs with no linked product never appear there — link them here and their sales cost automatically.</div></div>';
  box.innerHTML = h;
  box.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function finLinkSku(sku, inputId, month) {
  const asin = ((document.getElementById(inputId) || {}).value || '').trim().toUpperCase();
  if (!/^B[A-Z0-9]{9}$/.test(asin)) return alert('Enter the ASIN this SKU belongs to (B followed by 9 characters).');
  ownerApi('/api/sku-map', { method: 'POST', body: JSON.stringify({ sku, asin }) }).then(d => {
    if (d && d.ok) { toast(sku + ' linked to ' + asin + ' — ' + d.linked + ' sale line(s) updated'); loadFinPnl(); setTimeout(() => finShowUncosted(month), 1500); }
    else alert((d && d.error) || 'Failed');
  });
}
function finSetPnlStart(v) {
  ownerApi('/api/finance/settings', { method: 'POST', body: JSON.stringify({ pnlStartMonth: v || '' }) })
    .then(d => { if (d && d.ok) { window._finPnlAll = false; toast(v ? 'P&L now starts ' + finMonthLabel(v) : 'Showing every month'); loadFinPnl(); } });
}
function finDrillMonth(m) { showSubTab('fprod'); const el = document.getElementById('fprodMonth'); if (el) { el.value = m; loadFinProducts(); } }

// ---------- Product Profit ----------
function loadFinProducts() {
  const b = document.getElementById('fprodBody'); if (!b) return;
  const m = (document.getElementById('fprodMonth') || {}).value || '';
  b.innerHTML = '<div class="hint" style="padding:16px">Loading…</div>';
  ownerApi('/api/finance/products' + (m ? '?month=' + m : '')).then(d => {
    if (!d || d.error || !d.items) { b.innerHTML = '<div class="box hint" style="color:#c0392b">' + (esc((d && d.error) || 'Could not load.')) + '</div>'; return; }
    window._finProd = d; renderFinProducts();
  }).catch(() => { b.innerHTML = '<div class="box hint" style="color:#c0392b">Could not load products.</div>'; });
}

function renderFinProducts() {
  const d = window._finProd, b = document.getElementById('fprodBody'); if (!d || !b) return;
  const q = ((document.getElementById('fprodSearch') || {}).value || '').toLowerCase();
  const sort = (document.getElementById('fprodSort') || {}).value || 'profit';
  let items = d.items.filter(x => x.netSales || x.units);
  if (q) items = items.filter(x => (x.name || '').toLowerCase().includes(q) || (x.asin || '').toLowerCase().includes(q) || (x.sku || '').toLowerCase().includes(q));
  const k = { profit: x => x.profit ?? -1e12, ppu: x => x.profitPerUnit ?? -1e12, margin: x => x.marginPct ?? -1e12, units: x => x.netUnits, worst: x => -(x.profit ?? 1e12) }[sort];
  items.sort((a, c) => k(c) - k(a));

  // Flags (owner's #7): what to look at first. A big seller is in the top
  // quarter by units sold this period.
  const sold = d.items.filter(x => x.netUnits > 0).map(x => x.netUnits).sort((a, c) => a - c);
  const bigAt = sold.length ? sold[Math.floor(sold.length * 0.75)] : Infinity;
  const top = new Set(d.items.filter(x => x.profit > 0).sort((a, c) => c.profit - a.profit).slice(0, 5).map(x => x.asin || x.sku));
  const flag = x => x.profit != null && x.profit < 0 ? (x.netUnits >= bigAt ? 'bigloss' : 'loss')
    : x.marginPct != null && x.marginPct < 8 ? 'thin' : top.has(x.asin || x.sku) ? 'star' : '';
  const FLAG = { bigloss: ['Big seller, losing money', '#b42d2d', '#fdecec'], loss: ['Losing money', '#b42d2d', '#fdecec'],
                 thin: ['Thin margin', '#a86b00', '#fff4dc'], star: ['Top earner', '#0b7a0b', '#e8f6ea'] };
  const allFlags = {}; d.items.filter(x => x.netSales || x.units).forEach(x => { const f = flag(x); if (f) allFlags[f] = (allFlags[f] || 0) + 1; });
  const fsel = window._fprodFlag || '';
  if (fsel) items = items.filter(x => fsel === 'loss' ? /loss/.test(flag(x)) : flag(x) === fsel);
  const lossTot = d.items.filter(x => x.profit != null && x.profit < 0).reduce((n, x) => n + x.profit, 0);

  const tot = items.reduce((t, x) => { t.u += x.netUnits; t.s += x.netSales; t.f += x.fees; if (x.profit != null) { t.p += x.profit; t.ps += x.netSales; } else t.nc++; return t; }, { u: 0, s: 0, f: 0, p: 0, ps: 0, nc: 0 });
  let h = '<div class="cards" style="flex-wrap:wrap">'
    + '<div class="card" style="border-top:3px solid #2563a8"><div class="n">' + tot.u.toLocaleString() + '</div><div class="l">Units sold</div></div>'
    + '<div class="card" style="border-top:3px solid #2563a8"><div class="n">' + fin$(tot.s) + '</div><div class="l">Net sales</div></div>'
    + '<div class="card" style="border-top:3px solid #c0392b"><div class="n">' + fin$(-tot.f) + '</div><div class="l">Amazon fees · ' + (tot.s ? (Math.abs(tot.f) / tot.s * 100).toFixed(1) : '0') + '%</div></div>'
    + '<div class="card" style="border-top:3px solid #1e8449"><div class="n" style="color:#1e8449">' + fin$(tot.p) + '</div><div class="l">Profit · ' + (tot.ps ? (tot.p / tot.ps * 100).toFixed(1) + '% margin' : '') + '</div></div>'
    + '<div class="card" style="border-top:3px solid #b42d2d;cursor:pointer" onclick="window._fprodFlag=\'loss\';renderFinProducts()"><div class="n" style="color:#b42d2d">' + ((allFlags.bigloss || 0) + (allFlags.loss || 0)) + '</div><div class="l">Losing money · ' + fin$(lossTot) + '</div></div></div>';
  const chip = (k, l, n) => '<button class="mini" onclick="window._fprodFlag=\'' + k + '\';renderFinProducts()" style="' + (fsel === k ? 'background:#0d4450;color:#fff;border-color:#0d4450' : '') + '">' + l + (n != null ? ' · ' + n : '') + '</button>';
  h += '<div style="display:flex;gap:6px;flex-wrap:wrap;margin:-4px 0 12px">' + chip('', 'All') + chip('loss', 'Losing money', (allFlags.bigloss || 0) + (allFlags.loss || 0))
    + chip('thin', 'Thin margin (under 8%)', allFlags.thin || 0) + chip('star', 'Top earners', allFlags.star || 0) + '</div>';
  const miss = new Set(); items.forEach(x => x.missing.forEach(m => miss.add(m)));
  if (tot.nc || miss.size) h += '<div class="box" style="border:2px solid #b7791f;background:#fffdf7;padding:10px 14px"><span class="hint">'
    + (tot.nc ? '<b>' + tot.nc + ' product(s) have no cost</b> and are left out of profit. ' : '')
    + (miss.size ? 'Not yet in landed cost: <b>' + [...miss].filter(x => x !== 'product cost').join(', ') + '</b>. ' : '')
    + '<a href="#" onclick="showSubTab(\'fsrc\');return false">Data Sources →</a></span></div>';

  h += '<div class="box" style="padding:0;overflow-x:auto"><table style="min-width:900px"><thead><tr>'
    + '<th style="text-align:left">Product</th><th style="text-align:right">Sold</th><th style="text-align:right">Net sales</th>'
    + '<th style="text-align:right">Amazon fees</th><th style="text-align:right">Landed cost / unit</th><th style="text-align:right">Profit / unit</th>'
    + '<th style="text-align:right">Profit</th><th style="text-align:right">Margin</th></tr></thead><tbody>';
  items.forEach((x, i) => {
    const mc = x.marginPct == null ? '#9db0c9' : (x.marginPct < 10 ? '#c0392b' : (x.marginPct >= 20 ? '#1e8449' : '#b7791f'));
    h += '<tr style="cursor:pointer" onclick="finToggleRow(' + i + ')"><td style="max-width:340px">'
      + '<div style="font-weight:600;color:#1a2a3a;font-size:13px">' + (esc(x.name || x.sku || x.asin)) + (flag(x) ? ' <span style="display:inline-block;font-size:10.5px;font-weight:800;border-radius:999px;padding:2px 8px;vertical-align:1px;white-space:nowrap;color:' + FLAG[flag(x)][1] + ';background:' + FLAG[flag(x)][2] + '">' + FLAG[flag(x)][0] + '</span>' : '') + '</div>'
      + '<div style="font-family:monospace;font-size:11px;color:#2563a8">' + (x.asin || ('SKU ' + x.sku)) + (x.missing.length ? ' · <span style="color:#b7791f;font-family:inherit">missing ' + x.missing.join(', ') + '</span>' : '') + '</div></td>'
      + '<td style="text-align:right">' + x.netUnits + (x.unitsRefunded ? '<div style="font-size:10px;color:#c0392b">' + x.unitsRefunded + ' returned</div>' : '') + '</td>'
      + '<td style="text-align:right">' + fin$(x.netSales) + '</td>'
      + '<td style="text-align:right;color:#c0392b">' + fin$(-x.fees) + '</td>'
      + '<td style="text-align:right">' + (x.landedPerUnit == null ? (x.asin ? '<a href="#" onclick="event.stopPropagation();window._finCostQ=\'' + x.asin + '\';showSubTab(\'fsrc\');setTimeout(()=>finOpenEditor(\'costs\'),300);return false" style="color:#b7791f;font-style:italic">no cost — add</a>' : '<i style="color:#b7791f">no cost</i>') : fin$(x.landedPerUnit, 2)) + '</td>'
      + '<td style="text-align:right;font-weight:700;color:' + mc + '">' + (x.profitPerUnit == null ? '—' : fin$(x.profitPerUnit, 2)) + '</td>'
      + '<td style="text-align:right;font-weight:800;color:' + mc + '">' + (x.profit == null ? '—' : fin$(x.profit)) + '</td>'
      + '<td style="text-align:right;font-weight:700;color:' + mc + '">' + (x.marginPct == null ? '—' : x.marginPct.toFixed(1) + '%') + '</td></tr>'
      + '<tr id="finRow' + i + '" style="display:none"><td colspan="8" style="background:#f7f9fb;padding:12px 16px">' + finBreakdown(x) + '</td></tr>';
  });
  h += '</tbody></table></div>';
  b.innerHTML = h;
}
function finToggleRow(i) { const r = document.getElementById('finRow' + i); if (r) r.style.display = r.style.display === 'none' ? '' : 'none'; }

function finBreakdown(x) {
  const u = x.netUnits || 0;
  const per = v => v == null ? '<span style="color:#c0392b">not tracked</span>' : fin$(v, 2);
  const sp = u ? x.netSales / u : null, fp = u ? x.fees / u : null;
  const line = (l, v, o) => '<tr><td style="padding:3px 16px 3px 0' + (o && o.b ? ';font-weight:800' : '') + '">' + l + '</td><td style="text-align:right;padding:3px 0;' + (o && o.b ? 'font-weight:800;' : '') + (o && o.c ? 'color:' + o.c : '') + '">' + v + '</td></tr>';
  let h = '<div style="display:flex;gap:28px;flex-wrap:wrap">';
  h += '<div><div style="font-size:11px;font-weight:800;color:#5a6472;margin-bottom:4px">PER UNIT</div><table style="font-size:13px">'
    + line('Average sale price', sp == null ? '—' : fin$(sp, 2))
    + line('Amazon fees', fp == null ? '—' : fin$(fp, 2), { c: '#c0392b' })
    + line('Product cost', x.unitCost == null ? '<span style="color:#c0392b">no cost</span>' : '-' + fin$(x.unitCost, 2), { c: '#c0392b' })
    + line('Supplies', x.suppliesPerUnit == null ? per(null) : '-' + fin$(x.suppliesPerUnit, 2), { c: '#c0392b' })
    + line('Labor' + (x.laborByPrepTime ? ' <span style="font-size:11px;color:#7d8b97">(by its prep time)</span>' : ''), x.laborPerUnit == null ? per(null) : '-' + fin$(x.laborPerUnit, 2), { c: '#c0392b' })
    + line('Inbound freight', x.carrierPerUnit == null ? per(null) : '-' + fin$(x.carrierPerUnit, 2), { c: '#c0392b' })
    + line('Placement fee', x.placementPerUnit == null ? per(null) : '-' + fin$(x.placementPerUnit, 2), { c: '#c0392b' })
    + line('Profit per unit', x.profitPerUnit == null ? '—' : fin$(x.profitPerUnit, 2), { b: 1, c: (x.profitPerUnit || 0) >= 0 ? '#1e8449' : '#c0392b' })
    + '</table>' + (x.regularCost != null && x.unitCost != null && Math.abs(x.regularCost - x.unitCost) > 0.01 ? '<div class="hint" style="margin-top:4px">Regular Cosmoprof cost $' + x.regularCost.toFixed(2) + ' · you hold stock at $' + x.unitCost.toFixed(2) + ' blended</div>' : '') + '</div>';
  h += '<div><div style="font-size:11px;font-weight:800;color:#5a6472;margin-bottom:4px">FOR THE PERIOD</div><table style="font-size:13px">'
    + line('Units sold', x.units + (x.unitsRefunded ? ' − ' + x.unitsRefunded + ' returned' : ''))
    + line('Gross sales', fin$(x.sales))
    + (x.refunds ? line('Refunds', fin$(x.refunds), { c: '#c0392b' }) : '')
    + (x.promotions ? line('Promotions', fin$(x.promotions), { c: '#c0392b' }) : '')
    + line('Amazon fees', fin$(x.fees), { c: '#c0392b' })
    + line('COGS', x.cogs == null ? '—' : '-' + fin$(x.cogs), { c: '#c0392b' })
    + (x.supplies != null ? line('Supplies', '-' + fin$(x.supplies), { c: '#c0392b' }) : '')
    + (x.labor != null ? line('Labor', '-' + fin$(x.labor), { c: '#c0392b' }) : '')
    + (x.freight != null ? line('Freight', '-' + fin$(x.freight), { c: '#c0392b' }) : '')
    + line('Profit', x.profit == null ? '—' : fin$(x.profit), { b: 1, c: (x.profit || 0) >= 0 ? '#1e8449' : '#c0392b' })
    + '</table></div>';
  const fd = Object.entries(x.feeDetail || {}).sort((a, c) => a[1] - c[1]);
  if (fd.length) h += '<div><div style="font-size:11px;font-weight:800;color:#5a6472;margin-bottom:4px">AMAZON FEES BY NAME</div><table style="font-size:12px">'
    + fd.map(([k, v]) => line(k, fin$(v, 2) + (u ? ' <span style="color:#9db0c9">(' + fin$(v / u, 2) + '/u)</span>' : ''), { c: '#c0392b' })).join('') + '</table></div>';
  if (x.asin) h += '<div style="align-self:flex-end"><a href="https://www.amazon.com/dp/' + x.asin + '" target="_blank" style="color:#008296;font-size:12px">View on Amazon ↗</a></div>';
  return h + '</div>';
}

// ---------- Cash & Draws ----------
function loadFinCash() {
  const b = document.getElementById('fcashBody'); if (!b) return;
  b.innerHTML = '<div class="hint" style="padding:16px">Loading…</div>';
  ownerApi('/api/finance/cash').then(d => {
    if (!d || d.error) { b.innerHTML = '<div class="box hint" style="color:#c0392b">' + (esc((d && d.error) || 'Could not load.')) + '</div>'; return; }
    const inp = 'padding:9px;border:2px solid #e2e8f0;border-radius:6px;font-size:14px;width:150px';
    const today = new Date().toISOString().slice(0, 10);
    const s = d.settings || {};
    let h = '<div class="box"><h3 style="margin:0 0 4px">Cash &amp; Draws</h3>'
      + '<div class="hint">Profit is not cash. When you buy stock, cash turns into inventory — still yours, but not something you can draw. This screen shows whether the business is growing, and how much you can take out without starving the next buy.</div></div>';

    h += '<div class="cards" style="flex-wrap:wrap">'
      + '<div class="card" style="border-top:3px solid #2563a8"><div class="n">' + (d.liquid == null ? '—' : fin$(d.liquid)) + '</div><div class="l">Cash + Amazon balance</div></div>'
      + '<div class="card" style="border-top:3px solid #7d3c98"><div class="n">' + fin$(d.inventory.total) + '</div><div class="l">Inventory at cost</div>'
      + '<div style="font-size:10px;color:#9db0c9;margin-top:3px">warehouse ' + fin$(d.inventory.warehouse) + ' · at/to Amazon ' + fin$(d.inventory.fba) + '</div></div>'
      + '<div class="card" style="border-top:3px solid #008296"><div class="n">' + (d.workingCapital == null ? '—' : fin$(d.workingCapital)) + '</div><div class="l">Working capital</div></div>'
      + '<div class="card" style="border-top:3px solid #1e8449;background:#f6fbf8"><div class="n" style="color:#1e8449">' + (d.safeToDraw == null ? '—' : fin$(d.safeToDraw)) + '</div><div class="l"><b>Safe to draw</b></div></div>'
      + '</div>';

    // how safe-to-draw is worked out
    h += '<div class="box"><b style="font-size:15px">How "safe to draw" is worked out</b><table style="margin-top:8px;font-size:14px"><tbody>'
      + '<tr><td style="padding:4px 20px 4px 0">Cash + Amazon balance</td><td style="text-align:right">' + (d.liquid == null ? '—' : fin$(d.liquid)) + '</td></tr>'
      + '<tr><td style="padding:4px 20px 4px 0">minus reserve for next buy' + (s.nextBuyMonth ? ' (' + s.nextBuyMonth + ')' : '') + '</td><td style="text-align:right;color:#c0392b">' + (s.nextBuyTarget ? '-' + fin$(s.nextBuyTarget) : '<span style="font-size:12px">not set</span>') + '</td></tr>'
      + '<tr><td style="padding:4px 20px 4px 0">minus ' + s.bufferMonths + ' month(s) of overhead</td><td style="text-align:right;color:#c0392b">' + (d.monthlyOverhead ? '-' + fin$(d.monthlyOverhead * s.bufferMonths) : '<span style="font-size:12px">none entered</span>') + '</td></tr>'
      + '<tr style="border-top:1px solid #e2e8f0"><td style="padding:4px 20px 4px 0">capped at profit earned, last 3 months</td><td style="text-align:right">' + fin$(d.trailingProfit) + (d.trailingComplete ? '' : ' <span style="color:#b7791f;font-size:11px">incomplete</span>') + '</td></tr>'
      + '<tr style="border-top:2px solid #1a2a3a;font-weight:800"><td style="padding:6px 20px 4px 0">Safe to draw</td><td style="text-align:right;color:#1e8449">' + (d.safeToDraw == null ? '—' : fin$(d.safeToDraw)) + '</td></tr>'
      + '</tbody></table>'
      + '<div class="hint" style="margin-top:6px">The cap means you never draw more than the business has actually earned, even when cash is high from a quiet buying month.</div>'
      + (d.why && d.why.length ? '<div style="margin-top:8px">' + d.why.map(w => '<div class="hint" style="color:#b7791f">⚠️ ' + w + '</div>').join('') + '</div>' : '')
      + (d.inventory.uncostedUnits ? '<div class="hint" style="color:#b7791f">⚠️ ' + d.inventory.uncostedUnits.toLocaleString() + ' units in stock have no cost, so inventory value is understated.</div>' : '')
      + '</div>';

    // enter balances
    h += '<div class="box" style="border:2px solid #2563a8;background:#f7fafd"><b style="font-size:15px">Record today\'s balances</b>'
      + '<div class="hint">Once a month is enough. Inventory value is captured automatically at the same moment, so the history below shows the snowball.</div>'
      + '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px;align-items:flex-end">'
      + '<label style="font-size:12px;font-weight:700;color:#5a6472">Date<br><input type="date" id="fcDate" value="' + today + '" style="' + inp + '"></label>'
      + '<label style="font-size:12px;font-weight:700;color:#5a6472">Bank cash $<br><input type="number" step="0.01" id="fcBank" placeholder="0.00" style="' + inp + '"></label>'
      + '<label style="font-size:12px;font-weight:700;color:#5a6472">Amazon balance $<br><input type="number" step="0.01" id="fcAmz" placeholder="0.00" style="' + inp + '"></label>'
      + '<label style="font-size:12px;font-weight:700;color:#5a6472;flex:1;min-width:160px">Note<br><input id="fcNote" placeholder="optional" style="' + inp + ';width:100%"></label>'
      + '<button class="action" onclick="finSaveCash()" style="background:#2563a8;min-width:120px">Save</button></div></div>';

    // settings
    h += '<div class="box"><b style="font-size:15px">Your reserve settings</b>'
      + '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px;align-items:flex-end">'
      + '<label style="font-size:12px;font-weight:700;color:#5a6472">Next buy size $<br><input type="number" step="100" id="fsBuy" value="' + (s.nextBuyTarget || '') + '" placeholder="e.g. 165000" style="' + inp + '"></label>'
      + '<label style="font-size:12px;font-weight:700;color:#5a6472">Next buy month<br><input type="month" id="fsBuyMonth" value="' + (s.nextBuyMonth || '') + '" style="' + inp + '"></label>'
      + '<label style="font-size:12px;font-weight:700;color:#5a6472">Months of overhead to keep<br><input type="number" step="1" min="0" id="fsBuf" value="' + s.bufferMonths + '" style="' + inp + ';width:110px"></label>'
      + '<button class="action" onclick="finSaveSettings()" style="background:#008296;min-width:120px">Save</button></div></div>';

    // history
    if (d.history && d.history.length) {
      const hs = d.history, max = Math.max(1, ...hs.map(x => x.workingCapital));
      h += '<div class="box"><b style="font-size:15px">The snowball — working capital over time</b>'
        + '<div class="hint">If this line keeps climbing, the business is building. Draws come out of the growth, not the base.</div>'
        + '<div style="display:flex;align-items:flex-end;gap:6px;height:120px;margin-top:10px;overflow-x:auto">'
        + hs.map(x => '<div style="text-align:center;min-width:52px"><div style="font-size:10px;font-weight:700;color:#008296">' + fin$(x.workingCapital / 1000, 0) + 'k</div>'
          + '<div title="Cash ' + fin$(x.liquid) + ' · inventory ' + fin$(x.inventory) + '" style="height:' + Math.max(4, x.workingCapital / max * 86) + 'px;background:linear-gradient(#008296,#5fb3b3);border-radius:3px 3px 0 0"></div>'
          + '<div style="font-size:10px;color:#5a6472">' + String(x.as_of).slice(5, 10) + '</div></div>').join('')
        + '</div></div>';
    }
    b.innerHTML = h;
  }).catch(() => { b.innerHTML = '<div class="box hint" style="color:#c0392b">Could not load.</div>'; });
}
function finSaveCash() {
  const v = id => (document.getElementById(id) || {}).value;
  if (!v('fcBank') && !v('fcAmz')) return alert('Enter at least one balance.');
  ownerApi('/api/finance/cash', { method: 'POST', body: JSON.stringify({ as_of: v('fcDate'), bank_cash: v('fcBank'), amazon_balance: v('fcAmz'), note: v('fcNote') }) })
    .then(d => { if (d && d.ok) { toast('Saved — inventory valued at ' + fin$(d.inventory_value)); loadFinCash(); } else alert((d && d.error) || 'Failed'); });
}
function finSaveSettings() {
  const v = id => (document.getElementById(id) || {}).value;
  ownerApi('/api/finance/settings', { method: 'POST', body: JSON.stringify({ nextBuyTarget: v('fsBuy'), nextBuyMonth: v('fsBuyMonth'), bufferMonths: v('fsBuf') }) })
    .then(d => { if (d && d.ok) { toast('Settings saved'); loadFinCash(); } else alert((d && d.error) || 'Failed'); });
}

// ---------- Data Sources ----------
const FIN_SRC_ACTIONS = {
  settlements: ['Import & reconcile', "showSubTab('costs')"],
  costs:       ['Enter missing costs', "finOpenEditor('costs')"],
  labor:       ['Import timesheets', "showSubTab('labor')"],
  royalty:     ['Set royalty %', "finOpenEditor('royalty')"],
  supplies:    ['Enter supply costs', "finOpenEditor('supplies')"],
  freight:     ['Pull fees from Amazon', "finOpenEditor('shipfees')"],
  overhead:    ['Enter rent & overhead', "finOpenEditor('overhead')"],
  cash:        ['Enter balances', "showSubTab('fcash')"],
  buy:         ['Set next buy', "showSubTab('fcash')"]
};
// A P&L line's fix: open Data Sources, then the editor for that line.
function finGoFix(key){ const a=FIN_SRC_ACTIONS[key]; showSubTab('fsrc'); if(a) setTimeout(()=>{ try{ new Function(a[1])(); }catch(e){} },300); }
// Backups: download one now, email one now, and when the last weekly one went.
function loadBackupBox(){
  const el=document.getElementById('backupBox'); if(!el) return;
  ownerApi('/api/backup/status').then(d=>{
    if(!d||!d.ok){ el.innerHTML=''; return; }
    const L=d.last, when=L?new Date(L.at).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):null;
    el.innerHTML='<div class="box" style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">'
      +'<div><b>🗄 Backups</b> <span class="hint">'+(L&&(L.sent||d.smtp)?(L.sent?'last emailed '+esc(when)+' to '+esc(L.to||'')+' ('+L.mb+' MB)':'last attempt '+esc(when)+': <b style="color:#c0392b">'+esc(L.error||'not sent')+'</b>'):'no emailed backup yet')
      +' · every Sunday 3 AM a full copy is emailed'+(d.smtp&&d.emailTo?' to '+esc(d.emailTo):' — <b style="color:#c0392b">email not set up (SMTP), so download one here</b>')+'</span></div>'
      +'<div style="display:flex;gap:6px"><button class="action" onclick="backupDownload(this)" style="padding:7px 12px;font-size:12px;background:#0d4450">⬇ Download backup</button>'
      +(d.smtp?'<button class="action" onclick="backupEmail(this)" style="padding:7px 12px;font-size:12px;background:#5a6472">Email one now</button>':'')+'</div></div>';
  }).catch(()=>{});
}
function backupDownload(btn){
  btn.disabled=true; btn.textContent='Preparing…';
  fetch('/api/backup/download',{headers:{'x-app-password':PW,'x-owner-password':OWNER_PW}}).then(r=>{
    if(!r.ok) throw new Error('HTTP '+r.status);
    const name=((r.headers.get('Content-Disposition')||'').match(/filename="([^"]+)"/)||[])[1]||'elevate-backup.json.gz';
    return r.blob().then(b=>{ const a=document.createElement('a'); a.href=URL.createObjectURL(b); a.download=name; document.body.appendChild(a); a.click(); a.remove(); });
  }).then(()=>toast('Backup downloaded — keep it somewhere safe')).catch(e=>toast('Backup failed: '+e.message,true))
    .finally(()=>{ btn.disabled=false; btn.textContent='⬇ Download backup'; });
}
function backupEmail(btn){
  btn.disabled=true;
  ownerApi('/api/backup/email',{method:'POST',body:'{}'}).then(d=>{
    btn.disabled=false;
    const r=d&&d.result;
    if(!r||!r.sent){ toast('Not sent: '+((r&&r.error)||(d&&d.error)||'error'),true); } else toast('Backup emailed to '+r.to);
    loadBackupBox();
  }).catch(e=>{ btn.disabled=false; toast('Not sent: '+e.message,true); });
}
function loadFinSources() {
  loadBackupBox();
  const b = document.getElementById('fsrcBody'); if (!b) return;
  ownerApi('/api/finance/sources').then(d => {
    if (!d || !d.sources) { b.innerHTML = '<div class="box hint" style="color:#c0392b">' + (esc((d && d.error) || 'Could not load.')) + '</div>'; return; }
    const col = { ok: '#1e8449', warn: '#d69e2e', missing: '#c0392b' };
    let h = '<div id="finAuto"></div><div class="box" style="padding:0">';
    for (const s of d.sources) {
      const a = FIN_SRC_ACTIONS[s.key] || [];
      h += '<div style="display:flex;align-items:center;gap:14px;padding:14px 16px;border-bottom:1px solid #eef2f6;flex-wrap:wrap">'
        + '<span style="width:14px;height:14px;border-radius:50%;background:' + col[s.status] + ';flex:none"></span>'
        + '<div style="flex:1;min-width:220px"><div style="font-weight:800;font-size:14px">' + esc(s.label) + '</div>'
        + '<div class="hint" style="margin:0">' + esc(s.detail) + '</div><div style="font-size:10px;color:#9db0c9">feeds: ' + s.feeds + '</div></div>'
        + (a[0] ? '<button class="mini" onclick="' + a[1] + '" style="padding:8px 12px">' + a[0] + ' →</button>' : '') + '</div>';
    }
    h += '</div><div id="finEditor"></div>'
      + '<div class="box"><b>Advanced tools</b><div class="hint">Raw settlement reconciliation, SKU matching, invoice cost import, backfill and reblend live here. You shouldn\'t need them day to day.</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">'
      + '<button class="mini" onclick="showSubTab(\'costs\')">Settlements &amp; cost tools</button>'
      + '<button class="mini" onclick="showSubTab(\'maphealth\')">Mapping Health</button>'
      + '<button class="mini" onclick="showSubTab(\'pnl\')">Old single-month P&amp;L</button></div></div>';
    b.innerHTML = h;
    finLoadAuto();
    if (window._finEditorOpen) finOpenEditor(window._finEditorOpen);
  });
}

// ---------- Weekly auto-refresh ----------
function finLoadAuto() {
  const box = document.getElementById('finAuto'); if (!box) return;
  ownerApi('/api/auto/status').then(d => {
    if (!d || d.error) { box.innerHTML = ''; return; }
    const phx = iso => iso ? new Date(iso).toLocaleString('en-US', { timeZone: 'America/Phoenix', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
    const last = (d.runs || [])[0];
    const steps = d.running && d.current ? d.current.steps : (last ? (last.steps || []) : []);
    const allOk = last && last.ok;
    let h = '<div class="box" style="border:2px solid ' + (d.enabled ? '#008296' : '#cfd8e3') + '">'
      + '<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-start">'
      + '<div><b style="font-size:15px">⏱ Weekly auto-refresh</b>'
      + '<div class="hint">' + (d.enabled ? 'Runs every <b>Sunday at 11:59 PM</b> Arizona time and pulls everything from Amazon for the P&amp;L. Next run: <b>' + phx(d.next) + '</b>.'
                                       : '<b>Paused.</b> Nothing will run until you turn it back on.') + '</div></div>'
      + '<div style="display:flex;gap:8px;align-items:center">'
      + '<label style="font-size:12px;font-weight:700;color:#5a6472;display:flex;gap:5px;align-items:center"><input type="checkbox"' + (d.enabled ? ' checked' : '') + ' onchange="finAutoEnabled(this.checked)"> On</label>'
      + '<button class="action" onclick="finAutoRun()" style="background:#008296;min-width:120px"' + (d.running ? ' disabled' : '') + '>' + (d.running ? 'Running…' : '▶ Run now') + '</button></div></div>';
    if (steps.length) {
      h += '<div style="margin-top:10px;font-size:12px;font-weight:800;color:#5a6472">' + (d.running ? 'RUNNING NOW' : 'LAST RUN · ' + phx(last.started_at) + (last.trigger === 'manual' ? ' (run by hand)' : '')
        + (last.finished_at ? (allOk ? ' · <span style="color:#1e8449">all steps OK</span>' : ' · <span style="color:#c0392b">some steps failed</span>') : '')) + '</div>'
        + '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:6px;margin-top:6px">'
        + steps.map(s => '<div style="background:#f7f9fb;border-radius:6px;padding:6px 9px;border-left:3px solid ' + (s.finished ? (s.ok ? '#1e8449' : '#c0392b') : '#d69e2e') + '">'
            + '<div style="font-size:12px;font-weight:700">' + (s.finished ? (s.ok ? '✓ ' : '✗ ') : '… ') + esc(s.name) + '</div>'
            + '<div style="font-size:11px;color:' + (s.ok || !s.finished ? '#5a6472' : '#c0392b') + '">' + String(s.detail || (s.finished ? '' : 'working…')).replace(/</g, '&lt;').slice(0, 160) + '</div></div>').join('')
        + '</div>';
    }
    const em = d.email || {};
    h += '<div class="hint" style="margin-top:10px">📧 ' + (em.configured
        ? 'Each Sunday run emails its result to <b>' + esc(em.to) + '</b>. <a href="#" onclick="finAutoTestEmail();return false" style="color:#008296">Send a test email</a>'
        : 'Weekly result email is <b>off</b> — set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and REPORT_EMAIL_TO in Railway to turn it on.') + '</div>';
    h += '<div class="hint" style="margin-top:10px"><b>Still yours to add</b> — these live outside Amazon: Cosmoprof invoices (Import costs), Homebase timesheets (Labor tab), bank balances (Cash &amp; Draws). The lights below show when one is overdue.</div></div>';
    box.innerHTML = h;
    if (d.running) setTimeout(finLoadAuto, 10000);
  }).catch(() => {});
}
function finAutoRun() {
  if (!confirm('Run the full refresh now?\n\nIt pulls settlements, shipment fees, inventory and costs from Amazon. Allow 5–15 minutes; you can keep using the app.')) return;
  ownerApi('/api/auto/run', { method: 'POST', body: '{}' }).then(() => { toast('Refresh started'); setTimeout(finLoadAuto, 1500); });
}
function finAutoTestEmail() {
  ownerApi('/api/auto/test-email', { method: 'POST', body: '{}' }).then(d => {
    if (d && d.ok && d.sent) toast('Test email sent to ' + d.to); else toast((d && (d.error || 'Not sent — SMTP not configured')), true);
  }).catch(e => toast('Email failed: ' + e.message, true));
}
function finAutoEnabled(on) {
  ownerApi('/api/auto/enabled', { method: 'POST', body: JSON.stringify({ enabled: on }) }).then(() => { toast(on ? 'Weekly refresh on' : 'Weekly refresh paused'); finLoadAuto(); });
}
function finOpenEditor(which) {
  window._finEditorOpen = which;
  if (!document.getElementById('finEditor')) { showSubTab('fsrc'); return; }
  const box = document.getElementById('finEditor');
  const inp = 'padding:7px;border:2px solid #e2e8f0;border-radius:6px;font-size:13px';
  if (which === 'costs') { finLoadCostList(); return; }
  if (which === 'shipfees') { finShipFeesPanel(); return; }
  if (which === 'royalty') {
    ownerApi('/api/finance/settings').then(st => {
      box.innerHTML = '<div class="box" style="border:2px solid #b7791f"><b style="font-size:15px">Royalty</b>'
        + '<div class="hint">Each month: <b>(Amazon deposits received − Cosmoprof spend) × %</b>. Worked out month by month on the P&amp;L worksheet.</div>'
        + '<div style="display:flex;gap:14px;align-items:flex-end;margin-top:10px;flex-wrap:wrap">'
        + '<label style="font-size:11px;font-weight:700;color:#5a6472">Royalty %<br><input type="number" step="0.1" min="0" max="100" id="royPct" value="' + (st.royaltyPct == null ? '' : st.royaltyPct) + '" placeholder="e.g. 15" style="' + inp + ';width:110px"></label>'
        + '<label style="font-size:12px;font-weight:700;color:#5a6472;display:flex;gap:6px;align-items:center;padding-bottom:8px"><input type="checkbox" id="royCarry"' + (st.royaltyCarry ? ' checked' : '') + '> Carry a negative month into the next</label>'
        + '<button class="action" onclick="finSaveRoyalty()" style="background:#b7791f;min-width:110px">Save</button>'
        + '<button class="mini" onclick="finCloseEditor()">Close</button></div>'
        + '<div class="hint" style="margin-top:6px">Leave blank and save to remove it.</div></div>';
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
  if (which === 'supplies') {
    ownerApi('/api/finance/supplies').then(d => {
      box.innerHTML = '<div class="box" style="border:2px solid #008296"><b style="font-size:15px">Supplies per unit, by size</b>'
        + '<div class="hint">Bags, labels, tape, box share, bubble — whatever each unit consumes. Products are sorted into sizes from their names.</div>'
        + '<table style="margin-top:8px"><thead><tr><th>Size</th><th style="text-align:right">Products</th><th>$ per unit</th></tr></thead><tbody>'
        + d.items.map(x => '<tr><td>' + esc(x.label) + '</td><td style="text-align:right">' + x.products + '</td>'
          + '<td><input type="number" step="0.01" min="0" data-size="' + x.size_key + '" value="' + (x.per_unit == null ? '' : Number(x.per_unit)) + '" placeholder="not set" style="' + inp + ';width:110px"></td></tr>').join('')
        + '</tbody></table><div style="display:flex;gap:8px;margin-top:10px"><button class="action" onclick="finSaveSupplies()" style="background:#008296;flex:1">Save supply costs</button>'
        + '<button class="mini" onclick="finCloseEditor()">Close</button></div></div>';
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
  if (which === 'overhead') {
    ownerApi('/api/finance/overhead').then(d => {
      const cats = ['Rent', 'Utilities', 'Insurance', 'Software', 'Payroll (non-prep)', 'Vehicle', 'Professional fees', 'Loan payment', 'Other'];
      let h = '<div class="box" style="border:2px solid #7d3c98"><b style="font-size:15px">Rent &amp; overhead</b>'
        + '<div class="hint">Fixed monthly costs that don\'t depend on how much you sell. Set a start month so moving warehouses doesn\'t rewrite history — end the old rent, add the new one. Category <b>Loan payment</b> goes on its own line (Amazon loan payment) under Royalty, not in overhead; set Until to the last payment month.</div>'
        + '<table style="margin-top:8px"><thead><tr><th>Item</th><th>Category</th><th style="text-align:right">Per month</th><th>From</th><th>Until</th><th></th></tr></thead><tbody>';
      h += d.items.map(x => '<tr style="' + (x.active ? '' : 'opacity:.5') + '"><td>' + esc(x.name) + '</td><td>' + (x.category || '') + '</td>'
        + '<td style="text-align:right;font-weight:700">' + fin$(Number(x.monthly_amount), 2) + '</td>'
        + '<td>' + (x.start_month || 'always') + '</td><td>' + (x.end_month || 'ongoing') + '</td>'
        + '<td><button class="mini" onclick=\'finEditOverhead(' + JSON.stringify(x).replace(/'/g, '&#39;') + ')\'>Edit</button> '
        + '<button class="mini" onclick="finDelOverhead(' + x.id + ')" style="color:#c0392b">✕</button></td></tr>').join('')
        || '<tr><td colspan="6" class="hint">Nothing yet.</td></tr>';
      h += '</tbody></table>'
        + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:flex-end;background:#f7f9fb;padding:10px;border-radius:6px">'
        + '<input type="hidden" id="ohId">'
        + '<label style="font-size:11px;font-weight:700;color:#5a6472">Item<br><input id="ohName" placeholder="Warehouse rent" style="' + inp + ';width:170px"></label>'
        + '<label style="font-size:11px;font-weight:700;color:#5a6472">Category<br><select id="ohCat" style="' + inp + '">' + cats.map(c => '<option>' + c + '</option>').join('') + '</select></label>'
        + '<label style="font-size:11px;font-weight:700;color:#5a6472">$ / month<br><input type="number" step="0.01" id="ohAmt" style="' + inp + ';width:110px"></label>'
        + '<label style="font-size:11px;font-weight:700;color:#5a6472">From<br><input type="month" id="ohFrom" style="' + inp + '"></label>'
        + '<label style="font-size:11px;font-weight:700;color:#5a6472">Until<br><input type="month" id="ohTo" style="' + inp + '"></label>'
        + '<button class="action" onclick="finSaveOverhead()" style="background:#7d3c98;min-width:110px" id="ohBtn">Add</button>'
        + '<button class="mini" onclick="finCloseEditor()">Close</button></div>'
        + '<div class="hint" style="margin-top:6px">Leave <b>From</b> blank to apply it to every month. Leave <b>Until</b> blank if it\'s ongoing.</div></div>';
      box.innerHTML = h;
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
}
function finSaveRoyalty() {
  const v = (document.getElementById('royPct') || {}).value;
  const carry = !!(document.getElementById('royCarry') || {}).checked;
  ownerApi('/api/finance/settings', { method: 'POST', body: JSON.stringify({ royaltyPct: v === '' ? null : v, royaltyCarry: carry }) })
    .then(d => { if (d && d.ok) { toast('Royalty saved'); loadFinSources(); } else alert((d && d.error) || 'Failed'); });
}
// ---------- Missing-cost worklist ----------
function finLoadCostList() {
  const box = document.getElementById('finEditor'); if (!box) return;
  const all = window._finCostAll ? '1' : '0';
  box.innerHTML = '<div class="box hint">Loading products…</div>';
  ownerApi('/api/finance/missing-costs?all=' + all).then(d => {
    if (!d || !d.items) { box.innerHTML = '<div class="box hint" style="color:#c0392b">' + (esc((d && d.error) || 'Could not load.')) + '</div>'; return; }
    window._finCost = d; finRenderCostList();
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}
function finRenderCostList() {
  const d = window._finCost, box = document.getElementById('finEditor'); if (!d || !box) return;
  const q = (window._finCostQ || '').toLowerCase();
  const items = d.items.filter(x => !q || (x.name || '').toLowerCase().includes(q) || (x.asin || '').toLowerCase().includes(q) || (x.cosmo || '').includes(q));
  const pct = d.coverage == null ? null : Math.round(d.coverage * 100);
  const todo = d.items.filter(x => x.state === 'none').length;
  const withSales = d.items.filter(x => x.state === 'none' && x.sales90 > 0).length;
  let h = '<div class="box" style="border:2px solid #1e8449">'
    + '<div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:flex-start">'
    + '<div><b style="font-size:15px">Enter missing costs</b>'
    + '<div class="hint">Type what you pay Cosmoprof per unit. Your price is used <b>only until an invoice for that product is imported</b> — then the invoice takes over on its own. Biggest sellers are first, so each one you do fixes the most.</div>'
    + (d.bundleCount ? '<div class="hint" style="color:#7d3c98"><b>Duos aren\'t listed.</b> Each of your ' + d.bundleCount + ' duos is costed automatically as the sum of its bottles, so price the shampoo and the conditioner and the duo is done. Duo sales are counted under each bottle below.</div>' : '')
    + '</div>'
    + '<button class="mini" onclick="finCloseEditor()">Close</button></div>';
  if (pct != null) h += '<div style="margin-top:10px"><div style="display:flex;justify-content:space-between;font-size:12px;font-weight:700;color:#5a6472">'
    + '<span>Last 90 days of sales with a cost</span><span style="color:' + (pct >= 90 ? '#1e8449' : '#b7791f') + '">' + pct + '%' + (pct >= 90 ? ' ✓ margin now shows on P&amp;L' : ' — margin shows at 90%') + '</span></div>'
    + '<div style="height:10px;background:#eef2f6;border-radius:5px;overflow:hidden;margin-top:4px"><div style="height:100%;width:' + pct + '%;background:' + (pct >= 90 ? '#1e8449' : '#d69e2e') + '"></div></div>'
    + '<div class="hint" style="margin-top:4px">' + todo + ' product(s) without a cost · ' + withSales + ' of them sold in the last 90 days</div></div>';
  h += '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;align-items:center">'
    + '<input placeholder="Search name, ASIN or Cosmo #" value="' + (window._finCostQ || '').replace(/"/g, '&quot;') + '" oninput="window._finCostQ=this.value;finRenderCostList();this.focus()" id="finCostQ" style="flex:1;min-width:200px;padding:8px;border:2px solid #e2e8f0;border-radius:6px">'
    + '<label style="font-size:12px;font-weight:700;color:#5a6472"><input type="checkbox"' + (window._finCostAll ? ' checked' : '') + ' onchange="window._finCostAll=this.checked;finLoadCostList()"> include products that already have a cost</label>'
    + '<button class="mini" onclick="showSubTab(\'costs\')">Import invoice PDFs instead</button></div>';
  h += '<div style="overflow-x:auto;margin-top:10px"><table style="min-width:800px"><thead><tr><th>Product</th><th>Cosmo #</th><th style="text-align:right">Sold · 90 days</th><th>Cost per unit</th><th>Status</th></tr></thead><tbody>';
  if (!items.length) h += '<tr><td colspan="5" class="hint" style="padding:14px">' + (q ? 'Nothing matches.' : 'Every product has a cost. 🎉') + '</td></tr>';
  items.forEach(x => {
    const id = 'mc_' + x.asin;
    const badge = x.state === 'invoice' ? '<span style="font-size:11px;font-weight:700;color:#1e8449">from invoices · $' + x.cost.toFixed(2) + '</span>'
                : x.state === 'manual' ? '<span style="font-size:11px;font-weight:700;color:#7d3c98">your price · until an invoice arrives</span>'
                : '<span style="font-size:11px;font-weight:700;color:#c0392b">no cost</span>';
    h += '<tr id="row_' + id + '"><td style="max-width:360px"><div style="display:flex;gap:8px;align-items:center">'
      + (x.image ? '<img src="' + x.image + '" style="width:34px;height:34px;object-fit:contain;flex:none">' : '')
      + '<div><div style="font-size:13px;font-weight:600">' + (esc(x.name || x.asin)) + '</div>'
      + '<div style="font-family:monospace;font-size:11px;color:#2563a8">' + x.asin + '</div></div></div></td>'
      + '<td id="cz_' + id + '">' + finCosmoCell(x) + '</td>'
      + '<td style="text-align:right">' + (x.units90 ? x.units90.toLocaleString() + ' units<div style="font-size:11px;color:#5a6472">' + fin$(x.sales90) + '</div>'
          + ((x.viaDuo || []).length ? '<div style="font-size:10px;color:#7d3c98;margin-top:2px">' + (x.soloUnits ? x.soloUnits.toLocaleString() + ' alone · ' : '')
            + x.viaDuo.map(v => v.units.toLocaleString() + ' in ' + String(v.name).replace(/Paul Mitchell\s*/i, '').slice(0, 42)).join(' · ') + '</div>' : '')
        : '<span style="color:#cfd8e3">—</span>') + '</td>'
      + '<td>' + (x.state === 'invoice'
          ? '<span style="color:#9db0c9;font-size:12px">set by invoices</span>'
          : '<div style="display:flex;gap:4px;align-items:center"><span style="font-weight:700">$</span><input id="' + id + '" type="number" step="0.01" min="0" value="' + (x.manualCost != null ? x.manualCost : '') + '" placeholder="0.00"'
            + ' onkeydown="if(event.key===\'Enter\')finSaveManualCost(\'' + x.asin + '\')" style="width:90px;padding:6px;border:2px solid #e2e8f0;border-radius:6px;text-align:right">'
            + '<button class="mini" onclick="finSaveManualCost(\'' + x.asin + '\')">Save</button></div>') + '</td>'
      + '<td id="st_' + id + '">' + badge + '</td></tr>';
  });
  h += '</tbody></table></div><div class="hint" style="margin-top:6px">Press <b>Enter</b> to save and move to the next one. Clear the box and save to remove a price you typed.</div></div>';
  box.innerHTML = h;
  const qEl = document.getElementById('finCostQ');
  if (qEl && window._finCostQ) { qEl.focus(); qEl.setSelectionRange(qEl.value.length, qEl.value.length); }
}
function finCosmoCell(x) {
  const nums = String(x.cosmo || '').split(',').map(t => t.trim()).filter(Boolean);
  if (nums.length) return nums.map(n => '<div style="display:flex;gap:6px;align-items:center;white-space:nowrap;margin:2px 0">'
      + '<span style="font-family:monospace;font-size:14px;font-weight:800;letter-spacing:.5px;user-select:all">' + n + '</span>'
      + '<button class="mini" style="padding:2px 7px" title="Copy ' + n + '" onclick="finCopyCosmo(\'' + n + '\',this)">copy</button></div>').join('');
  return '<div style="display:flex;gap:4px;align-items:center">'
    + '<input id="cn_' + x.asin + '" placeholder="add #" inputmode="numeric" maxlength="7" style="width:82px;padding:5px;border:1px dashed #cfd8e3;border-radius:5px;font-family:monospace"'
    + ' onkeydown="if(event.key===\'Enter\')finAddCosmo(\'' + x.asin + '\')">'
    + '<button class="mini" style="padding:2px 7px" onclick="finAddCosmo(\'' + x.asin + '\')">add</button></div>';
}
function finCopyCosmo(n, btn) {
  const done = () => { if (btn) { const t = btn.textContent; btn.textContent = '✓ copied'; setTimeout(() => btn.textContent = t, 1200); } };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(n).then(done).catch(() => prompt('Copy this Cosmo #:', n));
  else prompt('Copy this Cosmo #:', n);
}
function finAddCosmo(asin, force) {
  const el = document.getElementById('cn_' + asin); const v = el ? el.value.trim() : '';
  if (!v) return;
  ownerApi('/api/finance/add-cosmo', { method: 'POST', body: JSON.stringify({ asin, cosmo_num: v, force: !!force }) }).then(d => {
    if (d && d.conflict) {
      if (confirm('Cosmo # ' + d.cosmo_num + ' already belongs to:\n' + (d.otherName || d.otherAsin) + '\n\nMove it to this product instead? Future invoice lines with this number will then go here.')) finAddCosmo(asin, true);
      return;
    }
    if (!d || !d.ok) return alert((d && d.error) || 'Could not save');
    const it = (window._finCost.items || []).find(x => x.asin === asin);
    if (it) it.cosmo = d.cosmo_num;
    const cell = document.getElementById('cz_mc_' + asin); if (cell && it) cell.innerHTML = finCosmoCell(it);
    toast('Cosmo # ' + d.cosmo_num + ' saved — scan a bottle at check-in to verify it');
  });
}
function finSaveManualCost(asin) {
  const el = document.getElementById('mc_' + asin); if (!el) return;
  const v = el.value.trim();
  const st = document.getElementById('st_mc_' + asin);
  if (st) st.innerHTML = '<span class="hint">saving…</span>';
  ownerApi('/api/finance/manual-cost', { method: 'POST', body: JSON.stringify({ asin, unit_cost: v === '' ? null : v }) }).then(d => {
    if (!d || !d.ok) { if (st) st.innerHTML = '<span style="color:#c0392b;font-size:11px">' + (esc((d && d.error) || 'Failed')) + '</span>'; return; }
    const it = (window._finCost.items || []).find(x => x.asin === asin);
    if (it) { it.manualCost = v === '' ? null : Number(v); it.state = v === '' ? 'none' : 'manual'; it.cost = d.cost; }
    if (st) st.innerHTML = v === '' ? '<span style="font-size:11px;font-weight:700;color:#c0392b">no cost</span>'
                                    : '<span style="font-size:11px;font-weight:700;color:#1e8449">✓ saved · $' + Number(v).toFixed(2) + '</span>';
    // jump to the next empty box
    const inputs = [...document.querySelectorAll('#finEditor input[id^="mc_"]')];
    const i = inputs.indexOf(el);
    const next = inputs.slice(i + 1).find(n => !n.value);
    if (next && v !== '') { next.focus(); next.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  }).catch(() => { if (st) st.innerHTML = '<span style="color:#c0392b;font-size:11px">Failed</span>'; });
}
// ---------- Pull freight + placement fees from Amazon ----------
function finShipFeesPanel() {
  const box = document.getElementById('finEditor'); if (!box) return;
  box.innerHTML = '<div class="box" style="border:2px solid #2563a8">'
    + '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><div><b style="font-size:15px">Pull freight &amp; placement fees from Amazon</b>'
    + '<div class="hint">Reads each Send-to-Amazon plan: the placement fee you accepted and the partnered-carrier quote you chose. You\'ll see a preview first — nothing is saved until you press <b>Save</b>, and figures you entered or a settlement confirmed are never overwritten.</div></div>'
    + '<button class="mini" onclick="finCloseEditor()">Close</button></div>'
    + '<div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">'
    + '<label style="font-size:12px;font-weight:700;color:#5a6472">Look back <select id="sfDays" style="padding:6px;border:2px solid #e2e8f0;border-radius:6px">'
    + '<option value="120">4 months</option><option value="180" selected>6 months</option><option value="270">9 months</option></select></label>'
    + '<button class="action" onclick="finShipFeesStart()" style="background:#2563a8;min-width:170px">⤓ Pull from Amazon</button></div>'
    + '<div id="sfOut" style="margin-top:10px"></div>'
    + '<div id="sfSettled" style="margin-top:14px;border-top:1px solid #eef2f6;padding-top:10px"></div></div>';
  box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  finShipFeesPoll(true);
  finSettledInbound();
}
// What Amazon actually billed for inbound, from the imported settlements.
function finSettledInbound() {
  const box = document.getElementById('sfSettled'); if (!box) return;
  ownerApi('/api/finance/inbound-settled').then(d => {
    if (!d || !d.months) return;
    let h = '<b style="font-size:14px">From your settlements — what Amazon actually billed</b>'
      + '<div class="hint">These are real charges, not quotes, and they cover every shipment however it was created. '
      + '<b>Spread</b> = matched to a shipment in the app, charged per unit as it sells. <b>Charged to month</b> = no matching shipment, so it\'s charged in the month billed.</div>';
    if (!d.months.length) { box.innerHTML = h + '<div class="hint" style="color:#b7791f">No inbound charges found in your settlements.</div>'; return; }
    if (!d.anyShipmentIds) h += '<div class="hint" style="color:#b7791f;font-weight:700">None of these carry a shipment ID yet — run <b>↻ Re-import all</b> on settlements once so each charge is matched to its shipment.</div>';
    h += '<table style="margin-top:6px;font-size:12px"><thead><tr><th>Month billed</th><th style="text-align:right">Spread over units</th><th style="text-align:right">Charged to month</th><th>Charges</th></tr></thead><tbody>'
      + d.months.map(m => '<tr><td style="font-weight:700">' + finMonthLabel(m.month) + '</td>'
          + '<td style="text-align:right">' + fin$(m.spread, 2) + '</td><td style="text-align:right">' + fin$(m.charged, 2) + '</td>'
          + '<td><details><summary style="cursor:pointer;color:#2563a8">' + m.lines.length + ' line(s)</summary>'
          + m.lines.map(l => '<div>' + (l.shipmentId ? '<span style="font-family:monospace">' + l.shipmentId + '</span>' : '<i>no shipment ID</i>')
              + ' · ' + esc(l.description) + ' · <b>' + fin$(l.amount, 2) + '</b>' + (l.shipmentId && !l.inApp ? ' <span style="color:#b7791f">(not in app)</span>' : '') + '</div>').join('')
          + '</details></td></tr>').join('')
      + '</tbody></table>';
    box.innerHTML = h;
  }).catch(() => {});
}
function finShipFeesStart() {
  const days = (document.getElementById('sfDays') || {}).value || 180;
  ownerApi('/api/shipment-fees/pull', { method: 'POST', body: JSON.stringify({ sinceDays: days }) }).then(() => finShipFeesPoll());
}
function finShipFeesPoll(once) {
  const out = document.getElementById('sfOut'); if (!out) return;
  ownerApi('/api/shipment-fees/status').then(d => {
    if (!d) return;
    if (d.running) { out.innerHTML = '<div class="hint">Asking Amazon… ' + (d.progress || '') + '</div>'; setTimeout(finShipFeesPoll, 2500); return; }
    if (d.error) { out.innerHTML = '<div class="hint" style="color:#c0392b"><b>Amazon returned an error:</b> ' + esc(d.error) + '</div>'; return; }
    if (!d.done) { if (!once) out.innerHTML = ''; return; }
    finShipFeesRender(d);
  });
}
function finShipFeesRender(d) {
  const out = document.getElementById('sfOut'); if (!out) return;
  const rows = d.rows || [];
  const act = { fill: ['will add', '#1e8449'], update: ['will update', '#2563a8'], same: ['matches', '#9db0c9'], keep: ['keeping yours', '#b7791f'], none: ['—', '#cfd8e3'] };
  const cellFor = x => {
    const a = act[x.action] || act.none;
    return '<div style="font-weight:700">' + (x.amazon ? fin$(x.amazon, 2) : '—') + '</div>'
      + '<div style="font-size:10px;font-weight:700;color:' + a[1] + '">' + a[0] + '</div>'
      + (x.action === 'keep' ? '<div style="font-size:10px;color:#5a6472">you have ' + fin$(x.current.amount, 2) + '</div>' : '');
  };
  const toSave = rows.filter(r => r.shipmentId && (['fill', 'update'].includes(r.freight.action) || ['fill', 'update'].includes(r.placement.action))).length;
  const notInApp = rows.filter(r => !r.inApp).length;
  let h = '<div class="hint"><b>' + d.plans + '</b> plan(s) found · <b>' + rows.length + '</b> shipment(s) · <b>' + toSave + '</b> to fill in'
    + (notInApp ? ' · ' + notInApp + ' not shipped through the app yet' : '') + '</div>';
  (d.failedPlans || []).forEach(f => {
    h += '<div class="hint" style="color:#c0392b"><b>Could not read plan ' + (f.plan || '') + '</b> (' + String(f.created || '').slice(0, 10) + '): '
      + String(f.error || '').replace(/</g, '&lt;') + '</div>';
  });
  if ((d.planList || []).length) {
    h += '<details style="margin:6px 0"><summary style="cursor:pointer;font-size:12px;font-weight:700;color:#2563a8">Every plan Amazon returned (' + d.planList.length + ')</summary>'
      + '<table style="font-size:12px;margin-top:4px"><thead><tr><th>Plan</th><th>Created</th><th>Status</th><th style="text-align:right">Shipments</th><th style="text-align:right">Placement</th><th>Note</th></tr></thead><tbody>'
      + d.planList.map(p => '<tr><td>' + p.plan + '</td><td>' + String(p.created || '').slice(0, 10) + '</td><td>' + (p.status || '') + '</td>'
          + '<td style="text-align:right">' + p.shipments + '</td><td style="text-align:right">' + (p.placement ? fin$(p.placement, 2) : '—') + '</td>'
          + '<td style="color:#b7791f">' + (esc(p.note || '')) + '</td></tr>').join('')
      + '</tbody></table></details>';
  }
  h += '<div style="overflow-x:auto"><table style="margin-top:6px;min-width:720px"><thead><tr><th>Shipment</th><th>Plan created</th><th style="text-align:right">Units</th>'
    + '<th style="text-align:right">Freight</th><th style="text-align:right">Placement</th><th>Carrier</th></tr></thead><tbody>'
    + (rows.length ? rows.map(r => '<tr><td><div style="font-family:monospace;font-weight:700">' + (r.shipmentId || '(no ID yet)') + '</div>'
        + '<div style="font-size:11px;color:#5a6472">' + (esc(r.name || r.plan || '')) + '</div>'
        + (r.inApp ? '' : '<div style="font-size:10px;color:#2563a8">not shipped through the app yet — fees will attach once it is</div>') + '</td>'
        + '<td>' + String(r.planCreated || '').slice(0, 10) + '</td><td style="text-align:right">' + (r.units || 0).toLocaleString() + '</td>'
        + '<td style="text-align:right">' + cellFor(r.freight) + '</td><td style="text-align:right">' + cellFor(r.placement) + '</td>'
        + '<td style="font-size:11px">' + (r.carrier || (r.solution === 'USE_YOUR_OWN_CARRIER' ? 'your own carrier — enter freight by hand' : '—')) + '</td></tr>').join('')
      : '<tr><td colspan="6" class="hint">Amazon returned no Send-to-Amazon plans in that window. Shipments made in the older workflow aren\'t available from this API — enter those by hand.</td></tr>')
    + '</tbody></table></div>';
  if (toSave) h += '<button class="action" onclick="finShipFeesApply()" style="background:#1e8449;margin-top:10px;min-width:200px">✓ Save ' + toSave + ' shipment(s)</button>';
  else if (rows.length) h += '<div class="hint" style="margin-top:8px;color:#1e8449;font-weight:700">Nothing to fill in — every shipment in the app already has these fees.</div>';
  out.innerHTML = h;
}
function finShipFeesApply() {
  ownerApi('/api/shipment-fees/apply', { method: 'POST', body: '{}' }).then(d => {
    if (d && d.ok) { toast('Saved ' + d.written + ' fee(s) from Amazon'); finShipFeesPoll(true); }
    else alert((d && d.error) || 'Failed');
  });
}
function finCloseEditor() { window._finEditorOpen = null; const b = document.getElementById('finEditor'); if (b) b.innerHTML = ''; }
function finSaveSupplies() {
  const items = [...document.querySelectorAll('#finEditor input[data-size]')].map(i => ({ size_key: i.dataset.size, per_unit: i.value === '' ? null : i.value }));
  ownerApi('/api/finance/supplies', { method: 'POST', body: JSON.stringify({ items }) })
    .then(d => { if (d && d.ok) { toast('Supply costs saved'); loadFinSources(); } else alert((d && d.error) || 'Failed'); });
}
function finEditOverhead(x) {
  document.getElementById('ohId').value = x.id; document.getElementById('ohName').value = x.name;
  document.getElementById('ohCat').value = x.category || 'Other'; document.getElementById('ohAmt').value = Number(x.monthly_amount);
  document.getElementById('ohFrom').value = x.start_month || ''; document.getElementById('ohTo').value = x.end_month || '';
  document.getElementById('ohBtn').textContent = 'Update';
}
function finSaveOverhead() {
  const v = id => (document.getElementById(id) || {}).value;
  if (!v('ohName') || !v('ohAmt')) return alert('Enter an item and a monthly amount.');
  ownerApi('/api/finance/overhead', { method: 'POST', body: JSON.stringify({ id: v('ohId') || null, name: v('ohName'), category: v('ohCat'),
    monthly_amount: v('ohAmt'), start_month: v('ohFrom') || null, end_month: v('ohTo') || null }) })
    .then(d => { if (d && d.ok) { toast('Saved'); loadFinSources(); } else alert((d && d.error) || 'Failed'); });
}
function finDelOverhead(id) {
  if (!confirm('Delete this overhead item? It will be removed from every month.\n\nIf it just ended, use Edit and set an "Until" month instead.')) return;
  ownerApi('/api/finance/overhead/' + id, { method: 'DELETE' }).then(() => loadFinSources());
}


// ==================== MONTHLY P&L ====================
function loadPnl(){
  const b=document.getElementById('pnlBody'); if(!b)return;
  let m=(document.getElementById('pnlMonth')||{}).value||'';
  if(!m){ const d=new Date(); m=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0');
          const el=document.getElementById('pnlMonth'); if(el) el.value=m; }
  b.innerHTML='<div class="hint" style="padding:16px">Building…</div>';
  ownerApi('/api/pnl?month='+encodeURIComponent(m)).then(d=>{
    if(!d||d.error){ b.innerHTML='<div class="hint" style="padding:16px;color:#c0392b">'+(esc((d&&d.error)||'Could not load — deploy the latest server.js.'))+'</div>'; return; }
    const money=v=>(v==null?null:(v<0?'-$':'$')+Math.abs(v).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2}));
    const line=(label,val,opts)=>{
      opts=opts||{};
      const missing=(val==null);
      return '<tr'+(opts.bold?' style="font-weight:800"':'')+(opts.top?' style="border-top:2px solid #cfd8e3;font-weight:800"':'')+'>'
        +'<td style="padding:7px 0">'+esc(label)
        +(opts.note?'<div style="font-size:11px;color:#9db0c9;font-weight:400">'+esc(opts.note)+'</div>':'')+'</td>'
        +'<td style="text-align:right;white-space:nowrap;'+(opts.neg?'color:#c0392b;':'')+(opts.bold||opts.top?'font-size:16px;':'')+'">'
        +(missing?'<span style="color:#b7791f;font-weight:700">— not tracked yet</span>':money(val))+'</td>'
        +'<td style="text-align:right;width:120px">'+(opts.src||'')+'</td></tr>';
    };
    const tag=(t,c)=>'<span style="font-size:10px;font-weight:800;padding:2px 7px;border-radius:9px;background:'+c+'">'+t+'</span>';
    const REAL=tag('ACTUAL','#eafaf1'), CALC=tag('CALC','#eef4fb'), TODO=tag('TO DO','#fdf3e6');

    let h='';
    if(!d.hasSettlements){
      h+='<div class="box" style="border:2px solid #b7791f;background:#fffdf7"><b style="color:#b7791f">No settlement data for this month</b>'
        +'<div class="hint">Revenue and Amazon fees come from settlement reports. Pull them from <b>Costs &amp; Profit → Real Amazon settlements</b> first. Everything below will be zero until then.</div></div>';
    }
    h+='<div class="box"><table style="width:100%"><tbody>';
    h+=line('Revenue', d.revenue||0, {src:REAL});
    h+=line('Refunds', d.refunds||0, {neg:true, src:REAL});
    h+=line('Net sales', d.netSales||0, {top:true});
    h+=line('Amazon selling fees', d.amazonFees||0, {neg:true, src:REAL, note:'referral, FBA, refund commission'});
    if(d.inboundFeesFromSettlement) h+=line('Inbound fees (settled)', d.inboundFeesFromSettlement, {neg:true, src:REAL});
    h+=line('Deposited', d.deposited||0, {top:true});
    h+=line('Product cost (COGS)', d.cogs==null?null:-d.cogs, {neg:true, src:CALC,
      note:'units sold × blended cost'
        +(d.cogsMissingCount?' · '+d.cogsMissingCount+' ASIN(s) have no cost lot yet':'')
        +(d.unmatchedSkuLines?' · '+d.unmatchedSkuLines+' line(s) have a SKU with no ASIN — press Match SKUs to ASINs':'')
        +(d.pricedAsins!=null?' · '+d.pricedAsins+' product(s) have a cost on file':'')});
    if(d.inboundAllocated==null && d.inboundCaptured>0){
      // captured but nothing has sold yet to carry it
      h+='<tr><td style="padding:7px 0">Inbound freight + placement'
        +'<div style="font-size:11px;color:#9db0c9;font-weight:400">per shipment, spread over its units</div></td>'
        +'<td style="text-align:right;white-space:nowrap"><span style="color:#2563a8;font-weight:700">$'
        +d.inboundCaptured.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})+' captured</span>'
        +'<div style="font-size:11px;color:#9db0c9">'+d.inboundShipments+' shipment(s) · '+(d.inboundUnits||0).toLocaleString()+' units'
        +(d.inboundPerUnitCaptured!=null?' · $'+d.inboundPerUnitCaptured.toFixed(3)+'/unit':'')+'</div>'
        +'<div style="font-size:11px;color:#b7791f;font-weight:700">nothing sold yet to charge it against</div></td>'
        +'<td style="text-align:right;width:120px">'+CALC+'</td></tr>';
    } else {
      h+=line('Inbound freight + placement', d.inboundAllocated==null?null:-d.inboundAllocated, {neg:true, src:CALC, note:'per shipment, spread over its units'});
    }
    h+=line('Prep labor', d.labor, {neg:true, src:TODO, note:'needs a timesheet upload'});
    h+=line('Supplies', d.supplies, {neg:true, src:TODO, note:'needs per-unit costs by size'});
    h+=line('Overhead', d.overhead, {neg:true, src:TODO, note:'rent, insurance, utilities'});
    h+=line('NET PROFIT', d.netProfit, {top:true});  // null = costs missing → shown as not tracked, not $0
    h+='</tbody></table>';
    h+='<div style="display:flex;gap:18px;flex-wrap:wrap;margin-top:12px;padding-top:12px;border-top:1px solid #eef2f6">'
      +'<div><div style="font-size:11px;color:#8a97a6;font-weight:700">MARGIN ON NET SALES</div><div style="font-size:22px;font-weight:800;color:'+((d.marginPct||0)>=20?'#1e8449':'#b7791f')+'">'+(d.marginPct==null?'—':d.marginPct.toFixed(1)+'%')+'</div></div>'
      +'<div><div style="font-size:11px;color:#8a97a6;font-weight:700">UNITS SOLD</div><div style="font-size:22px;font-weight:800">'+(d.unitsSold||0).toLocaleString()+'</div></div>'
      +'<div><div style="font-size:11px;color:#8a97a6;font-weight:700">FEES AS % OF SALES</div><div style="font-size:22px;font-weight:800">'+(d.netSales?(Math.abs(d.amazonFees)/d.netSales*100).toFixed(1)+'%':'—')+'</div></div>'
      +'</div></div>';

    // When COGS cannot be computed, say exactly why on the page.
    if(d.cogs==null && d.cogsDiag){
      const g=d.cogsDiag;
      let why;
      if(!g.soldAsins) why='Nothing sold in this month resolved to a product, so there is nothing to cost. Check the month, and that settlements cover it.';
      else if(g.totalPricedProducts===0) why='No product in the catalogue has a cost on file yet. Until at least one does, COGS cannot be calculated.';
      else why=g.soldAsins+' product(s) sold this month, but none of them has a cost on file. '+g.totalPricedProducts+' of '+g.totalProducts+' products are priced — just not the ones that sold.';
      h+='<div class="box" style="border:2px solid #b7791f;background:#fffdf7">'
        +'<b style="color:#b7791f">Why COGS is blank</b><div class="hint" style="margin-top:4px">'+why+'</div>'
        +'<table style="margin-top:10px"><tbody>'
        +'<tr><td>Products that sold this month</td><td style="text-align:right;font-weight:800">'+g.soldAsins+'</td></tr>'
        +'<tr><td>…of those, with a cost on file</td><td style="text-align:right;font-weight:800;color:'+(g.soldWithCost?'#1e8449':'#c0392b')+'">'+g.soldWithCost+'</td></tr>'
        +'<tr><td>…not in the catalogue at all</td><td style="text-align:right">'+g.soldNotInCatalog+'</td></tr>'
        +'<tr><td>Priced products overall</td><td style="text-align:right">'+g.totalPricedProducts+' of '+g.totalProducts+'</td></tr>'
        +'</tbody></table>';
      if(g.topUnpriced && g.topUnpriced.length){
        h+='<div class="hint" style="margin-top:10px;font-weight:700">Biggest sellers with no cost — price these first</div>'
          +'<table style="margin-top:4px"><thead><tr><th>ASIN</th><th>Product</th><th style="text-align:right">Units</th></tr></thead><tbody>'
          +g.topUnpriced.map(x=>'<tr><td style="font-family:monospace;font-size:12px">'+x.asin+'</td>'
            +'<td style="font-size:12px">'+(esc(x.name)||(x.known?'':'<i style="color:#b7791f">not in catalogue</i>'))+'</td>'
            +'<td style="text-align:right;font-weight:700">'+x.units+'</td></tr>').join('')
          +'</tbody></table>';
      }
      h+='</div>';
    }
    h+='<div class="box" style="border:2px solid #b7791f;background:#fffdf7"><b style="color:#b7791f">Net profit is incomplete</b>'
      +'<div class="hint">Three lines are still blank, so the figure above is <b>higher than the truth</b>. It will come down as labor, supplies and overhead are added.</div></div>';

    if(d.feeDetail && Object.keys(d.feeDetail).length){
      h+='<div class="box"><b style="font-size:15px">Amazon fees, by name</b><table style="margin-top:6px"><tbody>'
        +Object.keys(d.feeDetail).sort((a,b2)=>Math.abs(d.feeDetail[b2])-Math.abs(d.feeDetail[a]))
          .map(k=>'<tr><td>'+k+'</td><td style="text-align:right;color:#c0392b">'+money(d.feeDetail[k])+'</td></tr>').join('')
        +'</tbody></table></div>';
    }
    b.innerHTML=h;
  }).catch(()=>{ b.innerHTML='<div class="hint" style="padding:16px;color:#c0392b">Could not build the P&L.</div>'; });
}

// ==================== REAL SETTLEMENTS ====================
function syncSettlements(force){
  if(force && !confirm('Re-download and re-parse every settlement?\n\nUse this after a parser fix. Takes about a minute per report.')) return;
  const b=document.getElementById('setSyncBtn'); if(b){ b.disabled=true; b.textContent='Asking Amazon…'; }
  // Use the From date to size the pull window, so the boxes actually drive it.
  const f=(document.getElementById('setFrom')||{}).value||'';
  let sinceDays=180;
  if(f){
    const d=Math.ceil((Date.now()-new Date(f).getTime())/86400000);
    if(d>0) sinceDays=Math.min(720, d+7);
  }
  document.getElementById('setOut').innerHTML='<div class="hint" style="padding:10px">Asking Amazon for the last '+sinceDays+' days…</div>';
  ownerApi('/api/settlements/sync',{method:'POST',body:JSON.stringify({sinceDays:sinceDays, force:!!force, maxReports: force?6:3})})
    .then(()=>pollSettlements())
    .catch(()=>{ if(b){b.disabled=false;b.textContent='⤓ Pull settlements from Amazon';} toast('Could not start',true); });
}
function pollSettlements(){
  ownerApi('/api/settlements/status').then(j=>{
    const b=document.getElementById('setSyncBtn'), o=document.getElementById('setOut');
    if(j.running){ o.innerHTML='<div class="hint" style="padding:10px">'+(j.progress||'working…')+'</div>'; setTimeout(pollSettlements,4000); return; }
    if(b){ b.disabled=false; b.textContent='⤓ Pull settlements from Amazon'; }
    if(j.error){ o.innerHTML='<div class="hint" style="padding:10px;color:#c0392b">Failed: '+esc(j.error)+'</div>'; return; }
    const ok=(j.reports>0);
    let head='<div class="box" style="margin-top:10px;border:2px solid '+(ok?'#1e8449':'#b7791f')+';background:'+(ok?'#f4fbf7':'#fffdf7')+'">'
      +'<div style="font-weight:800;color:'+(ok?'#1e8449':'#b7791f')+'">'+(ok?'✅ ':'⚠️ ')+(j.progress||'Done')+'</div>';
    if(j.reports) head+='<div class="hint">'+j.reports+' report(s) found · '+(j.imported||0)+' imported · '+(j.skipped||0)+' already on file · '+(j.lines||0)+' lines</div>';
    if(j.build) head+='<div class="hint" style="font-family:monospace;font-size:11px">server build: '+j.build+'</div>';
    if(j.reports>0 && !j.imported && !j.skipped) head+='<div class="hint" style="color:#c0392b;font-weight:700">Reports were found but none downloaded. Check the Railway log for [Settlement] lines after &ldquo;listing done&rdquo;.</div>';
    if(j.attempts && j.attempts.length){
      head+='<div class="hint" style="margin-top:8px"><b>What Amazon returned:</b></div>'
        +'<table style="margin-top:4px"><thead><tr><th>Report type</th><th>Query</th><th>Seen</th><th>Result</th></tr></thead><tbody>'
        +j.attempts.map(a=>'<tr><td style="font-family:monospace;font-size:11px">'+a.reportType+'</td><td style="font-size:12px">'+a.variant+'</td><td>'+a.seen+'</td>'
          +'<td style="font-size:11px;color:'+(a.error?'#c0392b':'#5a6472')+'">'+(esc(a.error||'ok'))+'</td></tr>').join('')
        +'</tbody></table>';
    }
    head+='</div>';
    o.innerHTML=head;
    if(ok) loadSettlementSummary();
  }).catch(()=>setTimeout(pollSettlements,5000));
}

function loadSettlementSummary(){
  const f=(document.getElementById('setFrom')||{}).value||'';
  const t=(document.getElementById('setTo')||{}).value||'';
  const qs=[]; if(f) qs.push('from='+f); if(t) qs.push('to='+t);
  const o=document.getElementById('setOut');
  o.innerHTML='<div class="hint" style="padding:10px">Loading…</div>';
  ownerApi('/api/settlements/summary'+(qs.length?'?'+qs.join('&'):'')).then(d=>{
    if(!d||!d.items){ o.innerHTML='<div class="hint" style="padding:10px;color:#c0392b">Could not load — deploy the latest server.js.</div>'; return; }
    if(!d.items.length){ o.innerHTML='<div class="hint" style="padding:10px">No settlement data yet. Hit <b>Pull settlements from Amazon</b> first.</div>'; return; }
    const g=d.grand, c=d.coverage||{};
    const net=g.revenue+g.refunds, fees=g.fees+g.refundFees+g.other, dep=net+fees;
    let h='<div class="cards" style="margin-top:10px">'
      +'<div class="card" style="border-top:3px solid #2563a8"><div class="n">$'+Math.round(net).toLocaleString()+'</div><div class="l">Net Sales</div></div>'
      +'<div class="card" style="border-top:3px solid #c0392b"><div class="n">$'+Math.round(Math.abs(fees)).toLocaleString()+'</div><div class="l">Amazon Fees</div><div style="font-size:10px;color:#9db0c9;margin-top:3px">'+(net?(Math.abs(fees)/net*100).toFixed(1):'0')+'% of sales</div></div>'
      +'<div class="card" style="border-top:3px solid #b7791f"><div class="n">$'+Math.round(Math.abs(g.refunds)).toLocaleString()+'</div><div class="l">Refunds</div></div>'
      +'<div class="card" style="border-top:3px solid #1e8449"><div class="n">$'+Math.round(dep).toLocaleString()+'</div><div class="l">Actually Deposited</div></div>'
      +'</div>';
    h+='<div class="hint">'+(c.settlements||0)+' settlement(s) on file'
      +(c.first_day?' · '+String(c.first_day).slice(0,10)+' → '+String(c.last_day).slice(0,10):'')
      +'. Fees are exactly as Amazon reported them — no estimates.</div>';
    if(g.taxPassThrough) h+='<div class="hint">Sales tax Amazon collected and remitted for you (<b>$'+Math.abs(Math.round(g.taxPassThrough)).toLocaleString()+'</b> net) is excluded from both sales and fees — it was never your money.</div>';
    h+='<div id="setRecon"></div>';
    h+='<table><thead><tr><th>Product</th><th>Units</th><th>Net Sales</th><th>Fees</th><th>Fee %</th><th>Refund %</th><th>Deposited</th><th>COGS</th><th>Profit</th><th>Margin</th></tr></thead><tbody>';
    for(const x of d.items){
      const mCol=x.marginPct==null?'':(x.marginPct<10?'color:#c0392b;font-weight:700':(x.marginPct>=25?'color:#1e8449;font-weight:700':''));
      h+='<tr><td style="max-width:280px">'+(x.asin?'<a href="https://www.amazon.com/dp/'+x.asin+'" target="_blank" style="color:#008296;text-decoration:none;font-weight:600">'+esc(x.name)+'</a>':esc(x.name))
        +'<div style="font-family:monospace;font-size:11px;color:#2563a8">'+(x.asin||x.sku||'')+'</div></td>'
        +'<td>'+x.netUnits+(x.unitsRefunded?'<div style="font-size:10px;color:#c0392b">'+x.unitsRefunded+' returned</div>':'')+'</td>'
        +'<td>$'+x.netSales.toFixed(2)+'</td>'
        +'<td style="color:#c0392b">$'+Math.abs(x.allFees).toFixed(2)+'</td>'
        +'<td>'+(x.feePctOfSales==null?'—':x.feePctOfSales.toFixed(1)+'%')+'</td>'
        +'<td>'+(x.refundRate?x.refundRate.toFixed(1)+'%':'—')+'</td>'
        +'<td><b>$'+x.deposited.toFixed(2)+'</b></td>'
        +'<td>'+(x.cogs==null?(x.unitsMissing&&x.avgCost!=null?'<i style="color:#c0392b">no units</i>':'<i style="color:#b7791f">no cost</i>'):'$'+x.cogs.toFixed(2))+'</td>'
        +'<td><b>'+(x.profit==null?'—':'$'+x.profit.toFixed(2))+'</b></td>'
        +'<td style="'+mCol+'">'+(x.marginPct==null?'—':x.marginPct.toFixed(1)+'%')+'</td></tr>';
    }
    h+='</tbody></table>';
    h+='<div class="hint"><b>Deposited</b> is net sales minus every fee Amazon charged — the real money. <b>Profit</b> subtracts your blended product cost. Labor and supplies are not in this figure yet; they come next.</div>';
    o.innerHTML=h;
    loadSettlementRecon();
  }).catch(()=>{ o.innerHTML='<div class="hint" style="padding:10px;color:#c0392b">Could not load settlements.</div>'; });
}

// Check our totals against the deposit Amazon itself reported per settlement.
function loadSettlementRecon(){
  const box=document.getElementById('setRecon'); if(!box) return;
  ownerApi('/api/settlements/reconcile').then(d=>{
    if(!d||!d.settlements) return;
    const m=v=>v==null?'—':(v<0?'-$':'$')+Math.abs(v).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
    const off=d.settlements.filter(x=>x.diff!=null && Math.abs(x.diff)>1);
    const ok=!off.length && !d.duplicateKeys;
    let h='<div class="box" style="margin-top:10px;border:2px solid '+(ok?'#1e8449':'#c0392b')+';background:'+(ok?'#f6fbf8':'#fdf5f4')+'">'
      +'<b style="color:'+(ok?'#1e8449':'#c0392b')+'">'+(ok?'✓ Matches Amazon\'s deposits to the cent':'⚠ Does not match Amazon\'s deposits')+'</b>'
      +'<div class="hint">Every settlement file states its own total. Ours: <b>'+m(d.ourTotal)+'</b> · Amazon\'s: <b>'+m(d.amazonTotal)+'</b> across '+d.settlements.length+' settlement(s).'
      +(d.duplicateKeys?' <b style="color:#c0392b">'+d.duplicateKeys+' duplicated line key(s).</b>':'')+'</div>'
      +'<table style="margin-top:6px"><thead><tr><th>Period</th><th>Deposited</th><th style="text-align:right">Amazon says</th><th style="text-align:right">We have</th><th style="text-align:right">Diff</th><th style="text-align:right">Lines</th></tr></thead><tbody>'
      +d.settlements.map(x=>'<tr><td style="font-size:12px">'+String(x.start_date||'').slice(0,10)+' → '+String(x.end_date||'').slice(0,10)+'</td>'
        +'<td style="font-size:12px">'+String(x.deposit_date||'').slice(0,10)+'</td>'
        +'<td style="text-align:right">'+m(x.amazon_total)+'</td>'
        +'<td style="text-align:right">'+m(x.our_total)+'</td>'
        +'<td style="text-align:right;font-weight:700;color:'+(x.diff!=null&&Math.abs(x.diff)>1?'#c0392b':'#1e8449')+'">'+(x.diff==null?'—':m(x.diff))+'</td>'
        +'<td style="text-align:right">'+x.lines.toLocaleString()+(x.legacy_lines?' <span style="color:#c0392b">('+x.legacy_lines+' old)</span>':'')+'</td></tr>').join('')
      +'</tbody></table></div>';
    box.innerHTML=h;
  }).catch(()=>{});
}
