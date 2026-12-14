import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "../../dist/connect.js";
import { CliError, endpoint, openAI, probe, replay } from "../../dist/provider.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const model = "sample-model";
const secret = "sk-private-test-sentinel";
const reply = { text: "", calls: [{ role: "call", name: "connection_check", id: "check1", arguments: "{}" }] };

async function isolated(t) {
  const home = await mkdtemp(path.join(tmpdir(), "govern-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, env: {}, provider: () => replay([reply]) };
}

test("CLI offline mode uses the same commands, exit codes and JSON as Skill", async t => {
  const { home } = await isolated(t);
  const fixture = path.join(root, "scripts/tests/fixtures/agent");
  const run = (file, args) => spawnSync(process.execPath, [path.join(root, file), ...args], {
    cwd: fixture, encoding: "utf8", env: { HOME: home, PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: path.dirname(fixture) },
  });
  for (const cmd of ["map", "changes"]) {
    const legacy = run("scripts/govern.mjs", [cmd, ".", "--json"]);
    const current = run("dist/cli.js", [cmd, "--json"]);
    assert.equal(current.status, legacy.status);
    assert.deepEqual(JSON.parse(current.stdout), JSON.parse(legacy.stdout));
    assert.equal(run("dist/cli.js", [cmd, "--write"]).status, 1);
  }
  assert.match(run("dist/cli.js", []).stdout, /Govern UI/);
  assert.equal(run("dist/cli.js", ["-v"]).stdout.trim(), JSON.parse(await readFile(path.join(root, "package.json"))).version);
  for (const [options, code] of [
    [[], "consent"], [["--allow-network"], "key"], [["--api-key", secret], "args"],
  ]) {
    const result = run("dist/cli.js", ["connect", "--model", model, "--json", ...options]);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).code, code);
    assert.ok(!(result.stdout + result.stderr).includes(secret));
  }
  assert.deepEqual(await readdir(home), []);
});

test("R02 refuses cross-endpoint credentials, denied network access and canceled input before sending", async t => {
  const deps = await isolated(t);
  deps.provider = () => assert.fail("Provider must not be created");
  const options = { model, notice() {} };
  deps.env.OPENAI_API_KEY = secret;
  await assert.rejects(connect(options, deps), { code: "consent" });
  await assert.rejects(connect({ ...options, prompt: async () => "n" }, deps), { code: "cancelled" });
  deps.env.OPENAI_BASE_URL = "https://another.example";
  await assert.rejects(connect({ ...options, allowNetwork: true }, deps), { code: "config" });
  deps.env = {};
  await assert.rejects(connect({ ...options, allowNetwork: true, prompt: async () => "" }, deps), { code: "cancelled" });
  assert.deepEqual(await readdir(deps.home), []);
});

test("R02 session-only, optional keyring, environment precedence, unavailable store and tampered config", async t => {
  const deps = await isolated(t);
  const log = [];
  const config = path.join(deps.home, ".govern-ui/config.json");
  const options = { model, notice: line => log.push(line) };
  let saved;
  deps.store = async () => ({
    async setPassword(key) { saved = key; },
    async getPassword() { return saved; },
  });
  let answers;
  const prompt = async (label, hidden) => {
    assert.equal(!!hidden, label.includes("API Key"));
    return answers.shift();
  };
  deps.provider = key => {
    assert.equal(key, secret);
    return replay([reply]);
  };
  answers = ["y", secret, "n"];
  await connect({ ...options, prompt }, deps);
  assert.deepEqual(await readdir(deps.home), []);
  assert.equal(saved, undefined);
  answers = ["y", secret, "y", "y"];
  await connect({ ...options, prompt }, deps);
  assert.equal(saved, secret);
  const data = JSON.parse(await readFile(config));
  assert.deepEqual(data, { version: 1, credential: "keyring", model, provider: "openai", endpoint });
  assert.equal((await connect({ notice() {}, allowNetwork: true }, deps)).model, model);
  deps.store = async () => { throw Error(secret); };
  deps.env.OPENAI_API_KEY = secret;
  await connect({ ...options, allowNetwork: true }, deps);
  deps.env = {};
  answers = ["y", secret, "y", "y"];
  await connect({ ...options, prompt }, deps);
  assert.equal(JSON.parse(await readFile(config)).credential, "session");
  assert.ok(!log.join("").includes(secret));
  assert.ok(!(await readFile(config, "utf8")).includes(secret));
  await writeFile(config, JSON.stringify({ ...data, endpoint: "https://another.example" }));
  await assert.rejects(connect(options, deps), { code: "config" });
});

test("R03 OpenAI sends only a fixed tool probe, disables redirects and returns usage", async () => {
  let calls = 0;
  const provider = openAI(secret, async (url, options) => {
    calls++;
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(options.headers.Authorization, "Bearer " + secret);
    assert.equal(options.redirect, "error");
    const body = JSON.parse(options.body);
    assert.deepEqual(body.input, [{ role: "user", content: "Call connection_check once with no arguments." }]);
    assert.equal(body.store, false);
    assert.equal(body.tools.length, 1);
    assert.equal(body.tool_choice.name, "connection_check");
    assert.ok(!options.body.includes(secret) && !options.body.includes(root));
    return Response.json({ status: "completed", output: [
      { type: "function_call", call_id: "abc", name: "connection_check", arguments: "{ }" },
    ], usage: { input_tokens: 10, output_tokens: 8 } });
  });
  assert.deepEqual(await probe(provider, model), { input: 10, output: 8 });
  assert.equal(calls, 1);
});

test("R03 tool result matches call ID and malformed or unsupported calls fail closed", async () => {
  const provider = openAI(secret, async (_, options) => {
    const { input } = JSON.parse(options.body);
    assert.equal(input[0].call_id, "check1");
    assert.deepEqual(input[1], { type: "function_call_output", call_id: "check1", output: "ok" });
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  });
  const result = await provider.generate({ model, messages: [...reply.calls, { role: "result", id: "check1", output: "ok" }], tools: [] });
  assert.equal(result.text, "ok");
  const script = replay([{ text: "ok", calls: [] }, { ...reply, calls: [{ ...reply.calls[0], name: "write" }] }, new CliError("auth")]);
  for (const code of ["tools", "tools", "auth", "response"]) await assert.rejects(probe(script, model), { code });
});

test("R03 redacts provider failures and handles rate limits, timeouts and cancellation", async () => {
  for (const [status, code, param] of [[401, "auth"], [429, "limit"], [400, "tools", "tools"], [404, "invalid"], [503, "service"]]) {
    const provider = openAI(secret, async () => Response.json({ error: { param, message: secret } }, { status }));
    await assert.rejects(probe(provider, model), err => err.code === code && !err.message.includes(secret));
  }
  await assert.rejects(probe(openAI(secret, async () => { throw Error(secret); }), model), { code: "network" });
  const slow = openAI(secret, (_, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 500);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  }), 10);
  await assert.rejects(probe(slow, model), { code: "timeout" });
  await assert.rejects(probe(slow, model, AbortSignal.abort()), { code: "cancelled" });
});
