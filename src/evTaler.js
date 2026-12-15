/*
 * The file an app kept of a charging session paid with EV Taler (WWCP_POI example A16, concepts/EVTaler.md 7): the proof of
 * the charging station as the session began, the price statements the app held, the contract terms of every step it paid,
 * and the settlement statement of the operator. Months later, when the session is disputed, the file alone decides it.
 *
 * Every verdict is the library's (`verifyChargingStation`, `EVTalerContractTerms.verify`). What this file adds is the order
 * an app checks them in and which part fails where one does.
 *
 * What is not checked here: the signed meter values. The library verifies them with a transparency software the caller
 * gives it, one that knows the format of the meter: the Chargy WebApp (ChargyCore.TS) verifies EV Taler sessions in full.
 * WWCP_POI gives the measurement keys of a meter; verifying what a meter signed is the part of a transparency software,
 * so this page has none. Without one, the library checks the steps only as long as they start without a signed meter
 * value, step 1, and no settlement statement: a step that starts at one, every step after it and the settlement are read,
 * not verified.
 */

import { EVTalerContractTerms, EVTalerSettlement, get, isArray, isObject } from '@open-charging-cloud/wwcp-poi';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;



const message = (e) => e instanceof Error ? e.message : String(e);

/** Why the parts after step 1 are not checked here. */
export const NOT_CHECKED_HERE = 'Its signed meter values are verified by a transparency software that knows the format of the meter, such as the Chargy WebApp, not by this page: ' +
                                'the steps that start at one and the settlement statement are read, not verified.';

/**
 * Checks the files apps kept of sessions paid with EV Taler, each as its app would: the station proof at the time the
 * session began, with `verifyStation(proof, { at, evseId })`, which gives `{ station, basis }` or throws; then every step
 * after the one before, as far as it needs no signed meter value; then the settlement statement is read. A part that fails
 * ends it: the parts after it are not checked, since each builds on the one before. Every finding goes to `issue`.
 */
export function analyzeEVTalerEvidence(documents, { verifyStation }, issue) {

    return documents.map(document => {

        const json   = document.json;
        const result = {
            document,
            ok:             false,
            evseId:         String(get(json, 'EVSEId') ?? ''),
            sessionStarted: typeof get(json, 'sessionStarted') === 'string' ? get(json, 'sessionStarted') : undefined,
            steps:          [],
        };

        const refuse = (part, e) => {
            result.failedAt = part;
            result.error    = message(e);
            issue('error', `The EV Taler session of '${document.name}' is refused, at ${part}: ${result.error}`, document);
            return result;
        };

        if (result.sessionStarted === undefined || Number.isNaN(Date.parse(result.sessionStarted)))
            return refuse('the file', new Error('It does not say when the session started.'));

        // The station as the app checked it then: at the time the session began, not at the time checked here, since its
        // attestations end minutes after they were signed.
        try {
            const { station, basis } = verifyStation(get(json, 'stationProof'), { at: result.sessionStarted, evseId: result.evseId });
            result.station = station;
            result.basis   = basis;
        }
        catch (e) {
            return refuse('the proof of its charging station', e);
        }

        const terms      = get(json, 'contractTerms');
        const statements = get(json, 'priceStatements') ?? [];

        if (!isArray(terms) || terms.length === 0)
            return refuse('its steps', new Error('It holds no contract terms: no step was paid.'));

        for (const [ index, item ] of terms.entries()) {
            const step     = { index, orderId: isObject(item) && typeof item['order_id'] === 'string' ? item['order_id'] : undefined };
            const previous = result.steps[index - 1];
            result.steps.push(step);
            try {
                step.terms = EVTalerContractTerms.parse(item);
                // A step that starts at a signed meter value, and every one after it, the library verifies only with a
                // transparency software: here it is read.
                if ((previous !== undefined && previous.verified === undefined) ||
                    (step.terms.step.startMeterValue !== undefined && previous?.verified?.start === undefined)) {
                    step.ok = undefined;
                    continue;
                }
                step.verified = step.terms.verify(result.station, statements, previous?.verified, undefined);
                step.ok       = true;
            }
            catch (e) {
                step.ok    = false;
                step.error = message(e);
                return refuse(`step ${index + 1}`, e);
            }
        }

        const unchecked = result.steps.filter(step => step.ok === undefined).length;

        if (get(json, 'settlement') === undefined) {
            result.ok     = undefined;
            result.detail = 'It holds no settlement statement: nothing says what was delivered and refunded.' + (unchecked ? ' ' + NOT_CHECKED_HERE : '');
            issue('warning', `The EV Taler session of '${document.name}' holds no settlement statement: what was delivered and refunded is not said.`, document);
            return result;
        }

        try {
            result.settlement = EVTalerSettlement.parse(get(json, 'settlement'));
        }
        catch (e) {
            return refuse('its settlement statement', e);
        }

        result.ok     = undefined;
        result.detail = NOT_CHECKED_HERE;
        issue('info', `The EV Taler session of '${document.name}' is verified up to step ${result.steps.length - unchecked}: its signed meter values, ${plural(unchecked, 'step')} after it and its settlement statement are for a transparency software such as the Chargy WebApp to verify.`, document);
        return result;

    });

}
