---
'create-nymbal-app': patch
---

Signing in or out loads the next page in full: on Next.js the cart badge follows the session, and on both templates Back no longer shows the signed-in page or the filled sign-in form.
An existing Next.js store takes `components/client/AuthGuard.tsx`, and `layout.tsx` and `login/LoginView.tsx` under `app/(shopper)/account/`.
An existing Astro store takes `src/scripts/signed-in-redirect.ts`, `src/layouts/AccountLayout.astro` and `src/pages/account/profile.astro`.
