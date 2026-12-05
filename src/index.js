import { handleSocial, scheduledSocial } from "./social.js";

const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const MAX_BODY_BYTES = 12_000;

function jsonError(message, status = 400) {
  return Response.json({ ok: false, error: message }, { status });
}

function corsHeaders(request) {
  const origin = request.headers.get("origin");
  const url = new URL(request.url);
  // The UI is same-origin. Allow local Wrangler development; never reflect arbitrary origins.
  const allowed = origin && (origin === url.origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  return allowed ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin" } : {};
}

function withCors(response, request) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request))) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function isAuthorized(request, env) {
  const expected = env.APP_API_TOKEN;
  const supplied = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (typeof expected !== "string" || !expected || typeof supplied !== "string") return false;
  // Compare all characters to avoid returning early on a matching prefix.
  let difference = expected.length ^ supplied.length;
  const length = Math.max(expected.length, supplied.length);
  for (let i = 0; i < length; i++) difference |= (expected.charCodeAt(i) || 0) ^ (supplied.charCodeAt(i) || 0);
  return difference === 0;
}

async function readJson(request) {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return { error: "Content-Type must be application/json.", status: 415 };
  }
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_BODY_BYTES) return { error: "Request body is too large.", status: 413 };
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return { error: "Request body is too large.", status: 413 };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Request body must be a JSON object.", status: 400 };
    return { value };
  } catch {
    return { error: "Request body must be valid JSON.", status: 400 };
  }
}

function aiError(error, kind) {
  // Log only a generic category. Provider errors can contain request metadata.
  console.error(`${kind} generation failed`, error instanceof Error ? error.name : "unknown error");
  return jsonError(`${kind} generation failed. Check Workers AI availability, account access, and usage limits.`, 502);
}

async function generateStory(body, env) {
  const idea = typeof body.idea === "string" ? body.idea.trim() : "";
  const audience = typeof body.audience === "string" ? body.audience.trim() : "general Roblox fans";
  const language = typeof body.language === "string" ? body.language.trim() : "English";
  const requestedDuration = body.duration_seconds === undefined ? 45 : Number(body.duration_seconds);
  if (!idea || idea.length > 1500) return jsonError("Provide an idea between 1 and 1500 characters.");
  if (audience.length > 120) return jsonError("Audience must be 120 characters or fewer.");
  if (!language || language.length > 40) return jsonError("Language must be between 1 and 40 characters.");
  if (!Number.isInteger(requestedDuration) || requestedDuration < 20 || requestedDuration > 90) {
    return jsonError("duration_seconds must be a whole number between 20 and 90.");
  }
  if (!env.AI?.run) return jsonError("Server setup incomplete: Workers AI binding is unavailable.", 503);
  try {
    const result = await env.AI.run(MODEL, {
      messages: [
        { role: "system", content: [
          "You are a creative short-form Roblox story writer.",
          "Create original, fast-paced, family-friendly stories suitable for vertical videos.",
          "Return valid JSON only, with no markdown fences.",
          'Use this structure: {"title":"...","hook":"...","duration_seconds":45,"scenes":[{"scene":1,"visual":"...","voiceover":"...","on_screen_text":"...","duration_seconds":5}],"ending":"...","caption":"...","hashtags":["..."]}',
          "Make the first two seconds attention-grabbing. Keep scene visuals practical for Roblox-style gameplay or animation. Do not claim a story is based on a real event."
        ].join(" ") },
        { role: "user", content: `Story idea: ${idea}\nTarget audience: ${audience || "general Roblox fans"}\nWrite all story text in: ${language}\nTarget duration: ${requestedDuration} seconds. Create a complete scene-by-scene short video script.` }
      ], max_tokens: 1800, temperature: 0.8
    });
    const content = result?.choices?.[0]?.message?.content ?? result?.response;
    if (typeof content !== "string" || !content.trim()) return jsonError("The AI model returned an empty response. Try again.", 502);
    let script;
    try {
      script = JSON.parse(content);
      if (!script || Array.isArray(script) || typeof script !== "object") throw new Error("Expected JSON object");
    } catch {
      return jsonError("The AI model returned an invalid story format. Try again.", 502);
    }
    return Response.json({ ok: true, model: MODEL, script });
  } catch (error) {
    return aiError(error, "Story");
  }
}

async function generateImage(body, env) {
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt || prompt.length > 1800) return jsonError("Provide an image prompt between 1 and 1800 characters.");
  if (!env.AI?.run) return jsonError("Server setup incomplete: Workers AI binding is unavailable.", 503);
  try {
    const result = await env.AI.run(IMAGE_MODEL, {
      prompt: `Vertical 9:16 composition for a family-friendly Roblox-style 3D story video. Blocky toy-like game characters, expressive faces, polished colorful game environment, cinematic lighting, clear central action, consistent Roblox-inspired visual language. No text, captions, or logos. Scene description: ${prompt}`,
      steps: 4
    });
    if (typeof result?.image !== "string" || !result.image) return jsonError("The image model returned no image. Try again later.", 502);
    let bytes;
    try {
      const binary = atob(result.image);
      bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    } catch {
      return jsonError("The image model returned an invalid image. Try again later.", 502);
    }
    return new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "X-Image-Model": IMAGE_MODEL } });
  } catch (error) {
    return aiError(error, "Image");
  }
}

async function generateSpeech(body, env) {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const speaker = typeof body.speaker === "string" ? body.speaker : "athena";
  const speakers = new Set(["angus", "asteria", "arcas", "orion", "orpheus", "athena", "luna", "zeus", "perseus", "helios", "hera", "stella"]);
  if (!text || text.length > 5000) return jsonError("Provide narration between 1 and 5000 characters.");
  if (!speakers.has(speaker)) return jsonError("Choose a supported narration voice.");
  if (!env.AI?.run) return jsonError("Server setup incomplete: Workers AI binding is unavailable.", 503);
  try {
    const response = await env.AI.run("@cf/deepgram/aura-1", { text, speaker, encoding: "mp3" }, { returnRawResponse: true });
    if (!(response instanceof Response) || !response.body) return jsonError("The speech model returned no audio. Try again later.", 502);
    return new Response(response.body, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "X-Audio-Model": "@cf/deepgram/aura-1" } });
  } catch (error) {
    return aiError(error, "Speech");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let response;
    if (url.pathname === "/health") {
      response = Response.json({ ok: true, service: "ai-social-media-studio", status: "content-production-and-social-publishing", configured: { apiToken: Boolean(env.APP_API_TOKEN), workersAI: Boolean(env.AI?.run), assets: Boolean(env.ASSETS), database: Boolean(env.DB?.prepare), mediaStorage: Boolean(env.MEDIA?.put) }, endpoints: ["/health", "/api/story", "/api/scene-image", "/api/speech", "/api/social/*"] });
    } else if (url.pathname === "/" || url.pathname === "/index.html") {
      if (request.method !== "GET" && request.method !== "HEAD") response = jsonError("Use GET for the web interface.", 405);
      else if (env.ASSETS) response = await env.ASSETS.fetch(request);
      else response = new Response(request.method === "HEAD" ? null : HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
    } else if (env.ASSETS && (request.method === "GET" || request.method === "HEAD") && !url.pathname.startsWith("/api/")) {
      response = await env.ASSETS.fetch(request);
    } else if (["/api/story", "/api/scene-image", "/api/speech"].includes(url.pathname)) {
      if (request.method !== "POST") response = jsonError("Use POST with a JSON body.", 405);
      else if (!env.APP_API_TOKEN) response = jsonError("Server setup incomplete: APP_API_TOKEN secret is not configured.", 503);
      else if (!isAuthorized(request, env)) response = jsonError("Unauthorized.", 401);
      else {
        const parsed = await readJson(request);
        if (parsed.error) response = jsonError(parsed.error, parsed.status);
        else if (url.pathname === "/api/story") response = await generateStory(parsed.value, env);
        else if (url.pathname === "/api/scene-image") response = await generateImage(parsed.value, env);
        else response = await generateSpeech(parsed.value, env);
      }
    } else if (url.pathname.startsWith("/api/social/")) response = await handleSocial(request, env);
    else response = jsonError("Not found.", 404);
    return withCors(response, request);
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(scheduledSocial(env));
  },
};

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#11111b"><title>AI Social Media Studio</title><style>
:root{color-scheme:dark;--bg:#11111b;--panel:#1b1b29;--line:#343447;--text:#f4f1ff;--muted:#a9a6bd;--accent:#a78bfa;--pink:#f472b6}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 10% 0%,#302653 0,transparent 45%),var(--bg);color:var(--text);font:16px/1.55 ui-sans-serif,system-ui,sans-serif}.shell{max-width:1040px;margin:auto;padding:38px 22px 70px}.brand{color:var(--accent);font-size:.8rem;font-weight:800;letter-spacing:.14em;text-transform:uppercase}h1{font-size:clamp(2rem,6vw,3.8rem);line-height:1.07;margin:.45rem 0}.intro{color:var(--muted);max-width:650px;margin:0 0 25px}.auth,.card{background:#1b1b29eF;border:1px solid var(--line);border-radius:18px;padding:22px;margin:18px 0;box-shadow:0 16px 45px #0002}label{display:block;font-size:.9rem;font-weight:650;margin:14px 0 7px}input,textarea,select{width:100%;border:1px solid var(--line);border-radius:10px;padding:12px;background:#11111b;color:var(--text);font:inherit}textarea{min-height:95px;resize:vertical}input:focus,textarea:focus,select:focus{outline:2px solid var(--accent);outline-offset:1px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}.split{display:grid;grid-template-columns:1fr 1fr;gap:10px}button{border:0;border-radius:10px;background:linear-gradient(110deg,var(--accent),var(--pink));color:#191323;font-weight:800;font-size:.95rem;padding:12px 16px;cursor:pointer;margin-top:15px}button:disabled{opacity:.6;cursor:wait}.hint,.status{color:var(--muted);font-size:.88rem}.status{min-height:1.4em;margin-top:10px}.result{white-space:pre-wrap;overflow-wrap:anywhere}.scene{border-top:1px solid var(--line);padding:14px 0}.scene h3{margin:0 0 4px}.scene p{margin:4px 0}.preview{display:block;max-width:min(100%,430px);max-height:620px;margin:20px auto 0;border-radius:14px}.hidden{display:none}#storyOutput,#imageOutput{margin-top:18px}.error{color:#fda4af}.success{color:#86efac}.foot{font-size:.82rem;color:var(--muted);margin-top:25px}@media(max-width:720px){.grid{grid-template-columns:1fr}.shell{padding:27px 15px 50px}.auth,.card{padding:17px}}
</style></head><body><main class="shell"><div class="brand">Create · Script · Visualize</div><h1>AI Social Media Studio</h1><p class="intro">Turn a Roblox story idea into a scene-by-scene short video script, then create a matching scene image with Cloudflare Workers AI.</p><section class="auth"><label for="token">API access token</label><input id="token" type="password" autocomplete="off" placeholder="Enter your configured Worker token"><p class="hint">The token stays in this browser tab and is sent only to this Worker.</p></section><div class="grid"><section class="card"><h2>Story generator</h2><form id="storyForm"><label for="idea">Story idea</label><textarea id="idea" maxlength="1500" required placeholder="A noob discovers a secret door under the school... "></textarea><div class="split"><div><label for="audience">Audience</label><input id="audience" maxlength="120" value="Roblox fans"></div><div><label for="duration">Duration (seconds)</label><select id="duration"><option>30</option><option selected>45</option><option>60</option><option>90</option></select></div></div><button id="storyButton">Generate story</button><div class="status" id="storyStatus" role="status" aria-live="polite"></div><article id="storyOutput" class="hidden"></article></form></section><section class="card"><h2>Scene image</h2><form id="imageForm"><label for="prompt">Scene description</label><textarea id="prompt" maxlength="1800" required placeholder="Describe one visual moment from the story..."></textarea><button id="imageButton">Generate image</button><div class="status" id="imageStatus" role="status" aria-live="polite"></div><div id="imageOutput" class="hidden"><img id="preview" class="preview" alt="Generated story scene"><a id="download" download="story-scene.jpg">Download image</a></div></form></section></div><p class="foot">Generated content may need editing before publishing. Requests require the API token configured by the Worker owner.</p></main><script>
const $=id=>document.getElementById(id);function setStatus(id,text,kind=""){const el=$(id);el.textContent=text;el.className="status "+kind}async function api(path,data){const response=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+$("token").value},body:JSON.stringify(data)});if(!response.ok){let message="Request failed ("+response.status+")";try{message=(await response.json()).error||message}catch{}throw new Error(message)}return response}
$("storyForm").addEventListener("submit",async event=>{event.preventDefault();const button=$("storyButton");button.disabled=true;$("storyOutput").classList.add("hidden");setStatus("storyStatus","Generating story…");try{const response=await api("/api/story",{idea:$("idea").value,audience:$("audience").value,duration_seconds:Number($("duration").value)});const data=await response.json();if(!data.ok)throw new Error(data.error||"Story generation failed.");renderStory(data.script);setStatus("storyStatus","Story ready · "+data.model,"success")}catch(error){setStatus("storyStatus",error.message,"error")}finally{button.disabled=false}});
function renderStory(script){const output=$("storyOutput");output.replaceChildren();if(script.raw_script){output.textContent=script.raw_script}else{const title=document.createElement("h2");title.textContent=script.title||"Generated story";output.append(title);if(script.hook){const hook=document.createElement("p");hook.textContent="Hook: "+script.hook;output.append(hook)}for(const scene of Array.isArray(script.scenes)?script.scenes:[]){const section=document.createElement("section");section.className="scene";const heading=document.createElement("h3");heading.textContent="Scene "+(scene.scene??"");const visual=document.createElement("p");visual.textContent="Visual: "+(scene.visual||"");const voice=document.createElement("p");voice.textContent="Voiceover: "+(scene.voiceover||"");section.append(heading,visual,voice);if(scene.on_screen_text){const text=document.createElement("p");text.textContent="On-screen: "+scene.on_screen_text;section.append(text)}output.append(section)}if(script.ending){const end=document.createElement("p");end.textContent="Ending: "+script.ending;output.append(end)}if(script.caption){const caption=document.createElement("p");caption.textContent="Caption: "+script.caption;output.append(caption)}if(Array.isArray(script.hashtags)){const tags=document.createElement("p");tags.textContent=script.hashtags.join(" ");output.append(tags)}}output.classList.remove("hidden")}
$("imageForm").addEventListener("submit",async event=>{event.preventDefault();const button=$("imageButton");button.disabled=true;$("imageOutput").classList.add("hidden");setStatus("imageStatus","Generating image… this may take a moment.");try{const response=await api("/api/scene-image",{prompt:$("prompt").value});const blob=await response.blob();const objectUrl=URL.createObjectURL(blob);$("preview").src=objectUrl;$("download").href=objectUrl;$("imageOutput").classList.remove("hidden");setStatus("imageStatus","Image ready · "+(response.headers.get("X-Image-Model")||"Workers AI"),"success")}catch(error){setStatus("imageStatus",error.message,"error")}finally{button.disabled=false}});
</script></body></html>`;
