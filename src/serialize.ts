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

const UNREADABLE = '[Unserializable]'
const MAX_DEPTH = 64
const MAX_ENTRIES = 10_000
type Traversal = { seen: WeakSet<object>; remaining: number }

function read(source: object, key: string): unknown {
  try {
    return Reflect.get(source, key)
  } catch {
    return UNREADABLE
  }
}

/** Track ancestors only. Shared values in sibling branches are independent. */
function sanitize(
  value: unknown,
  traversal: Traversal,
  depth: number,
): unknown {
  if (value == null) return value
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) return '[MaxDepth]'
  const { seen } = traversal
  if (seen.has(value))
    return value instanceof Error
      ? { type: 'Error', message: '[Circular]' }
      : '[Circular]'
  seen.add(value)
  try {
    if (value instanceof Date) return Date.prototype.toJSON.call(value)
    // Never expose backing properties when a custom JSON projection failed.
    if (typeof Reflect.get(value, 'toJSON') === 'function') return UNREADABLE
    if (Array.isArray(value)) {
      const result: unknown[] = []
      for (let i = 0; i < value.length; i++) {
        if (traversal.remaining-- <= 0) {
          result.push('[Truncated]')
          break
        }
        result.push(
          sanitize(read(value, String(i)), traversal, depth + 1) ?? null,
        )
      }
      return result
    }
    const out: Fields = Object.create(null)
    const error = value instanceof Error
    if (error) {
      const name = read(value, 'name')
      out.type = typeof name === 'string' && name ? name : 'Error'
      for (const key of ['message', 'stack', 'cause']) {
        if (traversal.remaining-- <= 0) break
        const item = sanitize(read(value, key), traversal, depth + 1)
        if (item !== undefined) out[key] = item
      }
    }
    for (const key of Object.keys(value)) {
      if (
        error &&
        (key === 'type' ||
          key === 'message' ||
          key === 'stack' ||
          key === 'cause')
      )
        continue
      if (traversal.remaining-- <= 0) {
        out[key] = '[Truncated]'
        break
      }
      const item = sanitize(read(value, key), traversal, depth + 1)
      if (item !== undefined) out[key] = item
    }
    return out
  } catch {
    return UNREADABLE
  } finally {
    seen.delete(value)
  }
}

/** Serialize an error, including causes and enumerable attributes. */
export function serializeError(
  err: Error,
  seen: WeakSet<object> = new WeakSet(),
): Fields {
  const result = sanitize(err, { seen, remaining: MAX_ENTRIES }, 0)
  return result && typeof result === 'object'
    ? (result as Fields)
    : { type: 'Error', message: UNREADABLE }
}

/** Sanitize values for which native JSON serialization failed. */
export function serializeValueSafe(
  value: unknown,
  seen: WeakSet<object>,
): unknown {
  return sanitize(value, { seen, remaining: MAX_ENTRIES }, 0)
}

function applySerializers(obj: Fields, serializers: Serializers): Fields {
  let clone: Fields | undefined
  for (const key of Object.keys(serializers)) {
    if (!Object.hasOwn(obj, key)) continue
    if (!clone) {
      clone = Object.create(null) as Fields
      for (const name of Object.keys(obj)) clone[name] = read(obj, name)
    }
    try {
      clone[key] = serializers[key](clone[key])
    } catch {
      // Falling back to the unmodified value could disclose sensitive data.
      clone[key] = UNREADABLE
    }
  }
  return clone ?? obj
}

function stringifyFields(obj: Fields, errors = false): string | undefined {
  try {
    if (errors)
      return JSON.stringify(obj, (_key, value) =>
        value instanceof Error ? serializeError(value) : value,
      )
    return JSON.stringify(obj)
  } catch {
    return JSON.stringify(serializeValueSafe(obj, new WeakSet()))
  }
}

/** Prepare structured fields for both JSON and pretty sinks. */
export function snapshot(
  obj: Fields | Error,
  options?: SerializeFieldsOptions,
): Fields {
  let fields = obj instanceof Error ? { err: obj } : obj
  if (options?.serializers)
    fields = applySerializers(fields, options.serializers)

  // Resolve toJSON before matching paths. A later toJSON call could otherwise
  // introduce secret fields or undo a replacement made on the original object.
  const raw = stringifyFields(fields, true)
  if (raw === undefined) return {}
  const data = JSON.parse(raw)
  const output = raw[0] === '{' ? data : { value: data }
  return options?.redactor ? redactObject(output, options.redactor) : output
}

/** Only derive a message from the final, possibly censored error. */
export function errorMessage(
  fields: Record<string, unknown>,
): string | undefined {
  const err = fields.err
  return err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof err.message === 'string'
    ? err.message
    : undefined
}

export function fieldsFragment(fields: Record<string, unknown>): string {
  const raw = stringifyFields(fields)
  if (raw === '{}' || raw === undefined) return ''
  if (raw[0] !== '{') return `"value":${raw},`
  return `${raw.slice(1, -1)},`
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
  if (
    !options?.redactor &&
    !options?.serializers &&
    !(obj instanceof Error) &&
    !(read(obj, 'err') instanceof Error) &&
    !(read(obj, 'error') instanceof Error)
  ) {
    return fieldsFragment(obj)
  }
  return fieldsFragment(snapshot(obj, options))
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

type Fields = Record<string, unknown>

function parseFragment(fragment: string): Fields {
  return fragment ? JSON.parse(`{${fragment.slice(0, -1)}}`) : {}
}

export function prepareRecord(
  base: Fields | undefined,
  params: SerializeFieldsOptions & {
    mixinFields?: Fields
    fields?: Fields | Error
    msg?: string
  },
) {
  const context = params.mixinFields && snapshot(params.mixinFields, params)
  const input = params.fields && snapshot(params.fields, params)
  const fields = { ...base, ...context, ...input }
  const msg =
    params.msg ??
    (params.fields instanceof Error && input
      ? errorMessage(input)
      : undefined) ??
    (typeof fields.msg === 'string' ? fields.msg : undefined)
  delete fields.level
  delete fields.time
  delete fields.msg
  return { fields, msg }
}

export function renderJson(
  level: LogLevel,
  timestamp: TimestampOption,
  fragment: string,
  msg?: string,
): string {
  const line = buildLinePrefix(level, timestamp) + fragment
  return msg === undefined
    ? `${line.slice(0, -1)}}\n`
    : `${line}"msg":${JSON.stringify(msg)}}\n`
}

// Only concatenate fragments when no serializer or top-level toJSON can
// introduce unexpected keys and all three sets of keys are disjoint.
function disjoint(
  input: Fields | Error | undefined,
  keys: string[],
  context?: Fields,
): boolean {
  if (!input) return true
  if (
    input instanceof Error ||
    'toJSON' in input ||
    Object.hasOwn(input, 'level') ||
    Object.hasOwn(input, 'time') ||
    Object.hasOwn(input, 'msg')
  )
    return false
  for (const key of keys) if (Object.hasOwn(input, key)) return false
  if (context) {
    for (const key of Object.keys(context))
      if (Object.hasOwn(input, key)) return false
  }
  return true
}

/** Format a record using cached, already normalized static bindings. */
export function formatBoundJson(
  params: FormatJsonLineParams,
  base: Fields,
  keys: string[],
): string {
  const { fields, level, timestamp = 'iso', mixinFields } = params
  if (
    !Object.hasOwn(base, 'msg') &&
    !params.serializers &&
    !params.redactor &&
    disjoint(mixinFields, keys) &&
    disjoint(fields, keys, mixinFields)
  ) {
    let fragment = params.baseFragment
    if (mixinFields) fragment += serializeFieldsFragment(mixinFields)
    if (fields) fragment += serializeFieldsFragment(fields)
    return renderJson(level, timestamp, fragment, params.msg)
  }
  const record = prepareRecord(base, params)
  return renderJson(level, timestamp, fieldsFragment(record.fields), record.msg)
}

/** Format a complete NDJSON record from a serialized base and dynamic fields. */
export function formatJsonLine(params: FormatJsonLineParams): string {
  const record = prepareRecord(parseFragment(params.baseFragment), params)
  return renderJson(
    params.level,
    params.timestamp ?? 'iso',
    fieldsFragment(record.fields),
    record.msg,
  )
}
