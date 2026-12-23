---
name: "Storage, vault and passphrase lock"
overview: "Make save failures recoverable, move Settings into the sidebar, add a profile-wide vault for page input and offer optional encryption at rest."
todos:
  - id: unlimited-storage
    content: "Verify the unlimitedStorage permission in the source manifest and packaged extension."
    status: in_progress
  - id: save-failure-toast
    content: "Handle chat, draft, settings and credential write failures with accurate feedback, retry and preservation of unsaved work."
    status: in_progress
  - id: save-failure-e2e
    content: "Complete the interrupted mock save test and cover persistent failures, recovery and reopening."
    status: in_progress
  - id: settings-in-sidebar
    content: "Move Settings into the fixed sidebar footer and implement the index, section navigation and existing editors from the Settings design."
    status: pending
  - id: settings-e2e
    content: "Update navigation helpers and verify onboarding, permissions, chat continuity and narrow-panel layout."
    status: pending
  - id: vault-store
    content: "Implement profile-wide named Env and Secret entries with session or remembered persistence in src/lib/vault.ts."
    status: pending
  - id: vault-settings-ui
    content: "Build the Vault list and editor with write-only secrets, replacement, removal and Copy placeholder."
    status: pending
  - id: vault-tool
    content: "Expose names and kinds through vault_keys and teach the model the placeholder grammar and use limits."
    status: pending
  - id: vault-substitution
    content: "Resolve act_in_tab typing tokens at execution time and align approval, card and page checks in all modes."
    status: pending
  - id: vault-redaction
    content: "Prevent disclosure through cards, tool results, subsequent page reads, screenshots, provider traffic, logs, history and exports."
    status: pending
  - id: vault-e2e
    content: "Verify cross-site reuse, ordinary approvals, sensitive-field limits, persistence and redaction with synthetic values."
    status: pending
  - id: lock-crypto
    content: "Implement versioned Web Crypto records, passphrase verification and session unlock in src/lib/lock.ts."
    status: pending
  - id: lock-migration
    content: "Add restart-safe conversion for enabling, changing or removing protection and toggling chat encryption."
    status: pending
  - id: lock-secrets
    content: "Protect remembered secrets, provider keys and MCP tokens and enforce lock state across all panels and callers."
    status: pending
  - id: lock-chats-option
    content: "Optionally protect existing and new chats, drafts and titles and provide locked history."
    status: pending
  - id: lock-ui
    content: "Build Passphrase settings and shared unlock, conversion progress, error and recovery screens."
    status: pending
  - id: lock-e2e
    content: "Test migration, wrong passphrases, restart, multiple panels, interrupted writes and change or removal."
    status: pending
  - id: docs-storage-vault
    content: "Update README privacy and usage guidance, refresh the product reference and regenerate sanitized screenshots."
    status: pending
isProject: true
---

# Storage, vault and passphrase lock

The agent can fill named values on any supported site in every permission mode. Settings lives at
the bottom of the chat sidebar. Users can recover from save failures and choose what to encrypt.

## Current state

2026-12-23 on `main`, implementation baseline `f6bde7b`. The uncommitted manifest adds
`unlimitedStorage`, ChatView catches chat and draft errors, and `tests/e2e.mjs` injects one
chat write failure. The run was interrupted. No passing E2E result is assumed. This review
inspected the diff and validated plan files only. Resume at `unlimited-storage`, preserving
all three edits, then finish the storage slice before changing navigation.

Read the [product baseline](reference/product.plan.md), [Settings design and wireframes](storage-and-vault/settings.plan.md)
and [deferred suggestions](reference/suggestions.plan.md). Work in YAML order. Implement and
verify each slice together. Show Vault and Passphrase rows when their screens work. Do not
ship dead links or enable secret filling without redaction.

## Storage and recovery

- Keep per-chat records and the index in `src/lib/history.ts`. Unlimited storage does not
  guarantee successful writes. Handle rejected writes and removals, including drafts cleared
  after sending, branch, rename, pin, delete, open chat, permissions and provider or MCP saves.
  Distinguish failed model cache refresh from a failed settings save.
- Identify the affected item and cause with a safe message. For capacity errors suggest exporting
  before deleting old chats. Export alone frees no space. Avoid raw exception text containing data.
  Deduplicate by operation and record. Clear only after that record's latest write succeeds.
  A chat save must never clear a failed draft warning or vice versa.
- Retain unsaved messages and edits in memory, offer Retry, and allow export of visible messages.
  Preserve them on Settings trips and chat switches. Explain that closing the panel can lose
  unsaved changes. Keep temporary chats entirely out of persistence and retry queues.
  Bind delayed saves to their original chat. Serialize overlapping writes so late retries cannot
  overwrite newer edits, resurrect deleted chats or drop another panel's index changes.
- Keep failed settings edits retryable. Roll back optimistic state and failed own-write markers.
  Never pair a new endpoint with an old credential on partial failure. Test failures in both
  storage areas. Confirm the old configuration still works or show a recoverable error.
- Test one-shot and sustained failures separately. Hold the retry until the toast is observed,
  restore the mock in finally, verify saved content after reopening and check draft-only recovery.
  Exercise the Settings and chat-switch paths, a non-quota failure and an unrelated successful save.

## Settings

Follow the [screen-by-screen design](storage-and-vault/settings.plan.md). Keep the chat mounted,
first-run provider setup reachable and the composer mode picker in sync. Preserve existing tool
grants, server controls and instructions. Verify each new section as it lands.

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
  Invalidate stale approvals after entry changes and require a fresh action.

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

Implementation references are the [Chrome storage API](https://developer.chrome.com/docs/extensions/reference/api/storage),
[Chrome scripting API](https://developer.chrome.com/docs/extensions/reference/api/scripting)
and [Web Crypto API](https://www.w3.org/TR/webcrypto/).

## Delivery checks

Use mock services and a disposable profile. Run `pnpm test` and `pnpm e2e` against an up-to-date
extension build where authorized. Record actual results and any unverified steps. Refresh
README screenshots via `node scripts/capture-readme.mjs` including the hat-glasses toggle.
Document example placeholders, permissions, global site exposure, storage defaults, lock limits
and recovery. Update the product reference to match delivered behavior.
