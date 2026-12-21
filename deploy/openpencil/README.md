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

## Shared DCE6 releases

Keep the digest-pinned seed and Preview samples available even after the
first release. Point the seed settings above at an immutable copy. A moving
GitLab branch can change after the first style publication.

In Workbench, open **Settings → Design System → DCE6 shared components**.
In a writable FIG prototype use **文件 → DCE6 共享组件库**. Search by name,
Sketch ID, scene or Vue component. **编辑母版** opens the existing component
in the self-hosted OpenPencil editor. Review the original and modified
appearance, changed properties, inherited changes and selected project
impact. Closing a review without publishing leaves the shared library and
all projects unchanged. Use project design mode for a local instance override
or a project-specific component.

For publishing, configure the multi-user daemon with the hub's exact GitLab
base URL in `OD_FIG_LIBRARY_ORIGIN`, the numeric repository ID in
`OD_FIG_LIBRARY_PROJECT_ID`, its namespace and name in
`OD_FIG_LIBRARY_PROJECT_PATH`, and optionally a branch in
`OD_FIG_LIBRARY_REF` (default `main`). Use a private or internal repository.
The branch must already contain the checked seed under `dce6/library.fig`,
`dce6/preview.json` and `dce6/manifest.json`. The schema 1 manifest must
identify library `dce6`, file `library.fig`, its `sha256` and `bytes`, the
original `baseSha256`, `sketchSha256` and a `preview` object with `file`,
`sha256` and `bytes`. Keep the branch restricted to trusted publishers.

Publication uses the signed-in maintainer's GitLab lease. A single commit
updates the FIG and manifest with both previous file versions checked.
The daemon reads back that commit, verifies both files and the unchanged
samples, then records the release in its database. See the
[daemon data directory contract](../../AGENTS.md#daemon-data-directory-contract).
Do not configure an operator token for publishing. An unconfigured or
single-user service can inspect and preview a draft. Retrying the same
review after an interrupted acknowledgment reuses a matching commit.
A different GitLab edit stops the publish. A fresh database starts from
the configured seed. Preserve the database and release history in a
deployment migration.

New drafts use the active library. **同步项目** applies reviewed changes
to selected writable project drafts with individual revision checks.
Already aligned documents keep their revision. Resolve a stale edit or
incompatible mapping before retrying. **版本 → 预览回退** publishes an exact
previous archive as a new release. Synchronize affected drafts separately.
Past FIG revisions, locked review links and pinned deliveries keep their
original content.

The same operations are available via `od workbench library` with `--json`.
Use `list` to get `current.id`, then `master <id> --revision <current.id>`.
Pass JSON to `open`, `preview`, `publish`, `impact` or `sync` with
`--request-file <path|->`. The expected value is always the release record
ID from the review. Use `fileBase64` for a modified file or `restore` for a
historical release ID. Confirm a reviewed candidate by supplying the
returned `sha256` as `approvedSha256`. Both `impact` and `sync` require
`--project`. Review the affected masters with `{expected, affected}`
before publishing, check `{expected}` again after publication, then
apply `{expected, items: [{requirement, revision}]}`. Inspect every row's
result before marking a batch complete.
