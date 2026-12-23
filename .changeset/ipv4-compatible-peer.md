---
'@nymbalhq/config': patch
'@nymbalhq/http': patch
---

A peer with an IPv4-compatible IPv6 address (`::a.b.c.d`) is no longer trusted as the proxy `a.b.c.d`: its `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto` and client-address header are ignored. `compileTrust(list)` in `@nymbalhq/config` is the matcher the server uses. Breaking: `trustSuggestion` now returns `string | null`, `null` for such an address.
