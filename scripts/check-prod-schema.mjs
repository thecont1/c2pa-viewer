// check-prod-schema.mjs — production schema drift detection.
//
// The migration bookkeeping table records what SHOULD have run; it cannot
// record what actually happened. Schema drift is the gap between the two —
// in December 2026 the production keys table lost max_job_bytes when the
// table was rebuilt outside the migration system, and the drift sat
// invisible for three weeks because SELECT * masked it. It surfaced only
// when a later migration named the column. This checker closes that window:
// it rebuilds the exact schema the migration chain produces and diffs it
// against the live database, object by object.
//
// Comparison is order-insensitive for column definitions: ALTER ADD COLUMN
// appends, so a legitimate out-of-band repair (re-applying exactly the
// migration's statement) can leave columns in a different ordinal order
// than a fresh chain build while being schema-correct in every way that
// matters. Types, constraints, defaults, keys, and indexes must all match.
//
// Requires Cloudflare auth in the environment (CI: CLOUDFLARE_API_TOKEN;
// locally: wrangler OAuth). Read-only against production.
//
// Run: bun scripts/check-prod-schema.mjs

import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Database } from 'bun:sqlite';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const API_DIR = join(ROOT, 'api');
const WRANGLER = join(ROOT, 'node_modules/.bin/wrangler');
const DB_NAME = 'c2pa-verify-api';

// Internal tables that are not ours to manage: the migrations bookkeeping
// ledger (its content is operational state, not schema) and Cloudflare's
// own KV shim. sqlite_sequence is auto-created by AUTOINCREMENT.
export const INTERNAL_TABLES = new Set(['d1_migrations', '_cf_KV', 'sqlite_sequence']);

// Build the reference schema by replaying the migration chain into an
// in-memory database — exactly what wrangler applies, in filename order.
export function buildReference() {
    const db = new Database(':memory:');
    const files = readdirSync(join(API_DIR, 'migrations'))
        .filter((f) => /^\d{4}_.*\.sql$/.test(f))
        .sort();
    if (!files.length) throw new Error('no migration files found');
    for (const f of files) {
        db.exec(readFileSync(join(API_DIR, 'migrations', f), 'utf8'));
    }
    const rows = db.query(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name"
    ).all();
    db.close();
    return rows;
}

// Query the live schema — one round trip, read-only.
function queryProduction() {
    const res = spawnSync(WRANGLER, [
        'd1', 'execute', DB_NAME, '--remote', '--json', '--command',
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name",
    ], { cwd: API_DIR, encoding: 'utf8' });
    if (res.status !== 0) {
        throw new Error(`wrangler query failed:\n${res.stdout}\n${res.stderr}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(res.stdout);
    } catch {
        throw new Error(`wrangler output was not JSON: ${res.stdout.slice(0, 200)}`);
    }
    if (!parsed || !parsed[0] || !parsed[0].results) {
        throw new Error(`unexpected wrangler result shape: ${res.stdout.slice(0, 200)}`);
    }
    return parsed[0].results;
}

// Split a CREATE TABLE body at top-level commas — parens and quotes nest.
export function splitTopLevel(body) {
    const parts = [];
    let depth = 0;
    let quote = null;
    let current = '';
    for (const ch of body) {
        if (quote) {
            current += ch;
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; current += ch; continue; }
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) {
            parts.push(current);
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) parts.push(current);
    return parts;
}

// Canonicalize a CREATE statement so comparison is about WHAT the schema
// is, not the textual accidents of how it came to be: whitespace collapsed,
// identifier quoting stripped, and — for tables — the comma-separated
// definition items sorted so column ordinal order is irrelevant.
export function normalizeSql(sql) {
    if (!sql) return '';
    let s = sql.replace(/\s+/g, ' ').trim();
    s = s.replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, '$1');
    const openParen = s.indexOf('(');
    if (openParen === -1) return s;
    // Find the matching close paren for the first top-level group.
    let depth = 0;
    let closeParen = -1;
    for (let i = openParen; i < s.length; i++) {
        if (s[i] === '(') depth++;
        if (s[i] === ')') {
            depth--;
            if (depth === 0) { closeParen = i; break; }
        }
    }
    if (closeParen === -1) return s;
    const head = s.slice(0, openParen).replace(/\s+/g, ' ').trim().toUpperCase();
    const body = s.slice(openParen + 1, closeParen);
    const tail = s.slice(closeParen + 1).trim().toUpperCase();
    const items = splitTopLevel(body)
        .map((item) => item.trim().replace(/\s+/g, ' '))
        .filter(Boolean)
        .sort();
    return `${head}(${items.join(', ')})${tail ? ` ${tail}` : ''}`;
}

export function schemaMap(rows) {
    const map = new Map();
    for (const row of rows) {
        if (row.type === 'table' && INTERNAL_TABLES.has(row.name)) continue;
        if (!row.sql) continue;
        // Auto-indexes (sqlite_autoindex_*) have no sql and never reach here;
        // named indexes and tables both carry their create statement.
        map.set(`${row.type}:${row.name}`, { type: row.type, name: row.name, normalized: normalizeSql(row.sql) });
    }
    return map;
}

if (import.meta.main) {
  console.log('== production schema drift check ==');
  const reference = schemaMap(buildReference());
  const live = schemaMap(queryProduction());
  console.log(`  reference objects (migration chain): ${reference.size}`);
  console.log(`  production objects (live database):  ${live.size}`);

  let drift = 0;

  for (const [key, ref] of reference) {
      const actual = live.get(key);
      if (!actual) {
          console.log(`DRIFT  ${key} — MISSING in production`);
          drift++;
          continue;
      }
      if (actual.normalized !== ref.normalized) {
          console.log(`DRIFT  ${key} — definition differs`);
          console.log(`    chain:      ${ref.normalized.slice(0, 400)}`);
          console.log(`    production: ${actual.normalized.slice(0, 400)}`);
          // Pinpoint which definition items differ.
          const refItems = new Set(ref.normalized.split(', '));
          const actItems = new Set(actual.normalized.split(', '));
          for (const item of [...refItems].filter((i) => !actItems.has(i)).slice(0, 5)) {
              console.log(`      only in chain:      ${item.slice(0, 160)}`);
          }
          for (const item of [...actItems].filter((i) => !refItems.has(i)).slice(0, 5)) {
              console.log(`      only in production: ${item.slice(0, 160)}`);
          }
          drift++;
      }
  }
  for (const key of live.keys()) {
      if (!reference.has(key)) {
          console.log(`DRIFT  ${key} — exists in production but not in the migration chain`);
          drift++;
      }
  }

  if (drift) {
      console.log(`\nschema drift detected: ${drift} object(s) differ — the migration ledger and the live schema disagree`);
      console.log('remediation: reconcile out-of-band (the ledger cannot re-apply what it believes is done), then re-run this check');
      process.exit(1);
  }
  console.log('\nschema: production matches the migration chain exactly');
}
