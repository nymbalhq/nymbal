import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createLogger } from '../../logger.js'
import { addSecret, scrubbingLogger } from '../../settings/secret-set.js'
import { createNativeEmailAdapter } from './native-email-adapter.js'

describe('the native mailer', () => {
  it('AC-5: a mail printed to the console shows its recipient and the links in its body, through the logger a store gives it', async () => {
    // A running store always knows one: the secret that signs its sessions.
    addSecret('a-session-secret-of-the-store')
    const lines: string[] = []
    const destination = { write: (line: string) => void lines.push(line) }
    const logger = scrubbingLogger(createLogger({ level: 'debug', destination }))
    const link = (path: string) =>
      `https://shop.test/alerts/${path}?token=${randomBytes(32).toString('base64url')}`
    const mail = {
      to: 'ann@shop.test',
      template: 'alert-confirm',
      vars: {
        storeName: 'Shop',
        productName: 'Mug',
        confirmUrl: link('confirm'),
        unsubscribeUrl: link('unsubscribe'),
      },
    }

    await createNativeEmailAdapter({ logger }).sendTransactional(mail)

    const printed = lines.map((line) => JSON.parse(line) as { to?: string; body?: string })
    expect(printed.flatMap(({ to }) => to ?? [])).toEqual([mail.to])
    const body = printed.map((line) => line.body ?? '').join('')
    expect(body).toContain(mail.vars.confirmUrl)
    expect(body).toContain(mail.vars.unsubscribeUrl)
  })
})
