# @nymbalhq/email-mailgun

## 1.6.2

### Patch Changes

- 4870b86: Published again from a protected environment. No change in behaviour.
- Updated dependencies [4870b86]
  - @nymbalhq/email-smtp@1.6.1

## 1.6.1

### Patch Changes

- 7e965d7: A recipient's server refusing the sender (SMTP status 5.7.x, such as a blocklisted sending IP) is now a soft bounce, so it no longer suppresses the address.

## 1.6.0

### Minor Changes

- bb965f3: Breaking: the email adapters now need nodemailer 10.1.4 or later, the first release with every published security fix; on nodemailer 6 to 9, upgrade it with the adapter.

### Patch Changes

- 853d563: Every package has a README on npm. `nymbal mcp` now passes on the name and version of the MCP host that connected, so proposals, carts and orders record that agent rather than a generic client.
  `create-nymbal-app` ends by naming where to report a problem.
- Updated dependencies [bb965f3]
- Updated dependencies [853d563]
  - @nymbalhq/email-smtp@1.6.0

## 1.5.0

### Minor Changes

- 95dad2e: New `mailgun` email provider (`@nymbalhq/email-mailgun`): it sends over Mailgun's SMTP relay, and its bounce and
  complaint webhooks stop alert mail to bad addresses. Set Mailgun's webhook URL to `/api/webhooks/mailgun`.

### Patch Changes

- f05e635: Any provider name loads `@nymbalhq/<slot>-<provider>`, or the package its block names with `package:` (`security`
  too), so a third-party adapter needs no Nymbal release; a mistyped provider gets "did you mean", not an install line.
  Breaking: write `documentStore: { provider: 'redis' }` for `documentStore: 'redis'`, and the same for `eventBus` and
  `media`.
  Breaking: `@nymbalhq/config` `KNOWN_INFRASTRUCTURE` is now `ADAPTER_CATALOGUE` and `COMMAND_STORES`; `@nymbalhq/platform`
  `PROVIDER_PACKAGES` and `importProviderPackage` are now `resolveChoice` and `importAdapterModule`; error code
  `config.security_adapter_unknown` is now `adapter.provider_unknown`.
- d2513b9: Adapters now version on their own and peer `@nymbalhq/types`; install an adapter by name, with no version to match.
- Updated dependencies [6c85536]
- Updated dependencies [f05e635]
- Updated dependencies [d2513b9]
  - @nymbalhq/email-smtp@1.5.0
