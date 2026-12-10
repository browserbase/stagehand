import { describe, expect, it } from "vitest";
import { encodeWireValue, wireSchema } from "../../json-rpc/wire-casing.js";
import { RequestDescriptorSchema } from "../../schemas.js";

const request = {
  url: "https://example.test/api#section",
  method: "POST",
  headers: { "x-trace-id": "abc", customHeader: "preserved" },
  postData: '{"queryText":"x"}',
  resourceType: "fetch",
  isNavigationRequest: false,
  frameId: "frame-1",
};

describe("request descriptor protocol", () => {
  it("defines a strict snapshot with nullable body and frame", () => {
    expect(RequestDescriptorSchema.parse(request)).toStrictEqual(request);
    expect(
      RequestDescriptorSchema.parse({ ...request, postData: null, frameId: null }),
    ).toMatchObject({ postData: null, frameId: null });
    for (const invalid of [
      { ...request, method: undefined },
      { ...request, frameId: "" },
      { ...request, extra: true },
    ]) {
      expect(RequestDescriptorSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("round-trips wire casing without rewriting header names or post data", () => {
    const wire = encodeWireValue(request);
    expect(wire).toStrictEqual({
      url: request.url,
      method: "POST",
      headers: request.headers,
      post_data: request.postData,
      resource_type: "fetch",
      is_navigation_request: false,
      frame_id: "frame-1",
    });
    expect(wireSchema(RequestDescriptorSchema).parse(wire)).toStrictEqual(request);
  });
});
