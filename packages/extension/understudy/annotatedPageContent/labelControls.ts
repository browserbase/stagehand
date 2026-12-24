import type { Protocol } from "devtools-protocol";
import type { CDPSessionLike } from "../cdp.js";
import { executionContexts } from "../executionContextRegistry.js";
import type { Progress } from "../progress.js";
import type { LabelToggle } from "./candidates.js";

/**
 * Chrome leaves a `display: none` or `visibility: hidden` input out of the page content, so its
 * label is the only trace of it. Reads what each label in the frame controls, by label node ID.
 */
export async function readLabelToggles(
  session: CDPSessionLike,
  frameId: string,
  progress: Progress,
  assertFramesUnchanged: () => void,
): Promise<ReadonlyMap<number, LabelToggle>> {
  const { contextId } = await progress.run("waiting for APC label world", () =>
    executionContexts.waitForLocatorWorld(session, frameId, 1000, progress, {
      readinessRetries: "none",
    }),
  );
  assertFramesUnchanged();
  const objectGroup = `stagehand-apc-${crypto.randomUUID()}`;
  const release = () =>
    progress.cleanup(() => session.send("Runtime.releaseObjectGroup", { objectGroup }));
  try {
    const response = await progress.run(
      "reading label controls",
      () =>
        session.send<Protocol.Runtime.CallFunctionOnResponse>("Runtime.callFunctionOn", {
          executionContextId: contextId,
          objectGroup,
          functionDeclaration: `function labelledToggles() {
            const labels = globalThis.__stagehandLocatorScripts.queryAll(
              { kind: "css", value: "label" },
              [document],
            );
            const found = [];
            for (const label of labels) {
              const control = label.control;
              if (
                control instanceof HTMLInputElement &&
                (control.type === "checkbox" || control.type === "radio") &&
                !control.matches(":disabled")
              )
                found.push([
                  label,
                  control.type,
                  control.checked,
                  control.getAttribute("aria-label") || control.title,
                  control.name,
                ]);
            }
            return found;
          }`,
          serializationOptions: {
            serialization: "deep",
            maxDepth: 3,
            additionalParameters: { maxNodeDepth: 0 },
          },
        }),
      release,
    );
    assertFramesUnchanged();
    if (response.exceptionDetails)
      throw new Error(
        response.exceptionDetails.exception?.description ?? response.exceptionDetails.text,
      );
    const toggles = new Map<number, LabelToggle>();
    for (const entry of array(response.result.deepSerializedValue)) {
      const [label, type, checked, accessibleName, fieldName] = array(entry);
      const backendNodeId = label?.type === "node" ? label.value?.backendNodeId : undefined;
      if (
        typeof backendNodeId !== "number" ||
        (type?.value !== "checkbox" && type?.value !== "radio") ||
        typeof checked?.value !== "boolean" ||
        typeof accessibleName?.value !== "string" ||
        typeof fieldName?.value !== "string"
      )
        throw new Error("Invalid APC label control from Chromium deep serialization");
      toggles.set(backendNodeId, {
        type: type.value,
        checked: checked.value,
        accessibleName: accessibleName.value,
        fieldName: fieldName.value,
      });
    }
    return toggles;
  } finally {
    await release();
  }
}

function array(
  value: Protocol.Runtime.DeepSerializedValue | undefined,
): Protocol.Runtime.DeepSerializedValue[] {
  if (value?.type !== "array" || !Array.isArray(value.value))
    throw new Error("Invalid APC label controls from Chromium deep serialization");
  return value.value;
}
