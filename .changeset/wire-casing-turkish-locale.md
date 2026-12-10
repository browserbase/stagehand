---
"@browserbasehq/stagehand-protocol": patch
"@browserbasehq/stagehand-extension": patch
"@browserbasehq/stagehand": patch
"@browserbasehq/stagehand-python": patch
---

Fix `Stagehand.create()` failing when the browser locale is Turkish or Azerbaijani, which sent `page_ıd` instead of `page_id`
