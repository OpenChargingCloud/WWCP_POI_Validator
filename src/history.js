/*
 * The history of a roaming network, epoch by epoch (SPECIFICATION.md 4, 5, 8.6, 10, 11): starts each epoch from a snapshot
 * or the final checkpoint before it, takes the commits in causal order on every branch, follows key succession, anchors
 * late trust anchors at the first checkpoint they carry, verifies checkpoints with their witnesses and price statements,
 * and chooses the canonical head among tips by how far the operator's quorum backs them.
 */

import {
    TrustAnchor, RoamingNetwork, Commit, ChangeSet, Checkpoint, History, OperatorTrust, POIPublicKey,
    verifyCheckpointSignatures, verifyCheckpointPriceStatements, parsePriceStatements, priceStatementsRoot,
    canonicalJSON, toHex, get, isArray, isObject, selectCanonicalHead,
} from '@open-charging-cloud/wwcp-poi';

import { keyDirectory } from './keys.js';
import { message, plural, yieldToBrowser } from './util.js';


const PARTY_TYPES = new Set([ 'ChargingStationOperator', 'EMobilityProvider', 'GridOperator', 'ParkingOperator', 'ChargingStationManufacturer',
                              'EnergyMeterManufacturer', 'TransparencySoftwareManufacturer', 'ConformityAssessmentBody', 'CalibrationLaboratory' ]);

/**
 * What of a party the roaming network operator states, which vets it, also once the party has keys (4.1): no body declares
 * itself notified, no laboratory itself accredited.
 */
const VETTED_PROPERTIES = {
    ConformityAssessmentBody:  [ 'notifiedBodyNumber', 'notifiedFor' ],
    CalibrationLaboratory:     [ 'accreditations' ],
};

const TARIFF_TYPES = new Set([ 'ChargingTariff', 'ChargingTariffTemplate', 'ChargingTariffGroup', 'ChargingTariffOffer' ]);

const PARTY_CHILDREN = {
    ChargingStationModel:             { parentType: 'ChargingStationManufacturer',       usage: 'models' },
    EnergyMeterModel:                 { parentType: 'EnergyMeterManufacturer',           usage: 'models' },
    TransparencySoftware:             { parentType: 'TransparencySoftwareManufacturer',  usage: 'software' },
    ConformityCertificate:            { parentType: 'ConformityAssessmentBody',          usage: 'certificates' },
};

const WEB_PAYMENT_TYPES = new Set([ 'ChargingPool', 'ChargingStation', 'ChargingPoolTemplate', 'ChargingStationTemplate' ]);

const PARTY_ARRAYS = {
    ChargingStationOperator:           'chargingStationOperators',
    EMobilityProvider:                 'eMobilityProviders',
    GridOperator:                      'gridOperators',
    ParkingOperator:                   'parkingOperators',
    ChargingStationManufacturer:       'chargingStationManufacturers',
    EnergyMeterManufacturer:           'energyMeterManufacturers',
    TransparencySoftwareManufacturer:  'transparencySoftwareManufacturers',
    ConformityAssessmentBody:          'conformityAssessmentBodies',
    CalibrationLaboratory:             'calibrationLaboratories',
};


/**
 * Who owns a change, as the table of section 4.1 says, for people: the library checks the signatures of the owners itself
 * (`applyChangeSet`), this only names them.
 */
export function ownerOfChange(change, before) {

    const content = before?.content ?? {};

    if (change.entityType === 'RoamingNetworkOperator' || change.entityType === 'RoamingNetwork')
        return { type: 'RoamingNetworkOperator', id: before?.operator?.id, keys: [ 'identityKeys', 'minConsensus' ].includes(change.propertyName) ? 'identity keys' : 'signing keys', usage: 'party' };

    if (VETTED_PROPERTIES[change.entityType]?.includes(change.propertyName))
        return { type: 'RoamingNetworkOperator', id: before?.operator?.id, keys: 'signing keys', usage: 'party', note: 'vets it' };

    // The EV Taler merchant of a charging station operator and its web payment page by a key that may sign 'payments':
    // whoever changes them redirects the payments of every station (EVTaler.md 4.4, "Web payment page").
    if (PARTY_TYPES.has(change.entityType))
        return change.kind === 'Add' || change.kind === 'Remove'
                   ? { type: 'RoamingNetworkOperator', id: before?.operator?.id, keys: 'signing keys', usage: 'party', note: 'decides who is a member' }
                   : { type: change.entityType, id: change.entityId, keys: change.propertyName === 'identityKeys' ? 'identity keys' : 'signing keys',
                       usage: change.entityType === 'ChargingStationOperator' && [ 'evTaler', 'webPaymentURL' ].includes(change.propertyName) ? 'payments' : 'party' };

    const child = PARTY_CHILDREN[change.entityType];
    if (child !== undefined)
        return { type: child.parentType, id: change.parentEntityId, keys: 'signing keys', usage: child.usage };

    if (change.entityType === 'EnergyMeterTemplate' || change.entityType === 'EnergyMeterGroup')
        return { type: change.parentEntityType ?? 'ChargingStationOperator', id: change.parentEntityId ?? operatorIdOf(content, change.entityId), keys: 'signing keys', usage: 'infrastructure' };

    // The web payment page of a pool, a station and their templates: changed by a key that may sign 'payments', and one of
    // them added with one, a pool by one of its stations as well, by a key that may sign 'infrastructure' too.
    const usage = TARIFF_TYPES.has(change.entityType)                                             ? 'tariffs'
                : WEB_PAYMENT_TYPES.has(change.entityType) && change.propertyName === 'webPaymentURL' ? 'payments'
                : addsWebPaymentURL(change)                                                       ? 'infrastructure and payments'
                :                                                                                   'infrastructure';

    return { type: 'ChargingStationOperator', id: operatorIdOf(content, change.entityId), keys: 'signing keys', usage };

}

function addsWebPaymentURL(change) {

    const entity = change.newValue;

    if (change.kind !== 'Add' || !WEB_PAYMENT_TYPES.has(change.entityType) || !isObject(entity))
        return false;

    const named    = (item) => isObject(item) && item['webPaymentURL'] !== undefined && item['webPaymentURL'] !== null;
    const stations = entity['chargingStations'];

    return named(entity) || (change.entityType === 'ChargingPool' && isArray(stations) && stations.some(named));

}

/** The charging station operator an identification names: the longest operator identification it starts with, and a '*'. */
export function operatorIdOf(content, entityId) {
    let found;
    for (const operator of isArray(content['chargingStationOperators']) ? content['chargingStationOperators'] : []) {
        const id = String(operator['@id']);
        if (entityId.startsWith(id + '*') && (found === undefined || id.length > found.length))
            found = id;
    }
    return found;
}

/** A trust anchor made of the identity keys a version states itself: trust on first use, never as good as one pinned. */
export function trustOnFirstUse(network) {
    const statement = network.operator?.keyStatement;
    if (statement === undefined)
        return undefined;
    return TrustAnchor.create(network.id, [ `https://unknown.invalid/RNs/${encodeURIComponent(network.id)}` ], keysByHolder(statement.identityKeys), statement.minConsensus);
}

/** The `@id`s of identity keys, one entry per holder, as a trust anchor names them: holders are counted, not keys (4.1, 8.6). */
export function keysByHolder(identityKeys) {
    const holders = new Map();
    for (const key of identityKeys)
        holders.set(key.holderOrUnnamed, [ ...(holders.get(key.holderOrUnnamed) ?? []), key.id ]);
    return [ ...holders.values() ];
}

/**
 * Orders the commits of an epoch whose parents are held or given in causal order: by revision, then by the lower
 * identification (5.3). Uses a min-heap (O((V + E) log V)) so large histories do not spend quadratic time re-sorting.
 */
export function orderCommits(epochCommits, initialKnown) {

    const known      = new Set(initialKnown);
    const pending    = epochCommits.filter(item => !known.has(item.commit.id) && item.commit.parentIds.length > 0);
    const missingOf  = new Map();
    const childrenOf = new Map();

    const compare = (left, right) =>
        left.commit.revision - right.commit.revision || (left.commit.id < right.commit.id ? -1 : left.commit.id > right.commit.id ? 1 : 0);

    const heap = [];

    const push = (item) => {
        heap.push(item);
        let index = heap.length - 1;
        while (index > 0) {
            const parent = (index - 1) >> 1;
            if (compare(heap[parent], heap[index]) <= 0)
                break;
            [ heap[parent], heap[index] ] = [ heap[index], heap[parent] ];
            index = parent;
        }
    };

    const pop = () => {
        const top  = heap[0];
        const last = heap.pop();
        if (heap.length > 0) {
            heap[0] = last;
            let index = 0;
            for (;;) {
                const left  = index * 2 + 1;
                const right = left + 1;
                let smallest = index;
                if (left  < heap.length && compare(heap[left],  heap[smallest]) < 0)
                    smallest = left;
                if (right < heap.length && compare(heap[right], heap[smallest]) < 0)
                    smallest = right;
                if (smallest === index)
                    break;
                [ heap[index], heap[smallest] ] = [ heap[smallest], heap[index] ];
                index = smallest;
            }
        }
        return top;
    };

    for (const item of pending) {
        let missing = 0;
        for (const parentId of new Set(item.commit.parentIds)) {
            if (known.has(parentId))
                continue;
            missing++;
            if (!childrenOf.has(parentId))
                childrenOf.set(parentId, []);
            childrenOf.get(parentId).push(item);
        }
        if (missing === 0)
            push(item);
        else
            missingOf.set(item, missing);
    }

    const order = [];

    while (heap.length > 0) {
        const item = pop();
        order.push(item);
        known.add(item.commit.id);
        for (const child of childrenOf.get(item.commit.id) ?? []) {
            const left = missingOf.get(child) - 1;
            if (left === 0) {
                missingOf.delete(child);
                push(child);
            }
            else
                missingOf.set(child, left);
        }
    }

    return order;

}


/**
 * Each signature of a commit or checkpoint, as a verifier trusting `trust` and the witnesses sees it. Where the library
 * verified them already (`verified`: the signatures it found invalid, by key), they are not verified again: the costly
 * algorithms (ES512, Ed448, ML-DSA) count twice otherwise.
 */
function describeRoleSignatures(signatures, trust, witnesses, verify, verified) {

    if (verified !== undefined)
        verify = (signature) => {
            const reason = verified.get(signature.keyId);
            if (reason !== undefined)
                throw new Error(reason);
        };

    return signatures.map(signature => {

        const result = { role: signature.role, signer: signature.signer, keyId: signature.keyId, algorithm: signature.algorithm, signedAt: signature.signedAt };

        if (signature.role === 'roamingNetworkOperator') {

            // Counted for the holder of the trusted identity key that certified the key, as the trust knows it.
            const key    = trust?.signingKeyOf(signature);
            const holder = trust?.holderOf(signature);

            if (key === undefined || holder === undefined)
                return { ...result, status: 'untrusted', detail: trust === undefined ? 'no trust in the roaming network operator' : 'no signing key a trusted identity key of its holder certifies, valid then and for the party' };

            try {
                verify(signature, key);
                return { ...result, status: 'valid', holder };
            }
            catch (e) {
                return { ...result, status: 'invalid', holder, detail: message(e) };
            }

        }

        if (signature.role === 'witness') {

            const witness = witnesses.find(item => item.witness === signature.signer && item.key.id === signature.keyId);

            if (witness === undefined)
                return { ...result, status: 'untrusted', detail: 'not a witness trusted here, or not with this key' };

            try {
                verify(signature, witness.key);
                return { ...result, status: 'valid', holder: witness.witness };
            }
            catch (e) {
                return { ...result, status: 'invalid', holder: witness.witness, detail: message(e) };
            }

        }

        return { ...result, status: 'ignored', detail: `a signature in the role '${signature.role}'` };

    });

}

/** The identity keys a change set enters anew: each must sign it, as its proof of possession (4.1). */
function newIdentityKeys(changeSet, before) {

    const keys  = new Map();
    const known = new Set([ ...(before.operator?.identityKeys ?? []).map(key => key.id) ]);

    for (const party of Object.values(PARTY_ARRAYS))
        for (const item of isArray(before.content[party]) ? before.content[party] : [])
            for (const key of isArray(item['identityKeys']) ? item['identityKeys'] : [])
                if (isObject(key))
                    known.add(String(key['@id']));

    for (const change of changeSet.changes) {

        let value;

        if (PARTY_TYPES.has(change.entityType) && change.kind === 'Add' && isObject(change.newValue))
            value = change.newValue['identityKeys'];
        else if ((PARTY_TYPES.has(change.entityType) || change.entityType === 'RoamingNetworkOperator') && change.kind === 'UpdateProperty' && change.propertyName === 'identityKeys')
            value = change.newValue;

        if (!isArray(value))
            continue;

        for (const json of value) {
            try {
                const key = POIPublicKey.parse(json);
                if (!known.has(key.id))
                    keys.set(key.id, { key, ownerType: change.entityType, ownerId: change.entityId });
            }
            catch {
                // The library refuses it when it applies the change set.
            }
        }

    }

    return keys;

}

/**
 * The tips of the history of an epoch (5.3), in the order the library chose its head by: the quorum-anchored revision
 * first, the highest revision of the tip or its ancestors that the quorum of the operator backs, then the revision, then
 * the lower identification. With one tip, there is nothing to choose; the conflicts are those keeping tips apart.
 */
function describeTips(epochReport, history, epochVersions, at) {

    const tips = history.tips;
    let quorum = new Map();

    if (tips.length > 1) {
        try {
            const result = selectCanonicalHead({ root: history.root, commits: epochVersions.slice(1).map(version => version.commit), checkpoints: history.checkpoints, at });
            quorum = new Map(result.tips.map(tip => [ tip.commitId, tip.quorumAnchoredRevision ]));
        }
        catch (e) {
            epochReport.tipsError = message(e);
        }
    }

    epochReport.conflicts = [ ...history.conflicts ];
    epochReport.tips      = tips.map((version, index) => ({ commit: version.commit, revision: version.commit.revision, head: index === 0,
                                                            quorumAnchoredRevision: quorum.get(version.commit.id) }));

}

/**
 * Which commits of an epoch the quorum of the roaming network operator backs (5.3): signed by as many of its holders as it
 * requires, or named by a checkpoint so signed. A merge that is not signed itself is backed where its parents are. One
 * not backed is taken all the same, as the specification has it, and can not displace a head the quorum backs (5.3, 7.2):
 * a warning; the head itself not backed, an error, for then nothing vouches for the version an app follows.
 */
function checkQuorum(epochReport, history, issue) {

    const steps        = new Map(epochReport.steps.filter(step => step.type !== 'checkpoint' && step.network !== undefined).map(step => [ step.commit.id, step ]));
    const byCheckpoint = new Set(epochReport.steps.filter(step => step.type === 'checkpoint' && step.ok !== false && step.signatureCheck?.ok === true).map(step => step.checkpoint.commitId));
    const known        = new Map();

    const backed = (commitId) => {
        if (known.has(commitId))
            return known.get(commitId);
        const step = steps.get(commitId);
        let result;
        if (step === undefined)
            result = undefined;
        else if (step.operatorCheck?.ok === true || byCheckpoint.has(commitId))
            result = true;
        else if (step.merge && step.commit.signatures.length === 0) {
            const parents = step.commit.parentIds.map(backed);
            result = parents.includes(false) ? false : parents.includes(undefined) ? undefined : true;
        }
        else
            result = step.operatorCheck?.ok === false ? false : undefined;
        known.set(commitId, result);
        return result;
    };

    for (const step of steps.values())
        step.quorumBacked = backed(step.commit.id);

    const head     = history.head;
    const headStep = steps.get(head.commit.id);

    if (headStep?.quorumBacked === false) {
        const why      = headStep.merge && headStep.commit.signatures.length === 0 ? 'a version it merges is not' : (headStep.operatorCheck?.error ?? '').replace(/^\w/, letter => letter.toLowerCase()).replace(/[.!]$/, '');
        const anchored = epochReport.tips?.find(tip => tip.head)?.quorumAnchoredRevision;
        issue('error', `The head of epoch ${epochReport.number}, revision ${head.commit.revision}, is not backed by the quorum of the roaming network operator (${why}): ` +
                       `nothing vouches for the version an app follows (5.3).${typeof anchored === 'number' ? ` Its line is backed up to revision ${anchored}.` : ''}`, headStep.documents?.[0] ?? headStep.document);
    }

    const others = [ ...steps.values() ].filter(step => step !== headStep && step.quorumBacked === false && !(step.merge && step.commit.signatures.length === 0) && !step.operatorCheck?.invalid);

    if (others.length > 0)
        issue('warning', `${plural(others.length, 'commit')} of epoch ${epochReport.number} ${others.length === 1 ? 'is' : 'are'} not backed by the quorum of the roaming network operator: ` +
                         `${others.map(step => `revision ${step.revision}${step.offHead ? ` ('${step.commit.id.slice(0, 12)}…', off the head)` : ''}`).join(', ')}. ` +
                         'Taken all the same, as the specification has it; such a commit can not displace a head the quorum backs (5.3, 7.2).',
              others[0].documents?.[0] ?? others[0].document);

}

/**
 * Each signature of a change set: whose key, which kind, and whether it is valid. Where the library applied the change
 * set (`verified`), it verified every signature of it already: they are not verified again.
 */
function describeChangeSetSignatures(changeSet, before, witnesses, verified = false) {

    const directory = keyDirectory(before, { witnesses });
    const fresh     = newIdentityKeys(changeSet, before);

    return changeSet.signatures.map(signature => {

        const known = directory.get(signature.keyId);
        const added = fresh.get(signature.keyId);
        const key   = known?.key ?? added?.key;
        let valid;
        let detail;

        if (key !== undefined && verified)
            valid = true;

        else if (key !== undefined) {
            try {
                changeSet.verifySignature(signature, key);
                valid = true;
            }
            catch (e) {
                valid  = false;
                detail = message(e);
            }
        }

        return {
            keyId:      signature.keyId,
            algorithm:  signature.algorithm,
            entry:      known,
            proofOfPossession: added !== undefined ? { ownerType: added.ownerType, ownerId: added.ownerId } : undefined,
            valid,
            detail:     key === undefined ? 'a key no party of the version names' : detail,
        };

    });

}

/** A snapshot of the pool: its version and commit, read by the library. */
function readSnapshot(document, json) {
    const commit  = Commit.parse(get(json, 'commit'));
    const epochJS = get(json, 'epoch');
    const epoch   = isObject(epochJS) ? Number(epochJS['epoch']) : commit.epoch;
    return { document, json, commit, epoch, revision: commit.revision, checkpoint: get(json, 'checkpoint') };
}


/**
 * Collects snapshots, commits, checkpoints and price statements from the pool, replays every epoch and populates
 * `report.epochs`, `report.versions`, `report.head` and `report.looseCommits`.
 */
export async function analyzeHistory(pool, report, { anchor, at }, issue, onProgress) {

    const snapshots   = [];
    const commits     = new Map();     // id → { commit, documents }
    const checkpoints = new Map();     // id → { checkpoint, documents }
    const priceLists  = [];            // { document, statements }
    const refused     = [];            // { type, json, epoch, revision, sequence, error, documents }

    /** The union of the signatures of two copies: signatures are no part of an identification and may come later (5.4, 10.2). */
    const unionOf = (left, right) => {
        const seen = new Map();
        for (const signature of [ ...(isArray(left) ? left : []), ...(isArray(right) ? right : []) ])
            seen.set(canonicalJSON(signature), signature);
        return [ ...seen.values() ];
    };

    const sameSignatures = (left, right) => canonicalJSON(isArray(left) ? left : []) === canonicalJSON(isArray(right) ? right : []);

    const addCommit = (json, document) => {
        try {
            const commit = Commit.parse(json);
            const known  = commits.get(commit.id);
            if (known === undefined) {
                commits.set(commit.id, { commit, documents: [ document ] });
                return;
            }
            known.documents.push(document);
            // Another copy with other signatures, of the commit or of its change set: all of them are checked.
            const changeSet = isObject(json['changeSet']) ? json['changeSet'] : undefined;
            const knownSet  = known.commit.changeSet;
            if (!sameSignatures(known.commit.json['signatures'], json['signatures']) || (changeSet && !sameSignatures(knownSet?.['signatures'], changeSet['signatures']))) {
                const merged = { ...known.commit.json, signatures: unionOf(known.commit.json['signatures'], json['signatures']) };
                if (changeSet && knownSet)
                    merged['changeSet'] = { ...knownSet, signatures: unionOf(knownSet['signatures'], changeSet['signatures']) };
                known.commit = Commit.parse(merged);
                issue('info', `The documents give revision ${commit.revision} of epoch ${commit.epoch} with different signatures ('${known.documents.map(item => item.name).join("', '")}'): all of them are checked.`, document);
            }
        }
        catch (e) {
            refused.push({ type: 'commit', json, epoch: isObject(json) ? Number(json['epoch'] ?? 1) : undefined, revision: isObject(json) ? json['revision'] : undefined, error: message(e), documents: [ document ] });
            issue('error', `A commit of '${document.name}'${isObject(json) ? ` (revision ${json['revision']})` : ''} is refused: ${message(e)}`, document);
        }
    };

    const addCheckpoint = (json, document) => {
        try {
            const checkpoint = Checkpoint.parse(json);
            const known      = checkpoints.get(checkpoint.id);
            if (known === undefined) {
                checkpoints.set(checkpoint.id, { checkpoint, documents: [ document ] });
                return;
            }
            known.documents.push(document);
            if (!sameSignatures(known.checkpoint.json['signatures'], json['signatures']))
                known.checkpoint = Checkpoint.parse({ ...known.checkpoint.json, signatures: unionOf(known.checkpoint.json['signatures'], json['signatures']) });
        }
        catch (e) {
            refused.push({ type: 'checkpoint', json, epoch: isObject(json) ? Number(json['epoch'] ?? 1) : undefined, sequence: isObject(json) ? json['sequence'] : undefined, error: message(e), documents: [ document ] });
            issue('error', `A checkpoint of '${document.name}'${isObject(json) ? ` (sequence ${json['sequence']})` : ''} is refused: ${message(e)}`, document);
        }
    };

    for (const document of pool.ofType('snapshot')) {
        try {
            snapshots.push(readSnapshot(document, document.json));
            if (get(document.json, 'checkpoint') !== undefined)
                addCheckpoint(get(document.json, 'checkpoint'), document);
        }
        catch (e) {
            issue('error', `The snapshot '${document.name}' is refused: ${message(e)}`, document);
        }
    }

    for (const document of pool.ofType('archiveSegment')) {
        try {
            snapshots.push({ ...readSnapshot(document, get(document.json, 'base')), archive: true });
            const segmentCommits = get(document.json, 'commits');
            for (const commit of isArray(segmentCommits) ? segmentCommits : [])
                addCommit(commit, document);
        }
        catch (e) {
            issue('error', `The archive segment '${document.name}' is refused: ${message(e)}`, document);
        }
    }

    for (const document of pool.ofType('commit'))
        addCommit(document.json, document);

    for (const document of pool.ofType('commits'))
        for (const json of document.json)
            addCommit(json, document);

    for (const document of pool.ofType('checkpoint'))
        addCheckpoint(document.json, document);

    for (const document of pool.ofType('checkpoints'))
        for (const json of document.json)
            addCheckpoint(json, document);

    for (const document of pool.ofType('priceStatements', 'priceStatement')) {
        try {
            const list = document.type === 'priceStatement' ? [ document.json ] : isArray(document.json) ? document.json : get(document.json, 'priceStatements');
            priceLists.push({ document, statements: parsePriceStatements(list) });
        }
        catch (e) {
            issue('error', `The price statements of '${document.name}' are refused: ${message(e)}`, document);
        }
    }

    // The roaming network: of the trust anchor, else of the documents.
    const networkIds = new Set([ ...snapshots.map(snapshot => snapshot.commit.roamingNetworkId), ...[ ...commits.values() ].map(item => item.commit.roamingNetworkId) ]);
    report.roamingNetworkId = anchor?.id ?? [ ...networkIds ][0];

    if (anchor !== undefined)
        for (const id of networkIds)
            if (id !== anchor.id)
                issue('error', `Documents of the roaming network '${id}' are not of the trust anchor's network '${anchor.id}': they are left out.`);

    const ofNetwork = (id) => report.roamingNetworkId === undefined || id === report.roamingNetworkId;

    const epochNumbers = [ ...new Set([
        ...snapshots.filter(snapshot => ofNetwork(snapshot.commit.roamingNetworkId)).map(snapshot => snapshot.epoch),
        ...[ ...commits.values() ].filter(item => ofNetwork(item.commit.roamingNetworkId)).map(item => item.commit.epoch),
        ...[ ...checkpoints.values() ].filter(item => ofNetwork(item.checkpoint.roamingNetworkId)).map(item => item.checkpoint.epoch),
    ]) ].sort((left, right) => left - right);

    let trust;
    let previousHistory;
    const takenCommits     = new Set();
    const takenCheckpoints = new Set();

    // A trust anchor newer than the start of the history, e.g. one of the post-quantum identity keys of a later epoch: the
    // key statement there does not verify against it. The history is then taken with the keys it states itself until a
    // checkpoint the trust anchor carries anchors it, as a server joining from that checkpoint is anchored (10.5); that
    // checkpoint binds everything before it by their identifications (5.1, 10.1, 11.3). Unset while nothing waits for it.
    let unanchored;

    const totalCommits = [ ...commits.values() ].length || 1;
    let progressed = 0;

    /** Trusts the operator of a version that starts an epoch without a history before it: by the trust anchor, else on first use. */
    const establishTrust = (network, step) => {

        if (anchor !== undefined) {
            try {
                trust = OperatorTrust.of(anchor, network, at);
                step.trust = { ok: true, basis: 'pinned', signedBy: [ ...trust.statementSignedBy ], required: trust.requiredConsensus, warnings: trust.textWarnings(network) };
                for (const warning of step.trust.warnings)
                    issue('warning', `Trust anchor: ${warning}`);
                return;
            }
            catch (e) {
                // Refused only when no later checkpoint the trust anchor carries binds this version.
                step.trust = { ok: false, basis: 'pinned', error: message(e) };
                unanchored ??= { epoch: step.epoch, revision: step.revision, step, error: message(e) };
            }
        }

        // Without a trust anchor, or with one that does not verify: the keys the version states itself, so that the rest can
        // still be shown. Nothing is trusted this way, and the page says so.
        try {
            const tofu      = trustOnFirstUse(network);
            const statement = network.operator?.keyStatement;
            if (tofu === undefined || statement === undefined)
                throw new Error('the roaming network operator states no keys');
            let when = at;
            if (!statement.isValidAt(at))
                when = statement.signedAt;
            trust = OperatorTrust.of(tofu, network, when);
            step.tofu = { ok: true, keys: tofu.keys, minConsensus: tofu.minConsensus, at: when };
            if (anchor === undefined)
                issue('warning', 'No trust anchor is given: the signatures are checked against the keys the roaming network states itself (trust on first use), which proves nothing about who made it.');
        }
        catch (e) {
            trust = undefined;
            step.tofu = { ok: false, error: message(e) };
            issue('warning', `The signatures of the roaming network operator can not be checked: ${message(e)}`);
        }

    };

    /**
     * Anchors a history taken so far with the keys it states itself at a checkpoint the trust anchor carries: signed as the
     * roaming network operator by signing keys of the quorum the trust anchor and the key statement of its version require,
     * certified by identity keys the trust anchor names, and by the witnesses required (10.5). It binds what is before it
     * by their identifications: the steps of its epoch, and each epoch before, as long as one was derived from the final
     * checkpoint of the other (11.3). A checkpoint the trust anchor does not carry leaves the history waiting for the next.
     */
    const anchorAt = (history, epochNumber, step) => {

        const checkpoint = step.checkpoint;
        const network    = history.versionOf(checkpoint.commitId)?.network;

        let pinned;
        let result;
        try {
            if (network === undefined)
                return;
            pinned = OperatorTrust.of(anchor, network, at);
            result = verifyCheckpointSignatures(checkpoint, pinned, { witnesses: report.witnesses, requiredWitnesses: report.requiredWitnesses });
        }
        catch {
            return;
        }

        // From here on, the keys the trust anchor names, and those a statement signed by them names (8.6, Succession).
        trust = pinned;
        const verify = (signature, key) => checkpoint.verifySignature(signature, key);
        step.signatureCheck = { ok: true, ...result, required: pinned.requiredConsensus, requiredWitnesses: report.requiredWitnesses };
        step.signatures     = describeRoleSignatures(checkpoint.signatures, pinned, report.witnesses, verify, result.ignored.some(reason => reason.includes('invalid')) ? undefined : new Map());

        let epoch = report.epochs.find(item => item.number === epochNumber);
        const bound = epoch.steps.slice(0, epoch.steps.indexOf(step));
        while (epoch.steps[0]?.kind === 'derived' && (epoch = report.epochs.find(item => item.number === epoch.number - 1)) !== undefined)
            bound.unshift(...epoch.steps);

        const anchoredAt = { epoch: epochNumber, sequence: checkpoint.sequence, revision: checkpoint.revision };
        for (const item of bound) {
            item.checks.push({ label: `Bound by checkpoint ${checkpoint.sequence} of epoch ${epochNumber}, which the trust anchor carries, by the identifications leading to it (5.1, 10.1, 11.3)`, ok: true });
            if (item.type === 'root' && item.trust?.basis === 'pinned' && item.trust.ok === false)
                item.trust = { ...item.trust, ok: true, basis: 'later', anchoredAt };
        }

        const commitsCount     = bound.filter(item => item.type !== 'checkpoint').length;
        const checkpointsCount = bound.filter(item => item.type === 'checkpoint').length;
        const hashes           = [ ...new Set(bound.map(item => report.epochs.find(other => other.number === item.epoch)?.profiles?.identificationHash).filter(Boolean)) ];

        step.anchors = { ...anchoredAt, commits: commitsCount, checkpoints: checkpointsCount, hashes, signedBy: [ ...pinned.statementSignedBy ], required: pinned.requiredConsensus };
        step.checks.push({ label: `Anchored in the trust anchor: signed by signing keys of the quorum of the operator, certified by trusted identity keys (10.5); it binds the ${plural(commitsCount, 'commit')} and ${plural(checkpointsCount, 'checkpoint')} before it`, ok: true });

        if (bound.includes(unanchored.step)) {
            report.lateAnchor = { ...step.anchors, from: { epoch: unanchored.epoch, revision: unanchored.revision }, error: unanchored.error };
            issue('info', `The trust anchor carries checkpoint ${checkpoint.sequence} of epoch ${epochNumber}, not the start of the history: the key statement of revision ${unanchored.revision} of epoch ${unanchored.epoch} does not verify against it (${unanchored.error.replace(/^\w/, letter => letter.toLowerCase()).replace(/[.!]$/, '')}). ` +
                          `The ${plural(commitsCount, 'commit')} and ${plural(checkpointsCount, 'checkpoint')} before are bound by the identifications that checkpoint names, their signatures checked against the keys the history states itself (10.5, 11.3).`);
        }
        else
            issue('error', `The key statement of the roaming network operator of revision ${unanchored.revision} of epoch ${unanchored.epoch} does not verify against the trust anchor: ${unanchored.error} ` +
                           `Checkpoint ${checkpoint.sequence} of epoch ${epochNumber}, which the trust anchor carries, does not bind it: no epoch between was derived from the one before (11.3).`);

        unanchored = undefined;

    };


    for (const epochNumber of epochNumbers) {

        const epochReport = {
            number:      epochNumber,
            profiles:    undefined,
            status:      undefined,
            history:     undefined,
            steps:       [],
            notTaken:    [],
        };

        report.epochs.push(epochReport);

        const epochCommits     = [ ...commits.values() ].filter(item => item.commit.epoch === epochNumber && ofNetwork(item.commit.roamingNetworkId));
        const epochCheckpoints = [ ...checkpoints.values() ].filter(item => item.checkpoint.epoch === epochNumber && ofNetwork(item.checkpoint.roamingNetworkId))
                                                           .sort((left, right) => left.checkpoint.sequence - right.checkpoint.sequence);
        const epochSnapshots   = snapshots.filter(snapshot => snapshot.epoch === epochNumber && ofNetwork(snapshot.commit.roamingNetworkId))
                                          .sort((left, right) => left.revision - right.revision || Number(Boolean(right.checkpoint)) - Number(Boolean(left.checkpoint)));

        // Each step's record, filled by the callbacks the history calls: a commit's by its identification, as the history
        // takes a batch of them at once; a snapshot's or a checkpoint's the current one.
        let currentStep;
        const stepOf = new Map();

        // The keys trusted after each version, for its children: branches may state the keys of the operator differently (8.6).
        const trustOf = new Map();
        const trustAfter = (commitId) => {
            for (let id = commitId, version; id !== undefined; id = version.commit.parentIds[0]) {
                if (trustOf.has(id))
                    return trustOf.get(id);
                version = history?.versionOf(id);
                if (version === undefined || id === history.root.commit.id)
                    break;
            }
            return trust;
        };

        const options = {

            verifyCommit: (commit, before, after) => {

                const step = stepOf.get(commit.id) ?? currentStep;

                // The keys trusted in the version before, on its branch.
                if (stepOf.has(commit.id))
                    trust = trustAfter(commit.parentIds[0]);

                // The keys the operator states anew are followed when the trusted ones signed their statement (8.6, Succession).
                // The commit of a snapshot has no version before it here: its statement is the one trusted already.
                const statementBefore = before?.operator?.keyStatement;
                const statementAfter  = after.operator?.keyStatement;
                const changed         = before !== undefined && statementAfter !== undefined &&
                                        (statementBefore === undefined || canonicalJSON(statementBefore.json) !== canonicalJSON(statementAfter.json));

                const trustBefore = trust;

                if (trust !== undefined) {
                    try {
                        trust = trust.followedBy(after, at);
                        if (changed)
                            step.trustFollowed = { ok: true, signedBy: [ ...trust.statementSignedBy ], identityKeys: statementAfter.identityKeys.map(key => ({ id: key.id, holder: key.holder })) };
                    }
                    catch (e) {
                        step.trustFollowed = { ok: false, error: message(e) };
                    }
                }

                // The commit is signed by the quorum of the keys trusted before it or, where it changes the holders of these
                // keys, e.g. as a holder joins and signs with the others, by the quorum of the keys it states and the trust
                // followed (4.1, Holders joining and leaving).
                let signedIn = trustBefore;

                if (trustBefore === undefined)
                    step.operatorCheck = { ok: undefined, detail: 'The roaming network operator is not trusted: its signatures are not checked.' };
                else {
                    const signedBy = (trusted) => {
                        const holders = trusted.verifyOperatorSignatures(commit.signatures, (signature, key) => commit.verifySignature(signature, key), 'the commit');
                        return { ok: true, holders: [ ...holders ].sort(), required: trusted.requiredConsensus };
                    };
                    try {
                        step.operatorCheck = signedBy(trustBefore);
                    }
                    catch (e) {
                        step.operatorCheck = { ok: false, error: message(e), required: trustBefore.requiredConsensus };
                        if (trust !== trustBefore) {
                            try {
                                step.operatorCheck = { ...signedBy(trust), byKeysStatedAnew: true };
                                signedIn           = trust;
                            }
                            catch {
                                // Refused as the keys trusted before refuse it.
                            }
                        }
                    }
                }

                // Every signature by a trusted key is valid where the library took them; otherwise each is checked to tell which.
                step.operatorSignatures = describeRoleSignatures(commit.signatures, signedIn, report.witnesses, (signature, key) => commit.verifySignature(signature, key),
                                                                 step.operatorCheck.ok === true ? new Map() : undefined);

                // An invalid signature refuses the commit (5.4); too few holders only leave it without the quorum: it is
                // taken, and can not displace a head the quorum backs (5.3, 7.2).
                if (step.operatorCheck.ok === false)
                    step.operatorCheck.invalid = step.operatorSignatures.some(signature => signature.status === 'invalid');

                if (stepOf.has(commit.id))
                    trustOf.set(commit.id, trust);

            },

            verifyCheckpoint: (checkpoint) => {

                const step   = currentStep;
                const verify = (signature, key) => checkpoint.verifySignature(signature, key);

                if (trust === undefined) {
                    step.signatures     = describeRoleSignatures(checkpoint.signatures, trust, report.witnesses, verify);
                    step.signatureCheck = { ok: undefined, detail: 'The roaming network operator is not trusted: the signatures are not checked.' };
                    return;
                }

                // The checkpoint is taken with the signatures that verify here, as WWCP_POI3 takes it (S39).
                let verified;
                try {
                    const result = verifyCheckpointSignatures(checkpoint, trust, { witnesses: report.witnesses, requiredWitnesses: report.requiredWitnesses });
                    step.signatureCheck = { ok: true, ...result, required: trust.requiredConsensus, requiredWitnesses: report.requiredWitnesses };
                    verified = result.verified;
                }
                catch (e) {
                    step.signatureCheck = { ok: false, error: message(e), required: trust.requiredConsensus, requiredWitnesses: report.requiredWitnesses };
                }

                // Taken without an invalid signature, each counted one is valid; otherwise each is checked to tell which.
                const clean     = step.signatureCheck.ok === true && !step.signatureCheck.ignored.some(reason => reason.includes('invalid'));
                step.signatures = describeRoleSignatures(checkpoint.signatures, trust, report.witnesses, verify, clean ? new Map() : undefined);

                return verified;

            },

        };

        // Where the epoch starts: the genesis derived from the final checkpoint before (11.3), else its earliest snapshot.
        let history;
        let rootStep;

        if (previousHistory?.finalCheckpoint !== undefined && previousHistory.finalCheckpoint.next?.number === epochNumber) {

            try {
                history  = previousHistory.startNextEpoch(options);
                rootStep = { type: 'root', kind: 'derived', epoch: epochNumber, revision: 0, commit: history.root.commit, network: history.root.network,
                             checks: [ { label: 'Derived from the final checkpoint of the epoch before: its version, revision 0, the next epoch and its profiles (11.3, 11.4)', ok: true } ] };

                const published = epochSnapshots.find(snapshot => snapshot.revision === 0);
                if (published !== undefined)
                    rootStep.checks.push({ label: `The genesis the server published ('${published.document.name}') is the one derived here`, ok: published.commit.id === history.root.commit.id,
                                           detail: published.commit.id === history.root.commit.id ? undefined : `published ${published.commit.id}, derived ${history.root.commit.id}` });

                rootStep.trust = trust !== undefined ? { ok: true, basis: 'followed', signedBy: [ ...trust.statementSignedBy ], required: trust.requiredConsensus } : undefined;
            }
            catch (e) {
                issue('error', `Epoch ${epochNumber} can not be started from the final checkpoint of epoch ${epochNumber - 1}: ${message(e)}`);
            }

        }

        if (history === undefined) {

            for (const snapshot of epochSnapshots) {

                const step = { type: 'root', kind: snapshot.archive ? 'archive' : snapshot.checkpoint ? 'checkpoint' : snapshot.revision === 0 ? 'genesis' : 'snapshot',
                               epoch: epochNumber, revision: snapshot.revision, commit: snapshot.commit, document: snapshot.document, checks: [] };

                try {
                    const network = RoamingNetwork.parse(get(snapshot.json, 'roamingNetwork'));
                    step.network  = network;

                    // Trust the operator of the version the epoch starts with, unless the history followed it here.
                    if (trust === undefined || previousHistory === undefined)
                        establishTrust(network, step);
                    else {
                        try {
                            trust = trust.followedBy(network, at);
                            step.trust = { ok: true, basis: 'followed', signedBy: [ ...trust.statementSignedBy ], required: trust.requiredConsensus };
                        }
                        catch (e) {
                            step.trust = { ok: false, basis: 'followed', error: message(e) };
                            establishTrust(network, step);
                        }
                    }

                    // A snapshot of another server is anchored in the trust anchor (10.5): a checkpoint by the signatures of the
                    // operator's quorum, the head by its attestations. A genesis, or the base of an archive segment, is taken
                    // unanchored: its key statement was verified against the trust anchor here, its commit is signed by the quorum.
                    const anchored = anchor !== undefined && step.trust?.ok === true && step.tofu === undefined && snapshot.revision > 0 && !snapshot.archive;

                    currentStep   = step;
                    history       = History.fromSnapshot(snapshot.json, anchored ? { ...options, trustAnchor: anchor, at } : { ...options, unanchored: true });
                    step.network  = history.root.network;
                    step.anchored = anchored;
                    step.checks.push({ label: 'The roaming network of the snapshot leads to the ETags of its commit (3, 10.5)', ok: true });
                    if (snapshot.checkpoint)
                        step.checks.push({ label: 'Its checkpoint names its commit, with its revision and ETags', ok: true });
                    step.checks.push(anchored
                        ? { label: snapshot.checkpoint
                                       ? 'Anchored in the trust anchor: its checkpoint is signed by signing keys of the quorum of the operator, certified by trusted identity keys (10.5)'
                                       : 'Anchored in the trust anchor: its attestations attest the root of its head (8.5, 10.5)', ok: true }
                        : { label: 'Taken unanchored, its key statement verified against the trust anchor here and its commit signed by the quorum of the operator', ok: step.trust?.ok === true ? true : undefined });
                    if (step.operatorCheck?.invalid)
                        issue('error', `The commit of the snapshot '${snapshot.document.name}' is not signed as the roaming network operator requires: ${step.operatorCheck.error}`, snapshot.document);
                    rootStep = step;
                    if (snapshot.checkpoint)
                        takenCheckpoints.add(history.checkpoints[0]?.id);
                    break;
                }
                catch (e) {
                    step.checks.push({ label: 'The snapshot is a version the library takes', ok: false, detail: message(e) });
                    issue('error', `The snapshot '${snapshot.document.name}' can not start epoch ${epochNumber}: ${message(e)}`, snapshot.document);
                }

            }

        }

        if (history === undefined) {

            // Nothing to start from: the commits and checkpoints of the epoch are listed, not replayed.
            for (const { commit, documents } of epochCommits.sort((left, right) => left.commit.revision - right.commit.revision))
                epochReport.notTaken.push({ type: 'commit', commit, documents, reason: 'no version to start this epoch from: a snapshot of its genesis, of a checkpoint, or the final checkpoint of the epoch before' });

            for (const { checkpoint, documents } of epochCheckpoints)
                epochReport.notTaken.push({ type: 'checkpoint', checkpoint, documents, reason: 'no version to start this epoch from' });

            if (epochCommits.length + epochCheckpoints.length > 0)
                issue('warning', `Epoch ${epochNumber} has no version to start from: its ${epochCommits.length} commits and ${epochCheckpoints.length} checkpoints are listed, not checked.`);

            continue;

        }

        epochReport.history  = history;
        epochReport.profiles = history.epoch.profiles;
        epochReport.steps.push(rootStep);
        takenCommits.add(history.root.commit.id);

        // The versions of the epoch, keyed once the head is known: those of its line by epoch and revision, the others
        // with their identification as well.
        const epochVersions = [ { epoch: epochNumber, revision: history.root.commit.revision, network: history.root.network, commit: history.root.commit, step: rootStep } ];

        trustOf.set(history.root.commit.id, trust);

        // The checkpoint of a snapshot is taken with it; record it as a step of its own.
        if (history.checkpoints.length > 0 && currentStep === rootStep && rootStep.signatures !== undefined) {
            const checkpoint = history.checkpoints[0];
            epochReport.steps.push({ type: 'checkpoint', epoch: epochNumber, checkpoint, ok: rootStep.signatureCheck?.ok !== false, signatures: rootStep.signatures, signatureCheck: rootStep.signatureCheck,
                                     checks: [ { label: 'Taken with the snapshot it names: the commits before it are not held, its signatures carry it (10.1, 10.5)', ok: true } ],
                                     documents: checkpoints.get(checkpoint.id)?.documents ?? [] });
            delete rootStep.signatures;
            delete rootStep.signatureCheck;
        }

        const checkpointsOf = (commitId) => epochCheckpoints.filter(item => item.checkpoint.commitId === commitId && !takenCheckpoints.has(item.checkpoint.id));

        const takeCheckpoints = (commitId) => {

            // Signed by the keys trusted in the version it names; anchored, the trust anchor's from there on.
            trust = trustAfter(commitId);

            for (const { checkpoint, documents } of checkpointsOf(commitId)) {

                const step = { type: 'checkpoint', epoch: epochNumber, checkpoint, documents, checks: [] };
                currentStep = step;
                epochReport.steps.push(step);

                try {
                    history.takeCheckpoint(checkpoint);
                    takenCheckpoints.add(checkpoint.id);
                    step.ok = step.signatureCheck?.ok !== false;
                    step.checks.push({ label: 'Its commit is held here, with its revision and ETags; it follows the previous checkpoint, its sequence one more (10.1)', ok: true });
                    step.checks.push({ label: `Its commits tree is the one of the ${checkpoint.commits.size} commits since the previous checkpoint (10.1)`, ok: true });
                    if (checkpoint.isFinal)
                        step.checks.push({ label: `Final: it closes epoch ${epochNumber} and names epoch ${checkpoint.next?.number} and its profiles (11.2)`, ok: true });
                    if (checkpoint.previous !== undefined)
                        step.checks.push({ label: `Names the final checkpoint of epoch ${checkpoint.previous.epoch} it follows (11.3)`, ok: true });
                    if (unanchored !== undefined) {
                        anchorAt(history, epochNumber, step);
                        step.ok = step.signatureCheck?.ok !== false;
                    }
                }
                catch (e) {
                    step.ok    = false;
                    step.error = message(e);
                    step.checks.push({ label: 'The history takes the checkpoint', ok: false, detail: message(e) });
                }

                // The price statements it names (12.3): a list of the pool whose tree is its tree.
                if (checkpoint.priceStatements !== undefined) {

                    step.priceStatements = { size: checkpoint.priceStatements.size, root: toHex(checkpoint.priceStatements.root) };

                    // Its trees are calculated with the identification hash of its epoch (10.1, 11.1).
                    const match = priceLists.find(list => {
                        try {
                            const { root, size } = priceStatementsRoot(list.statements, checkpoint.identificationHash);
                            return size === checkpoint.priceStatements.size && toHex(root) === toHex(checkpoint.priceStatements.root);
                        }
                        catch {
                            return false;
                        }
                    });

                    if (match === undefined)
                        step.priceStatements.missing = true;
                    else {
                        match.checkpointId = checkpoint.id;
                        step.priceStatements.document = match.document;
                        // Signed by a signing key of its operator in the version of the checkpoint, or of the checkpoint before (12.3).
                        const previousCheckpoint = history.checkpoints.find(item => item.id === checkpoint.previousId);
                        const versions = [ history.versionOf(checkpoint.commitId)?.network, previousCheckpoint ? history.versionOf(previousCheckpoint.commitId)?.network : undefined ].filter(Boolean);
                        step.priceStatements.statements = match.statements.map(statement => {
                            let error = 'the version of the checkpoint is not held';
                            for (const version of versions) {
                                const operatorId = operatorIdOf(version.content, statement.entityId) ?? statement.signer;
                                try {
                                    const keys = POIPublicKey.parseAll(get(version.chargingStationOperator(operatorId) ?? {}, 'signingKeys'), 'signing keys');
                                    const key  = statement.verify(report.roamingNetworkId, operatorId, keys);
                                    return { statement, ok: true, keyId: key.id };
                                }
                                catch (e) {
                                    error = message(e);
                                }
                            }
                            return { statement, ok: false, error };
                        });
                        try {
                            // With the profiles of its epoch: a statement of an algorithm the epoch does not accept is refused (12.3, 11.4).
                            verifyCheckpointPriceStatements(checkpoint, match.statements, history.epoch.profiles);
                            step.priceStatements.ok = step.priceStatements.statements.every(item => item.ok);
                        }
                        catch (e) {
                            step.priceStatements.ok    = false;
                            step.priceStatements.error = message(e);
                        }
                    }

                }

            }

            trustOf.set(commitId, trust);

        };

        // Checkpoints of the root itself, beyond the one its snapshot took.
        takeCheckpoints(history.root.commit.id);

        // Every commit of the epoch whose parents are held or given, in causal order: by revision, then by the lower
        // identification (5.3). The documents are taken as a server takes a batch of another (TryAppend of WWCP_POI3): one
        // after the other on any branch, merges as the server published them, and the tips that do not conflict merged at the
        // end only - of the batch up to each checkpoint, which names a version the server held then.
        const order    = orderCommits(epochCommits, history.all.map(version => version.commit.id));
        const segments = [ [] ];
        for (const item of order) {
            segments.at(-1).push(item);
            if (checkpointsOf(item.commit.id).length > 0)
                segments.push([]);
        }

        /** A merge the history made itself: its tips did not conflict. */
        const autoMergeStep = (version) => {
            const step = { type: 'commit', epoch: epochNumber, revision: version.commit.revision, commit: version.commit, before: history.versionOf(version.commit.parentIds[0])?.network,
                           network: version.network, merge: true, automatic: true, ok: true, documents: [], checks: [
                               { label: `Merged by the history itself, as the tips ${version.commit.parentIds.map(id => `revision ${history.versionOf(id)?.commit.revision} ('${id.slice(0, 12)}…')`).join(' and ')} do not conflict: ` +
                                        'its change set is the three-way merge from their common ancestor (5.3)', ok: true },
                               { label: 'Deterministic: every server holding both tips merges them into this very commit, unsigned', ok: true } ] };
            try {
                step.changeSet = ChangeSet.parse(version.commit.changeSet);
            }
            catch {
                // A merge without a change set to show.
            }
            stepOf.set(version.commit.id, step);
            takenCommits.add(version.commit.id);
            epochVersions.push({ epoch: epochNumber, revision: version.commit.revision, network: version.network, commit: version.commit, step });
            return step;
        };

        /** The record of a commit the documents give, before the history takes it. */
        const commitStep = (item) => {
            const commit = item.commit;
            const merge  = commit.parentIds.length > 1;
            const before = history.versionOf(commit.parentIds[0])?.network;
            const step   = { type: 'commit', epoch: epochNumber, revision: commit.revision, commit, before, merge, documents: item.documents, checks: [] };
            try {
                step.changeSet = ChangeSet.parse(commit.changeSet);
                if (!merge && before !== undefined)
                    step.owners = step.changeSet.changes.map(change => ownerOfChange(change, before));
            }
            catch (e) {
                step.checks.push({ label: 'The change set can be read', ok: false, detail: message(e) });
            }
            stepOf.set(commit.id, step);
            epochReport.steps.push(step);
            return step;
        };

        /** What the history said of a commit: taken, or refused with the error given. */
        const recordCommit = (item, error) => {

            const commit = item.commit;
            const step   = stepOf.get(commit.id);
            const merge  = step.merge;

            if (error === undefined) {
                const version = history.versionOf(commit.id);
                step.before ??= history.versionOf(commit.parentIds[0])?.network;
                step.network  = version.network;
                step.ok       = step.operatorCheck?.invalid !== true;
                takenCommits.add(commit.id);
                step.checks.push({ label: 'Its identification is the digest of its content (5.1)', ok: true });
                if (merge) {
                    step.checks.push({ label: `It merges its parents, revisions ${commit.parentIds.map(id => history.versionOf(id).commit.revision).join(' and ')}, named in their order: the higher revision first, the lower identification among equal ones; its revision is one more than the higher (5.3)`, ok: true });
                    step.checks.push({ label: 'Its change set is the three-way merge of its parents from their common ancestor, unsigned as the change set of a merge is, and they do not conflict (5.3)', ok: true });
                }
                else {
                    step.checks.push({ label: `Its parent, revision ${commit.revision - 1}, is held here; its revision is one more (5.2)`, ok: true });
                    step.checks.push({ label: 'Its change set fits the version before it: the before ETags are those of that version (4)', ok: true });
                    step.checks.push({ label: 'Its change set is signed by the owners of what it changes, with keys of the version before, valid when it was made (4.1)', ok: true });
                }
                step.checks.push({ label: 'Applied, the change set leads to the after ETags and to the ETags of the commit: json, cbor and effectiveTree (3, 5.2, 8.3)', ok: true });
                epochVersions.push({ epoch: epochNumber, revision: commit.revision, network: version.network, commit, step });
            }
            else {
                step.ok    = false;
                step.error = message(error);
                step.checks.push({ label: merge ? 'The history takes the merge commit (5.3): identification, parents and their order, the merge of its parents, ETags'
                                                : 'The history takes the commit (5.2): identification, parent, change set, owners, ETags', ok: false, detail: message(error) });
                issue('error', `Revision ${commit.revision} of epoch ${epochNumber} is refused: ${message(error)}`, item.documents[0]);
            }

            // Who signed the change set: applied, the library verified every signature of it.
            if (step.changeSet !== undefined && !merge && step.before !== undefined)
                step.changeSetSigners = describeChangeSetSignatures(step.changeSet, step.before, report.witnesses, step.network !== undefined);

            if (step.operatorCheck?.invalid && step.error === undefined)
                issue('error', `Revision ${commit.revision} of epoch ${epochNumber} is not signed as the roaming network operator requires: ${step.operatorCheck.error}`, item.documents[0]);

            if (step.trustFollowed?.ok === false)
                issue('error', `After revision ${commit.revision} of epoch ${epochNumber}, the key statement of the operator is not signed by keys trusted before: ${step.trustFollowed.error}`);

        };

        for (const segment of segments) {

            // A merge the server published that the history merged itself already: the very commit, as merges are deterministic.
            let queue = [];
            for (const item of segment) {
                const held = stepOf.get(item.commit.id);
                if (held?.automatic) {
                    held.documents = [ ...held.documents, ...item.documents ];
                    held.checks.push({ label: 'The server published this merge: it is the very commit merged here', ok: true });
                }
                else
                    queue.push(item);
            }

            for (const item of queue)
                commitStep(item);

            const heldBefore = history.all.length;

            while (queue.length > 0) {

                let refusedItem;
                let error;
                try {
                    history.appendAll(queue.map(item => item.commit));
                }
                catch (e) {
                    refusedItem = queue.find(item => history.versionOf(item.commit.id) === undefined);
                    error       = e;
                }

                for (const item of queue)
                    if (item !== refusedItem && history.versionOf(item.commit.id) !== undefined && !takenCommits.has(item.commit.id))
                        recordCommit(item);

                if (refusedItem === undefined)
                    break;

                recordCommit(refusedItem, error);

                // The rest of the batch, without what descends from the commit refused: those are not taken.
                const left = new Set();
                queue = queue.filter(item => {
                    if (item === refusedItem || takenCommits.has(item.commit.id))
                        return false;
                    if (item.commit.parentIds.every(id => history.versionOf(id) !== undefined || left.has(id))) {
                        left.add(item.commit.id);
                        return true;
                    }
                    epochReport.steps.splice(epochReport.steps.indexOf(stepOf.get(item.commit.id)), 1);
                    stepOf.delete(item.commit.id);
                    return false;
                });

            }

            // The tips the history merged itself at the end of the batch.
            const merged = history.all.slice(heldBefore).filter(version => !stepOf.has(version.commit.id));
            for (const version of merged)
                epochReport.steps.push(autoMergeStep(version));

            const last = segment.at(-1);
            if (last !== undefined && takenCommits.has(last.commit.id))
                takeCheckpoints(last.commit.id);
            for (const version of merged)
                takeCheckpoints(version.commit.id);

            progressed += segment.length;
            onProgress(`Epoch ${epochNumber}: revision ${last?.commit.revision ?? history.head.commit.revision} …`, 0.05 + 0.75 * progressed / totalCommits);
            await yieldToBrowser();

        }

        for (const step of epochReport.steps.filter(step => step.type === 'checkpoint'))
            if (step.ok === false)
                issue('error', `Checkpoint ${step.checkpoint.sequence} of epoch ${epochNumber}: ${step.error ?? step.signatureCheck?.error}`, step.documents?.[0]);
            else if (step.priceStatements?.missing)
                issue('info', `Checkpoint ${step.checkpoint.sequence} of epoch ${epochNumber} names ${step.priceStatements.size} price statements the documents do not give.`);
            else if (step.priceStatements?.ok === false)
                issue('error', `The price statements of checkpoint ${step.checkpoint.sequence} of epoch ${epochNumber}: ${step.priceStatements.error ?? 'a statement does not verify'}`);

        // What the epoch holds and the history did not take.
        const whyNot = (commit) => {
            if (commit.revision <= history.root.commit.revision)
                return `before revision ${history.root.commit.revision}, where this history starts: its version before is not held`;
            for (const parentId of commit.parentIds) {
                if (takenCommits.has(parentId))
                    continue;
                const revision = commits.get(parentId)?.commit.revision ?? refused.find(item => item.json?.['@id'] === parentId)?.revision;
                if (refused.some(item => item.json?.['@id'] === parentId) || epochReport.steps.some(step => step.commit?.id === parentId && step.network === undefined))
                    return `its parent${revision !== undefined ? `, revision ${revision},` : ''} was refused`;
                if (!commits.has(parentId))
                    return `its parent '${parentId.slice(0, 12)}…' is not among the documents`;
                return `its parent${revision !== undefined ? `, revision ${revision},` : ''} was not taken`;
            }
            return 'the history did not take it';
        };

        for (const { commit, documents } of epochCommits.filter(item => !takenCommits.has(item.commit.id)).sort((left, right) => left.commit.revision - right.commit.revision))
            if (!epochReport.notTaken.some(other => other.commit?.id === commit.id) && !epochReport.steps.some(step => step.commit?.id === commit.id))
                epochReport.notTaken.push({ type: 'commit', commit, documents, reason: whyNot(commit) });

        for (const { checkpoint, documents } of epochCheckpoints.filter(item => !takenCheckpoints.has(item.checkpoint.id)))
            if (!epochReport.steps.some(step => step.checkpoint?.id === checkpoint.id)) {
                const signatures = describeRoleSignatures(checkpoint.signatures, trust, report.witnesses, (signature, key) => checkpoint.verifySignature(signature, key));
                epochReport.notTaken.push({ type: 'checkpoint', checkpoint, documents, signatures,
                                            reason: checkpoint.revision < history.root.commit.revision ? `of revision ${checkpoint.revision}, before revision ${history.root.commit.revision}, where this history starts` : 'its commit is not held here' });
            }

        // The head and the tips (5.3): the versions of the head's line keyed by epoch and revision, the others with their
        // identification as well; the keys trusted from here on those of the head.
        const head = history.head;
        trust = trustAfter(head.commit.id);
        describeTips(epochReport, history, epochVersions, at);

        const line = new Set();
        for (let version = head; version !== undefined && !line.has(version.commit.id);
             version = version.commit.id === history.root.commit.id ? undefined : history.versionOf(version.commit.parentIds[0]))
            line.add(version.commit.id);

        // What the head holds: every version it descends from, merged in or not.
        const ancestors = new Set();
        for (const stack = [ head.commit.id ]; stack.length > 0;) {
            const id = stack.pop();
            if (ancestors.has(id) || history.versionOf(id) === undefined)
                continue;
            ancestors.add(id);
            if (id !== history.root.commit.id)
                stack.push(...history.versionOf(id).commit.parentIds);
        }

        for (const version of epochVersions) {
            version.offHead = !ancestors.has(version.commit.id);
            version.key     = line.has(version.commit.id) ? `${epochNumber}:${version.revision}` : `${epochNumber}:${version.revision}:${version.commit.id.slice(0, 12)}`;
            if (version.step !== undefined) {
                version.step.versionKey = version.key;
                version.step.offHead    = version.offHead;
            }
            report.versions.set(version.key, version);
        }

        checkQuorum(epochReport, history, issue);

        epochReport.status = history.epochStatus;
        previousHistory    = history;
        report.head        = { epoch: epochNumber, version: head, history };

    }

    if (unanchored !== undefined)
        issue('error', `The key statement of the roaming network operator of revision ${unanchored.revision} of epoch ${unanchored.epoch} does not verify against the trust anchor: ${unanchored.error} ` +
                       'Nor does the trust anchor carry a later checkpoint of the history that binds it (10.5, 11.3).');

    // What the library refused to read at all, where it would have been in the history.
    for (const item of refused) {
        const epoch = report.epochs.find(candidate => candidate.number === item.epoch) ?? report.epochs.at(-1);
        if (epoch === undefined)
            continue;
        epoch.notTaken.push({
            type:        item.type,
            commit:      item.type === 'commit'     ? { id: String(item.json?.['@id'] ?? ''), revision: item.revision } : undefined,
            checkpoint:  item.type === 'checkpoint' ? { id: String(item.json?.['@id'] ?? ''), sequence: item.sequence } : undefined,
            documents:   item.documents,
            reason:      item.error,
            refused:     true,
        });
    }

    for (const epoch of report.epochs)
        epoch.notTaken.sort((left, right) => (left.type === right.type ? 0 : left.type === 'commit' ? -1 : 1) ||
                                             (left.commit?.revision ?? left.checkpoint?.sequence ?? 0) - (right.commit?.revision ?? right.checkpoint?.sequence ?? 0));

    // Commits of other networks, or of no epoch reached.
    for (const { commit, documents } of commits.values())
        if (!takenCommits.has(commit.id) && !report.epochs.some(epoch => epoch.notTaken.some(item => item.commit?.id === commit.id) || epoch.steps.some(step => step.commit?.id === commit.id)))
            report.looseCommits.push({ commit, documents });

    return { snapshots, priceLists, takenCommits, trust, unanchored };

}
