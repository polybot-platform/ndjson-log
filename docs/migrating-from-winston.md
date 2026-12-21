# Migrating from Winston

This guide helps you decide whether `ndjson-log` covers the subset of Winston your application uses, and shows side-by-side replacements for common patterns.

Full Winston compatibility is outside project scope. `ndjson-log` keeps a small API, zero runtime dependencies, and no worker threads or stream pipelines so it works identically on Bun, Node.js, and standalone `bun build --compile` executables.

## Should you migrate?

| Need | Fits `ndjson-log`? | Notes |
|---|---|---|
| NDJSON stdout / file logging with ISO timestamps and string levels | Yes | Built-in defaults with no `format.combine()` setup. |
| Default metadata (`defaultMeta`) and child loggers | Yes | Supported via `base` and `logger.child()`. |
| `AsyncLocalStorage` request context | Yes | Supported via `mixin`. |
| Error serialization with `stack`, `cause`, `AggregateError`, and custom properties | Yes | Automatic without `format.errors({ stack: true })`. |
| Readable console output for local development | Yes | In-process `createPrettyDestination()`. |
| Separate `error.log` / `combined.log` files or simple HTTP shipping | Yes | `destinations` with `minLevel`, plus bounded async `createBatchDestination()`. |
| `logger.log(level, ...)` or `(message, meta)` call order | No | Uses `(fields, msg)` with level methods (`logger.info(...)`). |
| `format.splat()` (`%s`, `%d`, `%o`) interpolation | No | Use structured fields or template literals instead. |
| Custom `logform` pipelines or `winston-transport` streams | No | Output formats are `'json'` and `'pretty'`. |
| Built-in file rotation (`maxsize`, `maxFiles`, `winston-daily-rotate-file`) | No | Rotate externally (`logrotate` or container runtime) and call the file writer's `reopen()`. |
| Automatic `handleExceptions` / `handleRejections` / `exitOnError` | No | Register process handlers explicitly and flush before exit. |

Every `ndjson-log` example below is complete, runnable ESM code verified by [`tests/winston-migration-guide.test.mjs`](../tests/winston-migration-guide.test.mjs) on both Bun and Node.js.

## Side-by-side examples

### Levels

Winston's default npm levels (`error`, `warn`, `info`, `http`, `verbose`, `debug`, `silly`) do not map 1-to-1 to `ndjson-log`'s fixed levels (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`):

| Winston npm level | `ndjson-log` equivalent |
|---|---|
| `error` | `error` (or `fatal` for unrecoverable crashes) |
| `warn` | `warn` |
| `info`, `http` | `info` |
| `verbose`, `debug` | `debug` |
| `silly` | `trace` |
| `silent: true` | `level: 'silent'` |

There is no `logger.log(level, ...)`, so dynamic level dispatch calls `logger[level](...)` after checking that `level` is a valid level name.

**Winston:**

```js
import winston from 'winston'

const logger = winston.createLogger({
  level: 'warn',
  format: winston.format.json(),
  transports: [new winston.transports.Console()],
})

logger.info('ignored')
logger.warn('warning emitted')
logger.level = 'debug'
logger.log('debug', 'dynamic level')
```

**ndjson-log:**

```js
// ndjson-log-example: levels
import { createLogger } from 'ndjson-log'

const logger = createLogger({ level: 'warn' })

logger.info('ignored')
logger.warn('warning emitted')

logger.level = 'debug'
const dynamicLevel = 'debug'
if (logger.isLevelEnabled(dynamicLevel)) {
  logger[dynamicLevel]('dynamic level')
}

logger.level = 'silent'
logger.fatal('silenced')
```

Invalid levels (at creation, on `minLevel`, or when assigning `logger.level`) throw a `RangeError` before taking effect.

### JSON and ISO timestamps

Winston emits JSON only when you configure `format.json()` and adds timestamps only when you include `format.timestamp()`. `ndjson-log` emits NDJSON with millisecond-cached UTC ISO-8601 timestamps by default (`timestamp: 'iso'`), and also accepts `'epoch'` or `false`. Map Winston's `defaultMeta` to `base`.

**Winston:**

```js
import winston from 'winston'

const logger = winston.createLogger({
  defaultMeta: { service: 'api' },
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json(),
  ),
  transports: [new winston.transports.Console()],
})

logger.info('server ready', { port: 3000 })
```

**ndjson-log:**

```js
// ndjson-log-example: json-timestamps
import { createLogger } from 'ndjson-log'

const iso = createLogger({ base: { service: 'api' } })
const epoch = createLogger({ timestamp: 'epoch', base: { service: 'api' } })
const none = createLogger({ timestamp: false, base: { service: 'api' } })

iso.info({ port: 3000 }, 'server ready')
epoch.info('epoch timestamp')
none.info('no timestamp')
```

### Child bindings

Both libraries support `logger.child(bindings)`. Notice that **only the root logger owns the shared writers**: closing a child silences that child and any descendants later created from it without closing the parent or siblings.

**Winston:**

```js
import winston from 'winston'

const logger = winston.createLogger({
  defaultMeta: { service: 'api' },
  format: winston.format.json(),
  transports: [new winston.transports.Console()],
})

const worker = logger.child({ component: 'worker', queue: 'embeddings' })
worker.info('job completed', { jobId: '42' })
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

In Winston, attaching `AsyncLocalStorage` context requires a custom `winston.format()` transform. `ndjson-log` has a built-in `mixin()` hook, and safely contains a throwing `mixin()` or non-object return value.

**Winston:**

```js
import { AsyncLocalStorage } from 'node:async_hooks'
import winston from 'winston'

const als = new AsyncLocalStorage()
const addContext = winston.format((info) => {
  const store = als.getStore()
  if (store) Object.assign(info, store)
  return info
})

const logger = winston.createLogger({
  format: winston.format.combine(addContext(), winston.format.json()),
  transports: [new winston.transports.Console()],
})

als.run({ requestId: 'req-123', tenantId: 't-1' }, () => {
  logger.info('handled', { path: '/api/chat' })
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

Winston requires `format.errors({ stack: true })` to include error messages and stack traces properly. `ndjson-log` automatically serializes direct `Error` calls, `err` / `error` fields, nested `Error` values under any key, `cause` chains, `AggregateError` `errors`, and enumerable properties such as `statusCode` or `code`.

**Winston:**

```js
import winston from 'winston'

const logger = winston.createLogger({
  format: winston.format.combine(
    winston.format.errors({ stack: true }),
    winston.format.json(),
  ),
  transports: [new winston.transports.Console()],
})

const err = Object.assign(new Error('Upstream timeout'), { statusCode: 502 })
logger.error('provider failed', { err, provider: 'openai' })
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
const aggregate = new AggregateError([new Error('first'), new Error('second')], 'multiple failures')

logger.error({ err, provider: 'openai' }, 'provider failed')
logger.error(err)
logger.error({ reason: new Error('nested failure') }, 'wrapped error')
logger.error({ err: aggregate }, 'batch failed')
```

### Pretty console output

Winston commonly pairs `transports.Console` with `format.combine(format.colorize(), format.simple())` or `format.printf(...)` for local development. `ndjson-log` provides an in-process `createPrettyDestination()` with optional `colorize`, `inlineField`, and `ignore`.

**Winston:**

```js
import winston from 'winston'

const logger = winston.createLogger({
  level: 'debug',
  format: winston.format.combine(
    winston.format.colorize(),
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message, requestId, ...rest }) => {
      const prefix = requestId ? `[${requestId}] ` : ''
      return `[${timestamp}] ${level}: ${prefix}${message} ${JSON.stringify(rest)}`
    }),
  ),
  transports: [new winston.transports.Console()],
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

### File and HTTP transports

Winston's classic setup uses separate `transports.File` instances for `error.log` and `combined.log`, plus `transports.Http` for remote collectors. In `ndjson-log`, pass multiple entries in `destinations` with independent `minLevel` filters.

- `createFileDestination()` defaults to **`append: true`** (matching Winston's file append behavior). Set `mkdir: true` to create missing parent directories, or `append: false` to truncate on startup.
- For HTTP collectors (Datadog, Splunk HEC, Graylog, Loki, etc.), `createBatchDestination()` runs a bounded async batch queue on the event loop without worker threads.

**Winston:**

```js
import winston from 'winston'

const logger = winston.createLogger({
  level: 'debug',
  format: winston.format.json(),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: './logs/error.log', level: 'error' }),
    new winston.transports.File({ filename: './logs/combined.log', level: 'info' }),
    new winston.transports.Http({ host: 'collector.invalid', path: '/logs' }),
  ],
})
```

**ndjson-log:**

```js
// ndjson-log-example: file-and-batch
import {
  createBatchDestination,
  createFileDestination,
  createLogger,
  createPrettyDestination,
} from 'ndjson-log'

const delivered = []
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
      path: './logs/error.log',
      mkdir: true,
      minLevel: 'error',
    }),
    createFileDestination({
      path: './logs/combined.log',
      mkdir: true,
      minLevel: 'info',
    }),
    createBatchDestination({
      maxBatchSize: 10,
      flushIntervalMs: 5000,
      send: async (lines) => {
        // Replace with fetch(...) and check response.ok in production.
        delivered.push(...lines.map((line) => JSON.parse(line)))
      },
      onError: (err) => console.error('send failed', err),
      onDrop: ({ reason, count }) => console.error('dropped', reason, count),
    }),
  ],
})

logger.debug('console only')
logger.info({ route: '/health' }, 'combined and batched')
logger.error({ status: 500 }, 'all destinations')

await logger.flushAsync({ timeoutMs: 5000 })
logger.close()
console.log(JSON.stringify({ batchedCount: delivered.length }))
```

## Key differences from Winston

### Call signatures

This is the most common source of bugs when migrating from Winston:

| Winston | `ndjson-log` |
|---|---|
| `logger.info('handled', { status: 200 })` | `logger.info({ status: 200 }, 'handled')` |
| `logger.log('warn', 'slow query', { ms: 420 })` | `logger.warn({ ms: 420 }, 'slow query')` |
| `logger.info({ status: 200 })` | `logger.info({ status: 200 })` |
| `logger.error(err)` | `logger.error(err)` |

- `ndjson-log` accepts only `(msg: string)` or `(fields, msg?: string)`. Extra trailing arguments are ignored—so leaving Winston's `logger.info('handled', { status: 200 })` order intact would **silently drop** `{ status: 200 }`.
- Passing a non-record as the first argument (arrays, `Date`, numbers, booleans, `bigint`, or `null`) wraps it under `{ value }`. Objects whose `toJSON()` returns an array or scalar also land under `value`.
- `level` and `time` are always controlled by the logger (even with `timestamp: false`). An explicit `msg` argument takes precedence over a direct error's prepared `err.message`, which takes precedence over a string `msg` field in the object.
- Precedence is fixed as: root bindings < outer child < inner child < `mixin` < call fields. Duplicate top-level keys are never emitted in JSON output.

### Format pipelines and `format.splat()`

- There is no `winston.format.combine()`, `logform` transform pipeline, or `format.splat()` (`%s`, `%d`, `%j`) string interpolation.
- Use `timestamp` for timestamps, `serializers` for per-field conversions, `redact` for censoring secrets, `mixin` for request-scoped context, and structured fields or template literals instead of `%s`/`%d` placeholders.

### Transports and log rotation

- There is no `winston-transport` stream class hierarchy and no built-in file rotation (`maxsize`, `maxFiles`, or `winston-daily-rotate-file`).
- **Recommended in production:** emit NDJSON to `stdout` and let your container runtime, platform log drain, Fluent Bit, Vector, or `logrotate` handle shipping and rotation. If you log to a file, call [`reopen()`](https://github.com/polybot-platform/ndjson-log#log-rotation) on its writer after each rotation.
- **Direct HTTP push:** use `createBatchDestination()`. Queues are bounded (`maxQueueSize`, `maxQueueBytes`), overflow drops the oldest waiting lines, oversized lines are rejected, concurrency defaults to `1` for FIFO ordering, and failed batches are not retried automatically.

### Exception and rejection handlers

- `ndjson-log` does not provide `handleExceptions`, `handleRejections`, `exceptionHandlers`, `rejectionHandlers`, or `exitOnError`.
- Register explicit `process.on('uncaughtException', ...)` and `process.on('unhandledRejection', ...)` handlers in your application entrypoint if you want to log fatal errors, await `logger.flushAsync({ timeoutMs })`, close the root logger, and exit.

### Redaction

- Winston has no built-in redaction (users typically write custom `winston.format()` functions).
- `ndjson-log` ships non-mutating dot-path redaction with `*` wildcards and a configurable string `censor` (default `'[REDACTED]'`):
  - Runs **after** `serializers` and `toJSON()`.
  - Covers root/child bindings, `mixin` fields, pretty `inlineField` values, and direct or wrapped `Error` objects (including `err.token`).
  - Redacting a structured `message` also censors its sibling `stack` field (since stacks repeat the message on line 1).
  - Does not scan free-form message strings and never mutates caller inputs.

### Shutdown behavior

- `ndjson-log` installs **no** `SIGINT`/`SIGTERM` handlers and has no `logger.end()` / `'finish'` stream event.
- Stop accepting work, let active requests finish logging, then call `await logger.flushAsync({ timeoutMs: 5000 })` and `logger.close()` in `finally`.
- `flushAsync({ timeoutMs })` rejects only the caller's wait; it cannot interrupt a blocking `writeSync` or abort an in-flight HTTP request. Give HTTP requests their own deadline (for example, `AbortSignal.timeout(2000)`).
- Only the root logger closes writers; calling `child.close()` silences only that child and future descendants.
- At natural exit, buffered stdout and file writers share one `beforeExit` flush listener. Batch timers are `.unref()`'d and do not keep the process alive.

See [Delivery and graceful shutdown](../README.md#delivery-and-graceful-shutdown) in the README for the full table of guarantees and the runnable HTTP shutdown example.
