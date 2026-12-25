---
'@nymbalhq/search-algolia': patch
---

An Algolia application ID (`appId`, `ALGOLIA_APP_ID` or the admin's Settings) that is not only letters and digits is refused: search is reported down with the reason and no request is made. Before, such a value could send the API key to another host. A store with a key and no ID now starts too, with search down, so the ID can be saved in Settings.
