import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'

const root = mkdtempSync(join(tmpdir(), 'ndjson-consumer-'))
const project = join(root, 'project')
const isolated = join(root, 'isolated')
const npm = process.env.npm_execpath
function run(command, args, cwd = project) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, NODE_PATH: '' },
  })
}
// The consumer's named imports are the inventory of supported types and values.
// Inspect the package TypeScript actually resolved in the isolated project.
function checkDeclarations(path) {
  const program = ts.createProgram([path], {
    module: ts.ModuleKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    noEmit: true,
    strict: true,
    verbatimModuleSyntax: true,
    types: [],
  })
  const diagnostics = ts.getPreEmitDiagnostics(program)
  assert.equal(
    diagnostics.length,
    0,
    ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: () => project,
      getNewLine: () => '\n',
    }),
  )
  const source = program.getSourceFile(path)
  const declaration = source.statements.find(ts.isImportDeclaration)
  const imports = declaration.importClause.namedBindings.elements
  const checker = program.getTypeChecker()
  const entry = checker.getSymbolAtLocation(declaration.moduleSpecifier)
  const declared = checker
    .getExportsOfModule(entry)
    .map((symbol) => symbol.name)
  assert.deepEqual(
    declared.sort(),
    imports.map((item) => item.name.text).sort(),
  )
  return imports
    .filter((item) => !item.isTypeOnly)
    .map((item) => item.name.text)
    .sort()
}

try {
  mkdirSync(project)
  mkdirSync(isolated)
  const [pack] = JSON.parse(
    run(
      process.execPath,
      [npm, 'pack', '--json', '--pack-destination', root],
      process.cwd(),
    ),
  )
  const files = pack.files.map((file) => file.path)
  for (const name of [
    'package.json',
    'LICENSE',
    'README.md',
    'dist/index.js',
    'dist/index.d.ts',
  ])
    assert.ok(files.includes(name), name)
  for (const file of files)
    assert.match(file, /^(?:dist\/[\w.-]+|package\.json|README\.md|LICENSE)$/)
  writeFileSync(
    join(project, 'package.json'),
    '{"type":"module","private":true}',
  )
  run(process.execPath, [
    npm,
    'install',
    '--offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    join(root, pack.filename),
  ])
  copyFileSync('scripts/consumer.mts', join(project, 'consumer.mts'))
  const expected = checkDeclarations(join(project, 'consumer.mts'))
  writeFileSync(
    join(project, 'consumer.mjs'),
    `
 import {createLogger,createPrettyDestination,createStdoutDestination} from 'ndjson-log'
 const log=createLogger({timestamp:false,destinations:[createStdoutDestination({sync:false}),createPrettyDestination({colorize:false,sync:false})]})
 log.info({id:42},'consumer')
 await log.flushAsync()
 log.close()
 `,
  )
  writeFileSync(
    join(project, 'manifest.mjs'),
    `
 import * as api from 'ndjson-log'
 import {createRequire} from 'node:module'
 import assert from 'node:assert/strict'
 const expected = ${JSON.stringify(expected)}
 assert.deepEqual(Object.keys(api).sort(),expected)
 for(const key of expected)assert.equal(typeof api[key],'function')
 const pkg=createRequire(import.meta.url)('ndjson-log/package.json')
 assert.deepEqual(Object.keys(pkg.exports).sort(),['.','./package.json'])
 assert.deepEqual(pkg.dependencies??{},{})
 assert.deepEqual(pkg.optionalDependencies??{},{})
 `,
  )
  function check(output) {
    const lines = output.trimEnd().split(/\r?\n/)
    assert.equal(lines.length, 2)
    assert.deepEqual(JSON.parse(lines[0]), {
      level: 'info',
      id: 42,
      msg: 'consumer',
    })
    assert.match(lines[1], /INFO: consumer {"id":42}$/)
  }
  // Exercise the exact copy-paste example shipped in the installed README.
  const readme = readFileSync(
    join(project, 'node_modules/ndjson-log/README.md'),
    'utf8',
  )
  const example = readme
    .split('### Offline HTTP example')[1]
    ?.split('```js')[1]
    ?.split('```')[0]
  assert.ok(example, 'missing offline shutdown example')
  writeFileSync(join(project, 'shutdown.mjs'), example)
  for (const runtime of [process.execPath, 'bun']) {
    run(runtime, ['manifest.mjs'])
    check(run(runtime, ['consumer.mjs']))
    const result = spawnSync(runtime, ['shutdown.mjs'], {
      cwd: project,
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, NODE_PATH: '' },
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /Send failed HTTP 503/)
    assert.deepEqual(JSON.parse(result.stdout), { failed: 1, dropped: 0 })
  }
  const binary = join(
    isolated,
    process.platform === 'win32' ? 'consumer.exe' : 'consumer',
  )
  run('bun', ['build', '--compile', 'consumer.mjs', '--outfile', binary])
  rmSync(project, { recursive: true, force: true })
  check(run(binary, [], isolated))
  // Save the exact archive that passed the isolated consumer checks.
  if (process.argv.includes('--save-tarball'))
    copyFileSync(join(root, pack.filename), 'ndjson-log.tgz')
  console.log(
    `Verified ${pack.filename} on Node, Bun, TypeScript and standalone Bun`,
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
