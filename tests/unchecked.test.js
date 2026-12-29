/*
 * What the validator does not check: named in the verdict, never hidden behind it. Each document is added to a demo which
 * verifies without it, so that a verdict of "everything holds" would be one on a document nothing looked at.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyze } from '../src/analyze.js';
import { DocumentPool, classify, trustAnchorTextOf, whyNotChecked } from '../src/documents.js';

import { analyzeDemo, readDemo, summaryOf } from './helpers.js';


const PROOF_OF_STATION = 'TH-proof-DE_XAA_S1.json';

const { files: thuringia, manifest } = readDemo('thuringia');

/** A copy of the proof of the station DE*XAA*S1, changed: only what it gives is looked at here, not whether it holds. */
function changedProof(change) {
    const proof = JSON.parse(thuringia.get(PROOF_OF_STATION));
    change(proof.roamingNetwork, proof);
    return proof;
}

const operatorOf = (network)  => network.chargingStationOperators['@leaves'][0]['@entity'];
const poolOf     = (network)  => operatorOf(network).chargingPools['@leaves'][0]['@entity'];
const PRUNED     = { '@size': 2, '@merkleRoot': '00'.repeat(32) };



test('The demos: every document is one the analysis takes', () => {
    for (const id of [ 'qa', 'thuringia', 'sessions', 'branches' ]) {
        const pool = new DocumentPool();
        for (const [ name, text ] of readDemo(id).files)
            assert.equal(whyNotChecked(pool.addText(name, text, 'demo')), undefined, `${id}: ${name}`);
    }
});

test('A document of a kind unknown: the verdict is no longer that everything holds, and names it', async () => {

    const report  = await analyzeDemo('thuringia', { change: files => files.set('statusStatement.json', '{ "@context": "https://example.org/somethingElse/v1", "status": "fine" }') });
    const summary = summaryOf(report);

    assert.deepEqual(summary.verdict, { level: 'warn', commits: 27, checkpoints: 4, errors: 0, warnings: 1, unchecked: 1 });
    assert.deepEqual(summary.unchecked, [ [ 'statusStatement.json', 'the validator does not know this kind of document' ] ]);
    assert.deepEqual(summary.warnings, [ `'statusStatement.json' was not checked: the validator does not know this kind of document.` ]);
    assert.equal(report.issues.at(-1).ref, report.unchecked[0].document);

    // Everything else holds as it does without it.
    assert.deepEqual(summary.proofs, [ true, true, true ]);
    assert.deepEqual(summary.head, { epoch: 1, revision: 27 });

});

test('A file that is no JSON and a document that did not load are named as well', async () => {

    const pool = new DocumentPool();
    pool.addText('notes.txt', 'no JSON at all', 'file');
    pool.addFailure('proof of DE*XAA*S9', 'http', 'HTTP 404');

    const summary = summaryOf(await analyze(pool, {}));

    assert.equal(summary.verdict.unchecked, 2);
    assert.match(summary.unchecked[0][1], /^it is no JSON: /);
    assert.deepEqual(summary.unchecked[1], [ 'proof of DE*XAA*S9', 'it did not load: HTTP 404' ]);

});

test('Documents known, but checked only together with others, are named with the reason', async () => {

    const snapshot = JSON.parse([ ...thuringia ].find(([ , text ]) => classify(JSON.parse(text)) === 'snapshot')[1]);

    const pool     = new DocumentPool();
    pool.addText('network.json', JSON.stringify(snapshot.roamingNetwork), 'file');
    const summary  = summaryOf(await analyze(pool, {}));

    assert.deepEqual(summary.unchecked, [ [ 'network.json', 'it is a version of a roaming network without its commit, which nothing signs' ] ]);

});

test('The epochs a server states tell the page what to ask for, and are no gap; dropped as a file they are', async () => {

    const epochs = JSON.stringify([ { epoch: 1, status: 'open', profiles: {} } ]);

    for (const [ origin, unchecked ] of [ [ 'http', 0 ], [ 'file', 1 ] ]) {
        const pool = new DocumentPool();
        assert.equal(pool.addText('epochs', epochs, origin).type, 'epochs');
        assert.equal((await analyze(pool, {})).verdict.unchecked, unchecked, origin);
    }

});

test('An empty list, as a server ends its pages of commits, holds nothing to check, and is no gap', async () => {
    const pool = new DocumentPool();
    assert.equal(pool.addText('commits since …', '[]', 'http').type, 'empty');
    assert.equal((await analyze(pool, {})).verdict.unchecked, 0);
});

test('Only documents that can not be checked: there is nothing to verify, and it says of how many', async () => {
    const pool = new DocumentPool();
    pool.addText('unknown.json', '{ "a": 1 }', 'file');
    assert.deepEqual((await analyze(pool, {})).verdict, { level: 'info', commits: 0, checkpoints: 0, errors: 0, warnings: 1, unchecked: 1 });
});


test('What a proof proves follows from what it gives: a station, charging tariff offers, or neither', () => {

    assert.equal(classify(changedProof(() => {})), 'stationProof');

    // Pruned, as a station proof has them, the offers and the providers make no offer proof.
    assert.equal(classify(changedProof(network => { operatorOf(network).chargingTariffOffers = PRUNED; network.eMobilityProviders = PRUNED; })), 'stationProof');

    assert.equal(classify(changedProof(network => { operatorOf(network).chargingTariffOffers = [ { '@id': 'offer-1' } ]; })), 'offerProof');
    assert.equal(classify(changedProof(network => { network.eMobilityProviders = { '@size': 2, '@leaves': [ { '@index': 0, '@auditPath': [], '@entity': { '@id': 'DE-GDF' } } ] }; })), 'offerProof');

    // The absence of an operator, of a station, of an EVSE.
    assert.equal(classify(changedProof(network => { network.chargingStationOperators = PRUNED; })), 'absenceProof');
    assert.equal(classify(changedProof(network => { delete network.chargingStationOperators; })), 'absenceProof');
    assert.equal(classify(changedProof(network => { delete poolOf(network).chargingStations; })), 'absenceProof');
    assert.equal(classify(changedProof(network => { poolOf(network).chargingStations['@leaves'][0]['@entity'].EVSEs = { '@size': 2, '@leaves': [ { '@index': 0, '@auditPath': [], '@entity': { '@id': 'DE*XAA*E1*1' } } ] }; })), 'absenceProof');

    // By its shape as well, where it names no context; and with no network at all, the library says what is wrong.
    assert.equal(classify(changedProof((network, proof) => { delete proof['@context']; delete network.chargingStationOperators; })), 'absenceProof');
    assert.equal(classify(changedProof((network, proof) => { delete proof.roamingNetwork; })), 'stationProof');

});

test('An absence proof and an offer proof are not refused as station proofs, but named as not checked', async () => {

    // Added to the demo of the branches, which is the quickest to check: it has a warning of its own.
    const report  = await analyzeDemo('branches', { change: files => {
        files.set('absence.json', JSON.stringify(changedProof(network => { network.chargingStationOperators = PRUNED; })));
        files.set('offers.json',  JSON.stringify(changedProof(network => { operatorOf(network).chargingTariffOffers = [ { '@id': 'offer-1' } ]; })));
    } });
    const summary = summaryOf(report);

    assert.deepEqual(summary.errors, []);
    assert.deepEqual(summary.proofs, []);
    assert.deepEqual(summary.verdict, { level: 'warn', commits: 13, checkpoints: 1, errors: 0, warnings: 3, unchecked: 2 });
    assert.deepEqual(summary.unchecked.map(([ name ]) => name), [ 'absence.json', 'offers.json' ]);

});


test('A trust anchor among the documents goes into the settings as its QR code, its URL or its JSON, or is named', async () => {

    const pool   = new DocumentPool();
    const anchor = { '@context': 'https://open.charging.cloud/contexts/wwcp/roamingNetwork/trustAnchor/v2', '@id': 'TH', urls: [ 'https://example.org/RNs/TH' ], keys: [ 'ab'.repeat(32) ] };

    assert.equal(trustAnchorTextOf(pool.addText('qr.txt', manifest.trustAnchor, 'file')), manifest.trustAnchor);
    assert.equal(trustAnchorTextOf(pool.addText('anchor.json', JSON.stringify(anchor), 'file')), JSON.stringify(anchor));
    assert.equal(trustAnchorTextOf(pool.addText('broken.json', JSON.stringify({ ...anchor, keys: [ 1 ] }), 'file')), undefined);

    const { unchecked } = summaryOf(await analyze(pool, {}));
    assert.deepEqual(unchecked, [ [ 'broken.json', 'it holds no trust anchor WWCP_POI.TS reads' ] ]);

});
