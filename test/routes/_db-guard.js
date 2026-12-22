// Decides whether a database may be wiped by the tests, and wipes it. Fails
// closed: all four must hold on the connection that is actually open, checked
// on the same connection that then clears it.
//   1. it is on this machine (localhost, 127.0.0.1 or ::1);
//   2. its real name ends in _test;
//   3. TEST_DATABASE_ALLOW_WIPE names it exactly (comma-separated for more);
//   4. it carries the stamp scripts/test-db.js puts on an EMPTY database.
// A name that merely contains "test" used to be enough to clear everything.
const { Client } = require('pg');

const STAMP = 'elevate-inventory disposable test database';
const LOCAL = new Set(['localhost', '127.0.0.1', '::1']);
const allowed = () => String(process.env.TEST_DATABASE_ALLOW_WIPE || '').split(',').map(s => s.trim()).filter(Boolean);

// Why this database may not be wiped, or null when it may.
function refusal({ host, name, stamp, allow }, { needStamp = true } = {}) {
  if (!LOCAL.has(host)) return `the server is "${host || 'unknown'}", not this machine`;
  if (!/^[a-z0-9_]+_test$/.test(String(name || ''))) return `the database is "${name}", and its name does not end in _test`;
  if (!Array.isArray(allow) || !allow.includes(name)) return `TEST_DATABASE_ALLOW_WIPE does not name "${name}"`;
  if (needStamp && stamp !== STAMP) return `"${name}" is not stamped as disposable (node scripts/test-db.js)`;
  return null;
}
async function withChecked(url, opts, fn) {
  if (!url) throw new Error('TEST DATABASE REFUSED: no connection string');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const r = (await client.query(`SELECT current_database() AS name, shobj_description(oid, 'pg_database') AS stamp FROM pg_database WHERE datname = current_database()`)).rows[0] || {};
    const why = refusal({ host: client.host, name: r.name, stamp: r.stamp, allow: allowed() }, opts);
    if (why) throw new Error('TEST DATABASE REFUSED: ' + why);
    return await fn(client);
  } finally { await client.end(); }
}
const verify = url => withChecked(url, {}, async () => true);
const wipe = url => withChecked(url, {}, c => c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'));
module.exports = { STAMP, refusal, withChecked, verify, wipe };
