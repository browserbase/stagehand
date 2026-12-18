# Stagehand Protocol Specifications (Quint Design-Doc Artifacts)

> **Status: Design-doc artifact (not in required CI).** These executable [Quint](https://github.com/informalsystems/quint) models capture protocol invariants for cancellation, CDP frame lifecycle, and action-driver routing. `quint run` performs **randomized simulation** (not symbolic model checking), and the models are hand-written specifications rather than code-extracted proofs. Keep out of required CI merge gates until oracle/trace replay is wired broadly into TypeScript differential tests.

This directory contains executable [Quint](https://github.com/informalsystems/quint) specifications for Stagehand's core cancellation, CDP frame-lifecycle, and action-driver protocols, exercised with Quint's typechecker, randomized simulator (`quint run`), and ITF trace replay.

## Specifications

| Spec                                                     | Scope & Relation to Code                                                                                                                                                                                                                                                                                                                                                                                                       | Checked Invariants                                                                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`rpc_cancellation.qnt`](./rpc_cancellation.qnt)         | Models the Extension -> SDK reverse-RPC cancellation path (`packages/extension/clients/browserbaseClient.ts`, `packages/extension/clients/rpcClient.ts`, `packages/sdk-ts/src/browserbaseRpc.ts`, `packages/extension/understudy/progress.ts`), including deferred abort on dispatch races, swallowed/dropped cancel notifications, late responses on cancelled work, `releaseClient()`/`acceptClient()`, and WebSocket close. | `noOrphanedPendingAfterClose`, `exactOnceSettlement`, `localAbortSettlementStable`, `cancelNotificationAndServerCleanup`, `noDeadlock`, `allInvariants`                         |
| [`cdp_frame_lifecycle.qnt`](./cdp_frame_lifecycle.qnt)   | Models Chrome CDP frame topology including reparenting (`packages/extension/understudy/frameRegistry.ts`), document-generation-tagged execution contexts (`packages/extension/understudy/executionContextRegistry.ts`), and session-pinned `objectGroup` handles including late post-release replies (`packages/extension/understudy/elementChainResolver.ts`).                                                                | `treeIsAcyclic`, `parentChildSymmetric`, `sessionMapBijective`, `noCrossSessionHandleMix`, `noStaleDocumentReplies`, `noLeakedHandlesWhenIdle`, `allInvariants`                 |
| [`act_driver_lifecycle.qnt`](./act_driver_lifecycle.qnt) | **Target safety contract** for a unified decision/`act()` driver coordinating DOM settle, cache lookup/replay, WebMCP vs. LLM DOM routing, bounded multi-step (`twoStep` / cached replay) execution, in-flight dispatch vs. late post-stop completion, pre-commit recovery, verification, cache-write gating, and `Progress` cancellation. Does not mirror legacy `actService.ts` line-for-line (see divergences below).       | `atMostOneCommittedRoute`, `neverBothToolAndDomClick`, `boundedDispatchedActions`, `noCacheOnRecovery`, `cancellationPreventsNewDispatch`, `terminatesCleanly`, `allInvariants` |

## Prerequisites

Quint can be invoked via `pnpm dlx @informalsystems/quint` (tested with Quint `0.34.0`):

```bash
pnpm dlx @informalsystems/quint --version
```

## Typechecking

```bash
pnpm dlx @informalsystems/quint typecheck specs/rpc_cancellation.qnt
pnpm dlx @informalsystems/quint typecheck specs/cdp_frame_lifecycle.qnt
pnpm dlx @informalsystems/quint typecheck specs/act_driver_lifecycle.qnt
```

## Randomized Simulation (Invariant Checking)

```bash
pnpm dlx @informalsystems/quint run --max-samples=2000 --max-steps=30 \
  --invariant=allInvariants specs/rpc_cancellation.qnt

pnpm dlx @informalsystems/quint run --max-samples=2000 --max-steps=30 \
  --invariant=allInvariants specs/cdp_frame_lifecycle.qnt

pnpm dlx @informalsystems/quint run --max-samples=2000 --max-steps=25 \
  --invariant=allInvariants specs/act_driver_lifecycle.qnt
```

Target any individual invariant with `--invariant=<name>`, and reproduce a run deterministically with `--seed=<hex>`.

## Symbolic Model Checking with Apalache

All three specs use fixed finite domains and bounded graph traversals for Apalache compatibility:

```bash
pnpm dlx @informalsystems/quint verify --max-steps=12 \
  --invariant=allInvariants specs/rpc_cancellation.qnt

pnpm dlx @informalsystems/quint verify --max-steps=10 \
  --invariant=allInvariants specs/cdp_frame_lifecycle.qnt

pnpm dlx @informalsystems/quint verify --max-steps=12 \
  --invariant=allInvariants specs/act_driver_lifecycle.qnt
```

## Trace Replay Against Real TypeScript Code

`specs/cdp_frame_lifecycle.qnt` records each transition in `lastAction` so exported [ITF (Informal Trace Format)](https://apalache-mc.org/docs/adr/015adr-trace.html) traces can be replayed against `FrameRegistry` (`packages/extension/understudy/frameRegistry.ts`).

### 1. Generate ITF traces

```bash
set -euo pipefail
mkdir -p specs/traces
i=0
for seed in 0x1a2b3c4d 0x5e6f7a8b 0x9c0d1e2f 0x3b4c5d6e 0x7f8091a2; do
  i=$((i + 1))
  pnpm dlx @informalsystems/quint run \
    --seed="$seed" \
    --max-samples=1 \
    --max-steps=40 \
    --invariant=allInvariants \
    --out-itf="specs/traces/cdp_frame_lifecycle_${i}.itf.json" \
    --verbosity=1 \
    specs/cdp_frame_lifecycle.qnt
done
```

### 2. Replay traces with Vitest

```bash
pnpm vitest run packages/extension/understudy/frameRegistry.trace.test.ts
```

For every state in each trace, `frameRegistry.trace.test.ts` applies frame-related actions to `FrameRegistry`, checks `treeIsAcyclic`, `parentChildSymmetric`, and `sessionMapBijective`, and compares frame topology and ownership with the Quint snapshot; execution-context and operation-lifecycle actions are not replayed.

## Known Spec-vs-Implementation Divergences

1. **`FrameRegistry.onFrameNavigated` cross-session root swap (`packages/extension/understudy/frameRegistry.ts:114-130`)**: `setOwnerSessionIdInternal(frame.id, sessionId)` and `info.lastSeen = frame` execute before `renameNodeId(this.rootFrameId, frame.id)`. `renameNodeId` then overwrites `frames.get(frame.id)` with the old root's `FrameInfo`, clobbering `lastSeen` and (when `sessionId !== oldRoot.ownerSessionId`) leaving `frame.id` in both `framesBySession` bags — violating `sessionMapBijective`.
2. **`FrameRegistry.onFrameAttached` re-parenting (`packages/extension/understudy/frameRegistry.ts:96-105`)**: Updating `info.parentId` does not unlink `frameId` from the previous parent's `children` set (unlike `seedFromFrameTree`), violating `parentChildSymmetric`.
3. **`FrameRegistry.onFrameAttached` root swap onto existing child ID (`packages/extension/understudy/frameRegistry.ts:87-93`)**: `renameNodeId(this.rootFrameId, frameId)` does not guard against `frameId` already being a child of `rootFrameId`, producing a self-loop (`parentId === frameId` and `children.has(frameId)`) — violating `treeIsAcyclic`.
4. **Unified `act()` driver target contract (`specs/act_driver_lifecycle.qnt`) vs. current `actService.ts` / `cacheService.ts`**: `act_driver_lifecycle.qnt` specifies the target safety contract where recovery/self-heal/cache-replay fallback latches `cacheEligible = false` (`noCacheOnRecovery`), multi-step DOM workflows (`twoStep` / cached replay) remain bounded to `plannedSteps` under a single committed route (`atMostOneCommittedRoute`, `boundedDispatchedActions`), post-commit cache-replay errors terminate rather than switching routes, and WebMCP vs. LLM DOM routing is unified behind a route-exclusive boundary. In the current codebase, `cacheService.ts` (`withCache`) catches any `replayCachedActions` error — including a failure after step 1 has already dispatched a DOM action — and falls back to `execute()`, `actService.ts` writes `cacheValue` whenever `result.data.success && result.data.actions.length > 0` even after `selfHealAction`, and WebMCP tool dispatch currently lives on `Page` (`packages/extension/understudy/page.ts`).
