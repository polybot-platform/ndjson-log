# Reproducing the logger benchmarks

Use a clean checkout, Node 20 or later, npm, and Bun on PATH. The published runs used Linux x64, Node 24.12.0, Bun 1.5.0 and npm 11.19.0. Allow loopback networking, child processes and at least 200 MiB of temporary space. Run one suite at a time on an idle machine. Disk speed, pipe capacity, scheduling and runtime versions affect the measurements.

From the repository root, run

```sh
bun install --frozen-lockfile
cd bench
bun install --frozen-lockfile --ignore-scripts
cd ..
npm run bench:prepare
node bench/run.mjs
node bench/latency.mjs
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

## Latency under overload

[Latency results](results/latency.json) contain three fresh processes per runtime and scenario. The HTTP server and four concurrent fetch clients share one event loop. After 20 warmup requests without logging, each trial issues 8,000 measured requests with four logging calls per request and a 1 KiB string field. The disabled baseline makes the same calls at the silent level.

The slow stdout reader waits 8 ms after each chunk. Chunk sizes depend on the OS. The delayed collector waits 10 ms per batch, with one send in flight, 64 records per batch and 512 waiting slots. Both deliberately overload the destination. These measurements describe the specific workload and drop policy, not general delivery rates.

The request timer includes reading the response. Event-loop delay measures excess time between 2 ms timer callbacks during the load. Percentiles use nearest rank. The sample count is included for interpreting tail estimates. RSS and heap are captured after requests and before draining. Drain time measures the logger wait and close, excluding any bytes still in the reader's pipe. The parent validates increasing record IDs, counts stdout losses against emitted records and checks for a drop notification. Batch drops come from onDrop. Writer errors include overflow notifications. Each request has a 5 s deadline, drains have an 8 s deadline and the parent terminates a trial after 20 s.

### Recorded overload results

Medians across three trials per row on the same Linux host as the throughput runs. Each enabled trial attempted 32,000 records. All requests succeeded and no batch send failed. Faster completion of the HTTP load gives the slow collector less time to catch up, so compare latency together with delivered counts. Time per batch shows delivery speed independently of load duration. It is load plus drain time divided by the number of 64-record batches received, and includes the collector's 10 ms wait.

| Runtime | Scenario | Request p95 / p99 (ms) | Loop delay p95 / p99 (ms) | Received | Dropped | Time per batch (ms) | Drain (ms) | RSS (MiB) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Bun | disabled | 0.12 / 0.28 | 0.11 / 0.52 | 0 | 0 | n/a | 0.3 | 63.4 |
| Bun | stdout | 0.16 / 0.55 | 0.70 / 1.26 | 5,519 | 26,481 | n/a | 506.7 | 78.1 |
| Bun | batch | 0.19 / 0.41 | 0.26 / 0.61 | 1,856 | 30,144 | 10.16 | 88.4 | 74.5 |
| Node | disabled | 1.03 / 2.39 | 0.39 / 3.66 | 0 | 0 | n/a | 0.2 | 248.7 |
| Node | stdout | 1.24 / 2.99 | 0.47 / 3.58 | 14,876 | 17,124 | n/a | 504.6 | 255.1 |
| Node | batch | 1.14 / 2.53 | 0.36 / 3.64 | 8,128 | 23,872 | 10.18 | 86.7 | 250.1 |

## Serialization and queue microbenchmarks

Run `npm run bench:prepare` from the repository root after changing source, then run
`node bench/fixture/hardening.mjs` and `bun bench/fixture/hardening.mjs`.
Each JSON line reports five elapsed times and their median in milliseconds for
50,000 operations after two warmups. Lower times are faster. Serialization uses
an in-memory sink. Queue tests block one sender, fill the queue, then measure
writes that evict the oldest waiting line. These timings exclude I/O and drain.
Use `--serialization-only` to skip the queues. For historical packages that
omit nested errors, `--legacy` skips the nested error assertion, so their error
timings compare different output.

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
