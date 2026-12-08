import { handleAsNodeRequest } from "cloudflare:node";
import { configureRuntime } from "../../server.js";

export async function onRequest({ request, env }) {
  const databaseUrl = env.HYPERDRIVE?.connectionString;
  if (!databaseUrl) {
    return Response.json(
      { ok: false, error: "Hyperdrive binding HYPERDRIVE is not configured." },
      { status: 503 }
    );
  }

  configureRuntime({
    databaseUrl,
    allowedOrigin: env.ALLOWED_ORIGIN || "https://vitrano-storefront.pages.dev",
    adminApiToken: env.ADMIN_API_TOKEN || "",
    openAdminAccess: false
  });

  return handleAsNodeRequest(3000, request);
}
