import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { defineCommand } from 'citty'
import pc from 'picocolors'
import { DEFAULT_JWT_SECRET, ORIGIN_SECRET_ENV, type NymbalConfig } from '@nymbalhq/config'
import { LEGACY_REMOTE_SECRET_ENV } from '@nymbalhq/platform'
import { loadProject } from '../utils/project.js'
import { originHost, webServerCommand } from './deploy-web-server.js'

export interface DeployProject {
  /** The app's name on the platform. */
  name: string
  root: string
  config: NymbalConfig
  /** NYMBAL_PUBLIC_URL from .env: a Cloudflare store's own domain, which its recipes use in place of the platform's. */
  publicUrl?: string
}

const NYMBAL = 'node node_modules/nymbal/bin/nymbal.mjs'
/** Above `nymbal start`'s default NYMBAL_SHUTDOWN_MS (10 s), so the drain finishes before the platform kills. */
const KILL_TIMEOUT_S = 15
/** Where a step's secret comes from; a dry run prints it, a live run puts the value from .env in its place. */
const FROM_ENV = '<from .env>'
/** One argument of a step: quoted, a `KEY=<from .env>` (whose placeholder holds a space), or a plain word. */
const STEP_ARGUMENT = /'[^']*'|\S*<from \.env>|\S+/g
const FROM_ENV_KEY = /([A-Z][A-Z0-9_]*)=<from \.env>/g
/** What `nymbal seed`, run on the host, makes the first admin from. */
const ADMIN_ENV = ['NYMBAL_ADMIN_EMAIL', 'NYMBAL_ADMIN_PASSWORD'] as const
/** What a store does about a variable a step takes from .env and .env lacks. */
const MAKE_IT: Readonly<Record<string, string>> = {
  NYMBAL_JWT_SECRET: 'add one made by `openssl rand -base64 32`',
  NYMBAL_ADMIN_EMAIL: "the first admin's sign-in, which `nymbal seed` creates",
  NYMBAL_ADMIN_PASSWORD: 'add one made by `openssl rand -base64 24`',
  [ORIGIN_SECRET_ENV]: 'nymbal security:apply creates it once the zone holds its rule',
  [LEGACY_REMOTE_SECRET_ENV]:
    "set it to the secret the old platform's endpoint expects, at least 32 characters (`openssl rand -base64 32`)",
}

/** The platform hosts a Cloudflare store must not be reached at: the origin lock refuses requests to them. */
const PLATFORM_HOST = /(^|\.)(fly\.dev|railway\.app)$/i

/** A Cloudflare store sets the origin secret on the host and is reached at its own domain, never the platform's. */
const behindCloudflare = (config: NymbalConfig): boolean => config.security.adapter === 'cloudflare'

/** Why `publicUrl` cannot be a Cloudflare store's public URL, or null. */
export function cloudflarePublicUrlProblem(publicUrl: string | undefined): string | null {
  const host = originHost(publicUrl)
  const why =
    publicUrl === undefined || publicUrl.trim() === ''
      ? 'is not set in .env'
      : host === null
        ? `(${publicUrl}) is not an http or https origin with no path`
        : PLATFORM_HOST.test(host)
          ? `(${publicUrl}) is the platform's own host, which the origin lock refuses`
          : null
  return why === null
    ? null
    : `NYMBAL_PUBLIC_URL ${why}: on a Cloudflare store set it in .env to the store's domain proxied by Cloudflare, such as https://shop.example.com`
}

function cloudflarePublicUrl(project: DeployProject): string {
  const problem = cloudflarePublicUrlProblem(project.publicUrl)
  if (problem !== null) throw new Error(problem)
  return project.publicUrl!.trim()
}

function usesPostgres(config: NymbalConfig): boolean {
  return config.infrastructure.commandStore === 'postgres'
}

function usesRedis(config: NymbalConfig): boolean {
  return (
    config.infrastructure.documentStore.provider === 'redis' ||
    config.infrastructure.eventBus.provider === 'redis-streams'
  )
}

/**
 * What the config must change before its image can run in production, where the app refuses the stub payments. It is
 * a step a live run stops at (`<…>`): the config is code, built into the image.
 */
function prerequisites(config: NymbalConfig): string[] {
  return config.commerce.payments.provider === 'native'
    ? [
        '<first: configure a real payments provider (nymbal add stripe); production refuses the native stub>',
      ]
    : []
}

/** Whether the app signs tokens with NYMBAL_JWT_SECRET: the config names no secret of its own. */
function jwtFromEnv(config: NymbalConfig): boolean {
  return config.security.auth.jwtSecret === DEFAULT_JWT_SECRET
}

/** Whether the app checks sign-ins against the old platform, which it refuses to boot without the shared secret. */
function checksOldPlatform(config: NymbalConfig): boolean {
  return config.security.auth.legacy?.remote !== undefined
}

/**
 * Fly's and Railway's edge proxy reaches the app over the platform's private network (Fly's 6PN is inside fc00::/7);
 * the API's warning names the real peer should a platform ever connect from elsewhere.
 */
const PLATFORM_PROXIES = 'uniquelocal'

export function flyRecipe(project: DeployProject): { file: string; toml: string; steps: string[] } {
  const { name, config } = project
  const toml = [
    `app = "${name}"`,
    `kill_signal = "SIGTERM"`,
    `kill_timeout = ${KILL_TIMEOUT_S}`,
    '',
    '[build]',
    '  dockerfile = "Dockerfile"',
    '',
    '[deploy]',
    `  release_command = "${NYMBAL} migrate"`,
    '',
    '[env]',
    `  NYMBAL_PUBLIC_URL = ${JSON.stringify(behindCloudflare(config) ? cloudflarePublicUrl(project) : `https://${name}.fly.dev`)}`,
    `  NYMBAL_TRUSTED_PROXIES = "${PLATFORM_PROXIES}"`,
    '',
    '[http_service]',
    '  internal_port = 3001',
    '  force_https = true',
    '',
    '  [[http_service.checks]]',
    '    method = "GET"',
    '    path = "/ready"',
    '    interval = "15s"',
    '    timeout = "6s"',
    '    grace_period = "20s"',
    '',
  ].join('\n')
  const steps = [
    ...prerequisites(config),
    `flyctl apps create ${name}`,
    ...(usesPostgres(config)
      ? [
          `flyctl postgres create --name ${name}-db`,
          `flyctl postgres attach ${name}-db --app ${name}`,
        ]
      : []),
    ...(usesRedis(config)
      ? [
          `flyctl redis create --name ${name}-redis`,
          `flyctl secrets set REDIS_URL=<from flyctl redis status ${name}-redis> --app ${name} --stage`,
        ]
      : []),
    `flyctl secrets set NYMBAL_SECRETS_KEY=${FROM_ENV} --app ${name} --stage`,
    ...ADMIN_ENV.map((key) => `flyctl secrets set ${key}=${FROM_ENV} --app ${name} --stage`),
    ...(jwtFromEnv(config)
      ? [`flyctl secrets set NYMBAL_JWT_SECRET=${FROM_ENV} --app ${name} --stage`]
      : []),
    ...(behindCloudflare(config)
      ? [`flyctl secrets set ${ORIGIN_SECRET_ENV}=${FROM_ENV} --app ${name} --stage`]
      : []),
    ...(checksOldPlatform(config)
      ? [`flyctl secrets set ${LEGACY_REMOTE_SECRET_ENV}=${FROM_ENV} --app ${name} --stage`]
      : []),
    `flyctl deploy --app ${name}`,
  ]
  return { file: join(project.root, 'fly.toml'), toml, steps }
}

export function railwayRecipe(project: DeployProject): {
  file: string
  json: string
  steps: string[]
} {
  const { name, config } = project
  const json = `${JSON.stringify(
    {
      $schema: 'https://railway.com/railway.schema.json',
      build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
      deploy: {
        preDeployCommand: [`${NYMBAL} migrate`],
        startCommand: `${NYMBAL} start`,
        healthcheckPath: '/ready',
        drainingSeconds: KILL_TIMEOUT_S,
        restartPolicyType: 'ON_FAILURE',
      },
    },
    null,
    2,
  )}\n`
  const service = `--service ${name}`
  const steps = [
    ...prerequisites(config),
    `railway init --name ${name}`,
    ...(usesPostgres(config) ? ['railway add --database postgres'] : []),
    ...(usesRedis(config) ? ['railway add --database redis'] : []),
    `railway add ${service}`,
    ...(usesPostgres(config)
      ? [`railway variables ${service} --set 'DATABASE_URL=\${{Postgres.DATABASE_URL}}'`]
      : []),
    ...(usesRedis(config)
      ? [`railway variables ${service} --set 'REDIS_URL=\${{Redis.REDIS_URL}}'`]
      : []),
    behindCloudflare(config)
      ? `railway variables ${service} --set NYMBAL_PUBLIC_URL=${FROM_ENV}`
      : `railway variables ${service} --set 'NYMBAL_PUBLIC_URL=https://\${{RAILWAY_PUBLIC_DOMAIN}}'`,
    `railway variables ${service} --set NYMBAL_SECRETS_KEY=${FROM_ENV}`,
    ...ADMIN_ENV.map((key) => `railway variables ${service} --set ${key}=${FROM_ENV}`),
    ...(jwtFromEnv(config)
      ? [`railway variables ${service} --set NYMBAL_JWT_SECRET=${FROM_ENV}`]
      : []),
    ...(behindCloudflare(config)
      ? [`railway variables ${service} --set ${ORIGIN_SECRET_ENV}=${FROM_ENV}`]
      : []),
    ...(checksOldPlatform(config)
      ? [`railway variables ${service} --set ${LEGACY_REMOTE_SECRET_ENV}=${FROM_ENV}`]
      : []),
    `railway variables ${service} --set NYMBAL_TRUSTED_PROXIES=${PLATFORM_PROXIES}`,
    `railway domain ${service}`,
    `railway up ${service}`,
  ]
  return { file: join(project.root, 'railway.json'), json, steps }
}

/** Whether `command` is an executable file on PATH; looks only at the filesystem. */
function onPath(command: string): boolean {
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (dir === '') continue
    try {
      accessSync(join(dir, command), constants.X_OK)
      return true
    } catch {
      // not in this directory
    }
  }
  return false
}

/** The app name from package.json: a platform name is lowercase letters, digits and dashes. */
export function appName(root: string): string {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string }
  const name = (pkg.name ?? '')
    .replace(/^@/, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (name === '') throw new Error('package.json needs a "name" to name the app')
  return name
}

/**
 * Every variable a step takes from .env that .env lacks, named in one message, so a live run stops before its first
 * step rather than after the app was created.
 */
function refuseMissingFromEnv(steps: string[]): void {
  const keys = [
    ...new Set(steps.flatMap((step) => [...step.matchAll(FROM_ENV_KEY)].map((m) => m[1]!))),
  ]
  const missing = keys.filter((key) => (process.env[key] ?? '').trim() === '')
  if (missing.length === 0) return
  const named = missing.map((key) => (MAKE_IT[key] ? `${key} (${MAKE_IT[key]})` : key))
  process.stderr.write(
    `${pc.red(`Not set in .env, and the steps need ${missing.length === 1 ? 'it' : 'them'}: ${named.join('; ')}`)}\n`,
  )
  process.exit(1)
}

/** The live run: each step as printed, with `<from .env>` filled from the project's .env and nothing printed of it. */
function runSteps(steps: string[], tool: string): void {
  for (const step of steps) {
    // eslint-disable-next-line no-console
    console.log(pc.dim(`$ ${step}`))
    const unresolved = /<(?!from \.env>)[^>]+>/.exec(step)
    if (unresolved) {
      process.stderr.write(
        `${pc.yellow(`Finish from here by hand: this step needs ${unresolved[0]}.`)}\n`,
      )
      process.exit(1)
    }
    const argv = (step.match(STEP_ARGUMENT) ?? []).map((part) =>
      part.startsWith("'") ? part.slice(1, -1) : part,
    )
    // Every variable was checked before the first step.
    const filled = argv.map((part) => {
      if (!part.endsWith(`=${FROM_ENV}`)) return part
      const key = part.slice(0, -FROM_ENV.length - 1)
      return `${key}=${process.env[key]}`
    })
    const done = spawnSync(filled[0]!, filled.slice(1), { stdio: 'inherit' })
    if (done.status !== 0) {
      process.stderr.write(`${pc.red(`${tool} step failed: ${step}`)}\n`)
      process.exit(1)
    }
  }
}

function platformCommand(platform: 'fly' | 'railway') {
  const tool = platform === 'fly' ? 'flyctl' : 'railway'
  return defineCommand({
    meta: {
      name: platform,
      description: `Write ${platform === 'fly' ? 'fly.toml' : 'railway.json'} and deploy with ${tool}`,
    },
    args: {
      dryRun: {
        type: 'boolean',
        alias: 'dry-run',
        description: 'Write the recipe and print the steps; run nothing',
        default: false,
      },
    },
    async run({ args }) {
      const { config, projectRoot } = await loadProject()
      const publicUrl = process.env['NYMBAL_PUBLIC_URL']
      if (behindCloudflare(config)) {
        const problem = cloudflarePublicUrlProblem(publicUrl)
        if (problem !== null) {
          process.stderr.write(`${pc.red(problem)}\n`)
          process.exit(1)
        }
      }
      if (!args.dryRun && !onPath(tool)) {
        process.stderr.write(
          `${pc.red(`${tool} is not on PATH.`)} Install it and log in, or run with --dry-run to see the steps.\n`,
        )
        process.exit(1)
      }
      const project: DeployProject = {
        name: appName(projectRoot),
        root: projectRoot,
        config,
        ...(publicUrl !== undefined && { publicUrl }),
      }
      const recipe = platform === 'fly' ? flyRecipe(project) : railwayRecipe(project)
      const content = 'toml' in recipe ? recipe.toml : recipe.json
      if (!existsSync(join(projectRoot, 'Dockerfile'))) {
        // eslint-disable-next-line no-console
        console.log(pc.yellow('No Dockerfile yet: `nymbal build --image` writes one.'))
      }
      writeFileSync(recipe.file, content)
      // eslint-disable-next-line no-console
      console.log(`✓ wrote ${recipe.file}`)
      if (args.dryRun) {
        // eslint-disable-next-line no-console
        console.log(`\nThe steps, with ${tool}:\n${recipe.steps.map((s) => `  ${s}`).join('\n')}`)
        return
      }
      refuseMissingFromEnv(recipe.steps)
      const whoami = spawnSync(tool, platform === 'fly' ? ['auth', 'whoami'] : ['whoami'], {
        stdio: 'ignore',
      })
      if (whoami.status !== 0) {
        process.stderr.write(
          `${pc.red(`${tool} is not logged in.`)} Run \`${tool === 'flyctl' ? 'flyctl auth login' : 'railway login'}\` first.\n`,
        )
        process.exit(1)
      }
      runSteps(recipe.steps, tool)
    },
  })
}

export const deployCommand = defineCommand({
  meta: {
    name: 'deploy',
    description:
      'Deploy the store to Fly or Railway, or write a web server config for your own server',
  },
  subCommands: {
    fly: platformCommand('fly'),
    railway: platformCommand('railway'),
    nginx: webServerCommand('nginx'),
    apache: webServerCommand('apache'),
    caddy: webServerCommand('caddy'),
  },
})
