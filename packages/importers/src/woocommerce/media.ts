import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import type { MediaStorage } from '@nymbalhq/types'
import { imageSources } from './refs.js'

const TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 3
const SUPPORTED_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

export interface DownloadedMedia {
  url: string
  altText: string
}

/** Which image URLs the import may request. */
export interface ImagePolicy {
  /** Every address `host` resolves to; the system resolver's by default. */
  lookup?: (host: string) => Promise<string[]>
  /** The WooCommerce store's own host name, requested whatever its address (a store on the local network). */
  allowHost?: string
}

async function systemLookup(host: string): Promise<string[]> {
  return (await dnsLookup(host, { all: true })).map((a) => a.address)
}

const NOT_PUBLIC = new BlockList()
for (const [base, prefix] of [
  ['0.0.0.0', 8], // unspecified, "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // protocol assignments
  ['192.168.0.0', 16],
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  // An IPv4 rule holds the IPv4-mapped form (::ffff:0:0/96) as well.
  NOT_PUBLIC.addSubnet(base, prefix, 'ipv4')
  // NAT64: where a network reaches IPv4 this way, a public host resolves to this form, so the IPv4 address decides.
  NOT_PUBLIC.addSubnet(`64:ff9b::${base}`, 96 + prefix, 'ipv6')
}
for (const [base, prefix] of [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0:0', 96], // IPv4-translated
  ['64:ff9b:1::', 48], // a network's own NAT64
  ['2001::', 32], // Teredo
  ['2002::', 16], // 6to4
  ['fc00::', 7], // unique-local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local
] as const) {
  NOT_PUBLIC.addSubnet(base, prefix, 'ipv6')
}

/**
 * Whether an address is on the public internet: in none of the ranges above, whether written as IPv4 or as the
 * IPv4-mapped or NAT64 form of it. Anything that is not an IP address is not public.
 */
export function isPublicAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '').split('%')[0]!
  const family = isIP(bare)
  return family !== 0 && !NOT_PUBLIC.check(bare, family === 4 ? 'ipv4' : 'ipv6')
}

/** Why the policy refuses `url`, or null when the import may request it: http(s), to the allowed host or one whose every address is public. */
async function refusal(url: URL, policy: ImagePolicy): Promise<string | null> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return 'only http and https images are fetched'
  const bare = (hostname: string) => hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const host = bare(url.hostname)
  if (policy.allowHost !== undefined && host === bare(policy.allowHost)) return null
  if (isIP(host) !== 0) return isPublicAddress(host) ? null : `${host} is not a public address`
  const addresses = await (policy.lookup ?? systemLookup)(host)
  if (addresses.length === 0) return `${host} has no address`
  const internal = addresses.find((a) => !isPublicAddress(a))
  return internal === undefined
    ? null
    : `${host} resolves to ${internal}, which is not a public address`
}

/** Why an image was not stored: the source's answer, or the policy's refusal. */
export interface ImageNotStored {
  reason: string
}

/**
 * An image URL as a message names it: scheme, host and path. A user name, password or signed query (an S3 signature)
 * stays out of the report, the state file and the journal.
 */
export function displayUrl(src: string): string {
  let url: URL | null = null
  try {
    url = new URL(src)
  } catch {
    // Not a URL: named as written, less anything that could carry a credential.
  }
  if (url !== null && url.host !== '') return `${url.protocol}//${url.host}${url.pathname}`
  return src.replace(/[?#][\s\S]*$/, '').replace(/^[^/]*@/, '')
}

/**
 * Why a lookup or fetch failed, for a merchant: the system error's code (ECONNREFUSED, ENOTFOUND), else its name. Never
 * its message, which can quote the URL whole.
 */
function fetchFailure(error: unknown): string {
  if (error instanceof Error && error.name === 'AbortError') {
    return `no answer within ${TIMEOUT_MS / 1000} s`
  }
  const code = (e: unknown): string | undefined => {
    const value: unknown = e instanceof Error ? (e as Error & { code?: unknown }).code : undefined
    return typeof value === 'string' ? value : undefined
  }
  const cause = error instanceof Error ? error.cause : undefined
  const detail =
    code(error) ??
    code(cause) ??
    (cause instanceof Error ? cause.name : error instanceof Error ? error.name : 'unknown error')
  return `could not be fetched (${detail})`
}

/**
 * The image at `src`, stored. A source the policy refuses (at any redirect hop, of at most three), that cannot be
 * fetched in time, answers non-2xx or is not typed as a supported image is not requested further or stored, and says
 * why; a `put` that rejects is the store's failure, so it is thrown for the caller to report.
 */
export async function downloadImage(
  src: string,
  altText: string,
  storage: MediaStorage,
  subdir: string,
  policy: ImagePolicy = {},
): Promise<DownloadedMedia | ImageNotStored> {
  let body: Uint8Array
  let contentType: string
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    let url: URL
    try {
      url = new URL(src)
    } catch {
      return { reason: 'not a URL' }
    }
    let res: Response
    for (let hop = 0; ; hop++) {
      const refused = await refusal(url, policy)
      if (refused !== null) {
        return {
          reason:
            hop === 0
              ? `refused: ${refused}`
              : `refused after a redirect to ${displayUrl(url.href)}: ${refused}`,
        }
      }
      res = await fetch(url, { signal: controller.signal, redirect: 'manual' })
      const location = res.headers.get('location')
      if (res.status < 300 || res.status >= 400 || location === null) break
      if (hop === MAX_REDIRECTS) return { reason: `more than ${MAX_REDIRECTS} redirects` }
      url = new URL(location, url)
    }
    if (!res.ok) return { reason: `HTTP ${res.status}` }
    contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (SUPPORTED_TYPES[contentType] === undefined) {
      return {
        reason:
          contentType === ''
            ? 'served with no content type'
            : `unsupported type ${contentType} (JPEG, PNG, WebP and GIF are imported)`,
      }
    }
    body = new Uint8Array(await res.arrayBuffer())
  } catch (error) {
    return { reason: fetchFailure(error) }
  } finally {
    clearTimeout(timer)
  }
  const ext = SUPPORTED_TYPES[contentType]!
  const hash = createHash('sha256').update(src).digest('hex').slice(0, 16)
  const key = `${subdir}/${hash}.${ext}`

  const { url } = await storage.put(key, body, contentType)
  return { url, altText: altText || '' }
}

/** A product's images that were not stored, each with its source and why. */
export interface ImageFailure {
  /** The source as `displayUrl` names it. */
  src: string
  reason: string
  /** The media storage refused it: the store's failure, not the source's. */
  byStorage: boolean
}

/** Each image stored, in order, and each one that was not. */
export async function downloadProductImages(
  images: Array<{ src: string; alt: string }>,
  productSlug: string,
  storage: MediaStorage,
  policy: ImagePolicy = {},
): Promise<{ stored: DownloadedMedia[]; failed: ImageFailure[] }> {
  const stored: DownloadedMedia[] = []
  const failed: ImageFailure[] = []
  for (const img of imageSources(images)) {
    try {
      const result = await downloadImage(
        img.src,
        img.alt,
        storage,
        `products/${productSlug}`,
        policy,
      )
      if ('reason' in result) {
        failed.push({ src: displayUrl(img.src), reason: result.reason, byStorage: false })
      } else stored.push(result)
    } catch (error) {
      failed.push({ src: displayUrl(img.src), reason: String(error), byStorage: true })
    }
  }
  return { stored, failed }
}
