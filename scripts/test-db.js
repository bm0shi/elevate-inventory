// Stamps an EMPTY local database as disposable, so the route and browser tests
// may wipe it (test/routes/_db-guard.js). Refuses a database that has tables.
//   TEST_DATABASE_URL=postgres://…/elevate_test TEST_DATABASE_ALLOW_WIPE=elevate_test node scripts/test-db.js
const { STAMP, withChecked } = require('../test/routes/_db-guard');
withChecked(process.env.TEST_DATABASE_URL, { needStamp: false }, async c => {
  const n = (await c.query(`SELECT count(*)::int AS n FROM pg_class k JOIN pg_namespace s ON s.oid = k.relnamespace WHERE s.nspname <> 'information_schema' AND s.nspname NOT LIKE 'pg\\_%' AND k.relkind IN ('r','p','v','m','S')`)).rows[0].n;
  if (n) throw new Error(`refused: this database already holds ${n} tables or views. Create a new, empty one.`);
  const name = (await c.query('SELECT current_database() AS n')).rows[0].n;
  await c.query(`COMMENT ON DATABASE ${c.escapeIdentifier(name)} IS ${c.escapeLiteral(STAMP)}`);
  console.log(name + ' may now be wiped by the tests.');
}).catch(e => { console.error(e.message); process.exit(1); });
