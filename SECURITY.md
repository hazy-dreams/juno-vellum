# Security Policy

## Reporting a Vulnerability

**Do not open a public issue for a security problem.** [Report it privately on GitHub](https://github.com/hazy-dreams/juno-vellum/security/advisories/new) instead. Only you and the maintainers can see the report. Include:

- A description of the vulnerability
- Steps to reproduce
- The potential impact
- Any suggested fix (optional)

This is a personal project, so there is no guaranteed response time. Fixes ship in the latest release only.

## Scope

This policy covers the code in this repository, including:
- The assistant runtime (`assistant/`)
- The gateway (`gateway/`)
- The CLI (`cli/`)
- The apps (`clients/`)
- The credential execution service (`credential-executor/`)
- The packages shared between services (`packages/`)

## Security Model

For how sandboxing, credential storage, permission modes and trust rules work, see the [Security Architecture documentation](assistant/docs/architecture/security.md).
