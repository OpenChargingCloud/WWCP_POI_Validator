# Working on the WWCP POI Validator

A static single-page validator for WWCP POI 3, in plain JavaScript modules, bundled by webpack. All verification comes
from [WWCP_POI.TS](https://github.com/OpenChargingCloud/WWCP_POI.TS), taken from npm. Read the [README](README.md) for
what the page shows; its section "How it is built" says what each file is for.

## Local setup

- Node.js >= 24.11. Run `npm ci` in a fresh checkout.
- Read `git status --short` before editing, and keep unrelated work intact.
- `npm run build` writes the page to `dist/`, which is not committed. Serve it over HTTP: the demos are fetched, so it does
  not work as a file. `.claude/launch.json` names the servers to preview it with, `tools/mock-poi-server.mjs` among them.
- The QA and the sessions demo are copied from a checkout of WWCP_POI.TS at `../WWCP_POI.TS`. Only read there: it is a
  repository of its own.

## Where things belong

- **Every verdict is the library's.** Do not verify signatures, ETags or hashes here. If WWCP_POI.TS lacks a check or gets
  one wrong, that is a change for WWCP_POI.TS, not a workaround here.
- **Signed meter values (OCMF and the like) are not checked here.** They belong to the Chargy WebApp and ChargyCore.TS,
  which use WWCP_POI.TS, not the other way round. The page may show them and has to say that it does not check them.
- **`src/analyze.js` runs in Node, in the worker and in the page.** Keep it, and what it imports, free of the DOM when
  loaded and when run. Rendering belongs in `src/views/`.
- **Everything stays in the browser.** Only two things may go out: the requests to the servers a trust anchor names, when
  the user asks for them, and the map tiles of OpenStreetMap. No telemetry, no fonts or scripts of a CDN.

## Verification invariants

- **Never say more than was checked.** A document nothing was checked of has to appear in `report.unchecked` with its
  reason (`whyNotChecked` in `src/documents.js`). A new kind of document needs its type there, and either a check or an
  entry in `NOT_CHECKED`.
- **Refused and not checkable are different.** What is refuted is an `error` with `ok: false`; what could not be checked is
  a `warning` with `ok` undefined and its reason. Neither may leave the verdict at "everything holds".
- **One failure must not hide the rest.** The analysis records each step and goes on where it can.
- **Trust comes from the settings only.** A trust anchor, a key or a policy that a document brings authorizes nothing by
  itself, and what a server answers is checked like any dropped file. Without a trust anchor the history is checked with
  the keys it states itself, and the page warns that this proves nothing about who made it.
- **Keep the original text of a document.** Read signed documents with `parseJSON` of WWCP_POI.TS, not with `JSON.parse`:
  decimals have to stay as they were signed. `JSON.parse` is for settings only, such as a trust anchor.
- **Time is a setting.** The analysis takes `settings.at`; do not call `Date.now()` for a check.
- **Documents are untrusted input.** Build elements with `h()` of `src/dom.js`, which inserts text as text. Do not put
  anything of a document into `innerHTML`.
- **A report crosses from the worker to the page.** A class of WWCP_POI.TS that is new in a report has to be named in
  `CLASSES` of `src/transfer.js`. `tests/transfer.test.js` fails for one that is missing.

## The demos

`demo/` is signed data and generated. Never edit it by hand, and never let line endings change (`.gitattributes`). Make it
anew with the scripts, then review the diff:

- `npm run vendor:qa` and `npm run vendor:sessions`, with `../WWCP_POI.TS` checked out;
- `npm run generate:thuringia` and `npm run generate:branches`.

CI makes all four anew and compares them byte for byte, so the scripts have to stay deterministic: fixed seeds and
timestamps. They use test keys only. No private key of anyone real belongs in this repository.

## Tests

- `npm test` runs everything and takes a few minutes. Start with the file that covers your change, e.g.
  `node --test tests/unchecked.test.js`, and run all of them before you hand the change over.
- Several files at once run in parallel processes. The Thuringia demo is the slow part: analyze it only where a test needs
  it, and use a smaller demo otherwise.
- For a new check, test one case that holds and one that is refused, and compare the verdict as well as the message.
  `tests/helpers.js` loads the demos, and `replaceOnce` changes a document as a user would.
- Do not loosen an expected verdict to make a test pass. Find out why it changed first.
- The tests do not cover the views. After changing them, build the page and look at it in a browser, its console included.
- Say which checks you did not run.

## Updating WWCP_POI.TS

- Change the version in `package.json` and `package-lock.json`, and keep `@vanaheimr/cose` and `engines.node` in line with
  what the release needs.
- Make the demos anew from the tag of that release and run all tests. Where `../WWCP_POI.TS` is on another commit, do not
  switch it: give the vendor scripts the path of a checkout of the tag as their argument. `tests/parties.test.js` shows
  parties the page does not know yet.
- Name the new version in the README where it names the old one.
- To try a version that is not released, install its checkout with `npm install --no-save ../WWCP_POI.TS`, once it is
  built. `npm ci` returns to the release. The Nightly does the same with its master; a red there means that the
  validator has to follow.

## Style

- Four spaces, single quotes, semicolons, and aligned columns where the code around has them. Each file starts with a
  comment that says what it is for.
- Code, comments, the texts of the page and the documentation are in English. Name the section of the specification a
  check comes from.
- Comments say why, not what. Prefer few dependencies: a new one ends up in the bundle of a page people should trust.
- Update the README in the same change when behaviour, files or tests change.

## Commits

- Commit and push only when asked. Commits go directly to `master`, with the Git signing configuration as it is.
- The first line says what is now true, e.g. "The analysis in a worker: the page stays responsive meanwhile", not "Fix" or
  "Update". The body says why, and what changes for the user.
