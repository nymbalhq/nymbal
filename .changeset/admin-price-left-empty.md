---
'@nymbalhq/admin': patch
---

On the admin's product page, a price left empty or unreadable (`1,200.00`) keeps the previous price, where Save used to send a digit read during the typing. An unreadable weight does the same; an emptied weight still clears it.
