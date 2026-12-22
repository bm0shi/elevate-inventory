# Elevate Inventory

Warehouse inventory and finance app for an Amazon FBA seller: product is bought
from Cosmoprof, received and scanned, prepped (labels, duos, packs), shipped to
FBA; the owner side adds costs, settlements and the P&L. Node + Express 4 +
Postgres, vanilla JS front end, no build step. Railway deploys `main`.

## Working economically (every task, every assistant)

Defaults, not limits. **Correctness comes first:** read as much as it takes when
debugging, when a change crosses modules, when a search may have missed
something, or before touching stock, money or logins.

1. **Find the file first.** Grep `docs/file-map.md` for the feature, or
   `docs/api-routes.md` for a route.
2. **Search, then read a range.** `grep -n` the function, route or table, then
   read about 40–120 lines there, more if the function runs on. Avoid reading a
   file over 500 lines whole. Lines are long: `cut -c1-200 | head -40` keeps a
   search small; if it was cut short, widen it, don't guess.
3. **Don't reread** a file that hasn't changed, unless you no longer have it.
4. **Test with `npm run check`** (totals and failures only). Open the full log
   for a failure you can't explain.
5. **Batch** independent searches, and an edit plus its check, in one step:
   every extra step re-reads the whole conversation.
6. **Read the rule doc the task needs** (table below), by grep. A task that
   crosses areas needs each of theirs.
7. **Report briefly:** what changed, checks passed or skipped, live or not, risks.
8. **Keep the map true.** After adding, moving or renaming a module or route,
   run `npm run map` (a new or re-gated route: `npm run map -- --contract`).
   A new file starts with a one-line comment saying what it is.
9. One task per chat where possible: a long chat costs more at every step.

## Which doc to grep

| Touching | Read |
| --- | --- |
| Receiving, invoices, shortages, prep, duos / packs / kits, shipping, counts, undo | `docs/inventory-rules.md` |
| P&L, costs, freight, royalty, settlements, loans | `docs/financial-rules.md` |
| Amazon sync, listings / FNSKU, sales figures, planning screens | `docs/amazon-integration.md` |
| Any screen, label, table or colour | `docs/frontend.md`, then its section in `docs/screens.md` |
| Logins, permissions, a new route | `docs/auth.md` |
| Running it, environment variables, deploys | `docs/deployment.md` |
| A `lib/` helper | its section in `docs/lib.md` |
| What a main file owns, conventions | `docs/architecture.md` |
| Tests, the test database | `docs/testing.md` |
| Something odd that may be known | `docs/known-issues.md` |

These docs are part of these instructions: they hold the owner's decisions.
Grep the matching one **before** changing code it covers, follow any → to the
full note, and update the rule in the same change.

## Rules that always apply

- **Permissions:** anything showing money, cost, margin, velocity, value,
  settlements or the P&L uses `ownerAuth`; warehouse routes use `auth`. Hiding
  a screen is not protection. Approved exceptions: `docs/auth.md`.
- **Stock and money changes:** all-or-nothing in `withTx`, lock the deciding
  row (`FOR UPDATE`), safe to send twice (`x-idem-key`), quantities through
  `badQty`. Stock moves in bottles, even for a duo or pack.
- **SQL** uses `$n` parameters, never user text. New schema goes in `initDb()`
  (or the `fin_*` setup in `finance.js`), safe to run again.
- **Amazon** calls go through `http` in `spapi.js`. Never turn an error into an
  empty result.
- **Front end:** outside text goes through `esc()` (`jsq()` inside an onclick
  string); check `d.ok === false` / `d.error` before saying it worked. Show the
  size with every product name; numbers centered, columns sortable.
- **Comments** say why, with the incident; read them before changing the code.
  Keep changes surgical, no whole-file rewrites. When you change a parser or
  rule in `lib/`, or a stock-moving route, add a test for the case behind it.

## Workflow with the owner

- The owner has approved merging PRs without asking: once a change the owner asked for (or agreed to) is built and tested, merge its PR into `main`. Railway deploys `main`.
- **Say it's live only after checking** that Railway's deployment of that commit
  succeeded and `/api/ping` answers with the expected `BUILD_ID` (steps in
  `docs/deployment.md`). Until then it is merged, not live. Bump `BUILD_ID` in
  `server.js` when the app itself changes.
- Still ask first for anything the owner hasn't agreed to, and flag clearly when a change affects stock counts, money or logins.
- After merging, start the next change from the latest `main`.
