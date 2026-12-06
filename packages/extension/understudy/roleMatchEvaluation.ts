import type { Protocol } from "devtools-protocol";
import type { CDPSessionLike } from "./cdp.js";
import type { Progress } from "./progress.js";
import { queryNativeRoles, type NativeRoleQuery } from "./roleQuery.js";
import { closedShadowRootIds } from "./shadowRootEvaluation.js";

export type RoleMatchQuery = Omit<NativeRoleQuery, "name"> & {
  name?: string | { source: string; flags: string };
};

const collectElements = `function(...closedRoots) {
  const closed = new Map(closedRoots.map((root) => [root.host, root]));
  const elements = [];
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      elements.push(element);
      const shadow = element.shadowRoot ?? closed.get(element);
      if (shadow) visit(shadow);
    }
  };
  visit(document);
  return elements;
}`;

/**
 * Calls `functionSource(closedShadowRoots, roleMatches)` in the document's
 * main world, where `roleMatches[i]` holds the document's elements (open and
 * closed shadow roots included) that Chrome's accessibility tree exposes for
 * `queries[i]`, as queryNativeRoles() matches them. The document's elements
 * are captured once and joined to the accessibility matches by backend node
 * id, so the cost does not grow with a lookup per element.
 */
export async function evaluateWithRoleMatches<Result>(
  session: CDPSessionLike,
  contextId: Protocol.Runtime.ExecutionContextId,
  functionSource: string,
  queries: RoleMatchQuery[],
  progress: Progress,
): Promise<Result> {
  const objectGroup = `stagehand-role-match-${crypto.randomUUID()}`;
  const send = <T>(method: string, params: object): Promise<T> =>
    progress.run(method, () => session.send<T>(method, params));
  try {
    const roots: Array<{ objectId: string }> = [];
    for (const backendNodeId of await closedShadowRootIds(session)) {
      const { object } = await send<Protocol.DOM.ResolveNodeResponse>("DOM.resolveNode", {
        backendNodeId,
        objectGroup,
      });
      if (!object.objectId) throw new Error("Missing closed shadow root handle");
      roots.push({ objectId: object.objectId });
    }
    const captured = await send<Protocol.Runtime.CallFunctionOnResponse>("Runtime.callFunctionOn", {
      executionContextId: contextId,
      functionDeclaration: collectElements,
      arguments: roots,
      objectGroup,
      serializationOptions: {
        serialization: "deep",
        maxDepth: 2,
        additionalParameters: { maxNodeDepth: 0 },
      },
    });
    throwException(captured.exceptionDetails);
    const serialized = captured.result.deepSerializedValue;
    if (
      !captured.result.objectId ||
      serialized?.type !== "array" ||
      !Array.isArray(serialized.value)
    )
      throw new Error("Role matching requires Chromium deep serialization with backend node IDs");
    const candidates = new Map<number, number>();
    serialized.value.forEach((entry: Protocol.Runtime.DeepSerializedValue, index: number) => {
      const id = entry.type === "node" ? entry.value?.backendNodeId : undefined;
      if (Number.isSafeInteger(id)) candidates.set(id, index);
    });

    const matches = await Promise.all(
      queries.map(async ({ name, ...query }) => {
        const nodes = await queryNativeRoles(
          session,
          contextId,
          typeof name === "string" ? { ...query, name } : query,
          progress,
        );
        if (name === undefined || typeof name === "string") return nodes;
        const pattern = new RegExp(name.source, name.flags);
        return nodes.filter((node) => {
          pattern.lastIndex = 0;
          return pattern.test(
            String(node.name?.value ?? "")
              .replace(/\s+/gu, " ")
              .trim(),
          );
        });
      }),
    );
    const indices = matches.map((nodes) =>
      nodes.flatMap((node) => candidates.get(node.backendDOMNodeId!) ?? []),
    );

    const response = await send<Protocol.Runtime.CallFunctionOnResponse>("Runtime.callFunctionOn", {
      objectId: captured.result.objectId,
      functionDeclaration: `function(indices, ...roots) {
          return (${functionSource})(roots, indices.map((list) => list.map((index) => this[index])));
        }`,
      arguments: [{ value: indices }, ...roots],
      awaitPromise: true,
      returnByValue: true,
    });
    throwException(response.exceptionDetails);
    return response.result.value as Result;
  } finally {
    await progress.cleanup(() => session.send("Runtime.releaseObjectGroup", { objectGroup }));
  }
}

function throwException(details?: Protocol.Runtime.ExceptionDetails): void {
  if (details) throw new Error(details.exception?.description ?? details.text);
}
