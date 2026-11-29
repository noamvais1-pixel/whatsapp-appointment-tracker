#!/bin/sh
# Re-applies the whatsapp-web.js fixes after every npm install:
#   PR #201850 - chat list crash ("Error: r") on current WhatsApp Web
#   PR #201923 - media sends failing with "Data passed to getter must include an id property"
#   PR #201697 - media downloads failing with a bare "t" on WhatsApp Web 2.3000.1048+ (reads from WA's own cache)
#   PR #201932 - downloadMedia hanging on expired media
#   PR #201990 - "reading Socket" crash: WhatsApp Web 2.3000.1056+ opens on /login without WAWebSocketModel
#
# npm install usually keeps the already-patched package, and `patch -N` does not reliably notice a fix that is
# already there (one fix was added a second time on every update; on 2026-11-29 that left phone 2 stuck on
# "loading chats"). So: skip when this exact set of fixes is already in, otherwise start again from the
# untouched package files and apply each fix once.
cd "$(dirname "$0")/node_modules/whatsapp-web.js" || exit 0
PATCHES=../../patches
STAMP="$(cat "$PATCHES"/*.patch | shasum | cut -c1-40)"
[ "$(cat .fixes-applied 2>/dev/null)" = "$STAMP" ] && exit 0

VER="$(node -p 'require("./package.json").version')"
TMP="$(mktemp -d)"
if (cd "$TMP" && npm pack --silent "whatsapp-web.js@$VER" >/dev/null 2>&1 && tar xzf "whatsapp-web.js-$VER.tgz") && [ -d "$TMP/package/src" ]; then
  rm -rf src && cp -R "$TMP/package/src" src
  rm -rf "$TMP"
else
  # no clean copy (offline?): leave the library as it is rather than patch it a second time
  rm -rf "$TMP"
  echo "[postinstall] could not fetch a clean whatsapp-web.js $VER; fixes not re-applied" >&2
  exit 0
fi

ok=1
for p in "$PATCHES"/*.patch; do
  patch -p1 -N -s --no-backup-if-mismatch < "$p" >/dev/null 2>&1 || { ok=0; echo "[postinstall] $(basename "$p") did not apply cleanly" >&2; }
done
find src \( -name '*.rej' -o -name '*.orig' \) -delete
[ "$ok" = 1 ] && echo "$STAMP" > .fixes-applied
exit 0
