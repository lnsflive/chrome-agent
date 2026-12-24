---
name: "Suggestions log"
overview: "Ideas, risks and follow-ups for Chrome Agent that came up and were not acted on, each with what it is waiting on."
---

# Suggestions log

| ID | Raised | Suggestion | Why it matters | Waiting on |
| --- | --- | --- | --- | --- |
| S-001 | 2026-12-23 | Regenerate README screenshots for the hat-glasses temporary icon. | Current screenshots show the plain glasses icon. | Next screenshot pass (`docs-storage-vault`) |
| S-002 | 2026-12-23 | Saved test flows plus export of a run as a Playwright script, using resolved element names. | Turns an exploratory run into a repeatable test; the agent is not repeatable and has no assertions. | Decision to make testing a supported use |
| S-003 | 2026-12-23 | Fixtures through MCP: seed or reset test data before a flow. | Works today if such an MCP server exists; may need a documented pattern. | S-002 |
| S-004 | 2026-12-23 | Optional `chrome.debugger` input for pages that require trusted events, drag and drop, or file upload. | Simulated DOM events do not reach those; the debugger banner is the cost. | User need on a specific site |
| S-005 | 2026-12-23 | Auto's risk check is a word list; a harmless-named destructive control runs without asking. | Known limit of Auto, documented in the README. | Evidence of a real miss |
| S-006 | 2026-12-23 | Move chat history to IndexedDB if search or very large histories are needed. | `chrome.storage.local` reads whole keys; no indexing. | A real need for search or large histories |
| S-007 | 2026-12-23 | Listing reads every key (and each chat with more than one revision) to resolve revisions and leftovers. | Fine at hundreds of chats; on Chrome before 130 the `getKeys` fallback reads all values on each listing. | Evidence of slow listing |
| S-008 | 2026-12-23 | Fold the rest of the main suite's fixed waits (`waitForTimeout`) into state waits like the storage and Settings suites. | One flaked twice in four runs before it was rewritten; the others can flake the same way on a slow machine. | A flake in another fixed-wait check |
