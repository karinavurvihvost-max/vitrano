import { handle, configureRuntime } from "../../server.js";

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
    allowedOrigin: env.ALLOWED_ORIGIN || "https://vitrano-storefront-git.pages.dev",
    adminApiToken: env.ADMIN_API_TOKEN || "",
    openAdminAccess: false
  });

  const incomingUrl = new URL(request.url);
  const headers = Object.fromEntries(request.headers.entries());
  const req = {
    method: request.method,
    url: incomingUrl.pathname + incomingUrl.search,
    headers,
    socket: { remoteAddress: request.headers.get("cf-connecting-ip") || "unknown" },
    async *[Symbol.asyncIterator]() {
      if (request.body) {
        yield await request.text();
      }
    }
  };

  let statusCode = 200;
  let responseHeaders = {};
  let responseBody = "";
  const res = {
    __corsOrigin: undefined,
    writeHead(status, headers = {}) {
      statusCode = status;
      responseHeaders = { ...responseHeaders, ...headers };
      return this;
    },
    setHeader(name, value) {
      responseHeaders[name.toLowerCase()] = value;
      return this;
    },
    end(body = "") {
      responseBody = body;
      return this;
    }
  };

  await handle(req, res);
  return new Response(responseBody || null, { status: statusCode, headers: responseHeaders });
}
