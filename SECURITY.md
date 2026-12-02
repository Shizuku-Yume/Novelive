# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Novelive, please report it privately rather than opening a public issue.

Use [GitHub Private Vulnerability Reporting](https://github.com/Shizuku-Yume/Novelive/security/advisories/new) on this repository and include:

- A description of the vulnerability and affected component
- Steps to reproduce (and a minimal `.novelive` package if relevant)
- Affected versions or commits
- Potential impact

Please do not open public issues for unpatched vulnerabilities.

## Scope

Reports covering these areas are especially relevant:

- Importing or playing untrusted `.novelive` story packages (archive extraction, path traversal, rendering/script sandbox)
- Local model provider credentials and encrypted configuration storage
- Electron main/preload IPC boundaries and filesystem access
- Auto-update metadata and package integrity verification

## Supported Versions

Security fixes apply to the `main` branch and the latest release.
