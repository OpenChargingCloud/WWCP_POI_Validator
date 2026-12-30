/*
 * Runs the analysis for the page: in a worker where the browser has one, else in the page itself, as slowly as it is.
 */

import { analyze }                     from './analyze.js';
import { packDocuments, unpackReport } from './transfer.js';


/** Thrown by a run another one took the place of, or that was cancelled: its documents are no longer those of the page. */
export class Superseded extends Error {
    constructor() {
        super('Another analysis took the place of this one.');
        this.name = 'Superseded';
    }
}

/**
 * The analysis of a page, one at a time: a new one ends the one before. `createWorker` gives a new worker of worker.js, or
 * throws or gives none where there can not be one.
 */
export class AnalysisRunner {

    #createWorker;
    #worker;            // { worker, ready }
    #unavailable = false;
    #current;           // { cancel }

    constructor(createWorker) {
        this.#createWorker = createWorker;
    }

    /** Ends the analysis under way, if there is one: its promise is rejected with `Superseded`. */
    cancel() {
        this.#current?.cancel();
        this.#current = undefined;
    }

    /** The report of the documents of the pool, as `analyze` gives it. */
    async run(pool, settings, onProgress = (_text, _fraction) => {}) {

        this.cancel();

        let cancelled = false;
        let rejectCancelled;
        const cancellation = new Promise((_, reject) => { rejectCancelled = reject; });
        cancellation.catch(() => {});

        const current = this.#current = {
            busy:   false,
            cancel: () => {
                cancelled = true;
                // An analysis under way can not be stopped but with its worker.
                if (current.busy)
                    this.#dropWorker();
                rejectCancelled(new Superseded());
            },
        };

        const progress = (text, fraction) => {
            if (cancelled)
                throw new Superseded();
            onProgress(text, fraction);
        };

        try {
            const report = await Promise.race([ cancellation, this.#analyzeInWorker(pool, settings, progress, current) ]);
            return report ?? await Promise.race([ cancellation, analyze(pool, settings, progress) ]);
        }
        finally {
            if (this.#current === current)
                this.#current = undefined;
        }

    }

    #dropWorker() {
        this.#worker?.worker.terminate();
        this.#worker = undefined;
    }

    /** The worker once it runs; undefined where there is none. */
    async #readyWorker() {

        if (this.#unavailable)
            return undefined;

        if (this.#worker === undefined) {
            let worker;
            try {
                worker = this.#createWorker();
            }
            catch {
                worker = undefined;
            }
            if (worker === undefined || worker === null) {
                this.#unavailable = true;
                return undefined;
            }
            this.#worker = {
                worker,
                ready: new Promise(resolve => {
                    worker.addEventListener('message', () => resolve(true),  { once: true });
                    worker.addEventListener('error',   () => resolve(false), { once: true });
                }),
            };
        }

        const { worker, ready } = this.#worker;

        if (await ready)
            return worker;

        this.#unavailable = true;
        this.#dropWorker();
        return undefined;

    }

    /** The report made in the worker; undefined where the page has to make it itself. */
    async #analyzeInWorker(pool, settings, onProgress, current) {

        const worker = await this.#readyWorker();

        // Cancelled while the worker started: it is the one of the run after this.
        if (worker === undefined || this.#current !== current)
            return undefined;

        current.busy = true;

        const listening = new AbortController();

        try {
            return await new Promise((resolve, reject) => {

                worker.addEventListener('message', ({ data }) => {
                    try {
                        switch (data.type) {
                            case 'progress':     onProgress(data.text, data.fraction); break;
                            case 'report':       resolve(unpackReport(data, pool.documents)); break;
                            case 'unavailable':  resolve(undefined); break;
                            case 'failed':       reject(new Error(data.error)); break;
                        }
                    }
                    catch (e) {
                        reject(e);
                    }
                }, { signal: listening.signal });

                // The worker itself broke down, e.g. out of memory: the next run starts another one.
                worker.addEventListener('error', (event) => {
                    this.#dropWorker();
                    reject(new Error(event.message || 'The worker of the analysis broke down.'));
                }, { signal: listening.signal });

                worker.postMessage({ documents: packDocuments(pool), settings });

            });
        }
        finally {
            current.busy = false;
            listening.abort();
        }

    }

}
