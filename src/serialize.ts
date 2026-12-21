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

function stringifyFields(obj: Record<string, unknown>): string | undefined {
  try {
    return JSON.stringify(obj)
  } catch {
    return JSON.stringify(serializeObjectSafe(obj, new WeakSet()))
  }
}

/** Prepare structured fields for both JSON and pretty sinks. */
export function snapshot(
  obj: Record<string, unknown> | Error,
  options?: SerializeFieldsOptions,
): Record<string, unknown> {
  let fields = obj instanceof Error ? { err: obj } : obj
  if (options?.serializers)
    fields = applySerializers(fields, options.serializers)

  let normalized: Record<string, unknown> | undefined
  for (const key of Object.keys(fields)) {
    const value = fields[key]
    if (value instanceof Error) {
      normalized ??= { ...fields }
      normalized[key] = serializeError(value)
    }
  }
  fields = normalized ?? fields

  // Resolve toJSON before matching paths. A later toJSON call could otherwise
  // introduce secret fields or undo a replacement made on the original object.
  const raw = stringifyFields(fields)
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
    !(obj.err instanceof Error) &&
    !(obj.error instanceof Error)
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
