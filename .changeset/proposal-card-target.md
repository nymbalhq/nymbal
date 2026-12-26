---
'@nymbalhq/platform': patch
'@nymbalhq/types': patch
'@nymbalhq/admin': patch
---

Every proposal view carries `action` and `target` (what it does and its record, read now), and the Inbox and Ask cards show them; `ProposalPreview.target` is removed, so read `ProposalView.target` instead. A proposal keeps only the arguments its tool takes and answers the others as `ignored`; a client's name is cut to 64 characters on one line.
