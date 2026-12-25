import { defineCommand } from 'citty'
import {
  ADMIN_PASSWORD_ENV,
  adminPasswordAllowed,
  createApp,
  createLogger,
  newCorrelationId,
  PASSWORD_MIN_LENGTH,
  runAsActor,
  runWithCorrelation,
  withoutQueryParams,
} from '@nymbalhq/platform'
import { errorText } from '@nymbalhq/types'
import { exitOnConfigError } from '../utils/config-error.js'
import { loadProject } from '../utils/project.js'
import { getCliVersion } from '../utils/version.js'

/** The password the environment holds, or why it cannot be an admin's; it is never printed. */
function passwordOf(env: NodeJS.ProcessEnv): { password: string } | { refusal: string } {
  const password = env[ADMIN_PASSWORD_ENV]
  if (password === undefined || password.length < PASSWORD_MIN_LENGTH) {
    return {
      refusal: `Set ${ADMIN_PASSWORD_ENV} to the admin's password (${PASSWORD_MIN_LENGTH} characters or more); nothing was changed.`,
    }
  }
  if (!adminPasswordAllowed(env)) {
    return {
      refusal: `${ADMIN_PASSWORD_ENV} is not a password of your own (a live store refuses the published development one); nothing was changed.`,
    }
  }
  return { password }
}

/**
 * Makes the address an admin with the password in NYMBAL_ADMIN_PASSWORD, ending its sessions: the first admin of a
 * store with no demo data, and the way back into one whose admins are locked out.
 */
async function addAdmin(email: string): Promise<void> {
  const { config, adapters } = await loadProject()
  const given = passwordOf(process.env)
  if ('refusal' in given) {
    console.error(given.refusal)
    process.exit(1)
  }
  // The outcome line is the output: the store's own logs only when something goes wrong.
  const logger = createLogger({
    level: process.env['LOG_LEVEL'] ?? 'warn',
    base: { store: config.store.name },
  })
  const app = await createApp(config, {
    version: getCliVersion(),
    logger,
    ...(adapters !== undefined && { adapters }),
  }).catch(exitOnConfigError)
  let failure: string | undefined
  try {
    await runWithCorrelation(newCorrelationId('cli:admin-add'), () =>
      runAsActor({ kind: 'system', id: 'cli' }, () =>
        app.services.auth.addAdmin(email, { password: given.password }),
      ),
    )
  } catch (err) {
    // A failed statement's error lists the values it bound.
    failure = errorText(withoutQueryParams(err))
  } finally {
    await app.relay.drain()
    await app.stop()
  }
  if (failure !== undefined) {
    console.error(`No admin was added: ${failure}`)
    process.exit(1)
  }
  // eslint-disable-next-line no-console
  console.log(
    `✓ ${email.toLowerCase()} is an admin and signs in with the password ${ADMIN_PASSWORD_ENV} holds; their other sessions have ended.`,
  )
}

const addCommand = defineCommand({
  meta: {
    name: 'add',
    description: `Make an address an admin with the password in ${ADMIN_PASSWORD_ENV}, ending its sessions`,
  },
  args: {
    email: { type: 'positional', required: true, description: 'The address that signs in' },
  },
  run: ({ args }) => addAdmin(args.email),
})

export const adminCommand = defineCommand({
  meta: { name: 'admin', description: "Manage the store's admins" },
  subCommands: { add: addCommand },
})
