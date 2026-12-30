/*
 * Headless browser smoke test against the built page in `dist/`: loads every demo, clicks through every tab, verifies
 * `#anchor=...` fragment loading, JSON report export and edit/revert, and fails on any console error or uncaught page
 * exception.
 *
 *   npm run build && npm run test:browser
 *
 * Uses `CHROMIUM_PATH` when set, else Playwright's bundled Chromium (CI), else local Chrome or Edge.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

import { chromium } from 'playwright-core';


const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');

const MIME = {
    '.html':   'text/html; charset=utf-8',
    '.js':     'text/javascript; charset=utf-8',
    '.css':    'text/css; charset=utf-8',
    '.json':   'application/json; charset=utf-8',
    '.chargy': 'application/json; charset=utf-8',
    '.svg':    'image/svg+xml',
    '.png':    'image/png',
};

const DEMOS = [
    { id: 'qa',        expected: 'ok'    },
    { id: 'thuringia', expected: 'ok'    },
    { id: 'branches',  expected: 'warn'  },
    { id: 'sessions',  expected: 'error' },
];

const TABS = [ 'overview', 'trust', 'history', 'network', 'proofs', 'sessions', 'documents' ];


function startStaticServer() {
    if (!existsSync(join(DIST, 'index.html')))
        throw new Error(`dist/index.html is missing — run 'npm run build' first.`);

    const server = createServer((req, res) => {
        const url      = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
        const target   = resolve(DIST, '.' + pathname);

        if (!target.startsWith(DIST) || !existsSync(target) || statSync(target).isDirectory()) {
            res.writeHead(404);
            res.end('Not found');
            return;
        }

        res.writeHead(200, {
            'Content-Type':  MIME[extname(target)] ?? 'application/octet-stream',
            'Cache-Control': 'no-store',
        });
        res.end(readFileSync(target));
    });

    return new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
            resolvePromise({ server, baseURL: `http://127.0.0.1:${port}` });
        });
    });
}

async function launchBrowser() {
    if (process.env.CHROMIUM_PATH)
        return chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });

    const attempts = [ {}, { channel: 'chrome' }, { channel: 'msedge' } ];
    let lastError;

    for (const options of attempts) {
        try {
            return await chromium.launch({ headless: true, ...options });
        }
        catch (e) {
            lastError = e;
        }
    }

    throw new Error(`No Chromium browser available for smoke test (${lastError?.message ?? lastError}). Run 'npx playwright-core install chromium' or set CHROMIUM_PATH.`);
}

async function main() {

    const { server, baseURL } = await startStaticServer();
    const browser             = await launchBrowser();
    const failures            = [];

    try {

        const context = await browser.newContext({ acceptDownloads: true });
        const page    = await context.newPage();

        // Keep the test offline and deterministic: OpenStreetMap map tiles are not part of the validator.
        await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ status: 204, body: '' }));

        page.on('pageerror', error => failures.push(`pageerror: ${error.message}`));
        page.on('console', msg => {
            if (msg.type() === 'error')
                failures.push(`console.error: ${msg.text()}`);
        });

        for (const { id, expected } of DEMOS) {

            await page.goto(`${baseURL}/?demo=${id}`, { waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => {
                const status = document.getElementById('status');
                return status !== null && !status.classList.contains('working') && !status.classList.contains('idle');
            }, undefined, { timeout: 60_000 });

            const statusClass = await page.locator('#status').getAttribute('class');
            assert.ok(statusClass?.includes(expected), `${id}: expected status '${expected}', got '${statusClass}'`);

            for (const tab of TABS) {
                const button = page.locator(`#tab-${tab}`);
                assert.equal(await button.isDisabled(), false, `${id}: tab '${tab}' should be enabled`);
                await button.click();
                assert.equal(await button.getAttribute('aria-selected'), 'true', `${id}: tab '${tab}' should be selected`);
                const text = await page.locator('#view').innerText();
                assert.ok(text.trim().length > 0, `${id}: tab '${tab}' rendered empty view`);
            }

            if (id === 'qa') {
                // Export report (JSON) on Overview.
                await page.locator('#tab-overview').click();
                const [ download ] = await Promise.all([
                    page.waitForEvent('download'),
                    page.getByRole('button', { name: 'Export report (JSON)' }).click(),
                ]);
                const path = await download.path();
                assert.ok(path, 'qa: report download produced no file');
                const exported = JSON.parse(readFileSync(path, 'utf8'));
                assert.equal(exported.roamingNetworkId, 'QA');
                assert.equal(exported.verdict.level, 'ok');
                assert.equal(exported.verdict.commits, 29);

                // Edit and verify again, then Revert to original.
                await page.locator('#tab-documents').click();
                await page.locator('table.documents tbody tr', { hasText: 'QA-priceStatements-DE_GEF_E1_1.json' }).click();
                await page.getByRole('button', { name: 'Edit and verify again' }).click();
                const editor   = page.locator('textarea.editor');
                const before   = await editor.inputValue();
                const tampered = before.replace(/"price":\s*\d+(?:\.\d+)?/, '"price": 0.01');
                assert.notEqual(tampered, before, 'qa: failed to tamper with price in QA-priceStatements-DE_GEF_E1_1.json');
                await editor.fill(tampered);
                await page.getByRole('button', { name: 'Verify with this change' }).click();
                await page.waitForFunction(() => document.getElementById('status')?.classList.contains('error'), undefined, { timeout: 60_000 });

                await page.locator('#tab-documents').click();
                await page.getByRole('button', { name: 'Revert to original' }).click();
                await page.waitForFunction(() => document.getElementById('status')?.classList.contains('ok'), undefined, { timeout: 60_000 });
            }

            console.log(`✔ demo=${id} (${expected}, all ${TABS.length} tabs)`);

        }

        // #anchor=... URL fragment pre-fills the trust anchor without sending any network request.
        const qaManifest  = JSON.parse(readFileSync(join(DIST, 'demo', 'qa', 'manifest.json'), 'utf8'));
        const anchorText  = qaManifest.trustAnchor;
        const serverCalls = [];
        page.on('request', req => {
            if (!req.url().startsWith(baseURL) && !req.url().startsWith('https://tile.openstreetmap.org/'))
                serverCalls.push(req.url());
        });

        await page.goto(`${baseURL}/#anchor=${encodeURIComponent(anchorText)}`, { waitUntil: 'networkidle' });
        assert.equal(await page.locator('#trustAnchor').inputValue(), anchorText);
        assert.match(await page.locator('#status').innerText(), /Trust anchor loaded from link/);
        assert.deepEqual(serverCalls, [], '#anchor=... must not trigger automatic server requests');
        console.log('✔ #anchor=... fragment pre-fills trust anchor without automatic requests');

        assert.deepEqual(failures, [], `Browser errors observed:\n${failures.join('\n')}`);
        console.log('All browser smoke checks passed.');

    }
    finally {
        await browser.close();
        server.close();
    }

}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
