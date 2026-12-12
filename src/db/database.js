const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../config');

const dataDir = path.dirname(config.dbPath);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');

function normalizeParams(params = []) {
  return params.map((p) => (p === undefined ? null : p));
}

function toPlainObject(row) {
  return row ? { ...row } : null;
}

function run(sql, params = []) {
  const stmt = db.prepare(sql);
  const result = stmt.run(...normalizeParams(params));
  return Promise.resolve({
    lastID: Number(result.lastInsertRowid),
    changes: Number(result.changes)
  });
}

function get(sql, params = []) {
  const stmt = db.prepare(sql);
  const row = stmt.get(...normalizeParams(params));
  return Promise.resolve(toPlainObject(row));
}

function all(sql, params = []) {
  const stmt = db.prepare(sql);
  const rows = stmt.all(...normalizeParams(params));
  return Promise.resolve(rows.map((row) => ({ ...row })));
}

function exec(sql) {
  db.exec(sql);
  return Promise.resolve();
}

async function transaction(fn) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = await fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

module.exports = {
  db,
  run,
  get,
  all,
  exec,
  transaction
};
