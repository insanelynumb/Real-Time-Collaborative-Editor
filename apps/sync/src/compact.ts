import { ConfigError, loadConfig } from './config.js'
import { describeReport, compactStates } from './db/compaction.js'
import { createPool } from './db/pool.js'
import { createLogger } from './logger.js'

/**
 * `node dist/compact.js [--dry-run] [--target 1|2] [--batch N]`
 *
 * Converts stored document states and saved versions to the denser storage format (see
 * src/db/compaction.ts and ADR 0016). Safe to run while the service is serving: it proves each
 * conversion and never overwrites a row that was saved in the meantime. Run it again to pick up the
 * ones it had to skip; running it twice does nothing the second time.
 *
 *   --dry-run     look and count, change nothing
 *   --target 1    convert back to the original format (a rollback)
 *   --batch N     rows read at a time (default 100)
 */
function option(name: string, args: string[]): string | undefined {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

const KNOWN_OPTIONS = new Set(['--dry-run', '--target', '--batch'])

try {
  const args = process.argv.slice(2)
  if (args.some((arg) => arg.startsWith('--') && !KNOWN_OPTIONS.has(arg))) {
    throw new Error('unknown option. Usage: node dist/compact.js [--dry-run] [--target 1|2] [--batch N]')
  }
  const targetArg = option('--target', args)
  const batchArg = option('--batch', args)
  if (targetArg !== undefined && targetArg !== '1' && targetArg !== '2') throw new Error('--target must be 1 or 2')
  if (batchArg !== undefined && !(Number.isInteger(Number(batchArg)) && Number(batchArg) >= 1)) throw new Error('--batch must be a whole number, 1 or more')

  const config = loadConfig()
  const logger = createLogger(config.logLevel, config.name)
  const pool = createPool(config, logger)
  try {
    const report = await compactStates(pool, {
      target: targetArg === '1' ? 1 : 2,
      dryRun: args.includes('--dry-run'),
      ...(batchArg === undefined ? {} : { batchSize: Number(batchArg) }),
      logger,
    })
    console.log(describeReport(report))
    if (report.documents.failedVerification + report.versions.failedVerification > 0) process.exitCode = 2
  } finally {
    await pool.end()
  }
} catch (error) {
  if (error instanceof ConfigError) console.error(error.message)
  else console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
