# Architecture

What each main file owns. Sizes and every other file: `docs/file-map.md`.

## Files

| File | What it is |
| --- | --- |
| `server.js` | Most of the backend: schema/migrations (`initDb`), auth, ~260 `/api/*` routes, invoice parsing, receiving, prep, shipments, settlements, market data. Mounts `finance.js`, `autorun.js`, `ask.js`, `repricer.js` and `attention.js` at the bottom, and `claims.js` / `research.js` where their routes used to be. Route groups are moving out of it into modules shaped `module.exports = (app, deps) => {...}`. |
| `finance.js` | Owner finance screens (`/api/finance/*`): P&L, product profit, cash & draws, overhead, supplies, royalty, data sources. Owns the `fin_*` tables. Exported as `module.exports = (app, deps) => {...}`. |
| `autorun.js` | Weekly auto-refresh (`/api/auto/*`), Sundays 11:59 PM Arizona (always UTC-7, no DST). Calls the app's own endpoints in order, then snapshots the P&L. Catches up within six days if the server was down. |
| `spapi.js` | Amazon Selling Partner API client: LWA tokens, reports, settlements, FBA inventory, sales velocity, prices, catalog, inbound shipments/fees, hazmat, and `findInboundShipment` (one shipment's destination address and items, for 2D Production). |
| `keepa.js` | Keepa API client (market data, tracked ASINs, Product Finder for Brand Finder). |
| `index.html` | The front end: one large file with inline CSS/JS, served at `/`. Owner screens are moving out of it into `screens/`. |
| `screens/*.js` | Owner screens moved out of index.html as they were, fetched the first time one is opened (`needScreen` / `withScreen` in `showSubTab`): `finance.js` (P&L, Product Profit, Cash & Draws, Data Sources, settlements), `money.js` (Reimbursements, Stuck at Amazon, hazmat storage request), `orders.js` (Suggested Orders, Smart Scout, Item Locations), `planning.js` (Products to Add, Brand Finder, Price List Check), `proofinv.js`, `repricer.js`. Plain scripts, their functions are globals. → `docs/screens.md` |
| `dash2.js` | The Admin dashboard: sales panel, Top 50 sellers, the sales update card with its pixel desert-road loading bar. → `docs/screens.md` |
| `onhand2.js` | On Hand's cards, table and Restock view (what each Amazon listing needs to reach a target number of days; drawing only; `renderOnhand` in index.html still filters and sorts). On Hand draws only while its tab is showing, and a refresh replaces only the cards that changed. → `docs/screens.md` |
| `look2.css` | The "new look" for every other screen, under `html.nl`. Styling only. → `docs/screens.md` |
| `look3.css`, `theme3.js` | The Bold look (`html.n3`, the default) and dark mode (`html.n3.dk`). Styling only. Stat-tile numbers shrink per row to fit (`fitStatTiles`). Fix a dark colour by its role in theme3.js's `MAP` or with a token in look3.css, never per screen in index.html. → `docs/screens.md` |
| `palette.js` | Search everything (⌘K): products, shipments, plans, invoices, screens. Navigates only. → `docs/screens.md` |
| `ask.js` | Ask Elevate: the owner's questions answered by Claude from the app's data, read-only tools, `ownerAuth`. → `docs/screens.md` |
| `attention.js`, `attention-ui.js` | Needs attention: the strip under the tab bar on every screen (`GET /api/attention`, `auth`; the owner's items only when the request also passes `ownerAuth`). What counts as an exception is decided in one place, `lib/attention.js`. Navigates only. → `docs/screens.md` |
| `claims.js` | Reimbursements routes (`/api/claims/*`, `ownerAuth`) and their Amazon reads; rules in `lib/claims.js`. Hands `pullReimbursements` / `pullInboundRecon` back to the morning sync. Prepares cases, never files one. |
| `research.js` | Price List Check (`/api/price-check/*`) and Brand Finder (`/api/brand-finder/*`), `ownerAuth`; rules in `lib/price-list.js` and `lib/brand-finder.js`. Research only: never adds to the catalog. |
| `repricer.js` | The night price drop (Admin → Prices → Repricer, `ownerAuth`); rules in `lib/reprice.js`. Changes real Amazon prices. → `docs/screens.md` |
| `sw.js`, `manifest.webmanifest`, `icons/` | The home-screen app (PWA): a service worker per `BUILD_ID`, never handles `/api/*`, and the "New version ready" bar. → `docs/screens.md` |
| `tablet.js` | Tablet mode for the floor, per device. → `docs/screens.md` |
| `lib/*.js` | Pure helpers moved out of `server.js` so they can be tested; no database access in the parsers. One section per module in `docs/lib.md`, including the long ones: `pack` (Shipment Production labels and boxes), `inbound` (creating shipments, box info, freight), `capacity` (FBA room left by storage type), `claims` (reimbursements). |
| `test/*.test.js`, `test/routes/` | `node:test` unit tests for `lib/` (`npm test`) and end-to-end tests for the stock-moving routes (`npm run test:routes`). |
| `scripts/restore-backup.js` | Restores a backup file into a database. Read its header first. |
| `docs/` | The long notes: `screens.md` (each front-end file), `lib.md` (each helper module), `rules.md` (the long domain rules). |
| `*.json` | Seed/reference data read at startup or by specific routes: `products.json` (catalog seed), `cosmo_map.json` (Cosmoprof item # → ASIN), `seed_costs.json`, `seed_fnskus.json`, `keepa_asins.json`, `smartscout_products.json` (products-to-add research). |

`server.js` and `index.html` are very large. Find things with grep (route
paths, function names, table names) and read the section you need rather than
the whole file.

## Conventions

- Plain CommonJS, `async`/`await`, raw SQL through `pool.query` with `$n` parameters. Never interpolate user input into SQL.
- Tables are prefixed `inv_` (inventory/ops, in `server.js`) or `fin_` (finance, in `finance.js`).
- Long-running jobs (market data, inventory value, name refresh) use a `/start` + `/status` polling pattern. Results are cached in `inv_cache`.
- Comments explain *why*, often with the incident that caused the rule. Keep that style.
- Keep changes surgical. These files are large, and whole-file rewrites have broken things before.
