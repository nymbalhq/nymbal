/** A path of the admin or its API: urlPath`/products/${slug}`, each value one encoded segment, whatever it holds. */
export function urlPath(strings: TemplateStringsArray, ...values: string[]): string {
  return String.raw({ raw: strings }, ...values.map(encodeURIComponent))
}
