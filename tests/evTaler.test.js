/*
 * The file an app kept of a session paid with EV Taler (WWCP_POI example A16), as the page checks it: the station proof as
 * the session began and the steps as long as they start without a signed meter value; and what is refused where a part of
 * it was changed after it was signed or made. The signed meter values, the steps that start at one and the settlement
 * statement are the part of a transparency software, the Chargy WebApp: the page reads them and says so.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyzeDemo, readDemo, replaceOnce, summaryOf } from './helpers.js';


const FILE = 'evidence-DE_GEF_E1_1-evTaler.json';

const sessionOf = (report) => {
    assert.equal(report.evTalerEvidence.length, 1);
    return report.evTalerEvidence[0];
};


test('EV Taler, A16: the station and step 1 verify, step 2 and the settlement statement are left to the Chargy WebApp', async () => {

    const report  = await analyzeDemo('qa');
    const session = sessionOf(report);

    assert.deepEqual(summaryOf(report).errors, []);
    assert.equal(session.ok, undefined);
    assert.equal(session.evseId, 'DE*GEF*E1*1');

    // The trust anchor of the demo names the keys of epoch 1: the station is verified with those the history followed it to.
    assert.equal(session.basis, 'followed');
    assert.equal(String(session.station.chargingStation['@id']), 'DE*GEF*S1');

    // Two steps of 5 kWh each: the first recalculated, the second starts at a signed meter value and is read only.
    assert.deepEqual(session.steps.map(step => [ step.ok, step.terms.orderId, step.terms.step.covers.toString(), step.terms.amount.toFixed(2), step.verified?.amountCheck ]),
                     [ [ true, '2026.309-01GEF1', '0 to 5 kWh', '3.95', 'exact' ], [ undefined, '2026.309-02GEF1', '5 to 10 kWh', '2.95', undefined ] ]);
    assert.equal(session.steps[0].verified.priceStatement.digest, '23199b6f67f325f95b572a1eff86fdfcef5ce43675df9edaa306749b3223ea9b');
    assert.notEqual(session.steps[1].terms.step.startMeterValue, undefined);

    // The settlement statement as it says itself, not verified: 8.214 kWh, 4.85 of 6.90 paid, 2.05 refunded.
    assert.equal(session.verification, undefined);
    assert.equal(session.settlement.energy.toString(), '8.214');
    assert.deepEqual([ session.settlement.price, session.settlement.paid, session.settlement.refunded ].map(amount => amount.toFixed(2)), [ '4.85', '6.90', '2.05' ]);
    assert.match(session.detail, /Chargy WebApp/);
    assert.ok(report.issues.some(issue => issue.level === 'info' && /verified up to step 1: .*1 step after it .*Chargy WebApp/.test(issue.text)));

});

test('EV Taler, A16: with the ML-DSA trust anchor of epoch 2, the station is verified against the trust anchor itself', async () => {

    const anchor  = readDemo('qa').manifest.alternativeTrustAnchors.find(({ label }) => label.includes('ML-DSA'));
    const session = sessionOf(await analyzeDemo('qa', { settings: { trustAnchorText: anchor.text } }));

    assert.equal(session.steps[0].ok, true);
    assert.equal(session.basis, 'pinned');

});

test('EV Taler, A16: with the trust anchor of the genesis alone and no history, the station proof is refused, and nothing after it is checked', async () => {

    const { manifest, files } = readDemo('qa');
    const anchor  = manifest.alternativeTrustAnchors.find(({ label }) => label.startsWith('QA at its genesis'));
    const report  = await analyzeDemo('qa', { settings: { trustAnchorText: anchor.text }, change: all => { for (const name of [ ...all.keys() ]) if (name !== FILE) all.delete(name); } });
    const session = sessionOf(report);

    assert.ok(files.has(FILE));
    assert.equal(session.ok, false);
    assert.equal(session.failedAt, 'the proof of its charging station');
    assert.deepEqual(session.steps, []);

});

test('EV Taler, A16: step 1 at less than its 5 kWh at the price of the session is refused, and step 2 is not checked', async () => {

    // 5 kWh at 0.59 are 2.95: what step 1 takes above it is its reserve, less than it is no price of the operator.
    const session = sessionOf(await analyzeDemo('qa', { change: files => replaceOnce(files, FILE, '"amount": "EUR:3.95"', '"amount": "EUR:2.00"') }));

    assert.equal(session.ok, false);
    assert.equal(session.failedAt, 'step 1');
    assert.deepEqual(session.steps.map(step => step.ok), [ false ]);
    assert.equal(session.settlement, undefined);

});

test('EV Taler, A16: without its settlement statement step 1 verifies, and the page says what is not known', async () => {

    const report = await analyzeDemo('qa', { change: files => {
        const text = files.get(FILE);
        const from = text.lastIndexOf(',', text.indexOf('\n  "settlement": {'));
        files.set(FILE, text.slice(0, from) + '\n}\n');
    } });
    const session = sessionOf(report);

    assert.equal(session.ok, undefined);
    assert.deepEqual(session.steps.map(step => step.ok), [ true, undefined ]);
    assert.deepEqual(summaryOf(report).errors, []);
    assert.match(summaryOf(report).warnings.join('\n'), /holds no settlement statement/);

});
