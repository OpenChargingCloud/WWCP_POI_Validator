/*
 * What a document of WWCP POI is, from its JSON-LD context or, where it names none, from its shape; and the pool of all
 * documents loaded, from the demo, from files or from the servers of a trust anchor. The analysis takes what it needs
 * from the pool, whatever its source: a snapshot is a snapshot, whether a server sent it or it was dropped as a file.
 */

import { CONTEXT_PREFIX, TRUST_ANCHOR_QR_PREFIX, TRUST_TRANSITION_CONTEXT, WITNESS_PUBLICATION_POLICY_CONTEXT, TrustAnchor, isArray, isObject, parseJSON } from '@open-charging-cloud/wwcp-poi';

import { formatBytes, i18n, plural } from './util.js';


const ctx = (name) => CONTEXT_PREFIX + 'roamingNetwork/' + name;

const CONTEXTS = new Map([
    [ ctx('v1'),                          'roamingNetwork' ],
    [ ctx('commit/v3'),                   'commit' ],
    [ ctx('checkpoint/v1'),               'checkpoint' ],
    [ ctx('changeSet/v3'),                'changeSet' ],
    [ ctx('attestation/v1'),              'attestation' ],
    [ ctx('priceStatement/v1'),           'priceStatement' ],
    [ ctx('priceStatementProof/v1'),      'priceStatementProof' ],
    [ ctx('checkpointProof/v1'),          'commitProof' ],
    [ ctx('archiveSegment/v1'),           'archiveSegment' ],
    [ ctx('archiveSegmentInfo/v1'),       'archiveSegmentInfo' ],
    [ ctx('trustAnchor/v2'),              'trustAnchor' ],
    [ ctx('epoch/v1'),                    'epoch' ],
    [ ctx('keyStatement/v3'),             'keyStatement' ],
]);

/** The QI-Digital documents (example A14): their contexts name the kind of document and its version. */
const QI_DIGITAL_CONTEXT = CONTEXT_PREFIX + 'qiDigital/';

const QI_DIGITAL_TYPES = {
    digitalCalibrationCertificate:   'calibrationCertificate',
    digitalCertificateOfConformity:  'certificateOfConformity',
    digitalDeclarationOfConformity:  'declarationOfConformity',
};


/** What each type of document is, for people. */
export const TYPE_LABELS = {
    trustAnchor:          'Trust anchor',
    snapshot:             'Snapshot',
    roamingNetwork:       'Roaming network (a version)',
    commit:               'Commit',
    commits:              'Commits',
    checkpoint:           'Checkpoint',
    checkpoints:          'Checkpoints',
    changeSet:            'Change set',
    priceStatement:       'Price statement',
    priceStatements:      'Price statements',
    stationProof:         'Charging station proof',
    offerProof:           'Proof of charging tariff offers',
    absenceProof:         'Proof without a charging station, e.g. of absence',
    attestation:          'Attestation',
    attestations:         'Attestations',
    commitProof:          'Proof of a commit in a checkpoint',
    priceStatementProof:  'Proof of a price statement in a checkpoint',
    evidence:             'Evidence of a charging session',
    evTalerEvidence:      'Evidence of a session paid with EV Taler',
    chargingSession:      'Charging session (Chargy)',
    witnesses:            'Trusted witnesses',
    publicationPolicy:    'Witnesses of price publications (policy)',
    trustTransition:      'Trust transition',
    archiveSegment:       'Archive segment',
    archiveSegments:      'Archive segments (list)',
    archiveSegmentInfo:   'Archive segment (its entry in the list)',
    epoch:                'Epoch',
    epochs:               'Epochs',
    keyStatement:         'Key statement',
    keyStatements:        'Key statements, one after the other',
    calibrationCertificate:   'QI-Digital: calibration certificate',
    certificateOfConformity:  'QI-Digital: certificate of conformity',
    declarationOfConformity:  'QI-Digital: declaration of conformity',
    party:                'Party',
    empty:                'Empty list',
    unknown:              'Unknown',
};


/** The entities a proof gives of a child array, complete or some of its leaves; undefined where it is pruned or not there. */
function givenChildren(entity, childArray) {
    const form = entity[childArray];
    if (isArray(form))
        return form.filter(isObject);
    if (isObject(form) && isArray(form['@leaves']))
        return form['@leaves'].map(leaf => isObject(leaf) ? leaf['@entity'] : undefined).filter(isObject);
    return undefined;
}

/**
 * What a proof proves (8.4). A charging station proof, an offer proof and an absence proof are all a `proof/v1`, and only
 * what each gives tells them apart: an offer proof the charging tariff offers of the operator or an e-mobility provider,
 * which a station proof prunes; a station proof one with its EVSEs complete, as `verifyChargingStation` looks for it. An
 * offer proof of an operator without offers is a station proof as well, and is checked as one.
 */
function typeOfProof(json) {

    const network = json['roamingNetwork'];

    // Whatever it was meant to be: the library says what is wrong with it.
    if (!isObject(network))
        return 'stationProof';

    const operators = givenChildren(network, 'chargingStationOperators') ?? [];

    if (!operators.some(givesStation))
        return 'absenceProof';

    return givenChildren(network, 'eMobilityProviders') !== undefined || operators.some(operator => givenChildren(operator, 'chargingTariffOffers') !== undefined)
               ? 'offerProof'
               : 'stationProof';

}

/** Whether a proof gives a charging station of the given operator with its EVSEs complete. */
const givesStation = (operator) =>
    (givenChildren(operator, 'chargingPools') ?? []).some(pool =>
        (givenChildren(pool, 'chargingStations') ?? []).some(station => isArray(station['EVSEs'])));


/** The type of a single JSON object. */
function typeOfObject(json) {

    const context = json['@context'];

    if (context === ctx('proof/v1'))
        return typeOfProof(json);

    if (typeof context === 'string' && CONTEXTS.has(context))
        return CONTEXTS.get(context);

    if (context === WITNESS_PUBLICATION_POLICY_CONTEXT)
        return 'publicationPolicy';

    if (context === TRUST_TRANSITION_CONTEXT)
        return 'trustTransition';

    // A charging session as Chargy writes it, with the evidence of WWCP POI an app checks for it (WWCP_POI.TS 0.2.0).
    if (isObject(json['poiEvidence']))
        return 'chargingSession';

    if (typeof context === 'string' && context.startsWith(QI_DIGITAL_CONTEXT))
        return QI_DIGITAL_TYPES[context.slice(QI_DIGITAL_CONTEXT.length).split('/')[0]] ?? 'unknown';

    if ('commit' in json && 'roamingNetwork' in json)
        return 'snapshot';

    if ('info' in json && 'base' in json && 'commits' in json)
        return 'archiveSegment';

    if ('trustAnchor' in json && 'EVSEId' in json && 'chargingStationProof' in json)
        return 'evidence';

    // The file an app kept of a session paid with EV Taler (WWCP_POI example A16).
    if ('EVSEId' in json && 'stationProof' in json && 'contractTerms' in json)
        return 'evTalerEvidence';

    if ('hashAlgorithm' in json && 'roamingNetwork' in json)
        return typeOfProof(json);

    if ('checkpointId' in json && 'leaf' in json && '@auditPath' in json)
        return 'commitProof';

    if ('checkpointId' in json && 'priceStatement' in json && '@auditPath' in json)
        return 'priceStatementProof';

    if ('sequence' in json && 'commits' in json && 'commitId' in json)
        return 'checkpoint';

    if ('revision' in json && 'eTags' in json && 'roamingNetworkId' in json && '@id' in json && !('sequence' in json))
        return 'commit';

    if ('changes' in json && 'beforeETags' in json)
        return 'changeSet';

    if ('entityType' in json && 'priceStatus' in json && 'sequence' in json)
        return 'priceStatement';

    if ('eTag' in json && 'commitId' in json && 'validUntil' in json)
        return 'attestation';

    if ('epoch' in json && 'profiles' in json && 'status' in json)
        return 'epoch';

    if ('rootId' in json && 'endId' in json && 'fromRevision' in json)
        return 'archiveSegmentInfo';

    if ('roamingNetworkId' in json && 'identityKeyIds' in json && ('qrCode' in json || 'trustAnchor' in json))
        return 'trustAnchor';

    if ('@id' in json && 'urls' in json && 'keys' in json)
        return 'trustAnchor';

    if ('@id' in json && ('chargingStationOperators' in json || 'operator' in json) && !('signingKeys' in json))
        return 'roamingNetwork';

    if ('priceStatements' in json && isArray(json['priceStatements']))
        return 'priceStatements';

    // What a server gives as the key statements of its operator, the oldest first (8.6).
    if ('keyStatements' in json && isArray(json['keyStatements']))
        return 'keyStatements';

    if ('roamingNetworkOperatorId' in json && 'identityKeys' in json && 'minConsensus' in json && 'validUntil' in json)
        return 'keyStatement';

    if ('attestations' in json && isArray(json['attestations']) && !('roamingNetwork' in json))
        return 'attestations';

    if ('@id' in json && ('signingKeys' in json || 'identityKeys' in json))
        return 'party';

    return 'unknown';

}

const LIST_TYPES = {
    commit:              'commits',
    checkpoint:          'checkpoints',
    priceStatement:      'priceStatements',
    attestation:         'attestations',
    archiveSegmentInfo:  'archiveSegments',
    epoch:               'epochs',
};


/** The type of a document of JSON, as POI reads it. */
export function classify(json) {

    if (typeof json === 'string')
        return json.trim().startsWith(TRUST_ANCHOR_QR_PREFIX) || /^https?:\/\//i.test(json.trim()) ? 'trustAnchor' : 'unknown';

    if (isArray(json)) {

        // As a server ends its pages of commits: there is nothing in it to check.
        if (json.length === 0)
            return 'empty';

        if (json.every(item => isObject(item) && 'witness' in item && 'key' in item))
            return 'witnesses';

        const types = new Set(json.map(item => isObject(item) ? typeOfObject(item) : 'unknown'));
        const [ only ] = types;

        if (types.size === 1 && LIST_TYPES[only] !== undefined)
            return LIST_TYPES[only];

        return 'unknown';

    }

    return isObject(json) ? typeOfObject(json) : 'unknown';

}


/** One line about a document, e.g. "Commits 1 to 10 of QA". */
export function summarize(type, json) {

    try {

        switch (type) {

            case 'trustAnchor':
                return typeof json === 'string' ? json.slice(0, 48) + (json.length > 48 ? '…' : '') : `of ${json['@id'] ?? json['roamingNetworkId']}`;

            case 'snapshot': {
                const commit   = json['commit'];
                const epoch    = isObject(json['epoch']) ? json['epoch']['epoch'] : commit?.['epoch'] ?? 1;
                const extras   = [ json['checkpoint'] ? 'with its checkpoint' : null, json['runtimeStatus'] ? 'with runtime status' : null ].filter(Boolean);
                return `${json['roamingNetwork']?.['@id']}, revision ${commit?.['revision']} of epoch ${epoch}${extras.length ? ', ' + extras.join(', ') : ''}`;
            }

            case 'roamingNetwork':
                return `${json['@id']}${i18n(json['name']) ? ` (${i18n(json['name'])})` : ''}`;

            case 'commit':
                return `revision ${json['revision']}${json['epoch'] ? ` of epoch ${json['epoch']}` : ''}: ${i18n(json['changeSet']?.['description']) ?? 'genesis'}`;

            case 'commits': {
                const revisions = json.map(commit => commit['revision']);
                return `${plural(json.length, 'commit')}, revisions ${Math.min(...revisions)} to ${Math.max(...revisions)}${json[0]['epoch'] ? ` of epoch ${json[0]['epoch']}` : ''}`;
            }

            case 'checkpoint':
                return `sequence ${json['sequence']} of epoch ${json['epoch'] ?? 1}, revision ${json['revision']}${json['final'] ? ', final' : ''}`;

            case 'checkpoints':
                return `${plural(json.length, 'checkpoint')}, sequences ${json.map(item => item['sequence']).join(', ')}`;

            case 'priceStatement':
                return `${json['entityType']} ${json['entityId']}, sequence ${json['sequence']}`;

            case 'priceStatements': {
                const list = isArray(json) ? json : json['priceStatements'];
                return `${plural(list.length, 'statement')} of ${[ ...new Set(list.map(item => item['entityId'])) ].join(', ')}`;
            }

            case 'stationProof':
            case 'offerProof':
            case 'absenceProof':
                return `revision ${json['revision']}, ${plural(json['attestations']?.length ?? 0, 'attestation')}, ${json['hashAlgorithm']}`;

            case 'attestations': {
                const list = isArray(json) ? json : json['attestations'];
                return `${plural(list.length, 'attestation')} of revision ${list[0]?.['revision']}`;
            }

            case 'commitProof':
                return `revision ${json['leaf']?.['revision']} in checkpoint ${String(json['checkpointId']).slice(0, 12)}…`;

            case 'priceStatementProof':
                return `${json['priceStatement']?.['entityId']} #${json['priceStatement']?.['sequence']} in checkpoint ${String(json['checkpointId']).slice(0, 12)}…`;

            case 'evidence':
                return `EVSE ${json['EVSEId']}, charging started ${json['chargingStarted']}`;

            case 'evTalerEvidence':
                return `EVSE ${json['EVSEId']}, session started ${json['sessionStarted']}: ${plural(isArray(json['contractTerms']) ? json['contractTerms'].length : 0, 'step')}${json['settlement'] ? ', settled' : ', not settled'}`;

            case 'chargingSession': {
                const evidence = json['poiEvidence'];
                const parts    = [ evidence['chargingStationProof'] ? 'the proof of its station' : null,
                                   evidence['historicalEvidence'] ? 'historical evidence' : null,
                                   evidence['priceEvidence'] ? `prices${isArray(evidence['priceEvidence']['publicationReceipts']) ? `, ${plural(evidence['priceEvidence']['publicationReceipts'].length, 'receipt')} of their publication` : ''}` : null ].filter(Boolean);
                return `EVSE ${evidence['EVSEId']} of ${evidence['roamingNetworkId']}${parts.length ? ': ' + parts.join(', ') : ''}`;
            }

            case 'trustTransition': {
                const target = TrustAnchor.parse(String(json['toAnchor']));
                return `sequence ${json['sequence']}${json['epochChange'] ? ', an epoch change' : ''}, to ${target.urls.join(', ')}`;
            }

            case 'publicationPolicy':
                return `${plural(json['witnesses']?.length ?? 0, 'witness', 'witnesses')}, ${json['requiredOrganizations']} organizations required`;

            case 'witnesses':
                return json.map(item => item['witness']).join(', ');

            case 'archiveSegment':
                return `segment ${json['info']?.['number']}: revisions ${json['info']?.['fromRevision']} to ${json['info']?.['toRevision']}`;

            case 'archiveSegments':
                return `${plural(json.length, 'segment')}`;

            case 'epoch':
                return `epoch ${json['epoch']}, ${json['status']}`;

            case 'epochs':
                return json.map(item => `epoch ${item['epoch']} (${item['status']})`).join(', ');

            case 'changeSet':
                return i18n(json['description']) ?? String(json['@id']);

            case 'keyStatement':
                return `of ${json['roamingNetworkOperatorId']} of ${json['roamingNetworkId']}: ${plural(json['identityKeys']?.length ?? 0, 'identity key')}, minConsensus ${json['minConsensus']}`;

            case 'keyStatements': {
                const list = json['keyStatements'];
                return `${plural(list.length, 'statement')}${list.length ? ` of ${list[0]['roamingNetworkOperatorId']} of ${list[0]['roamingNetworkId']}, minConsensus ${list.map(item => item['minConsensus']).join(', ')}` : ''}`;
            }

            case 'calibrationCertificate':
                return `${json['@id']} of ${json['item']?.['type'] === 'ChargingStation' ? 'the charging station' : 'the energy meter'} ${json['item']?.['id']}, by ${json['calibrationLaboratoryId']}`;

            case 'certificateOfConformity':
                return `${json['@id']}, module ${json['module']}, ${json['model'] ? `the model ${json['model']['modelId']} of ${json['model']['manufacturerId']}` : `the quality system of ${json['manufacturer']?.['manufacturerId']}`}, by ${json['conformityAssessmentBodyId']}`;

            case 'declarationOfConformity':
                return `${json['@id']}, the model ${json['model']?.['modelId']} of ${json['model']?.['manufacturerId']}`;

            default:
                return '';

        }

    }
    catch {
        return '';
    }

}


/**
 * The text of the trust anchor a document holds, as the settings take it: its QR code or URL, or its JSON; undefined where
 * it holds none the library reads.
 */
export function trustAnchorTextOf(document) {

    if (document.type !== 'trustAnchor')
        return undefined;

    const text = typeof document.json === 'string'           ? document.json
               : typeof document.json['qrCode'] === 'string' ? document.json['qrCode']
               :                                               document.text.trim();

    try {
        if (text.startsWith('{'))
            TrustAnchor.fromJSON(JSON.parse(text));
        else
            TrustAnchor.parse(text);
        return text;
    }
    catch {
        return undefined;
    }

}


/** Kinds of documents the page knows, and does not check: why not, for people. */
const NOT_CHECKED = {
    offerProof:          'the validator does not check proofs of charging tariff offers yet',
    absenceProof:        'it gives no charging station completely, and the validator does not check proofs of anything else, as of absence, yet',
    roamingNetwork:      'it is a version of a roaming network without its commit, which nothing signs',
    changeSet:           'a change set is checked with its commit, and this one came without',
    party:               'a party is checked in the version of its roaming network, and this one came without',
    epoch:               'nothing signs an epoch as a server states it: the epochs follow from the history',
    epochs:              'nothing signs the epochs as a server states them: they follow from the history',
    archiveSegmentInfo:  'the entries of an archive are checked as the list a server gives, and this one came alone',
};

/**
 * Why nothing of a document was checked, in words that go on a sentence; undefined where the analysis takes it, or where it
 * is one of the settings. Without this, a document the page can not check would hide behind the verdict on the others.
 */
export function whyNotChecked(document) {

    if (document.type === 'failed')
        return `it did not load: ${document.error}`;

    if (document.error !== undefined)
        return `it is no JSON: ${document.error}`;

    if (document.type === 'unknown')
        return 'the validator does not know this kind of document';

    if (document.type === 'trustAnchor')
        return trustAnchorTextOf(document) === undefined ? 'it holds no trust anchor WWCP_POI.TS reads' : undefined;

    // The epochs a server was asked for tell the page what else to ask it for: nothing rests on them.
    if (document.origin === 'http' && (document.type === 'epoch' || document.type === 'epochs'))
        return undefined;

    return NOT_CHECKED[document.type];

}


let nextId = 1;

/**
 * The documents loaded, each read as POI reads JSON: decimals stay decimals. A document is the text it came as, its JSON,
 * its type and where it came from.
 */
export class DocumentPool {

    constructor() {
        this.documents = [];
    }

    get size() {
        return this.documents.length;
    }

    /** Adds a document given as text; returns it, with `error` set where it is no JSON and no trust anchor. */
    addText(name, text, origin, extra = {}) {

        const trimmed = text.trim();
        let json;
        let error;

        if (trimmed.startsWith(TRUST_ANCHOR_QR_PREFIX) || /^https?:\/\/\S+$/i.test(trimmed))
            json = trimmed;
        else {
            try {
                json = parseJSON(trimmed);
            }
            catch (e) {
                error = e instanceof Error ? e.message : String(e);
            }
        }

        const type = error === undefined ? classify(json) : 'unknown';

        const document = {
            id:       nextId++,
            name,
            origin,
            size:     new TextEncoder().encode(text).length,
            text,
            json,
            type,
            label:    TYPE_LABELS[type] ?? type,
            summary:  error === undefined ? summarize(type, json) : '',
            error,
            ...extra,
        };

        this.documents.push(document);

        return document;

    }

    /** Replaces the text of a document, e.g. after the user edited it to see what the verification says then. */
    replaceText(document, text) {
        const index        = this.documents.indexOf(document);
        const { id, name, origin, url, description } = document;
        const originalText = document.originalText ?? document.text;
        this.documents.splice(index, 1);
        const replaced = this.addText(name, text, origin, { url, description, edited: true, originalText });
        this.documents.splice(this.documents.indexOf(replaced), 1);
        this.documents.splice(index, 0, { ...replaced, id });
        return this.documents[index];
    }

    /** Restores an edited document to the text it was loaded with. */
    revertText(document) {
        if (document.originalText === undefined)
            return document;
        const index = this.documents.indexOf(document);
        const { id, name, origin, url, description, originalText } = document;
        this.documents.splice(index, 1);
        const restored = this.addText(name, originalText, origin, { url, description });
        this.documents.splice(this.documents.indexOf(restored), 1);
        this.documents.splice(index, 0, { ...restored, id });
        return this.documents[index];
    }

    /** Records a request that gave no document, so that the user sees what was asked and why it failed. */
    addFailure(name, origin, error, extra = {}) {
        const document = { id: nextId++, name, origin, size: 0, json: undefined, type: 'failed', label: 'Not loaded', summary: '', error, ...extra };
        this.documents.push(document);
        return document;
    }

    ofType(...types) {
        return this.documents.filter(document => document.error === undefined && types.includes(document.type));
    }

    describe(document) {
        return `${document.label}${document.summary ? ' — ' + document.summary : ''} (${formatBytes(document.size)})`;
    }

}
