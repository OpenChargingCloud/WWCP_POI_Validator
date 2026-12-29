/*
 * A report on its way from the worker to the page (src/transfer.js): what arrives is what was sent, with its classes, its
 * shared parts and the documents of the page. structuredClone copies as postMessage does.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyze } from '../src/analyze.js';
import { DocumentPool } from '../src/documents.js';
import { packDocuments, packReport, unpackDocuments, unpackReport } from '../src/transfer.js';
import { readDemo, settingsOf } from './helpers.js';


/** The pool of the page with the documents of a demo, and the one the worker makes of what it is sent of them. */
function poolsOf(files) {
    const page = new DocumentPool();
    for (const [ name, text ] of files)
        page.addText(name, text, 'demo');
    page.addFailure('missing.json', 'server', 'HTTP 404');
    return { page, worker: unpackDocuments(structuredClone(packDocuments(page)), new DocumentPool()) };
}

for (const id of [ 'branches', 'qa', 'sessions', 'thuringia' ])
    test(`${id}: the report arrives as it was made`, async () => {

        const { manifest, files } = readDemo(id);
        const { page, worker }    = poolsOf(files);

        // The worker reads the documents as the page does.
        assert.deepEqual(worker.documents, page.documents);

        const made = await analyze(worker, structuredClone(settingsOf(manifest)));

        // Packing takes the documents apart: those of the report made get their contents back, to compare it.
        const contents = worker.documents.map(document => ({ ...document }));
        const message  = structuredClone(packReport(made, worker.documents));
        worker.documents.forEach((document, index) => Object.assign(document, contents[index]));

        const arrived = unpackReport(message, page.documents);

        // Values and classes, all the way down; strict, so that an instance without its class is none.
        assert.deepEqual(arrived, made);

        // What was one object is one still, and the texts and the JSON of the documents are those of the page.
        assert.equal(arrived.head?.history, arrived.epochs.at(-1)?.history);
        for (const { ref } of arrived.issues.filter(item => item.ref?.id !== undefined))
            assert.equal(ref.json, page.documents.find(document => document.id === ref.id).json);

    });


test('What the page can not be given is refused, not given without its class', () => {

    class Unknown {}

    assert.throws(() => packReport({ proofs: [ { result: new Unknown() } ] }, []), /class 'Unknown'/);

    // Functions stay behind.
    const { report } = structuredClone(packReport({ options: { verify: () => true, at: 1 } }, []));
    assert.deepEqual(report, { options: { verify: undefined, at: 1 } });

});
