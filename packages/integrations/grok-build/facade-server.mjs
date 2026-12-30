import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

// Agent SDK passes its host environment to stdio connections.
const inherited = getDefaultEnvironment();
for (const key of Object.keys(process.env)) {
  if (!Object.hasOwn(inherited, key) && !/^(STAGEHAND_|BROWSERBASE_)/u.test(key)) {
    delete process.env[key];
  }
}

await import("@browserbasehq/stagehand-integrations/facade/stdio-server");
