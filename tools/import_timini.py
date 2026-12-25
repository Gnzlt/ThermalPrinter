#!/usr/bin/env python3
"""Refresh the printer catalogue and the test fixtures from a copy of TiMini-Print.

    git clone https://github.com/Dejniel/TiMini-Print /tmp/TiMini-Print
    python3 -m venv /tmp/venv && /tmp/venv/bin/pip install pillow
    /tmp/venv/bin/python tools/import_timini.py /tmp/TiMini-Print

Writes site/models.js (what each printer is and needs) and tests/fixtures.json (hashes of the bytes
TiMini-Print's own code produces for every model and paper, which our drivers have to match).
"""
import hashlib
import json
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent.parent
SOURCE = Path(sys.argv[1]).resolve()
sys.dont_write_bytecode = True
sys.path.insert(0, str(SOURCE))

from tests.helpers import install_crc8_stub  # noqa: E402

install_crc8_stub()
from timiniprint.devices.catalog import PrinterCatalog  # noqa: E402
from timiniprint.printing.raster_job import build_raster_job  # noqa: E402
from timiniprint.printing.settings import ImageMode, PrintSettings  # noqa: E402
from timiniprint.protocol.families import _tspl, bitmap  # noqa: E402
from timiniprint.raster import PixelFormat, RasterBuffer, RasterSet  # noqa: E402

CATALOG = PrinterCatalog.load()
# Another zlib can't produce the same compressed bytes, so fixtures hold the rows uncompressed and
# the compressor is tested on its own.
bitmap.compress_zlib = _tspl.compress_zlib = lambda data, **_options: data


def drop_empty(entry):
    return {k: v for k, v in entry.items() if v not in (None, False, [], {}, "", ())}


def settings(paper, level=3):
    return PrintSettings(paper_preset_key=paper, blackening=level, image_mode=ImageMode.ATKINSON)


# ---- site/models.js

def levels(profile):
    if profile is None:
        return None
    return [[p.low, p.middle, p.high] for p in (profile.image, profile.text)]


def paper_entry(p):
    return drop_empty({
        "label": p.label, "mode": p.paper_mode and p.paper_mode.value,
        "width": p.paper_width_px, "render": p.render_width_px if p.render_width_px != p.paper_width_px else None,
        "height": p.render_height_px, "left": p.left_padding_px, "top": p.top_padding_px or None,
        "rasterWidth": p.raster_width_px, "rasterHeight": p.raster_height_px, "maxHeight": p.max_height_px,
        "rotate": p.rotation_degrees or None, "mirror": p.mirror_horizontal,
        "mm": [p.nominal_width_mm, p.nominal_height_mm] if p.nominal_width_mm else None,
    }) | ({"left": 0} if p.left_padding_px == 0 else {})


def setup_entry(device):
    profile = device.profile
    encodings = {p.key: settings(p.key).resolve_image_pipeline(device, raster_formats=(PixelFormat.BW1,)).encoding.value
                 for p in profile.paper_presets}
    same = len(set(encodings.values())) == 1
    runtime = device.runtime_settings
    return drop_empty({
        "family": device.protocol_family.value, "variant": device.protocol_variant,
        "encoding": next(iter(encodings.values())) if same else encodings,
        "dpi": profile.dev_dpi, "classic": profile.use_spp,
        "smallPackets": profile.ble_mtu_request == 23,
        "speed": profile.speed and [profile.speed.image, profile.speed.text],
        "energy": levels(profile.energy),
        "density": levels(runtime.preset.density if runtime and runtime.preset and runtime.preset.density
                          else profile.density),
        "control": runtime and runtime.control_algorithm,
        "feeds": profile.post_print_feed_count, "back": profile.back_paper_num, "oneLength": profile.one_length,
        "a4xii": profile.a4xii, "canLabel": profile.can_print_label,
        "stream": [profile.stream.chunk_size, profile.stream.delay_ms],
        "papers": [p.key for p in profile.paper_presets], "paper": profile.default_paper_preset.key,
    })


TOPRINT_PATTERN = re.compile(r"^\(\?s:\(\?-i:\(\?!\.\*\(\?:([^)]+)\)\)\.\*\(\?:([^)]+)\)\.\*\)\)$")


def rule_entry(d):
    if d.mac_prefixes or d.mac_suffixes or d.excluded_mac_suffixes:
        raise SystemExit("A rule needs the Bluetooth address, which browsers hide. Decide how to show it.")
    not_contains, exact_case = None, False
    if d.name_pattern:
        match = TOPRINT_PATTERN.fullmatch(d.name_pattern)
        if not match or set(match.group(2).split("|")) != set(d.substrings):
            raise SystemExit(f"Unsupported name_pattern: {d.name_pattern}")
        not_contains = match.group(1).split("|")
        exact_case = True
    return drop_empty({
        "prefixes": d.prefixes, "exact": d.exact_names, "contains": d.substrings, "suffixes": d.suffixes,
        "not": d.excluded_prefixes, "notContains": not_contains, "exactCase": exact_case, "all": d.all_of,
        # Browsers can't read this either, but it says the match is a guess.
        "advert": bool(d.manufacturer_data_suffixes),
    })


def catalogue():
    papers, setups, setup_ids, models = {}, [], {}, []
    for model in sorted(CATALOG.models, key=lambda m: m.model_key):
        device = CATALOG.device_from_model(model.model_key)
        for p in device.profile.paper_presets:
            papers[p.key] = paper_entry(p)
        setup = json.dumps(setup_entry(device), sort_keys=True)
        if setup not in setup_ids:
            setup_ids[setup] = len(setups)
            setups.append(json.loads(setup))
        models.append(drop_empty({
            "key": model.model_key, "names": list(model.names), "apps": list(model.origin_ids),
            "rules": [rule_entry(d) for d in model.detections],
            "spaces": None if model.whitespace_mode.value == "remove" else model.whitespace_mode.value,
        }) | {"setup": setup_ids[setup]})
    apps = {o: CATALOG.origin_names((o,))[0] for m in models for o in m["apps"]}
    return {"apps": apps, "papers": papers, "setups": setups, "models": models}


def lines(value):
    dump = lambda v: json.dumps(v, ensure_ascii=False, separators=(",", ":"))  # noqa: E731
    if isinstance(value, dict):
        return "{\n" + "".join(f"{dump(k)}:{dump(v)},\n" for k, v in value.items()) + "}"
    return "[\n" + "".join(f"{dump(v)},\n" for v in value) + "]"


# ---- tests/fixtures.json

def dot(x, y):
    """The test picture: blank, solid, sparse, repeated and busy rows. tests/drivers.test.mjs draws the same."""
    kind = y % 16
    if kind < 2:
        return 0
    if kind == 2:
        return 1
    if kind < 6:
        return int(x % 97 == 5)
    return int(((x * 73 + y * 151 + (x * y) % 251) & 255) < 40 + y % 100)


def picture(width, height):
    return RasterSet.from_single(RasterBuffer(
        pixels=[dot(x, y) for y in range(height) for x in range(width)], width=width, pixel_format=PixelFormat.BW1))


def job_text(job):
    if all(s.operation.value == "send" for s in job.steps):
        return "stream " + job.payload.hex()
    return "\n".join(f"{s.operation.value} {s.data.hex()}" for s in job.steps)


def hash_job(device, paper):
    width = paper.render_width_px
    height = paper.render_height_px or (270 if width <= 640 else 40)
    height = min(height, paper.raster_height_px or height)
    raster = picture(width, height)
    default = paper.key == device.profile.default_paper_preset.key
    digest = hashlib.sha256()
    for is_text in (False, True) if default else (False,):
        for level in (1, 3, 5) if default else (3,):
            text = job_text(build_raster_job(device, raster, is_text=is_text, settings=settings(paper.key, level)))
            digest.update(text.encode() + b"\n\n")
    return [width, height, digest.hexdigest()[:16]]


def fixtures_for(model_key):
    device = CATALOG.device_from_model(model_key)
    result = {}
    for paper in device.profile.paper_presets:
        if device.protocol_variant == "d11_auto":
            for variant in ("d11_v1", "d110"):
                result[f"{paper.key}@{variant}"] = hash_job(replace(device, protocol_variant=variant), paper)
        else:
            result[paper.key] = hash_job(device, paper)
    return model_key, result


def detect_fixtures():
    names = {
        "", "   ", "Unknown Printer", "HP LaserJet",
        "YHK-1234", "yhk-1234", "YHK-LE", "YHK-le",
        "P1-1234", "p1-1234", "P1-LE", "P1-P2", "P1-p2", "P1-P11", "P1_1234",
        "P11-1234", "p11-1234", "P11-LE", "P2-1234", "p2-1234", "P5-1234", "P5-LE",
        "GB02SH-1234", "PPA2LH_1234", "D110-1234", "D11S-1234", "DL_X2Pro-1",
        "A41III-1", "APL86H_1", "  M02  ", "M 0 2", "  M02 Pro  ", "M02Pro",
        "MX 05", "mx05", "Mini Printer", "MINI PRINTER", "MiniPrinter", "D11-1234",
    }
    for model in CATALOG.models:
        names.update(model.names)
        for rule in model.detections:
            for trigger in (*rule.exact_names, *rule.prefixes, *rule.substrings, *rule.suffixes):
                names.add(trigger)
                names.add(trigger + "-1234")
                names.add(trigger.lower())
    advert_data = (bytes([0, 0, 0, 0, 0, 0, 0x59]),)
    plain = {}
    advert = {}
    for name in sorted(names):
        plain_keys = sorted(m.model.model_key for m in CATALOG.detect_model(name))
        advert_keys = sorted(m.model.model_key for m in CATALOG.detect_model(name, manufacturer_data=advert_data))
        plain[name] = plain_keys
        if advert_keys != plain_keys:
            advert[name] = advert_keys
    return {"plain": plain, "advert": advert}


def main():
    commit = subprocess.run(["git", "-C", str(SOURCE), "rev-parse", "--short", "HEAD"],
                            capture_output=True, text=True, check=True).stdout.strip()
    data = catalogue()
    out = [
        "// Made by tools/import_timini.py. Don't edit by hand; run it again instead.",
        f"// Data from TiMini-Print {commit}, Copyright 2026 Daniel Banecki, Apache License 2.0 (see licences/).",
        '"use strict";',
        "(globalThis.WebThermalPrint ??= {}).catalogue = {",
        *(f"{key}: {lines(value)}," for key, value in data.items()),
        "};", "",
    ]
    (ROOT / "site/models.js").write_text("\n".join(out), encoding="utf-8")
    with ProcessPoolExecutor() as pool:
        fixtures = dict(pool.map(fixtures_for, [m["key"] for m in data["models"]]))
    (ROOT / "tests/fixtures.json").write_text(lines(fixtures).replace(",\n}", "\n}") + "\n", encoding="utf-8")
    detect = detect_fixtures()
    (ROOT / "tests/detect_fixtures.json").write_text(
        json.dumps(detect, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n",
        encoding="utf-8",
    )
    print(f"{len(data['models'])} models, {len(data['setups'])} setups, {len(data['papers'])} papers, "
          f"{sum(len(f) for f in fixtures.values())} job fixtures, "
          f"{len(detect['plain'])} detect fixtures ({len(detect['advert'])} advert diffs) from {commit}")


if __name__ == "__main__":
    main()
