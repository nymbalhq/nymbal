import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { routeSchemas } from '@nymbalhq/platform'
import type { WcProduct, WcVariation } from '../../src/woocommerce/client.js'
import { mapProduct, productWarnings } from '../../src/woocommerce/mappers/product.js'
import { storeContext, wcProduct, wcVariable, wcVariation } from './support/wc.js'

// A WooCommerce tax class becomes the product's tax code, so the store's rates (or its tax provider) can tax it as
// WooCommerce did. A variation carries a code of its own only when its class is not its product's; with none it is
// taxed at its product's code. A code must be one the admin's product form can save back: the form resends the whole
// product on Save, through the same route schema.

type Codes = { product: string | null; variants: Array<string | null> }

function codesOf(wc: WcProduct, variations: WcVariation[] = []): Codes {
  const mapped = mapProduct(wc, variations, [], [], '', storeContext())
  return {
    product: mapped.taxCode ?? null,
    variants: (mapped.variants ?? []).map((v) => v.taxCode ?? null),
  }
}

const AT_LIMIT = 'b'.repeat(64)
const TOO_LONG = 'a'.repeat(65)

describe('a tax class becomes a tax code', () => {
  it('AC-5: a simple product of class "" has no code; reduced-rate, zero-rate and a custom slug are its code, trimmed; a slug of 64 characters is kept and one of 65 is not; its variant carries no code of its own', () => {
    const table: Array<[string, string | null]> = [
      ['', null],
      ['reduced-rate', 'reduced-rate'],
      ['zero-rate', 'zero-rate'],
      ['books-and-papers', 'books-and-papers'],
      ['  zero-rate  ', 'zero-rate'],
      ['   ', null],
      [AT_LIMIT, AT_LIMIT],
      [TOO_LONG, null],
    ]

    expect(
      table.map(([taxClass]) => [taxClass, codesOf(wcProduct({ tax_class: taxClass }))]),
    ).toEqual(table.map(([taxClass, code]) => [taxClass, { product: code, variants: [null] }]))
  })

  it("AC-5: property: every code an imported product or variant carries is one the admin's product route accepts unchanged, and a product's class that trims to 1 to 64 characters is its code", () => {
    const update = routeSchemas['PATCH /api/admin/products/:id']!.body!
    const taxClass = fc.string({
      unit: fc.constantFrom('a', 'z', '0', '-', '_', ' ', '\t', 'é', '税'),
      maxLength: 80,
    })
    fc.assert(
      fc.property(taxClass, taxClass, (productClass, variationClass) => {
        const variations = [
          wcVariation({ id: 11, sku: 'V-OWN', tax_class: variationClass }),
          wcVariation({ id: 12, sku: 'V-SAME', tax_class: productClass }),
        ]
        const codes = codesOf(wcVariable(variations, { tax_class: productClass }), variations)
        const carried = [codes.product, ...codes.variants].filter((c) => c !== null)
        const trimmed = productClass.trim()

        expect({
          saved: carried.map((code) => update.safeParse({ taxCode: code }).data),
          product: codes.product,
        }).toEqual({
          saved: carried.map((code) => ({ taxCode: code })),
          product: trimmed.length >= 1 && trimmed.length <= 64 ? trimmed : null,
        })
      }),
      { numRuns: 300 },
    )
  })

  it('AC-6: under a variable product of class reduced-rate, a variation at reduced-rate (the class it inherits) has no code of its own, one at zero-rate has zero-rate, and one at "" (the standard rate) has none', () => {
    const variations = [
      wcVariation({ id: 11, sku: 'V-RED', tax_class: 'reduced-rate' }),
      wcVariation({ id: 12, sku: 'V-ZERO', tax_class: 'zero-rate' }),
      wcVariation({ id: 13, sku: 'V-STD', tax_class: '' }),
    ]

    expect(codesOf(wcVariable(variations, { tax_class: 'reduced-rate' }), variations)).toEqual({
      product: 'reduced-rate',
      variants: [null, 'zero-rate', null],
    })
  })

  it('AC-7: a product of tax status none or shipping has the code not-taxable whatever its class, a taxable one follows its class, and a variation with a class of its own under a none product keeps its own code', () => {
    const simple: Array<[string, string, string | null]> = [
      ['none', '', 'not-taxable'],
      ['none', 'reduced-rate', 'not-taxable'],
      ['shipping', '', 'not-taxable'],
      ['shipping', 'zero-rate', 'not-taxable'],
      ['taxable', 'reduced-rate', 'reduced-rate'],
      ['taxable', '', null],
    ]
    const variations = [
      wcVariation({ id: 21, sku: 'N-OWN', tax_status: 'none', tax_class: 'zero-rate' }),
      wcVariation({ id: 22, sku: 'N-INHERITS', tax_status: 'none', tax_class: '' }),
    ]

    expect({
      simple: simple.map(([status, taxClass]) => [
        status,
        taxClass,
        codesOf(wcProduct({ tax_status: status, tax_class: taxClass })).product,
      ]),
      variable: codesOf(wcVariable(variations, { tax_status: 'none', tax_class: '' }), variations),
    }).toEqual({
      simple,
      variable: { product: 'not-taxable', variants: ['zero-rate', null] },
    })
  })
})

describe('what a tax class could not carry over, in the words the report prints', () => {
  const warningsOf = (wc: WcProduct, variations: WcVariation[] = []) =>
    productWarnings(wc, variations, storeContext())
  /** A variable product of `productClass` over one variation of `variationClass`: its codes and its warnings. */
  const variable = (
    productClass: string,
    variationClass: string,
    over: Partial<WcProduct> = {},
  ) => {
    const variations = [wcVariation({ id: 13, sku: 'V-13', tax_class: variationClass })]
    const wc = wcVariable(variations, { tax_class: productClass, ...over })
    return { codes: codesOf(wc, variations), warnings: warningsOf(wc, variations) }
  }
  const longProduct = (taxClass: string) =>
    `tax class "${taxClass}" is over 64 characters: imported with no tax code`

  it('AC-5: a product class of 65 characters gives one warning naming the class; under tax status none the same class gives none, nor does a class of 64 characters inside spaces', () => {
    expect({
      taxable: warningsOf(wcProduct({ tax_class: TOO_LONG })),
      none: warningsOf(wcProduct({ tax_status: 'none', tax_class: TOO_LONG })),
      padded: warningsOf(wcProduct({ tax_class: `  ${AT_LIMIT} ` })),
    }).toEqual({ taxable: [longProduct(TOO_LONG)], none: [], padded: [] })
  })

  it('AC-6: a variation class of 65 characters under a reduced-rate product is named with its SKU and imports with no code of its own', () => {
    expect(variable('reduced-rate', TOO_LONG)).toEqual({
      codes: { product: 'reduced-rate', variants: [null] },
      warnings: [
        `variation 13 (SKU V-13): tax class "${TOO_LONG}" is over 64 characters: imported taxed as its product`,
      ],
    })
  })

  it('AC-6: a variation at "" (or blank) under a reduced-rate product is named with its SKU as taxed at the product code; under a "" product, a none product of a class or a product whose class is too long to be a code, nothing is said of it', () => {
    const standard = (code: string) =>
      `variation 13 (SKU V-13): at the standard rate, which a variant cannot say under its product's tax code ${code}: imported taxed as ${code}`

    expect({
      reduced: variable('reduced-rate', '').warnings,
      blank: variable('reduced-rate', '  ').warnings,
      plain: variable('', '').warnings,
      none: variable('reduced-rate', '', { tax_status: 'none' }).warnings,
      long: variable(TOO_LONG, '').warnings,
    }).toEqual({
      reduced: [standard('reduced-rate')],
      blank: [standard('reduced-rate')],
      plain: [],
      none: [],
      long: [longProduct(TOO_LONG)],
    })
  })

  it("AC-6: a variation whose class is its product's but for surrounding whitespace, on either side, has no code of its own and nothing is said of it", () => {
    expect({
      variationPadded: variable('reduced-rate', '  reduced-rate '),
      productPadded: variable(' reduced-rate  ', 'reduced-rate'),
      longVariationPadded: variable(TOO_LONG, ` ${TOO_LONG}`),
      longProductPadded: variable(` ${TOO_LONG} `, TOO_LONG),
    }).toEqual({
      variationPadded: { codes: { product: 'reduced-rate', variants: [null] }, warnings: [] },
      productPadded: { codes: { product: 'reduced-rate', variants: [null] }, warnings: [] },
      longVariationPadded: {
        codes: { product: null, variants: [null] },
        warnings: [longProduct(TOO_LONG)],
      },
      longProductPadded: {
        codes: { product: null, variants: [null] },
        warnings: [longProduct(` ${TOO_LONG} `)],
      },
    })
  })
})
