import fs, { closeSync, fstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { type LogLevelWithSilent, validateLevel } from './levels.js'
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
 * File sink that can switch to a new file after external log rotation.
 */
export interface FileWriter extends LogWriter {
  /**
   * Flushes to the current file, then opens the configured path again, always
   * appending. If opening fails, reports the error and keeps the current file.
   * Does nothing after `close()`.
   */
  reopen(): void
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
  /** Reports exceptions escaping a custom writer, including rejected drains. */
  onWriterError?: (error: unknown) => void
  /** Pretty formatter options when `kind === 'pretty'`. */
  prettyOptions?: PrettyOptions
}

/**
 * Options for creating a file-descriptor-backed {@link LogWriter}.
 */
export interface FdWriterOptions extends StdoutWriterOptions {
  /** POSIX file descriptor to write to (e.g. `1` for stdout). */
  fd: number
  /** Whether `close()` should close the underlying descriptor. Defaults to `false`. */
  closeOnExit?: boolean
}

function validateLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`)
  }
  if (name === 'flushIntervalMs' && value > 2_147_483_647) {
    throw new RangeError('flushIntervalMs exceeds the maximum timer delay')
  }
}

export function validateBuffer(options: StdoutWriterOptions): void {
  if (options.maxPendingBytes !== undefined)
    validateLimit('maxPendingBytes', options.maxPendingBytes)
  if (
    options.maxRetries !== undefined &&
    (!Number.isSafeInteger(options.maxRetries) || options.maxRetries < 0)
  )
    throw new RangeError('maxRetries must be a non-negative safe integer')
  if (options.sync !== undefined && typeof options.sync !== 'boolean')
    throw new TypeError('sync must be a boolean')
  if (options.minLength !== undefined)
    validateLimit('minLength', options.minLength)
  if (options.flushIntervalMs !== undefined)
    validateLimit('flushIntervalMs', options.flushIntervalMs)
}

function validateThreshold(level?: LogLevelWithSilent): void {
  if (level !== undefined) validateLevel(level, 'minLevel')
}

// Only unref'ed buffer timers need an exit hook. Retry timers keep the
// event loop alive. Snapshot the set in case a flush schedules another write.
const bufferedFlushes = new Set<() => void>()
function flushBeforeExit(): void {
  for (const flush of [...bufferedFlushes]) flush()
}

// How long a full disk is left alone before the next record tries it again.
const DISK_FULL_RETRY_MS = 1000

function isSameFile(first: number, second: number): boolean {
  try {
    const a = fstatSync(first, { bigint: true })
    const b = fstatSync(second, { bigint: true })
    return a.ino === b.ino && a.dev === b.dev
  } catch {
    // The previous descriptor may have been closed by someone else.
    return false
  }
}

/** Write synchronously while the descriptor accepts data. When a nonblocking
 * descriptor stalls, retry on timers so the event loop can drain the pipe. */
export function createFdWriter(options: FdWriterOptions): LogWriter {
  const { write, flush, flushAsync, close } = createDescriptorWriter(options)
  return { write, flush, flushAsync, close }
}

function createDescriptorWriter(
  options: FdWriterOptions,
  openAgain?: () => number,
): FileWriter {
  const {
    closeOnExit = false,
    sync = true,
    minLength = 4096,
    maxPendingBytes = 4 * 1024 * 1024,
    maxRetries = 10,
    flushIntervalMs = 100,
    onError,
  } = options

  validateBuffer(options)
  if (
    !Number.isInteger(options.fd) ||
    options.fd < 0 ||
    options.fd > 2_147_483_647
  )
    throw new RangeError('fd must be a non-negative 32-bit integer')
  let { fd } = options
  let closed = false
  // Give up on a stalled write instead of scheduling another retry.
  let lastAttempt = false
  let failed = false
  let warned = false
  let partial = false
  // Set while the disk is full. Records are dropped until retryAt.
  let diskFull: unknown
  let retryAt = 0
  // Whether the last short write stopped inside a line.
  let lineOpen = false
  let buffer = ''
  let pending: Buffer | undefined
  let queuedBytes = 0
  let retries = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let drain: Promise<void> | undefined
  let resolveDrain: (() => void) | undefined

  const report = (error: unknown, droppedBytes: number): void => {
    try {
      if (onError) onError(error, droppedBytes)
      else if (!warned) {
        warned = true
        process.emitWarning(
          `Log fd ${fd} dropped ${droppedBytes} bytes${failed ? ' and was disabled' : diskFull ? ' and will retry' : ''}: ${String(error)}`,
        )
      }
    } catch {
      // An observer must not crash a timer callback or break fan-out.
    }
  }

  const clearTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    if (bufferedFlushes.delete(flush) && bufferedFlushes.size === 0)
      process.off('beforeExit', flushBeforeExit)
    timer = undefined
  }

  const finish = (): void => {
    pending = undefined
    retries = 0
    resolveDrain?.()
    resolveDrain = undefined
    drain = undefined
  }

  const fail = (error: unknown, remaining: number, transient = false): void => {
    // A partially emitted record may already be on the wire. Disable this
    // writer rather than appending a new record to that fragment.
    // A full disk can recover, so close the fragment with a newline later.
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOSPC' || code === 'EDQUOT') {
      diskFull = error
      retryAt = performance.now() + DISK_FULL_RETRY_MS
      partial = false
    } else failed = !transient || partial
    const droppedBytes = remaining + queuedBytes
    buffer = ''
    queuedBytes = 0
    finish()
    report(error, droppedBytes)
  }

  const send = (chunk: string | Buffer): void => {
    let separator = 0
    if (lineOpen && typeof chunk === 'string') {
      chunk = `\n${chunk}`
      separator = 1
    }
    let bytes = Buffer.byteLength(chunk)
    while (bytes > 0) {
      let written = 0
      let reason: unknown
      try {
        written =
          typeof chunk === 'string'
            ? fs.writeSync(fd, chunk)
            : fs.writeSync(fd, chunk, 0, bytes)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'EAGAIN' && code !== 'EWOULDBLOCK' && code !== 'EINTR') {
          fail(error, bytes - separator)
          return
        }
        reason = error
      }
      if (written === bytes) break
      if (written === 0) {
        if (
          lastAttempt ||
          retries >= maxRetries ||
          bytes + queuedBytes > maxPendingBytes
        ) {
          fail(
            reason ?? new Error('Log descriptor made no progress'),
            bytes,
            true,
          )
          return
        }
        pending =
          typeof chunk === 'string' || chunk.buffer.byteLength > maxPendingBytes
            ? Buffer.from(chunk)
            : chunk
        timer = setTimeout(drainPending, 2 ** Math.min(retries++, 9))
        return
      }
      // A short write can end in the middle of a UTF-8 code point.
      partial = true
      separator = 0
      bytes -= written
      const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      lineOpen = data[written - 1] !== 10
      chunk = data.subarray(written)
      retries = 0
    }
    partial = false
    lineOpen = false
    pending = undefined
    retries = 0
    if (diskFull) {
      // Warn again if the disk fills up another time.
      diskFull = undefined
      warned = false
    }
  }

  function flush(): void {
    // A retry timer owns a stalled write. Only finishNow may preempt it.
    if (!pending) drainPending()
  }

  function finishNow(): void {
    lastAttempt = true
    drainPending()
    lastAttempt = false
  }

  function drainPending(): void {
    clearTimer()
    if (pending) send(pending)
    if (!pending && buffer) {
      const chunk = buffer
      buffer = ''
      queuedBytes = 0
      send(chunk)
    }
    if (!pending && drain) finish()
  }

  const write = (chunk: string): void => {
    if (closed || failed) return
    if (diskFull && performance.now() < retryAt) {
      report(diskFull, Buffer.byteLength(chunk))
      return
    }
    if (pending) {
      const size = Buffer.byteLength(chunk)
      if (pending.length + queuedBytes + size > maxPendingBytes) {
        report(new Error('Log descriptor retry buffer full'), size)
        return
      }
      buffer += chunk
      queuedBytes += size
    } else if (sync) {
      send(chunk)
    } else {
      buffer += chunk
      if (buffer.length >= minLength) flush()
      else if (!timer) {
        if (!bufferedFlushes.size) process.on('beforeExit', flushBeforeExit)
        bufferedFlushes.add(flush)
        timer = setTimeout(flush, flushIntervalMs)
        timer.unref?.()
      }
    }
  }

  const flushAsync = (): Promise<void> => {
    if (!pending) flush()
    if (!pending) return Promise.resolve()
    drain ??= new Promise<void>((resolve) => {
      resolveDrain = resolve
    })
    return drain
  }

  const closeDescriptor = (descriptor: number): void => {
    try {
      closeSync(descriptor)
    } catch (error) {
      report(error, 0)
    }
  }

  const close = (): void => {
    if (closed) return
    closed = true
    finishNow()
    if (closeOnExit) closeDescriptor(fd)
  }

  const reopen = (): void => {
    if (closed || !openAgain) return
    finishNow()
    const previous = fd
    try {
      fd = openAgain()
    } catch (error) {
      // Runs in signal handlers, so report instead of throwing.
      report(error, 0)
      return
    }
    // Terminate a cut-off record only if this is still the same file.
    lineOpen &&= isSameFile(previous, fd)
    failed = false
    partial = false
    warned = false
    diskFull = undefined
    closeDescriptor(previous)
  }

  return { write, flush, flushAsync, close, reopen }
}

/**
 * Writer options for stdout destinations.
 */
export interface StdoutWriterOptions {
  /** Maximum UTF-8 bytes retained during a stall. Defaults to 4 MiB. */
  maxPendingBytes?: number
  /** Consecutive retries without progress. Defaults to 10. Zero disables retries. */
  maxRetries?: number
  /** Reports dropped bytes on overflow, terminal write failure, or a failed close or reopen. */
  onError?: (error: unknown, droppedBytes: number) => void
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
    sync: options?.sync,
    minLength: options?.minLength,
    maxPendingBytes: options?.maxPendingBytes,
    maxRetries: options?.maxRetries,
    flushIntervalMs: options?.flushIntervalMs,
    onError: options?.onError,
  })
}

/**
 * Options for creating a file-backed {@link LogWriter}.
 */
export interface FileWriterOptions extends StdoutWriterOptions {
  /** Destination file path. */
  path: string
  /** Append to an existing file instead of truncating on open. Defaults to `true`. */
  append?: boolean
  /** Recursively create parent directories before opening. Defaults to `false`. */
  mkdir?: boolean
}

/**
 * Creates a writer targeting a file on disk.
 *
 * @param options - File path and open/buffering settings.
 * @returns A {@link FileWriter} owning the opened file descriptor.
 */
export function createFileWriter(options: FileWriterOptions): FileWriter {
  validateBuffer(options)
  // Reopen the same location even if the working directory changes later.
  const path = resolve(options.path)
  const { mkdir } = options
  const open = (flags: 'a' | 'w'): number => {
    if (mkdir) mkdirSync(dirname(path), { recursive: true })
    return openSync(path, flags)
  }
  return createDescriptorWriter(
    {
      fd: open(options.append === false ? 'w' : 'a'),
      closeOnExit: true,
      sync: options.sync ?? true,
      minLength: options.minLength,
      maxPendingBytes: options.maxPendingBytes,
      maxRetries: options.maxRetries,
      flushIntervalMs: options.flushIntervalMs,
      onError: options.onError,
    },
    // A repeated signal without a rotation must never erase the file.
    () => open('a'),
  )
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
  validateThreshold(options?.minLevel)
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
): DestinationConfig & { writer: FileWriter } {
  validateThreshold(options?.minLevel)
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
  validateThreshold(options?.minLevel)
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

  validateThreshold(minLevel)
  if (typeof send !== 'function') throw new TypeError('send must be a function')
  for (const [name, limit] of Object.entries({
    maxBatchSize,
    maxQueueSize,
    maxQueueBytes,
    maxConcurrency,
    flushIntervalMs,
  }))
    validateLimit(name, limit)

  // Grow with actual occupancy, even for very large configured limits. Clear
  // consumed slots immediately so a stalled collector cannot retain old strings.
  let queue = new Array<string>(Math.min(16, maxQueueSize))
  // Cache UTF-8 sizes so draining and eviction never rescan queued strings.
  let lengths = new Uint32Array(queue.length)
  let head = 0
  let size = 0
  let queuedBytes = 0

  const enqueue = (line: string, bytes: number): void => {
    if (size === queue.length) {
      const next = new Array<string>(Math.min(size * 2, maxQueueSize))
      const nextLengths = new Uint32Array(next.length)
      for (let i = 0; i < size; i++) {
        const index = (head + i) % size
        next[i] = queue[index]
        nextLengths[i] = lengths[index]
      }
      lengths = nextLengths
      queue = next
      head = 0
    }
    const tail = (head + size) % queue.length
    queue[tail] = line
    lengths[tail] = bytes
    size++
    queuedBytes += bytes
  }

  const dequeue = (): string => {
    const line = queue[head]
    queuedBytes -= lengths[head]
    queue[head] = ''
    head = (head + 1) % queue.length
    size--
    return line
  }

  let active = 0
  let closed = false
  let pumping = false
  let flushRequested = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let drain: Promise<void> | undefined
  let resolveDrain: (() => void) | undefined

  const reportDrop = (
    reason: 'oversized' | 'overflow',
    count: number,
    bytes: number,
  ): void => {
    try {
      onDrop?.({ reason, count, bytes })
    } catch {
      // A drop observer is independent of the writer and sender.
    }
  }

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
      size > 0 &&
      (flushRequested || drain || size >= maxBatchSize)
    ) {
      const batch = new Array<string>(Math.min(size, maxBatchSize))
      for (let i = 0; i < batch.length; i++) batch[i] = dequeue()
      if (size === 0) flushRequested = false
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
    if (size === 0 && active === 0) {
      resolveDrain?.()
      resolveDrain = undefined
      drain = undefined
    }
  }

  const flush = (): void => {
    clearTimeout(timer)
    timer = undefined
    flushRequested = size > 0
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
      reportDrop('oversized', 1, bytes)
      return
    }
    let count = 0
    const before = queuedBytes
    while (size >= maxQueueSize || queuedBytes + bytes > maxQueueBytes) {
      dequeue()
      count++
    }
    const droppedBytes = before - queuedBytes
    enqueue(line, bytes)
    // An outstanding flush resumes in complete() or the current pump loop.
    if (!flushRequested && (size >= maxBatchSize || drain)) {
      flush()
    } else if (!timer && !flushRequested) {
      timer = setTimeout(flush, flushIntervalMs)
      timer.unref?.()
    }
    if (count) reportDrop('overflow', count, droppedBytes)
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
