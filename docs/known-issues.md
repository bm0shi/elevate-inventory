# Known issues

Found, understood, and not fixed yet. Remove an entry when its fix ships.

## New database: finance or weekly-refresh tables sometimes missing

- **What happens:** the first start on a brand-new database sometimes logs
  `[Finance] schema failed` or `[Auto] schema failed: duplicate key value violates
  unique constraint "pg_type_typname_nsp_index"`. The tables of the one that lost
  are missing, so its screens answer with an error. Seen on 3 of 12 new databases.
- **Why:** `finance.js` and `autorun.js` each create `fin_settings` as the server
  starts, at the same moment. `CREATE TABLE IF NOT EXISTS` is not safe against
  itself running twice at once, and the loser creates none of its tables.
- **Who it affects:** new databases only (an app for a second account, a restore
  into an empty database). One that already has the tables is not affected.
- **Until fixed:** restart the app once; the second start creates them.
- **Likely fix:** create `fin_settings` in one place, or have `autorun.js` wait for
  finance's tables. It changes startup, so ship it on its own with a test that
  starts on many new databases. `test/routes/_app.js` starts a second time to get
  past this; take that out with the fix.
