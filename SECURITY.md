# Security policy

## Reporting a vulnerability

Please do not open a public issue, pull request or discussion for a suspected vulnerability.

[Report it privately on GitHub](https://github.com/polybot-platform/ndjson-log/security/advisories/new) instead. You need a GitHub account. Only you and the maintainers can see the report until an advisory is published.

Please include:

- the ndjson-log version or commit, the runtime and its version, and the operating system
- the logger configuration and a minimal example that reproduces the problem
- what an attacker could do with it

**Leave out real secrets.** Replace tokens, passwords, personal data and production log lines with made-up values, even in a private report. If a real credential was exposed in your logs, revoke it first.

## Supported versions

Fixes go into the latest release and the `main` branch. Older versions do not receive separate patches.

## Scope

Examples of what we treat as a vulnerability:

- a value matching a configured `redact` path that reaches any destination
- input that breaks a JSON record into several lines, or forges a record or a protected field
- logged data that crashes the application, hangs it, or makes memory grow past the documented limits

These are documented behavior, so a regular issue is fine:

- secrets in message text, error messages or stack traces that no `redact` path covers
- records lost during overload, failed sends or a forced exit
- control characters or line breaks in **pretty** output, which is meant for people reading a terminal. Use JSON output for untrusted data and log processing.

If you are not sure, report it privately.

## Public issues

Remove secrets before posting logs, configuration or stack traces in a regular issue. Redaction only covers the paths you configured, so check the text yourself.
