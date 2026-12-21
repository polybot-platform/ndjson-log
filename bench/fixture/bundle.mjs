import { rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('./entry.tmp.mjs', import.meta.url))
const bytes = {}
try {
  for (const [name, code] of Object.entries({
    'ndjson-log':
      "import {createLogger} from 'ndjson-log';export const log=createLogger()",
    pino: "import pino from 'pino';export const log=pino()",
  })) {
    writeFileSync(entry, code)
    const build = await Bun.build({
      entrypoints: [entry],
      target: 'bun',
      minify: true,
    })
    if (!build.success) throw new AggregateError(build.logs)
    bytes[name] = build.outputs.reduce((n, file) => n + file.size, 0)
  }
  writeFileSync(process.argv[2], JSON.stringify(bytes))
} finally {
  rmSync(entry, { force: true })
}
