import {
  createStdoutDestination,
  type DestinationConfig,
  validateBuffer,
} from './destinations.js'
import {
  LOG_LEVEL_WEIGHTS,
  LOG_LEVELS,
  type LogLevel,
  type LogLevelWithSilent,
  validateLevel,
} from './levels.js'
import { renderPretty } from './pretty.js'
import {
  type CompiledRedactor,
  compileRedactor,
  type RedactConfig,
} from './redact.js'
import {
  fieldsFragment,
  formatBoundJson,
  prepareRecord,
  renderJson,
  type Serializers,
  snapshot,
  type TimestampOption,
} from './serialize.js'

/**
 * Callable signature for each severity method on a {@link Logger}.
 */
export type LogFn = {
  (msg: string): void
  (obj: unknown, msg?: string): void
}

/**
 * Configuration options for {@link createLogger}.
 */
export interface LoggerOptions {
  /** Minimum severity emitted by this logger. Defaults to `'info'`. */
  level?: LogLevelWithSilent
  /** Static fields included in every emitted entry. */
  base?: Record<string, unknown>
  /** Hook returning dynamic per-call fields (e.g. AsyncLocalStorage request context). */
  mixin?: () => Record<string, unknown> | undefined
  /** Timestamp format in JSON output. Defaults to `'iso'`. */
  timestamp?: TimestampOption
  /** Optional paths to redact (e.g. `['password', 'req.headers.authorization', '*.token']`). */
  redact?: RedactConfig
  /** Optional custom field serializers keyed by property name. */
  serializers?: Serializers
  /** One or more output targets. Defaults to a single JSON stdout destination. */
  destinations?: DestinationConfig[]
  /** Default stdout sync mode when `destinations` is omitted. Defaults to `true`. */
  sync?: boolean
  /** Default stdout buffer threshold when `sync: false` and `destinations` is omitted. */
  minLength?: number
  /** Default stdout retry buffer in bytes. Defaults to 4 MiB. */
  maxPendingBytes?: number
  /** Default stdout retries without progress. Defaults to 10. */
  maxRetries?: number
}

/**
 * Structured NDJSON logger instance with zero runtime dependencies.
 */
export interface Logger {
  /** Gets or updates the active minimum log severity dynamically. */
  level: LogLevelWithSilent
  trace: LogFn
  debug: LogFn
  info: LogFn
  warn: LogFn
  error: LogFn
  fatal: LogFn
  /** Returns a derived logger inheriting destinations/mixin/redact/serializers with extra static bindings. */
  child(bindings: Record<string, unknown>): Logger
  /** Returns whether `level` is enabled for this logger. */
  isLevelEnabled(level: LogLevel): boolean
  /** Synchronously flushes all destinations (triggers immediate dispatch for batch destinations). */
  flush(): void
  /** Flushes all destinations and awaits completion of any async batch transports. */
  flushAsync(options?: { timeoutMs?: number }): Promise<void>
  /** Flushes and closes all owned destinations. */
  close(): void
}

interface InternalLoggerState {
  level: LogLevelWithSilent
  threshold: number
  timestamp: TimestampOption
  base: Record<string, unknown>
  keys: string[]
  baseFragment: string
  hasBaseMsg: boolean
  mixin?: () => Record<string, unknown> | undefined
  redactor?: CompiledRedactor
  serializers?: Serializers
  destinations: DestinationConfig[]
  destWeights: number[]
  lifetime: { closed: boolean; writers: DestinationConfig[] }
  childClosed?: boolean
  isChild: boolean
}

const noop: LogFn = (): void => {
  // Intentionally empty for filtered log levels.
}

function parseLogArgs(
  first: unknown,
  second?: string,
): { fields?: Record<string, unknown> | Error; msg?: string } {
  if (typeof first === 'string') {
    return { msg: first }
  }
  if (
    first !== null &&
    typeof first === 'object' &&
    !Array.isArray(first) &&
    !(first instanceof Date)
  ) {
    return { fields: first as Record<string, unknown> | Error, msg: second }
  }
  return { fields: { value: first }, msg: second }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function readMixin(mixin: NonNullable<LoggerOptions['mixin']>) {
  try {
    const context = mixin()
    if (isRecord(context)) return { ...context }
  } catch {
    // Optional context must never prevent the application record from being written.
  }
  return undefined
}

const warned = new WeakSet<DestinationConfig>()

// Keep custom writer failures local to their destination. Formatting errors
// are outside this boundary so they are never misreported as I/O failures.
function reportFailure(dest: DestinationConfig, error: unknown): void {
  try {
    if (dest.onWriterError) dest.onWriterError(error)
    else if (!warned.has(dest)) {
      warned.add(dest)
      process.emitWarning(
        'A log writer failed. Set onWriterError on the destination for details.',
      )
    }
  } catch {
    // Failure reporting must not interrupt delivery to other destinations.
  }
}

function writeLine(dest: DestinationConfig, line: string): void {
  try {
    dest.writer.write(line)
  } catch (error) {
    reportFailure(dest, error)
  }
}

function emitSingleJson(
  state: InternalLoggerState,
  level: LogLevel,
  first: unknown,
  second?: string,
): void {
  if (typeof first === 'string') {
    if (!state.mixin && !state.hasBaseMsg) {
      writeLine(
        state.destinations[0],
        renderJson(level, state.timestamp, state.baseFragment, first),
      )
      return
    }
    const mixinFields = state.mixin ? readMixin(state.mixin) : undefined
    writeLine(
      state.destinations[0],
      formatBoundJson(state, level, mixinFields, undefined, first),
    )
    return
  }
  const mixinFields = state.mixin ? readMixin(state.mixin) : undefined
  const fields =
    first !== null &&
    typeof first === 'object' &&
    !Array.isArray(first) &&
    !(first instanceof Date)
      ? (first as Record<string, unknown> | Error)
      : { value: first }
  writeLine(
    state.destinations[0],
    formatBoundJson(state, level, mixinFields, fields, second),
  )
}

function emitMulti(
  state: InternalLoggerState,
  level: LogLevel,
  first: unknown,
  second?: string,
): void {
  const levelWeight = LOG_LEVEL_WEIGHTS[level]
  const { fields, msg } = parseLogArgs(first, second)
  const mixinFields = state.mixin ? readMixin(state.mixin) : undefined

  let record: ReturnType<typeof prepareRecord> | undefined
  let jsonLine: string | undefined
  const { destinations, destWeights } = state
  for (let i = 0; i < destinations.length; i++) {
    if (levelWeight < destWeights[i]) continue
    const dest = destinations[i]
    record ??= prepareRecord(state.base, {
      mixinFields,
      fields,
      msg,
      redactor: state.redactor,
      serializers: state.serializers,
    })
    if (dest.kind === 'json') {
      jsonLine ??= renderJson(
        level,
        state.timestamp,
        fieldsFragment(record.fields),
        record.msg,
      )
      writeLine(dest, jsonLine)
    } else {
      writeLine(dest, renderPretty(level, record, dest.prettyOptions))
    }
  }
}

// Untyped callers can pass anything as the message, such as a caught error.
// Keep "msg" a string on every sink and never throw into the application.
function messageText(value: unknown): string {
  try {
    return String(value)
  } catch {
    return '[Unserializable]'
  }
}

function buildLevelMethod(
  state: InternalLoggerState,
  level: LogLevel,
  useSingleJsonFastPath: boolean,
): LogFn {
  if (LOG_LEVEL_WEIGHTS[level] < state.threshold) {
    return noop
  }
  const emit = useSingleJsonFastPath ? emitSingleJson : emitMulti
  return (first: unknown, second?: string) => {
    if (!state.lifetime.closed && !state.childClosed)
      emit(
        state,
        level,
        first,
        second == null || typeof second === 'string'
          ? second
          : messageText(second),
      )
  }
}

function buildLogger(state: InternalLoggerState): Logger {
  const writers = state.lifetime.writers
  const bindMethods = (target: Logger): void => {
    const singleJsonFastPath =
      state.destinations.length === 1 &&
      state.destinations[0].kind === 'json' &&
      state.destWeights[0] <= state.threshold

    for (const lvl of LOG_LEVELS) {
      target[lvl] = buildLevelMethod(state, lvl, singleJsonFastPath)
    }
  }

  const logger: Logger = {
    get level(): LogLevelWithSilent {
      return state.level
    },
    set level(next: LogLevelWithSilent) {
      validateLevel(next)
      state.level = next
      state.threshold = LOG_LEVEL_WEIGHTS[next]
      bindMethods(logger)
    },
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child(bindings: Record<string, unknown>): Logger {
      if (!isRecord(bindings))
        throw new TypeError('child bindings must be a plain object')
      const mergedBase = { ...state.base, ...snapshot(bindings, state) }
      delete mergedBase.level
      delete mergedBase.time
      return buildLogger({
        lifetime: state.lifetime,
        isChild: true,
        childClosed: state.childClosed,
        level: state.level,
        threshold: state.threshold,
        timestamp: state.timestamp,
        base: mergedBase,
        keys: Object.keys(mergedBase),
        baseFragment: fieldsFragment(mergedBase),
        hasBaseMsg: Object.hasOwn(mergedBase, 'msg'),
        mixin: state.mixin,
        redactor: state.redactor,
        serializers: state.serializers,
        destinations: state.destinations,
        destWeights: state.destWeights,
      })
    },
    isLevelEnabled(targetLevel: LogLevel): boolean {
      return (
        !state.lifetime.closed &&
        !state.childClosed &&
        LOG_LEVEL_WEIGHTS[targetLevel] >= state.threshold
      )
    },
    flush(): void {
      for (const dest of writers) {
        try {
          dest.writer.flush()
        } catch (error) {
          reportFailure(dest, error)
        }
      }
    },
    async flushAsync({ timeoutMs } = {}): Promise<void> {
      if (
        timeoutMs !== undefined &&
        (!Number.isInteger(timeoutMs) ||
          timeoutMs < 1 ||
          timeoutMs > 2147483647)
      )
        throw new RangeError(
          'timeoutMs must be an integer between 1 and 2147483647',
        )
      const drain = Promise.all(
        writers.map(async (dest) => {
          try {
            if (dest.writer.flushAsync) await dest.writer.flushAsync()
            else dest.writer.flush()
          } catch (error) {
            reportFailure(dest, error)
          }
        }),
      )
      if (timeoutMs === undefined) {
        await drain
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          drain,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Log drain timed out')),
              timeoutMs,
            )
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
    close(): void {
      if (state.isChild) {
        state.childClosed = true
        return
      }
      if (state.lifetime.closed) return
      state.lifetime.closed = true
      for (const dest of writers) {
        try {
          dest.writer.close()
        } catch (error) {
          reportFailure(dest, error)
        }
      }
    },
  }

  bindMethods(logger)
  return logger
}

/**
 * Creates a zero-dependency structured NDJSON logger for Bun and Node.js.
 *
 * @param options - Level, bindings, mixin hook, redaction, serializers, and destinations.
 * @returns A configured {@link Logger} instance.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const { level = 'info', timestamp = 'iso' } = options
  validateLevel(level)
  validateBuffer(options)
  if (timestamp !== false && timestamp !== 'iso' && timestamp !== 'epoch')
    throw new RangeError('timestamp must be iso, epoch or false')
  const threshold = LOG_LEVEL_WEIGHTS[level]
  const redactor = compileRedactor(options.redact)
  if (options.base !== undefined && !isRecord(options.base))
    throw new TypeError('base must be a plain object')
  if (options.mixin !== undefined && typeof options.mixin !== 'function')
    throw new TypeError('mixin must be a function')
  const serializers = options.serializers
  if (serializers !== undefined) {
    if (!isRecord(serializers))
      throw new TypeError('serializers must be a plain object')
    for (const key of Object.keys(serializers)) {
      if (typeof serializers[key] !== 'function')
        throw new TypeError(`serializers.${key} must be a function`)
    }
  }
  const destinations =
    options.destinations && options.destinations.length > 0
      ? options.destinations
      : [
          createStdoutDestination({
            sync: options.sync ?? true,
            minLength: options.minLength,
            maxPendingBytes: options.maxPendingBytes,
            maxRetries: options.maxRetries,
          }),
        ]

  const destWeights = destinations.map((dest) => {
    if (dest.minLevel === undefined) return 0
    validateLevel(dest.minLevel, 'minLevel')
    return LOG_LEVEL_WEIGHTS[dest.minLevel]
  })

  const base = options.base
    ? snapshot(options.base, { redactor, serializers })
    : {}
  delete base.level
  delete base.time

  return buildLogger({
    lifetime: {
      closed: false,
      writers: [
        ...new Map(destinations.map((dest) => [dest.writer, dest])).values(),
      ],
    },
    isChild: false,
    level,
    threshold,
    timestamp,
    base,
    keys: Object.keys(base),
    baseFragment: fieldsFragment(base),
    hasBaseMsg: Object.hasOwn(base, 'msg'),
    mixin: options.mixin,
    redactor,
    serializers,
    destinations,
    destWeights,
  })
}

export {
  type BatchDestinationOptions,
  createBatchDestination,
  createFdWriter,
  createFileDestination,
  createFileWriter,
  createPrettyDestination,
  createStdoutDestination,
  createStdoutWriter,
  type DestinationConfig,
  type FdWriterOptions,
  type FileWriterOptions,
  type LogWriter,
  type StdoutWriterOptions,
} from './destinations.js'
export type { LogLevel, LogLevelWithSilent } from './levels.js'
export type { PrettyOptions } from './pretty.js'
export type { RedactConfig } from './redact.js'
export type { Serializers, TimestampOption } from './serialize.js'
