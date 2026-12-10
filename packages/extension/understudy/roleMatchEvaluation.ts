import type { Protocol } from "devtools-protocol";
import { RoleMatchEvaluationError, TimeoutError } from "../errors.js";
import type { CDPSessionLike } from "./cdp.js";
import type { Progress } from "./progress.js";
import { queryNativeRoles, type NativeRoleQuery } from "./roleQuery.js";
import { closedShadowRootIds } from "./shadowRootEvaluation.js";

export type RoleMatchQuery = Omit<NativeRoleQuery, "name"> & {
  name?: string | { source: string; flags: string };
};

// Up to this many matched elements are resolved by id, a few at a time; more
// are joined through one capture of the document's elements.
export const MAX_RESOLVED_ROLE_MATCHES = 64;
const RESOLVE_CONCURRENCY = 8;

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
 * `queries[i]`, as queryNativeRoles() matches them. Up to
 * MAX_RESOLVED_ROLE_MATCHES matches are resolved by backend node id; more are
 * joined by backend node id to one deep-serialized capture of the document's
 * elements, as the SDK's chain resolver does for role queries.
 *
 * `progress` must be owned by this call: losing the context while resolving
 * aborts it, which would stop the caller's whole operation if it were shared.
 * A deadline wins over a lost context and surfaces as its TimeoutError.
 */
export async function evaluateWithRoleMatches<Result>(
  session: CDPSessionLike,
  contextId: Protocol.Runtime.ExecutionContextId,
  functionSource: string,
  queries: RoleMatchQuery[],
  progress: Progress,
): Promise<Result> {
  const objectGroup = `stagehand-role-match-${crypto.randomUUID()}`;
  let phase: "resolve" | "invoke" = "resolve";
  let invalidated = false;
  // Chrome may never answer queryAXTree for a document that navigated away,
  // so a context lost while resolving stops the call instead of waiting for
  // its deadline.
  const invalidate = () => {
    invalidated = true;
    if (phase === "resolve") {
      progress.abort(
        new RoleMatchEvaluationError("the execution context was destroyed", { phase: "resolve" }),
      );
    }
  };
  const destroyed = ({ executionContextId }: { executionContextId: number }) => {
    if (executionContextId === contextId) invalidate();
  };
  const cleared = invalidate;
  const check = () => {
    progress.throwIfStopped();
    if (invalidated) throw new Error("Role query execution context was destroyed");
  };
  const send = async <T>(method: string, params: object): Promise<T> => {
    const response = await progress.run(method, () => session.send<T>(method, params));
    check();
    return response;
  };
  session.on("Runtime.executionContextDestroyed", destroyed);
  session.on("Runtime.executionContextsCleared", cleared);
  try {
    const [closedIds, matches] = await Promise.all([
      closedShadowRootIds(session),
      Promise.all(queries.map((query) => queryRole(session, contextId, query, progress))),
    ]);
    check();
    const roots: Array<{ objectId: string }> = [];
    for (const backendNodeId of closedIds) {
      const { object } = await send<Protocol.DOM.ResolveNodeResponse>("DOM.resolveNode", {
        backendNodeId,
        objectGroup,
      });
      if (!object.objectId)
        throw new RoleMatchEvaluationError("Missing closed shadow root handle", {
          phase: "resolve",
        });
      roots.push({ objectId: object.objectId });
    }

    const ids = [...new Set(matches.flat().map((node) => node.backendDOMNodeId!))];
    const positions = new Map<number, number>();
    const elements: Array<{ objectId: string }> = [];
    let target: { objectId: string } | { executionContextId: number };
    if (ids.length <= MAX_RESOLVED_ROLE_MATCHES) {
      for (let start = 0; start < ids.length; start += RESOLVE_CONCURRENCY) {
        const batch = ids.slice(start, start + RESOLVE_CONCURRENCY);
        const resolved = await Promise.all(
          batch.map((backendNodeId) =>
            send<Protocol.DOM.ResolveNodeResponse>("DOM.resolveNode", {
              backendNodeId,
              executionContextId: contextId,
              objectGroup,
            }).then(
              ({ object }) => object.objectId,
              (error: unknown) => {
                check();
                // A node removed since the accessibility query matches nothing.
                if (/no node/iu.test(error instanceof Error ? error.message : "")) return undefined;
                throw error;
              },
            ),
          ),
        );
        batch.forEach((id, index) => {
          const objectId = resolved[index];
          if (!objectId) return;
          positions.set(id, elements.length);
          elements.push({ objectId });
        });
      }
      target = { executionContextId: contextId };
    } else {
      const captured = await send<Protocol.Runtime.CallFunctionOnResponse>(
        "Runtime.callFunctionOn",
        {
          executionContextId: contextId,
          functionDeclaration: collectElements,
          arguments: roots,
          objectGroup,
          serializationOptions: {
            serialization: "deep",
            maxDepth: 2,
            additionalParameters: { maxNodeDepth: 0 },
          },
        },
      );
      throwException(captured.exceptionDetails, "resolve");
      const serialized = captured.result.deepSerializedValue;
      if (
        !captured.result.objectId ||
        serialized?.type !== "array" ||
        !Array.isArray(serialized.value)
      )
        throw new RoleMatchEvaluationError(
          "Role matching requires Chromium deep serialization with backend node IDs",
          { phase: "resolve" },
        );
      serialized.value.forEach((entry: Protocol.Runtime.DeepSerializedValue, index: number) => {
        const id = entry.type === "node" ? entry.value?.backendNodeId : undefined;
        if (Number.isSafeInteger(id)) positions.set(id, index);
      });
      target = { objectId: captured.result.objectId };
    }

    const indices = matches.map((nodes) =>
      nodes.flatMap((node) => positions.get(node.backendDOMNodeId!) ?? []),
    );
    const pool = "objectId" in target ? "this" : "handles.slice(rootCount)";
    phase = "invoke";
    // No context check after this call: a function that completed has acted,
    // so its result stands even if the context goes away right after.
    const response = await progress.run("Runtime.callFunctionOn", () =>
      session.send<Protocol.Runtime.CallFunctionOnResponse>("Runtime.callFunctionOn", {
        ...target,
        functionDeclaration: `function(indices, rootCount, ...handles) {
        const pool = ${pool};
        return (${functionSource})(
          handles.slice(0, rootCount),
          indices.map((list) => list.map((index) => pool[index])),
        );
      }`,
        arguments: [{ value: indices }, { value: roots.length }, ...roots, ...elements],
        awaitPromise: true,
        returnByValue: true,
      }),
    );
    throwException(response.exceptionDetails, phase);
    return response.result.value as Result;
  } catch (error) {
    try {
      progress.throwIfStopped();
    } catch (stopped) {
      // A deadline is reported as such, never as a lost context to retry.
      if (stopped instanceof TimeoutError || !invalidated) throw stopped;
    }
    const message = error instanceof Error ? error.message : "";
    if (
      invalidated ||
      /execution context was destroyed|cannot find context|inspected target navigated or closed/iu.test(
        message,
      )
    ) {
      throw new RoleMatchEvaluationError("the execution context was destroyed", {
        cause: error,
        phase,
      });
    }
    throw error;
  } finally {
    session.off("Runtime.executionContextDestroyed", destroyed);
    session.off("Runtime.executionContextsCleared", cleared);
    await progress.cleanup(() => session.send("Runtime.releaseObjectGroup", { objectGroup }));
  }
}

async function queryRole(
  session: CDPSessionLike,
  contextId: Protocol.Runtime.ExecutionContextId,
  { name, ...query }: RoleMatchQuery,
  progress: Progress,
): Promise<Protocol.Accessibility.AXNode[]> {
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
}

function throwException(
  details: Protocol.Runtime.ExceptionDetails | undefined,
  phase: "resolve" | "invoke",
): void {
  if (details) {
    throw new RoleMatchEvaluationError(details.exception?.description ?? details.text, { phase });
  }
}
