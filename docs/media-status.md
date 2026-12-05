# Project media status

Project and current implementation: Chrome Agent 0.1.0, Chrome side-panel extension.
Source revision or working-tree state: first public commit.
Existing CMDB project ID, if available: none. The inventory does not hold project assets yet.
When it does, add: a `project` asset "Chrome Agent" (public, unreviewed); a `repository` asset
for `github.com/lnsflive/chrome-agent` with relationship `source-of` → the project; and `image`
assets for each file in `docs/screenshots/` with `represents` → the project.

| Asset needed | Actual state or subject to show | Existing source or proposed destination | Status | Capability or approval needed |
| --- | --- | --- | --- | --- |
| App identity | Extension icon and README hero | `scripts/icon.svg`, rendered to `public/icons/`; hero would go in `docs/cover-art/` | In progress elsewhere | The owner is producing the icon and logo separately. Until then the speech-bubble placeholder stays as the toolbar icon and the README has no hero. |
| Workflow screenshots | Current tab answer, attached tab, answer with screenshot tool, model picker, provider settings | `docs/screenshots/`, previews in `docs/readme/screenshots/` | Approved 2026-12-04 | Real extension UI against `tests/mock-provider.mjs` with fictional sample pages. Regenerate with `node scripts/capture-readme.mjs` after `pnpm build`. |
| Short demo recording | Asking about a tab and getting an answer | `docs/videos/` | Missing | Optional. Needs a screen recording of the panel docked in Chrome. |

Captures use a local test provider so no key, account or private endpoint appears in them.
