# ndjson-log

A structured logger for **Bun** and **Node.js**. Write newline-delimited JSON to stdout or files, print readable development logs, or send batches to a collector.

## Why ndjson-log?

- **Zero runtime dependencies.** The package includes JSON serialization, redaction, pretty printing and batching.
- **No worker threads.** Formatting and sender callbacks run in the application process. A sender can return a promise so the logger can limit concurrent requests.
- **Compiled Bun support.** CI runs a standalone executable built from the packed library. See [tested runtimes](#tested-runtimes) for coverage.

Coming from Pino? See the [Pino and pino-pretty migration guide](https://github.com/polybot-platform/ndjson-log/blob/main/docs/migrating-from-pino.md) for side-by-side examples and key differences.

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

logger.info(
  { method: 'POST', path: '/api/chat', status: 200 },
  'Request handled',
)
logger.error(
  { err: new Error('Upstream timeout'), statusCode: 502 },
  'Provider failed',
)
```

Strings are messages. Pass a record to add top-level fields, or an `Error` to populate `err`. Arrays, dates, numbers, booleans, bigints and `null` go under `value`. A record whose `toJSON()` returns an array or scalar also uses `value`. Undefined, functions and symbols are omitted. A message that is not a string, such as a caught error passed second, is converted with `String()`.

## Benchmarks

These historical measurements predate the serialization and queue changes. See the [current benchmark harness](https://github.com/polybot-platform/ndjson-log/tree/main/bench) to measure the latest code.

The table shows **records per second** for the packed `ndjson-log` 0.1.0 and Pino 10.4.0 on Linux x64 (Intel Core Ultra 5 125H). Each round writes 10,000 records to a fresh temporary file. Rates use the median elapsed time of five rounds after two warmups, including drain, file sync and close. The ndjson-log benchmark explicitly calls `fsync`. The logger itself does not.

| Workload                     | Bun 1.5.0 ndjson-log | Bun Pino | Node 24.12.0 ndjson-log | Node Pino |
| ---------------------------- | -------------------: | -------: | ----------------------: | --------: |
| Structured request, sync     |              641,112 |  330,153 |                 463,774 |   282,630 |
| Structured request, buffered |              847,063 |  296,746 |                 635,975 |   201,830 |
| Request with mixin, sync     |              537,707 |  289,069 |                 374,132 |   251,486 |
| Error, sync                  |              305,171 |  240,900 |                 189,990 |   165,003 |
| Pretty, sync                 |              340,866 |  133,844 |                 225,018 |    78,164 |

The JSON cases use ISO timestamps, string levels, environment and PID. The request includes five HTTP and tenant fields. The mixin adds a request ID from `AsyncLocalStorage`. The error case reuses one error per process. Pretty printing runs in-process with colors disabled and uses pino-pretty 13.2.0 for Pino.

Both buffered writers use a 4,096 threshold on ASCII inputs. ndjson-log groups synchronous writes. Pino schedules asynchronous writes. File throughput depends on storage and workload. For request latency, memory snapshots and dropped records under load, see the [overload measurements](https://github.com/polybot-platform/ndjson-log/blob/f009c1ba240cde13afd37f23c56821da3e3cfcdb/bench/README.md#recorded-overload-results).

[Reproduction commands and methodology](https://github.com/polybot-platform/ndjson-log/blob/f009c1ba240cde13afd37f23c56821da3e3cfcdb/bench/README.md) · [Bun samples](https://github.com/polybot-platform/ndjson-log/blob/f009c1ba240cde13afd37f23c56821da3e3cfcdb/bench/results/bun.json) · [Node samples](https://github.com/polybot-platform/ndjson-log/blob/f009c1ba240cde13afd37f23c56821da3e3cfcdb/bench/results/node.json) · [Latency samples](https://github.com/polybot-platform/ndjson-log/blob/f009c1ba240cde13afd37f23c56821da3e3cfcdb/bench/results/latency.json)

## Public API

Import named exports from `ndjson-log`. The supported API covers creating loggers, configuring destinations and connecting custom writers. The only other package entry point is `ndjson-log/package.json` for metadata. Files under `dist/` are private.

| Purpose             | Runtime exports                                                                                         | TypeScript types                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Logging             | `createLogger`                                                                                          | `Logger`, `LoggerOptions`, `LogFn`, `LogLevel`, `LogLevelWithSilent`       |
| Record options      | Configured on the logger                                                                                | `TimestampOption`, `RedactConfig`, `Serializers`                           |
| Output destinations | `createStdoutDestination`, `createFileDestination`, `createPrettyDestination`, `createBatchDestination` | `DestinationConfig`, `PrettyOptions`, `BatchDestinationOptions`            |
| Writers             | `createStdoutWriter`, `createFileWriter`, `createFdWriter`                                              | `LogWriter`, `StdoutWriterOptions`, `FileWriterOptions`, `FdWriterOptions` |

A destination selects a format and optional minimum level. Its writer receives the formatted text. Use a custom writer to capture complete records while keeping the logger's serialization, field precedence and redaction rules.

```ts
import { createLogger, type LogWriter } from 'ndjson-log'

const lines: string[] = []
const writer: LogWriter = {
  write(line) {
    lines.push(line)
  },
  flush() {},
  close() {},
}
const logger = createLogger({
  redact: ['token'],
  destinations: [{ kind: 'json', writer }],
})

logger.info({ token: 'example' }, 'Captured')
logger.close()
console.log(JSON.parse(lines[0]).token) // [REDACTED]
```

### Migrating from early builds

The following implementation details were removed from the package entry point before 1.0. Direct imports of these names will break. The logger methods and destination factories are unchanged.

| Former exports                                                                                                     | Migration                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `LOG_LEVELS`, `LOG_LEVEL_WEIGHTS`                                                                                  | Use `LogLevel` or `LogLevelWithSilent` for typing and `logger.isLevelEnabled(level)` to check whether a record would be written. Keep an application-owned list if you need to enumerate levels. |
| `LEVEL_JSON_PREFIX`, `LEVEL_JSON_EPOCH_PREFIX`, `LEVEL_JSON_NO_TIME_PREFIX`, `getIsoTimestamp`                     | Set `timestamp` to `'iso'`, `'epoch'` or `false`. For a standalone UTC timestamp use `new Date().toISOString()`.                                                                                 |
| `formatJsonLine`, `FormatJsonLineParams`, `serializeBindings`, `serializeFieldsFragment`, `SerializeFieldsOptions` | Use `base`, `child()` and per-call fields. Capture complete lines as above. Partial JSON fragments have no public equivalent.                                                                    |
| `formatPrettyLine`, `FormatPrettyLineParams`                                                                       | Pass the writer to `createPrettyDestination({ writer, colorize: false })` and use `PrettyOptions` for formatting.                                                                                |
| `compileRedactor`, `CompiledRedactor`, `redactObject`                                                              | Pass a `RedactConfig` as `createLogger({ redact })`. Redaction applies to log output. There is no standalone object redaction API.                                                               |
| `serializeError`, `serializeValueSafe`                                                                             | Call `logger.error(err)` or log structured fields. Supply `serializers` for field-specific conversions. For a plain record, parse a captured JSON line.                                          |

## Logger configuration

### Levels & Dynamic Level Changes

Supported levels: `'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent'`.

Invalid levels, including destination thresholds and runtime changes, throw before taking effect. Buffer thresholds, batch sizes, queue limits and concurrency must be positive safe integers. Timer intervals accept whole milliseconds from 1 through 2,147,483,647.

Levels below the logger threshold, or that no destination accepts, are bound to a shared no-op function. You can change the logger level at runtime:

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

Use plain objects for `base`, child bindings and mixin results. Configuration errors throw at setup. If a mixin throws or returns an invalid value, the logger skips that context and still emits the call fields.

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
createLogger({ timestamp: 'iso' }) // default: ms-cached UTC ISO-8601 string
createLogger({ timestamp: 'epoch' }) // Unix milliseconds (number)
createLogger({ timestamp: false }) // omit "time"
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

Throwing field getters, serializers and `toJSON()` methods produce `[Unserializable]` without logging exception text. The logger converts bigints to strings, invalid dates to `null`, and ancestor cycles to `[Circular]`. Shared siblings remain separate values. Errors retain their messages, stacks, causes, `AggregateError` inner errors and enumerable custom fields at any key. Pretty output prints stacks separately and keeps error metadata.

Traversal stops at 64 levels (`[MaxDepth]`) for all records. When traversal encounters an error object, bigint or cycle, it also limits nested expansion to 10,000 entries (`[Truncated]`). Ordinary JSON records have no entry limit.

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

## Delivery and graceful shutdown

Delivery is **best effort**. Each destination handles its own failures. A successful `flushAsync()` means the drain finished, even if a writer dropped data or a sender rejected a batch. Use the callbacks below to track losses.

| Destination                             | `flush()`                                         | `await flushAsync()`                                    | Root `close()`                                                                    |
| --------------------------------------- | ------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Stdout, including default pretty output | Flushes buffered data unless a retry is scheduled | Waits for pending retries to finish or give up          | Makes a final attempt and leaves stdout open                                      |
| File                                    | Flushes buffered data unless a retry is scheduled | Waits for the same retries as stdout                    | Makes a final attempt and closes the file descriptor                              |
| Batch                                   | Requests dispatch, including a partial batch      | Waits for the queue to empty and active sends to settle | Stops intake and requests dispatch as capacity becomes available, without waiting |

### Stdout and files

Each writer preserves the order of retained chunks. Separate writers and processes sharing a descriptor can interleave output. The logger does not call `fsync` or wait for a downstream reader to consume stdout.

- **Buffering.** The default writes immediately. With `sync: false`, a writer groups chunks until it reaches `minLength` (4,096 characters by default) or its timer fires (100 ms by default). Both modes use `writeSync`. A blocking descriptor can block the event loop.
- **Backpressure.** Short writes resume at the next UTF-8 byte. Set `maxRetries` (default 10, zero disables retries) and `maxPendingBytes` (default 4 MiB, positive integer) on the writer, destination or default stdout logger. Retry delays double from 1 ms up to 512 ms and reset on progress. During a stall, the byte limit covers the unwritten tail and queued chunks. The writer drops chunks that would exceed the limit.
- **Failures.** Exhausting retries discards pending data. A permanent failure other than a full disk, or an abandoned partial write, disables the writer. A partial record may already have reached the destination. Pass `onError(error, droppedBytes)` to the writer or destination factory to observe failures. The default warns once per writer. Opening a file can still throw.
- **Full disk.** When the disk or quota is full, the writer drops records and reports each loss. After one second, the next record tries again, and logging resumes once a write succeeds. If a record was cut off, the next one starts on a new line, so an attempt that runs out of space can leave one incomplete line in the file. Skip lines that fail to parse.
- **File reopening.** Files append by default. If you relied on the previous behavior of clearing the file at startup, pass `append: false`. This truncates the file immediately on open.

For a custom writer, set `onWriterError(error)` on the destination to observe thrown errors and rejected drains. The default warns once per destination.

### Batch delivery

`createBatchDestination` calls `send(lines)` in the application process. Each string contains one JSON record without its trailing newline. Return a promise covering the entire send so the logger can count it toward concurrency and wait for it during a drain. Synchronous work inside `send` still runs on the logging thread.

- **Ordering.** Batches dispatch in queue order, by default at 100 lines or after 2 seconds. One send runs at a time. With `maxConcurrency` above one, batches may finish out of order.
- **Overflow.** The waiting queue defaults to 10,000 lines or 8 MiB of UTF-8 payload. When a new line would exceed either limit, the oldest waiting lines are evicted first. A line larger than `maxQueueBytes` is rejected without evicting anything. Each active batch can retain an additional `maxBatchSize` lines and up to `maxQueueBytes` bytes. These bounds exclude runtime overhead and sender allocations.
- **Failures.** Use `onDrop({ reason, count, bytes })` for `overflow` and `oversized` drops. Use `onError(error, batch)` for a thrown or rejected send. The logger does not retry failed batches. Without callbacks, these losses are silent. Report failures outside the affected logger to avoid recursive logging.

### Shutting down

Stop accepting work and let active requests finish logging. Then await `logger.flushAsync({ timeoutMs: 5000 })` and close the root logger in `finally`. New batch writes can extend a drain, while other destinations may buffer new records after their drains finish.

A timeout rejects only the caller's wait. It cannot interrupt a blocking write or cancel a send. Give network requests their own deadlines. Without a timeout a stalled sender can leave the drain pending indefinitely.

The library installs no signal handlers. Run the shutdown sequence from your own SIGTERM or SIGINT handler. At natural exit, buffered stdout and file writers attempt a final flush via one shared `beforeExit` listener. Batch timers do not keep the process alive. Explicit `process.exit()`, unhandled termination signals and forced shutdown can lose records.

### Offline HTTP example

Save this as `shutdown.mjs` in a project with `ndjson-log` installed. Run `node shutdown.mjs` or `bun shutdown.mjs`. The mock returns HTTP 503 without opening a network connection. The example reports one failed record even though the drain resolves.

```js
import { createBatchDestination, createLogger } from 'ndjson-log'

async function mockFetch(request) {
  await request.text()
  return new Response(null, { status: 503 })
}

let failed = 0
let dropped = 0
const logger = createLogger({
  destinations: [
    createBatchDestination({
      async send(lines) {
        const request = new Request('https://collector.invalid/logs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-ndjson' },
          body: lines.join('\n') + '\n',
          signal: AbortSignal.timeout(2000),
        })
        const response = await mockFetch(request)
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
      },
      onError(error, batch) {
        failed += batch.length
        console.error('Send failed', error.message)
      },
      onDrop({ count }) {
        dropped += count
      },
    }),
  ],
})

logger.info('Synthetic shutdown check')

try {
  await logger.flushAsync({ timeoutMs: 5000 })
} catch (error) {
  console.error('Drain incomplete', error)
  process.exitCode = 1
} finally {
  logger.close()
}

console.log(JSON.stringify({ failed, dropped }))
```

For a real collector, replace the URL and `mockFetch` with your endpoint and `fetch`. Adapt authentication and the payload format to your collector. Check `response.ok` because HTTP error responses can resolve normally.

## Tested runtimes

For production, choose a [maintained Node.js LTS release](https://github.com/nodejs/Release#release-schedule). The package declares `node >=20`. Node.js 20 reached end of life on April 30, 2026. CI retains a legacy compatibility check for that minimum.

CI runs the suite on Linux with Node.js 22, 24, 26 and Bun, and on macOS and Windows with Node.js 24 and Bun. Windows skips the POSIX SIGTERM test because that signal terminates the process there without invoking the handler. Natural and explicit shutdown tests run on all three platforms.

The Linux package check compiles an ESM consumer with `bun build --compile`, removes its installed dependencies, then verifies buffered JSON and pretty output from the executable. Deno compatibility is unverified.

## Development

```bash
bun install
bun run verify     # lint (Biome), type-check (tsc), build, Bun tests, Node tests
bun run format     # auto-format with Biome
```

Run `npm run test:package` with Node, npm and Bun installed to pack and install the tarball offline, type-check its public API, and run Node, Bun and a compiled standalone consumer. CI runs this check on Linux.

The generated serialization tests run 128 bounded cases per runtime. Set `NDJSON_TEST_SEED` to the integer printed in the test name to replay a run, or change it to explore different inputs.

## License

MIT
