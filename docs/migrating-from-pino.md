# Migrating from Pino and pino-pretty

This guide helps you decide whether `ndjson-log` covers the subset of Pino and `pino-pretty` your application uses, and shows side-by-side replacements for common patterns.

Full Pino compatibility is outside project scope. `ndjson-log` keeps a small API, zero runtime dependencies, and no worker threads so it works identically on Bun, Node.js, and standalone `bun build --compile` executables.

## Should you migrate?

| Need | Fits `ndjson-log`? | Notes |
|---|---|---|
| NDJSON stdout / file logging with ISO timestamps and string levels | Yes | Built-in defaults with no formatter or `stdTimeFunctions` setup. |
| Child loggers and `AsyncLocalStorage` request context | Yes | Supported via `logger.child()` and `mixin`. |
| Error serialization with `cause` and custom properties | Yes | Nested and direct errors serialize automatically. |
| Development pretty output without worker threads | Yes | In-process `createPrettyDestination()`, works in compiled Bun binaries. |
| Simple in-process HTTP log shipping | Yes | Bounded async `createBatchDestination()`. |
| Full `pino.transport()` / `thread-stream` ecosystem | No | No worker-thread transport loader or target resolution by package name. |
| `printf` interpolation (`%s`, `%d`, `%o`) | No | Use structured fields or template literals instead. |
| `fast-redact` bracket notation, `remove: true`, or function censors | No | Uses dot-separated paths, `*` wildcards, and a string `censor`. |
| Strict Pino API drop-in replacement | No | Call signatures, redaction order, file defaults, and shutdown differ. |

Every `ndjson-log` example below is complete, runnable ESM code verified by [`tests/migration-guide.test.mjs`](../tests/migration-guide.test.mjs) on both Bun and Node.js.

## Side-by-side examples

### Levels

In Pino, levels default to numeric values (`30` for `info`) unless you configure `formatters.level`. `ndjson-log` always emits string level labels (`"info"`, `"warn"`, etc.), supports `'silent'`, and exposes a validated `logger.level` getter/setter and `isLevelEnabled()`.

**Pino:**

```js
import pino from 'pino'

const logger = pino({
  level: 'warn',
  formatters: {
    level: (label) => ({ level: label }),
  },
})

logger.info('ignored')
logger.level = 'debug'
if (logger.isLevelEnabled('debug')) {
  logger.debug('debug enabled')
}
```

**ndjson-log:**

```js
// ndjson-log-example: levels
import { createLogger } from 'ndjson-log'

const logger = createLogger({ level: 'warn' })

logger.info('ignored')
logger.warn('warning emitted')

logger.level = 'debug'
if (logger.isLevelEnabled('debug')) {
  logger.debug('debug enabled')
}

logger.level = 'silent'
logger.fatal('silenced')
```

Invalid levels (at creation, on `minLevel`, or when assigning `logger.level`) throw a `RangeError` before taking effect.

### ISO timestamps

Pino defaults to numeric Unix epoch timestamps and requires `pino.stdTimeFunctions.isoTime` for ISO-8601 strings. `ndjson-log` defaults to millisecond-cached UTC ISO-8601 strings (`timestamp: 'iso'`), and also accepts `'epoch'` or `false`.

**Pino:**

```js
import pino from 'pino'

const iso = pino({ timestamp: pino.stdTimeFunctions.isoTime })
const epoch = pino({ timestamp: pino.stdTimeFunctions.epochTime })
const none = pino({ timestamp: false })
```

**ndjson-log:**

```js
// ndjson-log-example: timestamps
import { createLogger } from 'ndjson-log'

const iso = createLogger() // default: timestamp: 'iso'
const epoch = createLogger({ timestamp: 'epoch' })
const none = createLogger({ timestamp: false })

iso.info('iso timestamp')
epoch.info('epoch timestamp')
none.info('no timestamp')
```

### Child bindings

Both libraries support `child()` with pre-bound static fields. In `ndjson-log`, precedence is fixed (root bindings, outer child, inner child, mixin, call fields), and **only the root logger owns the shared writers**: closing a child silences that child and any descendants later created from it without closing the parent or siblings.

**Pino:**

```js
import pino from 'pino'

const logger = pino({ base: { service: 'api' } })
const worker = logger.child({ component: 'worker', queue: 'embeddings' })
worker.info({ jobId: '42' }, 'job completed')
```

**ndjson-log:**

```js
// ndjson-log-example: child-bindings
import { createLogger } from 'ndjson-log'

const logger = createLogger({ base: { service: 'api' } })
const worker = logger.child({ component: 'worker', queue: 'embeddings' })

worker.info({ jobId: '42' }, 'job completed')

worker.close()
worker.info('silenced after child close')
logger.info('parent still active')
logger.close()
```

### Request context (`AsyncLocalStorage`)

Both libraries use `mixin()` to attach per-request correlation fields from `AsyncLocalStorage`. In `ndjson-log`, a throwing `mixin()` or non-object return value is contained rather than crashing the request.

**Pino:**

```js
import { AsyncLocalStorage } from 'node:async_hooks'
import pino from 'pino'

const als = new AsyncLocalStorage()
const logger = pino({
  mixin: () => als.getStore() ?? {},
})

als.run({ requestId: 'req-123', tenantId: 't-1' }, () => {
  logger.info({ path: '/api/chat' }, 'handled')
})
```

**ndjson-log:**

```js
// ndjson-log-example: request-context
import { AsyncLocalStorage } from 'node:async_hooks'
import { createLogger } from 'ndjson-log'

const als = new AsyncLocalStorage()
const logger = createLogger({
  mixin: () => als.getStore(),
})

als.run({ requestId: 'req-123', tenantId: 't-1' }, () => {
  logger.info({ path: '/api/chat' }, 'handled')
})
```

### Errors

Pino relies on `stdSerializers.err` for `err` (and ignores nested `Error` instances unless serialized explicitly). `ndjson-log` automatically serializes direct `Error` calls, `err` / `error` fields, and nested `Error` values under any key—including `cause` and enumerable properties such as `statusCode` or `code`.

**Pino:**

```js
import pino from 'pino'

const logger = pino()
const err = Object.assign(new Error('Upstream timeout', { cause: new Error('ECONNRESET') }), {
  statusCode: 502,
})

logger.error({ err, provider: 'openai' }, 'provider failed')
logger.error(err)
```

**ndjson-log:**

```js
// ndjson-log-example: errors
import { createLogger } from 'ndjson-log'

const logger = createLogger()
const cause = new Error('ECONNRESET')
const err = Object.assign(new Error('Upstream timeout', { cause }), {
  statusCode: 502,
  code: 'E_UPSTREAM',
})

logger.error({ err, provider: 'openai' }, 'provider failed')
logger.error(err)
logger.error({ reason: new Error('nested failure') }, 'wrapped error')
```

### Pretty output

In Pino, pretty printing runs `pino-pretty` inside a worker thread via `pino.transport()`, which requires a separate dev dependency and can fail inside `bun build --compile` binaries. `ndjson-log` formats pretty lines in-process with `createPrettyDestination()`.

**Pino + pino-pretty:**

```js
import pino from 'pino'

const logger = pino({
  level: 'debug',
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: false,
      messageFormat: '{if requestId}[{requestId}] {end}{msg}',
      ignore: 'pid,env,requestId,tenantId',
    },
  },
})
```

**ndjson-log:**

```js
// ndjson-log-example: pretty-output
import { createLogger, createPrettyDestination } from 'ndjson-log'

const logger = createLogger({
  level: 'debug',
  base: { env: 'development', pid: process.pid },
  mixin: () => ({ requestId: 'req-abc', tenantId: 't-9' }),
  destinations: [
    createPrettyDestination({
      colorize: false,
      inlineField: 'requestId',
      ignore: ['pid', 'env', 'requestId', 'tenantId'],
    }),
  ],
})

logger.info({ status: 200 }, 'request handled')
```

`inlineField` covers the common `{if field}[{field}] {end}{msg}` prefix pattern. `pino-pretty` template strings, `customColors`, `translateTime` format strings, and `singleLine: false` multi-line field dumps are not implemented.

### File mirroring

Pino uses `pino.multistream()` with `pino.destination()` to mirror logs to both the console and a file. `ndjson-log` accepts an array of `destinations` directly, with independent `minLevel` thresholds and formatting per destination.

Note one important default difference: `createFileDestination()` defaults to **`append: true`** so restarting an app never erases earlier logs. Pass `append: false` explicitly to truncate on startup (matching `pino.destination({ append: false })`).

**Pino:**

```js
import pino from 'pino'

const logger = pino(
  { level: 'debug' },
  pino.multistream([
    {
      level: 'debug',
      stream: pino.transport({ target: 'pino-pretty', options: { colorize: false } }),
    },
    {
      level: 'info',
      stream: pino.destination({ dest: './logs/app.log', append: false, mkdir: true }),
    },
  ]),
)
```

**ndjson-log:**

```js
// ndjson-log-example: file-mirroring
import {
  createFileDestination,
  createLogger,
  createPrettyDestination,
} from 'ndjson-log'

const logger = createLogger({
  level: 'debug',
  base: { env: 'development', pid: process.pid },
  destinations: [
    createPrettyDestination({
      colorize: false,
      ignore: ['pid', 'env'],
      minLevel: 'debug',
    }),
    createFileDestination({
      path: './logs/app.log',
      append: false,
      mkdir: true,
      minLevel: 'info',
    }),
  ],
})

logger.debug('console only')
logger.info({ route: '/health' }, 'mirrored to file')
logger.close()
```

For production JSON mirroring to both stdout and a file, replace `createPrettyDestination(...)` with `createStdoutDestination()`.

## Key differences from Pino

### Call signatures

- `ndjson-log` supports two call shapes:
  - `logger.info('message')`
  - `logger.info(fields, 'message')` (or `logger.info(fields)` / `logger.error(err)`)
- Extra positional arguments after the second argument are ignored. After a string first argument, a second one is also ignored, and TypeScript rejects the call.
- Passing a non-record as the first argument (arrays, `Date`, numbers, booleans, `bigint`, or `null`) wraps it under `{ value }`. Objects whose `toJSON()` returns an array or scalar also land under `value`.
- `level` and `time` are always controlled by the logger (even with `timestamp: false`). An explicit `msg` argument takes precedence over a direct error's prepared `err.message`, which takes precedence over a string `msg` field in the object.
- Precedence is fixed as: root bindings < outer child < inner child < `mixin` < call fields. Duplicate top-level keys are never emitted in JSON output, and JSON and pretty destinations share the exact same resolved record.

### Interpolation (`printf`)

- `ndjson-log` does not implement `%s`, `%d`, `%i`, `%f`, `%j`, `%o`, or `%O` string interpolation.
- Migrate calls like `logger.info('user %s logged in from %s', userId, ip)` to structured fields (`logger.info({ userId, ip }, 'user logged in')`) or template literals when you only need plain text.

### Transports

- There is no `pino.transport()`, no `thread-stream` worker threads, and no dynamic loading of transport packages by name.
- **Recommended for production collectors (Datadog, Splunk, Graylog, Loki, Axiom):** emit NDJSON to `stdout` and ship it out of process with your platform's log drain, Fluent Bit, Vector, Datadog Agent, or OpenTelemetry Collector.
- **Direct in-process push:** use `createBatchDestination({ send, maxBatchSize, flushIntervalMs, maxQueueSize, maxQueueBytes, maxConcurrency, onDrop, onError })`. It runs on the application event loop with bounded queues (drop-oldest on overflow, reject oversized lines), bounded concurrency (default `1` for FIFO ordering), and no automatic retries. Return a promise covering the full request so concurrency limits and `flushAsync()` track it accurately.

### Redaction

- Accepts either a path array (`['password', 'req.headers.authorization', '*.token']`) or `{ paths, censor }` where `censor` is a string (default `'[REDACTED]'`).
- Does **not** support `fast-redact` bracket syntax (such as `req.headers["x-api-key"]`), `remove: true`, or function censors.
- Paths are validated at logger creation time as non-empty dot-separated strings (`TypeError` on invalid specs).
- Redaction runs **after** custom `serializers` and `toJSON()`, and covers root/child bindings, `mixin` output, pretty `inlineField` values, and direct or wrapped `Error` objects (including `err.token`).
- Redacting a structured `message` field also censors its sibling `stack` property, because stacks typically repeat the error message on line 1. A direct error's automatic `msg` comes from the prepared (already censored) `err.message`.
- Redaction does not scan free-form message strings and never mutates caller inputs.

### Shutdown behavior

- `ndjson-log` installs **no** `SIGINT`/`SIGTERM` handlers and has no equivalent of `pino.final()` or `transport.end()`.
- Stop accepting work, let active requests finish logging, then call `await logger.flushAsync({ timeoutMs: 5000 })` and `logger.close()` inside `finally`.
- `flushAsync({ timeoutMs })` rejects only the caller's wait; it cannot interrupt a blocking `writeSync` or abort an in-flight HTTP request. Give collector requests their own timeout (for example, `AbortSignal.timeout(2000)`).
- Only the root logger closes writers; calling `child.close()` silences only that child and future descendants.
- At natural exit, buffered stdout and file writers attempt a final flush through a single shared `beforeExit` listener. Batch timers are `.unref()`'d and do not keep the process alive. Explicit `process.exit()` and unhandled termination signals can still drop buffered or queued records.

See [Delivery and graceful shutdown](../README.md#delivery-and-graceful-shutdown) in the README for the full table of guarantees and the runnable HTTP shutdown example.
