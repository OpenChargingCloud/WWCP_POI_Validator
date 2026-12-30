/*
 * WWCP POI Validator
 *
 * One page, three ways in:
 *
 *   Trust anchor   the QR code text, URL or JSON of a roaming network: its servers are asked for the epochs, checkpoints,
 *                  snapshots, commits, archive, attestations and price statements, and all of it is checked from the
 *                  identity keys the trust anchor pins.
 *   Documents      files of any of these kinds, dropped onto the page.
 *   Demos          the recorded run of the WWCP_POI examples, and a generated test network of a federal state.
 *
 * Everything is verified by WWCP_POI.TS, locally in the browser.
 */

import { TrustAnchor }                                     from '@open-charging-cloud/wwcp-poi';

import { DocumentPool, trustAnchorTextOf }                 from './documents.js';
import { reportFilename, serializeReport }                 from './export.js';
import { AnalysisRunner, Superseded }                      from './runner.js';
import { DEMOS, loadDemo, loadDemoManifest, loadFiles, loadFromServers } from './sources.js';
import { $, button, clear, formatTime, h, plural, shortId } from './dom.js';
import { parseHashAnchor }                                 from './util.js';

import { renderOverview }   from './views/overview.js';
import { renderTrust }      from './views/trust.js';
import { renderHistory }    from './views/history.js';
import { renderNetwork }    from './views/network.js';
import { renderProofs }     from './views/proofs.js';
import { renderSessions }   from './views/sessions.js';
import { renderDocuments }  from './views/documents.js';


const VIEWS = {
    overview:   renderOverview,
    trust:      renderTrust,
    history:    renderHistory,
    network:    renderNetwork,
    proofs:     renderProofs,
    sessions:   renderSessions,
    documents:  renderDocuments,
};

const state = {
    pool:       new DocumentPool(),
    report:     undefined,
    manifest:   undefined,
    tab:        'primer',
    /** The identity keys of the trust anchor the user does not trust; every other one is trusted. */
    untrusted:  new Set(),
    /** What each view shows, kept while switching tabs. */
    selection: {
        historyStep:  undefined,   // { epoch, index }
        version:      undefined,   // 'epoch:revision'
        entity:       undefined,   // { type, id, path }
        trustVersion: undefined,
        document:     undefined,
    },
};


// The analysis runs in a worker of this very script (index.js); where the browser gives none, e.g. a page opened as a file,
// in the page. Match query strings and content-hashed filenames as well as the plain `validator.js`.
const scriptURL = (document.currentScript instanceof HTMLScriptElement ? document.currentScript.src : undefined)
                  ?? [ ...document.scripts ].find(script => /(?:^|\/)validator(?:\.[^/?#]+)?\.js(?:[?#]|$)/.test(script.src))?.src;
const runner    = new AnalysisRunner(() => scriptURL === undefined ? undefined : new Worker(scriptURL));

let serverAbort;
let cleanupView;

function teardownView() {
    cleanupView?.();
    cleanupView = undefined;
}


//  ------------------------------------------------------------------
//  Status and progress
//  ------------------------------------------------------------------

function setStatus(kind, text) {
    const status = $('status');
    status.className = `status ${kind}`;
    status.textContent = text;
}

function setProgress(fraction) {
    const bar = $('progressBar');
    $('progress').hidden = fraction === undefined || fraction >= 1;
    if (fraction !== undefined)
        bar.style.width = `${Math.round(Math.max(0.02, Math.min(1, fraction)) * 100)}%`;
}


//  ------------------------------------------------------------------
//  Settings
//  ------------------------------------------------------------------

function verificationTime() {
    const mode = $('atMode').value;
    if (mode === 'recorded' && state.manifest?.recordedAt)
        return Date.parse(state.manifest.recordedAt);
    if (mode === 'custom' && $('atCustom').value)
        return Date.parse($('atCustom').value + 'Z');
    return undefined;
}

function updateSettingsSummary() {
    const at        = verificationTime();
    const witnesses = (() => { try { return JSON.parse($('witnesses').value || '[]').length; } catch { return '?'; } })();
    const anchor    = trustAnchorOf($('trustAnchor').value);
    const trusted   = anchor === undefined ? '' : `, ${anchor.keys.filter(id => !state.untrusted.has(id)).length} of ${anchor.keys.length} identity keys trusted`;
    $('settingsSummary').textContent = `— as of ${at === undefined ? 'now' : formatTime(at)}, ${witnesses} trusted witness${witnesses === 1 ? '' : 'es'}, ${$('requiredWitnesses').value} required per checkpoint${trusted}`;
    const custom = $('atMode').value === 'custom';
    $('atCustom').hidden     = !custom;
    $('atCustomUnit').hidden = !custom;
    $('atMode').querySelector('option[value="recorded"]').disabled = !state.manifest?.recordedAt;
}

function readWitnesses() {
    const text = $('witnesses').value.trim();
    if (text === '')
        return [];
    return JSON.parse(text);
}

function readPublicationPolicy() {
    const text = $('publicationPolicy').value.trim();
    return text === '' ? undefined : JSON.parse(text);
}

/** The trust anchor of the given text, its QR code, URL or JSON; undefined where it is none. */
function trustAnchorOf(text) {
    try {
        const trimmed = text.trim();
        return trimmed === '' ? undefined : trimmed.startsWith('{') ? TrustAnchor.fromJSON(JSON.parse(trimmed)) : TrustAnchor.parse(trimmed);
    }
    catch {
        return undefined;
    }
}

/** The trust anchors a demo gives besides its own, e.g. one of the keys of a later epoch: the user picks one, the page never does. */
function renderDemoAnchors() {

    const container = clear($('demoAnchors'));
    const others    = state.manifest?.alternativeTrustAnchors ?? [];

    container.hidden = others.length === 0;
    if (others.length === 0)
        return;

    const current = $('trustAnchor').value.trim();
    container.append(h('span', 'hint', 'Trust anchors of this demo:'));
    for (const { label, text } of [ { label: 'its own', text: state.manifest.trustAnchor }, ...others ]) {
        const item = button(label, () => actions.useTrustAnchor(text), 'small');
        item.setAttribute('aria-pressed', String(text.trim() === current));
        container.append(item);
    }

}

/** The identity keys of the trust anchor, by holder, each with a box to trust it or not: the local decisions of an app. */
function renderTrustedKeys() {

    renderDemoAnchors();

    const container = clear($('trustedKeys'));
    const anchor    = trustAnchorOf($('trustAnchor').value);

    if (anchor === undefined) {
        container.append(h('span', 'hint', 'Give a trust anchor first.'));
        return;
    }

    anchor.holders.forEach((keys, index) => {
        const holder = h('div', 'holder', h('span', 'holder-name', `holder ${index + 1} of ${anchor.holders.length}`));
        for (const id of keys) {
            const box = h('input');
            box.type    = 'checkbox';
            box.checked = !state.untrusted.has(id);
            box.addEventListener('change', () => {
                if (box.checked)
                    state.untrusted.delete(id);
                else
                    state.untrusted.add(id);
                updateSettingsSummary();
            });
            holder.append(h('label', null, box, shortId(id, 16)));
        }
        container.append(holder);
    });

    container.append(h('span', 'hint', `a quorum of ${anchor.minConsensus} holders`));

}


//  ------------------------------------------------------------------
//  Running the analysis
//  ------------------------------------------------------------------

/** Ends the analysis under way, if there is one, and what the page shows of it. */
function cancelRun() {
    runner.cancel();
    setProgress(undefined);
    document.body.classList.remove('busy');
}

/** Checks the documents with the settings, instead of the analysis under way; false where another one took its place. */
async function run() {

    cancelRun();

    if (state.pool.size === 0 && $('trustAnchor').value.trim() === '') {
        setStatus('idle', 'Pick a demo, give a trust anchor, or drop documents.');
        return true;
    }

    let witnesses;
    let publicationPolicy;

    try {
        witnesses = readWitnesses();
    }
    catch (e) {
        setStatus('error', `The trusted witnesses are no JSON: ${e.message}`);
        return true;
    }

    try {
        publicationPolicy = readPublicationPolicy();
    }
    catch (e) {
        setStatus('error', `The policy of the witnesses of price publications is no JSON: ${e.message}`);
        return true;
    }

    const anchor = trustAnchorOf($('trustAnchor').value);

    const started = performance.now();

    document.body.classList.add('busy');
    setProgress(0.02);

    try {

        const report = await runner.run(state.pool, {
            trustAnchorText:    $('trustAnchor').value,
            at:                 verificationTime(),
            witnesses,
            requiredWitnesses:  Number($('requiredWitnesses').value) || 0,
            // Every key of the trust anchor, unless the user untrusted some: then only the others.
            trustedIdentityKeyIds: anchor !== undefined && anchor.keys.some(id => state.untrusted.has(id)) ? anchor.keys.filter(id => !state.untrusted.has(id)) : undefined,
            publicationPolicy,
        }, (text, fraction) => {
            setStatus('working', text);
            if (fraction !== undefined)
                setProgress(fraction);
        });

        state.report = report;
        state.selection.version = undefined;
        state.selection.trustVersion = undefined;

        const seconds = ((performance.now() - started) / 1000).toFixed(1);
        const verdict = report.verdict;
        const left    = verdict.unchecked === 0 ? '' : ` ${plural(verdict.unchecked, 'document')} not checked.`;
        const others  = verdict.warnings - verdict.unchecked;

        if (verdict.level === 'ok')
            setStatus('ok', `Verified in ${seconds} s: ${verdict.commits} commits, ${verdict.checkpoints} checkpoints, ${report.proofs.length} proofs — everything holds.`);
        else if (verdict.level === 'warn')
            setStatus('warn', `Checked in ${seconds} s: ${verdict.commits} commits, ${verdict.checkpoints} checkpoints${others > 0 ? ` — ${plural(others, 'warning')}` : ''}.${left}`);
        else if (verdict.level === 'error')
            setStatus('error', `Checked in ${seconds} s: ${verdict.errors} problem${verdict.errors === 1 ? '' : 's'} found — see the overview.${left}`);
        else
            setStatus('idle', `Read ${state.pool.size} documents: nothing to verify yet.${left}`);

        enableTabs(true);

        if (state.tab === 'primer')
            switchTab('overview');
        else
            render();

    }
    catch (e) {
        // What the page shows now is of the analysis that took its place, or of none.
        if (e instanceof Superseded)
            return false;
        console.error(e);
        setStatus('error', `The analysis failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    setProgress(undefined);
    document.body.classList.remove('busy');
    return true;

}


function reset() {
    serverAbort?.abort();
    serverAbort = undefined;
    cancelRun();
    teardownView();
    state.pool     = new DocumentPool();
    state.report   = undefined;
    state.manifest = undefined;
    state.selection = { historyStep: undefined, version: undefined, entity: undefined, trustVersion: undefined, document: undefined };
    enableTabs(false);
    switchTab('primer');
}


//  ------------------------------------------------------------------
//  Sources
//  ------------------------------------------------------------------

async function startDemo(manifest) {

    reset();
    state.manifest = manifest;

    $('trustAnchor').value          = manifest.trustAnchor ?? '';
    $('witnesses').value            = JSON.stringify(manifest.witnesses ?? [], null, 2);
    $('requiredWitnesses').value    = String(manifest.requiredWitnesses ?? 0);
    $('publicationPolicy').value    = manifest.publicationPolicy ? JSON.stringify(manifest.publicationPolicy, null, 2) : '';
    $('atMode').value               = manifest.recordedAt ? 'recorded' : 'now';
    state.untrusted.clear();
    renderTrustedKeys();
    updateSettingsSummary();

    setStatus('working', `Loading the demo ${manifest.title} …`);
    setProgress(0.02);

    // The user may have picked something else meanwhile: then these documents are of a pool no longer shown.
    const pool = state.pool;
    await loadDemo(manifest, pool, (text, fraction) => {
        if (state.pool === pool) {
            setStatus('working', text);
            setProgress(fraction);
        }
    });
    if (state.pool === pool)
        await run();

}

async function startServers() {

    const text = $('trustAnchor').value.trim();

    if (text === '') {
        setStatus('error', 'Give a trust anchor first: the text of its QR code, its URL or its JSON.');
        return;
    }

    reset();
    $('atMode').value = 'now';
    updateSettingsSummary();

    const pool       = state.pool;
    const stationIds = $('stationIds').value.split(/[\s,;]+/).map(id => id.trim()).filter(Boolean);
    const controller = serverAbort = new AbortController();

    try {
        setProgress(0.02);
        const { server } = await loadFromServers(text, pool, {
            stationIds,
            signal:     controller.signal,
            onProgress: (line) => { if (state.pool === pool) setStatus('working', line); },
        });
        if (controller.signal.aborted || state.pool !== pool)
            return;
        setStatus('working', `Loaded ${state.pool.size} documents from ${server} …`);
        await run();
    }
    catch (e) {
        if (controller.signal.aborted || state.pool !== pool)
            return;
        setProgress(undefined);
        setStatus('error', e instanceof Error ? e.message : String(e));
        if (state.pool.size > 0) {
            enableTabs(true);
            switchTab('documents');
        }
    }
    finally {
        if (serverAbort === controller)
            serverAbort = undefined;
    }

}

async function addFiles(files) {

    if (files.length === 0)
        return;

    const pool  = state.pool;
    const added = await loadFiles(files, pool);
    if (state.pool !== pool)
        return;

    // A trust anchor, a list of witnesses or a policy of witnesses among them is configuration: it goes where the user would
    // have put it.
    for (const document of added) {
        const anchorText = trustAnchorTextOf(document);
        if (anchorText !== undefined) {
            $('trustAnchor').value = anchorText;
            state.untrusted.clear();
        }
        else if (document.type === 'witnesses')
            $('witnesses').value = JSON.stringify(document.json, null, 2);
        else if (document.type === 'publicationPolicy')
            $('publicationPolicy').value = document.text.trim();
    }

    renderTrustedKeys();
    updateSettingsSummary();
    await run();

}


//  ------------------------------------------------------------------
//  Tabs and views
//  ------------------------------------------------------------------

function enableTabs(enabled) {
    for (const tab of $('tabs').querySelectorAll('button'))
        if (tab.dataset.tab !== 'primer')
            tab.disabled = !enabled;
}

function switchTab(name) {
    state.tab = name;
    for (const tab of $('tabs').querySelectorAll('button')) {
        const active = tab.dataset.tab === name;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
    }
    $('primer').hidden = name !== 'primer';
    $('view').hidden   = name === 'primer';
    if (name === 'primer')
        teardownView();
    else
        $('view').setAttribute('aria-labelledby', `tab-${name}`);
    render();
    // A new view starts at its top, below the tabs, wherever the one before was scrolled to.
    const top = $('tabs').getBoundingClientRect().top + window.scrollY;
    if (window.scrollY > top)
        window.scrollTo({ top });
}

function render() {
    if (state.tab === 'primer' || state.report === undefined)
        return;
    teardownView();
    const container = clear($('view'));
    cleanupView = VIEWS[state.tab]?.(container, state, actions);
}

/** What the views may ask for: another tab, a step of the history, a version or an entity of the network. */
const actions = {
    switchTab,
    render,
    showStep(epoch, index) {
        state.selection.historyStep = { epoch, index };
        switchTab('history');
    },
    showVersion(epoch, revision, key) {
        state.selection.version = key ?? `${epoch}:${revision}`;
        switchTab('network');
    },
    showEntity(epoch, revision, entity) {
        state.selection.version = `${epoch}:${revision}`;
        state.selection.entity  = entity;
        switchTab('network');
    },
    showDocument(document) {
        state.selection.document = document.id;
        switchTab('documents');
    },
    async lookupStations(ids) {
        $('stationIds').value = ids.join(', ');
        await startServers();
    },
    async replaceDocument(document, text) {
        state.pool.replaceText(document, text);
        if (await run())
            switchTab('overview');
    },
    async revertDocument(document) {
        state.pool.revertText(document);
        await run();
    },
    /** Takes the trust anchor a charging session brings into the settings: the user decides to, it never does by itself. */
    async useTrustAnchor(text) {
        $('trustAnchor').value = text;
        state.untrusted.clear();
        renderTrustedKeys();
        updateSettingsSummary();
        await run();
    },
    /** Downloads a concise JSON summary of the current verification report; everything stays local in the browser. */
    exportReport() {
        if (state.report === undefined)
            return;
        const summary = serializeReport(state.report, { appVersion: __APP_VERSION__, poiVersion: __POI_VERSION__ });
        const blob    = new Blob([ JSON.stringify(summary, null, 2) + '\n' ], { type: 'application/json' });
        const url     = URL.createObjectURL(blob);
        const link    = h('a');
        link.href     = url;
        link.download = reportFilename(state.report);
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
};


//  ------------------------------------------------------------------
//  Wiring
//  ------------------------------------------------------------------

async function init() {

    $('appVersion').textContent = __APP_VERSION__;
    $('poiVersion').textContent = __POI_VERSION__;

    /** @type {HTMLButtonElement[]} */
    const tabButtons = [ ...$('tabs').querySelectorAll('button') ];
    for (const tab of tabButtons)
        tab.addEventListener('click', () => { if (!tab.disabled) switchTab(tab.dataset.tab); });

    $('tabs').addEventListener('keydown', (event) => {
        const enabled = tabButtons.filter(tab => !tab.disabled);
        const index   = enabled.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
        if (index < 0)
            return;
        const next = event.key === 'ArrowRight' ? enabled[(index + 1) % enabled.length]
                   : event.key === 'ArrowLeft'  ? enabled[(index - 1 + enabled.length) % enabled.length]
                   : event.key === 'Home'       ? enabled[0]
                   : event.key === 'End'        ? enabled.at(-1)
                   :                              undefined;
        if (next === undefined)
            return;
        event.preventDefault();
        next.focus();
        switchTab(next.dataset.tab);
    });

    $('loadServers').addEventListener('click', startServers);
    $('verifyButton').addEventListener('click', run);
    $('clearButton').addEventListener('click', () => {
        reset();
        $('trustAnchor').value = '';
        $('witnesses').value = '';
        $('requiredWitnesses').value = '0';
        $('publicationPolicy').value = '';
        $('atMode').value = 'now';
        state.untrusted.clear();
        renderTrustedKeys();
        updateSettingsSummary();
        setStatus('idle', 'Pick a demo, give a trust anchor, or drop documents.');
    });

    for (const id of [ 'atMode', 'atCustom', 'requiredWitnesses', 'witnesses' ])
        $(id).addEventListener('change', updateSettingsSummary);

    $('trustAnchor').addEventListener('input', () => { renderTrustedKeys(); updateSettingsSummary(); });

    const fileInput = $('fileInput');
    fileInput.addEventListener('change', async () => {
        await addFiles([ ...(fileInput.files ?? []) ]);
        fileInput.value = '';
    });

    const dropZone = $('dropZone');

    for (const name of [ 'dragenter', 'dragover' ])
        document.addEventListener(name, (event) => { event.preventDefault(); dropZone.classList.add('dragging'); });

    for (const name of [ 'dragleave', 'drop' ])
        document.addEventListener(name, (event) => { event.preventDefault(); if (name === 'drop' || /** @type {DragEvent} */ (event).relatedTarget === null) dropZone.classList.remove('dragging'); });

    document.addEventListener('drop', (event) => addFiles([ ...(event.dataTransfer?.files ?? []) ]));

    renderTrustedKeys();
    updateSettingsSummary();

    // The demos the page ships with.
    const container = $('demoButtons');

    for (const demo of DEMOS) {
        const manifest = await loadDemoManifest(demo);
        if (manifest === undefined)
            continue;
        const item = button(manifest.title, () => startDemo(manifest), 'demo');
        item.title = manifest.description;
        container.append(item);
    }

    if (container.childElementCount === 0)
        container.append(h('span', 'hint', 'none shipped with this build'));

    // ?demo=qa starts a demo right away, e.g. for a link in a README.
    const requested = new URLSearchParams(location.search).get('demo');
    if (requested) {
        const demo = DEMOS.find(item => item.id === requested);
        const manifest = demo ? await loadDemoManifest(demo) : undefined;
        if (manifest)
            await startDemo(manifest);
        return;
    }

    // #anchor=... pre-fills a trust anchor from the URL fragment without sending any network request until the user asks.
    const applyHashAnchor = () => {
        const hashAnchor = parseHashAnchor(location.hash);
        if (hashAnchor === undefined)
            return;
        $('trustAnchor').value = hashAnchor;
        state.untrusted.clear();
        renderTrustedKeys();
        updateSettingsSummary();
        if (trustAnchorOf(hashAnchor) !== undefined)
            setStatus('idle', 'Trust anchor loaded from link — press "Load from its servers" or drop documents to verify.');
        else
            setStatus('error', 'The trust anchor in the link can not be read.');
    };

    applyHashAnchor();
    window.addEventListener('hashchange', applyHashAnchor);

}

init();
