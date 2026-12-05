const MODEL = "@cf/google/gemma-4-26b-a4b-it";

function jsonError(message, status = 400) {
  return Response.json({ ok: false, error: message }, { status });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "ai-social-media-studio",
        status: "ai-script-module",
        endpoints: ["/health", "/api/story"]
      });
    }

    if (url.pathname === "/api/story") {
      if (request.method !== "POST") {
        return jsonError("Use POST with a JSON body.", 405);
      }

      if (!env.APP_API_TOKEN) {
        return jsonError("Server setup incomplete: APP_API_TOKEN secret is not configured.", 503);
      }

      const auth = request.headers.get("authorization") || "";
      if (auth !== `Bearer ${env.APP_API_TOKEN}`) {
        return jsonError("Unauthorized.", 401);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return jsonError("Request body must be valid JSON.");
      }

      const idea = typeof body.idea === "string" ? body.idea.trim() : "";
      const audience = typeof body.audience === "string" ? body.audience.trim() : "general Roblox fans";
      const duration = Number.isInteger(body.duration_seconds)
        ? Math.min(Math.max(body.duration_seconds, 20), 90)
        : 45;

      if (!idea || idea.length > 1500) {
        return jsonError("Provide an idea between 1 and 1500 characters.");
      }

      try {
        const result = await env.AI.run(MODEL, {
          messages: [
            {
              role: "system",
              content: [
                "You are a creative short-form Roblox story writer.",
                "Create original, fast-paced, family-friendly stories suitable for vertical videos.",
                "Return valid JSON only, with no markdown fences.",
                "Use this exact structure:",
                '{"title":"...","hook":"...","duration_seconds":45,"scenes":[{"scene":1,"visual":"...","voiceover":"...","on_screen_text":"...","duration_seconds":5}],"ending":"...","caption":"...","hashtags":["..."]}',
                "Make the first 2 seconds attention-grabbing.",
                "Keep scene visuals practical for Roblox-style gameplay or animation.",
                "Do not claim a story is based on a real event."
              ].join(" ")
            },
            {
              role: "user",
              content: `Story idea: ${idea}\nTarget audience: ${audience}\nTarget duration: ${duration} seconds. Create a complete scene-by-scene short video script.`
            }
          ],
          max_tokens: 1800,
          temperature: 0.8
        });

        const content = result?.choices?.[0]?.message?.content;
        if (!content) {
          return jsonError("The AI model returned an empty response. Try again.", 502);
        }

        let script;
        try {
          script = JSON.parse(content);
        } catch {
          script = { raw_script: content, note: "The model response was not valid JSON." };
        }

        return Response.json({
          ok: true,
          model: MODEL,
          script
        });
      } catch (error) {
        return jsonError("AI generation failed. Check Workers AI availability and daily limits.", 502);
      }
    }

    return Response.json({
      name: "AI Social Media Studio",
      status: "ai-script-module",
      endpoints: {
        health: "/health",
        generate_story: "POST /api/story"
      }
    });
  }
};
