#!/usr/bin/env bun
// Settlement regression for receipt jobs when signing is unavailable after
// acceptance: the job must be neither failed nor succeeded without its
// receipt — processing defers patiently by re-enqueue, the row is never
// claimed, and the queue retry budget is never burned.

import { jobsQueueHandler } from '../api/src/jobs-consumer.js';

let failures = 0;
function check(name, pass, detail = '') {
    console.log(`${pass ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!pass) failures++;
}

function mockEnv(row) {
    const sent = [];
    const updates = [];
    const env = {
        // No RECEIPT_SIGNING_KEY: signing is unavailable on this deployment.
        DB: {
            prepare(sql) {
                return {
                    bind(...args) {
                        return {
                            async first() {
                                if (sql.includes('FROM jobs')) return row;
                                return null;
                            },
                            async run() {
                                if (sql.trimStart().toUpperCase().startsWith('UPDATE')) updates.push({ sql, args });
                                return { meta: { changes: 1 } };
                            },
                        };
                    },
                };
            },
        },
        JOBS_QUEUE: {
            async send(body, opts) { sent.push({ body, opts }); },
        },
    };
    return { env, sent, updates };
}

function mockJobMessage(jobId, deferCount) {
    const calls = { ack: 0, retry: 0 };
    return {
        id: 'msg-test-1',
        attempts: 1,
        body: deferCount ? { type: 'job', job_id: jobId, defer_count: deferCount } : { type: 'job', job_id: jobId },
        ack() { calls.ack += 1; },
        retry() { calls.retry += 1; },
        calls,
    };
}

async function runBatch(env, message) {
    await jobsQueueHandler({ messages: [message] }, env);
}

const receiptRow = {
    job_id: 'job_deferraltest1',
    key_id: 'key_x',
    status: 'queued',
    receipt: 1,
    format: 'full',
    source: JSON.stringify({ url: 'https://example.com/a.jpg' }),
};

// --- case 1: first deferral — no claim, no retry burn, re-enqueue at 60 s ---
{
    const { env, sent, updates } = mockEnv({ ...receiptRow });
    const msg = mockJobMessage(receiptRow.job_id);
    await runBatch(env, msg);
    check('receipt job without signing acks the message', msg.calls.ack === 1);
    check('receipt job without signing never burns a retry', msg.calls.retry === 0);
    check('row is never claimed or updated', updates.length === 0);
    check('job is re-enqueued', sent.length === 1);
    check('re-enqueue carries defer_count 1', sent[0] && sent[0].body.defer_count === 1);
    check('first deferral waits 60 seconds', sent[0] && sent[0].opts && sent[0].opts.delaySeconds === 60);
}

// --- case 2: third deferral — backoff doubles, count rides the message ---
{
    const { env, sent } = mockEnv({ ...receiptRow });
    const msg = mockJobMessage(receiptRow.job_id, 2);
    await runBatch(env, msg);
    check('defer_count advances from 2 to 3', sent[0] && sent[0].body.defer_count === 3);
    check('third deferral backs off to 240 seconds', sent[0] && sent[0].opts && sent[0].opts.delaySeconds === 240);
}

// --- case 3: deep deferral — delay is capped at one hour ---
{
    const { env, sent } = mockEnv({ ...receiptRow });
    const msg = mockJobMessage(receiptRow.job_id, 20);
    await runBatch(env, msg);
    check('deep deferral is capped at 3600 seconds', sent[0] && sent[0].opts && sent[0].opts.delaySeconds === 3600);
    check('deep deferral keeps counting', sent[0] && sent[0].body.defer_count === 21);
}

// --- case 4: a terminal receipt job is never resurrected by the deferral ---
{
    const { env, sent, updates } = mockEnv({ ...receiptRow, status: 'failed' });
    const msg = mockJobMessage(receiptRow.job_id);
    await runBatch(env, msg);
    check('terminal job does not defer', sent.length === 0 && updates.length === 0);
    check('terminal job acks cleanly', msg.calls.ack === 1);
}

// --- case 5: non-receipt job without signing is unaffected by the deferral ---
{
    // The non-receipt path proceeds past the deferral check into normal
    // processing; it will fail deeper in this mock (no upstream), but the
    // observable distinction is that processing was ATTEMPTED — the claim
    // update fired — rather than deferred.
    const { env, sent, updates } = mockEnv({ ...receiptRow, receipt: 0 });
    const msg = mockJobMessage(receiptRow.job_id);
    await runBatch(env, msg);
    check('non-receipt job is not deferred', sent.length === 0);
    check('non-receipt job claims the row', updates.some((u) => u.sql.includes("status='processing'")));
}

if (failures) {
    console.error(`${failures} failed`);
    process.exit(1);
}
console.log('jobs receipt deferral regression passed');
