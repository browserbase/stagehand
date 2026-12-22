import type { Protocol } from "devtools-protocol";
import type { CDPSessionLike } from "../cdp.js";
import { executionContexts } from "../executionContextRegistry.js";
import type { Progress } from "../progress.js";

export type FrameScopeMembership = {
  liveNodeIds: ReadonlySet<number>;
  nodeIdsByScope: readonly ReadonlySet<number>[];
  /** The element that scrolls the document itself. */
  scrollingElementId?: number;
};

export async function readFrameScopeMembership(
  session: CDPSessionLike,
  frameId: string,
  rootNodeIds: readonly (number | undefined)[],
  progress: Progress,
  assertFramesUnchanged: () => void,
): Promise<FrameScopeMembership> {
  const { contextId } = await progress.run("waiting for APC scope world", () =>
    executionContexts.waitForLocatorWorld(session, frameId, 1000, progress, {
      readinessRetries: "none",
    }),
  );
  assertFramesUnchanged();
  const objectGroup = `stagehand-apc-${crypto.randomUUID()}`;
  let cleanupStarted = false;
  let completed = false;
  let contextDestroyed = false;
  const onContextDestroyed = ({ executionContextId }: { executionContextId: number }) => {
    if (executionContextId === contextId) contextDestroyed = true;
  };
  const onContextsCleared = () => {
    contextDestroyed = true;
  };
  const assertWorldUsable = () => {
    assertFramesUnchanged();
    if (contextDestroyed) throw new Error("APC scope execution context was destroyed");
  };
  const releaseObjectGroup = () =>
    progress.cleanup(() => session.send("Runtime.releaseObjectGroup", { objectGroup }));
  const sendWithProgress = async <T>(method: string, params: object): Promise<T> => {
    assertWorldUsable();
    const result = await progress.run(
      "checking APC scope membership",
      async () => {
        try {
          return await session.send<T>(method, params);
        } catch (error) {
          // A command may finish after cancellation & recreate its released object group.
          if (cleanupStarted) void releaseObjectGroup();
          throw error;
        }
      },
      releaseObjectGroup,
    );
    assertWorldUsable();
    return result;
  };
  session.on("Runtime.executionContextDestroyed", onContextDestroyed);
  session.on("Runtime.executionContextsCleared", onContextsCleared);
  try {
    const scopeArguments: Protocol.Runtime.CallArgument[] = [];
    for (const backendNodeId of rootNodeIds) {
      if (backendNodeId === undefined) {
        scopeArguments.push({ value: null });
        continue;
      }
      const { object } = await sendWithProgress<Protocol.DOM.ResolveNodeResponse>(
        "DOM.resolveNode",
        {
          backendNodeId,
          executionContextId: contextId,
          objectGroup,
        },
      );
      if (!object.objectId) throw new Error("APC element scope is no longer attached");
      scopeArguments.push({ objectId: object.objectId });
    }
    const response = await sendWithProgress<Protocol.Runtime.CallFunctionOnResponse>(
      "Runtime.callFunctionOn",
      {
        executionContextId: contextId,
        objectGroup,
        arguments: scopeArguments,
        functionDeclaration: `function collectScopeElements(...roots) {
          const query = globalThis.__stagehandLocatorScripts.queryAll;
          for (const root of roots) {
            if (root !== null && (
              !(root instanceof Element) || !root.isConnected || root.ownerDocument !== document
            )) {
              throw new Error("APC element scope is no longer attached to its document");
            }
          }
          const nodes = query({ kind: "css", value: "*" }, [document]);
          const nodeIndices = new Map(nodes.map((node, index) => [node, index]));
          const indicesByScope = roots.map(root => {
            const matches = root === null ? nodes : query({ kind: "css", value: "*" }, [root]);
            return matches.map(node => nodeIndices.get(node));
          });
          const scroller = nodeIndices.get(document.scrollingElement ?? document.documentElement);
          return [nodes, indicesByScope, scroller ?? null];
        }`,
        serializationOptions: {
          serialization: "deep",
          maxDepth: 4,
          additionalParameters: { maxNodeDepth: 0 },
        },
      },
    );
    if (response.exceptionDetails)
      throw new Error(
        response.exceptionDetails.exception?.description ?? response.exceptionDetails.text,
      );
    const membership = decodeScopeMembership(
      response.result.deepSerializedValue,
      rootNodeIds.length,
    );
    completed = true;
    return membership;
  } finally {
    cleanupStarted = true;
    try {
      await releaseObjectGroup();
      if (completed) assertWorldUsable();
    } finally {
      session.off("Runtime.executionContextDestroyed", onContextDestroyed);
      session.off("Runtime.executionContextsCleared", onContextsCleared);
    }
  }
}

function decodeScopeMembership(
  value: Protocol.Runtime.DeepSerializedValue | undefined,
  scopeCount: number,
): FrameScopeMembership {
  const [serializedNodes, serializedScopes, scroller] = readSerializedArray(value);
  const nodeIds = readSerializedArray(serializedNodes).map((node) => {
    const backendNodeId =
      node.type === "node" && node.value?.nodeType === 1 ? node.value?.backendNodeId : undefined;
    if (
      typeof backendNodeId !== "number" ||
      !Number.isSafeInteger(backendNodeId) ||
      backendNodeId <= 0
    )
      throw new Error("Invalid APC element identity");
    return backendNodeId;
  });

  const nodeIdsByScope: Set<number>[] = [];
  for (const scope of readSerializedArray(serializedScopes)) {
    const includedNodeIds = new Set<number>();
    for (const entry of readSerializedArray(scope)) {
      const index = entry.type === "number" ? entry.value : undefined;
      if (
        typeof index !== "number" ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= nodeIds.length
      )
        throw new Error("Invalid APC scope membership index");
      includedNodeIds.add(nodeIds[index]!);
    }
    nodeIdsByScope.push(includedNodeIds);
  }
  if (nodeIdsByScope.length !== scopeCount) throw new Error("Invalid APC scope membership count");
  const scrollingElementId =
    scroller?.type === "number" && Number.isSafeInteger(scroller.value)
      ? nodeIds[scroller.value as number]
      : undefined;
  return {
    liveNodeIds: new Set(nodeIds),
    nodeIdsByScope,
    ...(scrollingElementId === undefined ? {} : { scrollingElementId }),
  };
}

function readSerializedArray(
  value: Protocol.Runtime.DeepSerializedValue | undefined,
): Protocol.Runtime.DeepSerializedValue[] {
  if (value?.type !== "array" || !Array.isArray(value.value))
    throw new Error("Invalid APC scope identities from Chromium deep serialization");
  return value.value;
}
