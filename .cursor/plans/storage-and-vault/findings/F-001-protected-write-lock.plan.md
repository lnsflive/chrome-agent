---
name: "F-001 Remembered-secret writes share one cross-panel lock"
overview: "Writes of remembered secrets and credential removals take the conversion's Web Lock; a stalled one can make another panel's protected write wait up to 10 s. Accepted for now."
---

# F-001 Remembered-secret writes share one cross-panel lock

No finding profile was found; the general checklist applies.

## Finding

An independent review of the passphrase work found that a save in one panel could race a
conversion in another and leave a remembered secret in plaintext on disk (or sealed under a
retired key version) if the saving window closed between its write and its after-check. A
credential removed during a conversion could also be written back by the conversion's switch.

## Decision: fixed in scope, with an accepted cost

Every remembered-secret write (`saveEntry` for remembered entries, `writeKey`, `dropKey`) runs
under the same Web Lock as `convert` (`withProtectLock` in `src/lib/protect.ts`), so a write lands
wholly before a conversion reads or after it has switched. Chrome releases the lock when a window
closes. Vault cleanup takes no lock: records are immutable and re-read, and a value a conversion
writes back has no metadata, which its sweep removes.

Cost: a stalled protected write in one panel makes another panel's protected write wait up to
10 s, then fail with "Another window is changing passphrase protection. Try again in a moment."
Ordinary saves (chats, settings, session-only entries) never take the lock. This is the narrow
form of the global lock the storage design dropped for freezing panels; it is accepted because
the alternative leaves plaintext on disk with protection on.

## Proof

`tests/protect.test.ts`: a remembered save in progress when a conversion starts; a write sealed
under the old version during a change; a credential removed while a conversion runs; a save
started while a conversion switches. Removing the lock from the vault write or from `dropKey`
fails one of them (mutation-checked).

## Revisit when

A user reports a "Try again in a moment" error in normal use, or panels stall on protected writes.
