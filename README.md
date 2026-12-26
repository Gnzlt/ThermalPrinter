<p align="center">
  <img src="site/logo.svg" alt="" width="88">
</p>

<h1 align="center">Web Thermal Print</h1>

<p align="center">
  Print text, pictures, QR codes and barcodes on 140+ thermal printers, straight from your browser.<br>
  No app, account or server.
</p>

<p align="center">
  <a href="https://github.com/Gnzlt/WebThermalPrint/actions/workflows/deploy.yml"><img src="https://img.shields.io/github/actions/workflow/status/Gnzlt/WebThermalPrint/deploy.yml?branch=main&amp;label=tests%20%26%20deploy" alt="Tests and deploy status"></a>
  <a href="https://gnzlt.com/WebThermalPrint/"><img src="https://img.shields.io/website?url=https%3A%2F%2Fgnzlt.com%2FWebThermalPrint%2F&amp;label=website" alt="Website status"></a>
  <a href="#supported-printers"><img src="https://img.shields.io/badge/printers-140%2B-3E5C76" alt="140+ printers"></a>
  <a href="#browser-support"><img src="https://img.shields.io/badge/browsers-Chrome%20%7C%20Edge-3E5C76" alt="Works in Chrome and Edge"></a>
  <a href="#development"><img src="https://img.shields.io/badge/dependencies-0-3E5C76" alt="0 dependencies"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-3E5C76" alt="MIT licence"></a>
</p>

<p align="center">
  <strong><a href="https://gnzlt.com/WebThermalPrint/">https://gnzlt.com/WebThermalPrint/</a></strong>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
    <img src="docs/screenshot-light.png" alt="A receipt with text, prices and a QR code being designed, next to its preview on paper" width="760">
  </picture>
</p>

## Features

- **Connects** over Bluetooth, USB or Serial.
- **Combines** text, pictures, QR codes, barcodes and columns in one print.
- **Previews** the result to scale on rolls, labels or A4.
- **Repeats** a design as copies, numbered labels or one print per line of a list.
- **Private and offline:** nothing you print is uploaded, and it works without a connection once opened.

## Getting started

1. Open **<https://gnzlt.com/WebThermalPrint/>** in Chrome or Edge.
2. Turn your printer on and press **Connect**.
3. Add what you want to print, check the preview and press **Print**.

## Supported printers

| Type | Examples | Connections |
|---|---|---|
| **Pocket and "cat" printers** | Tiny Print, Fun Print, iBleem, `GB01`–`GB03`, `GT01`, `MX05`–`MX11`, `MXW01`, `X6H`, `LX-D` | Bluetooth |
| **YHK mini printers** | `YHK-xxxx`, anko JLR-79430 | Bluetooth, USB |
| **Phomemo and Print Master** | `M02`, `M02S`, `M02 Pro`, `T02`, `M110`, `M120` | Bluetooth |
| **NIIMBOT** | `B1`, `B1 Pro`, `B2 Pro`, `M2-H`, `N1`, `D11`, `D11S`, `D11_H`, `D110`, `D110_M` | Bluetooth |
| **Label printers** | ToPrint `P1`, Eleph-label, Orgstra `S001`, XEasyLabel `HP6-C` | Bluetooth |
| **Portable A4** | Luck Jingle, LuJiang, QiRui (`A40`–`A42`, `A49`, `D80`, `U8`) | Bluetooth |
| **Receipt printers** | Most 58 mm and 80 mm ESC/POS printers | Bluetooth, USB |

> [!IMPORTANT]
> Only the **anko JLR-79430**, a YHK mini printer, has been tested on real hardware. The others are checked with automated tests and simulated printers, so they may need adjusting.

**Have one of the others?** Please [open an issue](https://github.com/Gnzlt/WebThermalPrint/issues/new) with its model, how you connected it and whether it printed. It helps even if everything worked.

## Browser support

| | Chrome, Edge and other Chromium browsers | Firefox, Safari |
|---|---|---|
| **Windows, macOS, Linux** | Yes | No |
| **Android** | Yes | No |
| **iPhone, iPad** | No | No |

Firefox and Safari don't let web pages connect to printers, and neither does any of the usual browsers on iPhone and iPad.

<details>
<summary><strong>Troubleshooting</strong></summary>

<br>

| Problem | What to try |
|---|---|
| The printer isn't in the list | Open **Printer not in the list?** in the Connect window |
| The wrong model is chosen | Press **Change** and pick the right one. It's remembered for that printer |
| Bluetooth prints come out garbled | Press the printer's name at the top and tick **Small Bluetooth packets** |
| USB doesn't work on Windows | Windows usually keeps USB printers to itself. Use Bluetooth instead |
| Printing stops half-way | Keep the tab open and in view until it finishes |
| The printer stops responding | Turn it off and on again, then reconnect |

</details>

## Development

It's plain HTML, CSS and JavaScript, with nothing to install or build. You need Python 3 to serve it as below, and Node.js for the tests.

```bash
git clone https://github.com/Gnzlt/WebThermalPrint.git
cd WebThermalPrint
python3 -m http.server 8437 --bind 127.0.0.1 --directory site   # http://localhost:8437/
node --test tests/*.test.mjs                                    # no printer or paper needed
```

| Path | What's in it |
|---|---|
| [`site/`](site/) | The whole web app |
| [`site/drivers/`](site/drivers/) | How to talk to each family of printers |
| [`tests/`](tests/) | Tests, reference data and simulated printers |
| [`PROTOCOL.md`](PROTOCOL.md) | Printer protocol notes |
| [`AGENTS.md`](AGENTS.md) | What each file does, and the rules for changing it |

**To host your own copy,** put `site/` on any static **HTTPS** host. Before publishing a change, run `node tools/stamp.mjs <copy of site> <version>` on that copy, so browsers don't mix old and new files.

## Contributing

Printer reports, bug reports and pull requests are welcome. Please run the tests first, and say which printer you tried it on, if any.

## Credits and licence

Web Thermal Print is released under the [MIT License](LICENSE). It builds on:

- [TiMini-Print](https://github.com/Dejniel/TiMini-Print) (Apache 2.0): most of the printer catalogue and drivers
- [ESCPOS-ThermalPrinter-Android](https://github.com/DantSu/ESCPOS-ThermalPrinter-Android) (MIT): receipt printer commands
- [niimbot-web-bluetooth](https://github.com/iscarelli/niimbot-web-bluetooth) (MIT): newer NIIMBOT printers and their label sizes
- [Cat-Printer](https://github.com/NaitLee/Cat-Printer) (CC0 files only): extra model names

Their full licences are in [`licences/`](licences/). This is an independent project, not connected with any printer maker. Product names belong to their owners.
