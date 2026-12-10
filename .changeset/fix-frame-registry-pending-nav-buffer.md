---
"@browserbasehq/stagehand-extension": patch
---

Buffer out-of-order child `Page.frameNavigated` events in `FrameRegistry` (up to 128 entries) and replay them once the parent frame attaches or is seeded.
