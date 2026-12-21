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
import { formatPrettyLine } from './pretty.js'
import {
  type CompiledRedactor,
  compileRedactor,
  type RedactConfig,
} from './redact.js'
import {
  formatJsonLine,
  type Serializers,
  serializeBindings,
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
  flushAsync(): Promise<void>
  /** Flushes and closes all owned destinations. */
  close(): void
}

interface InternalLoggerState {
  level: LogLevelWithSilent
  threshold: number
  timestamp: TimestampOption
  base?: Record<string, unknown>
  baseFragment: string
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
  const { fields, msg } = parseLogArgs(first, second)
  const mixinFields = state.mixin ? state.mixin() : undefined
  const line = formatJsonLine({
    level,
    baseFragment: state.baseFragment,
    timestamp: state.timestamp,
    mixinFields,
    fields,
    msg,
    redactor: state.redactor,
    serializers: state.serializers,
  })
  writeLine(state.destinations[0], line)
}

function emitMulti(
  state: InternalLoggerState,
  level: LogLevel,
  first: unknown,
  second?: string,
): void {
  const levelWeight = LOG_LEVEL_WEIGHTS[level]
  const { fields, msg } = parseLogArgs(first, second)
  const mixinFields = state.mixin ? state.mixin() : undefined

  let jsonLine: string | undefined
  let prettyLine: string | undefined

  const { destinations, destWeights } = state
  for (let i = 0; i < destinations.length; i++) {
    if (levelWeight < destWeights[i]) continue
    const dest = destinations[i]
    if (dest.kind === 'json') {
      jsonLine ??= formatJsonLine({
        level,
        baseFragment: state.baseFragment,
        timestamp: state.timestamp,
        mixinFields,
        fields,
        msg,
        redactor: state.redactor,
        serializers: state.serializers,
      })
      writeLine(dest, jsonLine)
    } else {
      prettyLine ??= formatPrettyLine({
        level,
        base: state.base,
        mixinFields,
        fields,
        msg,
        options: dest.prettyOptions,
        redactor: state.redactor,
        serializers: state.serializers,
      })
      writeLine(dest, prettyLine)
    }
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
      emit(state, level, first, second)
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
      const serializeOpts =
        state.redactor || state.serializers
          ? { redactor: state.redactor, serializers: state.serializers }
          : undefined
      const mergedBase = state.base
        ? { ...state.base, ...bindings }
        : { ...bindings }
      return buildLogger({
        lifetime: state.lifetime,
        isChild: true,
        childClosed: state.childClosed,
        level: state.level,
        threshold: state.threshold,
        timestamp: state.timestamp,
        base: mergedBase,
        baseFragment:
          state.baseFragment + serializeBindings(bindings, serializeOpts),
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
    async flushAsync(): Promise<void> {
      await Promise.all(
        writers.map(async (dest) => {
          try {
            if (dest.writer.flushAsync) await dest.writer.flushAsync()
            else dest.writer.flush()
          } catch (error) {
            reportFailure(dest, error)
          }
        }),
      )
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
  const serializers = options.serializers
  const destinations =
    options.destinations && options.destinations.length > 0
      ? options.destinations
      : [
          createStdoutDestination({
            sync: options.sync ?? true,
            minLength: options.minLength,
          }),
        ]

  const destWeights = destinations.map((dest) => {
    if (dest.minLevel === undefined) return 0
    validateLevel(dest.minLevel, 'minLevel')
    return LOG_LEVEL_WEIGHTS[dest.minLevel]
  })

  const serializeOpts =
    redactor || serializers ? { redactor, serializers } : undefined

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
    base: options.base ? { ...options.base } : undefined,
    baseFragment: serializeBindings(options.base, serializeOpts),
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
export {
  LEVEL_JSON_EPOCH_PREFIX,
  LEVEL_JSON_NO_TIME_PREFIX,
  LEVEL_JSON_PREFIX,
  LOG_LEVEL_WEIGHTS,
  LOG_LEVELS,
  type LogLevel,
  type LogLevelWithSilent,
} from './levels.js'
export {
  type FormatPrettyLineParams,
  formatPrettyLine,
  type PrettyOptions,
} from './pretty.js'
export {
  type CompiledRedactor,
  compileRedactor,
  type RedactConfig,
  redactObject,
} from './redact.js'
export {
  type FormatJsonLineParams,
  formatJsonLine,
  getIsoTimestamp,
  type SerializeFieldsOptions,
  type Serializers,
  serializeBindings,
  serializeError,
  serializeFieldsFragment,
  serializeValueSafe,
  type TimestampOption,
} from './serialize.js'
