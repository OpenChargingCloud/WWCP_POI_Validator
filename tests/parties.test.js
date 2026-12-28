/*
 * The tables naming what a roaming network holds - its parties, their children, who owns a change - against those of
 * WWCP_POI.TS: a party the library knows and the page does not would be missing in the tree, its keys unknown and its
 * changes shown as those of another, without anything else failing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CHILD_ARRAYS } from '@open-charging-cloud/wwcp-poi';

import { ownerOfChange } from '../src/analyze.js';
import { ARRAY_LABELS, ARRAY_TYPES, entityTree } from '../src/entities.js';
import { PARTY_LABELS, PARTY_TYPES, keyDirectory } from '../src/keys.js';
import { analyzeDemo } from './helpers.js';


test('Parties: every child array of WWCP_POI.TS has its type and its label, and none is named it does not have', () => {

    const arrays = [ ...new Set(Object.values(CHILD_ARRAYS).flatMap(Object.keys)) ].sort();

    assert.deepEqual(Object.keys(ARRAY_TYPES).sort(),  arrays);
    assert.deepEqual(Object.keys(ARRAY_LABELS).sort(), arrays);

    // The arrays of a roaming network are its parties: each with its keys, and named.
    assert.deepEqual(Object.keys(PARTY_TYPES).sort(), Object.keys(CHILD_ARRAYS.roamingNetwork).sort());
    for (const type of Object.values(PARTY_TYPES))
        assert.notEqual(PARTY_LABELS[type], undefined, type);

});

test('Parties: the roaming network operator adds and removes every party, a party changes its own', () => {

    const before = { content: {}, operator: { id: 'OCC' } };

    for (const entityType of Object.values(PARTY_TYPES)) {
        assert.equal(ownerOfChange({ kind: 'Add',            entityType, entityId: 'X' }, before).type, 'RoamingNetworkOperator');
        assert.equal(ownerOfChange({ kind: 'Remove',         entityType, entityId: 'X' }, before).type, 'RoamingNetworkOperator');
        assert.equal(ownerOfChange({ kind: 'UpdateProperty', entityType, entityId: 'X', propertyName: 'homepage' }, before).type, entityType);
    }

    // But what the operator vets: no laboratory declares itself accredited, no body itself notified (4.1).
    for (const [ entityType, propertyName ] of [ [ 'CalibrationLaboratory', 'accreditations' ], [ 'ConformityAssessmentBody', 'notifiedFor' ], [ 'ConformityAssessmentBody', 'notifiedBodyNumber' ] ])
        assert.equal(ownerOfChange({ kind: 'UpdateProperty', entityType, entityId: 'X', propertyName }, before).id, 'OCC');

});

test('Parties: the calibration laboratory and the certificates of the QA demo, in the tree, with their keys and owners', async () => {

    const report  = await analyzeDemo('qa');
    const network = report.head.version.network;
    const { root, index } = entityTree(network.content);

    const laboratory = index.get('CalibrationLaboratory:EM-LAB');
    assert.deepEqual(laboratory.json.accreditations.map(item => [ item.accreditationBody, item.number ]), [ [ 'DAkkS', 'D-K-12345-01-00' ] ]);
    assert.equal(root.groups.find(group => group.array === 'calibrationLaboratories').label, 'Calibration laboratories');

    // The key that signed the calibration certificate is one of the laboratory.
    const calibration = report.qiDigital.find(item => item.kind === 'calibrationCertificate');
    const { ownerType, ownerId } = keyDirectory(network).get(calibration.doc.signature.keyId);
    assert.deepEqual([ ownerType, ownerId ], [ 'CalibrationLaboratory', 'EM-LAB' ]);

    // The certificates of the PTB are its own, not those of a charging station operator.
    assert.equal(index.get('ConformityCertificate:PTB:2026-0042').parent.id, 'PTB');
    const added = report.epochs[1].steps.flatMap(step => step.commit?.changeSet?.changes ?? []).filter(change => change.entityType === 'ConformityCertificate');
    assert.deepEqual(added.map(change => ownerOfChange(change, network)).map(({ type, id, usage }) => [ type, id, usage ]),
                     Array(2).fill([ 'ConformityAssessmentBody', 'PTB', 'certificates' ]));

});
