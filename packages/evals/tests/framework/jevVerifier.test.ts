import sharp from "sharp";
import type { Trajectory, TrajectoryStep } from "stagehand-v3";
import { describe, expect, it } from "vitest";

import { JevVerifier } from "../../framework/jevVerifier.js";

async function png(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: "#336699" },
  })
    .png()
    .toBuffer();
}

function step(index: number, screenshot?: Buffer): TrajectoryStep {
  return {
    actionName: "click",
    actionArgs: { selector: `#item-${index}` },
    reasoning: `step ${index}`,
    agentEvidence: { modalities: [{ type: "text", content: `clicked ${index}` }] },
    probeEvidence: { url: `https://example.com/${index}`, ...(screenshot && { screenshot }) },
    toolOutput: { ok: true, result: null },
  };
}

interface CapturedRequest {
  headers: Record<string, string>;
  body: {
    model: string;
    state: Record<string, unknown>;
    assets?: Record<string, { format: string; data_base64: string }>;
    questions: Record<string, { type: string; criteria: Record<string, string> }>;
  };
}

function fakeFetch(answers: Record<string, unknown>, captured: CapturedRequest[]): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    captured.push({
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
    });
    return new Response(JSON.stringify({ answers }), { status: 200 });
  }) as typeof fetch;
}

const rubric = {
  items: [
    { criterion: "search", description: "searches for the item", maxPoints: 2 },
    { criterion: "price", description: "reports the price", maxPoints: 2 },
    {
      criterion: "coupon",
      description: "applies the coupon",
      maxPoints: 1,
      condition: "a coupon is offered",
    },
  ],
};

describe("JevVerifier", () => {
  it("sends resized frames as referenced assets and maps answers onto the rubric", async () => {
    const wide = await png(2400, 1200);
    const fullPage = await png(1280, 9000);
    const tiny = await png(200, 150);
    const trajectory: Trajectory = {
      task: { id: "t1", instruction: "Find the price", precomputedRubric: rubric },
      steps: [step(0, wide), step(1), step(2, fullPage)],
      finalAnswer: "$19.99",
      finalObservation: { url: "https://example.com/final", screenshot: tiny },
      status: "complete",
      usage: { input_tokens: 0, output_tokens: 0 },
    };
    const captured: CapturedRequest[] = [];
    const verifier = new JevVerifier({
      apiKey: "test-key",
      model: "jev-latest",
      fetchImpl: fakeFetch(
        {
          criterion_0: { type: "choice", choice: "met", confidence: 0.9, probabilities: {} },
          criterion_1: { type: "choice", choice: "partial", confidence: 0.6, probabilities: {} },
          criterion_2: {
            type: "choice",
            choice: "not_applicable",
            confidence: 0.8,
            probabilities: {},
          },
          outcome: { type: "noul", noul: 0.7 },
          task_ambiguous: { type: "noul", noul: 0.1 },
          task_invalid: { type: "noul", noul: 0.05 },
          first_failure: { type: "choice", choice: "step_2", confidence: 0.55, probabilities: {} },
        },
        captured,
      ),
    });

    const result = await verifier.verify(trajectory);

    const [request] = captured;
    expect(request.headers["TypeSafe-Danger-Zone-Images"]).toBe("true");
    expect(request.body.model).toBe("jev-latest");
    const steps = request.body.state.steps as Array<{ frame?: string }>;
    const refs = [steps[0].frame, steps[2].frame, request.body.state.finalFrame as string];
    expect(steps[1].frame).toBeUndefined();
    expect(Object.keys(request.body.assets ?? {}).sort()).toEqual([...refs].sort());
    for (const ref of refs) {
      const asset = request.body.assets![ref!];
      expect(asset.format).toBe("jpg");
      const { width, height } = await sharp(Buffer.from(asset.data_base64, "base64")).metadata();
      for (const side of [width, height]) {
        expect(side).toBeGreaterThanOrEqual(280);
        expect(side).toBeLessThanOrEqual(1568);
      }
    }
    expect(Object.keys(request.body.questions.criterion_2.criteria)).toContain("not_applicable");
    expect(Object.keys(request.body.questions.criterion_0.criteria)).not.toContain(
      "not_applicable",
    );

    expect(result.outcomeSuccess).toBe(true);
    expect(result.processScore).toBe(3 / 4);
    expect(result.perCriterion?.map((c) => c.earnedPoints)).toEqual([2, 1, null]);
    expect(result.firstPointOfFailure?.stepIndex).toBe(2);
    expect(result.taskValidity).toMatchObject({ isAmbiguous: false, isInvalid: false });
  });

  it("gives full credit to insufficient evidence and flags it", async () => {
    const trajectory: Trajectory = {
      task: {
        id: "t2",
        instruction: "Find the price",
        precomputedRubric: { items: [rubric.items[0]] },
      },
      steps: [step(0)],
      status: "complete",
      usage: { input_tokens: 0, output_tokens: 0 },
    };
    const captured: CapturedRequest[] = [];
    const verifier = new JevVerifier({
      apiKey: "test-key",
      model: "jev-latest",
      fetchImpl: fakeFetch(
        {
          criterion_0: {
            type: "choice",
            choice: "insufficient_evidence",
            confidence: 0.7,
            probabilities: {},
          },
          outcome: { type: "noul", noul: 0.3 },
          task_ambiguous: { type: "noul", noul: 0.1 },
          task_invalid: { type: "noul", noul: 0.1 },
          first_failure: { type: "choice", choice: "none", confidence: 0.9, probabilities: {} },
        },
        captured,
      ),
    });

    const result = await verifier.verify(trajectory);

    expect(captured[0].headers["TypeSafe-Danger-Zone-Images"]).toBeUndefined();
    expect(captured[0].body.assets).toBeUndefined();
    expect(result.outcomeSuccess).toBe(false);
    expect(result.processScore).toBe(1);
    expect(result.evidenceInsufficient).toEqual(["search"]);
    expect(result.firstPointOfFailure).toBeUndefined();
  });

  it("rejects answers for options it did not offer", async () => {
    const verifier = new JevVerifier({
      apiKey: "test-key",
      model: "jev-latest",
      fetchImpl: fakeFetch(
        {
          criterion_0: { type: "choice", choice: "maybe", confidence: 0.9, probabilities: {} },
          outcome: { type: "noul", noul: 0.9 },
          task_ambiguous: { type: "noul", noul: 0.1 },
          task_invalid: { type: "noul", noul: 0.1 },
          first_failure: { type: "choice", choice: "none", confidence: 0.9, probabilities: {} },
        },
        [],
      ),
    });

    await expect(
      verifier.verify({
        task: { id: "t3", instruction: "x", precomputedRubric: { items: [rubric.items[0]] } },
        steps: [step(0)],
        status: "complete",
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    ).rejects.toThrow('unknown option "maybe"');
  });
});
