# Security Policy

## Supported Versions

Security fixes are released as patch updates on the current `convex` minor compatibility line.

| Version | Supported |
| --- | --- |
| `1.52.x` | Yes |
| `< 1.52.0` | No |

## Reporting a Vulnerability

Please do not open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/filipemsilv4/convex-sim/security/advisories/new).

Please include:

- A clear description of the issue and potential impact.
- Affected `convex-sim`, `convex`, and Node.js versions.
- Minimal reproduction steps or a proof-of-concept test case.

### Response Expectations

- We aim to acknowledge private reports within **72 hours**.
- After confirmation, we will coordinate a fix, publish a patched release with npm provenance, and disclose the advisory once users have an upgrade path.

## Scope

`convex-sim` is an in-process test and simulation library (`devDependencies`) and is not intended to run as a production database server. Security reports are in scope when they affect:

- Arbitrary code execution, prototype pollution, or unintended host access during test execution.
- Violations of CSP / sandbox safety in `@edge-runtime/vm` (such as introducing `eval` or `new Function`).
- Package integrity, build artifacts, or npm provenance and release workflows.
