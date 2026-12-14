// Preloaded only by the isolated installation test. No network or real credentials.
import assert from "node:assert/strict";
let requests = 0;
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  assert.equal(url, "https://api.openai.com/v1/responses");
  assert.equal(body.model, "mock-model");
  assert.equal(body.store, false);
  assert.equal(body.tools[0].name, "trace_color");
  assert.equal(body.parallel_tool_calls, false);
  assert.doesNotMatch(options.body, /packages\/ui|Button\.tsx|color-action|#5144e9|mock-key/);
  if (++requests === 1) {
    assert.equal(body.input[0].role, "system");
    assert.equal(body.input[1].role, "user");
    return Response.json({ status: "completed", output: [
      { type: "reasoning", encrypted_content: "opaque", summary: [] },
      { type: "function_call", name: "trace_color", call_id: "call_123", arguments: '{"property":"color"}' },
    ] });
  }
  assert.equal(requests, 2);
  assert.equal(body.input.at(-3).encrypted_content, "opaque");
  assert.equal(body.input.at(-2).call_id, "call_123");
  const result = body.input.at(-1);
  assert.equal(result.type, "function_call_output");
  assert.equal(result.call_id, "call_123");
  assert.equal(JSON.parse(result.output).evidence.length, 4);
  return Response.json({ status: "completed", output: [
    { type: "message", content: [{ type: "output_text", text: '{"focus":"theme","evidence":[1,3,4]}' }] },
  ] });
};
