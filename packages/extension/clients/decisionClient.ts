import {
  createDecisionChooseResultSchema,
  DecisionChooseParamsSchema,
} from "@browserbasehq/stagehand-protocol/schemas";
import type {
  DecisionChooseParams,
  DecisionChooseResult,
} from "@browserbasehq/stagehand-protocol/types";

export type ClientDecisionRequest = (params: DecisionChooseParams) => Promise<DecisionChooseResult>;

export class DecisionModelNotConfiguredError extends Error {
  constructor() {
    super("A decision model was not configured during Stagehand initialization");
    this.name = "DecisionModelNotConfiguredError";
  }
}

export async function chooseWithClientDecision(
  request: ClientDecisionRequest,
  input: DecisionChooseParams,
): Promise<DecisionChooseResult> {
  const params = DecisionChooseParamsSchema.parse(input);
  const resultSchema = createDecisionChooseResultSchema(params);
  return resultSchema.parse(await request(params));
}
