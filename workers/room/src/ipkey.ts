// The source of a request, for every per address limit (hardening 3.4 F2 and F7). Pure.

/**
 * The key all limits count by: an IPv4 address as is; an IPv6 address reduced to its /64 prefix,
 * so rotating addresses inside one network gives no fresh keys; an IPv4 mapped IPv6 address as
 * its IPv4 address. Anything that is not an IP address (the local fallback) is used unchanged.
 */
export function ipKey(ip: string): string {
  // Cloudflare's cf-connecting-ip gives plain IPv4 or IPv6. Rarer forms (NAT64 with an embedded
  // dotted quad, zone ids, hex mapped IPv4) fall back to the whole address: stricter, not looser.
  const addr = ip.trim().toLowerCase()
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(addr)
  if (mapped) return mapped[1]!
  if (!addr.includes(':')) return addr
  const groups = expandIpv6(addr)
  if (!groups) return addr
  return `${groups.slice(0, 4).join(':')}::/64`
}

/** The eight groups of an IPv6 address without leading zeros, or null if it is not one. */
function expandIpv6(addr: string): string[] | null {
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null
  return groups.map((g) => g.replace(/^0+(?=.)/, ''))
}

/**
 * The key the Durable Object counts pending sockets by: an HMAC with the log salt, first 12 hex
 * characters, so the room never holds an address and the value cannot be reversed by hashing
 * every IPv4 address.
 */
export async function hashSourceKey(key: string, salt: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(salt),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const digest = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(key))
  return [...new Uint8Array(digest)]
    .slice(0, 6)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * The address a request comes from. Locally every client shares one address, so tests may name a
 * source with `x-test-source`; outside local that header is ignored.
 */
export function requestSource(
  connectingIp: string | undefined,
  testSource: string | undefined,
  local: boolean,
): string {
  if (local && testSource) return `test:${testSource.slice(0, 64)}`
  return ipKey(connectingIp ?? 'local')
}
