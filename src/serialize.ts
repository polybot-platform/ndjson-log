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
function getIsoTimestamp(): string {
  const now = Date.now()
  if (now !== lastIsoMs) {
    lastIsoMs = now
    lastIsoString = new Date(now).toISOString()
  }
  return lastIsoString
}

export const UNREADABLE = '[Unserializable]'
const MAX_DEPTH = 64
const MAX_ENTRIES = 10_000
type Traversal = { ancestors: object[]; remaining: number; fallback: boolean }

function read(source: object, key: string | number): unknown {
  try {
    return (source as Fields)[key]
  } catch {
    return UNREADABLE
  }
}

// Assigning __proto__ would replace the prototype instead of adding a field.
function setField(target: Fields, key: string, value: unknown): void {
  if (key === '__proto__')
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  else target[key] = value
}

// Normalize into owned containers. No callable toJSON can reach the renderer
// after redaction, and shared children are visited independently on each path.
function normalize(value: unknown, key: string, walk: Traversal): unknown {
  if (value == null || typeof value === 'string' || typeof value === 'boolean')
    return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') {
    walk.fallback = true
    return String(value)
  }
  if (typeof value === 'symbol') return undefined
  try {
    const project = (value as { toJSON?: unknown }).toJSON
    if (typeof project === 'function') {
      // JSON invokes a projection once at this key, even if its result has
      // its own toJSON method. Never fall back to the unprojected object.
      value = project.call(value, key)
    }
    if (typeof value === 'function' || typeof value === 'symbol')
      return undefined
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'number' && !Number.isFinite(value)) return null
      return typeof value === 'bigint' ? String(value) : value
    }
    const plain = Object.getPrototypeOf(value) === Object.prototype
    if (!plain) {
      // Only intrinsic unboxing can guarantee that no caller-owned object escapes.
      if (value instanceof Number) return Number.prototype.valueOf.call(value)
      if (value instanceof String) return String.prototype.valueOf.call(value)
      if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value)
    }
    const { ancestors } = walk
    const error = !plain && value instanceof Error
    if (ancestors.includes(value)) {
      walk.fallback = true
      return error ? { type: 'Error', message: '[Circular]' } : '[Circular]'
    }
    if (ancestors.length >= MAX_DEPTH) return '[MaxDepth]'
    ancestors.push(value)
    try {
      if (
        plain &&
        !walk.fallback &&
        !('toJSON' in value) &&
        !Array.isArray(value)
      )
        return copyRecord(value as Fields, walk)
      if (Array.isArray(value)) {
        const result: unknown[] = []
        const length = value.length
        for (let i = 0; i < length; i++) {
          if (--walk.remaining < 0 && walk.fallback) {
            result.push('[Truncated]')
            break
          }
          const item = read(value, i)
          result.push(
            typeof item === 'string' ||
              typeof item === 'boolean' ||
              (typeof item === 'number' && Number.isFinite(item))
              ? item
              : (normalize(item, String(i), walk) ?? null),
          )
        }
        return result
      }
      const out: Fields = {}
      if (error) {
        walk.fallback = true
        const name = read(value, 'name')
        out.type = typeof name === 'string' && name ? name : 'Error'
        // AggregateError keeps its inner errors in a non-enumerable property.
        for (const prop of ['message', 'stack', 'cause', 'errors']) {
          if (prop === 'errors' && !Object.hasOwn(value, prop)) continue
          if (--walk.remaining < 0) {
            out[prop] = '[Truncated]'
            return out
          }
          const item = normalize(read(value, prop), prop, walk)
          if (item !== undefined) out[prop] = item
        }
      }
      for (const prop in value) {
        if (!Object.hasOwn(value, prop)) continue
        if (
          error &&
          (prop === 'type' ||
            prop === 'message' ||
            prop === 'stack' ||
            prop === 'cause' ||
            prop === 'errors')
        )
          continue
        const limit = --walk.remaining < 0 && walk.fallback
        const item = limit
          ? '[Truncated]'
          : normalize(
              prop === 'toJSON' && typeof project !== 'function'
                ? project
                : read(value, prop),
              prop,
              walk,
            )
        if (item !== undefined) setField(out, prop, item)
        if (limit) break
      }
      return out
    } finally {
      ancestors.pop()
    }
  } catch {
    return UNREADABLE
  }
}

function applySerializers(obj: Fields, serializers: Serializers): Fields {
  let clone: Fields | undefined
  for (const key in serializers) {
    if (!Object.hasOwn(serializers, key) || !Object.hasOwn(obj, key)) continue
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

// Scanning wins only for short strings. Native encoding is faster beyond this.
const MAX_SCAN_LENGTH = 24

function encodeString(value: string): string {
  const len = value.length
  if (len > MAX_SCAN_LENGTH) return JSON.stringify(value)
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i)
    if (
      code < 32 ||
      code === 34 ||
      code === 92 ||
      (code >= 0xd800 && code <= 0xdfff)
    ) {
      return JSON.stringify(value)
    }
  }
  return `"${value}"`
}

// Read each own field in isolation. A spread followed by a retry would
// repeat any getters that ran before a throwing one.
function copyRecord(fields: Fields, parent?: Traversal): Fields {
  const copy: Fields = {}
  let walk = parent
  const keys = Object.keys(fields)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (parent && --parent.remaining < 0 && parent.fallback) {
      setField(copy, key, '[Truncated]')
      break
    }
    const value = read(fields, key)
    if (
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      value === null ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      setField(copy, key, value)
      continue
    }
    // Skip omitted properties before allocating traversal state.
    if (
      value === undefined ||
      typeof value === 'symbol' ||
      typeof value === 'function'
    )
      continue
    walk ??= { ancestors: [fields], remaining: MAX_ENTRIES, fallback: false }
    const item = normalize(value, key, walk)
    if (item !== undefined) setField(copy, key, item)
  }
  return copy
}

export function snapshot(
  obj: Fields,
  options?: SerializeFieldsOptions,
): Fields {
  let fields = obj
  try {
    if (options?.serializers)
      fields = applySerializers(fields, options.serializers)
    if (
      Object.getPrototypeOf(fields) === Object.prototype &&
      !('toJSON' in fields)
    ) {
      const copy = copyRecord(fields)
      if (options?.redactor) redactObject(copy, options.redactor)
      return copy
    }
  } catch {
    // Enumeration can fail on proxies. Never retry getters or expose raw fields.
    return { value: UNREADABLE }
  }
  const data = normalize(fields, '', {
    ancestors: [],
    remaining: MAX_ENTRIES,
    fallback: false,
  })
  if (data === undefined) return {}
  const output: Fields =
    data !== null && typeof data === 'object' && !Array.isArray(data)
      ? (data as Fields)
      : { value: data }
  if (options?.redactor) redactObject(output, options.redactor)
  return output
}

// Inspect the original input only before reading fields. A getter may
// revoke a proxy, making even instanceof throw after serialization.
function prepareInput(fields: Fields | Error, options: SerializeFieldsOptions) {
  try {
    if (fields instanceof Error) {
      const input = snapshot({ err: fields }, options)
      return { input, msg: errorMessage(input) }
    }
    return { input: snapshot(fields, options) }
  } catch {
    return { input: { value: UNREADABLE } }
  }
}

/** Only derive a message from the final, possibly censored error. */
function errorMessage(fields: Record<string, unknown>): string | undefined {
  const err = fields.err
  return err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof err.message === 'string'
    ? err.message
    : undefined
}

export function fieldsFragment(fields: Fields): string {
  const raw = JSON.stringify(fields)
  if (raw === '{}' || raw === undefined) return ''
  if (raw[0] !== '{') return `"value":${raw},`
  return `${raw.slice(1, -1)},`
}

/**
 * Options influencing field serialization.
 */
interface SerializeFieldsOptions {
  redactor?: CompiledRedactor
  serializers?: Serializers
}

/**
 * Shared state passed into {@link formatBoundJson} to avoid per-call parameter objects.
 */
export interface BoundJsonState extends SerializeFieldsOptions {
  timestamp: TimestampOption
  base: Fields
  keys: string[]
  baseFragment: string
  hasBaseMsg: boolean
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
    : `${line}"msg":${encodeString(msg)}}\n`
}

// Only concatenate normalized fragments with disjoint keys. No getters,
// projections or callbacks run while inspecting these private snapshots.
function disjoint(
  input: Fields | undefined,
  keys: string[],
  context?: Fields,
): boolean {
  if (!input) return true
  if (
    Object.hasOwn(input, 'level') ||
    Object.hasOwn(input, 'time') ||
    Object.hasOwn(input, 'msg')
  )
    return false
  for (let i = 0; i < keys.length; i++) {
    if (Object.hasOwn(input, keys[i])) return false
  }
  if (context) {
    for (const key in context) {
      if (Object.hasOwn(context, key) && Object.hasOwn(input, key)) return false
    }
  }
  return true
}

// readMixin has already copied own enumerable properties. A single
// string or finite number needs no further normalization.
function scalarContextKey(
  state: BoundJsonState,
  context: Fields,
): string | undefined {
  if (state.serializers || state.redactor || state.hasBaseMsg) return
  const keys = Object.keys(context)
  if (keys.length !== 1) return
  const key = keys[0]
  if (
    key === 'msg' ||
    key === 'time' ||
    key === 'level' ||
    Object.hasOwn(state.base, key)
  )
    return
  const value = context[key]
  if (
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return key
}

export function formatBoundJson(
  state: BoundJsonState,
  level: LogLevel,
  mixinFields: Fields | undefined,
  fields: Fields | Error | undefined,
  explicitMsg: string | undefined,
): string {
  if (fields === undefined && mixinFields === undefined && !state.hasBaseMsg) {
    return renderJson(level, state.timestamp, state.baseFragment, explicitMsg)
  }
  const key = mixinFields && scalarContextKey(state, mixinFields)
  const context =
    mixinFields && key === undefined ? snapshot(mixinFields, state) : undefined
  const prepared = fields && prepareInput(fields, state)
  const input = prepared?.input
  const msg = explicitMsg ?? prepared?.msg
  if (
    !state.hasBaseMsg &&
    disjoint(context, state.keys) &&
    disjoint(input, state.keys, context)
  ) {
    let fragment = state.baseFragment
    if (context) fragment += fieldsFragment(context)
    // Omitted call fields leave the mixin intact. Emitted fields win.
    if (
      key !== undefined &&
      mixinFields &&
      (!input || !Object.hasOwn(input, key))
    ) {
      const value = mixinFields[key]
      fragment +=
        encodeString(key) +
        ':' +
        (typeof value === 'string' ? encodeString(value) : value) +
        ','
    }
    if (input) fragment += fieldsFragment(input)
    return renderJson(level, state.timestamp, fragment, msg)
  }
  const record = mergeFields(state.base, context ?? mixinFields, input, msg)
  return renderJson(
    level,
    state.timestamp,
    fieldsFragment(record.fields),
    record.msg,
  )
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

export function prepareRecord(
  base: Fields | undefined,
  params: SerializeFieldsOptions & {
    mixinFields?: Fields
    fields?: Fields | Error
    msg?: string
  },
) {
  const context = params.mixinFields && snapshot(params.mixinFields, params)
  const prepared = params.fields && prepareInput(params.fields, params)
  return mergeFields(
    base,
    context,
    prepared?.input,
    params.msg ?? prepared?.msg,
  )
}

function mergeFields(
  base: Fields | undefined,
  context: Fields | undefined,
  input: Fields | undefined,
  explicit: string | undefined,
) {
  const fields = { ...base, ...context, ...input }
  const msg =
    explicit ?? (typeof fields.msg === 'string' ? fields.msg : undefined)
  delete fields.level
  delete fields.time
  delete fields.msg
  return { fields, msg }
}
