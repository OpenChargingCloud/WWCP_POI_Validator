/*
 * The way of a report from the worker that made it to the page that shows it.
 *
 * postMessage copies a report as it is, references among its parts, maps and bytes included, but for three things: the
 * classes of its objects, functions, and the documents, which the page has already. So the classes are sent by name beside
 * the report and given to the copies again, the functions are left out (a history keeps the ones it checks its commits
 * with, and the page appends none), and of each document only its identification goes, for the page to fill in.
 */

import {
    Attestation, ChangeSet, ChargingStationProof, Checkpoint, CheckpointProof, Commit, CustomerConsent, CustomerConsentReceipt, DCCMeasurementResult,
    DCCResult, DCCStatement, DDoCNotifiedBody, Decimal, DigitalCalibrationCertificate, DigitalCertificateOfConformity, DigitalDeclarationOfConformity,
    EpochProfiles, EVTalerContractTerms, EVTalerCovers, EVTalerRates, EVTalerSettlement, EVTalerSignedMeterValue, EVTalerStep, HistoricalTrustContext,
    History, KeyStatement, NetDecimal, OperatorTrust, POIPublicKey, PricePublicationReceipt, PriceStatement, PriceStatementProof, QIDigitalItem,
    QIDigitalLegislation, QIDigitalManufacturer, QIDigitalModel, QIDigitalPerson, QIDigitalQuantity, QIDigitalSignature, QIDigitalStandard,
    RoamingNetwork, RoamingNetworkOperator, RuntimeStatus, SessionPriceAgreement, SigningKeyCertificate, TrustAnchor, TrustContext, TrustTransition,
    VerifiedTrustTransition,
} from '@open-charging-cloud/wwcp-poi';


/**
 * The classes a report may hold, one by one: with all of the library, the script would carry what the validator never uses,
 * a third more. Where one is missing here, the page makes the report itself (worker.js), and tests/transfer.test.js says so.
 */
const CLASSES = {
    Attestation, ChangeSet, ChargingStationProof, Checkpoint, CheckpointProof, Commit, CustomerConsent, CustomerConsentReceipt, DCCMeasurementResult,
    DCCResult, DCCStatement, DDoCNotifiedBody, Decimal, DigitalCalibrationCertificate, DigitalCertificateOfConformity, DigitalDeclarationOfConformity,
    EpochProfiles, EVTalerContractTerms, EVTalerCovers, EVTalerRates, EVTalerSettlement, EVTalerSignedMeterValue, EVTalerStep, HistoricalTrustContext,
    History, KeyStatement, NetDecimal, OperatorTrust, POIPublicKey, PricePublicationReceipt, PriceStatement, PriceStatementProof, QIDigitalItem,
    QIDigitalLegislation, QIDigitalManufacturer, QIDigitalModel, QIDigitalPerson, QIDigitalQuantity, QIDigitalSignature, QIDigitalStandard,
    RoamingNetwork, RoamingNetworkOperator, RuntimeStatus, SessionPriceAgreement, SigningKeyCertificate, TrustAnchor, TrustContext, TrustTransition,
    VerifiedTrustTransition,
};


/**
 * A key, the one way to the class of the COSE keys inside the keys of WWCP_POI.TS: which copy of the package they are of is
 * the matter of WWCP_POI.TS, another one than that of the validator where it is linked from a checkout.
 */
const ANY_KEY = {
    '@id':  'a5dd6d2f2da95350aee14190ecbd3f6d5bc9c89dd1951babbe11b1bd3e4fd074',
    key:    'owEBIAYhWCAtZujc0RbutmQmNP8ibe2YnDA8uBbfIMdMgTbSVkrvxg==',
};

/** The prototypes of these classes, by the name they are sent as: worker and page are of one script, so they know the same. */
const classes = (() => {
    /** @type {Map<string, any> | undefined} */
    let known;
    return () => {
        if (known === undefined) {
            known = new Map();
            for (const [ name, value ] of Object.entries(CLASSES))
                known.set(name, value.prototype);
            known.set('CoseKey', Object.getPrototypeOf(POIPublicKey.parse(ANY_KEY).key));
        }
        return known;
    };
})();


/**
 * What to post of a report. It takes the report and its documents apart: neither is of use here afterwards. Throws where
 * the report holds something the page could not be given, e.g. an object of a class unknown here.
 */
export function packReport(report, documents) {

    for (const document of documents)
        for (const name of Object.keys(document))
            if (name !== 'id')
                delete document[name];

    const nameOf    = new Map([ ...classes() ].map(([ name, prototype ]) => [ prototype, name ]));
    const instances = new Map();     // name → its objects
    const seen      = new Set();
    const open      = [ report ];

    const visit = (value) => {
        if (value !== null && typeof value === 'object' && !seen.has(value)) {
            seen.add(value);
            open.push(value);
        }
    };

    while (open.length > 0) {

        const value = open.pop();

        if (Array.isArray(value)) {
            value.forEach(visit);
            continue;
        }
        if (value instanceof Map) {
            value.forEach((item, key) => { visit(key); visit(item); });
            continue;
        }
        if (value instanceof Set) {
            value.forEach(visit);
            continue;
        }
        if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date)
            continue;

        const prototype = Object.getPrototypeOf(value);

        if (prototype !== Object.prototype && prototype !== null) {
            const name = nameOf.get(prototype);
            if (name === undefined)
                throw new Error(`An object of the class '${prototype.constructor?.name}' can not be given to the page.`);
            if (!instances.has(name))
                instances.set(name, []);
            instances.get(name).push(value);
        }

        for (const name of Object.keys(value)) {
            const item = value[name];
            if (typeof item === 'function')
                value[name] = undefined;
            else
                visit(item);
        }

    }

    return { report, instances, documents };

}


/** The report of a message `packReport` made, once posted: with its classes again, and with the documents of the page. */
export function unpackReport({ report, instances, documents }, documentsHere) {

    for (const [ name, objects ] of instances) {
        const prototype = classes().get(name);
        for (const object of objects)
            Object.setPrototypeOf(object, prototype);
    }

    const byId = new Map(documentsHere.map(document => [ document.id, document ]));

    for (const document of documents)
        Object.assign(document, byId.get(document.id));

    return report;

}


/** What the worker needs of the documents of a pool: their texts, which it reads itself; not those that never loaded. */
export const packDocuments = (pool) =>
    pool.documents.map(({ id, name, origin, text, type, error }) => ({ id, name, origin, text, type, error }));

/** Fills a pool with the documents `packDocuments` gave, in their order and with their identifications. */
export function unpackDocuments(documents, pool) {
    for (const { id, name, origin, text, type, error } of documents) {
        if (type === 'failed')
            pool.addFailure(name, origin, error, { id });
        else
            pool.addText(name, text, origin, { id });
    }
    return pool;
}
