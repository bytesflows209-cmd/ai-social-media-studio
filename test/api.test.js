import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const token = "test-only-secret-123";
function request(path, { method = "GET", body, auth = token, headers = {} } = {}) {
  const requestHeaders = new Headers(headers);
  if (auth) requestHeaders.set("Authorization", `Bearer ${auth}`);
  if (body !== undefined && !requestHeaders.has("content-type")) requestHeaders.set("Content-Type", "application/json");
  return new Request(`https://studio.example${path}`, { method, headers: requestHeaders, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
}
const json = response => response.json();

test("health and interface are public and report safe configuration state", async () => {
  const health = await worker.fetch(request("/health"), { APP_API_TOKEN: token, AI: { run() {} } });
  assert.equal(health.status, 200);
  assert.deepEqual((await json(health)).configured, { apiToken: true, workersAI: true, assets: false });
  const page = await worker.fetch(request("/"), {});
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Story generator/);
});

test("built frontend assets are served through the Worker assets binding", async () => {
  const env = { ASSETS: { async fetch(request) { return new Response(`asset:${new URL(request.url).pathname}`, { headers: { "Content-Type": "text/javascript" } }); } } };
  const response = await worker.fetch(request("/assets/studio.js"), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/javascript");
  assert.equal(await response.text(), "asset:/assets/studio.js");
});

test("story API rejects missing server configuration and invalid authorization", async () => {
  assert.equal((await worker.fetch(request("/api/story", { method: "POST", body: { idea: "hi" } }), {})).status, 503);
  assert.equal((await worker.fetch(request("/api/story", { method: "POST", body: { idea: "hi" }, auth: "wrong" }), { APP_API_TOKEN: token })).status, 401);
  assert.equal((await worker.fetch(request("/api/story", { method: "GET" }), { APP_API_TOKEN: token })).status, 405);
});

test("story API validates JSON and fields before calling AI", async () => {
  let calls = 0;
  const env = { APP_API_TOKEN: token, AI: { async run() { calls++; } } };
  assert.equal((await worker.fetch(request("/api/story", { method: "POST", body: "{" }), env)).status, 400);
  assert.equal((await worker.fetch(request("/api/story", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" }), env)).status, 415);
  const invalid = await worker.fetch(request("/api/story", { method: "POST", body: { idea: "" } }), env);
  assert.equal(invalid.status, 400);
  assert.equal(calls, 0);
});

test("generation APIs enforce the request size limit and reject non-object JSON", async () => {
  const env = { APP_API_TOKEN: token, AI: { async run() { assert.fail("AI must not run for invalid requests"); } } };
  const tooLarge = await worker.fetch(request("/api/story", { method: "POST", body: { idea: "valid", padding: "x".repeat(12_100) } }), env);
  assert.equal(tooLarge.status, 413);
  const arrayBody = await worker.fetch(request("/api/story", { method: "POST", body: [] }), env);
  assert.equal(arrayBody.status, 400);
});

test("story API rejects out-of-range duration and oversized audience", async () => {
  const env = { APP_API_TOKEN: token, AI: { async run() { assert.fail("AI must not run for invalid story fields"); } } };
  const duration = await worker.fetch(request("/api/story", { method: "POST", body: { idea: "An obby", duration_seconds: 120 } }), env);
  assert.equal(duration.status, 400);
  const audience = await worker.fetch(request("/api/story", { method: "POST", body: { idea: "An obby", audience: "x".repeat(121) } }), env);
  assert.equal(audience.status, 400);
});

test("story API generates parsed scene script through Workers AI", async () => {
  let seenModel;
  const script = { title: "Moon Door", scenes: [{ scene: 1, visual: "Door opens", voiceover: "Whoa" }] };
  const env = { APP_API_TOKEN: token, AI: { async run(model, input) { seenModel = model; assert.match(input.messages[1].content, /Moon/); return { choices: [{ message: { content: JSON.stringify(script) } }] }; } } };
  const response = await worker.fetch(request("/api/story", { method: "POST", body: { idea: "Moon door", duration_seconds: 45 } }), env);
  assert.equal(response.status, 200);
  assert.equal(seenModel, "@cf/google/gemma-4-26b-a4b-it");
  assert.deepEqual((await json(response)).script, script);
});

test("story API passes requested language to the model", async () => {
  const env = { APP_API_TOKEN: token, AI: { async run(_model, input) { assert.match(input.messages[1].content, /Write all story text in: Spanish/); return { response: JSON.stringify({ title: "Hola", scenes: [] }) }; } } };
  const response = await worker.fetch(request("/api/story", { method: "POST", body: { idea: "Una historia", language: "Spanish" } }), env);
  assert.equal(response.status, 200);
});

test("speech API returns real model audio as an MPEG stream", async () => {
  let seenModel;
  let seenInput;
  const audio = new Uint8Array([73, 68, 51, 1, 2, 3]);
  const env = { APP_API_TOKEN: token, AI: { async run(model, input, options) { seenModel = model; seenInput = { input, options }; return new Response(audio, { headers: { "Content-Type": "audio/mpeg" } }); } } };
  const response = await worker.fetch(request("/api/speech", { method: "POST", body: { text: "Hello, world", speaker: "athena" } }), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  assert.equal(seenModel, "@cf/deepgram/aura-1");
  assert.deepEqual(seenInput.input, { text: "Hello, world", speaker: "athena", encoding: "mp3" });
  assert.deepEqual(seenInput.options, { returnRawResponse: true });
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), audio);
});

test("speech API validates authorization, input size, and voice before inference", async () => {
  let calls = 0;
  const env = { APP_API_TOKEN: token, AI: { async run() { calls++; return new Response("audio"); } } };
  assert.equal((await worker.fetch(request("/api/speech", { method: "POST", body: { text: "Hi" }, auth: "wrong" }), env)).status, 401);
  assert.equal((await worker.fetch(request("/api/speech", { method: "POST", body: { text: "Hi", speaker: "unknown" } }), env)).status, 400);
  assert.equal((await worker.fetch(request("/api/speech", { method: "POST", body: { text: "x".repeat(5001) } }), env)).status, 400);
  assert.equal(calls, 0);
});

test("story API returns clear provider and malformed model-output errors", async () => {
  const env = { APP_API_TOKEN: token, AI: { async run() { return { choices: [{ message: { content: "not json" } }] }; } } };
  const malformed = await worker.fetch(request("/api/story", { method: "POST", body: { idea: "A story" } }), env);
  assert.equal(malformed.status, 502);
  assert.match((await json(malformed)).error, /invalid story format/i);
  env.AI.run = async () => { throw new Error("provider detail"); };
  const failed = await worker.fetch(request("/api/story", { method: "POST", body: { idea: "A story" } }), env);
  assert.equal(failed.status, 502);
  assert.doesNotMatch((await json(failed)).error, /provider detail/);
});

test("image API returns JPEG bytes from supported Workers AI image model", async () => {
  let seenModel;
  const bytes = Uint8Array.from([255, 216, 255, 217]);
  const env = { APP_API_TOKEN: token, AI: { async run(model) { seenModel = model; return { image: btoa(String.fromCharCode(...bytes)) }; } } };
  const response = await worker.fetch(request("/api/scene-image", { method: "POST", body: { prompt: "A colorful obby" } }), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.equal(seenModel, "@cf/black-forest-labs/flux-1-schnell");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("image API reports missing and invalid image results", async () => {
  const env = { APP_API_TOKEN: token, AI: { async run() { return {}; } } };
  const missing = await worker.fetch(request("/api/scene-image", { method: "POST", body: { prompt: "a castle" } }), env);
  assert.equal(missing.status, 502);
  const invalid = await worker.fetch(request("/api/scene-image", { method: "POST", body: { prompt: "a castle" } }), { ...env, AI: { async run() { return { image: "!!!" }; } } });
  assert.equal(invalid.status, 502);
  const badPrompt = await worker.fetch(request("/api/scene-image", { method: "POST", body: { prompt: " " } }), env);
  assert.equal(badPrompt.status, 400);
});

test("unknown paths return JSON 404", async () => {
  const response = await worker.fetch(request("/missing"), {});
  assert.equal(response.status, 404);
  assert.equal((await json(response)).ok, false);
});

test("CORS only allows the same origin and local development origins", async () => {
  const sameOrigin = await worker.fetch(request("/health", { headers: { Origin: "https://studio.example" } }), {});
  assert.equal(sameOrigin.headers.get("access-control-allow-origin"), "https://studio.example");
  const local = await worker.fetch(request("/health", { headers: { Origin: "http://localhost:8787" } }), {});
  assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:8787");
  const attacker = await worker.fetch(request("/health", { headers: { Origin: "https://attacker.example" } }), {});
  assert.equal(attacker.headers.has("access-control-allow-origin"), false);
});
