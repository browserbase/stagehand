import { describe, expect, it } from "vitest";
import { encodeWireValue, wireSchema } from "../../json-rpc/wire-casing.js";
import { StagehandMethods } from "../../schema-registry.js";
import { RequestDescriptorSchema } from "../../schemas.js";

const request = {
  requestId: "request-1",
  url: "https://example.test/api#section",
  method: "POST",
  headers: { "x-trace-id": "abc", customHeader: "preserved" },
  hasPostData: true,
  resourceType: "fetch",
  isNavigationRequest: false,
  frameId: "frame-1",
};

describe("request descriptor protocol", () => {
  it("defines a strict handle-backed snapshot with a nullable frame", () => {
    expect(RequestDescriptorSchema.parse(request)).toStrictEqual(request);
    expect(RequestDescriptorSchema.parse({ ...request, frameId: null })).toMatchObject({
      frameId: null,
    });
    for (const invalid of [
      { ...request, method: undefined },
      { ...request, requestId: "" },
      { ...request, postData: "inline" },
      { ...request, frameId: "" },
      { ...request, extra: true },
    ]) {
      expect(RequestDescriptorSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("round-trips wire casing without rewriting header names", () => {
    const wire = encodeWireValue(request);
    expect(wire).toStrictEqual({
      request_id: "request-1",
      url: request.url,
      method: "POST",
      headers: request.headers,
      has_post_data: true,
      resource_type: "fetch",
      is_navigation_request: false,
      frame_id: "frame-1",
    });
    expect(wireSchema(RequestDescriptorSchema).parse(wire)).toStrictEqual(request);
  });

  it("reads request bodies lazily through the opaque handle", () => {
    const method = StagehandMethods.requestPostData;
    expect(method.name).toBe("request.post_data");
    expect(method.params.parse({ requestId: "request-1" })).toStrictEqual({
      requestId: "request-1",
    });
    expect(() => method.params.parse({ requestId: "" })).toThrow();
    expect(method.result.parse({ postData: "AP8=" })).toStrictEqual({ postData: "AP8=" });
    expect(method.result.parse({ postData: null })).toStrictEqual({ postData: null });
    expect(method.result.safeParse({}).success).toBe(false);
  });
});
