import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import type { LogLevelWithSilent } from './levels.js'
import type { PrettyOptions } from './pretty.js'

/**
 * Low-level text sink used by logger destinations.
 */
export interface LogWriter {
  /** Writes a formatted log entry to the sink. */
  write(chunk: string): void
  /** Flushes any synchronously buffered output immediately. */
  flush(): void
  /** Optional asynchronous drain hook for batching network transports. */
  flushAsync?(): Promise<void>
  /** Flushes and releases the underlying resource (when owned). */
  close(): void
}

/**
 * Configuration describing one output target for a logger.
 */
export interface DestinationConfig {
  /** Output encoding format. */
  kind: 'json' | 'pretty'
  /** Optional minimum severity for this destination. */
  minLevel?: LogLevelWithSilent
  /** Underlying sink receiving formatted lines. */
  writer: LogWriter
  /** Pretty formatter options when `kind === 'pretty'`. */
  prettyOptions?: PrettyOptions
}

/**
 * Options for creating a file-descriptor-backed {@link LogWriter}.
 */
export interface FdWriterOptions {
  /** POSIX file descriptor to write to (e.g. `1` for stdout). */
  fd: number
  /** Whether `close()` should close the underlying descriptor. Defaults to `false`. */
  closeOnExit?: boolean
  /** Write immediately on every call instead of buffering. Defaults to `true`. */
  sync?: boolean
  /** Minimum buffered character threshold before flushing when `sync: false`. Defaults to `4096`. */
  minLength?: number
  /** Timer interval in milliseconds to drain partial buffers when `sync: false`. Defaults to `100`. */
  flushIntervalMs?: number
}

/**
 * Creates a writer backed directly by `writeSync` on a POSIX file descriptor,
 * bypassing Node's `Writable` stream wrapper overhead.
 *
 * @param options - Descriptor and buffering configuration.
 * @returns A {@link LogWriter} writing to `options.fd`.
 */
export function createFdWriter(options: FdWriterOptions): LogWriter {
  const {
    fd,
    closeOnExit = false,
    sync = true,
    minLength = 4096,
    flushIntervalMs = 100,
  } = options

  let closed = false
  let buffer = ''
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearFlushTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const flush = (): void => {
    clearFlushTimer()
    if (buffer.length === 0) return
    const pending = buffer
    buffer = ''
    writeSync(fd, pending)
  }

  const onBeforeExit = (): void => {
    flush()
  }

  if (!sync && typeof process !== 'undefined' && process.once) {
    process.once('beforeExit', onBeforeExit)
  }

  const scheduleFlush = (): void => {
    if (timer !== undefined) return
    timer = setTimeout(flush, flushIntervalMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
  }

  const write = sync
    ? (chunk: string): void => {
        if (closed) return
        writeSync(fd, chunk)
      }
    : (chunk: string): void => {
        if (closed) return
        buffer += chunk
        if (buffer.length >= minLength) {
          flush()
        } else {
          scheduleFlush()
        }
      }

  const close = (): void => {
    if (closed) return
    flush()
    closed = true
    if (!sync && typeof process !== 'undefined' && process.off) {
      process.off('beforeExit', onBeforeExit)
    }
    if (closeOnExit) {
      closeSync(fd)
    }
  }

  return { write, flush, close }
}

/**
 * Writer options for stdout destinations.
 */
export interface StdoutWriterOptions {
  /** Write immediately instead of buffering. Defaults to `true`. */
  sync?: boolean
  /** Buffer threshold before auto-flushing when `sync: false`. */
  minLength?: number
  /** Periodic drain interval in ms when `sync: false`. */
  flushIntervalMs?: number
}

/**
 * Creates a writer targeting stdout (fd `1`). Never closes fd `1` on `close()`.
 *
 * @param options - Optional buffering settings.
 * @returns A {@link LogWriter} targeting stdout.
 */
export function createStdoutWriter(options?: StdoutWriterOptions): LogWriter {
  return createFdWriter({
    fd: 1,
    closeOnExit: false,
    sync: options?.sync ?? true,
    minLength: options?.minLength,
    flushIntervalMs: options?.flushIntervalMs,
  })
}

/**
 * Options for creating a file-backed {@link LogWriter}.
 */
export interface FileWriterOptions extends StdoutWriterOptions {
  /** Destination file path. */
  path: string
  /** Append to an existing file instead of truncating on open. Defaults to `false`. */
  append?: boolean
  /** Recursively create parent directories before opening. Defaults to `false`. */
  mkdir?: boolean
}

/**
 * Creates a writer targeting a file on disk.
 *
 * @param options - File path and open/buffering settings.
 * @returns A {@link LogWriter} owning the opened file descriptor.
 */
export function createFileWriter(options: FileWriterOptions): LogWriter {
  if (options.mkdir) {
    mkdirSync(dirname(options.path), { recursive: true })
  }
  const fd = openSync(options.path, options.append ? 'a' : 'w')
  return createFdWriter({
    fd,
    closeOnExit: true,
    sync: options.sync ?? true,
    minLength: options.minLength,
    flushIntervalMs: options.flushIntervalMs,
  })
}

/**
 * Builds a newline-delimited JSON destination targeting stdout.
 *
 * @param options - Optional buffering and level filter settings.
 * @returns A JSON stdout destination.
 */
export function createStdoutDestination(
  options?: StdoutWriterOptions & { minLevel?: LogLevelWithSilent },
): DestinationConfig {
  return {
    kind: 'json',
    minLevel: options?.minLevel,
    writer: createStdoutWriter(options),
  }
}

/**
 * Builds a newline-delimited JSON destination targeting a file.
 *
 * @param options - File path, open flags, buffering, and level settings.
 * @returns A JSON file destination.
 */
export function createFileDestination(
  options: FileWriterOptions & { minLevel?: LogLevelWithSilent },
): DestinationConfig {
  return {
    kind: 'json',
    minLevel: options.minLevel,
    writer: createFileWriter(options),
  }
}

/**
 * Builds a human-readable ANSI pretty destination targeting stdout (or a custom writer).
 *
 * @param options - Pretty formatting options, optional custom writer, and buffering settings.
 * @returns A pretty console destination.
 */
export function createPrettyDestination(
  options?: PrettyOptions &
    StdoutWriterOptions & {
      minLevel?: LogLevelWithSilent
      writer?: LogWriter
    },
): DestinationConfig {
  return {
    kind: 'pretty',
    minLevel: options?.minLevel,
    writer: options?.writer ?? createStdoutWriter(options),
    prettyOptions: {
      colorize: options?.colorize,
      ignore: options?.ignore,
      inlineField: options?.inlineField,
    },
  }
}

/**
 * Options for {@link createBatchDestination}, a non-blocking async batching
 * transport suitable for HTTP/UDP log collectors (Datadog, Splunk HEC, Graylog,
 * Loki, Axiom, etc.) without worker threads.
 */
export interface BatchDestinationOptions {
  /** Delivers a batch of NDJSON lines (each without a trailing newline). */
  send: (batch: readonly string[]) => Promise<void> | void
  /** Maximum lines per batch before flushing immediately. Defaults to `100`. */
  maxBatchSize?: number
  /** Interval in ms to flush partial batches. Defaults to `2000`. */
  flushIntervalMs?: number
  /** Maximum queued lines before dropping oldest entries. Defaults to `10_000`. */
  maxQueueSize?: number
  /** Maximum UTF-8 bytes waiting to send, excluding trailing newlines. Defaults to 8 MiB. */
  maxQueueBytes?: number
  /** Maximum simultaneous sends. Defaults to 1 for ordered delivery. */
  maxConcurrency?: number
  /** Reports rejected oversized lines and evictions of the oldest waiting lines. */
  onDrop?: (event: {
    reason: 'overflow' | 'oversized'
    count: number
    bytes: number
  }) => void
  /** Error handler called when `send()` throws or rejects. Failed batches are not retried. */
  onError?: (err: unknown, batch: readonly string[]) => void
  /** Optional minimum severity for this destination. */
  minLevel?: LogLevelWithSilent
}

/**
 * Dispatches NDJSON batches in FIFO order. Concurrent sends can finish out of
 * order. Each active batch holds at most maxBatchSize lines and maxQueueBytes
 * bytes in addition to the waiting queue. External sender allocations are extra.
 * Call flushAsync() to wait for all retained work, including after close().
 */
export function createBatchDestination(
  options: BatchDestinationOptions,
): DestinationConfig {
  const {
    send,
    maxBatchSize = 100,
    flushIntervalMs = 2000,
    maxQueueSize = 10_000,
    maxQueueBytes = 8 * 1024 * 1024,
    maxConcurrency = 1,
    onDrop,
    onError,
    minLevel,
  } = options

  for (const [name, limit] of Object.entries({
    maxBatchSize,
    maxQueueSize,
    maxQueueBytes,
    maxConcurrency,
    flushIntervalMs,
  })) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError(`${name} must be a positive safe integer`)
    }
  }
  if (flushIntervalMs > 2_147_483_647) {
    throw new RangeError('flushIntervalMs exceeds the maximum timer delay')
  }

  const queue: string[] = []
  let queuedBytes = 0
  let active = 0
  let closed = false
  let pumping = false
  let flushRequested = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let drain: Promise<void> | undefined
  let resolveDrain: (() => void) | undefined

  const reportError = (err: unknown, batch: string[]): void => {
    try {
      onError?.(err, batch)
    } catch {
      // A failing error handler must not stop dispatch or reject a background task.
    }
  }

  const complete = (): void => {
    active--
    pump()
  }

  function pump(): void {
    // send() can synchronously write to this destination again.
    if (pumping) return
    pumping = true
    while (
      active < maxConcurrency &&
      queue.length > 0 &&
      (flushRequested || drain || queue.length >= maxBatchSize)
    ) {
      const batch = queue.splice(0, maxBatchSize)
      for (const line of batch) queuedBytes -= Buffer.byteLength(line)
      if (queue.length === 0) flushRequested = false
      active++
      try {
        const result = send(batch)
        if (result) {
          Promise.resolve(result)
            .catch((err: unknown) => reportError(err, batch))
            .then(complete)
          continue
        }
      } catch (err) {
        reportError(err, batch)
      }
      active--
    }
    pumping = false
    if (queue.length === 0 && active === 0) {
      resolveDrain?.()
      resolveDrain = undefined
      drain = undefined
    }
  }

  const flush = (): void => {
    clearTimeout(timer)
    timer = undefined
    flushRequested = queue.length > 0
    pump()
  }

  const flushAsync = (): Promise<void> => {
    if (!drain) {
      drain = new Promise<void>((resolve) => {
        resolveDrain = resolve
      })
    }
    const pending = drain
    flush()
    return pending
  }

  const write = (chunk: string): void => {
    if (closed) return
    const line = chunk.endsWith('\n') ? chunk.slice(0, -1) : chunk
    const bytes = Buffer.byteLength(line)
    if (bytes > maxQueueBytes) {
      onDrop?.({ reason: 'oversized', count: 1, bytes })
      return
    }
    let count = 0
    let droppedBytes = 0
    while (
      queue.length - count >= maxQueueSize ||
      queuedBytes - droppedBytes + bytes > maxQueueBytes
    ) {
      droppedBytes += Buffer.byteLength(queue[count++])
    }
    if (count) queue.splice(0, count)
    queuedBytes += bytes - droppedBytes
    queue.push(line)
    if (queue.length >= maxBatchSize || drain) {
      flush()
    } else if (!timer && !flushRequested) {
      timer = setTimeout(flush, flushIntervalMs)
      timer.unref?.()
    }
    if (count) onDrop?.({ reason: 'overflow', count, bytes: droppedBytes })
  }

  const close = (): void => {
    closed = true
    flush()
  }

  return {
    kind: 'json',
    minLevel,
    writer: { write, flush, flushAsync, close },
  }
}
