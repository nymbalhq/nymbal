---
'@nymbalhq/platform': patch
'nymbal': patch
---

`sanitize-html` is 2.18.2, which closes a script-link bypass in its SVG handling (product descriptions were not affected: they never allow SVG), and the CLI asks for `semver` 7.8.6 or later.
