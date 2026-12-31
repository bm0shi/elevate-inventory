# Running and deploying

How to run it, its settings, and how to tell a deploy is really live.

## Is it live? (after every merge)

1. Merge to `main` only with a green `tests` check. Railway deploys `main` by itself.
2. Find Railway's deployment of that exact merge commit and wait for `success`:
   `gh api "repos/{owner}/{repo}/deployments?sha=<sha>" --jq '.[0].id'`, then
   `gh api repos/{owner}/{repo}/deployments/<id>/statuses --jq '.[0].state'`.
3. Ask the live app what it runs: `GET /api/ping` must answer `ok: true` with the
   `BUILD_ID` in `server.js` on `main` (add `?t=<now>` to avoid a cached answer).
4. **Only then say it is live.** `failure`, `error`, no deployment for the commit, or
   another `BUILD_ID` means it is not: say so, then read the Railway log or revert
   the merge. If either can't be checked, say which.

A change that leaves the app alone (docs, tests, CI) keeps its `BUILD_ID`: step 3
then only shows the app is healthy, and step 2 ties the running copy to the commit.

## Running

```
npm install
DATABASE_URL=postgres://... npm start   # PORT defaults to 3000
```

`initDb()` creates every `inv_*` table and applies migrations idempotently on
each boot (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`), then seeds
from the JSON files. There is no migrations folder. Add new schema the same way
inside `initDb()` (or the `fin_*` setup in `finance.js`). If the DB init fails,
the server still starts so the error is visible.

Bump `BUILD_ID` in `server.js` when shipping a change. It's logged at startup
and shown in the UI so you can confirm the deploy is live.

## Environment variables

- `DATABASE_URL`: Postgres. SSL is enabled automatically when the URL contains `railway`.
- `APP_PASSWORD`: warehouse staff login.
- `OWNER_PASSWORD`: owner login.
- `AUTH_DISABLED`: turns off the warehouse gate only.
- `AMAZON_CLIENT_ID`, `AMAZON_CLIENT_SECRET`, `AMAZON_REFRESH_TOKEN`, `AMAZON_MARKETPLACE_ID`: SP-API. The `*_FM` variants take precedence when set.
- `KEEPA_API_KEY` (`KEEPA_BASE_URL` points it at a fake for local testing only, never in Railway)
- `SELLER_ID`: our Amazon seller id (Merchant Token). The repricer needs it to change prices; without it the app tries to learn it from our offers.
- `RECONCILE_LOOKBACK_DAYS`: the minimum look-back for shipment check-ins; the check reaches back to the oldest open app shipment anyway (`reconcileLookbackDays`, max 180).
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `REPORT_EMAIL_TO`: the Sunday summary email (`lib/weekly-email.js`).
- `SALES_EVERY_MIN`: minutes between automatic sales updates (default 60; 0 = off). The dashboard's quick update, run by the server (`hourlySales`).
- `BACKUP_EMAIL_TO`: where the Sunday 3 AM backup goes (defaults to `REPORT_EMAIL_TO`, then `SMTP_USER`). Backups are every `inv_*`/`fin_*` table as gzipped JSON; download from Admin → Data Sources; restore with `scripts/restore-backup.js` (read its header first).
- `SPAPI_BASE_URL`, `LWA_TOKEN_URL`: local testing only (point the SP-API client at a fake Amazon). Never set in Railway. The two must differ, or the login call loops.
- `ANTHROPIC_API_KEY`: Ask Elevate (ask.js) and reading paper invoices in Order Check-In (`lib/invoice-photo.js`). `ANTHROPIC_BASE_URL` can point it at a fake for local testing only (never in Railway).
- `NTFY_TOPIC` (and optional `NTFY_SERVER`), `ALERT_EMAIL_TO`: phone/email alerts (`lib/notify.js`), e.g. when Amazon checks in or closes a shipment.
