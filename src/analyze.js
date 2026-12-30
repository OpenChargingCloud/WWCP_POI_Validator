/*
 * The analysis: what WWCP_POI.TS says about the documents of the pool, from a trust anchor.
 *
 * Orchestrates history replay (history.js), app-facing proofs, sessions, transitions and archives (proofs.js), and
 * QI-Digital papers (qidigital.js). Every verdict is the library's; what these modules add is bookkeeping so that the page
 * can show who signed what and go on where it can without one failure hiding the rest.
 */

import { TrustAnchor, parseTrustedWitnesses, parseWitnessPublicationPolicy, sameETags } from '@open-charging-cloud/wwcp-poi';

import { analyzeHistory, operatorIdOf, ownerOfChange } from './history.js';
import { analyzeProofs } from './proofs.js';
import { analyzeQIDigital } from './qidigital.js';
import { whyNotChecked } from './documents.js';
import { message, yieldToBrowser } from './util.js';


/**
 * Analyzes the pool. `settings`: `trustAnchorText` (QR code text, URL or JSON of a trust anchor), `at` (when key statements,
 * attestations and prices must be valid; now when undefined), `witnesses` (trusted witnesses as JSON) and
 * `requiredWitnesses`; `trustedIdentityKeyIds`, the identity keys of the trust anchor the user trusts, all of them when
 * undefined, with which station proofs and charging sessions are checked as an app checks them; `publicationPolicy`, whose
 * receipts of a publication of prices count, as JSON. `onProgress(text, fraction)` is told how far it got.
 */
export async function analyze(pool, settings, onProgress = (_text, _fraction) => {}) {

    const at     = settings.at ?? Date.now();
    const issues = [];
    const issue  = (level, text, ref) => issues.push({ level, text, ref });

    const report = {
        at,
        anchor:                { kind: 'none' },
        witnesses:             [],
        requiredWitnesses:     settings.requiredWitnesses ?? 0,
        roamingNetworkId:      undefined,
        epochs:                [],
        versions:              new Map(),
        head:                  undefined,
        proofs:                [],
        evidence:              [],
        evTalerEvidence:       [],
        sessions:              [],
        transitions:           [],
        keyStatementChains:    [],
        journal:               undefined,
        trustedIdentityKeyIds: settings.trustedIdentityKeyIds,
        publicationPolicy:     undefined,
        commitProofs:          [],
        priceStatementProofs:  [],
        attestations:          [],
        archive:               undefined,
        qiDigital:             [],
        runtime:               [],
        looseCommits:          [],
        unchecked:             [],
        issues,
    };

    // The trusted witnesses: configured, never taken from the network.
    try {
        report.witnesses = settings.witnesses === undefined || settings.witnesses === null ? [] : parseTrustedWitnesses(settings.witnesses);
    }
    catch (e) {
        issue('error', `The trusted witnesses can not be read: ${message(e)}`);
    }

    // Whose receipts of a publication of prices count: configured as well, never taken from a session.
    try {
        report.publicationPolicy = settings.publicationPolicy === undefined || settings.publicationPolicy === null ? undefined : parseWitnessPublicationPolicy(settings.publicationPolicy);
    }
    catch (e) {
        issue('error', `The policy of the witnesses of price publications can not be read: ${message(e)}`);
    }

    // The trust anchor, as the user gave it.
    let anchor;

    if (settings.trustAnchorText !== undefined && settings.trustAnchorText.trim() !== '') {
        const text = settings.trustAnchorText.trim();
        try {
            anchor = text.startsWith('{') ? TrustAnchor.fromJSON(JSON.parse(text)) : TrustAnchor.parse(text);
            report.anchor = { kind: 'pinned', anchor, text };
        }
        catch (e) {
            report.anchor = { kind: 'invalid', text, error: message(e) };
            issue('error', `The trust anchor can not be read: ${message(e)}`);
        }
    }

    onProgress('Reading the documents …', 0.02);
    await yieldToBrowser();

    const historyContext = await analyzeHistory(pool, report, { anchor, at }, issue, onProgress);
    const notCheckable   = await analyzeProofs(pool, report, { ...historyContext, anchor, settings, at }, issue, onProgress);

    analyzeQIDigital(pool, report, at, issue);

    for (const result of report.qiDigital.filter(item => item.ok === undefined))
        notCheckable.set(result.document, 'there is no version of a roaming network to check it against');

    // What nothing above took: named in the verdict, which is one on the other documents only.
    for (const document of pool.documents) {
        const reason = whyNotChecked(document) ?? notCheckable.get(document);
        if (reason !== undefined) {
            report.unchecked.push({ document, reason });
            issue('warning', `'${document.name}' was not checked: ${/[.!?…]$/.test(reason) ? reason : reason + '.'}`, document);
        }
    }

    onProgress('Done.', 1);

    report.verdict = verdictOf(report);

    return report;

}

/**
 * The verdict of a report: what holds, in one line, and how good it is. `unchecked` counts the documents nothing was
 * checked of; each is one of the `warnings` as well, so that no verdict is 'ok' with one of them.
 */
function verdictOf(report) {

    const errors   = report.issues.filter(item => item.level === 'error').length;
    const warnings = report.issues.filter(item => item.level === 'warning').length;
    const commits  = report.epochs.reduce((sum, epoch) => sum + epoch.steps.filter(step => step.type === 'commit').length, 0);
    const cps      = report.epochs.reduce((sum, epoch) => sum + epoch.steps.filter(step => step.type === 'checkpoint').length, 0);

    if (report.head === undefined && report.proofs.length === 0 && report.evidence.length === 0 && report.evTalerEvidence.length === 0 && report.sessions.length === 0 && report.transitions.length === 0 && report.keyStatementChains.length === 0)
        return { level: errors > 0 ? 'error' : 'info', commits, checkpoints: cps, errors, warnings, unchecked: report.unchecked.length };

    return { level: errors > 0 ? 'error' : warnings > 0 ? 'warn' : 'ok', commits, checkpoints: cps, errors, warnings, unchecked: report.unchecked.length };

}

export { operatorIdOf, ownerOfChange, sameETags };
