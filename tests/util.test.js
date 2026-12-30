/*
 * DOM-free helpers (src/util.js), reverting edited documents in DocumentPool, and consistency checks on proofs whose
 * checkpoint lacks required signatures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TrustAnchor } from '@open-charging-cloud/wwcp-poi';

import { DocumentPool } from '../src/documents.js';
import { reportFilename, serializeReport } from '../src/export.js';
import { orderCommits } from '../src/history.js';
import { buildHashAnchorURL, parseHashAnchor, safeHttpURL, sameAnchor } from '../src/util.js';
import { analyzeDemo } from './helpers.js';


test('safeHttpURL: accepts http and https URLs only, refuses script and data schemes', () => {

    assert.equal(safeHttpURL('https://example.org/cert.pdf'), 'https://example.org/cert.pdf');
    assert.equal(safeHttpURL('  http://localhost:8139/doc  '), 'http://localhost:8139/doc');

    for (const unsafe of [ 'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,<script>', 'vbscript:msgbox', 'file:///etc/passwd', '/relative/path', '', 'not a url', null, undefined, 42 ])
        assert.equal(safeHttpURL(unsafe), undefined, String(unsafe));

});

test('sameAnchor: matches identical network, holders and quorum regardless of key order, refuses differences', () => {

    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    const c = 'c'.repeat(64);

    const base = TrustAnchor.create('RN1', [ 'https://one.example/RNs/RN1' ], [ [ a, b ], [ c ] ], 2);

    // Same holders and quorum, different URL and key/holder ordering.
    assert.equal(sameAnchor(base, TrustAnchor.create('RN1', [ 'https://two.example/RNs/RN1' ], [ [ c ], [ b, a ] ], 2)), true);

    // Different network, quorum, or holder grouping of the same keys.
    assert.equal(sameAnchor(base, TrustAnchor.create('RN2', [ 'https://one.example/RNs/RN2' ], [ [ a, b ], [ c ] ], 2)), false);
    assert.equal(sameAnchor(base, TrustAnchor.create('RN1', [ 'https://one.example/RNs/RN1' ], [ [ a, b ], [ c ] ], 1)), false);
    assert.equal(sameAnchor(base, TrustAnchor.create('RN1', [ 'https://one.example/RNs/RN1' ], [ [ a ], [ b, c ] ], 2)), false);

});

test('DocumentPool: replaceText preserves originalText across edits and revertText restores it', () => {

    const pool     = new DocumentPool();
    const original = '{ "price": 0.50 }';
    const doc      = pool.addText('sample.json', original, 'file', { description: 'first' });

    // Reverting an unedited document is a no-op.
    assert.equal(pool.revertText(doc), doc);
    assert.equal(doc.edited, undefined);

    const first  = pool.replaceText(doc, '{ "price": 0.60 }');
    assert.equal(first.id, doc.id);
    assert.equal(first.edited, true);
    assert.equal(first.text, '{ "price": 0.60 }');
    assert.equal(first.originalText, original);

    // A second edit keeps the very first text as originalText.
    const second = pool.replaceText(first, '{ "price": 0.70 }');
    assert.equal(second.id, doc.id);
    assert.equal(second.originalText, original);

    const reverted = pool.revertText(second);
    assert.equal(reverted.id, doc.id);
    assert.equal(reverted.text, original);
    assert.equal(reverted.edited, undefined);
    assert.equal(reverted.originalText, undefined);
    assert.equal(pool.documents.length, 1);

});

test('A price statement proof whose checkpoint lacks required witnesses records why it is refused', async () => {

    const report = await analyzeDemo('qa', { settings: { requiredWitnesses: 99 } });

    assert.ok(report.priceStatementProofs.length > 0);
    for (const item of report.priceStatementProofs) {
        assert.equal(item.ok, false);
        assert.equal(item.error, 'Its checkpoint does not carry the signatures required.');
    }

});

test('orderCommits: orders branches and diamond merges by revision then lower id, skipping orphans', () => {

    const item = (id, revision, parentIds) => ({ commit: { id, revision, parentIds } });

    const commits = [
        item('m1',     3, [ 'b_high', 'a_low' ]),
        item('orphan', 2, [ 'missing' ]),
        item('b_high', 1, [ 'root' ]),
        item('a_low',  1, [ 'root' ]),
        item('b_next', 2, [ 'b_high' ]),
        item('a_next', 2, [ 'a_low' ]),
        item('root',   0, []),
    ];

    const ordered = orderCommits(commits, [ 'root' ]);

    assert.deepEqual(ordered.map(entry => entry.commit.id), [ 'a_low', 'b_high', 'a_next', 'b_next', 'm1' ]);

});

test('parseHashAnchor and buildHashAnchorURL: round-trip trust anchor in fragment and strip ?demo=', () => {

    const anchor = 'WWCP/TA-2:ABC+123/XYZ=';
    const url    = buildHashAnchorURL('https://validator.example/index.html?demo=qa#old', anchor);

    assert.equal(url.includes('demo='), false);
    assert.equal(parseHashAnchor(new URL(url).hash), anchor);
    assert.equal(parseHashAnchor(''), undefined);
    assert.equal(parseHashAnchor('#other=1'), undefined);
    assert.equal(parseHashAnchor('#anchor=%20%20'), undefined);

});

test('serializeReport and reportFilename: produce clean JSON summary of a verification report', async () => {

    const report   = await analyzeDemo('qa');
    const summary  = serializeReport(report, { appVersion: '0.1.0', poiVersion: '0.9.0', exportedAt: Date.parse('2026-06-01T12:00:00Z') });
    const roundtrip = JSON.parse(JSON.stringify(summary));

    assert.equal(roundtrip.roamingNetworkId, 'QA');
    assert.equal(roundtrip.verdict.level, 'ok');
    assert.equal(roundtrip.verdict.commits, 29);
    assert.equal(roundtrip.head.epoch, 2);
    assert.equal(roundtrip.head.revision, 11);
    assert.equal(roundtrip.validator.version, '0.1.0');
    assert.equal(roundtrip.validator.exportedAt, '2026-06-01T12:00:00.000Z');
    assert.ok(Array.isArray(roundtrip.head.eTags) && roundtrip.head.eTags.length > 0);
    assert.match(reportFilename(report), /^wwcp-poi-report-QA-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/);

});
