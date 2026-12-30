/*
 * What an app checks beside or without a history: station proofs and their price statements, session evidence, EV Taler
 * sessions, Chargy charging sessions, trust transitions, key statement chains, observed version journals, proofs of commits
 * and price statements in checkpoints, attestations, archives and runtime status.
 */

import {
    TrustAnchor, OperatorTrust, POIPublicKey, Attestation, CheckpointProof, PriceStatementProof, RuntimeStatus,
    verifyChargingStation, verifyPriceStatements, verifyEvidence, parseEvidence,
    parseArchiveSegmentInfo, verifySegmentLine, etagToText, toHex, get, isArray, isObject,
    evTalerMerchantOf, evTalerTariffOf, evTalerExchangesAt,
    RoamingNetworkOperator, TrustContext, verifyChargingDocumentKeys,
} from '@open-charging-cloud/wwcp-poi';

import { keysByHolder, operatorIdOf, trustOnFirstUse } from './history.js';
import { analyzeSessions } from './sessions.js';
import { analyzeTransitions } from './transitions.js';
import { analyzeKeyStatements } from './keyStatements.js';
import { webPaymentPageOf } from './payments.js';
import { authenticationModesOf, secureDynamicQRCodeOf } from './authentication.js';
import { analyzeEVTalerEvidence } from './evTaler.js';
import { observeVersions } from './journal.js';
import { message, plural, sameAnchor, yieldToBrowser } from './util.js';


/**
 * Every price statement the documents give that no checkpoint names (those are checked with their checkpoint), against
 * the signing keys its operator states (12.2): the key it names, in the latest version held that states it. Where that
 * key does not verify it, the statement is refused: changed after it was signed, or never signed with that key. A key no
 * version held states leaves it unchecked; it does not count, for an app as here.
 */
function checkPriceStatements(report, priceLists, issue) {

    const versions = [ ...report.versions.values() ].sort((left, right) => right.epoch - left.epoch || Number(left.offHead) - Number(right.offHead) || right.revision - left.revision);
    const keysOf   = new Map();
    const checked  = new Set(priceLists.filter(list => list.checkpointId !== undefined).flatMap(list => list.statements.map(statement => statement.digestHex())));

    const signingKeys = (version, operatorId) => {
        const id = `${version.key}:${operatorId}`;
        if (!keysOf.has(id)) {
            try {
                keysOf.set(id, POIPublicKey.parseAll(get(version.network.chargingStationOperator(operatorId) ?? {}, 'signingKeys'), 'signing keys'));
            }
            catch {
                keysOf.set(id, []);
            }
        }
        return keysOf.get(id);
    };

    for (const list of priceLists.filter(list => list.checkpointId === undefined))
        for (const statement of list.statements) {

            if (checked.has(statement.digestHex()))
                continue;
            checked.add(statement.digestHex());

            for (const version of versions) {
                const operatorId = operatorIdOf(version.network.content, statement.entityId) ?? statement.signer;
                const keys       = signingKeys(version, operatorId);
                if (!keys.some(key => key.id === statement.keyId))
                    continue;
                try {
                    statement.verify(report.roamingNetworkId, operatorId, keys);
                }
                catch (e) {
                    issue('error', `The price statement ${statement.sequence} of the ${statement.entityType} '${statement.entityId}' in '${list.document.name}' is refused: ${message(e)}`, list.document);
                }
                break;
            }

        }

}


/**
 * Verifies all app-facing documents in the pool and populates the corresponding sections of `report`. Returns a map of
 * documents that could not be checked despite being of a supported type (e.g. attestations of untaken commits).
 */
export async function analyzeProofs(pool, report, { anchor, trust, unanchored, settings, snapshots, priceLists, takenCommits, at }, issue, onProgress) {

    checkPriceStatements(report, priceLists, issue);

    onProgress('Checking proofs and price statements …', 0.85);
    await yieldToBrowser();

    // The trust anchor of the identity keys the history followed (8.6, Succession), for proofs of a later epoch: only of a
    // history anchored in the trust anchor, never of one taken with the keys it states itself.
    let followedAnchor;
    if (anchor !== undefined && trust !== undefined && report.anchor.kind === 'pinned' && unanchored === undefined) {
        try {
            const statement = trust.keyStatement;
            const ids       = statement.identityKeys.map(key => key.id);
            if (ids.some(id => !anchor.keys.includes(id)))
                followedAnchor = TrustAnchor.create(anchor.id, anchor.urls, keysByHolder(statement.identityKeys), Math.max(anchor.minConsensus, statement.minConsensus), anchor.name, anchor.description);
        }
        catch {
            followedAnchor = undefined;
        }
    }
    report.followedAnchor = followedAnchor;

    /** The trust in the operator of a version: from the trust anchor, or from the identity keys the history followed it to. */
    const trustInVersion = (network) => {
        try {
            return OperatorTrust.of(anchor ?? trustOnFirstUse(network), network, at);
        }
        catch (e) {
            if (followedAnchor === undefined)
                throw e;
            return OperatorTrust.of(followedAnchor, network, at);
        }
    };

    const proofAnchor = anchor ?? (report.head ? trustOnFirstUse(report.head.version.network) : undefined);

    // Whether the user trusts only some of the identity keys of the trust anchor: then proofs are checked as an app checks
    // them, with a trust context of those keys (WWCP_POI.TS 0.1.1), not with every key the trust anchor pins.
    const restricted = anchor !== undefined && settings.trustedIdentityKeyIds !== undefined;

    /** The key statement a proof gives, against the given identity keys of the given trust anchor: a trust evaluation. */
    const evaluateProof = (json, trustAnchor, trustedIdentityKeyIds, time = at) => {
        const network  = get(json, 'roamingNetwork');
        const netObj   = isObject(network) ? network : {};
        const operator = RoamingNetworkOperator.parse(get(netObj, 'operator'), String(get(netObj, '@id')));
        if (operator.keyStatement === undefined)
            throw new Error('Its roaming network operator gives no key statement.');
        return TrustContext.evaluate(trustAnchor, operator.keyStatement, { trustedIdentityKeyIds, otherIdentityKeys: operator.identityKeys, at: time });
    };

    // Trust transitions, from the trust anchor of the settings; the operators they may start from are those the documents
    // give, found by the digest of their key statement.
    const objOf = (value) => isObject(value) ? value : {};
    const givenOperators = [
        ...pool.ofType('stationProof').map(document => get(objOf(get(document.json, 'roamingNetwork')), 'operator')),
        ...pool.ofType('chargingSession').map(document => get(objOf(get(objOf(get(document.json, 'poiEvidence')), 'bootstrap')), 'keyStatement')),
        ...[ ...report.versions.values() ].map(version => version.network.operator?.json),
    ].filter(isObject);

    report.transitions = analyzeTransitions(pool.ofType('trustTransition'), { anchor, trustedIdentityKeyIds: settings.trustedIdentityKeyIds, at, operators: givenOperators }, issue);

    const verifiedTransitions = report.transitions.filter(item => item.verified !== undefined);

    // The key statements of the operator one after the other, as a server gives them: from the trust anchor of the
    // settings and the keys trusted there to the keys of today (8.6), without the history.
    report.keyStatementChains = analyzeKeyStatements(pool.ofType('keyStatements', 'keyStatement'),
                                                     { anchor, trustedIdentityKeyIds: settings.trustedIdentityKeyIds, at, versions: [ ...report.versions.values() ], head: report.head?.version }, issue);

    for (const document of pool.ofType('stationProof')) {

        const result = { document, ok: false };
        report.proofs.push(result);

        const attempt = (trustAnchor) => verifyChargingStation(trustAnchor, document.json, { at });

        // With the trust context of a verified transition, which carries its own time: the first of them it verifies with.
        const viaTransition = (transitions) => {
            for (const transition of transitions) {
                try {
                    result.station    = verifyChargingStation(transition.verified.context, document.json);
                    result.basis      = 'transition';
                    result.transition = transition;
                    result.evaluation = undefined;
                    return true;
                }
                catch {
                    continue;
                }
            }
            return false;
        };

        // The proof of the start of an epoch a verified transition opens: with that transition, whose epoch it is.
        const opening = verifiedTransitions.filter(item => item.verified.first?.commitId === String(get(document.json, 'commitId')));

        /** With a trust context of the keys trusted, or with the trust anchor, or the identity keys the history followed. */
        const viaAnchor = () => {
            if (proofAnchor === undefined)
                throw new Error('There is no trust anchor to check it against.');
            if (restricted) {
                result.evaluation = evaluateProof(document.json, anchor, settings.trustedIdentityKeyIds);
                if (result.evaluation.context === undefined)
                    throw new Error(`The identity keys trusted here give no trust context for its key statement: ${(result.evaluation.verificationError ?? 'signatures, signers, quorum or validity do not hold.').replace(/[^.!?]$/, '$&.')}`);
                result.station = attempt(result.evaluation.context);
                result.basis   = 'context';
                return;
            }
            try {
                result.station = attempt(proofAnchor);
                result.basis   = anchor !== undefined ? 'pinned' : 'tofu';
            }
            catch (e) {
                if (followedAnchor === undefined)
                    throw e;
                result.pinnedError = message(e);
                result.station     = attempt(followedAnchor);
                result.basis       = 'followed';
            }
            // As an app would see it: every key of the trust anchor the proof verified with, trusted.
            try {
                const basis = result.basis === 'followed' ? followedAnchor : proofAnchor;
                result.evaluation = evaluateProof(document.json, basis, basis.keys);
            }
            catch {
                result.evaluation = undefined;
            }
        };

        try {
            if (!(opening.length > 0 && viaTransition(opening))) {
                try {
                    viaAnchor();
                }
                catch (e) {
                    // Of a later policy or epoch: with the trust context of a verified transition to it.
                    if (!viaTransition(verifiedTransitions))
                        throw e;
                    result.pinnedError = message(e);
                }
            }
            result.ok = true;
        }
        catch (e) {
            result.error = message(e);
            issue('error', `The proof '${document.name}' does not verify: ${message(e)}`, document);
        }

        // The epoch of its version: as the history or the transition it verified with gives it, else the first.
        if (result.station !== undefined)
            result.epochNumber = [ ...report.versions.values() ].find(version => version.commit.id === result.station.commitId)?.epoch
                                     ?? result.transition?.verified.epoch.number ?? 1;

        // The keys of the operator that may sign charging documents for its EVSEs, e.g. the transparency records of a
        // session (usage chargeTransparencyRecords, or a key restricted to no usage).
        const documentContext = result.evaluation?.context ?? result.transition?.verified.context;
        if (result.station !== undefined && documentContext !== undefined && result.station.evses.length > 0) {
            try {
                result.documentKeys = verifyChargingDocumentKeys(documentContext, document.json,
                                                                 { evseId: String(result.station.evses[0]['@id']), operatorId: String(result.station.operator['@id']), at: documentContext.evaluatedAt });
            }
            catch (e) {
                result.documentKeysError = message(e);
            }
        }

        // The price statements of its station, its pool and its EVSEs, wherever they came from: each checked against the
        // signing keys of the operator the proof gives (12.4), the current one of each entity of those that verify.
        if (result.station !== undefined) {

            const station    = result.station;
            const ids        = new Set([ String(station.chargingPool['@id']), String(station.chargingStation['@id']), ...station.evses.map(evse => String(evse['@id'])) ]);
            const statements = [];
            const seen       = new Set();

            for (const list of priceLists)
                for (const statement of list.statements)
                    if (ids.has(statement.entityId) && !seen.has(statement.digestHex())) {
                        seen.add(statement.digestHex());
                        statements.push(statement);
                    }

            result.statements = statements.map(statement => {
                try {
                    const key = statement.verify(station.roamingNetwork.id, String(station.operator['@id']), station.operatorSigningKeys);
                    return { statement, ok: true, keyId: key.id };
                }
                catch (e) {
                    // Signed with a key of the operator as the proof gives it, and still not verified: refused. Signed with
                    // another key, as one the operator replaced since: it does not count.
                    return { statement, ok: false, refused: station.operatorSigningKeys.some(key => key.id === statement.keyId), error: message(e) };
                }
            });

            const valid = result.statements.filter(item => item.ok).map(item => item.statement.json);

            if (valid.length > 0) {
                try {
                    result.prices = verifyPriceStatements(station, valid, { at });
                }
                catch (e) {
                    result.pricesError = message(e);
                }
            }

            // How its EVSEs are paid for with EV Taler, as the proof gives the merchant of its operator (EVTaler.md 4.1 to
            // 4.3): the EV Taler tariff of each, and the exchanges in its currency; none where its pool does not name it.
            const merchantJSON = get(station.operator, 'evTaler');
            if (merchantJSON !== undefined) {
                const merchant = evTalerMerchantOf(merchantJSON);
                result.evTaler = {
                    merchant: typeof merchant === 'string' ? undefined : merchant,
                    evses:    station.evses.map(evse => String(evse['@id'])).map(evseId => ({ evseId, tariff: evTalerTariffOf(station, evseId), exchanges: evTalerExchangesAt(station, evseId) })),
                };
            }

            // Where a driver pays ad hoc at it: its own web payment page, else that of its pool, else the operator's.
            result.webPaymentPage = webPaymentPageOf(station);

            // How a driver authenticates at it, as its pool says it, and over which channels it gives the URL of its
            // secure dynamic QR code, whose one-time password every EV Taler session names.
            result.authenticationModes = authenticationModesOf(station.chargingPool);
            result.secureDynamicQRCode = secureDynamicQRCodeOf(station.chargingPool);

        }

    }

    for (const document of pool.ofType('evidence')) {
        const result = { document };
        report.evidence.push(result);
        try {
            const evidence = parseEvidence(document.json);
            result.evidence = evidence;
            // The evidence names the trust anchor the app pinned: the same identity keys, holders and quorum as the one given here, or others.
            if (anchor !== undefined)
                result.sameAnchor = sameAnchor(TrustAnchor.parse(evidence.trustAnchor), anchor);
            result.verified = verifyEvidence(evidence, { witnesses: report.witnesses, requiredWitnesses: report.requiredWitnesses });
            result.ok = true;
        }
        catch (e) {
            result.ok    = false;
            result.error = message(e);
            issue('error', `The evidence '${document.name}' does not verify: ${message(e)}`, document);
        }
    }

    // Sessions paid with EV Taler, as the app that kept the file checks them: the station at the time the session began,
    // with the keys trusted here, the trust anchor, or the identity keys the history followed it to.
    report.evTalerEvidence = analyzeEVTalerEvidence(pool.ofType('evTalerEvidence'), {
        verifyStation: (json, options) => {
            if (proofAnchor === undefined)
                throw new Error('There is no trust anchor to check it against.');
            if (restricted) {
                const evaluation = evaluateProof(json, anchor, settings.trustedIdentityKeyIds, options.at);
                if (evaluation.context === undefined)
                    throw new Error(`The identity keys trusted here give no trust context for its key statement: ${(evaluation.verificationError ?? 'signatures, signers, quorum or validity do not hold.').replace(/[^.!?]$/, '$&.')}`);
                return { station: verifyChargingStation(evaluation.context, json, options), basis: 'context' };
            }
            try {
                return { station: verifyChargingStation(proofAnchor, json, options), basis: anchor !== undefined ? 'pinned' : 'tofu' };
            }
            catch (e) {
                if (followedAnchor === undefined)
                    throw e;
                return { station: verifyChargingStation(followedAnchor, json, options), basis: 'followed' };
            }
        },
    }, issue);

    // Charging sessions, as an app checks them: with the trust anchor of the settings and the keys trusted there.
    report.sessions = analyzeSessions(pool.ofType('chargingSession'), {
        anchor, at, trustedIdentityKeyIds: settings.trustedIdentityKeyIds,
        witnesses: report.witnesses, requiredWitnesses: report.requiredWitnesses, publicationPolicy: report.publicationPolicy,
    }, issue);

    // What an app that observed the proofs and transitions in their order keeps: the versions, and what it refuses.
    if (report.proofs.some(item => item.ok) || verifiedTransitions.length > 0)
        report.journal = observeVersions(report, new Map(pool.documents.map((document, index) => [ document, index ])), at);

    const checkpointById = (id) => {
        for (const epoch of report.epochs) {
            const step = epoch.steps.find(item => item.type === 'checkpoint' && item.checkpoint.id === id);
            if (step !== undefined)
                return step;
        }
        return undefined;
    };

    for (const document of pool.ofType('commitProof')) {
        const result = { document };
        report.commitProofs.push(result);
        try {
            const proof = CheckpointProof.parse(document.json);
            result.proof = proof;
            const step   = checkpointById(proof.checkpointId);
            if (step === undefined)
                throw new Error(`Its checkpoint '${proof.checkpointId}' is not one the history took.`);
            proof.verify(step.checkpoint);
            result.checkpointStep = step;
            result.ok = step.ok !== false;
            if (!result.ok)
                result.error = 'Its checkpoint does not carry the signatures required.';
        }
        catch (e) {
            result.ok    = false;
            result.error = message(e);
            issue('error', `The proof of a commit '${document.name}' does not verify: ${message(e)}`, document);
        }
    }

    for (const document of pool.ofType('priceStatementProof')) {
        const result = { document };
        report.priceStatementProofs.push(result);
        try {
            const proof = PriceStatementProof.parse(document.json);
            result.proof = proof;
            const step   = checkpointById(proof.checkpointId);
            if (step === undefined)
                throw new Error(`Its checkpoint '${proof.checkpointId}' is not one the history took.`);
            proof.verify(step.checkpoint);
            result.checkpointStep = step;
            result.ok = step.ok !== false;
            if (!result.ok)
                result.error = 'Its checkpoint does not carry the signatures required.';
        }
        catch (e) {
            result.ok    = false;
            result.error = message(e);
            issue('error', `The proof of a price statement '${document.name}' does not verify: ${message(e)}`, document);
        }
    }

    // Why nothing of a document could be checked, though the analysis takes documents of its kind.
    const notCheckable = new Map();

    // Attestations (8.5). One that does not hold is an error. One nothing here can tell of, as of a commit the history did
    // not take, is neither: its `ok` stays undefined, and it is a warning.
    for (const document of pool.ofType('attestations', 'attestation')) {
        const list    = document.type === 'attestation' ? [ document.json ] : isArray(document.json) ? document.json : get(document.json, 'attestations');
        const results = [];
        for (const json of list) {
            const result = { document };
            results.push(result);
            report.attestations.push(result);
            try {
                const attestation = Attestation.parse(json);
                result.attestation = attestation;
                if (attestation.role !== 'roamingNetworkOperator' || attestation.subject !== undefined) {
                    result.unchecked = attestation.subject !== undefined
                                           ? `it attests the ${attestation.subject['entityType']} '${attestation.subject['entityId']}' only, not the version, and the validator checks attestations of versions`
                                           : `it is one in the role '${attestation.role}', and the validator checks those of the roaming network operator`;
                    continue;
                }
                const version = [ ...report.versions.values() ].find(item => item.commit.id === attestation.commitId);
                result.version = version;
                if (version === undefined) {
                    result.unchecked = `it attests the commit '${attestation.commitId.slice(0, 12)}…' of revision ${attestation.revision}, which the history did not take`;
                    continue;
                }
                let versionTrust;
                try {
                    versionTrust = trustInVersion(version.network);
                }
                catch (e) {
                    result.unchecked = `the roaming network operator of its version is not trusted: ${message(e)}`;
                    continue;
                }
                const key = versionTrust.signingKeyOf(attestation);
                if (key === undefined)
                    throw new Error('Its key is no signing key a trusted identity key of its holder certifies.');
                attestation.verifySignature(key);
                result.holder = key.holderOrUnnamed;
                const expected = version.network.effectiveTreeETag(attestation.eTag.algorithm);
                result.eTagMatches = toHex(expected.digest) === toHex(attestation.eTag.digest);
                if (!result.eTagMatches)
                    throw new Error(`It attests ${etagToText(attestation.eTag)}, but the version of its commit has ${etagToText(expected)}.`);
                result.validNow = attestation.isValidAt(at);
                result.ok = true;
            }
            catch (e) {
                result.ok    = false;
                result.error = message(e);
                const which  = result.attestation === undefined ? '' : ` (revision ${result.attestation.revision}${result.attestation.signer ? `, by ${result.attestation.signer}` : ''})`;
                issue('error', `An attestation of '${document.name}'${which} is refused: ${result.error}`, document);
            }
        }

        const unchecked = results.filter(result => result.unchecked !== undefined);
        const reasons   = [ ...new Set(unchecked.map(result => result.unchecked)) ].join('; ');
        if (unchecked.length > 0 && unchecked.length === results.length)
            notCheckable.set(document, reasons);
        else if (unchecked.length > 0)
            issue('warning', `${plural(unchecked.length, 'attestation')} of '${document.name}' ${unchecked.length === 1 ? 'was' : 'were'} not checked: ${reasons}.`, document);
    }

    // The archive (10.6): its segments a line, their commits those of the history.
    const segmentInfos = pool.ofType('archiveSegments').flatMap(document => document.json);
    if (segmentInfos.length > 0 || pool.ofType('archiveSegment').length > 0) {
        const archive = { segments: [], ok: true };
        report.archive = archive;
        try {
            const infos = segmentInfos.map(json => parseArchiveSegmentInfo(json));
            verifySegmentLine(infos);
            archive.lineOk = infos.length > 0 ? true : undefined;
            for (const info of infos) {
                const missing = info.commitIds.filter(id => !takenCommits.has(id));
                archive.segments.push({ info, missing, ok: missing.length === 0 });
                if (missing.length > 0)
                    archive.ok = false;
            }
        }
        catch (e) {
            archive.ok    = false;
            archive.error = message(e);
            issue('error', `The archive: ${message(e)}`);
        }
    }

    // The runtime status of snapshots: unsigned, beside the version of their commit.
    for (const snapshot of snapshots.filter(item => isArray(get(item.json, 'runtimeStatus')))) {
        try {
            report.runtime.push({ document: snapshot.document, commitId: snapshot.commit.id, epoch: snapshot.epoch, revision: snapshot.revision,
                                  status: RuntimeStatus.fromSnapshot(snapshot.json), timestamp: get(snapshot.json, 'timestamp') });
        }
        catch (e) {
            issue('warning', `The runtime status of '${snapshot.document.name}' can not be read: ${message(e)}`, snapshot.document);
        }
    }

    return notCheckable;

}
