// Loaded only in dedicated memory trials. Keep diagnostics out of timed runs.
const bun = !!process.versions.bun
const stats = bun
  ? (await import('bun:jsc')).heapStats
  : (await import('node:v8')).getHeapStatistics
const collect = bun ? () => Bun.gc(true) : globalThis.gc

function snapshot(records, phase) {
  const { rss, heapUsed } = process.memoryUsage()
  const heap = stats()
  const engine = bun
    ? {
        heapSize: heap.heapSize,
        heapCapacity: heap.heapCapacity,
        extraMemorySize: heap.extraMemorySize,
        objectCount: heap.objectCount,
      }
    : {
        usedHeapSize: heap.used_heap_size,
        totalHeapSize: heap.total_heap_size,
        externalMemory: heap.external_memory,
      }
  return { records, phase, rss, heapUsed, engine }
}

export async function measureMemory(log, fields, drain, count) {
  collect()
  const samples = [snapshot(0, 'ready')]
  const interval = count / 10
  for (let written = 0; written < count; written += interval) {
    for (let i = 0; i < interval; i++) log.info(fields, 'Request completed')
    samples.push(snapshot(written + interval, 'writing'))
  }
  await drain()
  samples.push(snapshot(count, 'closed'))
  await new Promise((resolve) => setImmediate(resolve))
  collect()
  samples.push(snapshot(count, 'collected'))
  return samples
}
