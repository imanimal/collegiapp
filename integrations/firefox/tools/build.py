"""Package Collegiapp for Firefox (stdlib only, plus npx for signing).

    python integrations/firefox/tools/build.py          dist/collegiapp-firefox-<version>.zip, the unsigned extension
                                                        (load it in about:debugging)
    python integrations/firefox/tools/build.py --sign   also has Mozilla sign it as an unlisted add-on (free, not listed
                                                        on the add-ons site) and saves dist/collegiapp-firefox-<version>.xpi,
                                                        which Firefox installs for good. Needs an addons.mozilla.org API
                                                        key (https://addons.mozilla.org/developers/addon/api/key/) in
                                                        WEB_EXT_API_KEY and WEB_EXT_API_SECRET. Each version signs once:
                                                        bump manifest.json's version before signing again."""
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INCLUDE = ["manifest.json", "src", "icons", "fonts"]


def sign(version, dist):
    if not (os.environ.get("WEB_EXT_API_KEY") and os.environ.get("WEB_EXT_API_SECRET")):
        sys.exit("Set WEB_EXT_API_KEY and WEB_EXT_API_SECRET (your addons.mozilla.org API key) first.")
    npx = shutil.which("npx")
    if not npx:
        sys.exit("Signing needs Node's npx on PATH.")
    with tempfile.TemporaryDirectory() as tmp:
        src, out = os.path.join(tmp, "src"), os.path.join(tmp, "out")
        os.makedirs(src)
        for item in INCLUDE:
            p = os.path.join(ROOT, item)
            (shutil.copytree if os.path.isdir(p) else shutil.copy2)(p, os.path.join(src, item))
        subprocess.run([npx, "-y", "web-ext@8.10.0", "sign", "--channel", "unlisted", "--source-dir", src,
                        "--artifacts-dir", out, "--approval-timeout", "900000"], check=True)
        xpi = glob.glob(os.path.join(out, "*.xpi"))
        if not xpi:
            sys.exit("Mozilla accepted the upload but sent back no signed file yet; run again in a few minutes.")
        dest = os.path.join(dist, f"collegiapp-firefox-{version}.xpi")
        shutil.move(xpi[0], dest)
        print(dest)


def main():
    with open(os.path.join(ROOT, "manifest.json"), encoding="utf-8") as f:
        version = json.load(f)["version"]
    dist = os.path.join(ROOT, "dist")
    os.makedirs(dist, exist_ok=True)
    out = os.path.join(dist, f"collegiapp-firefox-{version}.zip")
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for item in INCLUDE:
            for base, _, files in os.walk(os.path.join(ROOT, item)):
                for name in sorted(files):
                    p = os.path.join(base, name)
                    z.write(p, os.path.relpath(p, ROOT).replace(os.sep, "/"))
            if os.path.isfile(os.path.join(ROOT, item)):
                z.write(os.path.join(ROOT, item), item)
    print(out)
    if "--sign" in sys.argv[1:]:
        sign(version, dist)


if __name__ == "__main__":
    main()
