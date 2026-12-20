# OpenPencil editor for FIG projects

Host the upstream browser build at the root of a dedicated trusted origin. Set
`NEXT_PUBLIC_OPENPENCIL_URL` to its absolute URL before building the web bundle
(or before starting `pnpm tools-dev`). The source Docker build accepts the same
build argument. A prebuilt bundle must already have this value. Use HTTPS for
both origins in production. Without configuration the host reports that the
editor is unavailable. It never sends files to a public fallback.

Validated with OpenPencil 0.19.0-beta.1. In a fresh checkout of
https://github.com/open-pencil/open-pencil at
`992f6377d034dd68d9dabb17ecfaa9b7051ee1c1`, set LOOM to this repository root.
Use the Bun version pinned in that checkout and follow its upstream package
build prerequisites. Supply the Noto Sans SC variable TTF and its OFL notice
from Google Fonts in FONT_DIR.

```sh
git apply "$LOOM/deploy/openpencil/loom.patch"
bun install --frozen-lockfile
bun run build:packages
VITE_OPENPENCIL_CLOUD=off bunx vite build --outDir dist-loom
cp "$FONT_DIR/NotoSansSC.ttf" "$FONT_DIR/OFL.txt" LICENSE dist-loom/
```

Serve dist-loom with the upstream license notices and correct WASM MIME type.
Restrict frame-ancestors to the workbench origin. The patch only registers the
local font and focuses the current artboard after the SDK opens the document.
The unpatched editor can open and save without automatic focus.

The native save request also works with `od workbench fig save` using
`{"action":"native","expected":1,"fileBase64":"…"}` in the request file.
The host stores the complete archive. The interactive preview consumes only
bound layers, their absolute geometry, text, typography, colors and radius.
Keep the generated frames and component bindings intact. Regeneration carries
forward mapped overrides only. Extra artwork remains in the old FIG version.
