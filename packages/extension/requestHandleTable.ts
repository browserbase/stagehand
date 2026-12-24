import { HandleTable, type HandleTableOptions } from "./handleTable.js";
import type { Request } from "./understudy/request.js";

export type RequestHandleTableOptions = HandleTableOptions;

export class RequestHandleNotFoundError extends Error {
  constructor(requestId: string) {
    super(`Request handle "${requestId}" is unavailable`);
    this.name = "RequestHandleNotFoundError";
  }
}

export class RequestHandleTable extends HandleTable<Request> {
  constructor(options: RequestHandleTableOptions = {}) {
    super("Request", options);
  }

  protected notFound(requestId: string): Error {
    return new RequestHandleNotFoundError(requestId);
  }
}
