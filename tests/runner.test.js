/*
 * The analysis as the page runs it (src/runner.js): in a worker, the very src/worker.js in a thread of Node, a new run
 * ending the one before, and in the page itself where there is no worker.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Worker as NodeWorker } from 'node:worker_threads';

import { DocumentPool } from '../src/documents.js';
import { AnalysisRunner, Superseded } from '../src/runner.js';
import { ROOT, readDemo, settingsOf, summaryOf } from './helpers.js';


/** A worker of the browser made of a thread of Node, with what src/worker.js and src/runner.js use of one. */
class BrowserWorker extends EventTarget {

    static script = `
        const { parentPort } = require('node:worker_threads');
        globalThis.self = {
            postMessage:       (data) => parentPort.postMessage(data),
            addEventListener:  (type, listener) => parentPort.on(type, (data) => listener({ data })),
        };
        import(${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'worker.js')).href)});
    `;

    constructor() {
        super();
        this.posted     = 0;
        this.terminated = false;
        this.thread     = new NodeWorker(BrowserWorker.script, { eval: true });
        this.thread.on('message', (data)  => this.dispatchEvent(Object.assign(new Event('message'), { data })));
        this.thread.on('error',   (error) => this.dispatchEvent(Object.assign(new Event('error'),   { message: error.message })));
    }

    postMessage(data) {
        this.posted++;
        this.thread.postMessage(data);
    }

    terminate() {
        this.terminated = true;
        return this.thread.terminate();
    }

}

/** A worker that does what a test says, without a thread. */
class ScriptedWorker extends EventTarget {
    constructor(onPost, first = Object.assign(new Event('message'), { data: { type: 'ready' } })) {
        super();
        this.onPost     = onPost;
        this.terminated = false;
        queueMicrotask(() => this.dispatchEvent(first));
    }
    answer(data)      { this.dispatchEvent(Object.assign(new Event('message'), { data })); }
    postMessage(data) { this.onPost?.(this, data); }
    terminate()       { this.terminated = true; }
}

function demo(id) {
    const { manifest, files } = readDemo(id);
    const pool = new DocumentPool();
    for (const [ name, text ] of files)
        pool.addText(name, text, 'demo');
    return { pool, settings: settingsOf(manifest) };
}

const EMPTY = { level: 'info', commits: 0, checkpoints: 0, errors: 0, warnings: 0, unchecked: 0 };


test('In a worker: the report of the demo, its progress, and the worker kept for the next run', async (t) => {

    const workers = [];
    const runner  = new AnalysisRunner(() => { workers.push(new BrowserWorker()); return workers.at(-1); });
    t.after(() => Promise.all(workers.map(worker => worker.terminate())));

    const { pool, settings } = demo('branches');
    const progress = [];
    const report   = await runner.run(pool, settings, (text, fraction) => progress.push([ text, fraction ]));
    const summary  = summaryOf(report);

    assert.equal(workers.length, 1);
    assert.equal(workers[0].posted, 1);
    assert.equal(progress[0][0], 'Reading the documents …');
    assert.deepEqual(progress.at(-1), [ 'Done.', 1 ]);

    assert.equal(summary.anchor, 'pinned');
    assert.equal(summary.verdict.errors, 0);
    assert.ok(summary.verdict.commits > 0);

    // The library's own objects work on this side as on the other.
    const { history, version } = report.head;
    assert.equal(history.versionOf(version.commit.id).commit.id, history.head.commit.id);

    const again = await runner.run(new DocumentPool(), {});
    assert.deepEqual(again.verdict, EMPTY);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, false);

});

test('A new run ends the one before, and its worker with it', async () => {

    const workers = [];
    const runner  = new AnalysisRunner(() => {
        // The first one never answers.
        workers.push(new ScriptedWorker(workers.length === 0 ? undefined : worker => worker.answer({ type: 'unavailable' })));
        return workers.at(-1);
    });

    const posted = new Promise(resolve => { setTimeout(resolve, 20); });
    const first  = assert.rejects(runner.run(new DocumentPool(), {}), Superseded);
    await posted;

    const report = await runner.run(new DocumentPool(), {});
    await first;

    assert.deepEqual(report.verdict, EMPTY);
    assert.deepEqual(workers.map(worker => worker.terminated), [ true, false ]);

});

test('Cancelled: the run is rejected, and what its worker still says is not heard', async () => {

    let worker;
    const heard  = [];
    const runner = new AnalysisRunner(() => worker = new ScriptedWorker());
    const run    = assert.rejects(runner.run(new DocumentPool(), {}, text => heard.push(text)), Superseded);

    await new Promise(resolve => { setTimeout(resolve, 20); });
    worker.answer({ type: 'progress', text: 'before', fraction: 0.1 });
    runner.cancel();
    worker.answer({ type: 'progress', text: 'after', fraction: 0.2 });
    await run;

    assert.deepEqual(heard, [ 'before' ]);
    assert.equal(worker.terminated, true);

});

test('Without a worker the page makes the report itself, and does not ask for one again', async () => {

    const failing = {
        'none':               () => undefined,
        'refused':            () => { throw new DOMException('of another origin', 'SecurityError'); },
        'one not running':    () => new ScriptedWorker(undefined, new Event('error')),
    };

    for (const [ name, create ] of Object.entries(failing)) {
        let asked = 0;
        const runner = new AnalysisRunner(() => { asked++; return create(); });
        for (let run = 0; run < 2; run++)
            assert.deepEqual((await runner.run(new DocumentPool(), {})).verdict, EMPTY, name);
        assert.equal(asked, 1, name);
    }

});

test('An analysis that fails says why, and a worker that breaks down is replaced for the next run', async () => {

    const answers = [
        worker => worker.answer({ type: 'failed', error: 'as the analysis says' }),
        worker => worker.dispatchEvent(Object.assign(new Event('error'), { message: 'out of memory' })),
        worker => worker.answer({ type: 'unavailable' }),
    ];
    let created  = 0;
    const runner = new AnalysisRunner(() => { created++; return new ScriptedWorker(worker => answers.shift()(worker)); });

    await assert.rejects(runner.run(new DocumentPool(), {}), /^Error: as the analysis says$/);
    assert.equal(created, 1);
    await assert.rejects(runner.run(new DocumentPool(), {}), /^Error: out of memory$/);
    assert.equal(created, 1);
    assert.deepEqual((await runner.run(new DocumentPool(), {})).verdict, EMPTY);
    assert.equal(created, 2);

});
