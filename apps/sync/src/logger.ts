import { pino, type Logger } from 'pino'

import type { Config } from './config.js'

export type { Logger }

/**
 * Structured JSON logger. Document content must never be logged, and credentials
 * are redacted defensively in case a log call ever includes them.
 */
export function createLogger(level: Config['logLevel'], name?: string): Logger {
  return pino({
    level,
    ...(name === undefined ? {} : { name }),
    redact: {
      paths: ['token', '*.token', 'authorization', '*.authorization', 'headers.cookie'],
      censor: '[redacted]',
    },
  })
}
