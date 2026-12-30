---
name: "Settings in the Chrome side panel"
overview: "The chat sidebar opens a compact Settings index with six sections, focused editors and a predictable path back to the same conversation."
---

# Settings in the Chrome side panel

Use the existing Nuxt UI controls, typography, theme tokens and Lucide icons. Settings occupies the
panel like it does today. Keep one content column even when the user widens the panel.

## Navigation and layout

Each column below represents a separate screen. At 320 px the controls must still fit.

```text
Chats                    Settings                 Vault
─────────────────────    ─────────────────────    ─────────────────────
Chats             ×      ←  Settings              ←  Vault        + Add
Pinned            +      ─────────────────────    ─────────────────────
  Build notes            Providers          ›     Available on any site.
Recents                  MCP servers        ›     Sites can read values
  Login flow             Permissions   Auto ›     filled into a field.
  Release check          Vault              ›
  …                      Passphrase     Off ›     BASE_URL           ⋯
                         Instructions       ›     Env · Remembered
                                                  https://example.test
─────────────────────                             LOGIN_PASSWORD     ⋯
⚙  Settings                                       Secret · Session
                                                  ••••••••
```

- In `src/App.vue`, remove the header gear. Keep Toggle sidebar, New chat, title menu, temporary
  toggle and Export. Put a full-width **Settings** row with gear and top divider in the existing
  left `USlideover` footer, outside the scrolling Pinned and Recents list. Always visible, even
  with no history or a long list. Close the drawer before displaying Settings.
- In `SettingsPanel.vue`, use a fixed 48 px header with Back, title and optional Add. Use 12–16 px
  gutters, compact icon rows with at least 44 px tap height, muted secondary text and trailing
  chevrons. Show the mode and passphrase state as text. Reserve warning colors for risk and errors.
  Scroll only the body. Keep editor actions reachable above the keyboard, with bottom padding.
- Back travels editor → section → index → chat. Escape dismisses a menu or dialog first, then
  follows Back. Restore scroll and focus to the triggering row or the chat sidebar toggle.
  Keep ChatView mounted via `v-show` so streaming, draft, tab chips and temporary state survive.
  First run without providers opens Providers directly, with Add visible. Give it a path to the
  index and chat. After setup, the model picker is available in chat as before.
- Use real buttons, accessible names including the entry name, visible keyboard focus, associated
  form labels and announced validation errors. Wrap long names and URLs or expose full text on
  focus. Show loading, empty, error and retry states without jumping back to the index.
- Editors use local drafts. Cancel discards edits, Back on dirty forms offers Keep editing or
  Discard. Disable duplicate submits. Failed writes keep the editor open. Confirm removal by name.
  Clear sensitive fields on exit or lock. Never put entered secrets in errors or previews.

## Section behavior

| Section | What the user sees and can do |
| --- | --- |
| Providers | Keep OpenAI and Custom / gateway presets, endpoint, key, remember choice, Test, save validation, model refresh and removal. Distinguish Locked, Session and No key. |
| MCP servers | Keep Streamable HTTP URL, optional token, remember choice, Test, tool count, unique names, Never asks and removal. Keep existing connection invalidation. |
| Permissions | Reuse the composer mode picker and shared setting. Explain each mode. List Always allowed page actions and MCP tools with their origin or server and revoke action. Show an empty state. These grants never restrict vault entries. |
| Vault | Show the global-use notice, Add and entries as above. Row menu offers Copy placeholder, Edit and Remove. Copy only the token. Empty state explains Env and Secret with examples. |
| Passphrase | Off shows Set passphrase. Locked shows Unlock. Unlocked shows Change, Remove and Encrypt chat history. Explain coverage, session lifetime and loss of access if forgotten. |
| Instructions | Keep the custom instructions textarea and existing prompt behavior. Explain that the text goes to the provider. Save explicitly and show errors without losing edits. |

## Vault editor

```text
←  Add entry
Name
[ LOGIN_PASSWORD              ]
Kind
[ Env ] [ Secret ✓ ]
Value
[ ••••••••                    ]
☐ Remember on this device
Only available this session.
Preview   {{vault:LOGIN_PASSWORD}}
───────────────────────────────
             Cancel     Save
```

- Default new entries to Secret and session-only. Env reveals the value for editing and warns
  “Env values can appear in chats and exports.” Secret uses a masked input without reveal.
  Switching kind before saving clears the input. Existing entries retain their kind. Renaming
  warns that old placeholders stop working. Validate before saving and show the generated token.
- For an existing secret, show a fixed mask and a separate Replace action. Never load its value
  into a form. Saving metadata alone preserves the value. Require a new value for Replace.
  When Remember is checked without a passphrase, show “Saved unencrypted in this Chrome profile.”
  With protection enabled, label remembered secrets Encrypted. Env stays readable.
- Show “Available on any site. Sites can read values filled into a field.” Keep this notice in
  the Vault section. No site list, per-entry permission picker or extra usage dialog.

## Lock and verification

Use one Unlock form for Settings and blocked operations. Return to the interrupted screen after
unlock, without silently submitting a message or replaying a tool. Show an inline error on failure.
Set requires confirmation. Change requires the old passphrase and confirmation of the new one.
Remove requires the old passphrase and explains which records become readable. Show progress
during conversion and a clear retry path. Disable conflicting controls until conversion finishes.

Exercise 320 px and 480 px widths, light and dark themes, keyboard-only navigation, long lists,
empty first run, two panels, a streaming reply, temporary chat and unsaved drafts. Check no
horizontal scrolling, obscured actions or duplicate Settings entry. Browser suites and
`scripts/capture-readme.mjs` navigate through `tests/settings-nav.mjs`; `tests/e2e-settings.mjs`
covers these checks and writes review screenshots to `.probe/settings/`.
Use synthetic examples for screenshots. Include the sidebar footer, index, Vault and lock states.
