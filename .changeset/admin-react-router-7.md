---
'@nymbalhq/admin': patch
---

The admin bundles `react-router` 7.18.8 in place of `react-router-dom` 6, which closes four advisories; one let a crafted link freeze the admin tab that opened it. A page that crashes now says so and offers a reload; nothing else looks or works differently.
