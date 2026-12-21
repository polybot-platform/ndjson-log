// Compiled in a temporary project with only the packed package installed.
import {
  type BatchDestinationOptions,
  createBatchDestination,
  createFdWriter,
  createFileDestination,
  createFileWriter,
  createLogger,
  createPrettyDestination,
  createStdoutDestination,
  createStdoutWriter,
  type DestinationConfig,
  type FdWriterOptions,
  type FileWriter,
  type FileWriterOptions,
  type LogFn,
  type Logger,
  type LoggerOptions,
  type LogLevel,
  type LogLevelWithSilent,
  type LogWriter,
  type PrettyOptions,
  type RedactConfig,
  type Serializers,
  type StdoutWriterOptions,
  type TimestampOption,
} from 'ndjson-log'

const level: LogLevel = 'info'
const minimum: LogLevelWithSilent = 'silent'
const timestamp: TimestampOption = 'epoch'
const redact: RedactConfig = { paths: ['token'] }
const serializers: Serializers = { id: String }
const pretty: PrettyOptions = { colorize: false }
const batch: BatchDestinationOptions = {
  send: async (lines) => {
    for (const line of lines) JSON.parse(line)
  },
}
const stdout: StdoutWriterOptions = {
  sync: false,
  maxPendingBytes: 4096,
  maxRetries: 0,
}
const fd: FdWriterOptions = { fd: 1 }
const file: FileWriterOptions = { path: 'application.log' }
const writers: LogWriter[] = [
  createStdoutWriter(stdout),
  createFdWriter(fd),
  createFileWriter(file),
]
const rotated: FileWriter = createFileDestination(file).writer
rotated.reopen()
rotated.close()
const destinations: DestinationConfig[] = [
  createStdoutDestination({ ...stdout, minLevel: minimum }),
  createPrettyDestination({ ...pretty, writer: writers[0] }),
  createFileDestination(file),
  createBatchDestination(batch),
  { kind: 'json', writer: writers[1] },
]
const options: LoggerOptions = {
  maxPendingBytes: 8192,
  maxRetries: 3,
  level,
  timestamp,
  redact,
  serializers,
  destinations,
}
const log: Logger = createLogger(options)
const info: LogFn = log.child({ key: 'value' }).info
if (log.isLevelEnabled(level)) info({ id: 42 }, 'ok')
const caught: unknown = new Error('synthetic')
log.error(caught)
log.error(caught, 'Failed')
log.error({ id: 42 }, undefined)
log.info([1, 2], 'List')
const unreachable = () => {
  // @ts-expect-error The first string is the message, so the second is lost.
  log.info('Started', 'ignored')
  // @ts-expect-error Pass { err } or the error first instead.
  log.error('Failed', new Error('ignored'))
}
void unreachable
await log.flushAsync({ timeoutMs: 1000 })
log.close()
