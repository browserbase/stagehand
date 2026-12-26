---
"@browserbasehq/stagehand-extension": patch
---

Fix `FrameRegistry` to unlink reparented frames from their previous parent, guard against cycle-creating attachments, and preserve `lastSeen` and session ownership during root frame swaps.
