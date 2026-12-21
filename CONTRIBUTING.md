# Contributing to ndjson-log

Bug reports, fixes and documentation improvements are welcome. Report suspected vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

For anything larger than a small fix, open an issue first. This applies especially to new options or exports, so that we can agree on the approach before you write the code.

## Design goals

- **Zero runtime dependencies.** `dependencies` in `package.json` stays empty. Development tools belong in `devDependencies`, and benchmark tools in `bench/package.json`.
- **Works in compiled Bun executables.** The library must run from a `bun build --compile` binary without `node_modules`. Avoid worker threads, dynamic imports and files loaded at runtime.
- **A small API.** Only the exports of `src/index.ts` are public. Prefer improving existing behavior to adding an option. Custom writers cover most special cases.
- **Logging must not break the application.** Invalid configuration throws at setup. After that, unusual input, failing callbacks and failing destinations must not throw into the caller.
- **Valid output.** Each JSON record is one valid object on one line, without duplicate top-level keys. Redaction applies before any destination receives the record.
- **Bounded memory.** Anything that queues or retries needs a limit, and dropped records must be reported.

Full Pino or Winston compatibility is not a goal.

## Setup

You need [Bun](https://bun.sh), Node.js 22 or later, and npm.

```bash
git clone https://github.com/polybot-platform/ndjson-log.git
cd ndjson-log
bun install
bun run verify
```

`bun run verify` runs the linter, the type checker, the build and the test suite on Bun and Node.js.

| Command | Purpose |
|---|---|
| `bun run verify` | Everything required before a pull request |
| `bun run format` | Format and fix `src`, `tests` and `scripts` |
| `bun run test` | Build, then run the tests on Bun and Node.js |
| `npm run test:package` | Install the packed tarball and test it on Node.js, Bun, TypeScript and a compiled executable |

Tests import the compiled files in `dist`, so build before running a single file:

```bash
bun run build && node --test tests/redaction.test.mjs
```

Run `npm run test:package` when you change exports, types or `package.json`. Add new public exports to `scripts/consumer.mts`, which that check uses as the list of supported names.

## Tests

- Add a regression test for each bug fix, and check that it fails without the fix.
- Tests must pass on Bun and Node.js. CI also runs them on macOS and Windows, so avoid relying on platform-specific file or signal behavior.
- Check the raw output line where it matters. `JSON.parse` hides duplicate keys.
- Cover both JSON and pretty destinations when you change serialization or redaction.
- Use made-up values for secrets and personal data.

The generated tests print their seed in the test name. Set `NDJSON_TEST_SEED` to that number to replay a failure.

## Performance

Include benchmark results when you change serialization, level routing or a writer. Compare the code before and after your change on the same idle machine, on both runtimes:

```bash
npm run bench:prepare
node bench/fixture/hardening.mjs
bun bench/fixture/hardening.mjs
```

Alternate between the two versions and repeat each one several times, since a single run can vary by 10% or more. Report medians, along with your CPU and runtime versions. A slowdown can be worth it for correctness, but say so in the pull request.

[bench/README.md](bench/README.md) covers the first-time setup and the full suite. Commit changes under `bench/results` only when updating the published numbers.

## Pull requests

- Keep each pull request to one change, and link the related issue.
- Update the README and migration guides when behavior changes.
- Start commit messages with a type such as `fix:`, `feat:`, `perf:`, `docs:`, `test:` or `ci:`. Add `!` for a breaking change, as in `refactor!:`.
- Explain why the change is needed, not only what it does.

Contributions are released under the [MIT License](LICENSE).

## Testing the release workflow

Run **Release** manually from GitHub Actions on a branch to test the package
transfer. The build job uses the frozen Bun lockfile and saves the archive
checked by the isolated consumers. A separate job verifies its SHA-256 digest
and runs `npm publish --dry-run` without publishing credentials. Only a push
of a matching version tag can enter the protected `release` environment.

To keep the tested archive locally, run `npm run test:package -- --save-tarball`.
The command writes `ndjson-log.tgz` after all consumer checks pass.
