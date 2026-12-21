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
await log.flushAsync({ timeoutMs: 1000 })
log.close()
