---
"@browserbasehq/stagehand": patch
---

Fix the bundled extension archive being omitted from serverless deployments traced by `@vercel/nft`, which caused `ENOENT` on browser launch
