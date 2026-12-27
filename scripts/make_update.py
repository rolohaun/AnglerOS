#!/usr/bin/env python3
"""Publish the built app for the dongle's own updater (firmware/src/updater.cpp).

    python scripts/make_update.py --env tdongles3 --build 42

Writes pages/firmware/angleros-update-<build>.bin and update.json, and puts the
version in the browser installer's manifest.
"""

import argparse
import configparser
import hashlib
import json
from pathlib import Path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--env", required=True)
    ap.add_argument("--build", required=True, type=int)
    args = ap.parse_args()

    ini = configparser.ConfigParser(interpolation=None)
    ini.read("firmware/platformio.ini", encoding="utf-8")
    version = ini[f"env:{args.env}"]["custom_version"]
    label = f"{version} build {args.build}"

    app = Path("firmware/.pio/build", args.env, "firmware.bin").read_bytes()
    if label.encode() not in app:
        raise SystemExit(f"error: firmware.bin was not built as '{label}' (set ANGLEROS_BUILD)")

    # A new name per build, so a cached image never pairs with a newer update.json.
    out = Path("pages/firmware")
    name = f"angleros-update-{args.build}.bin"
    (out / name).write_bytes(app)
    info = {"version": label, "build": args.build, "file": name, "size": len(app),
            "sha256": hashlib.sha256(app).hexdigest()}
    (out / "update.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")

    manifest = Path(f"pages/manifest-{args.env}.json")
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["version"] = label
    manifest.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(info))


if __name__ == "__main__":
    main()
