import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serveKernel, type ServedKernel } from '../http.js'
import { address, type Kernel } from '../kernel.js'
import { adminClient, type AdminClient } from '../money.js'

// On one dialect: an imported order keeps whether its line prices held their tax, as the importer says, read back
// through the order service and the admin's order route. An order imported without saying is exclusive, as every order
// imported before was.

export function importedOrderInclusiveSuite(
  dialect: Kernel['dialect'],
  start: () => Promise<Kernel>,
  opts: { runs: number },
): void {
  describe(`an imported order keeps its inclusive prices (${dialect})`, () => {
    let k: Kernel
    let served: ServedKernel
    let admin: AdminClient

    beforeAll(async () => {
      k = await start()
      served = await serveKernel(k)
      admin = await adminClient(k, served.baseUrl)
    }, 60_000)

    afterAll(async () => {
      await served?.stop()
    })

    it('AC-3: property: an order imported with pricesIncludeTax true reads back true through the order service and GET /api/admin/orders/:orderNumber, and one imported with false or without the field reads back false', async () => {
      await fc.assert(
        fc.asyncProperty(fc.option(fc.boolean(), { nil: undefined }), async (flag) => {
          const orderId = uuidv7()
          const orderNumber = `WC-${randomUUID().slice(0, 8)}`
          // 12.00 with 2.00 of tax: inside the price when inclusive, on top of it when not.
          const totalMinor = flag === true ? 1_200 : 1_400
          await k.services.order.importOrder({
            orderId,
            orderNumber,
            status: 'delivered',
            createdAt: new Date('2025-06-01T10:00:00Z'),
            customerId: null,
            email: `imported-${randomUUID()}@inclusive.test`,
            billingAddress: address,
            shippingAddress: address,
            lineItems: [
              {
                variantId: 'unknown',
                productId: 'unknown',
                productName: 'Tea',
                variantName: 'Tea',
                sku: 'TEA-1',
                qty: 1,
                unitPriceMinor: 1_200,
                lineSubtotalMinor: 1_200,
                lineTaxMinor: 200,
                lineTotalMinor: 1_200,
                imageUrl: '',
              },
            ],
            subtotalMinor: 1_200,
            taxTotalMinor: 200,
            shippingTotalMinor: 0,
            discountTotalMinor: 0,
            totalMinor,
            currency: 'GBP',
            ...(flag !== undefined && { pricesIncludeTax: flag }),
          })

          const read = await k.services.order.getById(orderId)
          const res = await admin.call<{ pricesIncludeTax?: boolean; totalMinor: number }>(
            'GET',
            `/api/admin/orders/${orderNumber}`,
          )

          expect({
            service: read.pricesIncludeTax,
            status: res.status,
            admin: res.body.data?.pricesIncludeTax,
            total: res.body.data?.totalMinor,
          }).toEqual({
            service: flag ?? false,
            status: 200,
            admin: flag ?? false,
            total: totalMinor,
          })
        }),
        { numRuns: opts.runs, examples: [[true], [false], [undefined]] },
      )
    })
  })
}
