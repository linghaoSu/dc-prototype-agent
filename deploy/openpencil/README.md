# OpenPencil editor for FIG projects

Host the upstream browser build at the root of a dedicated trusted origin.
Set `OD_OPENPENCIL_URL` in the daemon deployment to the editor's absolute
URL. Existing web bundles can use the runtime setting without a rebuild.
If it is absent, `NEXT_PUBLIC_OPENPENCIL_URL` at web build time or when
starting `pnpm tools-dev` supplies a fallback. The source Docker build accepts
that build argument. An invalid runtime setting blocks the editor. Never put
credentials, query parameters or a fragment in the URL. Use HTTPS for both
origins in production. Without configuration the workbench explains how to
enable the editor. It never sends files to a public fallback.

## Sketch source

Configure the daemon and the private editor build with a trusted, operator
provided source. Use `OD_FIG_SKETCH_FILE` for a readable local Sketch document
or `OD_FIG_SKETCH_URL` for an HTTP(S) download. The file takes precedence.
The URL must serve the archive directly. For File Browser's `/api/raw/`
endpoint, a 401 can also be resolved by an anonymous session on the same
origin. Redirects are refused. Keep the URL and archive out of project data.

Generation and library upgrades read the actual document and verify the used
artboards, visible placements and dependencies against their catalogue.
Unrelated edits elsewhere in the file do not require an exact file match.
If a required reference is unavailable the daemon reports it and leaves
the saved design intact. Opening an existing FIG does not fetch Sketch.

## Private editor build

Validated with OpenPencil 0.19.0-beta.1. In a fresh checkout of
https://github.com/open-pencil/open-pencil at
`992f6377d034dd68d9dabb17ecfaa9b7051ee1c1`, set LOOM to this repository root.
Use the Bun version pinned in that checkout and follow its upstream package
build prerequisites. The fonts [Nunito](https://github.com/google/fonts/tree/main/ofl/nunito)
and [Noto Sans SC](https://github.com/google/fonts/tree/main/ofl/notosanssc) ship with
their OFL notices in the web public assets. The four static Nunito 2.0 faces embedded in the DCE 6 Sketch file take precedence at weights 400–700. Serve all TTFs on the editor origin
as well so CanvasKit can load them without a third-party request.

```sh
git apply "$LOOM/deploy/openpencil/loom.patch"
cp "$LOOM/apps/daemon/src/services/fig-prototype/symbol-text.ts" packages/core/src/canvas/text/
bun install --frozen-lockfile
bun run build:packages
VITE_OPENPENCIL_CLOUD=off bunx vite build --outDir dist-loom --emptyOutDir
FONT_DIR="$LOOM/apps/web/public/fonts"
cp "$FONT_DIR/NotoSansSC.ttf" "$FONT_DIR"/Nunito*.ttf "$FONT_DIR/NotoSansSC-OFL.txt" "$FONT_DIR/Nunito-OFL.txt" LICENSE dist-loom/
OPENPENCIL_DIST="$PWD/dist-loom"
(cd "$LOOM" && corepack pnpm --filter @open-design/daemon exec tsx scripts/prepare-openpencil-icon-font.ts "$OPENPENCIL_DIST")
```

Run the final command with the Design Loom workspace dependencies installed.
It extracts the document's embedded DaoCloud icon font for that build only.
Keep this font on the authorized private editor origin. The open fonts supply
editable Chinese and Latin text. Original Sketch glyphs retain their imported
outlines until the designer changes the text or typography.

Serve dist-loom with the upstream license notices and correct WASM MIME type.
Restrict frame-ancestors to the workbench origin. The patch registers local
fonts, focuses the active artboard on open and enables the native shape shadow
for unpainted rectangles tagged by the Sketch importer. Imported single-line
labels carry their baseline with the font and layout settings that produced it.
Changing those settings or wrapping the text restores native alignment.
Use a clean build output
directory before copying fonts so the service worker does not attempt to precache
the full Chinese font on a subsequent build.
The unpatched editor can open and save but ignores those rendering hints.

The native save request also works with `od workbench fig save` using
`{"action":"native","expected":1,"fileBase64":"…"}` in the request file.
The host stores the complete archive. The interactive preview consumes only
bound layers, their absolute geometry, text, typography, colors and radius.
Keep the generated frames and component bindings intact. Regeneration carries
forward mapped overrides only. Extra artwork remains in the old FIG version.

## Verified DCE6 component library

The private, reusable master file is distributed independently of the web
bundle. Configure the daemon with `OD_FIG_LIBRARY_FILE` (an absolute path
to the read-only `dce6/library.fig` from the design-resource repository)
or `OD_FIG_LIBRARY_URL` (an operator-controlled direct HTTP(S) mirror of
the same file). Use the same setting for native-library integration tests.
The local file takes precedence. A mirror accepts the same File Browser
anonymous session exchange as Sketch and receives no project credentials.
The daemon verifies SHA-256 against `dce6-frames.json` before parsing the
library and keeps only the verified bytes in memory. Every project starts
with a fresh graph. Existing saved FIGs can still be read offline.

The library contains 123 source Symbols and 124 reusable groups plus their
470 dependencies. Keep the original Sketch configured separately for
checking the placement precedents on each generation. Never commit private
FIG or Sketch data to the service source repository.

Keep the verified `preview.json` alongside `library.fig` in a private checkout,
or configure `OD_FIG_PREVIEW_FILE` or `OD_FIG_PREVIEW_URL` explicitly when using
a mirror. These samples are used for the extended catalogue and imported
page controls. A wholly native draft needs only the approved library and
the original Sketch.
