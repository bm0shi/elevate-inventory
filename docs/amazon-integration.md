# Amazon, sales and research rules

Each rule is one line: grep for the keyword and read that line. "→" names the file with the full incident.

## Amazon data and sync

- **Hazmat:** a manual call by the owner always outranks Amazon's declaration (`hazmat_source`).
- **Our own sales are never SmartScout's guess:** our units always come from `inv_sales_asin_daily` (`ourLast30`, `/api/our-sold30`). SmartScout's estimate of us is not shown and is not a forecast signal. → `docs/rules.md`
- **One ASIN, several Amazon listings:** a product keeps one SKU + FNSKU and the sync only refreshes that SKU's FNSKU. `lib/fnsku-pick.js` switches or asks when the listings change; a FNSKU set by hand is pinned (`fnsku_pin`). The check also reads the Manage FBA Inventory report (zero-stock listings the API leaves out) and alerts on a switch or a new pick. → `docs/rules.md`
- **Sync with Amazon:** On Hand's button is the quick sync (about a minute); the 6:30 AM sync and "Run the full sync now" read every report. A listing Amazon has no size for is a note, not a problem. → `docs/rules.md`
- **Inventory Value:** prices 20 ASINs a call (`getMyPrices`), covers every listing at Amazon whether it's in the catalog or not, and runs with the full morning sync. → `docs/rules.md`
- **Amazon:** go through the `http` client in `spapi.js` (fresh token per request, timeout). Don't swallow errors into empty results — callers treat empty as "nothing there".
- **FBM access and account lock** (owner 12/23: "its important you are looking at the right amazon account"; he has more than one): Admin → FBM → FBM access (`fbm-access.js`, `lib/fbm-access.js`, `ownerAuth`) shows the store and seller id, tests a listing in VALIDATION_PREVIEW (never saved) and reads FBM orders. He confirms the seller id once (`inv_cache` `fbm_account`). Every FBM write must call `requireAccount()` first: it refuses another account, or changed logins not checked again.

## Sales figures and planning screens

- **Smart Scout Orders Total** (owner 11/5, "so I can see where I'm lacking"): both views have a sortable Total column after On the way: on hand + on the way + at Amazon. By bottle: bottles (`r.onhand + r.atAmz + r.way`); by listing (`listingTotal`): a single's bottles on hand (its prep included) or a duo's duos buildable from free bottles + duos in prep, + on the way + at Amazon. The bottle view's listing sub-rows show the listing's total too (`nAfter` counts the column).
- **How it sells, on Pending Prep and Prepped & Ready:** `sellStrip(asin)` shows Sold 30d, In stock, 3P avg, At Amazon, Days and Rank; Prepped & Ready also has the FBA capacity gauge (`renderPrepCap`). → `docs/rules.md`
- **Price List Check:** Admin → Planning → Price List Check (`lib/price-list.js`, `/api/price-check/*`, `ownerAuth`): a distributor's price list (.xlsx / .csv) → each UPC's Amazon listing (catalog search by UPC) → Keepa → profit per unit after Amazon's fees for every cost column. → `docs/lib.md`
- **Order Watch:** Admin → Planning → 📋 Order Watch: one row per listing, FBA total (prepped + on the way + at Amazon) and cover at our 30-day pace and at the 3P avg, worst first; no-sales and Amazon-only listings hidden by default. Display only. → `docs/rules.md`
- **Invoices for Amazon:** Admin → Planning → 🧾 Invoices for Amazon (`/api/proof-invoices`, `ownerAuth`): for each ASIN Account Health names, the invoice lines that are that exact listing, and (kept apart, labelled "built from singles") the lines of the bottles a duo / pack is built from, since Amazon wants invoices showing the exact configuration. The app has the lines, not the PDFs. → `docs/rules.md`
- **Brand Finder:** Admin → Planning → Brand Finder (`lib/brand-finder.js`, `/api/brand-finder/*`, `ownerAuth`): Cosmoprof brands scored from Keepa and Amazon's offers. A listing passes on the owner's three rules (the brand not selling on it, 2–3+ other third-party sellers, Amazon's Buy Box share 75% or less; `failsRule`), and a brand qualifies when its passing listings sell the minimum a day; with the owner's marks, filters, retail prices, a CSV export and copyable ASINs. → `docs/rules.md`
