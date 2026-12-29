/*
 * The analysis in a worker of its own, so that the page stays responsive meanwhile: it takes the documents and the settings
 * of one run after the other and answers with the progress of the run and its report (transfer.js).
 */

import { analyze }                                    from './analyze.js';
import { DocumentPool }                               from './documents.js';
import { packReport, unpackDocuments }                from './transfer.js';


self.addEventListener('message', async ({ data: { documents, settings } }) => {

    let report;
    let pool;

    try {
        pool   = unpackDocuments(documents, new DocumentPool());
        report = await analyze(pool, settings, (text, fraction) => self.postMessage({ type: 'progress', text, fraction }));
    }
    catch (e) {
        console.error(e);
        self.postMessage({ type: 'failed', error: e instanceof Error ? e.message : String(e) });
        return;
    }

    try {
        self.postMessage({ type: 'report', ...packReport(report, pool.documents) });
    }
    catch (e) {
        // A report that can not be posted is no verdict on the documents: the page makes it itself.
        console.warn(e);
        self.postMessage({ type: 'unavailable' });
    }

});

// The page waits for this: a worker the browser lets it create may still not run, e.g. of a page opened as a file.
self.postMessage({ type: 'ready' });
