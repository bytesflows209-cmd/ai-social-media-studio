export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "ai-social-media-studio",
        status: "starter",
        message: "Worker is running. Automation modules are not configured yet."
      });
    }

    return Response.json({
      name: "AI Social Media Studio",
      status: "starter",
      endpoints: {
        health: "/health"
      }
    });
  }
};
