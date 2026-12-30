/*
 * What an app checks: the proof of a charging station and the price statements of its EVSEs before charging (8.4 to 8.6,
 * 12.4), the evidence of a session months later (12.4, 10.4), proofs of commits and price statements in checkpoints,
 * attestations of the head, and the archive of compacted commits.
 */

import { CHILD_ARRAYS, etagToText, get, isArray, isObject } from '@open-charging-cloud/wwcp-poi';

import { attrs, badge, button, facts, formatBytes, formatTime, h, i18n, jsonText, jsonView, plural, safeHttpURL, section, shortId } from '../dom.js';
import { offersSessionsURL } from '../payments.js';
import { authenticationModes, emptyState, evTalerMerchant, evTalerName, linkButton, secureDynamicQRCodeChannels, webPaymentPage } from './common.js';
import { priceSummary } from './history.js';
import { qiDigitalCard } from './qidigital.js';


/** The forms of the child arrays of a proof (8.4): complete, pruned, or partial with audit paths. */
function proofStructure(roamingNetwork) {

    const list   = h('ul', 'proof-structure');
    let hashes   = 0;
    let complete = 0;

    const walk = (entity, kind, target, depth) => {

        for (const [ array, childKind ] of Object.entries(CHILD_ARRAYS[kind] ?? {})) {

            const value = get(entity, array);

            if (value === undefined)
                continue;

            const item = h('li', null);

            if (isArray(value)) {
                complete += value.length;
                item.append(h('code', null, array), ' ', badge(`complete: ${value.length}`, 'ok'), ' ', h('span', 'muted', value.map(child => String(child['@id'])).join(', ')));
                const nested = h('ul');
                for (const child of value)
                    if (isObject(child))
                        walk(child, childKind, nested, depth + 1);
                if (nested.childElementCount)
                    item.append(nested);
            }
            else if (isObject(value) && '@leaves' in value) {
                const leaves = isArray(value['@leaves']) ? value['@leaves'] : [];
                const paths  = leaves.reduce((sum, leaf) => Number(sum) + (isObject(leaf) && isArray(leaf['@auditPath']) ? leaf['@auditPath'].length : 0), 0);
                hashes += Number(paths);
                item.append(h('code', null, array), ' ', badge(`partial: ${leaves.length} of ${value['@size']}`, 'info'), ' ',
                            h('span', 'muted', leaves.map(leaf => `${String(leaf['@entity']?.['@id'])} at ${leaf['@index']} (${(leaf['@auditPath'] ?? []).length} hashes)`).join(', ')));
                const nested = h('ul');
                for (const leaf of leaves)
                    if (isObject(leaf['@entity']))
                        walk(leaf['@entity'], childKind, nested, depth + 1);
                if (nested.childElementCount)
                    item.append(nested);
            }
            else if (isObject(value) && '@merkleRoot' in value) {
                hashes++;
                item.append(h('code', null, array), ' ', badge(`pruned: ${value['@size']}`, 'warn'), ' ', h('span', 'muted', 'only its root'));
            }

            target.append(item);

        }

    };

    walk(roamingNetwork, 'roamingNetwork', list, 0);

    return { list, hashes, complete };

}


function evseTable(station, prices) {

    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', null, 'EVSE'), h('th', null, 'Power'), h('th', null, 'Connectors'), h('th', null, 'Energy meter'), h('th', null, 'Tariffs'), h('th', null, 'Price now'))));
    const body = h('tbody');

    for (const evse of station.evses) {
        const id      = String(evse['@id']);
        const meter   = isObject(evse['energyMeter']) ? evse['energyMeter'] : undefined;
        const keys    = isArray(meter?.['publicKeys']) ? meter['publicKeys'] : [];
        const tariffs = station.tariffs.get(id) ?? [];
        const price   = prices?.get(`EVSE:${id}`);
        body.append(h('tr', null,
            h('td', null, h('code', null, id), isArray(evse['currentTypes']) ? h('div', 'muted small', evse['currentTypes'].join(', ')) : null),
            h('td', 'nowrap', evse['maxPower'] !== undefined ? `${(Number(jsonText(evse['maxPower'])) / 1000).toLocaleString('en')} kW` : '—'),
            h('td', null, isArray(evse['chargingConnectors']) ? evse['chargingConnectors'].map(connector => `${connector['type'] ?? '?'}${connector['format'] ? ' ' + String(connector['format']).toLowerCase() : ''}`).join(', ') : '—'),
            h('td', null, meter ? h('span', null, h('code', null, String(meter['@id'])), meter['serialNumber'] ? h('div', 'muted small', `serial ${meter['serialNumber']}`) : null,
                                    keys.length ? h('div', 'muted small', `${plural(keys.length, 'public key')}: `, ...keys.map(key => shortId(String(key['@id']), 8))) : null) : '—'),
            h('td', null, tariffs.length ? h('div', 'stack', ...tariffs.map(tariff => h('span', null, h('code', null, String(tariff['@id'])), i18n(tariff['name']) ? ` · ${i18n(tariff['name'])}` : ''))) : '—'),
            h('td', null, price ? h('span', null, priceSummary(price.statement), h('div', 'muted small', `statement ${price.statement.sequence}, ${formatTime(price.statement.validFrom)} – ${price.statement.validUntil ? formatTime(price.statement.validUntil) : 'next'}`)) : h('span', 'muted', '—')),
        ));
    }

    table.append(body);
    return table;

}


const namedByText = (namedBy) => `${namedBy.entityType === 'ChargingStation' ? 'station' : 'meter'} ${namedBy.entityId}`;

/** The model and versions a certificate is for: `GD-DC300 of GraphDefined, hardware 1.0, firmware 2.5.0`. */
function certificateSubject(certificate) {
    const model        = certificate['chargingStationModel'] ?? certificate['energyMeterModel'];
    const manufacturer = certificate['chargingStationManufacturerId'] ?? certificate['energyMeterManufacturerId'];
    const versions     = (name, values) => isArray(values) && values.length ? `${name} ${values.map(jsonText).join(', ')}` : null;
    return [ `${model ?? '?'} of ${manufacturer ?? '?'}`, versions('hardware', certificate['hardwareRevisions']), versions('firmware', certificate['firmwareVersions']) ].filter(Boolean).join(', ');
}

/** The certificates the station and its meters name (`certificateIds`), as the proof gives them (A13). */
function certificateTable(station) {
    if (station.certificates.length === 0)
        return null;
    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', null, 'Named by'), h('th', null, 'Certificate'), h('th', null, 'For'), h('th', null, 'Issued by'), h('th', null, 'Valid'), h('th', null, 'For this model'))));
    const body = h('tbody');
    for (const item of station.certificates) {
        const certificate = item.certificate;
        const meters      = isArray(certificate['energyMeters']) ? certificate['energyMeters'] : [];
        const documentURL = safeHttpURL(certificate['documentURL']);
        body.append(h('tr', null,
            h('td', null, namedByText(item.namedBy)),
            h('td', null, h('code', null, String(certificate['@id'])), certificate['legislation'] ? h('div', 'muted small', String(certificate['legislation'])) : null,
                          documentURL !== undefined
                              ? h('div', 'small', attrs(h('a', null, 'document'), { href: documentURL, target: '_blank', rel: 'noopener noreferrer' }))
                              : typeof certificate['documentURL'] === 'string'
                                  ? h('div', 'small', h('code', null, certificate['documentURL']))
                                  : null),
            h('td', null, certificateSubject(certificate),
                          meters.length ? h('div', 'muted small', `issued with ${meters.map(meter => `${meter['modelId']} of ${meter['manufacturerId']}`).join(', ')}`) : null,
                          isArray(certificate['verifiedTransparencySoftwareIds']) && certificate['verifiedTransparencySoftwareIds'].length
                              ? h('div', 'muted small', `verifies ${certificate['verifiedTransparencySoftwareIds'].join(', ')}`) : null),
            h('td', null, String(item.body['@id']), item.statedBy === 'RoamingNetworkOperator' ? h('div', 'muted small', 'stated by the roaming network operator in its place') : null),
            h('td', 'small', `${formatTime(certificate['notBefore'])} – ${formatTime(certificate['notAfter'])}`),
            h('td', null, item.forThisModel ? badge('yes', 'ok', 'For the model, the hardware revision and the firmware version of what names it') : badge('no', 'warn', 'Not for the model, hardware revision or firmware version of what names it'))));
    }
    table.append(body);
    return table;
}

/** Who checks the measurements: the releases the station and its meters name, with the certificates proving them (A13). */
function softwareTable(station) {
    if (station.transparencySoftware.length === 0)
        return null;
    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', null, 'Named by'), h('th', null, 'Legal status'), h('th', null, 'Release'), h('th', null, 'Manufacturer'), h('th', null, 'Proven by'))));
    const body = h('tbody');
    for (const item of station.transparencySoftware)
        body.append(h('tr', null,
            h('td', null, namedByText(item.namedBy)),
            h('td', null, item.legalStatus ?? '—'),
            h('td', null, `${i18n(item.release['name']) ?? String(item.release['@id'])} ${jsonText(item.release['version'])}`,
                          item.release['supportUntil'] ? h('div', 'muted small', `supported until ${formatTime(item.release['supportUntil'])}`) : null),
            h('td', null, `${String(item.manufacturer['@id'])}${item.manufacturer['craRole'] ? ` (${item.manufacturer['craRole']})` : ''}`),
            h('td', null, item.certificates.length
                              ? h('div', 'stack', ...item.certificates.map(named => h('span', null, h('code', null, String(named.certificate['@id'])), ' ', named.forThisModel ? badge('for this model', 'ok') : badge('other model', 'warn'))))
                              : h('span', 'muted', 'no certificate names it'))));
    table.append(body);
    return table;
}

/** The hardware revision, firmware version and serial number of the station and its meters, as the proof gives them. */
function versionsOf(station) {
    const rows = [ { what: `station ${String(station.chargingStation['@id'])}`, json: station.chargingStation },
                   ...station.energyMeters.map(meter => ({ what: `meter ${String(meter['@id'])}`, json: meter })) ];
    if (!rows.some(row => row.json['hardwareRevision'] !== undefined || row.json['firmwareVersion'] !== undefined || row.json['serialNumber'] !== undefined))
        return null;
    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', null, 'Device'), h('th', null, 'Model'), h('th', null, 'Hardware'), h('th', null, 'Firmware'), h('th', null, 'Serial number'))));
    const body = h('tbody');
    for (const { what, json } of rows)
        body.append(h('tr', null, h('td', null, what), h('td', null, json['modelId'] ? `${json['modelId']} of ${json['manufacturerId'] ?? '?'}` : '—'),
                              h('td', null, jsonText(json['hardwareRevision'])), h('td', null, jsonText(json['firmwareVersion'])), h('td', null, jsonText(json['serialNumber']))));
    table.append(body);
    return table;
}


/**
 * The key statement a proof gives, evaluated as an app evaluates it before it trusts the keys of an imported trust anchor
 * (TrustContext.evaluate): its signatures, its signers, the quorum of trusted keys and its validity, each apart.
 */
function trustEvaluation(evaluation, showError = true) {
    const aspect = (status, label, title) => h('span', null, badge(status, status === 'valid' ? 'ok' : 'error', title), ` ${label} `);
    return h('div', null,
        h('h4', null, 'Its key statement, against the keys trusted'),
        h('p', null,
            aspect(evaluation.signatures, 'signatures', 'Every signature of the key statement verifies'),
            aspect(evaluation.signers, 'signers', 'Its signers are holders the trust anchor names, with keys valid when they signed'),
            aspect(evaluation.quorum, 'quorum', 'Trusted keys of as many holders as the larger quorum signed it'),
            aspect(evaluation.validity, 'validity', 'It is valid at the time checked'),
            h('span', 'muted small', `${plural(evaluation.trustedHolderCount, 'holder')} trusted, ${evaluation.requiredConsensus} required`)),
        showError && evaluation.verificationError ? h('p', 'error-text', evaluation.verificationError) : null);
}

/** The keys of the operator that may sign charging documents of its EVSEs (chargeTransparencyRecords), or why none may. */
function documentKeysPart(result) {
    const keys = result.documentKeys?.keys ?? [];
    return h('div', null,
        h('h4', null, 'Keys for charging documents'),
        keys.length ? h('ul', 'statements', ...keys.map(key => h('li', null, shortId(key.id, 16), h('span', 'muted small', ` ${key.algorithm}, ${key.keyUsage.length ? key.keyUsage.join(', ') : 'any usage'}`)))) : null,
        result.documentKeysError ? h('p', 'muted', result.documentKeysError) : null,
        h('p', 'note', 'Which keys of the operator may sign documents of a charging session at its EVSEs, e.g. its transparency records: a signing key with the usage chargeTransparencyRecords, or one restricted to no usage; a key only for prices may not (WWCP_POI.TS, verifyChargingDocumentKeys).'));
}

/** How the EVSEs of a verified station are paid for with EV Taler: the merchant its proof gives, and each EVSE's tariff. */
function evTalerSection(evTaler, code) {

    const offersURL = evTaler.merchant?.offersURL;

    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', null, 'EVSE'), h('th', null, 'EV Taler tariff'), h('th', null, 'Paid with'), offersURL !== undefined ? h('th', null, 'Offers asked for at') : null)));
    table.append(h('tbody', null, ...evTaler.evses.map(({ evseId, tariff, exchanges }) => h('tr', null,
        h('td', null, h('code', null, evseId)),
        h('td', null, tariff ? h('span', null, h('code', null, String(tariff['@id'])), i18n(tariff['name']) ? ` · ${i18n(tariff['name'])}` : '', ` · ${String(tariff['currency'])}`) : h('span', 'muted', 'none')),
        h('td', null, exchanges.length ? h('div', 'stack', ...exchanges.map(exchange => h('span', null, badge(evTalerName(exchange), 'ok')))) : h('span', 'muted', 'not with EV Taler')),
        offersURL !== undefined ? h('td', null, exchanges.length ? h('code', 'small', `POST ${offersSessionsURL(offersURL, evseId)}`) : h('span', 'muted', '—')) : null))));

    return h('div', null,
        h('h4', null, 'EV Taler'),
        evTaler.merchant ? evTalerMerchant(evTaler.merchant) : null,
        table,
        evTaler.evses.some(({ exchanges }) => exchanges.length > 0)
            ? h('div', null,
                  h('p', null, 'Every session names the one-time password its EVSE gives right then. ',
                      code !== undefined ? `The station gives it in the URL of its secure dynamic QR code, as its pool ${code.poolId} says:` : null),
                  code !== undefined
                      ? secureDynamicQRCodeChannels(code)
                      : h('p', 'muted', 'Its pool does not name the secure dynamic QR code: the proof does not say that this station gives one.'))
            : null,
        h('p', 'note', 'The proof gives the merchant of the operator completely, with its keys: an app knows offline, checked against the trust anchor, which merchant may take the money for this station (EVTaler.md 4.2). ' +
                       'An EVSE is paid with EV Taler where its pool names the payment option EVTaler: by its tariff of the type AD_HOC_PAYMENT, or else the one without a type, unless that one names payment means other than EV_TALER, ' +
                       'with the exchanges in the currency of that tariff (4.3). Nothing here takes or makes a payment.'));

}


/**
 * What an app keeps of the versions it observed (compareObservedVersions): each proof, its price statements and each trust
 * transition in the order the documents came, whether the journal took it, and why not; and where each chain stands.
 */
function journalSection(journal, actions) {

    const level = (status) => [ 'first-seen', 'advanced', 'matches' ].includes(status) ? 'ok' : status === 'historical' ? 'info' : 'error';

    const steps = h('table', 'grid',
        h('thead', null, h('tr', null, h('th', null, 'Observed'), h('th', null, 'What'), h('th', null, 'The journal'))),
        h('tbody', null, ...journal.steps.map(step => h('tr', null,
            h('td', null, linkButton(step.document.name, () => actions.showDocument(step.document))),
            h('td', null, step.what ?? '—'),
            h('td', null, badge(step.status, level(step.status)), ...step.issues.map(issue => h('div', 'muted small', `${issue.code}: ${issue.detail}`)))))));

    const heads = Object.entries(journal.state.heads).map(([ key, head ]) => {
        const [ kind, chain ] = (() => { try { return JSON.parse(key); } catch { return [ key, '' ]; } })();
        return h('tr', null, h('td', null, kind), h('td', null, h('code', null, chain)), h('td', null, head.epoch || '—'), h('td', 'num', head.position), h('td', null, shortId(head.digest, 16)));
    });

    return section('What an app keeps: the versions it observed',
        steps,
        heads.length ? h('h4', null, 'Where each chain stands') : null,
        heads.length ? h('table', 'grid', h('thead', null, h('tr', null, h('th', null, 'Kind'), h('th', null, 'Chain'), h('th', null, 'Epoch'), h('th', 'num', 'Position'), h('th', null, 'Digest'))), h('tbody', null, ...heads)) : null,
        h('p', 'note', 'An app keeps a journal of what it observed, verified, and takes a version as the current one only where it follows the one before: no older one than it saw (a rollback), no other one of the same place (a fork), no new epoch no verified trust transition opens. ' +
                       'As an app that observed the proofs, their price statements and the trust transitions loaded, in their order (WWCP_POI.TS 0.2.0, compareObservedVersions). Two transitions from the same policy are two ways on: an app that took one refuses the other as a fork. ' +
                       'No global freshness follows from it: only what this app saw.'));

}


function proofCard(report, result, actions) {

    const station  = result.station;
    const json     = result.document.json;
    const version  = station ? [ ...report.versions.values() ].find(item => item.commit.id === station.commitId) : undefined;
    const structure = isObject(get(json, 'roamingNetwork')) ? proofStructure(get(json, 'roamingNetwork')) : undefined;

    const basis = result.basis === 'pinned'   ? 'against the trust anchor'
                : result.basis === 'followed' ? 'against the identity keys the history followed — the trust anchor names older ones'
                : result.basis === 'tofu'     ? 'against the keys the head states itself (no trust anchor)'
                : result.basis === 'context'  ? 'against the identity keys of the trust anchor trusted in the settings (a trust context)'
                : result.basis === 'transition' ? `against the trust anchor the verified trust transition '${result.transition.document.name}' delegates to${result.transition.verified.epoch.number !== result.transition.verified.oldEpoch.number ? `, epoch ${result.transition.verified.epoch.number}` : ''}`
                :                               '';
    const evaluation = result.evaluation;

    return h('div', `card proof-card ${result.ok ? '' : 'error-card'}`,
        h('div', 'card-title-row',
            h('h3', null, station ? `Charging station ${String(station.chargingStation['@id'])}` : result.document.name),
            result.ok ? badge('verified', 'ok') : badge('refused', 'error')),
        result.ok ? h('p', 'note', `Verified ${basis}, as of ${formatTime(report.at)}.`) : h('p', 'error-text', result.error),
        result.pinnedError ? h('p', 'note', `With the trust anchor as pinned: ${result.pinnedError}`) : null,

        station ? facts([
            [ 'Roaming network', `${station.roamingNetwork.name ?? ''} (${station.roamingNetwork.id})` ],
            [ 'Operator', `${String(station.operator['@id'])}${i18n(station.operator['name']) ? ' · ' + i18n(station.operator['name']) : ''}` ],
            [ 'Charging pool', `${String(station.chargingPool['@id'])}${i18n(station.chargingPool['name']) ? ' · ' + i18n(station.chargingPool['name']) : ''}` ],
            [ 'Web payment page', webPaymentPage(result.webPaymentPage, 'ChargingStation') ],
            [ 'Manufacturer', station.manufacturer ? `${String(station.manufacturer.manufacturer['@id'])}${station.manufacturer.model ? ', model ' + String(station.manufacturer.model['@id']) : ''}` : undefined ],
            [ 'Version', h('span', null, `revision ${station.revision}, commit `, shortId(station.commitId, 12), version ? h('span', null, ' ', linkButton(`epoch ${version.epoch}`, () => actions.showEntity(version.epoch, version.revision, { type: 'ChargingStation', id: String(station.chargingStation['@id']) }))) : null) ],
            [ 'Root', h('code', 'small', etagToText(station.eTag)) ],
            [ 'Attested by', station.attestedBy.join(', ') ],
            [ 'Document', h('span', null, linkButton(result.document.name, () => actions.showDocument(result.document)), ` (${formatBytes(result.document.size)})`) ],
        ]) : null,

        evaluation ? trustEvaluation(evaluation, result.ok) : null,

        result.documentKeys || result.documentKeysError ? documentKeysPart(result) : null,

        station?.warnings.length ? h('ul', 'warnings', ...station.warnings.map(warning => h('li', null, badge('warning', 'warn'), ' ', warning))) : null,

        station ? h('h4', null, 'EVSEs, as they are at runtime') : null,
        station ? evseTable(station, result.prices) : null,

        station ? h('div', null,
            h('h4', null, 'How drivers authenticate'),
            authenticationModes(result.authenticationModes ?? []),
            h('p', 'note', 'The authentication modes of its charging pool, as the proof gives it. SecureDynamicQRCode: the station gives a URL with a time-based one-time password over the channels named; ' +
                           'the URL itself is of one EVSE at one moment, and never part of a proof.')) : null,
        result.evTaler ? evTalerSection(result.evTaler, result.secureDynamicQRCode) : null,

        station && versionsOf(station) ? h('h4', null, 'Devices: models, versions, serial numbers') : null,
        station ? versionsOf(station) : null,

        station && certificateTable(station) ? h('h4', null, 'Certificates the station and its meters name') : null,
        station ? certificateTable(station) : null,

        station && softwareTable(station) ? h('h4', null, 'Who checks the measurements: transparency software') : null,
        station ? softwareTable(station) : null,
        station && (station.certificates.length || station.transparencySoftware.length)
            ? h('p', 'note', 'A certificate is for a model, in the hardware revisions and firmware versions it covers; "for this model" tells whether it covers what names it. POI proves who states them, not that they are true.') : null,

        result.statements?.length ? h('div', null,
            h('h4', null, 'Price statements of the station, its pool and its EVSEs'),
            h('ul', 'statements', ...result.statements.map(item => h('li', null,
                item.ok      ? badge('valid', 'ok') :
                item.refused ? badge('refused', 'error', 'Its key is a signing key of the operator as this proof gives it, but it does not verify: changed after it was signed') :
                               badge('does not count', 'warn', 'Not signed by a signing key of the operator as this proof gives it'), ' ',
                h('code', null, `${item.statement.entityId} #${item.statement.sequence}`), ' ', h('span', 'muted', `signed ${formatTime(item.statement.signedAt)} by ${item.statement.signer}`),
                item.ok ? null : h('div', 'check-detail', item.error)))),
            result.pricesError ? h('p', 'error-text', result.pricesError) : null,
            h('p', 'note', 'Each is checked against the signing keys of the operator that the proof gives, and its prices against the tariffs of its EVSE (12.4). A statement signed by a key the operator replaced since does not count; one its key does not verify is refused.')) : null,

        structure ? h('details', 'raw', h('summary', null, `How the proof is pruned: ${structure.complete} entities complete, ${structure.hashes} hashes for everything else`),
            structure.list,
            h('p', 'note', 'Complete arrays are hashed by the verifier, pruned ones are taken as their root, partial ones give some children with their audit paths (8.4). The verifier calculates the root bottom-up and compares it with the attestations.')) : null,

        h('details', 'raw', h('summary', null, 'The proof as JSON'), jsonView(json, { open: 1 })),
    );

}


function evidenceCard(report, result, actions) {

    const verified = result.verified;
    const evidence = result.evidence;

    return h('div', `card ${result.ok ? '' : 'error-card'}`,
        h('div', 'card-title-row', h('h3', null, `Evidence of a session at ${evidence?.evseId ?? '?'}`), result.ok ? badge('verified', 'ok') : badge('refused', 'error')),
        result.ok ? null : h('p', 'error-text', result.error),
        evidence ? facts([
            [ 'Charging began', formatTime(evidence.chargingStarted) ],
            [ 'Trust anchor kept', result.sameAnchor === true ? badge('the one given here', 'ok') : result.sameAnchor === false ? badge('another one than given here', 'warn') : 'as kept by the app' ],
            [ 'Station', verified ? `${String(verified.station.chargingStation['@id'])}, revision ${verified.station.revision}, attested by ${verified.station.attestedBy.join(', ')}` : undefined ],
            [ 'Price as charging began', verified ? h('div', null, ...[ ...verified.prices.values() ].map(price => priceSummary(price.statement))) : undefined ],
            [ 'Checkpoints', verified ? verified.checkpoints.map(item => `${item.checkpoint.sequence} (operator: ${item.signatures.signedBy.join(', ')}; witnesses: ${item.signatures.witnessedBy.join(', ') || 'none'})`).join('; ') : undefined ],
            [ 'Version witnessed', verified?.versionCheckpoint ? `its commit is part of checkpoint ${verified.versionCheckpoint.sequence}` : undefined ],
            [ 'Statements witnessed', verified ? [ ...verified.statementCheckpoints.values() ].map(item => `made after checkpoint ${item.after?.sequence ?? '—'}, named by checkpoint ${item.namedBy.sequence}`).join('; ') : undefined ],
            [ 'Document', linkButton(result.document.name, () => actions.showDocument(result.document)) ],
        ]) : null,
        h('p', 'note', 'Months later, e.g. disputing an invoice: the station proof attested as charging began, the price statement valid then, the commit of the proof and the statement each proven to be part of checkpoints the trusted witnesses signed (12.4). The attestations have long expired; the checkpoints carry it.'));

}


const AMOUNT_CHECKS = {
    exact:       [ 'recalculated', 'ok',   'What the step covers at the price of the session, rounded up; in step 1 with the flat fee, the rest a reserve' ],
    estimate:    [ 'estimate',     'info', 'The session is priced by energy and time: the amount is at least what the step covers, the rest an estimate' ],
    unsupported: [ 'not recalculated', 'warn', 'The prices of the session are not of the simple profile: the amount is not recalculated' ],
};

const amountCheck = (check) => badge(AMOUNT_CHECKS[check]?.[0] ?? check, AMOUNT_CHECKS[check]?.[1] ?? 'info', AMOUNT_CHECKS[check]?.[2]);

/**
 * The file an app kept of a session paid with EV Taler (example A16): the four questions a dispute asks, each answered
 * from the file alone, and the steps as their contract terms say them.
 */
function evTalerEvidenceCard(result, actions) {

    const { station, steps, settlement } = result;
    const first    = steps[0]?.verified;
    const money    = (amount, currency) => amount === undefined ? '—' : `${amount.toFixed(2)} ${currency}`;
    const kWh      = (value) => `${value.toString()} kWh`;
    const time     = (millis) => formatTime(new Date(millis).toISOString());
    const basis    = { pinned: 'the trust anchor', followed: 'the identity keys the history followed — the trust anchor names older ones', tofu: 'the keys the head states itself (no trust anchor)',
                       context: 'the identity keys of the trust anchor trusted in the settings' }[result.basis];

    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', 'num', 'Step'), h('th', null, 'Order'), h('th', null, 'Covers'), h('th', 'num', 'Amount'), h('th', null, 'Of which'), h('th', null, 'Pay until'), h('th', null, 'Verdict'))));
    table.append(h('tbody', null, ...steps.map(step => {
        const verified = step.verified;
        const terms    = step.terms;
        const parts    = verified === undefined ? [] : [
            verified.stepPrice ? `the step ${money(verified.stepPrice, verified.currency)}` : null,
            verified.flatFee && verified.flatFee.toFixed(2) !== '0.00' ? `flat fee ${money(verified.flatFee, verified.currency)}`   : null,
            verified.reserve   ? `reserve ${money(verified.reserve, verified.currency)}`    : null,
        ].filter(Boolean);
        return h('tr', step.ok === false ? 'error-row' : null,
            h('td', 'num', step.index + 1),
            h('td', null, h('code', null, step.orderId ?? '?'), verified?.start ? h('div', 'muted small', `starts at ${kWh(verified.start.reading.energy)}, signed by ${verified.start.signedBy}`) : null),
            h('td', null, terms ? terms.step.covers.toString() : '—'),
            h('td', 'num nowrap', terms ? money(terms.amount, terms.currency) : '—'),
            h('td', 'small', parts.length ? parts.join(', ') : '—'),
            h('td', 'small', terms ? time(terms.payDeadline) : '—'),
            h('td', null, step.ok === true      ? h('span', null, badge('verified', 'ok'), ' ', amountCheck(verified.amountCheck))
                        : step.ok === undefined ? badge('not checked here', 'info', 'It starts at a signed meter value, or follows a step that does: the Chargy WebApp verifies it')
                        :                         h('span', null, badge('refused', 'error'), h('div', 'error-text small', step.error))));
    })));

    const diagnostics = steps.flatMap(step => step.verified?.diagnostics ?? []);

    return h('div', `card ${result.ok === false ? 'error-card' : ''}`,
        h('div', 'card-title-row', h('h3', null, `A session paid with EV Taler at ${result.evseId || '?'}`),
            result.ok === true ? badge('verified', 'ok') : result.ok === false ? badge('refused', 'error') : settlement ? badge('partly verified', 'info') : badge('not settled', 'warn')),
        result.ok === false ? h('p', 'error-text', `At ${result.failedAt}: ${result.error}`) : null,
        result.detail ? h('p', 'note', result.detail) : null,

        facts([
            [ 'Session started', result.sessionStarted ? formatTime(result.sessionStarted) : undefined ],
            [ 'Station', station ? h('span', null, `${String(station.chargingStation['@id'])}, revision ${station.revision}, attested by ${station.attestedBy.join(', ')}`,
                                         h('div', 'muted small', `Verified against ${basis}, as of the time the session started: its attestations end minutes after they are signed.`)) : undefined ],
            [ 'Was this the operator\'s price?', first ? h('span', null, h('code', null, first.step.chargingTariffId),
                                                             first.rates?.energyPerKWh ? ` · ${first.rates.energyPerKWh.toString()} ${first.currency} per kWh` : '',
                                                             first.rates?.timePerHour  ? ` · ${first.rates.timePerHour.toString()} ${first.currency} per hour` : '',
                                                             first.rates?.flatFee      ? ` · flat fee ${first.rates.flatFee.toString()} ${first.currency}` : '',
                                                             h('div', 'muted small', first.priceStatement
                                                                 ? h('span', null, 'by the price statement ', shortId(first.priceStatement.digest, 12), ' of the operator, current as the session started')
                                                                 : 'by the charging tariff itself, as the proof gives it: no price statement priced it')) : undefined ],
            [ 'Was the operator paid?', first ? h('span', null, `${plural(steps.length, 'order')}, each of the merchant `, shortId(first.merchant.merchantPublicKey, 16), ' the station proof gives',
                                                    h('div', 'muted small', `at ${first.merchant.merchantBaseURL}, with exchanges of its EV Taler merchant in ${first.currency}`)) : undefined ],
            [ 'Was it delivered?', settlement ? h('span', null, h('strong', null, kWh(settlement.energy)), ` from ${time(settlement.start)} to ${time(settlement.end)}, as the settlement statement says`,
                                                    h('div', 'muted small', 'Not verified here: its two signed meter values are for a transparency software that knows the format of the meter, such as the Chargy WebApp.')) : undefined ],
            [ 'Was the rest refunded?', settlement ? h('span', null, h('strong', null, money(settlement.price, settlement.currency)), ` of ${money(settlement.paid, settlement.currency)} paid, `, h('strong', null, `${money(settlement.refunded, settlement.currency)} refunded`),
                                                         h('div', 'muted small', `as the settlement statement of ${settlement.signer} says it, signed at ${time(settlement.signedAt)} with the key `, shortId(settlement.keyId, 12), '; not verified here, since it rests on the signed meter values')) : undefined ],
            [ 'Document', h('span', null, linkButton(result.document.name, () => actions.showDocument(result.document)), ` (${formatBytes(result.document.size)})`) ],
        ]),

        steps.length ? h('h4', null, 'Its steps, as their contract terms say them') : null,
        steps.length ? table : null,
        diagnostics.length ? h('ul', 'warnings', ...diagnostics.map(text => h('li', null, badge('note', 'info'), ' ', text))) : null,

        h('p', 'note', 'Months later, when the session is disputed, this file alone decides it (EVTaler.md 7): the station proof as the session began gives the merchant, the tariff and the measurement keys; every step names the roaming network, the EVSE, that tariff and the price statement current then, follows the step before, and its amount is recalculated where the prices are of the simple profile; ' +
                       'the settlement statement of the operator names the orders, both signed meter values and what was refunded. A part that fails ends it, since each builds on the one before. ' +
                       'This page checks what WWCP_POI decides: the station, its merchant, its tariff and its measurement keys, and the steps as long as they start without a signed meter value. ' +
                       'Verifying what a meter signed is the part of a transparency software that knows its format: the Chargy WebApp verifies the steps after them and the settlement statement. Checked by neither: that the wallet paid these orders and got the refund, which only the wallet and the exchange know.'));

}


function commitProofTable(report, actions) {
    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', null, 'Commit'), h('th', null, 'Checkpoint'), h('th', 'num', 'Index'), h('th', 'num', 'Size'), h('th', 'num', 'Audit path'), h('th', null, 'Verdict'))));
    const body = h('tbody');
    for (const result of report.commitProofs) {
        const proof = result.proof;
        body.append(h('tr', null,
            h('td', null, proof ? h('span', null, `revision ${jsonText(proof.leaf?.['revision'] ?? get(result.document.json, 'leaf')?.['revision'])} `, shortId(String(get(result.document.json, 'leaf')?.['commitId']), 10)) : result.document.name),
            h('td', null, result.checkpointStep ? `${result.checkpointStep.checkpoint.sequence} of epoch ${result.checkpointStep.checkpoint.epoch}` : shortId(String(get(result.document.json, 'checkpointId')), 10)),
            h('td', 'num', jsonText(get(result.document.json, '@index'))),
            h('td', 'num', jsonText(get(result.document.json, '@size'))),
            h('td', 'num', String((() => { const path = get(result.document.json, '@auditPath'); return isArray(path) ? path.length : 0; })())),
            h('td', null, result.ok ? badge('in the checkpoint', 'ok') : badge('refused', 'error', result.error), result.ok ? null : h('div', 'check-detail', result.error))));
    }
    table.append(body);
    return h('div', null, table, h('p', 'note', 'The leaf binds the commit with its ETags; its audit path leads to the commits root of the checkpoint, which the operator and the witnesses signed (10.4).'));
}

function statementProofTable(report) {
    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', null, 'Statement'), h('th', null, 'Checkpoint'), h('th', 'num', 'Index'), h('th', 'num', 'Size'), h('th', null, 'Verdict'))));
    const body = h('tbody');
    for (const result of report.priceStatementProofs) {
        const statement = get(result.document.json, 'priceStatement');
        body.append(h('tr', null,
            h('td', null, h('code', null, `${statement?.['entityId']} #${statement?.['sequence']}`)),
            h('td', null, result.checkpointStep ? `${result.checkpointStep.checkpoint.sequence} of epoch ${result.checkpointStep.checkpoint.epoch}` : shortId(String(get(result.document.json, 'checkpointId')), 10)),
            h('td', 'num', jsonText(get(result.document.json, '@index'))),
            h('td', 'num', jsonText(get(result.document.json, '@size'))),
            h('td', null, result.ok ? badge('named by the checkpoint', 'ok') : badge('refused', 'error', result.error), result.ok ? null : h('div', 'check-detail', result.error))));
    }
    table.append(body);
    return h('div', null, table, h('p', 'note', 'Proves that the statement was made before the checkpoint naming it (12.3).'));
}

function attestationTable(report) {
    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', null, 'Version'), h('th', null, 'Holder'), h('th', null, 'Signed'), h('th', null, 'Valid until'), h('th', null, 'At the time checked'), h('th', null, 'Verdict'))));
    const body = h('tbody');
    for (const result of report.attestations) {
        const attestation = result.attestation;
        body.append(h('tr', null,
            h('td', null, result.version ? `epoch ${result.version.epoch}, revision ${result.version.revision}` : attestation ? `revision ${attestation.revision}` : '?'),
            h('td', null, result.holder ?? attestation?.signer ?? '—'),
            h('td', 'small', attestation ? formatTime(attestation.signedAt) : '—'),
            h('td', 'small', attestation?.validUntil ? formatTime(attestation.validUntil) : '—'),
            h('td', null, result.validNow === true ? badge('valid', 'ok') : result.validNow === false ? badge('expired', 'warn') : '—'),
            h('td', null, result.ok ? badge('signature valid, root matches', 'ok') : result.unchecked ? badge('not checked', 'warn') : badge('refused', 'error', result.error),
                          result.ok ? null : h('div', 'check-detail', result.unchecked ?? result.error))));
    }
    table.append(body);
    return h('div', null, table, h('p', 'note', 'An attestation states that a version is the one its signer has, at a point in time, by the root of its effective tree; it is fresh for minutes (8.5). A proof embeds those it was made for.'));
}

function archiveTable(report) {
    const archive = report.archive;
    const table = h('table', 'grid');
    table.append(h('thead', null, h('tr', null, h('th', 'num', 'Segment'), h('th', null, 'Revisions'), h('th', 'num', 'Commits'), h('th', null, 'Archived'), h('th', null, 'Commits held by the history'))));
    const body = h('tbody');
    for (const segment of archive.segments)
        body.append(h('tr', null,
            h('td', 'num', segment.info.number),
            h('td', null, `${segment.info.fromRevision} – ${segment.info.toRevision}`),
            h('td', 'num', segment.info.size),
            h('td', 'small', formatTime(segment.info.archivedAt)),
            h('td', null, segment.ok ? badge('all of them', 'ok') : badge(`${segment.missing.length} missing`, 'warn'))));
    table.append(body);
    return h('div', null,
        archive.error ? h('p', 'error-text', archive.error) : archive.lineOk ? h('p', null, badge('the segments follow each other', 'ok')) : null,
        table,
        h('p', 'note', 'A history drops old commits only before the commit of a checkpoint and archives them, one segment per compaction, never changed once written: a checkpoint proves only what someone can still show (10.6).'));
}


function lookupForm(report, actions, demo) {
    const anchor = report.anchor.kind === 'pinned' ? report.anchor.anchor : undefined;
    // The servers of a recorded demo are not online: its proofs are the ones it recorded.
    if (anchor === undefined || demo !== undefined || anchor.urls.every(url => url.includes('unknown.invalid')))
        return null;
    const input = h('input', 'filter');
    input.type = 'text';
    input.placeholder = 'EVSE or charging station ids, e.g. DE*GEF*E1*1';
    const go = button('Fetch proofs and prices from the servers', () => {
        const ids = input.value.split(/[\s,;]+/).filter(Boolean);
        if (ids.length)
            actions.lookupStations(ids);
    }, 'primary small');
    return section('Ask the servers, as an app does',
        h('p', 'note', `GET …/EVSEs/{EVSE_Id}/proof and …/priceStatements, or …/CSs/{CS_Id}/…, from ${anchor.urls[0]}, checked against the trust anchor.`),
        h('div', 'toolbar', input, go));
}


export function renderProofs(container, state, actions) {

    const report = state.report;

    const lookup = lookupForm(report, actions, state.manifest);
    if (lookup)
        container.append(lookup);

    if (report.proofs.length > 0) {
        const cards = h('div', 'proof-cards');
        for (const result of report.proofs)
            cards.append(proofCard(report, result, actions));
        container.append(section(`Charging station proofs (${report.proofs.length})`,
            h('p', 'note', 'What a driver\'s app gets for the station it selected: one small document, checked offline — the trust anchor, the key statement, the attestations of the root, the root calculated from the pruned tree (8.4 to 8.6).'),
            cards));
    }

    if (report.evidence.length > 0)
        container.append(section(`Evidence of charging sessions (${report.evidence.length})`, ...report.evidence.map(result => evidenceCard(report, result, actions))));

    if (report.evTalerEvidence.length > 0)
        container.append(section(`Sessions paid with EV Taler (${report.evTalerEvidence.length})`, ...report.evTalerEvidence.map(result => evTalerEvidenceCard(result, actions))));

    if (report.commitProofs.length > 0)
        container.append(section(`Proofs of commits in checkpoints (${report.commitProofs.length})`, commitProofTable(report, actions)));

    if (report.priceStatementProofs.length > 0)
        container.append(section(`Proofs of price statements in checkpoints (${report.priceStatementProofs.length})`, statementProofTable(report)));

    if (report.attestations.length > 0)
        container.append(section(`Attestations (${report.attestations.length})`, attestationTable(report)));

    if (report.qiDigital.length > 0) {
        const cards = h('div', 'proof-cards');
        for (const result of report.qiDigital)
            cards.append(qiDigitalCard(result, actions));
        container.append(section(`QI-Digital: the papers of what charges (${report.qiDigital.length})`,
            h('p', 'note', 'A proof of concept of WWCP_POI (example A14): calibration certificates, certificates of conformity and declarations of conformity, each signed by its issuer — a calibration laboratory, a notified body, a manufacturer — with a key the roaming network names for it, and checked against the network as it is: the issuer a party of it, the model and versions those of the network, the calibrated meter the one at runtime, with the serial number the network gives it.'),
            cards));
    }

    if (report.archive)
        container.append(section('Archive', archiveTable(report)));

    if (report.journal)
        container.append(journalSection(report.journal, actions));

    if (container.childElementCount === 0 || (container.childElementCount === 1 && lookup))
        container.append(section('Proofs & prices', emptyState('No proofs, price statements, attestations or evidence were loaded.',
            'Drop a station proof (GET …/CSs/{id}/proof), its price statements, or the evidence an app kept — or give EVSE ids when loading from the servers.')));

}
