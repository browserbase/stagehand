import { HandleTable, type HandleTableOptions } from "./handleTable.js";
import type { Response } from "./understudy/response.js";

export type ResponseHandleTableOptions = HandleTableOptions;

export class ResponseHandleNotFoundError extends Error {
  constructor(responseId: string) {
    super(`Response handle "${responseId}" is unavailable`);
    this.name = "ResponseHandleNotFoundError";
  }
}

export class ResponseHandleTable extends HandleTable<Response> {
  constructor(options: ResponseHandleTableOptions = {}) {
    super("Response", options);
  }

  protected notFound(responseId: string): Error {
    return new ResponseHandleNotFoundError(responseId);
  }

  protected override evicted(response: Response, responseId: string): void {
    response.dispose(new ResponseHandleNotFoundError(responseId));
  }
}
