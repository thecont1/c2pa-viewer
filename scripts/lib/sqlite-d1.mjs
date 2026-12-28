// A D1-shaped adapter over bun:sqlite, built by replaying the real migration
// chain — so storage tests run the production SQL against the production
// schema instead of a hand-written fake that agrees with whatever it is told.
import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'api', 'migrations');

export function sqliteD1() {
    const sqlite = new Database(':memory:');
    for (const f of readdirSync(MIGRATIONS).filter((n) => /^\d{4}_.*\.sql$/.test(n)).sort()) {
        sqlite.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
    }
    const statement = (sql, args = []) => ({
        bind: (...next) => statement(sql, next),
        async first() { return sqlite.query(sql).get(...args) ?? null; },
        async all() { return { results: sqlite.query(sql).all(...args) }; },
        async run() { sqlite.query(sql).run(...args); return { success: true }; },
        _exec() { sqlite.query(sql).run(...args); },
    });
    return {
        sqlite,
        prepare: (sql) => statement(sql),
        async batch(statements) {
            sqlite.transaction(() => { for (const s of statements) s._exec(); })();
            return statements.map(() => ({ success: true }));
        },
    };
}

export function memoryBucket() {
    const objects = new Map();
    return {
        objects,
        async put(key, bytes) { objects.set(key, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); },
        async get(key) {
            if (!objects.has(key)) return null;
            const bytes = objects.get(key);
            return { body: bytes, async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
        },
        async delete(key) { objects.delete(key); },
    };
}
