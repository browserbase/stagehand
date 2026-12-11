import type { LocatorRequestDescriptor } from "@browserbasehq/stagehand-protocol/types";
import { z } from "zod/v4";

export const mousePointSchema = z.object({ x: z.number(), y: z.number() });
const mouseButton = z.enum(["left", "middle", "right"]);
const mouseInput = mousePointSchema.extend({ buttons: z.int().min(0).max(7) });
export const mouseEventSchema = z.discriminatedUnion("type", [
  mouseInput.extend({ type: z.literal("mouseMoved"), button: mouseButton.or(z.literal("none")) }),
  mouseInput.extend({
    type: z.literal(["mousePressed", "mouseReleased"]),
    button: mouseButton,
    clickCount: z.int().positive(),
  }),
  mouseInput.extend({ type: z.literal("mouseWheel"), deltaX: z.number(), deltaY: z.number() }),
]);
export const dragPointOptionsSchema = z.object({
  position: mousePointSchema.optional(),
  force: z.boolean(),
  timeout: z.number().nonnegative(),
});

export type MousePoint = z.infer<typeof mousePointSchema>;
export type MouseButton = z.infer<typeof mouseButton>;
export type BatchMouseEvent = z.infer<typeof mouseEventSchema>;
export type CallbackDragTransport = {
  dispatchMouseEvent(pageId: string, event: BatchMouseEvent): Promise<void>;
  frameDragPoint(
    descriptor: LocatorRequestDescriptor,
    functionSource: string,
    options: z.infer<typeof dragPointOptionsSchema>,
  ): Promise<MousePoint | null>;
};
