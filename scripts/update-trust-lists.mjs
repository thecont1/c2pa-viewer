#!/usr/bin/env bun
// Refresh the vendored C2PA trust lists in trust/ and rewrite trust/meta.json.
//
// Sources:
//   C2PA Trust List : https://raw.githubusercontent.com/c2pa-org/conformance-public/main/trust-list/C2PA-TRUST-LIST.pem
//   C2PA TSA List   : https://raw.githubusercontent.com/c2pa-org/conformance-public/main/trust-list/C2PA-TSA-TRUST-LIST.pem
//   Interim TL (ITL): https://contentcredentials.org/trust/anchors.pem
//   Trust config    : https://contentcredentials.org/trust/store.cfg
//
// meta.json records provenance per file (source_url, fetched_at, sha256,
// cert_count), upstream commit sha/date for the C2PA PEMs, and the ETSI LoTE
// sequence/issue/next-update metadata from the companion JSON documents (the
// JSON itself is not vendored).
//
// The Conforming Products List is vendored in full for provenance
// (trust/conforming-products-list.json) and distilled into a compact lookup
// (trust/conforming-products.json) that the viewer, worker, and container
// bundle: conformant generator products keyed by lowercase certificate
// subject common name. Collisions keep the highest assurance level (ties:
// latest conformance date) and record the group size. Revoked/eol products
// are excluded — the lookup answers "is this a conforming product", not
// "was it ever".
//
// Usage: bun scripts/update-trust-lists.mjs
//
// The scheduled refresh workflow validates this output with
// scripts/check-trust-refresh.mjs before opening a PR; keep the metadata and
// the vendored byte layout in sync with that validator when adding a list.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TRUST_DIR = join(ROOT, 'trust');

const C2PA_PEM_URL = 'https://raw.githubusercontent.com/c2pa-org/conformance-public/main/trust-list/C2PA-TRUST-LIST.pem';
const TSA_PEM_URL = 'https://raw.githubusercontent.com/c2pa-org/conformance-public/main/trust-list/C2PA-TSA-TRUST-LIST.pem';
const C2PA_LOTE_URL = 'https://raw.githubusercontent.com/c2pa-org/conformance-public/main/trust-list/C2PA-TRUST-LIST.json';
const TSA_LOTE_URL = 'https://raw.githubusercontent.com/c2pa-org/conformance-public/main/trust-list/C2PA-TSA-TRUST-LIST.json';
const ITL_PEM_URL = 'https://contentcredentials.org/trust/anchors.pem';
const STORE_CFG_URL = 'https://contentcredentials.org/trust/store.cfg';
const CPL_URL = 'https://raw.githubusercontent.com/c2pa-org/conformance-public/main/conforming-products/conforming-products-list.json';
const SB_LIST_URL = 'https://raw.githubusercontent.com/c2pa-org/softbinding-algorithm-list/main/softbinding-algorithm-list.json';
const GH_COMMITS_BASE = 'https://api.github.com/repos/c2pa-org/conformance-public/commits?per_page=1';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const certCount = (text) => (text.match(/-----BEGIN CERTIFICATE-----/g) || []).length;

async function fetchText(url) {
    const resp = await fetch(url, { headers: { 'User-Agent': 'c2pa-viewer-trust-sync' } });
    if (!resp.ok) throw new Error(`GET ${url} -> HTTP ${resp.status}`);
    return resp.text();
}

// Latest upstream commit touching one trust-list path.
async function listCommit(path) {
    const resp = await fetch(`${GH_COMMITS_BASE}&path=${encodeURIComponent(path)}`, {
        headers: { 'User-Agent': 'c2pa-viewer-trust-sync', Accept: 'application/vnd.github+json' },
    });
    if (!resp.ok) throw new Error(`GitHub commits API -> HTTP ${resp.status}`);
    const commits = await resp.json();
    const c = Array.isArray(commits) && commits[0];
    if (!c) return { commit: null, commit_date: null };
    return {
        commit: c.sha ?? null,
        commit_date: c.commit?.committer?.date ?? c.commit?.author?.date ?? null,
    };
}

const fetchedAt = new Date().toISOString();

// A refresh whose content and upstream revision are unchanged must be a
// no-op on disk — including fetched_at. Otherwise every scheduled run
// rewrites timestamps and the workflow's unchanged-check can never fire.
let previousMeta = null;
try {
    previousMeta = JSON.parse(readFileSync(join(TRUST_DIR, 'meta.json'), 'utf8'));
} catch { }
function stableFetchedAt(listKey, sha256Hex, commit) {
    const prev = previousMeta && previousMeta.lists && previousMeta.lists[listKey];
    if (prev && prev.sha256 === sha256Hex && (prev.commit ?? null) === (commit ?? null)) {
        return prev.fetched_at ?? fetchedAt;
    }
    return fetchedAt;
}

async function fetchJson(url) {
    return JSON.parse(await fetchText(url));
}

function loteMeta(doc) {
    const info = doc && doc.LoTE && doc.LoTE.ListAndSchemeInformation ? doc.LoTE.ListAndSchemeInformation : {};
    return {
        sequence_number: info.LoTESequenceNumber ?? null,
        issued_at: info.ListIssueDateTime ?? null,
        next_update: info.NextUpdate ?? null,
    };
}

// Commit lookups run before content fetches, and each document is then
// fetched AT its commit SHA rather than main: the sha256, the commit, and
// the content in meta.json must identify one revision. Fetching main while
// looking the commit up in the same batch races upstream publishes — the
// hash would describe the old content next to the new commit.
const [c2paPemCommit, tsaPemCommit, c2paLoteCommit, tsaLoteCommit] = await Promise.all([
    listCommit('trust-list/C2PA-TRUST-LIST.pem'),
    listCommit('trust-list/C2PA-TSA-TRUST-LIST.pem'),
    listCommit('trust-list/C2PA-TRUST-LIST.json'),
    listCommit('trust-list/C2PA-TSA-TRUST-LIST.json'),
]);

const atRevision = (commit, path) =>
    `https://raw.githubusercontent.com/c2pa-org/conformance-public/${commit || 'main'}/${path}`;
const c2paPemUrl = atRevision(c2paPemCommit.commit, 'trust-list/C2PA-TRUST-LIST.pem');
const tsaPemUrl = atRevision(tsaPemCommit.commit, 'trust-list/C2PA-TSA-TRUST-LIST.pem');
const c2paLoteUrl = atRevision(c2paLoteCommit.commit, 'trust-list/C2PA-TRUST-LIST.json');
const tsaLoteUrl = atRevision(tsaLoteCommit.commit, 'trust-list/C2PA-TSA-TRUST-LIST.json');

const [c2paPem, tsaPem, c2paLote, tsaLote, itlPem, storeCfg, cplText, sbListText] = await Promise.all([
    fetchText(c2paPemUrl),
    fetchText(tsaPemUrl),
    fetchJson(c2paLoteUrl),
    fetchJson(tsaLoteUrl),
    fetchText(ITL_PEM_URL),
    fetchText(STORE_CFG_URL),
    fetchText(CPL_URL),
    fetchText(SB_LIST_URL),
]);

writeFileSync(join(TRUST_DIR, 'C2PA-TRUST-LIST.pem'), c2paPem);
writeFileSync(join(TRUST_DIR, 'C2PA-TSA-TRUST-LIST.pem'), tsaPem);
writeFileSync(join(TRUST_DIR, 'ITL-anchors.pem'), itlPem);
writeFileSync(join(TRUST_DIR, 'store.cfg'), storeCfg);
writeFileSync(join(TRUST_DIR, 'conforming-products-list.json'), cplText);

// Distill the full CPL into the compact lookup the verifiers bundle.
function cplIndex(records) {
    const groups = new Map();
    for (const record of Array.isArray(records) ? records : []) {
        const product = record && record.product;
        if (!product || product.productType !== 'generatorProduct') continue;
        if (record.status !== 'conformant') continue;
        const dn = product.DN || {};
        const cn = typeof dn.CN === 'string' ? dn.CN.trim() : '';
        if (!cn) continue;
        const entry = {
            name: cn,
            organization: typeof dn.O === 'string' && dn.O.trim() ? dn.O.trim() : null,
            assurance_level: product.assurance && typeof product.assurance.maxAssuranceLevel === 'number'
                ? product.assurance.maxAssuranceLevel
                : null,
            conformance_date: record.dates && typeof record.dates.conformance === 'string' ? record.dates.conformance : null,
        };
        const key = cn.toLowerCase();
        const existing = groups.get(key);
        if (!existing) {
            groups.set(key, { best: entry, count: 1 });
            continue;
        }
        existing.count += 1;
        const cur = existing.best;
        const betterAssurance = (entry.assurance_level ?? -1) > (cur.assurance_level ?? -1);
        const tieNewer = entry.assurance_level === cur.assurance_level
            && String(entry.conformance_date || '') > String(cur.conformance_date || '');
        if (betterAssurance || tieNewer) existing.best = entry;
    }
    const products = {};
    for (const [key, group] of [...groups.entries()].sort()) {
        products[key] = {
            name: group.best.name,
            organization: group.best.organization,
            assurance_level: group.best.assurance_level,
            record_count: group.count,
        };
    }
    return {
        version: 1,
        source_sha256: sha256(Buffer.from(cplText, 'utf8')),
        products,
    };
}

const cplRecords = JSON.parse(cplText);
const index = cplIndex(cplRecords);
writeFileSync(join(TRUST_DIR, 'conforming-products.json'), JSON.stringify(index, null, 2) + '\n');

// Distill the soft binding algorithm list into the compact lookup the
// verifiers bundle: alg name -> list identity. The full upstream list stays
// vendored for provenance; resolver discovery is a Phase 6 concern.
function sbIndex(records) {
    const algorithms = {};
    for (const record of Array.isArray(records) ? records : []) {
        const alg = record && typeof record.alg === 'string' ? record.alg : null;
        if (!alg) continue;
        algorithms[alg] = {
            id: typeof record.identifier === 'number' ? record.identifier : null,
            type: typeof record.type === 'string' ? record.type : null,
            media: Array.isArray(record.decodedMediaTypes) ? record.decodedMediaTypes : [],
        };
    }
    return {
        version: 1,
        source_sha256: sha256(Buffer.from(sbListText, 'utf8')),
        algorithms,
    };
}

writeFileSync(join(TRUST_DIR, 'softbinding-algorithm-list.json'), sbListText);
const sbRecords = JSON.parse(sbListText);
writeFileSync(join(TRUST_DIR, 'softbinding-algorithms.json'), JSON.stringify(sbIndex(sbRecords), null, 2) + '\n');

const meta = {
    fetched_at: fetchedAt,
    lists: {
        c2pa: {
            source_url: c2paPemUrl,
            fetched_at: stableFetchedAt('c2pa', sha256(Buffer.from(c2paPem, 'utf8')), c2paPemCommit.commit),
            sha256: sha256(Buffer.from(c2paPem, 'utf8')),
            cert_count: certCount(c2paPem),
            commit: c2paPemCommit.commit,
            commit_date: c2paPemCommit.commit_date,
            lote_commit: c2paLoteCommit.commit,
            lote_commit_date: c2paLoteCommit.commit_date,
            ...loteMeta(c2paLote),
        },
        tsa: {
            source_url: tsaPemUrl,
            fetched_at: stableFetchedAt('tsa', sha256(Buffer.from(tsaPem, 'utf8')), tsaPemCommit.commit),
            sha256: sha256(Buffer.from(tsaPem, 'utf8')),
            cert_count: certCount(tsaPem),
            commit: tsaPemCommit.commit,
            commit_date: tsaPemCommit.commit_date,
            lote_commit: tsaLoteCommit.commit,
            lote_commit_date: tsaLoteCommit.commit_date,
            ...loteMeta(tsaLote),
        },
        itl: {
            source_url: ITL_PEM_URL,
            fetched_at: stableFetchedAt('itl', sha256(Buffer.from(itlPem, 'utf8')), null),
            sha256: sha256(Buffer.from(itlPem, 'utf8')),
            cert_count: certCount(itlPem),
        },
        config: {
            source_url: STORE_CFG_URL,
            fetched_at: stableFetchedAt('config', sha256(Buffer.from(storeCfg, 'utf8')), null),
            sha256: sha256(Buffer.from(storeCfg, 'utf8')),
        },
        cpl: {
            source_url: CPL_URL,
            fetched_at: stableFetchedAt('cpl', sha256(Buffer.from(cplText, 'utf8')), null),
            sha256: sha256(Buffer.from(cplText, 'utf8')),
            record_count: Array.isArray(cplRecords) ? cplRecords.length : 0,
            conformant_generator_products: Object.keys(index.products).length,
        },
        softbinding: {
            source_url: SB_LIST_URL,
            fetched_at: stableFetchedAt('softbinding', sha256(Buffer.from(sbListText, 'utf8')), null),
            sha256: sha256(Buffer.from(sbListText, 'utf8')),
            algorithm_count: sbRecords.length,
        },
    },
};

// If every list entry kept its previous fetched_at, the refresh changed
// nothing: preserve the previous top-level timestamp too, making the run a
// byte-identical no-op. (Identity comparison of the whole file also covers
// record ordering, which is fixed.)
if (previousMeta && previousMeta.lists) {
    const keys = Object.keys(meta.lists);
    const allStable = keys.every((k) =>
        previousMeta.lists[k] && meta.lists[k].fetched_at === previousMeta.lists[k].fetched_at);
    if (allStable && previousMeta.fetched_at) meta.fetched_at = previousMeta.fetched_at;
}

writeFileSync(join(TRUST_DIR, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');

console.log(`trust lists refreshed at ${fetchedAt}`);
console.log(`  c2pa : ${meta.lists.c2pa.cert_count} certs, ${c2paPem.length} bytes, commit ${c2paPemCommit.commit} (${c2paPemCommit.commit_date})`);
console.log(`  tsa  : ${meta.lists.tsa.cert_count} certs, ${tsaPem.length} bytes, commit ${tsaPemCommit.commit} (${tsaPemCommit.commit_date})`);
console.log(`  itl  : ${meta.lists.itl.cert_count} certs, ${itlPem.length} bytes`);
console.log(`  cfg  : ${storeCfg.length} bytes`);
console.log(`  cpl  : ${Array.isArray(cplRecords) ? cplRecords.length : 0} records, ${Object.keys(index.products).length} conformant generator products`);
