// @vitest-environment jsdom
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { submitOnce } from '../src/lib/submit-once'

// AC-1: `submitOnce(form, handler)`. For any number and kind of extra submits while one call is in flight, the handler
// runs once and the submit button is disabled (`requestSubmit()` still fires `submit` while it is disabled). A
// rejection, a synchronous throw or a resolve without 'leaving' unlocks the form: the next submit runs the handler
// again and the button is enabled. A resolve of 'leaving' keeps it locked.

type Extra = 'click' | 'requestSubmit' | 'requestSubmitWithButton'
type Settle = 'resolve' | 'reject' | 'throw' | 'leaving'

interface Deferred {
  promise: Promise<void | 'leaving'>
  resolve(value: void | 'leaving'): void
  reject(reason: unknown): void
}

function deferred(): Deferred {
  let resolve!: Deferred['resolve']
  let reject!: Deferred['reject']
  const promise = new Promise<void | 'leaving'>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function mountForm() {
  document.body.innerHTML = `
    <form id="guarded-form">
      <input name="note" value="hello" />
      <button type="submit" data-testid="guarded-submit">Save</button>
    </form>
  `
  const form = document.getElementById('guarded-form') as HTMLFormElement
  const button = form.querySelector('button') as HTMLButtonElement
  return { form, button }
}

function fire(kind: Extra, form: HTMLFormElement, button: HTMLButtonElement) {
  if (kind === 'click') button.click()
  else if (kind === 'requestSubmit') form.requestSubmit()
  else form.requestSubmit(button)
}

/** Every pending promise reaction runs before a macrotask does. */
const drainMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const extraArb = fc.constantFrom<Extra>('click', 'requestSubmit', 'requestSubmitWithButton')
const settleArb = fc.constantFrom<Settle>('resolve', 'reject', 'throw', 'leaving')

afterEach(() => {
  document.body.innerHTML = ''
})

describe('AC-1: submitOnce runs one handler call at a time and unlocks unless the handler leaves', () => {
  it('AC-1: any extra submits while in flight are ignored; the settle kind decides whether the next submit runs', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(extraArb, { minLength: 1, maxLength: 8 }),
        fc.array(extraArb, { minLength: 0, maxLength: 4 }),
        settleArb,
        extraArb,
        async (syncExtras, laterExtras, settle, next) => {
          const { form, button } = mountForm()
          const first = deferred()
          let calls = 0
          let disabledWhenRun: boolean | undefined
          submitOnce(form, () => {
            calls += 1
            if (calls > 1) return
            disabledWhenRun = button.disabled
            if (settle === 'throw') throw new Error('handler threw synchronously')
            return first.promise
          })

          // The first submit, then extras in the same task (before the handler has started) and, unless the handler
          // throws (it settles within microtasks), once it has started.
          button.click()
          for (const kind of syncExtras) fire(kind, form, button)
          if (settle !== 'throw') {
            await Promise.resolve()
            for (const kind of laterExtras) fire(kind, form, button)
          }

          // A throwing handler has settled before this read could see it in flight.
          const disabledLaterInFlight = settle === 'throw' || button.disabled

          if (settle === 'resolve') first.resolve(undefined)
          if (settle === 'reject') first.reject(new Error('handler rejected'))
          if (settle === 'leaving') first.resolve('leaving')
          await drainMicrotasks()

          const disabledAfterSettle = button.disabled
          const callsBeforeNext = calls
          // A leaving form must ignore a submit its disabled button cannot make, so `requestSubmit()` too.
          fire(next, form, button)
          if (settle === 'leaving') form.requestSubmit()
          await drainMicrotasks()
          const ranAgain = calls - callsBeforeNext

          const leaves = settle === 'leaving'
          // Every extra, made before or after the handler started, was ignored.
          expect(callsBeforeNext).toBe(1)
          expect(disabledWhenRun).toBe(true)
          expect(disabledLaterInFlight).toBe(true)
          expect(disabledAfterSettle).toBe(leaves)
          expect(ranAgain).toBe(leaves ? 0 : 1)
        },
      ),
      { numRuns: 120 },
    )
  })
})

// AC-3: a page the browser restores from its back/forward cache (Back after an alert's Confirm or Stop left it) is
// usable again. A `pageshow` whose `persisted` is true releases the lock a handler's 'leaving' left, and only that
// lock: the guard of a handler still in flight stands, and a button submitOnce did not lock is not touched. A first
// load's `pageshow` changes nothing.

/** What the browser raises on `window` when it shows a page: `persisted` is true for one restored from its cache. */
function pageshow(persisted: boolean): void {
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }))
}

describe('AC-3: submitOnce releases a leaving lock when the browser restores the page, and nothing else', () => {
  it('AC-3: property: after a leaving resolve, a restore enables the button and the next submit runs the handler once whatever arrives while it is in flight; a first load’s pageshow keeps the lock; a restore during a call changes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(extraArb, { minLength: 1, maxLength: 5 }),
        extraArb,
        fc.array(extraArb, { minLength: 1, maxLength: 5 }),
        async (whileFirstInFlight, next, whileNextInFlight) => {
          const { form, button } = mountForm()
          // A second form on the page whose button the page itself disabled; submitOnce never locked it.
          form.insertAdjacentHTML(
            'afterend',
            '<form id="untouched-form"><button type="submit" disabled>Send</button></form>',
          )
          const untouched = document.getElementById('untouched-form') as HTMLFormElement
          const untouchedButton = untouched.querySelector('button') as HTMLButtonElement
          submitOnce(untouched, () => undefined)

          const answers: Deferred[] = []
          submitOnce(form, () => {
            const answer = deferred()
            answers.push(answer)
            return answer.promise
          })

          // A restore while the first call is in flight: its guard stands.
          button.click()
          await drainMicrotasks()
          pageshow(true)
          expect(button.disabled, 'disabled while the first call is in flight').toBe(true)
          for (const kind of whileFirstInFlight) fire(kind, form, button)
          await drainMicrotasks()
          expect(answers, 'handler runs while the first is in flight').toHaveLength(1)

          // The handler leaves: the form stays locked.
          answers[0]!.resolve('leaving')
          await drainMicrotasks()
          expect(button.disabled).toBe(true)

          // A first load's pageshow keeps the lock.
          pageshow(false)
          form.requestSubmit()
          await drainMicrotasks()
          expect(button.disabled, 'locked after a pageshow that is no restore').toBe(true)
          expect(answers, 'handler runs while locked').toHaveLength(1)

          // Back restores the page: the next submit runs the handler once, however many follow while it runs.
          pageshow(true)
          expect(button.disabled, 'enabled once the page is restored').toBe(false)
          expect(untouchedButton.disabled, 'a button submitOnce did not lock').toBe(true)
          fire(next, form, button)
          for (const kind of whileNextInFlight) fire(kind, form, button)
          await drainMicrotasks()
          pageshow(true)
          for (const kind of whileNextInFlight) fire(kind, form, button)
          await drainMicrotasks()
          expect(answers, 'handler runs after the restore').toHaveLength(2)
          expect(button.disabled, 'disabled while the next call is in flight').toBe(true)

          answers[1]!.resolve(undefined)
          await drainMicrotasks()
          expect(button.disabled, 'released by a resolve without leaving').toBe(false)
        },
      ),
      { numRuns: 60 },
    )
  })
})

// The order page's two forms, wired by its script: the expired key's email prompt and "send me my order link". The
// script runs against the page's own ids and names, with the client's two calls held open.

const api = vi.hoisted(() => ({
  get: (..._args: unknown[]): Promise<unknown> => Promise.resolve(),
  requestLink: (..._args: unknown[]): Promise<unknown> => Promise.resolve(),
}))
vi.mock('../src/lib/client', () => ({
  client: {
    orders: {
      get: (...args: unknown[]) => api.get(...args),
      requestLink: (...args: unknown[]) => api.requestLink(...args),
    },
  },
}))

const ORDER = {
  orderNumber: 'NYM-1001',
  status: 'confirmed',
  lineItems: [],
  timeline: [],
  subtotalMinor: 1200,
  totalMinor: 1200,
  currency: 'GBP',
  shippingAddress: {
    addressLine1: '1 Row',
    city: 'Leeds',
    region: 'WY',
    postalCode: 'LS1',
    country: 'GB',
  },
}

/** The expired page's three views, as the page renders them, and its script run on them. */
async function mountOrderPage(): Promise<void> {
  history.replaceState(null, '', '/order/NYM-1001?key=k-1')
  document.body.innerHTML = `
    <div id="order-email-prompt">
      <form id="order-email-form" data-order-number="NYM-1001">
        <input name="email" /><button type="submit">Open order</button>
      </form>
    </div>
    <div id="order-opened" hidden><p data-order-field="subtitle"></p></div>
    <div id="order-not-found" hidden>
      <form id="order-link-form">
        <input name="orderNumber" /><input name="email" />
        <button type="submit">Send me my order link</button>
      </form>
      <p data-testid="order-link-sent" hidden></p>
    </div>
  `
  vi.resetModules()
  await import('../src/scripts/order-access')
}

describe('AC-9: each form of the order page sends once', () => {
  // Kills: a form of the page not wired through submitOnce, so a double click reads the order, or mails its link,
  // twice.
  it('AC-9: property: k = 2-6 submits of the email prompt, and of the link form, while the first call is held send one call each carrying what was typed, and the page then shows the order, and the sent note', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(extraArb, { minLength: 1, maxLength: 5 }),
        fc.stringMatching(/^[a-z]{1,8}$/),
        async (extras, user) => {
          const email = `${user}@e2e.test`
          await mountOrderPage()
          const sent: unknown[][] = []
          const answers: Deferred[] = []
          const hold =
            (name: string, answer?: unknown) =>
            (...args: unknown[]) => {
              sent.push([name, ...args])
              const held = deferred()
              answers.push(held)
              return held.promise.then(() => answer)
            }
          api.get = hold('get', ORDER)
          api.requestLink = hold('requestLink')

          for (const id of ['order-email-form', 'order-link-form']) {
            const form = document.getElementById(id) as HTMLFormElement
            const button = form.querySelector('button') as HTMLButtonElement
            for (const input of form.querySelectorAll('input')) {
              input.value = input.name === 'email' ? email : ORDER.orderNumber
            }
            button.click()
            for (const kind of extras) {
              fire(kind, form, button)
              await drainMicrotasks()
            }
            for (const held of answers.splice(0)) held.resolve(undefined)
            await drainMicrotasks()
          }

          expect(sent, `${extras.length + 1} submits of each`).toEqual([
            ['get', ORDER.orderNumber, { key: 'k-1', email }],
            ['requestLink', { orderNumber: ORDER.orderNumber, email }],
          ])
          const hidden = (selector: string) => document.querySelector<HTMLElement>(selector)!.hidden
          expect({
            opened: !hidden('#order-opened'),
            number: document.querySelector('[data-testid="order-number"]')?.textContent,
            linkSent: !hidden('[data-testid="order-link-sent"]'),
          }).toEqual({ opened: true, number: ORDER.orderNumber, linkSent: true })
        },
      ),
      { numRuns: 20 },
    )
  })
})
