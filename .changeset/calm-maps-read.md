---
"@browserbasehq/stagehand-python": patch
---

Fix `Page.add_init_script()` and `BrowserContext.add_init_script()` reading JavaScript files with the system encoding. UTF-8 scripts preserve non-ASCII text on systems with a different default encoding.
