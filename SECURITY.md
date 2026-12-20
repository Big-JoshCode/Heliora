# Security Policy

## Reporting Security Issues

The Heliora team takes security vulnerabilities seriously. If you discover a vulnerability or security flaw in Heliora, please report it promptly.

### How to Report

Please **do not** open a public issue on GitHub for security vulnerabilities. Instead, report security issues directly to the maintainer via email:

- **Maintainer:** Aderonke Afolabi
- **Email:** [afolabiaderonke1995@gmail.com](mailto:afolabiaderonke1995@gmail.com)
- **Repository:** [https://github.com/CareConstellation/Heliora](https://github.com/CareConstellation/Heliora)

### Report Information

When reporting a vulnerability, please include as much detail as possible:

1. Type of issue (e.g. cross-site scripting, authentication bypass, data leak)
2. Detailed steps to reproduce the vulnerability
3. Any potential impact of the issue
4. Proof-of-concept code or screenshots if applicable

We will acknowledge receipt of your report within 48 hours and provide updates on resolution progress.

## Cryptographic Design & Threat Model

Heliora encrypts protected health information in the browser before it leaves the device. The full specification is in **[`docs/cryptography.md`](docs/cryptography.md)**. It covers every cipher suite (AES-256-GCM, ECDH P-256, ML-KEM-768 + X25519 hybrid KEM, Ed25519, ML-DSA, Poseidon, Groth16), key storage, a STRIDE threat model, and known gaps.

In short:

- **Encryption:** AES-256-GCM with per-file keys; streaming envelope for large files.
- **Key encapsulation:** ECDH P-256 + HKDF-SHA-256 + AES-KW, with an optional hybrid **ML-KEM-768 + X25519** (NIST SP 800-227) for post-quantum protection.
- **Signatures:** Ed25519 (Stellar wallets, SEP-10, SEP-53). ML-DSA is **not yet implemented**; see the warning below.
- **Zero-knowledge:** Groth16 over BN254 with Poseidon commitments.

> ⚠️ **Do not set `NEXT_PUBLIC_PQC_ENABLED=true` in production.** The ML-DSA signature functions behind that flag are placeholders (see [`docs/cryptography.md` §11](docs/cryptography.md#11-known-gaps-and-roadmap)).

When reporting a cryptographic issue, please reference the relevant section and threat ID (e.g. `T-5`) from the specification.
# Security Policy

## Reporting Vulnerabilities

Do not open public GitHub issues for security vulnerabilities.

- **Security email:** [afolabiaderonke1995@gmail.com](mailto:afolabiaderonke1995@gmail.com)
- **Encrypted reports:** PGP/GPG encryption is currently not available because no public project key is published. Send encrypted reports only after the maintainer provides a verified key.

Include:

- Vulnerability type and affected component
- Reproduction steps
- Expected and actual behavior
- Impact assessment
- Proof-of-concept or relevant screenshots
- Suggested remediation, if available

Reports receive an acknowledgment within 48 hours. Please allow reasonable time for investigation and remediation before public disclosure.

## PGP/GPG Key

A Heliora PGP/GPG key is not currently published. If encryption is needed, ask the maintainer to verify and provide the project's key through an independent channel.

Before using a key, verify its fingerprint against the maintainer's published identity.

## Severity Levels

| Severity | Criteria | Target initial response |
| --- | --- | --- |
| Critical | Active compromise, remote unauthorized access, private-health-data extraction, or loss of key integrity | 24 hours |
| High | Authentication bypass, significant data modification, broad authorization failure, or serious cryptographic flaw | 48 hours |
| Medium | Limited unauthorized access, meaningful integrity impact, or substantial privacy exposure | 5 business days |
| Low | Limited information disclosure or defense-in-depth weakness without direct exploitation | 10 business days |

Response targets are goals, not guarantees. Severity may change after investigation.

## Coordinated Disclosure

- Notify the maintainers privately.
- Keep vulnerability details confidential until a fix is released.
- Provide a practical disclosure window, generally 90 days.
- Coordinate any public disclosure, advisory, or CVE request with the maintainers.
- Do not publish patient data or other sensitive information.

## Safe Harbor for Researchers

Good-faith security research is authorized when it:

- Uses test accounts and test data
- Avoids denial of service or service degradation
- Avoids destructive actions or persistent data changes
- Does not access, modify, or disclose another person's data
- Stops after the minimum evidence needed to demonstrate the issue
- Does not exploit a vulnerability beyond proof of impact
- Reports findings promptly and does not demand payment or threaten disclosure

The maintainers will not pursue legal action for good-faith, scoped research that follows this policy. Activities outside these guidelines may not receive safe-harbor protection.

## Scope

In scope:

- Heliora web application
- Authentication and wallet integration
- Medical-record storage and amendment workflows
- API endpoints
- Encryption and key-management implementation
- Smart contracts deployed or maintained by this project

Out of scope:

- Third-party wallet providers
- Social engineering of maintainers or users
- Physical attacks
- Spam, rate-limit-only findings, and self-XSS
- Automated scanning that disrupts availability
- Production patient data

## Bug Bounty

No formal bug-bounty payment schedule is currently published. The maintainers may provide written acknowledgment for valuable reports. Submission of a report does not guarantee a monetary reward.

## Threat Model

See [`docs/security-policy.md`](docs/security-policy.md) and [`docs/cryptography.md`](docs/cryptography.md).

Do not open public issues or attach sensitive proof-of-concept material to GitHub discussions.
