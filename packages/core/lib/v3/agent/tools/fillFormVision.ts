import { tool } from "ai";
import { z } from "zod";
import type { V3 } from "../../v3.js";
import type { Action } from "../../types/public/methods.js";
import type {
  FillFormVisionToolResult,
  ModelOutputContentItem,
  Variables,
} from "../../types/public/agent.js";
import {
  isGoogleProvider,
  processCoordinates,
} from "../utils/coordinateNormalization.js";
import { ensureXPath } from "../utils/xpath.js";
import { waitAndCaptureScreenshot } from "../utils/screenshotHandler.js";
import { substituteVariables } from "../utils/variables.js";

export const fillFormVisionTool = (
  v3: V3,
  provider?: string,
  variables?: Variables,
) => {
  const hasVariables = variables && Object.keys(variables).length > 0;
  const valueDescription = hasVariables
    ? `Text to type into the target field. Use %variableName% to substitute a variable value. Available: ${Object.keys(variables).join(", ")}`
    : "Text to type into the target field";

  return tool({
    description: `FORM FILL - SPECIALIZED MULTI-FIELD INPUT TOOL

CRITICAL: Use this for ANY form with 2+ input fields (text inputs, textareas, etc.)
IMPORTANT: Ensure the fields are visible within the current viewport

WHY THIS TOOL EXISTS:
- Forms are the #1 use case for multi-field input
- Optimized specifically for input/textarea elements
- 4-6x faster than individual typing actions

Use fillFormVision: Pure form filling (inputs, textareas only)
MANDATORY USE CASES (always use fillFormVision for these):
- Registration forms: name, email, password fields
- Contact forms: name, email, message fields
- Checkout forms: address, payment info fields
- Profile updates: multiple user data fields
- Search filters: multiple criteria inputs`,
    inputSchema: z.object({
      fields: z
        .array(
          z.object({
            action: z
              .string()
              .describe(
                "Description of the typing action, e.g. 'type foo into the bar field'",
              ),
            value: z.string().describe(valueDescription),
            coordinates: z
              .object({
                x: z.number(),
                y: z.number(),
              })
              .describe("Coordinates of the target field"),
          }),
        )
        .min(2, "Provide at least two fields to fill"),
    }),
    execute: async ({ fields }): Promise<FillFormVisionToolResult> => {
      try {
        const page = await v3.context.awaitActivePage();
        const viewport = isGoogleProvider(provider)
          ? await v3.resolveViewport()
          : undefined;

        // Process coordinates per field. Keep the original `value` (with any
        // `%variableName%` tokens) so substituted secrets never leak through
        // the tool result, replay cache, returned AgentResult.actions, or
        // anything that logs the action. Variables are substituted only at
        // typing time below.
        const safeFields = await Promise.all(
          fields.map(async (field) => {
            const processed = await processCoordinates(
              field.coordinates.x,
              field.coordinates.y,
              provider,
              v3,
              viewport,
            );
            return {
              action: field.action,
              value: field.value,
              coordinates: { x: processed.x, y: processed.y },
            };
          }),
        );

        v3.logger({
          category: "agent",
          message: `Agent calling tool: fillFormVision`,
          level: 1,
          auxiliary: {
            arguments: {
              value: JSON.stringify({ fields }), // Don't log substituted values
              type: "object",
            },
          },
        });

        // Only request XPath when caching is enabled to avoid unnecessary computation
        const shouldCollectXpath = v3.isAgentReplayActive();
        const actions: Action[] = [];

        for (const field of safeFields) {
          // Focus the field, only requesting XPath when caching is enabled. On a
          // touch session this must be a trusted tap — a synthesized mouse click
          // never registers on touch-gated mobile layouts, so the field would stay
          // unfocused and the value go nowhere. The recorded step stays a "type",
          // whose replay focuses via the selector rather than a pointer event.
          const xpath = v3.usesTouch
            ? await page.tap(field.coordinates.x, field.coordinates.y, {
                returnXpath: shouldCollectXpath,
              })
            : await page.click(field.coordinates.x, field.coordinates.y, {
                returnXpath: shouldCollectXpath,
              });
          // Substitute variables only at the moment of typing so the resolved
          // value never leaves this scope.
          await page.type(substituteVariables(field.value, variables));

          // Build Action with XPath for deterministic replay (only when caching).
          // Store the placeholder value so cache entries don't contain secrets.
          if (shouldCollectXpath) {
            const normalizedXpath = ensureXPath(xpath);
            if (normalizedXpath) {
              actions.push({
                selector: normalizedXpath,
                description: field.action,
                method: "type",
                arguments: [field.value],
              });
            }
          }

          // Small delay between fields
          await new Promise((resolve) => setTimeout(resolve, 100));
        }

        const screenshotBase64 = await waitAndCaptureScreenshot(page, 100);

        // Record as "act" step with proper Actions for deterministic replay (only when caching)
        if (shouldCollectXpath && actions.length > 0) {
          v3.recordAgentReplayStep({
            type: "act",
            instruction: `Fill ${fields.length} form fields`,
            actions,
            actionDescription: `Fill ${fields.length} form fields`,
          });
        }

        return {
          success: true,
          playwrightArguments: safeFields,
          screenshotBase64,
        };
      } catch (error) {
        return {
          success: false,
          error: `Error filling form: ${error.message}`,
        };
      }
    },
    toModelOutput: ({ output: result }) => {
      if (result.success === false || result.error !== undefined) {
        return {
          type: "content",
          value: [
            {
              type: "text",
              text: JSON.stringify({
                success: result.success,
                error: result.error,
              }),
            },
          ],
        };
      }

      const content: ModelOutputContentItem[] = [
        {
          type: "text",
          text: JSON.stringify({
            success: result.success,
            fieldsCount: result.playwrightArguments?.length ?? 0,
          }),
        },
      ];
      if (result.screenshotBase64) {
        content.push({
          type: "file",
          mediaType: "image/png",
          data: { type: "data", data: result.screenshotBase64 },
        });
      }
      return { type: "content", value: content };
    },
  });
};
