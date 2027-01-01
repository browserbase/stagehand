---
"@browserbasehq/stagehand": patch
"@browserbasehq/stagehand-python": patch
"@browserbasehq/stagehand-extension": patch
---

Fix `stagehand.close()` waiting for a model that does not answer, and stop `act()` from acting on an answer that arrives after `close()`
