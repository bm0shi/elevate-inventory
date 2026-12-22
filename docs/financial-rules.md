# Money rules

Each rule is one line: grep for the keyword and read that line. "→" names the file with the full incident.

- **Duo freight is its bottles' freight.** Shipments record a duo as its two bottles, so freight per unit exists per bottle, never under the duo ASIN; `context()` in finance.js gives a duo the sum of its bottles' rates (it used to carry $0 freight, which made duo margins look too high).
- **Stock at cost:** every retail value of the stock is shown beside the same units at product cost (`/api/stock-costs`, `ownerAuth`). A listing with units but no cost is counted and said (`costMissing`), never added as $0. → `docs/rules.md`
- **P&L is current, settlements correct it:** finance.js `aggregate` adds the money-event lines Amazon hasn't settled (`inv_fin_event_lines`) as an estimate, and each settlement replaces its estimate. Top 50's Amazon rates stay settled-only. → `docs/rules.md`
- **Freight line status** (owner 10/30: "Pull fees from Amazon" never cleared it): a sold unit with no freight per unit is only a gap (amber) when it came from a received app shipment with no freight / placement on file (`ctx.noFee`, `freightNoFeeUnits`, `noFeeShips`, named in the banner); units from stock the app never shipped are covered by what Amazon billed for shipments not in the app, charged as billed, and don't hold the line amber.
- **Loan payments:** a Rent & overhead item whose category contains "loan" is its own P&L line under Royalty, the whole payment, and net reads "NET (WHAT'S LEFT OVER)". → `docs/rules.md`
- **Pass-through tax** and **inbound fee patterns** (`isPassThroughTax`, `INBOUND_FEE_PATTERNS`) decide how settlement lines land in the P&L. They're shared with `finance.js`.
- The autorun can't pull Cosmoprof invoices, Homebase timesheets, or bank balances. Those stay manual.
