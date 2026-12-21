import {
  LEVEL_JSON_EPOCH_PREFIX,
  LEVEL_JSON_NO_TIME_PREFIX,
  LEVEL_JSON_PREFIX,
  type LogLevel,
} from './levels.js'
import { type CompiledRedactor, redactObject } from './redact.js'

/**
 * Controls how timestamps are emitted in JSON log entries.
 * - `'iso'` (default): UTC ISO-8601 string (cached per millisecond)
 * - `'epoch'`: Unix epoch timestamp in milliseconds
 * - `false`: omit the `"time"` field
 */
export type TimestampOption = 'iso' | 'epoch' | false

/**
 * Custom field serializer functions keyed by top-level property name.
 */
export type Serializers = Record<string, (value: unknown) => unknown>

let lastIsoMs = -1
let lastIsoString = ''

/**
 * Returns the current UTC ISO-8601 timestamp, cached for the current millisecond.
 * Under high throughput this avoids repeated `Date` allocations and formatting.
 *
 * @returns An ISO-8601 timestamp string.
 */
export function getIsoTimestamp(): string {
  const now = Date.now()
  if (now !== lastIsoMs) {
    lastIsoMs = now
    lastIsoString = new Date(now).toISOString()
  }
  return lastIsoString
}

/**
 * Extracts enumerable own properties from an Error instance into a target record.
 */
function copyErrorEnumerableProps(
  err: Error,
  target: Record<string, unknown>,
  seen: WeakSet<object>,
): void {
  const record = err as unknown as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (
      key === 'type' ||
      key === 'message' ||
      key === 'stack' ||
      key === 'cause'
    ) {
      continue
    }
    const sanitized = serializeValueSafe(record[key], seen)
    if (sanitized !== undefined) {
      target[key] = sanitized
    }
  }
}

/**
 * Serializes an Error instance (including `cause` and enumerable properties such
 * as `code` or `statusCode`) into a JSON-safe plain object.
 *
 * @param err - Error instance to serialize.
 * @param seen - Cycle-tracking set shared across recursive serialization.
 * @returns A plain object describing the error.
 */
export function serializeError(
  err: Error,
  seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
  if (seen.has(err)) {
    return { type: err.name || 'Error', message: '[Circular]' }
  }
  seen.add(err)

  const out: Record<string, unknown> = {
    type: err.name || 'Error',
    message: err.message,
  }
  if (err.stack !== undefined) {
    out.stack = err.stack
  }
  if ('cause' in err && err.cause !== undefined) {
    out.cause = serializeValueSafe(err.cause, seen)
  }
  copyErrorEnumerableProps(err, out, seen)
  return out
}

function serializeArraySafe(values: unknown[], seen: WeakSet<object>): unknown {
  if (seen.has(values)) return '[Circular]'
  seen.add(values)
  const result = new Array<unknown>(values.length)
  for (let i = 0; i < values.length; i++) {
    const entry = serializeValueSafe(values[i], seen)
    result[i] = entry === undefined ? null : entry
  }
  return result
}

function serializeObjectSafe(
  value: Record<string, unknown>,
  seen: WeakSet<object>,
): unknown {
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    const sanitized = serializeValueSafe(value[key], seen)
    if (sanitized !== undefined) {
      out[key] = sanitized
    }
  }
  return out
}

/**
 * Fallback sanitizer that handles `Error`, `BigInt`, circular references,
 * `Date`, functions, and symbols so logging never throws.
 *
 * @param value - Value to sanitize.
 * @param seen - Cycle-tracking set.
 * @returns JSON-safe value, or `undefined` when the value should be omitted.
 */
export function serializeValueSafe(
  value: unknown,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) return value
  const kind = typeof value
  if (kind === 'string' || kind === 'number' || kind === 'boolean') {
    return value
  }
  if (kind === 'bigint') return String(value)
  if (kind === 'function' || kind === 'symbol') return undefined
  if (value instanceof Error) return serializeError(value, seen)
  if (Array.isArray(value)) return serializeArraySafe(value, seen)
  if (value instanceof Date) return value.toISOString()
  return serializeObjectSafe(value as Record<string, unknown>, seen)
}

/**
 * Applies top-level custom serializers to matching keys without mutating input.
 */
function applySerializers(
  obj: Record<string, unknown>,
  serializers: Serializers,
): Record<string, unknown> {
  let clone: Record<string, unknown> | undefined
  for (const key of Object.keys(serializers)) {
    if (!Object.hasOwn(obj, key)) continue
    clone ??= { ...obj }
    clone[key] = serializers[key](obj[key])
  }
  return clone ?? obj
}

function hasTopLevelError(obj: Record<string, unknown>): boolean {
  return obj.err instanceof Error || obj.error instanceof Error
}

function serializeFieldsSlow(obj: Record<string, unknown>): string {
  const safe = serializeObjectSafe(obj, new WeakSet()) as Record<
    string,
    unknown
  >
  const raw = JSON.stringify(safe)
  return raw === '{}' ? '' : `${raw.slice(1, -1)},`
}

/**
 * Options influencing field serialization.
 */
export interface SerializeFieldsOptions {
  redactor?: CompiledRedactor
  serializers?: Serializers
}

/**
 * Serializes a structured fields object or Error into a JSON key/value fragment
 * ending with a trailing comma (or `''` when empty).
 *
 * When neither `redactor` nor `serializers` are configured and there is no
 * top-level `Error`, the object goes straight to the runtime's native
 * `JSON.stringify` with no replacer callback.
 *
 * @param obj - Structured log fields or an `Error`.
 * @param options - Optional redaction and custom serializers.
 * @returns JSON fragment with trailing comma, or `''`.
 */
export function serializeFieldsFragment(
  obj: Record<string, unknown> | Error,
  options?: SerializeFieldsOptions,
): string {
  if (obj instanceof Error) {
    const customErr = options?.serializers?.err
    const serialized = customErr ? customErr(obj) : serializeError(obj)
    return serializeFieldsFragment({ err: serialized })
  }

  let target = obj
  if (options?.serializers) {
    target = applySerializers(target, options.serializers)
  }
  if (options?.redactor) {
    target = redactObject(target, options.redactor)
  }
  if (hasTopLevelError(target)) {
    return serializeFieldsSlow(target)
  }
  try {
    const raw = JSON.stringify(target)
    if (raw === '{}' || raw === undefined) return ''
    // A custom toJSON can replace the entire record with a scalar or array.
    if (raw[0] !== '{') return `"value":${raw},`
    return `${raw.slice(1, -1)},`
  } catch {
    return serializeFieldsSlow(target)
  }
}

/**
 * Pre-serializes static logger bindings (base or child fields) once at creation time.
 *
 * @param base - Optional static key/value bindings.
 * @param options - Optional redaction and custom serializers.
 * @returns Pre-serialized JSON fragment with trailing comma, or `''`.
 */
export function serializeBindings(
  base?: Record<string, unknown>,
  options?: SerializeFieldsOptions,
): string {
  if (!base) return ''
  return serializeFieldsFragment(base, options)
}

/**
 * Parameters for formatting a single NDJSON log line.
 */
export interface FormatJsonLineParams {
  level: LogLevel
  baseFragment: string
  timestamp?: TimestampOption
  mixinFields?: Record<string, unknown>
  fields?: Record<string, unknown> | Error
  msg?: string
  redactor?: CompiledRedactor
  serializers?: Serializers
}

function buildLinePrefix(level: LogLevel, timestamp: TimestampOption): string {
  if (timestamp === 'epoch') {
    return `${LEVEL_JSON_EPOCH_PREFIX[level]}${Date.now()},`
  }
  if (timestamp === false) {
    return LEVEL_JSON_NO_TIME_PREFIX[level]
  }
  return `${LEVEL_JSON_PREFIX[level]}${getIsoTimestamp()}",`
}

/**
 * Formats a complete newline-delimited JSON log entry using direct string
 * concatenation without cloning or spreading objects on the fast path.
 *
 * @param params - Log line inputs.
 * @returns Complete NDJSON line ending with `\n`.
 */
export function formatJsonLine(params: FormatJsonLineParams): string {
  const serializeOpts =
    params.redactor || params.serializers
      ? { redactor: params.redactor, serializers: params.serializers }
      : undefined

  let line =
    buildLinePrefix(params.level, params.timestamp ?? 'iso') +
    params.baseFragment

  if (params.mixinFields) {
    line += serializeFieldsFragment(params.mixinFields, serializeOpts)
  }

  let effectiveMsg = params.msg
  if (params.fields !== undefined) {
    line += serializeFieldsFragment(params.fields, serializeOpts)
    if (effectiveMsg === undefined && params.fields instanceof Error) {
      effectiveMsg = params.fields.message || undefined
    }
  }

  if (effectiveMsg !== undefined) {
    return `${line}"msg":${JSON.stringify(effectiveMsg)}}\n`
  }
  return `${line.slice(0, -1)}}\n`
}
