/*
 * DOM-free helpers shared by the analysis, the worker and the views: formatting, error messages, trust anchor comparison
 * and URL validation.
 */

import { isObject } from '@open-charging-cloud/wwcp-poi';


export const message = (e) => e instanceof Error ? e.message : String(e);

/** Yields to the browser, so that a long calculation keeps the page responsive and its progress visible. */
export const yieldToBrowser = () => new Promise(resolve => setTimeout(resolve, 0));

export const plural = (count, singular, pluralForm = singular + 's') =>
    `${count.toLocaleString('en')} ${count === 1 ? singular : pluralForm}`;

export function formatBytes(count) {
    if (count < 1024)
        return `${count} B`;
    if (count < 1024 * 1024)
        return `${(count / 1024).toFixed(1)} KB`;
    return `${(count / 1024 / 1024).toFixed(2)} MB`;
}

/** The first text of an internationalized text object, e.g. `{ "en": "Jena Paradies" }`. */
export function i18n(value) {
    if (typeof value === 'string')
        return value;
    if (isObject(value)) {
        const english = value['en'];
        if (typeof english === 'string')
            return english;
        const first = Object.values(value).find(text => typeof text === 'string');
        if (first !== undefined)
            return first;
    }
    return undefined;
}

/** Whether two trust anchors are one: the same network, the same identity keys of the same holders, the same quorum. */
export function sameAnchor(left, right) {
    const holders = (anchor) => anchor.holders.map(keys => [ ...keys ].sort().join(',')).sort().join(';');
    return left.id === right.id && left.minConsensus === right.minConsensus && holders(left) === holders(right);
}

/**
 * An http or https URL safe to put into a link's `href`; undefined for anything else (such as `javascript:` or `data:`
 * from an untrusted document).
 */
export function safeHttpURL(value) {
    if (typeof value !== 'string')
        return undefined;
    try {
        const parsed = new URL(value.trim());
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
    }
    catch {
        return undefined;
    }
}

/**
 * Extracts a trust anchor passed in the URL fragment (`#anchor=...`). Fragments stay in the browser and are never sent to
 * a web server, unlike query strings.
 */
export function parseHashAnchor(hash) {
    if (typeof hash !== 'string' || hash.length <= 1)
        return undefined;
    const raw    = hash.startsWith('#') ? hash.slice(1) : hash;
    const params = new URLSearchParams(raw);
    const value  = params.get('anchor')?.trim();
    return value ? value : undefined;
}

/** Builds a shareable page URL carrying the given trust anchor in its fragment, stripping any `?demo=` parameter. */
export function buildHashAnchorURL(currentURL, anchorText) {
    const url = new URL(currentURL);
    url.searchParams.delete('demo');
    url.hash = `anchor=${encodeURIComponent(anchorText.trim())}`;
    return url.href;
}
