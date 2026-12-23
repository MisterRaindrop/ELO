# ELO Security Policy

## Supported versions

Security fixes are provided for the latest stable macOS release. Install its latest patch to receive fixes. See [GitHub Releases](https://github.com/MisterRaindrop/ELO/releases) for the current stable version.

| Version | Security updates |
| --- | --- |
| Latest stable release | Supported |
| Earlier stable releases | Upgrade to the latest stable release |
| Previews, historical records, and development builds | Upgrade to the latest stable release |

## Reporting a vulnerability

1. Use GitHub Private Vulnerability Reporting. Open the repository's [Security Advisories](https://github.com/MisterRaindrop/ELO/security/advisories) page and select **Report a vulnerability** to reach the maintainers privately.
2. If the reporting form is unavailable, contact the [repository maintainer](https://github.com/MisterRaindrop) privately and request a secure channel before sharing details.
3. Include the affected version, macOS version, relevant settings, steps to reproduce in an environment you control, and the observed impact. Redact credentials and private data from logs and examples.
4. Keep descriptions of unpatched vulnerabilities and reproduction details private while the maintainers investigate. Use neither public issues nor pull requests to disclose a zero-day.

The maintainers aim to acknowledge reports within seven calendar days. After triage, they will share an initial assessment and coordinate remediation and disclosure with the reporter. Fix timing depends on severity and complexity.

If you cannot use GitHub Private Vulnerability Reporting, contact the maintainers privately via GitHub ([MisterRaindrop](https://github.com/MisterRaindrop)) to establish a private reporting channel before sharing technical details.

## Security boundaries

- ELO runs on the user's Mac and can open shells and Agent processes locally or over SSH. Commands run with the permissions of the relevant local or remote account. Use trusted hosts, tools, plugins, and workspace content.
- SSH secrets and stored application tokens use macOS Keychain. The desktop renderer uses context isolation and sandboxing. The authenticated loopback MCP service defaults to read-only for user-configured access.
- Mobile access uses pairing and TLS. The self-hosted relay also carries end-to-end encrypted Noise NK traffic between the iPhone and Mac. Connector webhooks may be configured for network access and require verification appropriate to the provider.
- Desktop release artifacts use Developer ID signing and Apple notarization. Report failures involving update integrity, credential exposure, unauthorized access, or bypasses of permission checks.
