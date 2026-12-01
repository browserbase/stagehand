import type Browserbase from "@browserbasehq/sdk";
import { expectTypeOf } from "vitest";

// Fails once @browserbasehq/sdk types `stagehand`; then drop the Omit<..., "stagehand"> shims.
expectTypeOf<"stagehand">().not.toExtend<keyof Browserbase.SessionCreateParams>();
