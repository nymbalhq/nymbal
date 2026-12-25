---
'@nymbalhq/admin': patch
---

The admin opens a product whose slug holds `%`, `/`, `?` or `#` (but not the text `%2F`), and a link opened while signed out, or a page whose session ended, comes back after sign-in. A session that ends also clears the assistant's conversation and the notifications.
