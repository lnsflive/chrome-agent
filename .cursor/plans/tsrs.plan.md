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
    status: in_progress
isProject: true
---

# Rust type checking

Use the same Rust compiler for command-line checks and the Vue mapper API.
Keep the default diagnostic behavior and the existing deployment checks.

## Current state

2026-12-29 on main. The compiler alias and scoped mapper match the tested candidate.
Both compilers passed the source diagnostic checks. The frozen build, unit tests and all six browser suites passed.
The next step is `publish-release`.

## Design

Pin `typescript` to `npm:tsrs@7.1.0` so the mapper resolves the Rust API.
Map the project's Vue sources and use the declarations shipped by component libraries.
Keep the Vault radio choices as literal types and accept only arrays from the multiple tab picker.
Use the ordinary checker because the fast preset can change diagnostics.
For a platform incompatibility, switch explicitly to TypeScript 7.1.2 and retain the Vue mapper.
A failed check stops the build regardless of compiler.
