const PROVIDERS = new Set(["youtube", "instagram", "facebook"]);
const OAUTH_PROVIDERS = new Set(["youtube", "meta"]);
const MAX_UPLOAD = 256 * 1024 * 1024;
const now = () => Math.floor(Date.now() / 1000);
const reply = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

function authorized(request, env) {
  const expected = env.APP_API_TOKEN;
  const supplied = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (typeof expected !== "string" || !expected || typeof supplied !== "string") return false;
  let diff = expected.length ^ supplied.length;
  for (let i = 0, n = Math.max(expected.length, supplied.length); i < n; i++) diff |= (expected.charCodeAt(i) || 0) ^ (supplied.charCodeAt(i) || 0);
  return diff === 0;
}
function dbRequired(env) {
  if (!env.DB?.prepare) throw new Error("D1 binding DB is not configured.");
}
function mediaRequired(env) {
  if (!env.MEDIA?.put) throw new Error("R2 binding MEDIA is not configured.");
}
async function jsonBody(request, limit = 12_000) {
  if (!(request.headers.get("content-type") || "").toLowerCase().includes("application/json")) return null;
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > limit) return null;
  try { const value = JSON.parse(text); return value && typeof value === "object" && !Array.isArray(value) ? value : null; }
  catch { return null; }
}
function uuid() { return crypto.randomUUID(); }
function encode64(bytes) { let binary = ""; for (const b of bytes) binary += String.fromCharCode(b); return btoa(binary); }
function decode64(value) { return Uint8Array.from(atob(value), (char) => char.charCodeAt(0)); }
async function keyFor(env) {
  if (!/^[0-9a-f]{64}$/i.test(env.TOKEN_ENCRYPTION_KEY || "")) throw new Error("TOKEN_ENCRYPTION_KEY must be 64 hexadecimal characters.");
  const raw = Uint8Array.from(env.TOKEN_ENCRYPTION_KEY.match(/../g), (byte) => parseInt(byte, 16));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
async function encrypt(env, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyFor(env), new TextEncoder().encode(JSON.stringify(value)));
  return `${encode64(iv)}.${encode64(new Uint8Array(cipher))}`;
}
async function decrypt(env, value) {
  const [iv, cipher] = String(value).split(".");
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode64(iv) }, await keyFor(env), decode64(cipher));
  return JSON.parse(new TextDecoder().decode(clear));
}
function providerConfig(env, provider) {
  if (provider === "youtube" && env.YOUTUBE_CLIENT_ID && env.YOUTUBE_CLIENT_SECRET) return { id: env.YOUTUBE_CLIENT_ID, secret: env.YOUTUBE_CLIENT_SECRET };
  if ((provider === "meta" || provider === "instagram" || provider === "facebook") && env.META_APP_ID && env.META_APP_SECRET) return { id: env.META_APP_ID, secret: env.META_APP_SECRET };
  return null;
}
function callbackUrl(request, provider) { return `${new URL(request.url).origin}/api/social/callback?provider=${provider}`; }
function platformFor(provider) { return provider === "youtube" ? "youtube" : "meta"; }

async function oauthStart(request, env) {
  const body = await jsonBody(request);
  const provider = body?.provider;
  if (!PROVIDERS.has(provider)) return reply({ ok: false, error: "provider must be youtube, instagram, or facebook." }, 400);
  const oauthProvider = platformFor(provider); const config = providerConfig(env, oauthProvider);
  if (!config) return reply({ ok: false, error: `${oauthProvider} OAuth app credentials are not configured.` }, 503);
  dbRequired(env);
  const state = encode64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, "");
  const created = now();
  await env.DB.prepare("INSERT INTO oauth_states(state,provider,created_at,expires_at) VALUES(?,?,?,?)").bind(state, oauthProvider, created, created + 600).run();
  const redirect = callbackUrl(request, oauthProvider); let authUrl;
  if (oauthProvider === "youtube") {
    const params = new URLSearchParams({ client_id: config.id, redirect_uri: redirect, response_type: "code", scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly", access_type: "offline", prompt: "consent", state });
    authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
  } else {
    const params = new URLSearchParams({ client_id: config.id, redirect_uri: redirect, response_type: "code", scope: "pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish,read_insights", state });
    authUrl = `https://www.facebook.com/${env.META_GRAPH_VERSION || "v27.0"}/dialog/oauth?${params}`;
  }
  return reply({ ok: true, authorization_url: authUrl, expires_in: 600 });
}
async function exchangeCode(provider, code, redirect, env) {
  const config = providerConfig(env, provider); const form = new URLSearchParams({ code, client_id: config.id, client_secret: config.secret, redirect_uri: redirect, grant_type: "authorization_code" });
  const endpoint = provider === "youtube" ? "https://oauth2.googleapis.com/token" : `https://graph.facebook.com/${env.META_GRAPH_VERSION || "v27.0"}/oauth/access_token`;
  const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  if (!response.ok) throw new Error(`OAuth code exchange failed (${response.status}).`);
  return response.json();
}
async function saveAccount(env, { provider, externalId, name, token, refreshToken, expiresAt, scopes, metadata }) {
  const id = uuid(); const access = await encrypt(env, { token }); const refresh = refreshToken ? await encrypt(env, { token: refreshToken }) : null; const time = now();
  await env.DB.prepare(`INSERT INTO social_accounts(id,provider,external_id,display_name,access_token,refresh_token,expires_at,scopes,metadata_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider,external_id) DO UPDATE SET display_name=excluded.display_name,access_token=excluded.access_token,refresh_token=COALESCE(excluded.refresh_token,social_accounts.refresh_token),expires_at=excluded.expires_at,scopes=excluded.scopes,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at,revoked_at=NULL`)
    .bind(id, provider, externalId, name, access, refresh, expiresAt || null, scopes || "", JSON.stringify(metadata || {}), time, time).run();
}
async function oauthCallback(request, env) {
  dbRequired(env); const url = new URL(request.url); const provider = url.searchParams.get("provider"); const state = url.searchParams.get("state"); const code = url.searchParams.get("code");
  if (!OAUTH_PROVIDERS.has(provider) || !state) return reply({ ok: false, error: "Invalid OAuth callback." }, 400);
  if (url.searchParams.has("error")) return new Response("Authorization was declined. You may close this page.", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
  const oauthProvider = platformFor(provider);
  const pending = await env.DB.prepare("DELETE FROM oauth_states WHERE state=? AND provider=? AND expires_at>? RETURNING state").bind(state, oauthProvider, now()).first();
  if (!pending || !code) return reply({ ok: false, error: "OAuth state is invalid, expired, or already used." }, 400);
  try {
    const tokenData = await exchangeCode(oauthProvider, code, callbackUrl(request, oauthProvider), env);
    const token = tokenData.access_token; if (!token) throw new Error("OAuth provider did not return an access token.");
    const expiresAt = now() + Number(tokenData.expires_in || 3600); const scope = tokenData.scope || "";
    if (oauthProvider === "youtube") {
      const channels = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { authorization: `Bearer ${token}` } });
      if (!channels.ok) throw new Error(`YouTube account lookup failed (${channels.status}).`);
      const data = await channels.json();
      for (const channel of data.items || []) await saveAccount(env, { provider: "youtube", externalId: channel.id, name: channel.snippet?.title || channel.id, token, refreshToken: tokenData.refresh_token, expiresAt, scopes: scope, metadata: {} });
      if (!data.items?.length) throw new Error("Google authorization returned no YouTube channel.");
    } else {
      const version = env.META_GRAPH_VERSION || "v27.0";
      const longResponse = await fetch(`https://graph.facebook.com/${version}/oauth/access_token?${new URLSearchParams({ grant_type: "fb_exchange_token", client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, fb_exchange_token: token })}`);
      const longData = longResponse.ok ? await longResponse.json() : tokenData;
      const longToken = longData.access_token || token; const longExpiry = now() + Number(longData.expires_in || tokenData.expires_in || 3600);
      const pagesResponse = await fetch(`https://graph.facebook.com/${version}/me/accounts?${new URLSearchParams({ fields: "id,name,access_token,instagram_business_account{id,username}", access_token: longToken })}`);
      if (!pagesResponse.ok) throw new Error(`Meta page lookup failed (${pagesResponse.status}).`);
      const pages = await pagesResponse.json();
      for (const page of pages.data || []) {
        if (!page.id || !page.access_token) continue;
        await saveAccount(env, { provider: "facebook", externalId: page.id, name: page.name || page.id, token: page.access_token, expiresAt: longExpiry, scopes: scope, metadata: { page_id: page.id } });
        if (page.instagram_business_account?.id) await saveAccount(env, { provider: "instagram", externalId: page.instagram_business_account.id, name: page.instagram_business_account.username || page.name || page.id, token: page.access_token, expiresAt: longExpiry, scopes: scope, metadata: { page_id: page.id } });
      }
      if (!pages.data?.length) throw new Error("Meta authorization returned no managed Pages. Connect a Page and retry.");
    }
    return new Response(`<!doctype html><title>Account connected</title><p>Account connection finished. You can close this tab and return to AI Social Media Studio.</p><script>window.close()</script>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  } catch (error) {
    console.error("OAuth callback failed", error instanceof Error ? error.message.slice(0, 100) : "unknown");
    return reply({ ok: false, error: error instanceof Error ? error.message : "OAuth connection failed." }, 502);
  }
}
async function accounts(request, env) {
  const rows = await env.DB.prepare("SELECT id,provider,external_id,display_name,scopes,created_at FROM social_accounts WHERE revoked_at IS NULL ORDER BY provider,display_name").all();
  return reply({ ok: true, accounts: rows.results || [] });
}
async function mediaList(env) {
  const rows = await env.DB.prepare("SELECT id,title,mime_type,size_bytes,created_at FROM media_assets ORDER BY created_at DESC").all();
  return reply({ ok: true, media: rows.results || [] });
}
async function downloadMedia(env, id) {
  const item = await env.DB.prepare("SELECT object_key,title,mime_type,size_bytes FROM media_assets WHERE id=?").bind(id).first();
  if (!item) return reply({ ok: false, error: "Video not found." }, 404);
  const object = await env.MEDIA.get(item.object_key); if (!object) return reply({ ok: false, error: "Stored video file is missing." }, 404);
  const filename = `${item.title.replace(/[\\/\r\n\"\x00-\x1f]/g, "_").slice(0, 120) || "video"}.mp4`;
  return new Response(object.body, { headers: { "Content-Type": item.mime_type, "Content-Length": String(item.size_bytes), "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "private, no-store" } });
}
async function uploadMedia(request, env) {
  dbRequired(env); mediaRequired(env); const type = (request.headers.get("content-type") || "").split(";")[0].toLowerCase();
  const size = Number(request.headers.get("content-length") || 0);
  if (type !== "video/mp4") return reply({ ok: false, error: "Upload a rendered video/mp4 file." }, 415);
  if (!request.body || !Number.isSafeInteger(size) || size < 1024 || size > MAX_UPLOAD) return reply({ ok: false, error: "Video must be between 1 KB and 256 MB with a valid Content-Length." }, 413);
  const id = uuid(); const objectKey = `videos/${id}.mp4`; const title = (request.headers.get("x-media-title") || "Untitled video").slice(0, 180); const created = now();
  try {
    await env.MEDIA.put(objectKey, request.body, { httpMetadata: { contentType: type }, customMetadata: { id, title } });
    await env.DB.prepare("INSERT INTO media_assets(id,object_key,title,mime_type,size_bytes,created_at) VALUES(?,?,?,?,?,?)").bind(id, objectKey, title, type, size, created).run();
  } catch (error) { await env.MEDIA.delete(objectKey).catch(() => {}); throw error; }
  return reply({ ok: true, media: { id, title, mime_type: type, size_bytes: size, created_at: created } }, 201);
}
async function deleteMedia(env, id) {
  dbRequired(env); const refs = await env.DB.prepare("SELECT COUNT(*) AS total FROM publish_jobs WHERE media_id=? AND status IN ('queued','processing','retry_wait')").bind(id).first();
  if (refs?.total) return reply({ ok: false, error: "This video is attached to an active publishing job." }, 409);
  const history = await env.DB.prepare("SELECT COUNT(*) AS total FROM publish_jobs WHERE media_id=?").bind(id).first();
  if (history?.total) return reply({ ok: false, error: "Keep this video while publishing history references it." }, 409);
  const item = await env.DB.prepare("SELECT object_key FROM media_assets WHERE id=?").bind(id).first(); if (!item) return reply({ ok: false, error: "Video not found." }, 404);
  await env.MEDIA.delete(item.object_key); await env.DB.prepare("DELETE FROM media_assets WHERE id=?").bind(id).run(); return reply({ ok: true });
}
async function createJob(request, env) {
  const body = await jsonBody(request); const provider = body?.provider; const title = typeof body?.title === "string" ? body.title.trim() : "";
  const description = typeof body?.description === "string" ? body.description.trim() : ""; const accountId = body?.account_id; const mediaId = body?.media_id;
  if (!PROVIDERS.has(provider) || !title || title.length > 100 || description.length > 5000 || typeof accountId !== "string" || typeof mediaId !== "string") return reply({ ok: false, error: "Provide a platform, title (1–100 chars), account_id, and media_id." }, 400);
  const at = body.scheduled_at ? Date.parse(body.scheduled_at) / 1000 : now();
  if (!Number.isFinite(at) || at < now() - 60 || at > now() + 180 * 86400) return reply({ ok: false, error: "scheduled_at must be now or within the next 180 days." }, 400);
  const account = await env.DB.prepare("SELECT id FROM social_accounts WHERE id=? AND provider=? AND revoked_at IS NULL").bind(accountId, provider).first();
  const media = await env.DB.prepare("SELECT id FROM media_assets WHERE id=?").bind(mediaId).first();
  if (!account) return reply({ ok: false, error: "The selected platform account is not connected." }, 404);
  if (!media) return reply({ ok: false, error: "The selected video is not in the media library." }, 404);
  const id = uuid(); const timestamp = now();
  await env.DB.prepare("INSERT INTO publish_jobs(id,provider,account_id,media_id,title,description,scheduled_at,status,next_attempt_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'queued',?,?,?)").bind(id, provider, accountId, mediaId, title, description, Math.floor(at), Math.floor(at), timestamp, timestamp).run();
  return reply({ ok: true, job: { id, provider, status: "queued", scheduled_at: Math.floor(at) } }, 201);
}
async function jobsList(env) {
  const rows = await env.DB.prepare(`SELECT j.id,j.provider,j.title,j.description,j.scheduled_at,j.status,j.attempts,j.external_id,j.error,j.provider_state_json,j.created_at,j.updated_at,a.display_name AS account_name,m.title AS media_title,m.size_bytes
    FROM publish_jobs j JOIN social_accounts a ON a.id=j.account_id JOIN media_assets m ON m.id=j.media_id ORDER BY j.created_at DESC LIMIT 200`).all();
  const jobs = (rows.results || []).map((job) => {
    let progress = null;
    try { const state = JSON.parse(job.provider_state_json || "{}"); if (job.provider === "youtube" && state.upload_session_encrypted) progress = Math.max(0, Math.min(100, Math.floor(100 * Number(state.offset || 0) / job.size_bytes))); } catch { /* omit malformed progress */ }
    const { provider_state_json: _secret, size_bytes: _size, ...visible } = job;
    return { ...visible, upload_progress: progress };
  });
  return reply({ ok: true, jobs });
}
async function retryJob(env, id) {
  const result = await env.DB.prepare("UPDATE publish_jobs SET status='queued',attempts=0,next_attempt_at=?,error=NULL,provider_state_json='{}',updated_at=? WHERE id=? AND status='failed'").bind(now(), now(), id).run();
  if (!result.meta?.changes) return reply({ ok: false, error: "Only failed jobs can be retried; check its current status." }, 409);
  return reply({ ok: true, id, status: "queued" }, 202);
}
async function disconnectAccount(env, id) {
  const active = await env.DB.prepare("SELECT COUNT(*) AS total FROM publish_jobs WHERE account_id=? AND status IN ('queued','processing','retry_wait')").bind(id).first();
  if (active?.total) return reply({ ok: false, error: "Cancel or finish queued publishing jobs before disconnecting this account." }, 409);
  const result = await env.DB.prepare("UPDATE social_accounts SET access_token='',refresh_token=NULL,scopes='',revoked_at=?,updated_at=? WHERE id=? AND revoked_at IS NULL").bind(now(), now(), id).run();
  return result.meta?.changes ? reply({ ok: true }) : reply({ ok: false, error: "Connected account not found." }, 404);
}
function graphUrl(env, path) { return `https://graph.facebook.com/${env.META_GRAPH_VERSION || "v27.0"}/${path}`; }
async function providerJson(response, label) {
  let data = {}; try { data = await response.json(); } catch { /* keep provider response private */ }
  if (!response.ok || data.error || data.success === false) throw new Error(`${label} failed with HTTP ${response.status}.`);
  return data;
}
async function youtubeToken(env, account) {
  let bundle = await decrypt(env, account.access_token);
  if (account.expires_at && account.expires_at < now() + 90 && account.refresh_token) {
    const refresh = (await decrypt(env, account.refresh_token)).token;
    const form = new URLSearchParams({ client_id: env.YOUTUBE_CLIENT_ID, client_secret: env.YOUTUBE_CLIENT_SECRET, refresh_token: refresh, grant_type: "refresh_token" });
    const data = await providerJson(await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form }), "YouTube token refresh");
    bundle = { token: data.access_token }; await env.DB.prepare("UPDATE social_accounts SET access_token=?,expires_at=?,updated_at=? WHERE id=?").bind(await encrypt(env, bundle), now() + Number(data.expires_in || 3600), now(), account.id).run();
  }
  return bundle.token;
}
async function publishYouTube(env, job, account, media, previous) {
  const token = await youtubeToken(env, account); const object = await env.MEDIA.get(media.object_key); if (!object) throw new Error("Video object is missing from R2.");
  let session = previous.upload_session_encrypted ? await decrypt(env, previous.upload_session_encrypted) : null;
  if (!session) {
  const metadata = { snippet: { title: job.title, description: job.description, categoryId: "24" }, status: { privacyStatus: "public" } };
    const init = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=UTF-8", "x-upload-content-type": media.mime_type, "x-upload-content-length": String(media.size_bytes) }, body: JSON.stringify(metadata) });
    if (!init.ok || !init.headers.get("location")) throw new Error(`YouTube upload session failed with HTTP ${init.status}.`);
    const encrypted = await encrypt(env, { url: init.headers.get("location") });
    const state = { upload_session_encrypted: encrypted, offset: 0 };
    await env.DB.prepare("UPDATE publish_jobs SET provider_state_json=?,next_attempt_at=?,updated_at=? WHERE id=?").bind(JSON.stringify(state), now() + 30, now(), job.id).run();
    return { pending: true, externalId: null, state };
  }
  const offset = Math.max(0, Number(previous.offset) || 0); const chunkSize = 8 * 1024 * 1024;
  const length = Math.min(chunkSize, media.size_bytes - offset);
  if (length <= 0) throw new Error("YouTube upload is waiting for final confirmation; retry the job if it remains in this state.");
  const chunk = await env.MEDIA.get(media.object_key, { range: { offset, length } }); if (!chunk) throw new Error("Video range could not be read from R2.");
  const end = offset + length - 1;
  const upload = await fetch(session.url, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": media.mime_type, "content-length": String(length), "content-range": `bytes ${offset}-${end}/${media.size_bytes}` }, body: chunk.body });
  if (upload.status === 308) {
    const accepted = upload.headers.get("range")?.match(/bytes=0-(\d+)/i);
    const nextOffset = accepted ? Number(accepted[1]) + 1 : offset;
    if (nextOffset <= offset || nextOffset > media.size_bytes) throw new Error("YouTube upload did not advance; try again later.");
    return { pending: true, externalId: null, state: { ...previous, offset: nextOffset } };
  }
  const result = await providerJson(upload, "YouTube video upload");
  if (!result.id) throw new Error("YouTube did not confirm a video ID.");
  return { externalId: result.id, state: {} };
}
async function publishInstagram(env, job, account, media, previous) {
  const token = (await decrypt(env, account.access_token)).token; const version = env.META_GRAPH_VERSION || "v27.0";
  const mediaUrl = `${(env.MEDIA_PUBLIC_URL || "").replace(/\/$/, "")}/${media.object_key.split("/").map(encodeURIComponent).join("/")}`;
  if (!env.MEDIA_PUBLIC_URL || !/^https:\/\//.test(env.MEDIA_PUBLIC_URL)) throw new Error("MEDIA_PUBLIC_URL must be a public HTTPS base URL for Instagram video ingestion.");
  if (!previous.container_id) {
    const params = new URLSearchParams({ media_type: "REELS", video_url: mediaUrl, caption: [job.title, job.description].filter(Boolean).join("\n\n"), access_token: token });
    const created = await providerJson(await fetch(graphUrl(env, `${account.external_id}/media`), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: params }), "Instagram Reel container creation");
    if (!created.id) throw new Error("Instagram did not return a media container ID.");
    return { pending: true, externalId: created.id, state: { container_id: created.id } };
  }
  const status = await providerJson(await fetch(graphUrl(env, `${previous.container_id}?fields=status_code&access_token=${encodeURIComponent(token)}`)), "Instagram container status");
  if (status.status_code === "ERROR" || status.status_code === "EXPIRED") throw new Error(`Instagram media container ${status.status_code.toLowerCase()}.`);
  if (status.status_code !== "FINISHED") return { pending: true, externalId: previous.container_id, state: previous };
  const published = await providerJson(await fetch(graphUrl(env, `${account.external_id}/media_publish`), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ creation_id: previous.container_id, access_token: token }) }), "Instagram Reel publish");
  if (!published.id) throw new Error("Instagram did not confirm a published media ID.");
  return { externalId: published.id, state: {} };
}
async function publishFacebook(env, job, account, media) {
  const token = (await decrypt(env, account.access_token)).token; const version = env.META_GRAPH_VERSION || "v27.0";
  const start = await providerJson(await fetch(graphUrl(env, `${account.external_id}/video_reels`), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ upload_phase: "START", access_token: token }) }), "Facebook Reel upload start");
  if (!start.video_id || !start.upload_url) throw new Error("Facebook did not return an upload session.");
  const object = await env.MEDIA.get(media.object_key); if (!object) throw new Error("Video object is missing from R2.");
  const upload = await fetch(start.upload_url, { method: "POST", headers: { authorization: `OAuth ${token}`, offset: "0", file_size: String(media.size_bytes), "content-type": "application/octet-stream" }, body: object.body });
  await providerJson(upload, "Facebook Reel media upload");
  const finish = await providerJson(await fetch(graphUrl(env, `${account.external_id}/video_reels`), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ upload_phase: "FINISH", video_id: start.video_id, video_state: "PUBLISHED", title: job.title, description: job.description, is_ai_generated: "true", access_token: token }) }), "Facebook Reel publish");
  if (!finish.success) throw new Error("Facebook did not confirm Reel publishing.");
  return { externalId: finish.video_id || start.video_id, state: {} };
}
async function publishJob(env, job) {
  mediaRequired(env);
  const account = await env.DB.prepare("SELECT * FROM social_accounts WHERE id=?").bind(job.account_id).first();
  const media = await env.DB.prepare("SELECT * FROM media_assets WHERE id=?").bind(job.media_id).first();
  if (!account || !media) throw new Error("Connected account or stored video no longer exists.");
  let result;
  const previous = JSON.parse(job.provider_state_json || "{}");
  if (job.provider === "youtube") result = await publishYouTube(env, job, account, media, previous);
  else if (job.provider === "instagram") result = await publishInstagram(env, job, account, media, previous);
  else result = await publishFacebook(env, job, account, media);
  if (result.pending) {
    const timestamp = now() + 60;
    await env.DB.prepare("UPDATE publish_jobs SET status='processing',external_id=?,provider_state_json=?,next_attempt_at=?,updated_at=? WHERE id=?").bind(result.externalId, JSON.stringify(result.state), timestamp, now(), job.id).run();
  } else {
    await env.DB.prepare("UPDATE publish_jobs SET status='published',external_id=?,provider_state_json=?,error=NULL,updated_at=? WHERE id=?").bind(result.externalId, JSON.stringify(result.state), now(), job.id).run();
  }
}
async function processDue(env) {
  dbRequired(env); const timestamp = now();
  const due = await env.DB.prepare("SELECT * FROM publish_jobs WHERE status IN ('queued','retry_wait','processing') AND next_attempt_at<=? ORDER BY next_attempt_at LIMIT 8").bind(timestamp).all();
  for (const job of due.results || []) {
    const wasProcessing = job.status === "processing";
    const claim = await env.DB.prepare(`UPDATE publish_jobs SET status='processing',attempts=attempts+?,updated_at=? WHERE id=? AND status IN ('queued','retry_wait','processing') AND next_attempt_at<=?`).bind(wasProcessing ? 0 : 1, timestamp, job.id, timestamp).run();
    if (!claim.meta?.changes) continue;
    job.attempts = Number(job.attempts || 0) + (wasProcessing ? 0 : 1);
    try { await publishJob(env, job); }
    catch (error) {
      const attempts = job.attempts + (wasProcessing ? 1 : 0); const failed = attempts >= 5; const delay = Math.min(3600, 60 * 2 ** Math.max(0, attempts - 1));
      const safeError = (error instanceof Error ? error.message : "Publishing failed").slice(0, 240);
      await env.DB.prepare("UPDATE publish_jobs SET status=?,attempts=?,error=?,next_attempt_at=?,updated_at=? WHERE id=?").bind(failed ? "failed" : "retry_wait", attempts, safeError, timestamp + delay, timestamp, job.id).run();
      console.error("Publish job failed", job.id, safeError);
    }
  }
}
async function syncMetrics(env) {
  dbRequired(env); const recent = await env.DB.prepare("SELECT * FROM publish_jobs WHERE status='published' AND external_id IS NOT NULL ORDER BY updated_at DESC LIMIT 40").all();
  const updated = []; const version = env.META_GRAPH_VERSION || "v27.0";
  for (const job of recent.results || []) {
    try {
      const account = await env.DB.prepare("SELECT * FROM social_accounts WHERE id=?").bind(job.account_id).first();
      if (!account) continue;
      let data;
      if (job.provider === "youtube") {
        const token = await youtubeToken(env, account);
        const response = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(job.external_id)}`, { headers: { authorization: `Bearer ${token}` } });
        const result = await providerJson(response, "YouTube analytics"); data = result.items?.[0]?.statistics || {};
      } else {
        const token = (await decrypt(env, account.access_token)).token;
        const metrics = job.provider === "instagram" ? "views,likes,comments,shares,saved,total_interactions" : "total_video_views,total_video_reactions_by_type_total,video_comment";
        const response = await fetch(graphUrl(env, `${job.external_id}/insights?metric=${encodeURIComponent(metrics)}&access_token=${encodeURIComponent(token)}`));
        const result = await providerJson(response, `${job.provider} analytics`); data = Object.fromEntries((result.data || []).map((item) => [item.name, item.values?.[0]?.value]));
      }
      const get = (...names) => { for (const name of names) if (data[name] !== undefined) { const value = Number(data[name]); return Number.isFinite(value) ? value : null; } return null; };
      const values = [get("viewCount", "views", "total_video_views", "plays"), get("likeCount", "likes", "total_video_reactions_by_type_total"), get("commentCount", "comments", "video_comment"), get("shares"), get("saved")];
      await env.DB.prepare("INSERT INTO analytics_snapshots(job_id,views,likes,comments,shares,saves,raw_json,captured_at) VALUES(?,?,?,?,?,?,?,?)").bind(job.id, ...values, JSON.stringify(data), now()).run();
      updated.push(job.id);
    } catch (error) { console.error("Analytics sync failed", job.id, error instanceof Error ? error.message.slice(0, 120) : "unknown"); }
  }
  return updated;
}
async function analytics(env) {
  const rows = await env.DB.prepare(`SELECT j.id,j.provider,j.title,j.external_id,a.views,a.likes,a.comments,a.shares,a.saves,a.captured_at
    FROM publish_jobs j LEFT JOIN analytics_snapshots a ON a.id=(SELECT id FROM analytics_snapshots WHERE job_id=j.id ORDER BY captured_at DESC LIMIT 1)
    WHERE j.status='published' ORDER BY j.updated_at DESC LIMIT 200`).all();
  return reply({ ok: true, analytics: rows.results || [] });
}
async function recommendations(env) {
  if (!env.AI?.run) return reply({ ok: false, error: "Workers AI binding is unavailable." }, 503);
  const rows = await env.DB.prepare(`SELECT j.provider,j.title,a.views,a.likes,a.comments,a.shares,a.saves FROM publish_jobs j JOIN analytics_snapshots a ON a.id=(SELECT id FROM analytics_snapshots WHERE job_id=j.id ORDER BY captured_at DESC LIMIT 1) WHERE j.status='published' ORDER BY a.captured_at DESC LIMIT 50`).all();
  if (!rows.results?.length) return reply({ ok: false, error: "Sync analytics for at least one published video first." }, 409);
  try {
    const result = await env.AI.run("@cf/google/gemma-4-26b-a4b-it", { messages: [
      { role: "system", content: "Give practical short-form video recommendations from the supplied performance metrics. Do not invent metrics or claim causation. Return concise JSON with summary and actions array." },
      { role: "user", content: JSON.stringify(rows.results) },
    ], max_tokens: 700, temperature: 0.3 });
    return reply({ ok: true, recommendations: result?.choices?.[0]?.message?.content ?? result?.response ?? "" });
  } catch { return reply({ ok: false, error: "Analytics recommendation generation failed." }, 502); }
}
function routeError(error) {
  console.error("Social API failed", error instanceof Error ? error.name : "unknown");
  const setup = error instanceof Error && /not configured|must be/.test(error.message);
  return reply({ ok: false, error: setup ? error.message : "Social operation failed. Check platform permissions, resource setup, and service logs." }, setup ? 503 : 502);
}
export async function handleSocial(request, env) {
  const url = new URL(request.url); const path = url.pathname;
  if (!path.startsWith("/api/social/")) return null;
  if (path === "/api/social/callback" && request.method === "GET") {
    try { return await oauthCallback(request, env); } catch (error) { return routeError(error); }
  }
  if (!authorized(request, env)) return reply({ ok: false, error: "Unauthorized." }, 401);
  try {
    dbRequired(env);
    if (path === "/api/social/connect" && request.method === "POST") return await oauthStart(request, env);
    if (path === "/api/social/accounts" && request.method === "GET") return await accounts(request, env);
    if (path === "/api/social/media" && request.method === "GET") return await mediaList(env);
    if (path === "/api/social/media" && request.method === "POST") return await uploadMedia(request, env);
    const accountMatch = path.match(/^\/api\/social\/accounts\/([\w-]+)$/);
    if (accountMatch && request.method === "DELETE") return await disconnectAccount(env, accountMatch[1]);
    const mediaMatch = path.match(/^\/api\/social\/media\/([\w-]+)$/);
    if (mediaMatch && request.method === "DELETE") return await deleteMedia(env, mediaMatch[1]);
    const mediaDownloadMatch = path.match(/^\/api\/social\/media\/([\w-]+)\/download$/);
    if (mediaDownloadMatch && request.method === "GET") { mediaRequired(env); return await downloadMedia(env, mediaDownloadMatch[1]); }
    if (path === "/api/social/jobs" && request.method === "GET") return await jobsList(env);
    if (path === "/api/social/jobs" && request.method === "POST") return await createJob(request, env);
    const retryMatch = path.match(/^\/api\/social\/jobs\/([\w-]+)\/retry$/);
    if (retryMatch && request.method === "POST") return await retryJob(env, retryMatch[1]);
    if (path === "/api/social/analytics" && request.method === "GET") return await analytics(env);
    if (path === "/api/social/analytics/sync" && request.method === "POST") return reply({ ok: true, synced: await syncMetrics(env) });
    if (path === "/api/social/analytics/recommendations" && request.method === "POST") return await recommendations(env);
    return reply({ ok: false, error: "Not found." }, 404);
  } catch (error) { return routeError(error); }
}
export async function scheduledSocial(env) {
  try { await processDue(env); }
  catch (error) { console.error("Publishing scheduler failed", error instanceof Error ? error.name : "unknown"); }
}
