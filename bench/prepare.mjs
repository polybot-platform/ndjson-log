import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const temp = mkdtempSync(join(tmpdir(), 'ndjson-bench-'))
function npm(...args) {
  return execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
    encoding: 'utf8',
  })
}
try {
  const [pack] = JSON.parse(npm('pack', '--json', '--pack-destination', temp))
  // Install the built artifact, never a symlink to the checkout.
  rmSync('bench/fixture/node_modules', { force: true, recursive: true })
  npm(
    'install',
    '--prefix',
    'bench/fixture',
    '--no-save',
    '--no-package-lock',
    '--ignore-scripts',
    '--offline',
    '--no-audit',
    '--no-fund',
    join(temp, pack.filename),
  )
  console.log('Installed', pack.filename)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
