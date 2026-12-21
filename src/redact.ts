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

// Only logger-owned snapshots reach this function. Mutating those avoids a
// second copy of every matching branch and never changes the caller's inputs.
function applyPath(
  value: unknown,
  segments: readonly string[],
  depth: number,
  censor: string,
): void {
  if (!value || typeof value !== 'object') return
  const obj = value as Record<string, unknown>
  const segment = segments[depth]
  const leaf = depth === segments.length - 1
  if (segment === '*') {
    for (const key of Object.keys(obj)) {
      if (leaf) obj[key] = censor
      else applyPath(obj[key], segments, depth + 1, censor)
    }
    return
  }
  if (
    !Object.hasOwn(obj, segment) ||
    (Array.isArray(value) && segment === 'length')
  )
    return
  if (!leaf) {
    applyPath(obj[segment], segments, depth + 1, censor)
    return
  }
  obj[segment] = censor
  // Error stacks commonly repeat the message on their first line.
  if (segment === 'message' && Object.hasOwn(obj, 'stack')) obj.stack = censor
}

export function redactObject(
  snapshot: Record<string, unknown>,
  redactor: CompiledRedactor,
): void {
  for (const path of redactor.paths)
    applyPath(snapshot, path, 0, redactor.censor)
}
