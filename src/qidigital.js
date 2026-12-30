/*
 * QI-Digital (example A14 of WWCP_POI): the papers of what charges - digital calibration certificates, certificates of
 * conformity and declarations of conformity - checked against the head of the roaming network and against each other.
 */

import {
    DigitalCalibrationCertificate, DigitalCertificateOfConformity, DigitalDeclarationOfConformity, isArray, isObject,
} from '@open-charging-cloud/wwcp-poi';

import { message } from './util.js';


const QI_DIGITAL = {
    calibrationCertificate:   { parse: (text) => DigitalCalibrationCertificate.parseText(text),  what: 'digital calibration certificate' },
    certificateOfConformity:  { parse: (text) => DigitalCertificateOfConformity.parseText(text), what: 'digital certificate of conformity' },
    declarationOfConformity:  { parse: (text) => DigitalDeclarationOfConformity.parseText(text), what: 'digital declaration of conformity' },
};

/** The EVSE or charging station that holds an energy meter or is a charging station of the given identification, at runtime. */
function holderOfItem(network, item) {
    for (const operator of isArray(network.effectiveContent['chargingStationOperators']) ? network.effectiveContent['chargingStationOperators'] : [])
        for (const pool of isArray(operator['chargingPools']) ? operator['chargingPools'] : [])
            for (const station of isArray(pool['chargingStations']) ? pool['chargingStations'] : []) {
                if (item.type === 'ChargingStation' && String(station['@id']).replaceAll('*', '').toUpperCase() === item.id.replaceAll('*', '').toUpperCase())
                    return { type: 'ChargingStation', id: String(station['@id']), path: [ { array: 'chargingStationOperators', id: String(operator['@id']) }, { array: 'chargingPools', id: String(pool['@id']) }, { array: 'chargingStations', id: String(station['@id']) } ] };
                for (const evse of isArray(station['EVSEs']) ? station['EVSEs'] : [])
                    if (isObject(evse['energyMeter']) && String(evse['energyMeter']['@id']).toUpperCase() === item.id.toUpperCase())
                        return { type: 'EVSE', id: String(evse['@id']), meter: evse['energyMeter'],
                                 path: [ { array: 'chargingStationOperators', id: String(operator['@id']) }, { array: 'chargingPools', id: String(pool['@id']) }, { array: 'chargingStations', id: String(station['@id']) }, { array: 'EVSEs', id: String(evse['@id']) } ] };
            }
    return undefined;
}

/**
 * Reads every QI-Digital document as WWCP_POI reads it, checks it against the head of the network - signed by a key of its
 * issuer, a party of the network, that may sign it, valid when it signed and at `at`; its notified body, model and item
 * those of the network, the item as it is at runtime - and against each other: a declaration against the certificates it
 * names, a certificate against the item of a calibration certificate it covers.
 */
export function analyzeQIDigital(pool, report, at, issue) {

    const network = report.head?.version.network;

    for (const document of pool.ofType('calibrationCertificate', 'certificateOfConformity', 'declarationOfConformity')) {

        const result = { document, kind: document.type, relations: [] };
        report.qiDigital.push(result);

        try {
            result.doc = QI_DIGITAL[document.type].parse(document.text);
        }
        catch (e) {
            result.ok = false;
            result.error = message(e);
            issue('error', `The ${QI_DIGITAL[document.type].what} '${document.name}' is refused as it is read: ${message(e)}`, document);
            continue;
        }

        if (network === undefined) {
            result.ok = undefined;
            result.error = 'There is no version of a roaming network to check it against.';
            continue;
        }

        try {
            result.doc.verify(network, at);
            result.ok = true;
            result.checkedAgainst = { epoch: report.head.epoch, revision: report.head.version.commit.revision };
        }
        catch (e) {
            result.ok = false;
            result.error = message(e);
            issue('error', `${result.doc.documentText[0].toUpperCase()}${result.doc.documentText.slice(1)} does not verify against the head: ${message(e)}`, document);
        }

        if (result.kind === 'calibrationCertificate')
            result.holder = holderOfItem(network, result.doc.item);

    }

    const of = (kind) => report.qiDigital.filter(item => item.kind === kind && item.doc !== undefined);

    // A declaration names the certificates of its notified bodies: each must be one it can be checked against.
    for (const declaration of of('declarationOfConformity'))
        for (const body of declaration.doc.notifiedBodies) {
            if (body.certificateId === undefined)
                continue;
            const certificate = of('certificateOfConformity').find(item => item.doc.id === body.certificateId);
            if (certificate === undefined) {
                declaration.relations.push({ label: `Names the certificate ${body.certificateId} of ${body.conformityAssessmentBodyId} (module ${body.module ?? '?'})`, ok: undefined, detail: 'not among the documents' });
                continue;
            }
            try {
                declaration.doc.verifyCertificate(certificate.doc);
                declaration.relations.push({ label: `The certificate ${body.certificateId} of ${body.conformityAssessmentBodyId} is the one it names: module ${body.module ?? '?'}, its model and legislation`, ok: true, ref: certificate.document });
            }
            catch (e) {
                declaration.relations.push({ label: `The certificate ${body.certificateId} it names`, ok: false, detail: message(e), ref: certificate.document });
            }
        }

    // A certificate covers what was calibrated: of its model and versions, or of a manufacturer whose quality system it approves.
    for (const certificate of of('certificateOfConformity'))
        for (const calibration of of('calibrationCertificate')) {
            try {
                certificate.doc.cover(calibration.doc.item);
                certificate.relations.push({ label: `Covers ${calibration.doc.item.text}, which ${calibration.doc.id} calibrated`, ok: true, ref: calibration.document });
                calibration.relations.push({ label: `${certificate.doc.id} (module ${certificate.doc.module}) covers its item`, ok: true, ref: certificate.document });
            }
            catch (e) {
                // Not a fault: another certificate may cover it. Shown, not counted.
                certificate.relations.push({ label: `Does not cover ${calibration.doc.item.text}`, ok: undefined, detail: message(e), ref: calibration.document });
            }
        }

}
