# ELO Governance

This document describes how decisions are made for ELO, how architectural changes are proposed, and how contributors become maintainers.

All project participants must follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Governance Model

ELO currently uses a **BDFL (Benevolent Dictator for Life) and Maintainer** model led by the project founder, `@MisterRaindrop` (see [MAINTAINERS.md](MAINTAINERS.md)). As the contributor community grows, responsibilities and merge authority expand across area maintainers while keeping clear accountability for architecture, security, and release quality.

## Roles

- **Contributors** open issues, participate in discussions, review pull requests, improve documentation, and submit code or design proposals. See [CONTRIBUTING.md](CONTRIBUTING.md).
- **Area Maintainers** hold review and merge authority for one or more subsystems (such as the desktop app, Rust daemon, Go relay, iOS companion, or plugins), triage issues, and shepherd RFCs in their domain.
- **Lead Maintainer (BDFL)** holds final tie-breaking authority on roadmap direction, cross-cutting architecture, security policy, and maintainer appointments.

## Decision Making

### Day-to-Day Changes

Routine bug fixes, incremental improvements, tests, and documentation updates follow the standard pull request workflow. Changes require:

1. Passing CI checks (linting, type-checking, unit tests, documentation checks, and security scans).
2. Review and approval by a maintainer responsible for the affected area.

### Architectural Changes (RFC Process)

Changes that affect a public contract, system architecture, security boundary, supported platform, or contributor workflow use the [RFC process](docs/rfcs/README.md):

1. Open a draft RFC based on [the RFC template](docs/rfcs/0000-template.md) in a pull request.
2. Gather public feedback during the **Discussion** phase.
3. Enter a **Final Comment Period** (at least seven calendar days) led by a maintainer with a proposed outcome and summary of open objections.
4. Record the final **Accepted** or **Rejected** decision and rationale in the merged RFC document.

### Consensus and Tie-Breaking

Maintainers aim for lazy consensus on routine changes and explicit consensus on RFCs. If maintainers cannot reach consensus after good-faith discussion, the Lead Maintainer makes the final call and records the rationale publicly on the issue, pull request, or RFC.

## Release Authority

Official releases are cut from protected `v*` tags on `main` through the [release workflow](.github/workflows/release.yml) with required environment approvals. Only maintainers authorized in the repository's `release` environment may approve signing, notarization, and publication of official artifacts.

Security vulnerabilities are handled privately under [SECURITY.md](SECURITY.md) before public release.

## Becoming a Maintainer

Contributors are invited to become maintainers based on sustained, high-quality participation rather than any single contribution. Typical signals include:

- Consistent, well-tested pull requests and thoughtful code reviews across one or more areas.
- Constructive engagement in issues, discussions, and RFCs aligned with the [Code of Conduct](CODE_OF_CONDUCT.md).
- Demonstrated care for ELO's security boundaries, cross-platform reliability, and user documentation.

Any existing maintainer may nominate a contributor. Appointments are approved by the Lead Maintainer with the nominee's consent and recorded in [MAINTAINERS.md](MAINTAINERS.md).

## Stepping Down and Emeritus Status

Maintainers may step down at any time by opening a pull request moving their entry to the **Emeritus** section of [MAINTAINERS.md](MAINTAINERS.md). Maintainers who have been inactive for an extended period may also be transitioned to Emeritus status after a reasonable check-in; they remain welcome to return whenever they choose.
