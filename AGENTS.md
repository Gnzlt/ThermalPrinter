# Agent Instructions: Web Thermal Print

A static web page that prints text and pictures to Bluetooth, Serial and USB thermal printers straight from the browser. No app, account or server.
Live at <https://gnzlt.com/WebThermalPrint/>.

## Rules

- **Pushing to `main` publishes the site** via `.github/workflows/deploy.yml` after running the test suite. Work goes straight on `main`, no branches, so only push finished, tested steps.
- **Ask before printing on a real printer,** and show what will be printed first. Print only what's needed; the simulated printers in `tests/` use no paper.
- **No dependencies and no build step.** Plain HTML, CSS and JavaScript. Prefer the smallest solution that works.
- **This repository is public.** Never commit local reference material or personal data. What to keep out is listed in `.git/info/exclude` on the owner's computer, so check `git status` before `git add`.
- **Nothing leaves the browser.** Keep the strict Content Security Policy in `site/index.html` (`connect-src 'none'`, `require-trusted-types-for 'script'`).
- **Keep the code clear of GPL.** Cat-Printer is GPL: only `printer_lib/models.py` and `printer_lib/commander.py` (both CC0) may be used. TiMini-Print is Apache 2.0, and ESCPOS-ThermalPrinter-Android and niimbot-web-bluetooth are MIT: ported files need a header with the credit and what changed. This project's own code is MIT.
- **Don't claim more than was tested.** Only a YHK mini printer (anko JLR-79430) has been tested on real hardware. Everything else must stay clearly marked as not tested on a real printer until verified.

## Commands

```bash
node --test tests/*.test.mjs                                      # run all tests (~5–9 s)
python3 -m http.server 8437 --bind 127.0.0.1 --directory site     # serve locally at http://localhost:8437/
```

Refresh the catalogue and fixtures only when TiMini-Print changes. The current data is from commit `361af97`; the steps are at the top of `tools/import_timini.py`. Never edit `site/models.js` or `tests/fixtures.json` by hand.

## Code

| File | Job |
|---|---|
| `site/raster.js` | Pixels to black and white dots (four styles, two ported from TiMini-Print); trimming, padding, mirroring, rotating, enlarging, combining, packing |
| `site/codes.js` | QR codes and barcodes as patterns of modules |
| `site/layout.js` | Paper geometry, drawing each block, and arranging blocks on the page |
| `site/editor.js` | The list of blocks in the page. Each kind is a `<template>` in `index.html` |
| `site/connect.js` | The Connect window: how → ready → busy → choose → done. It asks `app.js` to connect and never touches a printer itself |
| `site/feed.js` | The paper coming out of the slot while it prints, copies tearing off, and nothing moving with reduced motion |
| `site/core.js` | Shared by all drivers: errors, `Link` (pause, credits, waiting for replies), paper layout, `Session`, `Printer` |
| `site/zlib.js` | Small compressor for printers with a 1 KB window |
| `site/models.js` | Generated: 144 models, their setups, papers and name rules |
| `site/catalog.js` | Name matching, choosing the model for a new connection (`chooseModel`), model search, generic ESC/POS receipts, YHK, newer NIIMBOT and Cat-Printer extras |
| `site/drivers/yhk.js` | YHK mini printers (Jieli chipset). See [PROTOCOL.md](PROTOCOL.md) |
| `site/drivers/cat.js` | Cat printers: `tiny`, `tiny_prefixed`, `v5g`, `v5x`, `v5c` |
| `site/drivers/escpos.js` | Receipt printers, ToPrint ESC, plain InstaPrint |
| `site/drivers/luck.js` | Luck Jingle, small and A4 |
| `site/drivers/labels.js` | TSPL (ToPrint P1, Eleph) and Astra label printers |
| `site/drivers/pocket.js` | Phomemo, Print Master, NIIMBOT, LX-D |
| `site/transports.js` | Bluetooth LE, Classic Bluetooth (Web Serial) and USB connections + read-only probes |
| `site/manifest.webmanifest`, `site/sw.js`, `site/icons/` | PWA manifest, offline precache / Android Share Target service worker and Android/iOS icons |
| `site/app.js` | The page |
| `tools/stamp.mjs` | Puts the commit into `sw.js` and the script addresses when publishing, and the hashes `sw.js` checks |
| `docs/` | Screenshots for the README, not published with the site |

- A design is a list of blocks, `{ type, ...options }`. To add a kind: a `<template id="block-…">` whose controls have `data-key`, a drawing function in `layout.js`, an Add button and an `i-…` icon. `editor.js` puts the template inside the shared `<template id="block">`, which folds.
- `layout.js` turns each block into dots by itself and only then combines them. Never scale or dither a page that may contain a code: it stops scanning.
- `layout.geometry()` also gives `edge` (mm the printer can't reach, for drawing the paper to scale) and `clear` (dots that text, columns and lines keep away from the sides of a label that prints right to its edges; always 0 on rolls, sheets and sideways labels). `layout.render()` returns `places`, where each block is on the page, for the outline in the preview.
- **Print is only disabled while printing.** Otherwise it says what's missing and moves to it, or opens the Connect window.
- While it prints, the preview shows what's being printed, not what's being edited: `render()` skips `paint()` until `stopper` is null. The paper follows the estimated speed and never passes the progress the printer reports.
- `layout.series()` works out the prints of a design with copies, `{n}` and `{item}`, and `Printer.printAll()` prints them through the ordinary `print()`, so pacing and fault checks stay the same. `error.printed` says how many came out.
- **A design is a one-off.** It's gone when the page closes or reloads, by choice: no saving, no draft. Only the printer, paper and similar settings are remembered, in `localStorage`.
- **The battery icon is only as fresh as the last check** (on connecting and before each print). Don't poll the printer for it: that might stop it from switching itself off. `batteryNow()` in `app.js` hides it over USB, where charging makes the reading too high.
- Phones are asked once about installing (`tp.install`), in a card above the Print bar. It's never shown on computers, where the browser has its own button.
- Files are classic `defer` scripts sharing `globalThis.WebThermalPrint`, not modules, so `index.html` also opens from disk. Load order is the order in `index.html`; `tests/load.mjs` reads it from there.
- A driver registers `TP.drivers[family] = { build, Session, ble, canStop, placesLeft }`. `build(job)` is pure and returns steps (`send`, `ask`, `wait`). `Session` holds everything that needs a live printer: start-up, status, faults, finishing.
- A transport is `{ kind, name, send(bytes, { bulk }), gate, onData(bytes, channel), onClose, close() }`. It must call `gate(size)` before every packet and send no more than the number it returns.
- `requestBluetooth()`, `connectSerial()` and `connectUsb()` resolve to a device whose model isn't known yet; `chooseModel()` decides, then `device.open(setup)` gives the transport.
- In `site/models.js`, empty, false and **zero** values are left out. Read missing numbers as 0.

## Things that look wrong but aren't

- **YHK sends paced bands, unlike TiMini-Print.** The printer drops bytes when its buffer fills and then needs a power cycle. Never send it a whole picture at once, and keep its bytes exactly as they are. `instaprint_core` in `escpos.js` exists to match the reference; YHK printers must use `yhk.js`.
- **`zlib.js` instead of `CompressionStream`:** the browser's version looks back 32 KB, which these printers can't. Its output can't match Python's byte for byte, so fixtures hold uncompressed rows.
- **Asking the printer what it is comes last.** A printer that doesn't know a question may print it as text, so `chooseModel()` never asks when the user picked a model or the name settles it.
- **A NIIMBOT printer can overrule the model you picked.** The B1 and B1 Pro share a name but not their dots per mm, and these printers can safely be asked. `Session.start()` then returns `{ model }` and `attachPrinter()` starts again with that one.
- **Newer NIIMBOT printers (`b1` and `v4`) differ from the D11 and D110 on purpose.** Each write holds whole packets, only models marked `bundle` take several at once, and a B1 prints nothing unless it's asked about itself first. They say a label is done even when rows got lost, so the `0xD3` row count is checked. One label per job, because the D110 and N1 ignore the rest.
- **Script addresses get `?v=<commit>` and the offline cache is per version.** Cloudflare lets browsers keep scripts for 4 hours but never the page, so without this a new page would run old scripts. In the repository `sw.js` says `dev`, which always asks the network first.
- **`sw.js` checks fingerprints before storing anything.** Cloudflare also keeps `sw.js` itself for a while, and the server ignores `?v=`, so an old `sw.js` once stored a new page with old scripts. Publishing now writes the hash of every script and style into `sw.js`, and an install that doesn't match is dropped. Images aren't hashed because a proxy may recompress them, nor the page because Cloudflare adds a script to it.
- **Browsers hide the Bluetooth address, packet size and advertising data.** That's why some models can't be told apart by name alone and why packets are kept capped at 180 bytes (or 20 bytes with **Small Bluetooth packets**).

## Tests

- `tests/printer.test.mjs`: the YHK driver against a simulated printer that loses data when flooded, as the real one does.
- `tests/drivers.test.mjs`: every model and paper must match TiMini-Print's reference hashes (`fixtures.json`) and detection rules (`detect_fixtures.json`). If one fails, fix the driver, not the fixture.
- `tests/design.test.mjs`: QR codes and barcodes against published examples, and arranging blocks on rolls and labels, paper edges and margins, dot styles, and copies, numbers and lists. Text and photos need a real canvas, so check those in a browser; Chrome's `BarcodeDetector` can read codes back.
- `tests/choose.test.mjs`: which model the page settles on, and when it asks the printer; older receipt printers.
- `tests/sessions.test.mjs`: simulated printers for every family's `Session` (start-up, pause/resume, faults, lost connection), runs of several prints, plus `zlib.js` and `raster.rotate`.
- `tests/transports.test.mjs`: BLE packet sizing/delay scaling, endpoint resolution, `gate()` pacing, read-only probes, Serial and USB transports.
- `tests/pwa.test.mjs`: every id and icon the scripts use is in the page, manifest/icon integrity, iOS/Android meta tags, strict CSP, version stamping, `sw.js` precache coverage, whole-version updates, offline fetch and Android Share Target handling.
- Any new or changed `Session` needs a simulated-printer test covering start-up, pause, out of paper and lost connection.

## Writing

Interface text and docs are in plain, short British English. Tell people what happened and what to do next.
