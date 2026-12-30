/*
 * DOM-free helpers (src/util.js), reverting edited documents in DocumentPool, and consistency checks on proofs whose
 * checkpoint lacks required signatures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TrustAnchor } from '@open-charging-cloud/wwcp-poi';

import { DocumentPool } from '../src/documents.js';
import { safeHttpURL, sameAnchor } from '../src/util.js';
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
