---
'@nymbalhq/types': minor
'@nymbalhq/platform': minor
'@nymbalhq/admin': minor
'create-nymbal-app': minor
---

Categories have an SEO title, an SEO description and a buying guide, edited in the admin's category dialog and used by the category page of both templates (`GET /api/categories/:slug`); run `nymbal migrate`, no replay needed, and upgrade the API before a storefront that uses it. Breaking for TypeScript: `Category` has three more required fields.
