# Getting Help and Support

Thank you for using ELO. Before opening a new issue or discussion, please check the resources below to find the fastest path to an answer.

## Documentation

Start with the built-in documentation in this repository:

- [Getting Started](docs/en/getting-started.md) — installation, verification, and initial setup
- [Troubleshooting](docs/en/troubleshooting.md) — common fixes for SSH, terminals, updates, and local voice
- [Architecture and Trust Boundaries](docs/en/architecture.md) — how local daemons, remote hosts, relays, and sandboxes work
- [Platforms](docs/en/platforms.md) — supported operating systems, architectures, and remote host requirements
- [Project Contract (`elo.yaml`)](docs/en/project-contract.md) — workspace configuration and CLI diagnostics (`elo doctor`, `elo diagnose`)
- [Updating and Uninstalling](docs/en/updating-and-uninstall.md) — release channels, updates, and clean removal

## Questions, Ideas, and Community Help

Use [GitHub Discussions](https://github.com/MisterRaindrop/ELO/discussions) for:

- Usage questions and workflow advice
- Troubleshooting help that does not look like a confirmed bug
- Feature ideas and design feedback before opening an RFC (see [docs/rfcs/README.md](docs/rfcs/README.md))

## Reporting Bugs

If you found a reproducible bug, search existing [GitHub Issues](https://github.com/MisterRaindrop/ELO/issues) first. If it has not been reported yet, open a new issue using the appropriate template and include:

- Your ELO version, operating system, and architecture
- Clear reproduction steps and expected vs. actual behavior
- Sanitized diagnostic output from `elo doctor` or `elo diagnose` (review and redact any secrets, hostnames, or private workspace paths before posting)

## Security Vulnerabilities

**Do not report security vulnerabilities in public GitHub issues, pull requests, or discussions.**

Follow [SECURITY.md](SECURITY.md) to submit a private report via [GitHub Security Advisories](https://github.com/MisterRaindrop/ELO/security/advisories).

## Code of Conduct

All community support channels are governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
