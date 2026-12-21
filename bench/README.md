# Reproducing the logger benchmarks

Use a clean checkout, Node 20 or later, npm, and Bun on PATH. The published runs used Linux x64, Node 26.15.1, Bun 1.4.5 and npm 11.21.3. Allow loopback networking, child processes and at least 200 MiB of temporary space. Run one suite at a time on an idle machine. Disk speed, pipe capacity, scheduling and runtime versions affect the measurements.

From the repository root, run

```sh
bun install --frozen-lockfile
cd bench
bun install --frozen-lockfile --ignore-scripts
cd ..
npm run bench:prepare
node bench/run.mjs
node bench/latency.mjs
node bench/memory.mjs
```

Preparation builds the project, packs the npm artifact and installs it offline under `bench/fixture/node_modules`. Repeat it after source changes. Both runtimes load `ndjson-log` through the package export. Pino 10.4.0 and pino-pretty 13.2.0 are installed only in the benchmark project. Scripts overwrite the JSON files under [results](results/).

## Throughput and startup

[Node results](results/node.json) and [Bun results](results/bun.json) contain the environment, versions, individual samples and median throughput. Each runtime, logger and workload gets five fresh processes, alternating between loggers. In each process, two warmup rounds precede five measured rounds of 10,000 records. The median covers all 25 measured rounds, so one slow process cannot decide a result. Each round opens a fresh temporary file. Throughput is records divided by median elapsed seconds.

- All JSON workloads use ISO timestamps, string severity, environment and PID. The synthetic inputs are in [throughput.mjs](fixture/throughput.mjs). Child bindings and AsyncLocalStorage exercise request context. The error case reuses one Error per process. Libraries can differ in their representation of errors.
- Sync and buffered modes are separate. Both buffered configurations use a 4,096 threshold with ASCII requests. Pino uses asynchronous writes. ndjson-log groups synchronous writes.
- The pretty case uses single-line in-process formatting, no colors, and omits PID and environment. Pino passes serialized lines to pino-pretty's prettyFactory. The two text layouts differ.
- Timings exclude setup and validation. They include emission and final drain through file sync and close. Pino ends its destination and waits for close. The ndjson-log harness awaits flushAsync, explicitly calls fsync and closes the writer. Emission and drain times are also recorded separately. Every output file is checked for record count, final newline, and expected content.
- Startup measures a fresh process through import, creation, one structured write, drain, reporting and exit, including process overhead. Memory is sampled after draining, in bytes, without forcing GC. RSS and heap are snapshots, not peak usage.
- Bundle size counts minified Bun output bytes for a minimal logger entry point. It excludes the runtime and external transports. Both result files include the same Bun build measurement.

## Memory during a burst

[Memory samples](results/memory.json) come from five fresh processes per runtime, logger and mode. Each writes 50,000 structured requests to a file in one synchronous loop using the throughput fixture. The parent checks every output record. In buffered mode Pino can queue asynchronous writes until the loop yields, while ndjson-log writes synchronous groups during the loop. Applications that yield between requests may behave differently.

All values are medians in MiB. Each trial requests garbage collection after setup and again one event-loop turn after drain and close. We sample every 5,000 records without yielding. The highest of those ten RSS samples can miss short peaks. The README uses separate 10,000-record throughput trials without forced collection.

| Runtime | Mode | Logger | Ready RSS | Highest sampled writing RSS | Closed RSS | After GC RSS | After GC heap used |
|---|---|---|---:|---:|---:|---:|---:|
| Bun | sync | ndjson-log | 36.9 | 66.5 | 66.0 | 58.7 | 0.8 |
| Bun | sync | pino | 40.5 | 66.6 | 63.9 | 59.3 | 1.4 |
| Bun | buffered | ndjson-log | 36.9 | 62.1 | 62.3 | 56.9 | 0.8 |
| Bun | buffered | pino | 40.6 | 72.9 | 78.3 | 56.9 | 1.4 |
| Node | sync | ndjson-log | 52.9 | 63.4 | 63.4 | 63.4 | 4.8 |
| Node | sync | pino | 57.0 | 68.1 | 68.1 | 68.1 | 5.4 |
| Node | buffered | ndjson-log | 52.9 | 64.7 | 64.3 | 64.4 | 4.9 |
| Node | buffered | pino | 56.8 | 103.3 | 113.4 | 113.5 | 5.4 |

RSS and heap used come from `process.memoryUsage()`. The raw samples also include JavaScriptCore heap and object counts from `bun:jsc` on Bun and V8 heap and external memory statistics from `node:v8` on Node. Compare within a runtime. The engines account for memory differently, and an allocator may keep resident pages after objects are collected.

## Latency under overload

[Latency results](results/latency.json) contain three fresh processes per runtime and scenario. The HTTP server and four concurrent fetch clients share one event loop. After 20 warmup requests without logging, each trial issues 8,000 measured requests with four logging calls per request and a 1 KiB string field. The disabled baseline makes the same calls at the silent level.

The slow stdout reader waits 8 ms after each chunk. Chunk sizes depend on the OS. The delayed collector waits 10 ms per batch, with one send in flight, 64 records per batch and 512 waiting slots. Both deliberately overload the destination. These measurements describe the specific workload and drop policy, not general delivery rates.

The request timer includes reading the response. Event-loop delay measures excess time between 2 ms timer callbacks during the load. Percentiles use nearest rank. The sample count is included for interpreting tail estimates. RSS and heap are captured after requests and before draining. Drain time measures the logger wait and close, excluding any bytes still in the reader's pipe. The parent validates increasing record IDs, counts stdout losses against emitted records and checks for a drop notification. Batch drops come from onDrop. Writer errors include overflow notifications. Each request has a 5 s deadline, drains have an 8 s deadline and the parent terminates a trial after 20 s.

### Recorded overload results

Medians across three trials per row on the same Linux host as the throughput runs. Each enabled trial attempted 32,000 records. All requests succeeded and no batch send failed. Faster completion of the HTTP load gives the slow collector less time to catch up, so compare latency together with delivered counts. Time per batch shows delivery speed independently of load duration. It is load plus drain time divided by the number of 64-record batches received, and includes the collector's 10 ms wait.

| Runtime | Scenario | Request p95 / p99 (ms) | Loop delay p95 / p99 (ms) | Received | Dropped | Time per batch (ms) | Drain (ms) | RSS (MiB) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Bun | disabled | 0.13 / 0.23 | 0.10 / 0.66 | 0 | 0 | n/a | 0.3 | 78.0 |
| Bun | stdout | 0.19 / 0.62 | 0.33 / 0.60 | 4,015 | 27,985 | n/a | 814.8 | 84.7 |
| Bun | batch | 0.18 / 0.51 | 0.39 / 0.85 | 1,792 | 30,208 | 10.20 | 87.2 | 88.2 |
| Node | disabled | 0.90 / 2.31 | 0.52 / 2.88 | 0 | 0 | n/a | 0.2 | 199.0 |
| Node | stdout | 1.06 / 3.00 | 0.62 / 2.72 | 10,148 | 21,852 | n/a | 518.2 | 218.2 |
| Node | batch | 1.05 / 2.86 | 0.53 / 2.85 | 7,188 | 24,812 | 10.21 | 88.6 | 198.7 |

## Serialization and queue microbenchmarks

Run `npm run bench:prepare` from the repository root after changing source, then run
`node bench/fixture/hardening.mjs` and `bun bench/fixture/hardening.mjs`.
Each JSON line reports five elapsed times and their median in milliseconds for
50,000 operations after two warmups. Lower times are faster. Serialization uses
an in-memory sink. The optional case includes two undefined request fields.
Batch tests format a request with a 128-character ASCII or Unicode payload
and deliver it to a synchronous sender in groups of 64. Queue tests write the
payload directly, block one sender, fill the queue, then measure
writes that evict the oldest waiting line. These timings exclude I/O and drain.
Use `--serialization-only` or `--queue-only` to isolate either group. For historical packages that
omit nested errors, `--legacy` skips the nested error assertion, so their error
timings compare different output.

### Batch and optional field results

[Raw timings](results/performance.json) compare the compiled JavaScript from 0.1.0 and 0.1.1 using the same 0.1.1 hardening script. To reproduce, run the script against each build by changing its package import to the corresponding absolute `dist/index.js` path. Run five process pairs per runtime, alternating which version goes first. Each cell is the median of the five process medians in milliseconds per 50,000 operations. Negative changes mean less time. Small differences can reflect run-to-run variation.

| Runtime | Case | 0.1.0 (ms) | 0.1.1 (ms) | Change |
|---|---|---:|---:|---:|
| Bun | optional | 10.97 | 10.54 | -3.9% |
| Bun | batch-ascii | 28.75 | 25.75 | -10.5% |
| Bun | queue-ascii-512 | 3.12 | 1.97 | -36.7% |
| Bun | queue-ascii-10000 | 4.25 | 2.93 | -30.9% |
| Bun | batch-unicode | 36.52 | 37.12 | +1.7% |
| Bun | queue-unicode-512 | 5.85 | 3.79 | -35.2% |
| Bun | queue-unicode-10000 | 6.05 | 3.74 | -38.1% |
| Node | optional | 20.38 | 20.45 | +0.3% |
| Node | batch-ascii | 34.49 | 34.08 | -1.2% |
| Node | queue-ascii-512 | 4.40 | 2.62 | -40.6% |
| Node | queue-ascii-10000 | 4.79 | 3.27 | -31.7% |
| Node | batch-unicode | 47.63 | 43.83 | -8.0% |
| Node | queue-unicode-512 | 8.01 | 4.57 | -42.9% |
| Node | queue-unicode-10000 | 8.04 | 4.53 | -43.6% |

The batch cases include formatting and an immediately available sender. The queue cases measure evictions with a stalled sender. The queue caches four bytes of length metadata per allocated slot (about 39 KiB at the default 10,000-slot limit). File benchmarks do not use this queue.

### Request context and Bun file writes

After `npm run bench:prepare`, run these from the repository root.

```sh
node bench/fixture/hardening.mjs --mixin-only
bun bench/fixture/hardening.mjs --mixin-only
bun bench/fixture/bun-file.mjs
```

The mixin cases compare plain calls, numeric context, an empty hook, request
IDs from `AsyncLocalStorage` with base bindings, message-only calls, key
collisions and redaction. Each uses the same in-memory sink.

The Bun file experiment alternates the buffered descriptor writer and
`Bun.file(fd).writer()` at 4 KiB and 64 KiB. It uses append-mode descriptors,
20,000 identical ASCII records per round, two warmups and seven measured
rounds. Each timing includes drain and `fsync`. Each round checks the existing
prefix and the entire output outside the timed section. The first two cases
write preformatted lines. The other two include JSON formatting. This measures
regular files on the local temporary filesystem. It does not exercise pipe
backpressure, rotation or recovery from write failures.
