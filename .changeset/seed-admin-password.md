---
'@nymbalhq/platform': patch
'nymbal': patch
---

In production, or with a public `NYMBAL_PUBLIC_URL`, `nymbal seed` needs `NYMBAL_ADMIN_PASSWORD` set to a password of your own: without one it writes nothing and exits 1. `nymbal deploy fly` and `railway` set it and `NYMBAL_ADMIN_EMAIL` from `.env`, and the seed no longer prints a password you set.
If you seeded a live store without that variable, sign in as its admin and change the password at `/account/profile` on
the storefront; a storefront made before 1.9.0 first adds `<nymbal-change-password-form>` to that page.
