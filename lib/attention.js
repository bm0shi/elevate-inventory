// NEEDS ATTENTION (owner 12/19: "a persistent Needs attention / Action
// Center … it should only show actionable items … make the exceptions the
// first thing people see"). One place decides what counts as an exception,
// instead of each screen carrying its own warning box. Pure: attention.js
// (the route module) gathers the numbers and passes them here.
//
// An item: { key, level: 'bad' | 'warn', owner (owner-only), icon, title,
// detail, go: { tab, sub } }. Only things someone can act on today; a clean
// input produces nothing, and nothing here moves stock.

const money = v => '$' + Math.round(Number(v) || 0).toLocaleString('en-US');
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
// How long before each one counts (days). An invoice line just read isn't an
// exception yet; one sitting for a week is.
const LIMITS = { unlinkedWarnDays: 2, unlinkedBadDays: 7, heldWarnDays: 14, claimValue: 50, freightDays: 21, autoStaleDays: 8 };

// x: {
//   invoices: { unlinkedLines, unlinkedInvoices, oldestUnlinkedDays, heldInvoices, heldLines, oldestHeldDays },
//   fnsku: { conflicts, blank },          // listings to pick between; products on the shelf with no FNSKU
//   claims: /api/claims totals,           // owner
//   status: [{ key, label, state, detail, fix }],   // /api/status checks, owner
//   missingCosts: { count, sales },       // owner
//   freight: { count, oldestDays },       // shipments with no settled freight yet, owner
// }
function build(x, opt) {
  const o = Object.assign({ owner: false }, opt || {}), L = LIMITS, out = [];
  const add = (it) => out.push(it);
  const inv = (x && x.invoices) || {};
  if (inv.unlinkedLines > 0 && (inv.oldestUnlinkedDays || 0) >= L.unlinkedWarnDays) add({ key: 'unlinked', level: inv.oldestUnlinkedDays >= L.unlinkedBadDays ? 'bad' : 'warn', icon: '🔗',
    title: plural(inv.unlinkedLines, 'invoice line') + ' not linked to a product',
    detail: 'On ' + plural(inv.unlinkedInvoices || 1, 'invoice') + ', the oldest ' + inv.oldestUnlinkedDays + ' days. They can\'t be checked in until linked.', go: { tab: 'reconcile' } });
  if (inv.heldInvoices > 0 && (inv.oldestHeldDays || 0) >= L.heldWarnDays) add({ key: 'held', level: 'warn', icon: '⏸',
    title: plural(inv.heldLines || inv.heldInvoices, 'line') + ' on hold from check-in',
    detail: plural(inv.heldInvoices, 'invoice') + ' on hold, the oldest ' + inv.oldestHeldDays + ' days. Link them and finish the check-in, or discard.', go: { tab: 'reconcile' } });
  const f = (x && x.fnsku) || {};
  if (f.conflicts > 0) add({ key: 'fnsku-pick', level: 'bad', icon: '🏷', title: plural(f.conflicts, 'product has', 'products have') + ' two Amazon listings: pick the FNSKU',
    detail: 'A label only counts for the listing it belongs to. Pick before more is labelled.', go: { tab: 'prep' } });
  if (f.blank > 0) add({ key: 'fnsku-blank', level: 'warn', icon: '🏷', title: plural(f.blank, 'product') + ' on the shelf with no FNSKU',
    detail: 'They can\'t be labelled for Amazon. Add the FNSKU on the card (✎ FNSKU), or sync with Amazon.', go: { tab: 'onhand' } });
  if (!o.owner) return rank(out);

  const c = (x && x.claims) || {};
  if (c.soon > 0) add({ key: 'claims-soon', level: 'bad', owner: true, icon: '⏰', title: plural(c.soon, 'reimbursement case') + ' due within 14 days' + (c.soonValue ? ' (' + money(c.soonValue) + ')' : ''),
    detail: 'Amazon stops taking them after its window. File these first.', go: { tab: 'admin', sub: 'claims' } });
  else if (c.ready > 0 && (c.readyValue || 0) >= L.claimValue) add({ key: 'claims-ready', level: 'warn', owner: true, icon: '💵', title: money(c.readyValue) + ' ready to claim from Amazon',
    detail: plural(c.ready, 'case') + ' ready to file: short shipments and refunds with nothing returned.', go: { tab: 'admin', sub: 'claims' } });
  if (c.followUp > 0) add({ key: 'claims-follow', level: 'warn', owner: true, icon: '📨', title: plural(c.followUp, 'filed case') + ' not paid after 3 weeks',
    detail: 'Open the case in Seller Central and ask for an update.', go: { tab: 'admin', sub: 'claims' } });
  const mc = (x && x.missingCosts) || {};
  if (mc.count > 0) add({ key: 'costs', level: 'warn', owner: true, icon: '🧾', title: plural(mc.count, 'sold product') + ' with no cost' + (mc.sales ? ' (' + money(mc.sales) + ' of sales)' : ''),
    detail: 'Their profit can\'t be worked out, so the P&L is short. Enter the costs in Data Sources.', go: { tab: 'admin', sub: 'fsrc' } });
  const fr = (x && x.freight) || {};
  if (fr.count > 0) add({ key: 'freight', level: 'warn', owner: true, icon: '🚚', title: plural(fr.count, 'shipment') + ' with no settled freight after ' + L.freightDays + ' days',
    detail: 'Still running on the booked or estimated figure, the oldest ' + fr.oldestDays + ' days. Sync settlements, or type the bill.', go: { tab: 'admin', sub: 'fsrc' } });
  // App status: only what's broken (red), each with its own fix; amber
  // checks pass by themselves and stay on App status.
  for (const s of ((x && x.status) || []).filter(s => s.state === 'bad').slice(0, 3)) add({ key: 'status-' + s.key, level: 'bad', owner: true, icon: '⚙',
    title: s.label + ': ' + String(s.detail || '').slice(0, 90), detail: s.fix || 'See App status.', go: { tab: 'admin', sub: 'status' } });
  return rank(out);
}
// Broken first, then warnings; the owner's own items after the floor's at each level.
function rank(list) {
  const w = it => (it.level === 'bad' ? 0 : 2) + (it.owner ? 1 : 0);
  return list.map((it, i) => ({ it, i })).sort((a, b) => w(a.it) - w(b.it) || a.i - b.i).map(x => x.it);
}

module.exports = { build, rank, LIMITS };
