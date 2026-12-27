# Build helpers

- `embed_web.py` — PlatformIO pre-build script that gzips `firmware/data` into the firmware and sets the version number.
- `make_update.py` — publish a build for the dongle's own updater (`update.json` plus the app image).
- `merge_bin.py` — merge PlatformIO artifacts into one flashable image for ESP Web Tools.
- `prepare_build.py` — (Phase 2) drop the generated `config.ini` into a Marlin checkout and select the PlatformIO env.
