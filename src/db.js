// SQLite setup: Node's built-in node:sqlite (DatabaseSync) — zero native
// dependencies, zero downloads. Opens (and creates) data/clinic.db and
// applies schema.sql. WAL mode + foreign keys on.
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.CLINIC_DB_PATH || path.join(__dirname, '..', 'data', 'clinic.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// Schema is idempotent (CREATE TABLE IF NOT EXISTS), safe to re-apply.
db.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));

// Small helper: run fn inside a transaction, roll back on error.
function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

// Same as transaction(), but takes the write lock up front (BEGIN
// IMMEDIATE). Booking uses this: the overlap check and the insert must be
// one atomic step, so two simultaneous bookings for the same slot cannot
// both pass the check.
function transactionImmediate(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

module.exports = { db, transaction, transactionImmediate };
