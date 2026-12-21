import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import {
  createFdWriter,
  createFileDestination,
  createFileWriter,
  createLogger,
} from '../dist/index.js'

async function inDirectory(test) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'ndjson-reopen-'))
  const read = (name) => fs.readFileSync(join(dir, name), 'utf8')
  try {
    await test(dir, read)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** Makes writes fail after `bytes` more bytes, until restore() is called. */
function failWrites(code, bytes = 0) {
  const original = fs.writeSync
  let free = bytes
  fs.writeSync = (fd, chunk) => {
    const part = Buffer.from(chunk).subarray(0, free)
    if (part.length === 0) throw Object.assign(new Error(code), { code })
    free -= part.length
    return original(fd, part)
  }
  return () => {
    fs.writeSync = original
  }
}

it('sends buffered records to the rotated file and later ones to the new file', async () => {
  await inDirectory((dir, read) => {
    for (const sync of [true, false]) {
      const path = join(dir, `app-${sync}.log`)
      const file = createFileDestination({ path, sync })
      const log = createLogger({ timestamp: false, destinations: [file] })
      log.info('one')
      fs.renameSync(path, `${path}.1`)
      log.child({}).info('two')
      file.writer.reopen()
      log.info('three')
      log.close()
      const messages = (name) =>
        read(name)
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line).msg)
      assert.deepEqual(messages(`app-${sync}.log.1`), ['one', 'two'])
      assert.deepEqual(messages(`app-${sync}.log`), ['three'])
    }
  })
})

it('never truncates on reopen and recreates a missing directory', async () => {
  await inDirectory((dir, read) => {
    const path = join(dir, 'nested', 'app.log')
    const writer = createFileWriter({ path, append: false, mkdir: true })
    writer.write('one\n')
    writer.reopen()
    writer.reopen()
    writer.write('two\n')
    assert.equal(read('nested/app.log'), 'one\ntwo\n')
    fs.renameSync(path, join(dir, 'old.log'))
    fs.rmdirSync(join(dir, 'nested'))
    writer.reopen()
    writer.write('three\n')
    writer.close()
    assert.equal(read('nested/app.log'), 'three\n')
  })
})

it('releases the previous descriptor and does nothing after close', async () => {
  await inDirectory((dir, read) => {
    const probes = []
    const path = join(dir, 'app.log')
    const errors = []
    const writer = createFileWriter({ path, onError: (e) => errors.push(e) })
    // The lowest free descriptor stays the same unless descriptors leak.
    const probe = () => {
      const fd = fs.openSync(path, 'r')
      fs.closeSync(fd)
      probes.push(fd)
    }
    writer.reopen()
    probe()
    for (let i = 0; i < 20; i++) writer.reopen()
    probe()
    assert.ok(probes[1] <= probes[0] + 1, `descriptors leaked: ${probes}`)
    writer.close()
    fs.renameSync(path, join(dir, 'old.log'))
    writer.reopen()
    writer.write('ignored\n')
    assert.equal(fs.existsSync(path), false)
    assert.equal(read('old.log'), '')
    assert.deepEqual(errors, [])
  })
})

it('keeps the current file and reports when the path cannot be opened', async () => {
  await inDirectory((dir, read) => {
    // A directory at the path is no use here: Bun can open one on Windows.
    const parent = join(dir, 'logs')
    const path = join(parent, 'app.log')
    fs.mkdirSync(parent)
    const errors = []
    const writer = createFileWriter({
      path,
      onError: (error, bytes) => errors.push([error.code, bytes]),
    })
    fs.renameSync(path, join(dir, 'old.log'))
    fs.rmdirSync(parent)
    writer.reopen()
    writer.write('still logged\n')
    assert.equal(read('old.log'), 'still logged\n')
    assert.deepEqual(errors, [['ENOENT', 0]])
    fs.mkdirSync(parent)
    writer.reopen()
    writer.write('recovered\n')
    writer.close()
    assert.equal(read('logs/app.log'), 'recovered\n')
  })
})

it('restores a disabled or full writer and separates only cut-off records', async () => {
  await inDirectory((dir, read) => {
    for (const code of ['EIO', 'ENOSPC']) {
      for (const rotate of [true, false]) {
        const name = `${code}-${rotate}.log`
        const path = join(dir, name)
        const writer = createFileWriter({ path, onError() {} })
        const restore = failWrites(code, 3)
        try {
          writer.write('broken\n')
        } finally {
          restore()
        }
        writer.write('dropped\n')
        if (rotate) fs.renameSync(path, `${path}.1`)
        writer.reopen()
        writer.write('next\n')
        writer.close()
        assert.equal(read(name), rotate ? 'next\n' : 'bro\nnext\n')
        if (rotate) assert.equal(read(`${name}.1`), 'bro')
      }
    }
  })
})

it('makes one last attempt for a stalled record before switching files', async () => {
  await inDirectory(async (dir, read) => {
    const path = join(dir, 'app.log')
    const drops = []
    const writer = createFileWriter({
      path,
      onError: (_, bytes) => drops.push(bytes),
    })
    const restore = failWrites('EAGAIN')
    let drained
    try {
      writer.write('stalled\n')
      writer.write('queued\n')
      drained = writer.flushAsync()
      writer.reopen()
    } finally {
      restore()
    }
    await drained
    writer.write('next\n')
    writer.close()
    assert.deepEqual(drops, [15])
    assert.equal(read('app.log'), 'next\n')
  })
})

it('exposes reopen only on file writers', () => {
  assert.equal('reopen' in createFdWriter({ fd: 1 }), false)
})
