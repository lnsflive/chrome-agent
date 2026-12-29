# Project media status

Project and current implementation: Chrome Agent 0.1.0, Chrome side-panel extension.
Source revision or working-tree state: first public commit.
CMDB registration: pending. Record the Chrome Agent project, its repository, approved
cover and existing screenshots in the configured authoritative CMDB. The approved
cover's hash and provenance are in `docs/cover-art/provenance.json`.

| Asset needed | Actual state or subject to show | Existing source or proposed destination | Status | Capability or approval needed |
| --- | --- | --- | --- | --- |
| README identity | Original #1 artwork: red/yellow/green tabs and blue conversation dots | `docs/cover-art/cover.png`, linked above the README title | Approved 2026-12-04 | Owner selected the original #1 for the personal project. Provenance and source hash are recorded alongside the artwork. |
| Runtime identity | Approved #1 without lettering: red/yellow/green tabs and blue dots | Editable `scripts/icon.svg`; exported `public/icons/icon.svg` and 16/32/48/128px PNGs | Applied 2026-12-04 | Native vector reconstruction follows the approved mark, with no lettering, highlights or extrusion. Run `pnpm icons` to reproduce the runtime exports. Reload the extension after updating its loaded files. |
| Workflow screenshots | Attached tab, answers about the current and an attached tab (with screenshot tool), saved sessions, typing into a page paused in Auto with the permission menu, model picker, provider settings, Settings index, vault, passphrase with chat encryption | `docs/screenshots/`, previews in `docs/readme/screenshots/` | Approved 2026-12-04; sessions added and current-tab merged into answer 2026-12-23; page input and permission mode added 2026-12-23; all regenerated with Settings in the sidebar, the vault and the passphrase screen added 2026-12-29 | Real extension UI against `tests/mock-provider.mjs` with fictional sample pages. Regenerate with `node scripts/capture-readme.mjs` after `pnpm build`. |
| Short demo recording | Asking about a tab and getting an answer | `docs/videos/` | Missing | Optional. Needs a screen recording of the panel docked in Chrome. |

Captures use a local test provider and sample vault values, so no key, account, secret or private endpoint appears in them.
