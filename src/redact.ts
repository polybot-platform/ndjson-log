/**
 * Configuration for redacting sensitive fields before serialization.
 * Pass either an array of dot-separated paths (with optional `*` wildcards)
 * or an object specifying both `paths` and a custom `censor` string.
 */
export type RedactConfig =
  | readonly string[]
  | {
      paths: readonly string[]
      censor?: string
    }

/**
 * Pre-compiled redaction matcher built once when the logger is created.
 */
export interface CompiledRedactor {
  censor: string
  paths: readonly (readonly string[])[]
}

/**
 * Compiles a {@link RedactConfig} into path segment arrays.
 * Returns `undefined` when no paths are configured so callers pay zero overhead.
 *
 * @param config - Redaction configuration from logger options.
 * @returns Compiled redactor, or `undefined` when disabled.
 */
export function compileRedactor(
  config?: RedactConfig,
): CompiledRedactor | undefined {
  if (config === undefined) return undefined
  const spec = Array.isArray(config)
    ? { paths: config, censor: undefined }
    : (config as { paths: readonly string[]; censor?: string })
  if (!spec || !Array.isArray(spec.paths))
    throw new TypeError(
      'redact must be a path array or an object with a paths array',
    )
  const { censor = '[REDACTED]' } = spec
  if (typeof censor !== 'string')
    throw new TypeError('redact.censor must be a string')
  const paths: string[][] = []
  for (const path of spec.paths) {
    if (typeof path !== 'string' || path.split('.').includes(''))
      throw new TypeError(
        'redact paths must be non-empty dot-separated strings',
      )
    paths.push(path.split('.'))
  }

  if (paths.length === 0) return undefined
  return { censor, paths }
}

/**
 * Applies a single pre-compiled segment path to a value, cloning containers
 * lazily only when a match is actually replaced so input objects are never mutated.
 */
function applyPath(
  value: unknown,
  segments: readonly string[],
  depth: number,
  censor: string,
): unknown {
  if (value === null || typeof value !== 'object') return value
  const seg = segments[depth]
  const isLeaf = depth === segments.length - 1

  if (Array.isArray(value)) {
    if (seg !== '*' && !/^\d+$/.test(seg)) return value
    let clone: unknown[] | undefined
    for (let i = 0; i < value.length; i++) {
      if (seg !== '*' && String(i) !== seg) continue
      const next = isLeaf
        ? censor
        : applyPath(value[i], segments, depth + 1, censor)
      if (next !== value[i]) {
        clone ??= value.slice()
        clone[i] = next
      }
    }
    return clone ?? value
  }

  const record = value as Record<string, unknown>
  if (seg === '*') {
    let clone: Record<string, unknown> | undefined
    for (const key of Object.keys(record)) {
      const next = isLeaf
        ? censor
        : applyPath(record[key], segments, depth + 1, censor)
      if (next !== record[key]) {
        clone ??= { ...record }
        clone[key] = next
      }
    }
    return clone ?? record
  }

  if (!Object.hasOwn(record, seg)) return record
  const current = record[seg]
  const next = isLeaf ? censor : applyPath(current, segments, depth + 1, censor)
  // Error stacks commonly repeat the message on their first line.
  if (isLeaf && seg === 'message' && Object.hasOwn(record, 'stack')) {
    return { ...record, message: censor, stack: censor }
  }
  if (next === current) return record
  return { ...record, [seg]: next }
}

/**
 * Redacts all configured paths from a structured fields object without mutating it.
 *
 * @param obj - Input fields record.
 * @param redactor - Pre-compiled redactor.
 * @returns Original object if nothing matched, otherwise a shallow-cloned redacted copy.
 */
export function redactObject(
  obj: Record<string, unknown>,
  redactor: CompiledRedactor,
): Record<string, unknown> {
  let current: unknown = obj
  for (let i = 0; i < redactor.paths.length; i++) {
    current = applyPath(current, redactor.paths[i], 0, redactor.censor)
  }
  return current as Record<string, unknown>
}
