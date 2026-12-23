import { defineCommand } from 'citty'
import {
  createLogger,
  failureReason,
  openHeartbeatRecorder,
  resolveStorePayments,
  type DeliveryReport,
  type HeartbeatRecorder,
} from '@nymbalhq/platform'
import { ConfigError, errorText, type Address, type PaymentsAdapter } from '@nymbalhq/types'
import { loadProject } from '../utils/project.js'
import { runCardCheck, runStoreCheck, type HeartbeatResult } from '../heartbeat/index.js'
import { notificationFor } from '../heartbeat/notify.js'
import { timed } from '../heartbeat/result.js'

// One heartbeat run, as cron runs it: the store check, then the card check when both card ids are set. A line per
// check (stdout when ok, stderr when not); each result is recorded in the store's database and raised or resolved, so
// the merchant is told when a check starts failing and when it recovers. Exit 0 when every check is ok, 1 when one
// failed, 2 when the heartbeat is misconfigured or the store placed a real order for it. A misconfiguration found
// once the store can be checked is refused last, after the store's result has been told.

/** How long building the payments adapter may take: it reads the settings saved in the command store. */
const PAYMENTS_BUILD_MS = 10_000

/** Waits for the write, so an exit right after it never cuts the line off (a pipe on macOS is written asynchronously). */
function say(stream: NodeJS.WriteStream, line: string): Promise<void> {
  return new Promise((resolve) => stream.write(`${line}\n`, () => resolve()))
}

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ').trim()

async function report(result: HeartbeatResult): Promise<void> {
  if (result.status === 'ok') {
    await say(
      process.stdout,
      `heartbeat: ${result.check} ok: ${result.detail} (${result.durationMs} ms)`,
    )
  } else {
    await say(
      process.stderr,
      `heartbeat: ${result.check} FAILED ${result.status}: ${result.detail}`,
    )
  }
}

/** Misconfigured: one line per cause, then exit 2. */
async function misconfigured(...causes: string[]): Promise<never> {
  for (const cause of causes) await say(process.stderr, `heartbeat: ${oneLine(cause)}`)
  process.exit(2)
}

/** `work`, or a rejection once `ms` have passed. */
async function bounded<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

/** What a run tells: each check's result, recorded and raised or resolved, with a line for what did not arrive. */
function teller(recorder: HeartbeatRecorder) {
  let saidDirect = false
  const sayDirect = async () => {
    if (recorder.mode !== 'direct' || saidDirect) return
    saidDirect = true
    await say(process.stderr, `heartbeat: not recorded: ${oneLine(recorder.why ?? 'unknown')}`)
  }
  const undelivered = async (reports: ReadonlyArray<DeliveryReport | null>) => {
    for (const r of reports) {
      if (r === null || r.status === 'delivered') continue
      await say(
        process.stderr,
        `heartbeat: notification ${r.key} not delivered (${r.status}): ${oneLine(r.lastError ?? 'nobody took it')}`,
      )
    }
  }
  return {
    sayDirect,
    async tell(result: HeartbeatResult): Promise<void> {
      await recorder.recordRun(result)
      await sayDirect()
      const said = notificationFor(result)
      const told =
        'resolve' in said
          ? await recorder.notifier.resolve(said.key, said)
          : await recorder.notifier.raise(said)
      await sayDirect()
      await undelivered([told])
    },
    async retries(): Promise<void> {
      const reports = await recorder.notifier.deliverDue()
      await sayDirect()
      await undelivered(reports)
    },
  }
}

export const heartbeatCommand = defineCommand({
  meta: {
    name: 'heartbeat',
    description:
      'Check once that the store takes an order (placed and cancelled) and the saved card is charged and refunded',
  },
  async run() {
    const loaded = await loadProject().catch((err: unknown) => misconfigured(errorText(err)))
    const { config } = loaded
    if (!config.features.heartbeat) {
      return misconfigured(
        `features.heartbeat is off in ${loaded.path}: turn it on, and restart the store, to run the heartbeat`,
      )
    }
    // Every outcome is a heartbeat line; a log line from building an adapter would only repeat one.
    const silent = createLogger({ level: 'silent', pretty: false })
    const { store, card } = config.heartbeat
    const saved =
      card.customer !== undefined && card.paymentMethod !== undefined
        ? { customer: card.customer, paymentMethod: card.paymentMethod }
        : undefined
    let payments: PaymentsAdapter | undefined
    // Building the adapter reads the settings saved in the command store, which can be down while the store's API is
    // up: that fails this run's card check. A ConfigError (a key set nowhere, the wrong secrets key) and a provider
    // that cannot charge a saved card are misconfiguration: the card check does not run, and the run refuses last.
    let unbuilt: HeartbeatResult | undefined
    let cardRefusal: string | undefined
    if (saved !== undefined) {
      const finish = timed('card')
      try {
        payments = await bounded(
          PAYMENTS_BUILD_MS,
          resolveStorePayments(config, {
            ...(loaded.adapters !== undefined && { adapters: loaded.adapters }),
            env: process.env,
            logger: silent,
          }),
        )
      } catch (err) {
        if (err instanceof ConfigError) {
          cardRefusal = `the payments adapter for heartbeat.card is misconfigured: ${errorText(err)}`
        } else {
          unbuilt = finish('failed', `the payments adapter did not build: ${failureReason(err)}`)
        }
      }
      if (payments !== undefined && !payments.capabilities().includes('saved-card')) {
        cardRefusal = `heartbeat.card is set, but the payments provider ${payments.providerName} cannot charge a saved card`
        payments = undefined
      }
    }

    const storefrontUrl = config.heartbeat.storefrontUrl ?? config.store.url
    const storeCheck = await runStoreCheck({
      apiUrl: config.heartbeat.apiUrl ?? `http://127.0.0.1:${config.http.port}`,
      ...(storefrontUrl !== undefined && { storefrontUrl }),
      // The config's refinement requires both while features.heartbeat is on.
      email: store.email!,
      address: store.address! as Address,
      ...(store.sku !== undefined && { sku: store.sku }),
    })
    await report(storeCheck)

    const recorder = await openHeartbeatRecorder(config, {
      ...(loaded.adapters !== undefined && { adapters: loaded.adapters }),
      env: process.env,
      logger: silent,
      // `native` tells by its warning: on the run's stderr, the cron mail.
      notificationsLogger: createLogger({
        level: 'warn',
        pretty: false,
        destination: process.stderr,
      }),
    })
    const run = teller(recorder)
    await run.sayDirect()
    if (recorder.emailProblem !== undefined) {
      await say(
        process.stderr,
        `heartbeat: notification emails not sent: ${oneLine(recorder.emailProblem)}`,
      )
    }
    await run.tell(storeCheck)

    let cardCheck: HeartbeatResult | undefined
    if (saved !== undefined && cardRefusal === undefined) {
      cardCheck =
        payments === undefined
          ? unbuilt
          : await runCardCheck(payments, {
              ...saved,
              amountMinor: card.amountMinor,
              currency: config.store.currency,
            })
    }
    if (cardCheck !== undefined) {
      await report(cardCheck)
      await run.tell(cardCheck)
    }

    await run.retries()
    await recorder.close()

    const refusals = [
      ...(cardRefusal === undefined ? [] : [cardRefusal]),
      ...(recorder.misconfigured === undefined
        ? []
        : [`commerce.notifications is misconfigured: ${recorder.misconfigured}`]),
    ]
    if (refusals.length > 0) return misconfigured(...refusals)
    if (storeCheck.status === 'unrecognised') process.exit(2)
    process.exit(storeCheck.status === 'ok' && (cardCheck?.status ?? 'ok') === 'ok' ? 0 : 1)
  },
})
