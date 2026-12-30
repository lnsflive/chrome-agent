---
name: "Rust type checking"
overview: "Check Vue and TypeScript with tsrs in default mode and verify the extension before publishing."
todos:
  - id: migrate-checker
    content: "Pin the compiler alias and Vue mapper and check the two affected model bindings."
    status: completed
  - id: verify-release
    content: "Run a frozen build, unit tests and all browser suites on the release candidate."
    status: completed
  - id: publish-release
    content: "Publish the verified revision and compare the hosted files with the tested build."
    status: completed
isProject: true
---

# Rust type checking

**Outcome.** Chrome Agent shipped from `bd0fcb8` with default-mode tsrs for both CLI checks
and the Vue mapper API. The release passed 119 unit tests and 340 browser checks. All 14
hosted files matched the tested bundle. The explicit TypeScript 7.1.2 fallback matched the
13 diagnostic probes and produced identical extension files.

## Current state

2026-12-29 on main. Deployment and verification of `bd0fcb8` are complete.

## Design

Pin `typescript` to `npm:tsrs@7.1.0` so the mapper resolves the Rust API.
Map the project's Vue sources and use the declarations shipped by component libraries.
Keep the Vault radio choices as literal types and accept only arrays from the multiple tab picker.
Use the ordinary checker because the fast preset can change diagnostics.
For a platform incompatibility, switch explicitly to TypeScript 7.1.2 and retain the Vue mapper.
A failed check stops the build regardless of compiler.
