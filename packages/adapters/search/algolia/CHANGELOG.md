# @nymbalhq/search-algolia

## 1.5.3

### Patch Changes

- 6715b30: A store whose Algolia application ID or API key Algolia refuses (401 or 403), or whose key holds a line break, now starts with search off instead of failing to start; the log, `nymbal doctor` and the admin's Settings page say why. A slot that is off for a missing or refused key says so at the top of its section on Settings.
- 4870b86: Published again from a protected environment. No change in behaviour.

## 1.5.2

### Patch Changes

- b2240f1: An Algolia application ID (`appId`, `ALGOLIA_APP_ID` or the admin's Settings) that is not only letters and digits is refused: search is reported down with the reason and no request is made. Before, such a value could send the API key to another host. A store with a key and no ID now starts too, with search down, so the ID can be saved in Settings.

## 1.5.1

### Patch Changes

- 853d563: Every package has a README on npm. `nymbal mcp` now passes on the name and version of the MCP host that connected, so proposals, carts and orders record that agent rather than a generic client.
  `create-nymbal-app` ends by naming where to report a problem.

## 1.5.0

### Minor Changes

- bb453b8: New `algolia` search provider (`@nymbalhq/search-algolia`, `nymbal add algolia`), matching as native search does. Fill
  it once with `nymbal replay --to search`. A restart no longer rebuilds a search index that lives in a package.
