---
'@nymbalhq/web-components': patch
'@nymbalhq/platform': patch
'create-nymbal-app': patch
---

Pressing Enter in a storefront form before its script has loaded no longer puts what was typed in the address, in Chrome 37, Firefox 98, Safari 15.4 and later; the form waits with the value kept. The templates' newsletter forms do the same: an existing store takes `src/components/NewsletterSignup.astro` (Astro) or `components/client/NewsletterSignup.tsx` (Next.js).
Changing a password no longer confirms an unconfirmed email address; only a confirmation or reset link does.
Category and product cards wrap a long unbroken name instead of widening the page.
