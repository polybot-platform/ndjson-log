/**
 * Supported log severity levels, ordered from lowest to highest priority.
 */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'

/**
 * Log severity level including `'silent'` to disable all output.
 */
export type LogLevelWithSilent = LogLevel | 'silent'

/**
 * Ordered list of active log levels.
 */
export const LOG_LEVELS: readonly LogLevel[] = [
  'trace',
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
]

/**
 * Numeric thresholds for level comparison.
 */
export const LOG_LEVEL_WEIGHTS: Record<LogLevelWithSilent, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Number.POSITIVE_INFINITY,
}

/**
 * Precomputed JSON prefixes including `"time":"` for ISO timestamps.
 */
export const LEVEL_JSON_PREFIX: Record<LogLevel, string> = {
  trace: '{"level":"trace","time":"',
  debug: '{"level":"debug","time":"',
  info: '{"level":"info","time":"',
  warn: '{"level":"warn","time":"',
  error: '{"level":"error","time":"',
  fatal: '{"level":"fatal","time":"',
}

/**
 * Precomputed JSON prefixes with unquoted `"time":` for epoch millisecond timestamps.
 */
export const LEVEL_JSON_EPOCH_PREFIX: Record<LogLevel, string> = {
  trace: '{"level":"trace","time":',
  debug: '{"level":"debug","time":',
  info: '{"level":"info","time":',
  warn: '{"level":"warn","time":',
  error: '{"level":"error","time":',
  fatal: '{"level":"fatal","time":',
}

/**
 * Precomputed JSON prefixes omitting the `"time"` field entirely.
 */
export const LEVEL_JSON_NO_TIME_PREFIX: Record<LogLevel, string> = {
  trace: '{"level":"trace",',
  debug: '{"level":"debug",',
  info: '{"level":"info",',
  warn: '{"level":"warn",',
  error: '{"level":"error",',
  fatal: '{"level":"fatal",',
}

export function validateLevel(level: unknown, name = 'level'): void {
  if (typeof level !== 'string' || !Object.hasOwn(LOG_LEVEL_WEIGHTS, level)) {
    throw new RangeError(
      `${name} must be one of ${LOG_LEVELS.join(', ')}, silent`,
    )
  }
}
