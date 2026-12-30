/*
 * Plain-JSON audit export of a verification report: strips circular references, library class instances and raw document
 * bodies so a user can save or share a concise, machine-readable summary locally without anything leaving the browser.
 */

import { etagToText } from '@open-charging-cloud/wwcp-poi';


const iso = (millis) => millis === undefined || Number.isNaN(millis) ? undefined : new Date(millis).toISOString();

/** A concise, JSON-serializable summary of a verification report. */
export function serializeReport(report, { appVersion = undefined, poiVersion = undefined, exportedAt = Date.now() } = {}) {

    const anchor = report.anchor.kind === 'pinned'
                       ? { kind: 'pinned', id: report.anchor.anchor.id, keys: report.anchor.anchor.keys, minConsensus: report.anchor.anchor.minConsensus, urls: report.anchor.anchor.urls }
                       : report.anchor.kind === 'invalid'
                           ? { kind: 'invalid', error: report.anchor.error }
                           : { kind: 'none' };

    return {
        validator: {
            ...(appVersion !== undefined ? { version: appVersion } : {}),
            ...(poiVersion !== undefined ? { poiVersion } : {}),
            exportedAt: iso(exportedAt),
        },
        checkedAt:        iso(report.at),
        roamingNetworkId: report.roamingNetworkId,
        verdict:          { ...report.verdict },
        anchor,
        ...(report.lateAnchor !== undefined ? { lateAnchor: report.lateAnchor } : {}),
        head: report.head === undefined ? undefined : {
            epoch:    report.head.epoch,
            revision: report.head.version.commit.revision,
            commitId: report.head.version.commit.id,
            eTags:    report.head.version.commit.eTags.map(etagToText),
        },
        epochs: report.epochs.map(epoch => ({
            number:      epoch.number,
            status:      epoch.status,
            profiles:    epoch.profiles?.toJSON(),
            commits:     epoch.steps.filter(step => step.type === 'commit').length,
            checkpoints: epoch.steps.filter(step => step.type === 'checkpoint').length,
            notTaken:    epoch.notTaken.length,
            tips:        (epoch.tips ?? []).map(tip => ({
                commitId:               tip.commit.id,
                revision:               tip.revision,
                head:                   tip.head,
                quorumAnchoredRevision: tip.quorumAnchoredRevision,
            })),
        })),
        proofs: report.proofs.map(item => ({
            document:  item.document.name,
            ok:        item.ok,
            basis:     item.basis,
            stationId: item.station ? String(item.station.chargingStation['@id']) : undefined,
            revision:  item.station?.revision,
            commitId:  item.station?.commitId,
            error:     item.error,
        })),
        evidence: report.evidence.map(item => ({
            document:   item.document.name,
            ok:         item.ok,
            evseId:     item.evidence?.evseId,
            sameAnchor: item.sameAnchor,
            error:      item.error,
        })),
        evTalerEvidence: report.evTalerEvidence.map(item => ({
            document:       item.document.name,
            ok:             item.ok,
            evseId:         item.evseId,
            sessionStarted: item.sessionStarted,
            failedAt:       item.failedAt,
            error:          item.error,
            steps:          item.steps.map(step => ({ orderId: step.orderId, ok: step.ok, error: step.error })),
        })),
        sessions: report.sessions.map(item => ({
            document:  item.document.name,
            ok:        item.ok,
            evseId:    item.evseId,
            authority: item.authority,
            error:     item.error,
            meterKey:  item.meterKey === undefined ? undefined : (item.meterKey.error ? { error: item.meterKey.error } : { association: item.meterKey.binding.evidence.association }),
            historical: item.historical === undefined ? undefined : (item.historical.error ? { error: item.historical.error } : { versions: item.historical.verification.versions.map(v => v.publication) }),
            prices:    item.prices === undefined ? undefined : (item.prices.error ? { error: item.prices.error } : {
                applicability:          item.prices.verification.applicability,
                publicationBeforeStart: item.prices.verification.publicationBeforeStart,
                customerConsent:        item.prices.verification.customerConsent,
                refused:                item.prices.refused,
            }),
        })),
        transitions: report.transitions.map(item => ({
            document: item.document.name,
            ok:       item.ok,
            sequence: item.transition?.sequence,
            error:    item.error,
        })),
        keyStatementChains: report.keyStatementChains.map(item => ({
            document: item.document.name,
            ok:       item.ok,
            head:     item.head,
            count:    item.statements.length,
            error:    item.error,
        })),
        commitProofs: report.commitProofs.map(item => ({
            document:     item.document.name,
            ok:           item.ok,
            checkpointId: item.proof?.checkpointId,
            error:        item.error,
        })),
        priceStatementProofs: report.priceStatementProofs.map(item => ({
            document:     item.document.name,
            ok:           item.ok,
            checkpointId: item.proof?.checkpointId,
            error:        item.error,
        })),
        attestations: report.attestations.map(item => ({
            document:  item.document.name,
            ok:        item.ok,
            unchecked: item.unchecked,
            validNow:  item.validNow,
            holder:    item.holder,
            revision:  item.attestation?.revision,
            error:     item.error,
        })),
        qiDigital: report.qiDigital.map(item => ({
            document: item.document.name,
            kind:     item.kind,
            id:       item.doc?.id,
            ok:       item.ok,
            error:    item.error,
        })),
        archive: report.archive === undefined ? undefined : {
            ok:       report.archive.ok,
            lineOk:   report.archive.lineOk,
            error:    report.archive.error,
            segments: report.archive.segments.map(segment => ({
                number:       segment.info.number,
                fromRevision: segment.info.fromRevision,
                toRevision:   segment.info.toRevision,
                size:         segment.info.size,
                ok:           segment.ok,
                missingCount: segment.missing.length,
            })),
        },
        unchecked: report.unchecked.map(({ document, reason }) => ({ document: document.name, reason })),
        issues:    report.issues.map(({ level, text, ref }) => ({ level, text, ...(ref ? { document: ref.name } : {}) })),
    };

}

/** A filesystem-safe filename for a serialized report download. */
export function reportFilename(report) {
    const network = String(report.roamingNetworkId ?? 'network').replace(/[^A-Za-z0-9._-]+/g, '_');
    const stamp   = new Date(report.at).toISOString().replace(/[:.]/g, '-');
    return `wwcp-poi-report-${network}-${stamp}.json`;
}
