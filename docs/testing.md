# Testing

| Command | What it does |
| --- | --- |
| `npm run check` | Syntax, unit and route checks: totals and failures only (`-- --browser` adds the screens) |
| `npm test` | Unit tests for `lib/`, the file map, the route list, the front-end files (no database) |
| `npm run test:routes` | The real server on a throwaway database: stock moves, login gates, `AUTH_DISABLED` |
| `npm run test:browser` | Every screen on desktop, tablet and phone sizes, and a scan saved in Receiving |
| `node scripts/check.js --require-all` | Every suite must run; a skipped test is a failure |

## The throwaway database

Route and browser tests **drop every table** in `TEST_DATABASE_URL`. Before that,
`test/routes/_db-guard.js` checks the connection that is open and refuses unless it
is on this machine, its name ends in `_test`, `TEST_DATABASE_ALLOW_WIPE` names it
exactly, and it was stamped as disposable while still empty. Once per database:

```
createdb elevate_test
export TEST_DATABASE_URL=postgres://.../elevate_test TEST_DATABASE_ALLOW_WIPE=elevate_test
node scripts/test-db.js
```

Never weaken the guard to get a test running. No Amazon, Keepa, email or Claude
keys are passed to the test server, so nothing real can change.

`test/routes/_app.js` starts that server and fills it with made-up products.
`scripts/compare/api.js <old checkout>` runs two checkouts on identical data and
compares every reply, table and index: for moving code without changing it.

## What to add

- Changed a parser or rule in `lib/`: add a test for the case that prompted it.
- Changed a stock-moving route (receive, invoice complete, pending prep, prep scan,
  ship, pack boxes, shipment received, undo, cycle count, On Hand fix count): add a
  case to `test/routes/stock.routes.test.js`.
- Added or re-gated a route: `npm run map -- --contract`, and read the diff.
- Other routes: check them against a local Postgres (`DATABASE_URL=... npm start`)
  and in the browser.
- GitHub Actions (`.github/workflows/test.yml`) runs every suite on every push and PR.
