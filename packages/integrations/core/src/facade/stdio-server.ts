#!/usr/bin/env node

import { facadeSurfaceFromArgs } from "./contract.js";
import { serveFacadeStdio } from "./mcp-server.js";
import { screenshotBase64BudgetFromArgs } from "./screenshot-transport.js";

const args = process.argv.slice(2);
await serveFacadeStdio({
  surface: facadeSurfaceFromArgs(args),
  screenshotBase64Budget: screenshotBase64BudgetFromArgs(args),
});
