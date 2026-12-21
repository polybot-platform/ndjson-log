# ndjson-log

Zero-dependency, high-performance **NDJSON logger** for **Bun** and **Node.js**.

Built as a lightweight, compiled-binary-friendly alternative to Pino + `pino-pretty`: no worker threads, no transitive packages, fast direct `JSON.stringify` serialization, built-in ANSI pretty output for development, redaction, custom serializers, and a non-blocking async batching transport for external collectors.

## Why ndjson-log?

- **Zero runtime dependencies.** JSON, pretty printing and batching are included.
- **No worker threads.** Pretty printing runs in-process. HTTP senders use a bounded queue.
- **Tested with Bun and Node.js.** CI also checks a compiled Bun executable.

## Installation

```bash
bun add ndjson-log
# or
npm install ndjson-log
```

## Quick Start

```ts
import { createLogger } from 'ndjson-log'

const logger = createLogger({
  level: 'info',
  base: { env: 'production', pid: process.pid },
})

logger.info('Server listening on port 3000')
// {"level":"info","time":"2026-12-20T22:58:00.123Z","env":"production","pid":1234,"msg":"Server listening on port 3000"}

logger.info({ method: 'POST', path: '/api/chat', status: 200 }, 'Request handled')
logger.error({ err: new Error('Upstream timeout'), statusCode: 502 }, 'Provider failed')
```

Strings are messages. Pass a record to add top-level fields, or an `Error` to populate `err`. Arrays, dates, numbers, booleans, bigints and `null` go under `value`. A record whose `toJSON()` returns an array or scalar also uses `value`. Undefined, functions and symbols are omitted.

## Benchmarks

Median records per second for the packed package and Pino 10.4.0 on Linux x64, Intel Core Ultra 5 125H. Each sample writes 10,000 records to a temporary file with ISO timestamps, string severity, environment and PID. Timings include the final drain, file sync and close. The table shows five measured rounds after two warmups.

| Workload | Bun 1.5.0 ndjson-log | Bun Pino | Node 24.12.0 ndjson-log | Node Pino |
|---|---:|---:|---:|---:|
| Structured request, sync | 641,112 | 330,153 | 463,774 | 282,630 |
| Structured request, buffered | 847,063 | 296,746 | 635,975 | 201,830 |
| Request with mixin, sync | 537,707 | 289,069 | 374,132 | 251,486 |
| Error, sync | 305,171 | 240,900 | 189,990 | 165,003 |
| Pretty, sync | 340,866 | 133,844 | 225,018 | 78,164 |

Buffered ndjson-log batches synchronous writes. Pino uses asynchronous writes. Pretty output uses pino-pretty 13.2.0 in-process for the comparison. Results vary with workload and storage. Under sustained overload, bounded queues can drop records.

See the [benchmark guide](https://github.com/polybot-platform/ndjson-log/tree/main/bench) for reproduction steps, individual samples, startup, memory, bundle size and latency under backpressure.

## Features & API

### Levels & Dynamic Level Changes

Supported levels: `'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent'`.

Invalid levels, including destination thresholds and runtime changes, throw before taking effect. Buffer thresholds, batch sizes, queue limits and concurrency must be positive safe integers. Timer intervals accept whole milliseconds from 1 through 2,147,483,647.

Disabled levels are bound to a shared no-op function, and you can change the level at runtime:

```ts
logger.level = 'debug'
logger.isLevelEnabled('debug') // true
```

### Child Loggers

Child loggers pre-serialize their extra static bindings once at creation time:

```ts
const workerLog = logger.child({ component: 'worker', queue: 'embeddings' })
workerLog.info({ jobId: '42' }, 'Job completed')
```

The root owns the writers. Closing a child silences that child and any loggers subsequently created from it. Existing nested loggers, siblings and the parent continue working. Closing the root silences the entire family and closes each distinct writer once. Flush and drain calls on any logger operate on the shared writers.

### Field precedence

For each top-level key, the last emitted value wins in this order — root bindings, child bindings from outermost to innermost, mixin, then call fields. A later object replaces the whole earlier value. Omitted values do not override earlier fields. JSON and pretty destinations share the same resolved values.

The logger controls `level` and `time`, even when timestamps are disabled. An explicit message wins over the message derived from a direct error, then a string `msg` field. Nested keys with those names remain unchanged.

### Request Correlation (`mixin` + `AsyncLocalStorage`)

```ts
import { AsyncLocalStorage } from 'node:async_hooks'
import { createLogger } from 'ndjson-log'

const als = new AsyncLocalStorage<{ requestId: string; tenantId?: string }>()

const logger = createLogger({
  mixin: () => als.getStore(),
})
```

### Timestamps

```ts
createLogger({ timestamp: 'iso' })   // default: ms-cached UTC ISO-8601 string
createLogger({ timestamp: 'epoch' }) // Unix milliseconds (number)
createLogger({ timestamp: false })   // omit "time"
```

### Redaction & Custom Serializers

Redaction matches structured fields after serializers and `toJSON()` run, including bindings, mixins and pretty inline fields. Direct errors use the same `err` paths as `{ err }`. Redacting a structured `message` also censors its sibling `stack`, which can repeat the message. The automatic message for a direct error comes from the prepared `err.message`.

Redaction leaves inputs unchanged. It does not search free text for secrets. Keep secrets out of explicit log messages.

```ts
const logger = createLogger({
  redact: {
    paths: ['password', 'req.headers.authorization', '*.token'],
    censor: '[REDACTED]',
  },
  serializers: {
    req: (raw) => {
      const req = raw as Request
      return { method: req.method, url: req.url }
    },
  },
})
```

### Serialization failures

Throwing field getters and custom serializers produce `[Unserializable]` without logging exception text. If native JSON encoding fails, the fallback converts bigints to strings, invalid dates to `null`, and ancestor cycles to `[Circular]`. Shared siblings remain separate values. The fallback hides objects with custom `toJSON` methods to avoid revealing their backing fields.

Fallback traversal stops at 64 levels (`[MaxDepth]`) or 10,000 entries (`[Truncated]`). These limits apply to the fallback and error traversal. They do not cap the size of ordinary JSON records.

### Dev Pretty Output & File Mirroring

```ts
import {
  createFileDestination,
  createLogger,
  createPrettyDestination,
} from 'ndjson-log'

const logger = createLogger({
  level: 'debug',
  destinations: [
    createPrettyDestination({
      inlineField: 'requestId',
      ignore: ['pid', 'env', 'requestId'],
    }),
    createFileDestination({
      path: './logs/dev.log',
      append: false,
      mkdir: true,
    }),
  ],
})
```

### Stdout and file delivery

File writers append by default. If you relied on the previous default of clearing the file at startup, set `append: false` explicitly. Opening a file in that mode immediately truncates it.

Set `sync: false` to buffer writes until `minLength` or `flushIntervalMs` is reached. Both modes use `writeSync`, so a blocking descriptor can still block the event loop.

Short writes resume at the next UTF-8 byte. On a transient stall, the writer retries up to ten times with exponential delays from 1 to 512 ms, resetting on progress. While stalled it retains up to 4 MiB and drops incoming chunks that would exceed the limit. Retry exhaustion drops pending data. Permanent failures and abandoned partial writes disable that writer to avoid appending to an incomplete record. Other destinations continue receiving logs.

- Pass `onError(error, droppedBytes)` to stdout, file or descriptor writers to observe failures. The default emits one warning per writer. Opening a file can still throw.
- For a custom destination, set `onWriterError(error)` on the destination to observe exceptions from its writer, including rejected drains. The default warns once per destination.
- Stop logging, then `await logger.flushAsync()` before `logger.close()`. A drain completes after delivery or reported failure. Synchronous `flush()` initiates retries and `close()` makes a final attempt without waiting for retries.

### Graceful shutdown

Stop accepting work, let active requests finish logging, then drain and close the root logger. For example, call this function from your application's shutdown handler after handling SIGTERM or SIGINT.

```ts
async function shutdownLogs() {
  try {
    await logger.flushAsync({ timeoutMs: 5000 })
  } catch (error) {
    console.error('Log drain timed out', error)
  } finally {
    logger.close()
  }
}
```

- `flush()` attempts buffered writes and requests batch dispatch. It returns before pending retries or asynchronous sends finish.
- `flushAsync()` waits for retained work. Concurrent batch writes can extend the drain. Other destinations can buffer new records after their own drain finishes. Stop producers first.
- A timeout rejects that wait only. It cannot interrupt a blocking write or cancel a send. Give network requests their own cancellation deadlines. Without a timeout a stalled sender can leave the drain pending indefinitely.
- Root `close()` stops new records and asks batch writers to dispatch retained lines as capacity permits. It does not await delivery.
- On natural exit, buffered file and stdout writers attempt a final flush via `beforeExit`. Batch timers are unreferenced. Explicit `process.exit()`, unhandled termination signals and forced shutdown can lose logs. The library installs no signal handlers.

### Shipping to Datadog, Splunk, Graylog, Loki, or Axiom

1. **Recommended in production (out-of-process):** Write NDJSON to `stdout` and forward it with your platform's log drain, Fluent Bit, Vector, Datadog Agent, or OpenTelemetry Collector.
2. **Direct push (in-process async batching):** Use `createBatchDestination` when you need to ship logs directly over HTTP without a sidecar or worker thread. By default, one send runs at a time. Increase `maxConcurrency` for parallel delivery if out-of-order completion is acceptable.

The waiting queue holds up to 10,000 lines or 8 MiB of UTF-8 payload by default, excluding trailing newlines. Overflow evicts the oldest waiting lines. A single line exceeding `maxQueueBytes` is rejected without evicting anything. Each active batch adds up to `maxBatchSize` lines and `maxQueueBytes` bytes. These bounds exclude runtime overhead and allocations made by `send`.

Use `onDrop` for overflow and oversized records, and `onError` for failed sends. Failed batches are not retried. Stop producing logs before awaiting `logger.flushAsync()`. It waits for retained sends to settle, so set a timeout in your sender.

```ts
import { createBatchDestination, createLogger, createStdoutDestination } from 'ndjson-log'

const logger = createLogger({
  destinations: [
    createStdoutDestination(),
    createBatchDestination({
      maxBatchSize: 100,
      flushIntervalMs: 2000,
      maxQueueSize: 10_000,
      maxQueueBytes: 8 * 1024 * 1024,
      maxConcurrency: 1,
      onDrop: ({ reason, count }) => console.warn('Logs dropped', reason, count),
      send: async (lines) => {
        const response = await fetch('https://http-intake.logs.datadoghq.com/api/v2/logs', {
          method: 'POST',
          signal: AbortSignal.timeout(5000),
          headers: {
            'Content-Type': 'application/json',
            'DD-API-KEY': process.env.DD_API_KEY ?? '',
          },
          body: JSON.stringify(lines.map((line) => JSON.parse(line))),
        })
        if (!response.ok) throw new Error(`Collector returned ${response.status}`)
      },
      onError: (err) => console.error('Log shipping failed:', err),
    }),
  ],
})

// Graceful shutdown
await logger.flushAsync()
```

### Compiled Binaries (`bun build --compile`)

Because `ndjson-log` has zero runtime dependencies and never spawns worker threads or resolves dynamic transport modules by path, it works out of the box inside Bun single-file executables in both dev and production modes.

## Development

```bash
bun install
bun run verify     # lint (Biome), type-check (tsc), build, Bun tests, Node tests
bun run format     # auto-format with Biome
```

CI runs the suite on Linux with Node 20, 22, 24 and Bun, and on macOS and Windows with Node 24 and Bun. The POSIX SIGTERM test is excluded on Windows, where sending this signal terminates the process without invoking the handler. Natural and explicit shutdown tests run everywhere.

Run `npm run test:package` with Node, npm and Bun installed to pack and install the tarball offline, type-check its public API, and run Node, Bun and a compiled standalone consumer. CI runs this check on Linux.

The generated serialization tests run 128 bounded cases per runtime. Set `NDJSON_TEST_SEED` to the integer printed in the test name to replay a run, or change it to explore different inputs.

## License

MIT
