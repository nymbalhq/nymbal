import pc from 'picocolors'
import { ConfigError } from '@nymbalhq/types'

/** A config mistake is the store developer's to fix: its message says how, a stack would bury it. */
export function exitOnConfigError(error: unknown): never {
  if (!(error instanceof ConfigError)) throw error
  process.stderr.write(`${pc.red(`${error.message} [${error.code}]`)}\n`)
  process.exit(1)
}
