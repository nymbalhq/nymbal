---
'@nymbalhq/search-algolia': patch
'@nymbalhq/platform': patch
'@nymbalhq/types': patch
'@nymbalhq/admin': patch
---

A store whose Algolia application ID or API key Algolia refuses (401 or 403), or whose key holds a line break, now starts with search off instead of failing to start; the log, `nymbal doctor` and the admin's Settings page say why. A slot that is off for a missing or refused key says so at the top of its section on Settings.
