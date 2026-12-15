---
"@browserbasehq/stagehand-extension": patch
"@browserbasehq/stagehand": patch
"@browserbasehq/stagehand-python": patch
---

Fix `page.url()` reporting a tab's old URL when the tab navigated after it attached but before its page registered.
