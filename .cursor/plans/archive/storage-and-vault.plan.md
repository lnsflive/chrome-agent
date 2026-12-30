---
name: "Storage, vault and passphrase lock"
overview: "Make save failures recoverable, move Settings into the sidebar, add a profile-wide vault for page input and offer optional encryption at rest."
todos:
  - id: unlimited-storage
    content: "Add unlimitedStorage to the source manifest and packaged extension."
    status: completed
  - id: save-failure-toast
    content: "Handle chat, draft, settings and credential write failures with a persistent banner, retry and preservation of unsaved work."
    status: completed
  - id: save-failure-e2e
    content: "Cover persistent and one-shot failures, recovery, reopening, two panels and migration in unit and browser tests."
    status: completed
  - id: settings-in-sidebar
    content: "Move Settings into the fixed sidebar footer and implement the index, section navigation and existing editors from the Settings design."
    status: completed
  - id: settings-e2e
    content: "Update navigation helpers and verify onboarding, permissions, chat continuity and narrow-panel layout."
    status: completed
  - id: vault-store
    content: "Implement profile-wide named Env and Secret entries with session or remembered persistence in src/lib/vault.ts."
    status: completed
  - id: vault-settings-ui
    content: "Build the Vault list and editor with write-only secrets, replacement, removal and Copy placeholder."
    status: completed
  - id: vault-tool
    content: "Expose names and kinds through vault_keys and teach the model the placeholder grammar and use limits."
    status: completed
  - id: vault-substitution
    content: "Resolve act_in_tab typing tokens at execution time and align approval, card and page checks in all modes."
    status: completed
  - id: vault-redaction
    content: "Prevent disclosure through cards, tool results, subsequent page reads, screenshots, provider traffic, logs, history and exports."
    status: completed
  - id: vault-e2e
    content: "Verify cross-site reuse, ordinary approvals, sensitive-field limits, persistence and redaction with synthetic values."
    status: completed
  - id: lock-crypto
    content: "Implement versioned Web Crypto records, passphrase verification and session unlock in src/lib/lock.ts."
    status: completed
  - id: lock-migration
    content: "Add restart-safe conversion for enabling, changing or removing protection and toggling chat encryption."
    status: completed
  - id: lock-secrets
    content: "Protect remembered secrets, provider keys and MCP tokens and enforce lock state across all panels and callers."
    status: completed
  - id: lock-chats-option
    content: "Optionally protect existing and new chats, drafts and titles and provide locked history."
    status: completed
  - id: lock-ui
    content: "Build Passphrase settings and shared unlock, conversion progress, error and recovery screens."
    status: completed
  - id: lock-e2e
    content: "Test migration, wrong passphrases, restart, multiple panels, interrupted writes and change or removal."
    status: completed
  - id: docs-storage-vault
    content: "Update README privacy and usage guidance, refresh the product reference and regenerate sanitized screenshots."
    status: completed
isProject: true
---

# Storage, vault and passphrase lock

**Outcome (archived 2026-12-29).** Shipped on `main` and deployed at `2001692`. The release covers:

- save-failure recovery and `unlimitedStorage`;
- Settings in the sidebar;
- the profile-wide vault, with redaction across cards, results, screenshots, provider traffic and exports;
- passphrase protection, with optional chat-history encryption.

Chat writers, background maintenance and conversions coordinate through one Web Lock in two modes ([F-001](storage-and-vault/findings/F-001-protected-write-lock.plan.md)). Failed chat deletes are never retried; the user deletes again from the menu.

Tests now require Node 24 or later because they use Web Locks. Node 22 has none, so they refuse to run there. The NAS has no working Node 24, so this release was built and tested on a workstation (119 unit tests, 340 browser checks). The verified `dist/` was then copied to the hosted folder and checked file by file.

Left out on purpose: the open ideas in the [suggestions log](../reference/suggestions.plan.md), S-002 to S-008.

The agent can fill named values on any supported site in every permission mode. Settings lives at
the bottom of the chat sidebar. Users can recover from save failures and choose what to encrypt.

## Current state

2026-12-29 at `2001692` on `main`, pushed and deployed; archived. Every todo is done: storage and
save recovery, Settings in the sidebar, the portable vault, passphrase protection and optional
chat-history encryption, with README, product reference and screenshots current. Lifecycle
review corrections are in: unlock replays only saves the lock deferred; a failed chat delete is
never retried (not by Retry, not after unlock), keeps everything and says to delete again from the
menu; a locked screen returns to its chat and latest draft when protection is removed elsewhere;
a panel never writes back a draft it only restored; a failed session write after a conversion
reports the state that resulted. Chat writers, background maintenance and conversions coordinate
through one lock in two modes ([F-001](storage-and-vault/findings/F-001-protected-write-lock.plan.md)).
Verification: `pnpm build`, `pnpm test` 119 pass, `pnpm e2e` 78 + 41 + 50 + 79 + 40 + 52 pass.

Read the [product baseline](../reference/product.plan.md), [storage design and results](storage-and-vault/storage.plan.md),
[Settings design and wireframes](storage-and-vault/settings.plan.md) and
[deferred suggestions](../reference/suggestions.plan.md). Work in YAML order. Implement and
verify each slice together. Show the Passphrase row when its screen works. Do not
ship dead links or enable secret filling without redaction.

## Storage and recovery

Chats, settings and credentials are stored one key per record, so panels write at the same time
without a lock, and each panel queues its own writes. Revisions are immutable and resolved when
chats are listed; tombstones decide deletion. Failed saves show in a persistent banner with Retry,
and unsaved work stays in memory. The layout, the decisions behind it and what was verified are in
[storage-and-vault/storage.plan.md](storage-and-vault/storage.plan.md).

New stored data in later slices (vault entries, encrypted records) follows the same rules: one key
per record, tombstones or explicit removal, and tracked writes reported through the banner.

## Settings

Follow the [screen-by-screen design](storage-and-vault/settings.plan.md). Keep the chat mounted,
first-run provider setup reachable and the composer mode picker in sync. Preserve existing tool
grants, server controls and instructions. Verify each new section as it lands.

The screen stack is `src/components/SettingsPanel.vue`; each section or editor is a component in
`src/components/settings/` that exposes `dirty` (and `saving` for editors) so Back can ask before
discarding and a save is not mistaken for a removal in another panel. Mode labels and saving live
in `src/lib/modes.ts`, shared with the composer picker. Browser suites and the screenshot script
reach Settings through `tests/settings-nav.mjs`. Passphrase adds a row to the index, a
section component and a case in `tests/e2e-settings.mjs`.

## Portable vault

- One namespace per Chrome profile across sites, chats, windows and modes. No site metadata,
  origin allowlist, special approval or vault-specific Auto pause. Portability means reuse
  across sites. No account sync, file import or export of the vault in this scope.
- Entry metadata includes stable id, unique case-sensitive name matching
  `[A-Za-z_][A-Za-z0-9_]*`, kind `env` or `secret`, and remember flag. Use safe map keys.
  Preserve value whitespace. Reject empty values and duplicate names. Store session entries
  in session storage only. Remembered entries use local storage. Move or remove both metadata
  and value without stale copies. Synchronize changes across panels.
- `vault_keys` is read-only and returns names and kinds only. Never enumerate provider keys or
  MCP credentials. Env is visible and may enter chat or exports. Secret stays write-only.
  Never put secret values into prompts, model-generated tool arguments or UI state after save.
- Resolve only the text of `act_in_tab` for `type`. Allow embedded `{{env:NAME}}` in ordinary
  text. A secret must occupy the whole input as `{{vault:NAME}}`. Expand once, never recursively.
  Reject malformed reserved tokens, missing, removed, locked or mismatched entries and oversized
  resolved input before changing the page. Preserve the existing 5,000-character limit.
  Other arguments, URLs, chat prose, MCP and WebMCP payloads never trigger substitution.
- Allow a Secret in a password field or ordinary text input or textarea, including API key fields.
  Keep raw text and Env out of password fields. Refuse all typing into payment and OTP fields,
  even if also marked password. Keep secrets out of selects and rich editors. Preserve ordinary
  non-secret input behavior. Never return the resolved text, including in errors.
- Keep the tab, page URL, document and target checks. Site independence does not authorize a
  different destination after approval. Bind to the read document and element, recheck after
  approval and immediately before filling, and abort on navigation, replacement or type change.
  Resolve through trusted extension code only for the checked action. Pass only the required
  value into the isolated script and apply it there. Never inject the vault or the unlock key.
  Invalidate stale approvals after entry changes and require a fresh action. The approval time
  is the first time the action was let through: the SDK's recheck after Run keeps it.
- Every save is an immutable record (`vault:<id>:<rev>`, `vaultval:<id>:<rev>`), value and
  metadata in one `set` call. Cleanup removes only records older than the save that runs it, so
  concurrent or opposite moves never delete a newer save, and two windows saving at once leave
  one save whole. A move to session only is withdrawn and reported while a remembered record
  remains; removal reports a failed cleanup. Unversioned `vault:<id>` records read as the oldest.
- Migration for the lock must cover every persistent record: each remembered revision, including
  older ones an interrupted move or failed cleanup left, orphan values without metadata, and the
  unversioned layout. Session records and `vaultretired` never reach local storage. Addresses that held a secret reach the model as a page reference that trusted code
  maps back to the exact address; the model never sees the original.

## Approval and disclosure

| Mode | Ordinary fill, including a valid vault password | Submit or another risky action |
| --- | --- | --- |
| Manual | Show the ordinary card | Show the ordinary card |
| Auto | Run without a vault pause | Apply the existing risk checks |
| Full access | Run without a card | Run without a card |

All modes enforce field and page checks. Keep `inputApproval` in `agent.ts`, the disabled Run
state in `ChatView.vue`, and validation and execution in `input.ts` consistent. A valid vault
password must not inherit the blanket password refusal. Cards show destination, safe element
description, placeholder and submit intent. Never fall back to a sensitive field's value as its name.

- Redact before model transport and persistence, including streamed tool outputs, retries,
  branches, attached tab metadata, errors, Markdown and JSON exports. Do not mutate the stored
  tool input into plaintext. Keep raw values out of debug output and test artifacts.
- Exclude filled values from control descriptions and subsequent reads, including after a
  password reveal. Filter literal echoes in page text, titles, URLs and tool responses before
  truncation. Prevent screenshots from returning visible secrets. If reliable masking is unavailable,
  withhold capture for the affected document and return a safe explanation. Track protection
  across panels and repeated reads, including entry replacement or deletion.
- Explain the limit in the UI and README. Any receiving site can read, retain or transform a
  filled value. Page instructions can mislead the model into choosing a destination. Filtering
  cannot guarantee secrecy against a malicious receiving site. Keep page content untrusted.
- Use synthetic markers on two different mock origins in all three modes. Check login, ordinary
  text fields, submit approval, decline, navigation, replaced controls, missing keys, wrong kind,
  literal and Env password attempts, payment and OTP. Test readback and screenshot handling.
  Add in-memory request inspection to `tests/mock-provider.mjs` or intercept requests in tests.
  Assert absence from every provider request, card, tool result, saved conversation, draft,
  title and both exports. Check image handling separately. Never log the marker on failure.

## Passphrase and storage contract

| Data | Without a passphrase | Passphrase enabled |
| --- | --- | --- |
| Session-only entries and credentials | Session only | Session only, secrets gated by unlock |
| Remembered vault secrets, API keys and MCP tokens | Plaintext in their dedicated stores | Encrypted locally |
| Env, entry names, settings and endpoint metadata | Readable | Readable |
| Chats, drafts and index titles | Readable | Readable unless Encrypt chat history is on |

A remembered secret without a passphrase is expected in its dedicated store. Test that exception
separately from the guarantee about chat records. Keep session-only values out of local storage
through all conversions. Exports requested by an unlocked user are readable files.

- Use Web Crypto PBKDF2 with SHA-256, a high documented iteration count and random per-install
  salt refreshed on passphrase change. Use AES-GCM with fresh unique IVs per write, authenticated
  record identity and version, and an encrypted verifier. Store version and derivation parameters
  with the format. Never persist a passphrase. Keep only session-scoped unlock material in
  trusted extension session storage, serialized for Chrome storage and bound to the key version.
  Restrict vault and key access to trusted extension contexts.
- On startup distinguish locked from missing and unreadable data. Gate sending, retries, automatic
  tool continuation, model discovery, connection tests, MCP calls and protected edits before
  using credentials. Invalidate cached keys and MCP connections across panels on lock or rotation.
  Keep chat reading available by default. With chat encryption, unlock before restoring, rendering,
  exporting or writing history, including renamed and pinned titles, branches and drafts.
- Serialize conversions with all writers across panels. Stage a new version, verify every record,
  switch the active version, then clean obsolete copies before reporting success. Track progress
  durably without plaintext backups. On failure or restart resume cleanup or recover the last
  consistent version. Never replace unreadable records with empty defaults. Never silently
  downgrade protection. Removing the passphrase explicitly decrypts protected records and turns
  off chat encryption. Warn about forgotten passphrases and lack of recovery.
- Test a populated legacy profile, wrong passphrase, tampered records, insufficient space,
  interruption before and after switching versions, concurrent panels, session expiration,
  browser restart, change, removal and both chat-toggle directions. Verify logical storage
  including staging keys and old copies. Do not promise forensic erasure of prior disk writes.

`src/lib/lock.ts` implements the format: `lock:config` in local storage holds format, version,
PBKDF2-SHA-256 parameters (600,000 iterations, 16-byte salt) and an encrypted verifier; records
are `{ v, k, iv, ct }` sealed with AES-GCM-256, fresh 96-bit IVs and the storage key, format and
key version as authenticated data; `lock:unlocked` in session storage holds the raw key and its
version, checked against the verifier before use.

`src/lib/protect.ts` converts in one restart-safe step: it removes every local copy nothing uses
(older vault revisions, values without metadata, remembered copies behind session-only entries),
then writes `lock:config` and every converted record in a single `set` call, so an interruption
leaves the old or the new state. Unreadable records stop it unchanged. Turning protection off
writes `{ version: 0, last }` so versions are never reused. A Web Lock with a timeout serializes
conversions across panels. After the switch it sweeps until a pass is clean: a save in another
window between inventory and switch is sealed and any copy it removed is removed again.

Writes of remembered secrets go through `unlock.ts`: sealed while a passphrase is set, refused
while locked, and run under the conversion's lock with credential removals, so a conversion and a
write never interleave ([F-001](storage-and-vault/findings/F-001-protected-write-lock.plan.md)).
A record of another key version, or sealed with protection off, reads as damaged, not locked. A locked credential is kept apart from a missing one (`lockedKeys`); `usableKey` throws
before any request, and an edit cannot save a provider or server without its locked key. Locking
keeps the session's secret values for redaction in session storage, one key per value
(`vaultretired:<digest>`, capped at 500, oldest first), and clears credentials from open editors
in every panel. Locked chats and editors offer Unlock in place; nothing interrupted is resent.

Chat encryption is `chats: true` in `lock:config`, toggled by `setChatEncryption` (a conversion
under the same key). Revisions, renamed titles and drafts are sealed whole; a pointer keeps `rev`,
`base`, `updatedAt` and `model` readable and seals its automatic title as `t`. Chat records of
deleted chats are removed as obsolete. A change carries the setting to the new passphrase;
removal decrypts chats with everything else. Every chat writer and the background sweep hold the
protection lock shared and every conversion holds it exclusive, so no chat write is in flight during
a switch; a conversion rewrites only records whose form changes
([F-001](storage-and-vault/findings/F-001-protected-write-lock.plan.md)). While
locked, any chat record (even one found plain) reads as locked: `listChats` returns Locked chat rows, `loadChat` and `loadDraft` throw `LockedChat`, every
write throws `Locked`; the app shows an Unlock screen in place of the chat, and on unlock retries
the chat saves refused meanwhile (`retryUnsaved`), never resending to a model.

Implementation references are the [Chrome storage API](https://developer.chrome.com/docs/extensions/reference/api/storage),
[Chrome scripting API](https://developer.chrome.com/docs/extensions/reference/api/scripting)
and [Web Crypto API](https://www.w3.org/TR/webcrypto/).

## Delivery checks

Use mock services and a disposable profile. Run `pnpm test` and `pnpm e2e` against an up-to-date
extension build where authorized. Record actual results and any unverified steps. Refresh
README screenshots via `node scripts/capture-readme.mjs` including the hat-glasses toggle.
Document example placeholders, permissions, global site exposure, storage defaults, lock limits
and recovery. Update the product reference to match delivered behavior.
