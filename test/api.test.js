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
  assert.deepEqual((await json(health)).configured, { apiToken: true, workersAI: true, assets: false, database: false, mediaStorage: false });
  const page = await worker.fetch(request("/"), {});
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Story generator/);
});

test("social account and publishing APIs require authentication and configured D1", async () => {
  const path = "/api/social/accounts";
  const denied = await worker.fetch(request(path, { auth: "wrong" }), { APP_API_TOKEN: token });
  assert.equal(denied.status, 401);
  const setup = await worker.fetch(request(path), { APP_API_TOKEN: token });
  assert.equal(setup.status, 503);
  assert.match((await json(setup)).error, /D1 binding DB/);
});

test("story, image, and narration generation work without D1 or R2 bindings", async () => {
  const script = { title: "Local first", scenes: [{ scene: 1, visual: "A bright obby", voiceover: "Let's go" }] };
  const imageBytes = Uint8Array.from([255, 216, 255, 217]);
  const audioBytes = Uint8Array.from([73, 68, 51, 1]);
  const AI = { async run(model) {
    if (model.includes("gemma")) return { response: JSON.stringify(script) };
    if (model.includes("flux")) return { image: btoa(String.fromCharCode(...imageBytes)) };
    return new Response(audioBytes, { headers: { "Content-Type": "audio/mpeg" } });
  } };
  const env = { APP_API_TOKEN: token, AI };
  const story = await worker.fetch(request("/api/story", { method: "POST", body: { idea: "A secret obby" } }), env);
  assert.equal(story.status, 200);
  assert.deepEqual((await json(story)).script, script);
  const image = await worker.fetch(request("/api/scene-image", { method: "POST", body: { prompt: "A bright obby" } }), env);
  assert.equal(image.status, 200);
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), imageBytes);
  const speech = await worker.fetch(request("/api/speech", { method: "POST", body: { text: "Let's go" } }), env);
  assert.equal(speech.status, 200);
  assert.deepEqual(new Uint8Array(await speech.arrayBuffer()), audioBytes);
});

test("cloud media upload reports missing R2 while local production remains independent", async () => {
  const DB = { prepare() { return { bind() { return { async run() { return { meta: { changes: 1 } }; } }; } }; } };
  const media = new Uint8Array(1024).fill(1);
  const upload = new Request("https://studio.example/api/social/media", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "video/mp4", "Content-Length": String(media.length) }, body: media });
  const response = await worker.fetch(upload, { APP_API_TOKEN: token, DB });
  assert.equal(response.status, 503);
  assert.match((await json(response)).error, /R2 binding MEDIA/);
  const health = await worker.fetch(request("/health"), { DB });
  assert.deepEqual((await json(health)).configured, { apiToken: false, workersAI: false, assets: false, database: true, mediaStorage: false });
});

test("social OAuth does not accept unsupported providers", async () => {
  const response = await worker.fetch(request("/api/social/connect", { method: "POST", body: { provider: "unsupported" } }), { APP_API_TOKEN: token, DB: { prepare() { assert.fail("DB must not be used for invalid provider"); } } });
  assert.equal(response.status, 400);
});

test("YouTube OAuth setup creates expiring state and returns official consent URL", async () => {
  const statements = [];
  const DB = { prepare(sql) { return { bind(...values) { return { async run() { statements.push({ sql, values }); return { meta: { changes: 1 } }; } }; } }; } };
  const env = { APP_API_TOKEN: token, YOUTUBE_CLIENT_ID: "client.apps.googleusercontent.com", YOUTUBE_CLIENT_SECRET: "test-client-secret", DB };
  const response = await worker.fetch(request("/api/social/connect", { method: "POST", body: { provider: "youtube" } }), env);
  assert.equal(response.status, 200);
  const result = await json(response); const authorization = new URL(result.authorization_url);
  assert.equal(authorization.origin, "https://accounts.google.com");
  assert.match(authorization.searchParams.get("scope"), /youtube\.upload/);
  assert.ok(authorization.searchParams.get("state"));
  assert.equal(statements.length, 1);
  assert.match(statements[0].sql, /INSERT INTO oauth_states/);
  assert.equal(statements[0].values[1], "youtube");
});

test("cloud media upload requires MP4 and records stored objects", async () => {
  let storedQuery; let storedObject;
  const DB = { prepare(sql) { return { bind(...values) { return { async run() { storedQuery = { sql, values }; return { meta: { changes: 1 } }; } }; } }; } };
  const MEDIA = { async put(key, body, options) { storedObject = { key, bytes: await new Response(body).arrayBuffer(), options }; }, async delete() {} };
  const env = { APP_API_TOKEN: token, DB, MEDIA };
  const bad = await worker.fetch(request("/api/social/media", { method: "POST", body: { title: "bad" } }), env);
  assert.equal(bad.status, 415);
  const bytes = new Uint8Array(2048).fill(7);
  const upload = new Request("https://studio.example/api/social/media", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "video/mp4", "Content-Length": String(bytes.length), "X-Media-Title": "Test story" }, body: bytes });
  const response = await worker.fetch(upload, env);
  assert.equal(response.status, 201);
  const media = (await json(response)).media;
  assert.equal(media.title, "Test story");
  assert.equal(storedObject.key, `videos/${media.id}.mp4`);
  assert.equal(storedObject.bytes.byteLength, bytes.length);
  assert.match(storedQuery.sql, /INSERT INTO media_assets/);
});

test("publish scheduling requires a connected matching platform account and stored media", async () => {
  const inserted = [];
  const DB = { prepare(sql) { return { bind(...values) { return {
    async first() { if (sql.includes("social_accounts")) return { id: values[0] }; if (sql.includes("media_assets")) return { id: values[0] }; return null; },
    async run() { inserted.push({ sql, values }); return { meta: { changes: 1 } }; },
  }; } }; } };
  const env = { APP_API_TOKEN: token, DB, MEDIA: { put() {} } };
  const invalid = await worker.fetch(request("/api/social/jobs", { method: "POST", body: { provider: "unknown", title: "Hi", account_id: "a", media_id: "m" } }), env);
  assert.equal(invalid.status, 400);
  const response = await worker.fetch(request("/api/social/jobs", { method: "POST", body: { provider: "youtube", title: "A story", account_id: "account-1", media_id: "media-1" } }), env);
  assert.equal(response.status, 201);
  assert.equal((await json(response)).job.status, "queued");
  assert.equal(inserted.length, 1);
  assert.match(inserted[0].sql, /INSERT INTO publish_jobs/);
});

test("social library, publishing history, retry, analytics, and destructive routes dispatch safely", async () => {
  const MEDIA = { async put() {}, async get() { return { body: new Uint8Array([1, 2, 3]) }; }, async delete() {} };
  const DB = { prepare(sql) { const statement = {
    async all() { return { results: [] }; },
    async first() {
      if (sql.includes("object_key,title,mime_type")) return { object_key: "videos/test.mp4", title: "A story", mime_type: "video/mp4", size_bytes: 3 };
      if (sql.includes("SELECT object_key FROM media_assets")) return { object_key: "videos/test.mp4" };
      if (sql.includes("COUNT(*)")) return { total: 0 };
      return null;
    },
    async run() { return { meta: { changes: sql.includes("UPDATE publish_jobs SET status='queued'") ? 0 : 1 } }; },
  }; return { ...statement, bind() { return statement; } }; } };
  const env = { APP_API_TOKEN: token, DB, MEDIA };
  for (const path of ["/api/social/accounts", "/api/social/media", "/api/social/jobs", "/api/social/analytics"]) {
    assert.equal((await worker.fetch(request(path), env)).status, 200, path);
  }
  assert.deepEqual((await json(await worker.fetch(request("/api/social/analytics/sync", { method: "POST" }), env))).synced, []);
  assert.equal((await worker.fetch(request("/api/social/analytics/recommendations", { method: "POST" }), { ...env, AI: { run() {} } })).status, 409);
  assert.equal((await worker.fetch(request("/api/social/jobs/job-1/retry", { method: "POST" }), env)).status, 409);
  assert.equal((await worker.fetch(request("/api/social/accounts/account-1", { method: "DELETE" }), env)).status, 200);
  const download = await worker.fetch(request("/api/social/media/media-1/download"), env);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-disposition"), 'attachment; filename="A story.mp4"');
  assert.equal((await worker.fetch(request("/api/social/media/media-1", { method: "DELETE" }), env)).status, 200);
  assert.equal((await worker.fetch(request("/api/social/callback?provider=youtube&state=invalid&code=unused"), { DB: { prepare() { const statement = { async first() { return null; } }; return { ...statement, bind() { return statement; } }; } } })).status, 400);
});

test("scheduled publishing handler is registered and tolerates an empty due queue", async () => {
  const tasks = [];
  worker.scheduled({}, { DB: { prepare() { return { bind() { return { async all() { return { results: [] }; } }; } }; } } }, { waitUntil(task) { tasks.push(task); } });
  assert.equal(tasks.length, 1);
  await Promise.all(tasks);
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
