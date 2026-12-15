import assert from "node:assert/strict";
import test from "node:test";
import { openAI } from "../../dist/provider.js";
import { alternative } from "../../dist/adapters.js";
const secret = "private-test-credential";
const request = { model: "demo", tools: [], messages: [{ role: "user", content: "test" }] };
for (const kind of ["openai", "anthropic", "compatible"]) {
  const client = (send, ms) =>
    kind === "openai"
      ? openAI(secret, send, ms)
      : alternative(kind, "https://example.invalid/v1", secret, send, ms);
  test(kind + " timeout, redaction and failed-request usage", async () => {
    for (const [status, code] of [
      [401, "auth"],
      [408, "timeout"],
      [504, "timeout"],
      [503, "service"],
    ]) {
      const usage =
        kind === "compatible"
          ? { prompt_tokens: 4, completion_tokens: 2 }
          : { input_tokens: 4, output_tokens: 2 };
      await assert.rejects(
        client(async () => Response.json({ usage, error: { message: secret } }, { status })).generate(
          request,
        ),
        (e) => {
          assert.equal(e.code, code);
          assert.deepEqual(e.usage, { input: 4, output: 2 });
          assert.ok(!String(e).includes(secret));
          return true;
        },
      );
    }
    await assert.rejects(
      client(async () => {
        throw Error(secret);
      }).generate(request),
      (e) => e.code === "network" && !String(e).includes(secret),
    );
  });
  test(kind + " in-flight cancellation and deadline stop the transport", async () => {
    const wait = (_, opts) =>
      new Promise((resolve, reject) =>
        opts.signal.addEventListener("abort", () => reject(Error(secret)), { once: true }),
      );
    const controller = new AbortController();
    const result = client(wait).generate(request, controller.signal);
    controller.abort();
    await assert.rejects(result, { code: "cancelled" });
    await assert.rejects(client(wait, 10).generate(request), { code: "timeout" });
  });
}
