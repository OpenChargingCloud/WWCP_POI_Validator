/*
 * The attestations of a version (8.5) in the verdict: one that does not hold is an error, one nothing here can tell of is a
 * warning, and one that only expired is neither. Each test changes the attestations of the head of the QA demo.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyze } from '../src/analyze.js';
import { DocumentPool, classify } from '../src/documents.js';

import { readDemo, settingsOf, summaryOf } from './helpers.js';


const { manifest, files } = readDemo('qa');

const [ NAME ] = [ ...files ].find(([ , text ]) => classify(JSON.parse(text)) === 'attestations');

/** What the attestations need of the QA demo: the snapshots, which give the head and the start of the history, and what is between. */
const HISTORY = [ ...files ].filter(([ , text ]) => [ 'snapshot', 'commits', 'checkpoint' ].includes(classify(JSON.parse(text))));

/** The history of the QA demo with the given attestations: documents by name, each made from those of the demo. */
async function withAttestations(documents, settings = {}) {
    const pool = new DocumentPool();
    for (const [ name, text ] of HISTORY)
        pool.addText(name, text, 'demo');
    for (const [ name, change ] of Object.entries(documents)) {
        const list = JSON.parse(files.get(NAME));
        pool.addText(name, JSON.stringify(change(list) ?? list), 'file');
    }
    const report = await analyze(pool, settingsOf(manifest, settings));
    return { report, summary: summaryOf(report) };
}

/** Another character of the Base64 of a signature. */
const tampered = (value) => value.slice(0, 20) + (value[20] === 'A' ? 'B' : 'A') + value.slice(21);


test('Attestations that do not hold are errors, each with its reason', async () => {

    const { summary } = await withAttestations({
        'as-they-came.json':  () => {},
        'signature.json':     list => { list[0].value = tampered(list[0].value); },
        'root.json':          list => { list[1].eTag[3] = '00'.repeat(32); },
        'key.json':           list => { list[2].keyId = 'ab'.repeat(32); },
        'no-validity.json':   list => { delete list[0].validUntil; },
    });

    assert.deepEqual(summary.attestations, [ true, true, true, false, true, true, true, false, true, true, true, false, false, true, true ]);
    assert.equal(summary.verdict.level, 'error');
    assert.equal(summary.verdict.unchecked, 0);
    assert.deepEqual(summary.warnings, []);
    assert.equal(summary.errors.length, 4);
    assert.match(summary.errors[0], /^An attestation of 'signature\.json' \(revision 11, by .+\) is refused: The signature is invalid!$/);
    assert.match(summary.errors[1], /^An attestation of 'root\.json' \(revision 11, by .+\) is refused: The signature is invalid!$/);
    assert.match(summary.errors[2], /^An attestation of 'key\.json' \(revision 11, by .+\) is refused: Its key is no signing key a trusted identity key of its holder certifies\.$/);
    assert.match(summary.errors[3], /^An attestation of 'no-validity\.json' is refused: The end of the validity must be given/);

});

test('Attestations nothing here can tell of are warnings, not errors', async () => {

    const { report, summary } = await withAttestations({
        'of-another-commit.json':  list => list.map(item => ({ ...item, commitId: 'cd'.repeat(64), revision: 12 })),
        'one-of-a-witness.json':   list => { list[0].role = 'witness'; },
        'of-an-operator.json':     ([ item ]) => [ { ...item, role: 'chargingStationOperator', subject: { entityType: 'ChargingStationOperator', entityId: 'DE*GEF', digest: '00'.repeat(32) } } ],
    });

    assert.deepEqual(summary.errors, []);
    assert.deepEqual(summary.attestations, [ undefined, undefined, undefined, undefined, true, true, undefined ]);

    // Nothing of the first and the third document was checked, and of the second one attestation was not.
    assert.deepEqual(summary.unchecked, [
        [ 'of-another-commit.json', `it attests the commit 'cdcdcdcdcdcd…' of revision 12, which the history did not take` ],
        [ 'of-an-operator.json',    `it attests the ChargingStationOperator 'DE*GEF' only, not the version, and the validator checks attestations of versions` ],
    ]);
    assert.ok(summary.warnings.includes(`1 attestation of 'one-of-a-witness.json' was not checked: it is one in the role 'witness', and the validator checks those of the roaming network operator.`));
    assert.deepEqual(summary.verdict, { level: 'warn', commits: report.verdict.commits, checkpoints: report.verdict.checkpoints, errors: 0, warnings: 3, unchecked: 2 });

});

test('Attestations that expired since hold: they were true when they were signed', async () => {

    const { report, summary } = await withAttestations({ 'as-they-came.json': () => {} }, { at: Date.parse(manifest.recordedAt) + 24 * 3600 * 1000 });

    assert.equal(summary.verdict.level, 'ok');
    assert.deepEqual(summary.attestations, [ true, true, true ]);
    assert.ok(report.attestations.every(result => result.validNow === false));

});

test('Attestations and QI-Digital documents without a history: nothing was checked of them', async () => {

    const pool = new DocumentPool();
    pool.addText(NAME, files.get(NAME), 'file');
    const [ certificate, text ] = [ ...files ].find(([ , text ]) => classify(JSON.parse(text)) === 'calibrationCertificate');
    pool.addText(certificate, text, 'file');

    const summary = summaryOf(await analyze(pool, settingsOf(manifest)));

    assert.deepEqual(summary.errors, []);
    assert.equal(summary.verdict.unchecked, 2);
    assert.match(summary.unchecked[0][1], /^it attests the commit '[0-9a-f]{12}…' of revision 11, which the history did not take$/);
    assert.equal(summary.unchecked[1][1], 'there is no version of a roaming network to check it against');

});
