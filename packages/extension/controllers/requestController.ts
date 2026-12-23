import type { RequestIdParams } from "@browserbasehq/stagehand-protocol/types";
import type { HandlerContext } from "../rpcRouter.js";
import type { StagehandRuntime } from "../runtime.js";

export function createRequestController(runtime: StagehandRuntime) {
  async function postData(params: RequestIdParams, { logger }: HandlerContext) {
    logger.debug("request.post_data", {});
    return runtime.requestPostData(params);
  }

  return {
    postData,
  };
}
