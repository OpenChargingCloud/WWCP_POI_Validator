/*
 * Generates the Saale-Unstrut test network: a small roaming network of WWCP POI 3 whose history branches, so that the
 * validator shows how the head is chosen among the tips (SPECIFICATION.md 5.3, 7.2).
 *
 *   node tools/generate-demo-branches.mjs
 *
 * After checkpoint 0, three servers take different commits:
 *
 *   - the Saale server and the Unstrut server each take a commit signed by the quorum of the roaming network operator; they
 *     do not conflict, and the Saale server publishes their merge and a commit on top of it;
 *   - the Unstrut server takes another commit of the quorum on that merge, which nobody merged yet: a history holding both
 *     tips merges them itself, as they do not conflict;
 *   - the Burgenland server takes five commits signed by one holder of the operator alone, among them another price of a
 *     tariff the Saale server changed: a branch that conflicts, at a higher revision than the head, and that no quorum backs.
 *
 * The head is the merge of the two branches of the quorum: the branch of the Burgenland server, though longer, can not
 * displace it. Everything is deterministic, so that running it again writes the same bytes; the ETags, identifications,
 * merges and signature inputs are calculated by WWCP_POI.TS itself, and at the end the history is replayed with it from the
 * trust anchor: what is written verifies as described, or nothing is written.
 *
 * The keys are test keys of seeds in this file: never trust them for anything.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as POI from '@open-charging-cloud/wwcp-poi';
import { CoseCurves, CoseKey, algorithmByName, signWith } from '@vanaheimr/cose';


const TARGET   = join(import.meta.dirname, '..', 'demo', 'branches');
const RN_ID    = 'SU';
const RNO_ID   = 'SUNO';
const SERVER   = `https://poi.example/RNs/${RN_ID}`;
const encoder  = new TextEncoder();

const seedOf = (text) => POI.hash('sha256', encoder.encode(`wwcp-poi-validator branches network: ${text}`));

let clock = Date.parse('2026-11-02T08:00:00.000Z');
const now     = () => new Date(clock).toISOString();
const advance = (minutes) => { clock += minutes * 60_000; return now(); };


//  ------------------------------------------------------------------
//  Keys
//  ------------------------------------------------------------------

const ALGORITHMS = {
    ES256:    { curve: CoseCurves.P256,    make: (seed) => CoseKey.fromPrivateScalar(CoseCurves.P256, seed) },
    Ed25519:  { curve: CoseCurves.Ed25519, make: (seed) => CoseKey.fromOkpPrivateKey(CoseCurves.Ed25519, seed) },
};

function makeKey(name, algorithm, extra = {}) {
    const { curve, make } = ALGORITHMS[algorithm];
    const pair = make(seedOf(name));
    const pub  = pair.publicKey();
    const json = { '@id': POI.toHex(pub.thumbprint('sha256')), key: POI.toBase64(pub.toBytes()), ...extra };
    return { name, algorithm, curve, pair, json, id: json['@id'] };
}

const sign = (key, bytes) => POI.toBase64(signWith(algorithmByName(key.algorithm), key.curve, bytes, key.pair.privateKeyBytes()));

const byId = (left, right) => left['@id'] < right['@id'] ? -1 : left['@id'] > right['@id'] ? 1 : 0;

const KEY_VALIDITY = '2028-11-01T00:00:00.000Z';

const HOLDERS = [
    { holder: 'Naumburg Trust',  identity: 'Ed25519', signing: 'ES256' },
    { holder: 'Freyburg Trust',  identity: 'ES256',   signing: 'ES256' },
    { holder: 'Merseburg Trust', identity: 'Ed25519', signing: 'ES256' },
];

for (const holder of HOLDERS) {
    holder.identityKey = makeKey(`identity key of ${holder.holder}`, holder.identity, { holder: holder.holder });
    holder.signingKey  = makeKey(`signing key of ${holder.holder}`,  holder.signing,  { notAfter: KEY_VALIDITY, holder: holder.holder, usages: [ 'party' ] });
}

const [ naumburg, freyburg, merseburg ] = HOLDERS;

const WITNESS = { witness: 'witness.naumburg.example', key: makeKey('witness Naumburg', 'Ed25519') };

const OPERATORS = {
    saale:    { id: 'DE*XSA', name: 'Saale Strom (test)',   town: 'Naumburg', lat: 51.1520, lng: 11.8100 },
    unstrut:  { id: 'DE*XSB', name: 'Unstrut Laden (test)', town: 'Freyburg', lat: 51.2130, lng: 11.7700 },
};

for (const operator of Object.values(OPERATORS)) {
    operator.infrastructureKey = makeKey(`infrastructure key of ${operator.id}`, 'ES256', { notAfter: KEY_VALIDITY, usages: [ 'infrastructure' ] });
    operator.tariffKey         = makeKey(`tariff key of ${operator.id}`,         'ES256', { notAfter: KEY_VALIDITY, usages: [ 'priceStatements', 'tariffs' ] });
    operator.identityKey       = makeKey(`identity key of ${operator.id}`,       'Ed25519');
}

const { saale, unstrut } = OPERATORS;


//  ------------------------------------------------------------------
//  The roaming network operator and the content
//  ------------------------------------------------------------------

function rnoOperator(created) {

    const identityKeys = HOLDERS.map(holder => holder.identityKey.json).sort(byId);
    const statement    = { roamingNetworkId: RN_ID, roamingNetworkOperatorId: RNO_ID, identityKeys, minConsensus: 2, signedAt: created, validUntil: '2028-10-31T00:00:00.000Z' };

    const statementContext = POI.CONTEXT_PREFIX + 'roamingNetwork/keyStatement/v3';
    statement.signatures = HOLDERS.map(holder => ({
        algorithm:  holder.identity,
        keyId:      holder.identityKey.id,
        value:      sign(holder.identityKey, POI.canonicalJSONBytes({ ...statement, '@context': statementContext, algorithm: holder.identity, keyId: holder.identityKey.id })),
    }));

    const certificateContext = POI.CONTEXT_PREFIX + 'roamingNetwork/signingKeyCertificate/v2';
    const certificates = HOLDERS.map(holder => {
        const certificate = { roamingNetworkOperatorId: RNO_ID, signingKey: holder.signingKey.json, signedAt: created, algorithm: holder.identity, keyId: holder.identityKey.id };
        certificate.value = sign(holder.identityKey, POI.canonicalJSONBytes({ ...certificate, '@context': certificateContext }));
        return certificate;
    }).sort((left, right) => byId(left.signingKey, right.signingKey));

    return { '@id': RNO_ID, name: { en: 'Saale-Unstrut Network Operator (test)' }, minConsensus: 2, keyStatement: statement, signingKeyCertificates: certificates, identityKeys, created, lastChange: created };

}

const operatorJSON = (operator, created) => ({
    '@id':         operator.id,
    name:          { en: operator.name },
    description:   { en: `A generated charging station operator of the Saale-Unstrut test network, around ${operator.town}.` },
    signingKeys:   [ operator.infrastructureKey.json, operator.tariffKey.json ].sort(byId),
    identityKeys:  [ operator.identityKey.json ],
    created,
    lastChange:    created,
});

const tariffId   = (operator, kind) => `${operator.id}*T_${kind}`;
const templateId = (operator, kind) => `${operator.id}*ET_${kind}`;
const energy     = (price) => [ { priceComponents: [ { type: 'ENERGY', price, stepSize: 1 } ] } ];

const tariffJSON = (operator, kind, price, created) => ({
    '@id': tariffId(operator, kind), name: { en: kind === 'AC' ? 'AC charging' : 'DC charging' }, currency: 'EUR', elements: energy(price), created, lastChange: created,
});

const templateJSON = (operator, kind, created) => ({
    '@id':               templateId(operator, kind),
    name:                { en: kind === 'AC' ? 'AC EVSE, 22 kW' : 'DC EVSE, 150 kW' },
    chargingTariffId:    tariffId(operator, kind),
    currentTypes:        kind === 'AC' ? [ 'AC_ThreePhases' ] : [ 'DC' ],
    maxPower:            kind === 'AC' ? 22000 : 150000,
    chargingConnectors:  [ kind === 'AC' ? { '@id': '1', format: 'SOCKET', type: 'IEC_62196_T2' } : { '@id': '1', format: 'CABLE', type: 'IEC_62196_T2_COMBO' } ],
    created,
    lastChange:          created,
});

function poolJSON(operator, number, name, offset, kinds, created) {
    const stations = kinds.map((kind, index) => ({
        '@id':   `${operator.id}*S${number}${index + 1}`,
        EVSEs:   [ 1, 2 ].map(evse => ({ '@id': `${operator.id}*E${number}${index + 1}*${evse}`, templateIds: [ templateId(operator, kind) ], created, lastChange: created })),
        created,
        lastChange: created,
    }));
    return { '@id': `${operator.id}*P${number}`, name: { en: name }, geoLocation: { lat: operator.lat + offset[0], lng: operator.lng + offset[1] }, chargingStations: stations, created, lastChange: created };
}

const asPOI = (value) => POI.parseJSON(JSON.stringify(value));
const clone = (value) => JSON.parse(JSON.stringify(value));
const ordinal = (left, right) => left < right ? -1 : left > right ? 1 : 0;

function insertOrdered(array, entity) {
    const index = array.findIndex(item => ordinal(item['@id'], entity['@id']) > 0);
    array.splice(index < 0 ? array.length : index, 0, entity);
}

/** The changes of a change set applied to the content, for the kinds used here; the library checks it afterwards. */
function applyChanges(content, changes, createdAt) {

    const arrays = { ChargingPool: 'chargingPools', ChargingTariff: 'chargingTariffs', EVSETemplate: 'EVSETemplates' };

    for (const change of changes) {

        if (change.kind === 'Add' && change.entityType === 'ChargingStationOperator') {
            content.chargingStationOperators ??= [];
            insertOrdered(content.chargingStationOperators, { ...clone(change.newValue), lastChange: createdAt });
            continue;
        }

        const operator = content.chargingStationOperators.find(item => change.entityId.startsWith(item['@id'] + '*'));

        if (change.kind === 'Add' && arrays[change.entityType]) {
            operator[arrays[change.entityType]] ??= [];
            insertOrdered(operator[arrays[change.entityType]], { ...clone(change.newValue), lastChange: createdAt });
        }
        else if (change.kind === 'UpdateProperty' && arrays[change.entityType]) {
            const entity = operator[arrays[change.entityType]].find(item => item['@id'] === change.entityId);
            entity[change.propertyName] = clone(change.newValue);
            entity.lastChange = createdAt;
        }
        else
            throw new Error(`The generator does not apply ${change.kind} of ${change.entityType}`);

        operator.lastChange = createdAt;

    }

    content.lastChange = createdAt;

}


//  ------------------------------------------------------------------
//  Commits, merges, a checkpoint
//  ------------------------------------------------------------------

const COMMIT_CONTEXT     = POI.CONTEXT_PREFIX + 'roamingNetwork/commit/v3';
const CHECKPOINT_CONTEXT = POI.CONTEXT_PREFIX + 'roamingNetwork/checkpoint/v1';

const versions = new Map();   // commit id → { network, content, commit }
const etagsOf  = (network) => network.eTags().map(eTag => POI.etagToJSON(eTag));
const roleSignature = (signature) => ({ ...signature, signedAt: Date.parse(signature.signedAt), json: { signedAt: signature.signedAt } });

function commitSignatures(commit, holders) {
    const parsed = POI.Commit.parse(asPOI(commit));
    return holders.map(holder => {
        const signature = { role: 'roamingNetworkOperator', signer: RNO_ID, signedAt: advance(0.01), algorithm: holder.signing, keyId: holder.signingKey.id };
        return { ...signature, value: sign(holder.signingKey, parsed.signingBytes(roleSignature(signature))) };
    });
}

function genesis() {

    const created = now();
    const content = {
        '@id':        RN_ID,
        '@context':   POI.ROAMING_NETWORK_CONTEXT,
        name:         { en: 'Saale-Unstrut Test Network' },
        description:  { en: 'A generated test network of WWCP POI 3 whose history branches: three servers took different commits, and the head is chosen among the tips (5.3).' },
        operator:     rnoOperator(created),
        created,
        lastChange:   created,
    };

    const network = POI.RoamingNetwork.parse(asPOI(content));
    const body    = { roamingNetworkId: RN_ID, revision: 0, eTags: etagsOf(network) };
    const id      = POI.toHex(POI.hash('sha256', POI.canonicalJSONBytes(asPOI({ '@context': COMMIT_CONTEXT, ...body }))));
    const commit  = { '@id': id, '@context': COMMIT_CONTEXT, ...body };

    advance(1);
    commit.signatures = commitSignatures(commit, HOLDERS);
    versions.set(id, { network, content, commit });

    return { timestamp: now(), commit, roamingNetwork: { ...content, eTags: network.eTags().map(eTag => POI.etagToJSON(eTag, 'base64')) } };

}

/** A commit on the given parent: its change set signed by its owners, the commit by the given holders of the operator. */
function commit(parent, description, changes, signers, holders, minutes) {

    const head      = versions.get(parent['@id']);
    const createdAt = advance(minutes);
    const content   = clone(head.content);

    applyChanges(content, changes, createdAt);

    const network = POI.RoamingNetwork.parse(asPOI(content));
    const fields  = {
        roamingNetworkId:  RN_ID,
        createdAt,
        description:       { en: description },
        changes,
        beforeETags:       head.network.changeSetETags().map(eTag => POI.etagToJSON(eTag)),
        afterETags:        network.changeSetETags().map(eTag => POI.etagToJSON(eTag)),
    };

    const changeSet = { '@id': POI.changeSetIdentification(asPOI(fields)), ...fields };
    const parsed    = POI.ChangeSet.parse(asPOI(changeSet));
    changeSet.signatures = signers.map(key => ({ algorithm: key.algorithm, keyId: key.id, value: sign(key, parsed.signingBytes({ algorithm: key.algorithm, keyId: key.id })) }));

    if (!POI.applyChangeSet(head.network, POI.ChangeSet.parse(asPOI(changeSet))).matchesCommitETags(network.eTags()))
        throw new Error(`'${description}': the library calculates another version`);

    const body = { roamingNetworkId: RN_ID, revision: head.commit.revision + 1, eTags: etagsOf(network), parentIds: [ head.commit['@id'] ] };
    const { signatures: _, ...unsigned } = changeSet;
    const id   = POI.toHex(POI.hash('sha256', POI.canonicalJSONBytes(asPOI({ '@context': COMMIT_CONTEXT, ...body, changeSet: unsigned }))));
    const json = { '@id': id, '@context': COMMIT_CONTEXT, ...body, changeSet };

    advance(0.5);
    json.signatures = commitSignatures(json, holders);
    versions.set(id, { network, content, commit: json });

    console.log(`revision ${body.revision} '${id.slice(0, 8)}': ${description} — signed by ${holders.length} of the holders`);
    return json;

}

/** The merge of two commits, as the library merges them (5.3): deterministic and unsigned. */
function merge(left, right) {

    const commits  = new Map([ ...versions.entries() ].map(([ id, version ]) => [ id, POI.Commit.parse(asPOI(version.commit)) ]));
    const networks = new Map([ ...versions.entries() ].map(([ id, version ]) => [ id, version.network ]));
    const outcome  = POI.tryMergeCommits(commits, networks, commits.get(left['@id']), commits.get(right['@id']));

    if (outcome.status !== 'merged' || outcome.commit === undefined)
        throw new Error(`The commits '${left['@id']}' and '${right['@id']}' conflict: ${outcome.conflicts?.map(item => item.description).join(' ')}`);

    const json = JSON.parse(POI.canonicalJSON(outcome.commit.json));
    versions.set(json['@id'], { network: outcome.network, content: JSON.parse(POI.canonicalJSON(outcome.network.content)), commit: json });

    console.log(`revision ${json.revision} '${json['@id'].slice(0, 8)}': the merge of '${left['@id'].slice(0, 8)}' and '${right['@id'].slice(0, 8)}'`);
    return json;

}

/** The checkpoint of a commit of the line from the genesis: signed by the quorum of the operator and the witness (10). */
function checkpoint(of) {

    const included  = [];
    for (let id = of['@id']; id !== undefined; id = versions.get(id).commit.parentIds?.[0])
        included.unshift(POI.Commit.parse(asPOI(versions.get(id).commit)));

    const content = {
        roamingNetworkId:  RN_ID,
        epoch:             1,
        sequence:          0,
        commitId:          of['@id'],
        revision:          of.revision,
        eTags:             of.eTags,
        commits:           { '@merkleRoot': POI.toHex(POI.commitsRoot(included, 'sha256')), '@size': included.length },
        createdAt:         advance(20),
    };

    const id     = POI.toHex(POI.hash('sha256', POI.canonicalJSONBytes(asPOI({ '@context': CHECKPOINT_CONTEXT, ...content }))));
    const json   = { '@id': id, '@context': CHECKPOINT_CONTEXT, ...content };
    const parsed = POI.Checkpoint.parse(asPOI(json));

    json.signatures = [ ...HOLDERS.map(holder => ({ holder, key: holder.signingKey, role: 'roamingNetworkOperator', signer: RNO_ID })),
                        { key: WITNESS.key, role: 'witness', signer: WITNESS.witness } ].map(({ key, role, signer }) => {
        const signature = { role, signer, signedAt: advance(0.5), algorithm: key.algorithm, keyId: key.id };
        return { ...signature, value: sign(key, parsed.signingBytes(roleSignature(signature))) };
    });

    console.log(`checkpoint 0: revision ${content.revision}, ${included.length} commits`);
    return json;

}


//  ------------------------------------------------------------------
//  The story
//  ------------------------------------------------------------------

const quorum = [ naumburg, freyburg ];
const others = [ freyburg, merseburg ];

const genesisSnapshot = genesis();
const root            = genesisSnapshot.commit;

const joined = commit(root, 'Two charging station operators join the network',
                      Object.values(OPERATORS).map(operator => ({ kind: 'Add', entityType: 'ChargingStationOperator', entityId: operator.id, newValue: operatorJSON(operator, advance(0)) })),
                      [ naumburg.signingKey, freyburg.signingKey, ...Object.values(OPERATORS).map(operator => operator.identityKey) ], HOLDERS, 60 * 24);

const tariffs = commit(joined, 'The tariffs and EVSE templates of both operators',
                       Object.values(OPERATORS).flatMap(operator => [ 'AC', 'DC' ].flatMap(kind => [
                           { kind: 'Add', entityType: 'ChargingTariff', entityId: tariffId(operator, kind), newValue: tariffJSON(operator, kind, kind === 'AC' ? 0.49 : 0.59, advance(0)) },
                           { kind: 'Add', entityType: 'EVSETemplate',   entityId: templateId(operator, kind), newValue: templateJSON(operator, kind, advance(0)) } ])),
                       Object.values(OPERATORS).flatMap(operator => [ operator.tariffKey, operator.infrastructureKey ]), HOLDERS, 60 * 8);

const checkpoint0 = checkpoint(tariffs);

const tariffOf = (version, operator, kind) => versions.get(version['@id']).content.chargingStationOperators.find(item => item['@id'] === operator.id).chargingTariffs.find(item => item['@id'] === tariffId(operator, kind)).elements;
const priceChange = (version, operator, kind, price) => ({ kind: 'UpdateProperty', entityType: 'ChargingTariff', entityId: tariffId(operator, kind), propertyName: 'elements', oldValue: tariffOf(version, operator, kind), newValue: energy(price) });
const poolsAdded  = (operator, pools) => pools.map(pool => ({ kind: 'Add', entityType: 'ChargingPool', entityId: pool['@id'], newValue: pool }));

// The Saale server and the Unstrut server, each with the quorum.
const saale3 = commit(tariffs, `${saale.name}: DC charging at 0.62 EUR/kWh`, [ priceChange(tariffs, saale, 'DC', 0.62) ], [ saale.tariffKey ], quorum, 60 * 30);

const unstrut3 = commit(tariffs, `${unstrut.name}: two charging pools in Freyburg`,
                        poolsAdded(unstrut, [ poolJSON(unstrut, 1, 'Freyburg Markt', [ 0.001, 0.002 ], [ 'AC', 'AC' ], advance(0)), poolJSON(unstrut, 2, 'Freyburg Sektkellerei', [ -0.004, 0.006 ], [ 'DC' ], advance(0)) ]),
                        [ unstrut.infrastructureKey ], others, 60 * 2);

// The Saale server merges them, and goes on.
const merged4 = merge(saale3, unstrut3);
advance(60);

const saale5 = commit(merged4, `${saale.name}: a charging pool at Naumburg Dom`,
                      poolsAdded(saale, [ poolJSON(saale, 1, 'Naumburg Dom', [ 0.002, -0.003 ], [ 'AC', 'DC' ], advance(0)) ]),
                      [ saale.infrastructureKey ], quorum, 60 * 5);

// The Unstrut server goes on from the merge as well: nobody merged the two yet.
const unstrut5 = commit(merged4, `${unstrut.name}: AC charging at 0.45 EUR/kWh`, [ priceChange(merged4, unstrut, 'AC', 0.45) ], [ unstrut.tariffKey ], others, 60 * 3);

// The Burgenland server: one holder of the operator alone signs, and the Saale DC tariff gets another price.
const burgenland = [ merseburg ];
let side = tariffs;
side = commit(side, `${saale.name}: DC charging at 0.79 EUR/kWh`, [ priceChange(side, saale, 'DC', 0.79) ], [ saale.tariffKey ], burgenland, 60 * 31);
side = commit(side, `${saale.name}: AC charging at 0.55 EUR/kWh`, [ priceChange(side, saale, 'AC', 0.55) ], [ saale.tariffKey ], burgenland, 60 * 2);
side = commit(side, `${unstrut.name}: DC charging at 0.69 EUR/kWh`, [ priceChange(side, unstrut, 'DC', 0.69) ], [ unstrut.tariffKey ], burgenland, 60 * 2);
side = commit(side, `${saale.name}: a charging pool at Bad Koesen`,
              poolsAdded(saale, [ poolJSON(saale, 9, 'Bad Koesen Gradierwerk', [ 0.03, -0.09 ], [ 'AC' ], advance(0)) ]),
              [ saale.infrastructureKey ], burgenland, 60 * 2);
side = commit(side, `${unstrut.name}: a charging pool at Laucha`,
              poolsAdded(unstrut, [ poolJSON(unstrut, 9, 'Laucha Glockenmuseum', [ -0.05, -0.05 ], [ 'AC' ], advance(0)) ]),
              [ unstrut.infrastructureKey ], burgenland, 60 * 2);
const burgenland7 = side;

const recordedAt = advance(60);


//  ------------------------------------------------------------------
//  Replay with the library, from the trust anchor alone
//  ------------------------------------------------------------------

const anchor = POI.TrustAnchor.create(RN_ID, [ SERVER ], HOLDERS.map(holder => holder.identityKey.id), 2, genesisSnapshot.roamingNetwork.name);
const witnessesJSON = [ { witness: WITNESS.witness, key: { '@id': WITNESS.key.id, key: WITNESS.key.json.key } } ];

const saaleServer      = [ saale3, merged4, saale5 ];
const unstrutServer    = [ unstrut3, unstrut5 ];
const burgenlandServer = [ ...versions.values() ].map(version => version.commit).filter(json => json.revision >= 3 && json.signatures?.length === 1);

{
    const witnesses = POI.parseTrustedWitnesses(asPOI(witnessesJSON));
    const trust     = POI.OperatorTrust.of(anchor, POI.RoamingNetwork.parse(asPOI(genesisSnapshot.roamingNetwork)), recordedAt);
    const quorumOf  = new Map();

    // A commit of one holder alone is taken, not backed by the quorum (5.3): the verifier counts the holders, refuses none.
    const history = POI.History.fromSnapshot(asPOI(genesisSnapshot), {
        unanchored: true,
        verifyCommit: (c) => {
            try {
                trust.verifyOperatorSignatures(c.signatures, (s, k) => c.verifySignature(s, k), 'the commit');
                quorumOf.set(c.id, true);
            }
            catch {
                quorumOf.set(c.id, false);
            }
        },
        verifyCheckpoint: (c) => POI.verifyCheckpointSignatures(c, trust, { witnesses, requiredWitnesses: 1 }).verified,
    });

    history.appendAll([ joined, tariffs ].map(asPOI));
    history.takeCheckpoint(asPOI(checkpoint0));
    const rest = [ ...saaleServer, ...unstrutServer, ...burgenlandServer ].sort((left, right) => left.revision - right.revision || ordinal(left['@id'], right['@id']));
    history.appendAll(rest.map(asPOI));

    const head  = history.head;
    const tips  = history.tips.map(version => version.commit.id);
    const fails = [];
    if (tips.length !== 2 || tips[1] !== burgenland7['@id'])
        fails.push(`the tips are ${tips.join(', ')}`);
    if (head.commit.revision !== 6 || [ ...head.commit.parentIds ].sort().join() !== [ saale5['@id'], unstrut5['@id'] ].sort().join())
        fails.push(`the head is revision ${head.commit.revision}, '${head.commit.id}'`);
    if (history.conflicts.length === 0)
        fails.push('the branch of the Burgenland server does not conflict');
    if (burgenlandServer.some(json => quorumOf.get(json['@id']) !== false) || [ ...saaleServer, ...unstrutServer ].some(json => json.signatures !== undefined && quorumOf.get(json['@id']) !== true))
        fails.push('the quorum is not where it should be');
    if (fails.length > 0)
        throw new Error(`The history is not the one described: ${fails.join('; ')}`);

    console.log(`Replayed: the head is the merge at revision ${head.commit.revision}, '${head.commit.id.slice(0, 8)}'; the Burgenland branch at revision ${burgenland7.revision} conflicts and stays a tip.`);
}


//  ------------------------------------------------------------------
//  Write the demo
//  ------------------------------------------------------------------

rmSync(TARGET, { recursive: true, force: true });
mkdirSync(TARGET, { recursive: true });

const files = [];
const write = (name, value, description) => {
    writeFileSync(join(TARGET, name), JSON.stringify(value, null, 2) + '\n');
    files.push({ path: name, description });
};

write('SU-genesis.json', genesisSnapshot, 'Snapshot of the genesis: revision 0, the roaming network SU, its operator SUNO and the key statement of its three holders');
write('SU-commits-since-genesis.json', [ joined, tariffs ], 'Commits 1 and 2: the operators join, their tariffs and EVSE templates');
write('SU-checkpoint-0.json', checkpoint0, 'Checkpoint 0, revision 2, signed by the quorum of the operator and a witness');
write('SU-commits-saale-server.json', saaleServer, 'The Saale server: a DC tariff, the merge with the Unstrut server, a pool — signed by the quorum, the merge unsigned');
write('SU-commits-unstrut-server.json', unstrutServer, 'The Unstrut server: two pools, an AC tariff on the merge — signed by the quorum');
write('SU-commits-burgenland-server.json', burgenlandServer, 'The Burgenland server: five commits up to revision 7 signed by one holder alone, another DC tariff of Saale Strom among them');

const manifest = {
    id:            'branches',
    title:         'Saale-Unstrut, a history that branches',
    description:   'A small generated network whose history branches after checkpoint 0. Two servers take commits of the quorum of the operator; one publishes their merge, ' +
                   'and two later tips are merged by the history itself. A third server takes five commits signed by one holder alone, one of them conflicting: ' +
                   `its branch reaches revision ${burgenland7.revision}, higher than the head, and can not displace it, as no quorum backs it (5.3, 7.2).`,
    source:        'tools/generate-demo-branches.mjs',
    recordedAt,
    trustAnchor:   anchor.toQRCode(),
    witnesses:     witnessesJSON,
    requiredWitnesses: 1,
    files,
};

writeFileSync(join(TARGET, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

console.log(`Wrote ${files.length} documents to ${TARGET}.`);
