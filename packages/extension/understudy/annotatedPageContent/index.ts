import type { Protocol } from "devtools-protocol";
import type { CDPSessionLike } from "../cdp.js";
import type { Progress } from "../progress.js";
import { decodeAnnotatedPageContent, type AnnotatedPageContent } from "./decode.js";

export class AnnotatedPageContentUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      "Annotated page content capture requires a browser supporting Page.getAnnotatedPageContent",
      {
        cause,
      },
    );
    this.name = "AnnotatedPageContentUnavailableError";
  }
}

export async function captureAnnotatedPageContent(
  session: CDPSessionLike,
  progress: Progress,
): Promise<AnnotatedPageContent> {
  let response: Protocol.Page.GetAnnotatedPageContentResponse;
  try {
    response = await progress.run("capturing annotated page content", () =>
      session.send<Protocol.Page.GetAnnotatedPageContentResponse>("Page.getAnnotatedPageContent", {
        includeActionableInformation: true,
      } satisfies Protocol.Page.GetAnnotatedPageContentRequest),
    );
  } catch (error) {
    progress.throwIfStopped();
    if (
      error instanceof Error &&
      typeof error.cause === "object" &&
      error.cause !== null &&
      "code" in error.cause &&
      error.cause.code === -32601
    ) {
      throw new AnnotatedPageContentUnavailableError(error);
    }
    throw error;
  }

  return progress.run("decoding annotated page content", async () => {
    if (typeof response?.content !== "string") {
      throw new Error("Invalid annotated page content response: expected a base64 content string");
    }
    return decodeAnnotatedPageContent(response.content);
  });
}

export type { AnnotatedPageContent } from "./decode.js";
