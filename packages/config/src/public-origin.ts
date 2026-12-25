/** Whether `value` is an http(s) origin on a host other than this machine: one shoppers and proxies reach. */
export function isPublicOrigin(value: string | undefined): boolean {
  if (value === undefined || value.trim() === '') return false
  try {
    const { protocol, hostname } = new URL(value.trim())
    if (protocol !== 'http:' && protocol !== 'https:') return false
    return !(
      hostname === 'localhost' ||
      hostname === '[::1]' ||
      /^127(\.\d{1,3}){3}$/.test(hostname)
    )
  } catch {
    return false
  }
}
