import pg from "pg";
import { handle, configureRuntime } from "../../server.js";

const { Client } = pg;

export async function onRequest({ request, env }) {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (typeof connectionString !== "string" || !connectionString) {
    return Response.json(
      { ok: false, error: "Hyperdrive binding HYPERDRIVE is not configured." },
      { status: 503 }
    );
  }

  configureRuntime({
    allowedOrigin: env.ALLOWED_ORIGIN || "https://vitrano-storefront-git.pages.dev",
    adminApiToken: env.ADMIN_API_TOKEN || "",
    openAdminAccess: false,
    telegramEvents: env.TELEGRAM_EVENTS || null,
    vapidPublicKey: env.VAPID_PUBLIC_KEY || ''
  });

  // Cloudflare recommends a pg.Client per request; Hyperdrive manages the
  // underlying connection pool. Do not use a long-lived pg.Pool in Workers.
  const databaseClient = new Client({ connectionString });
  try {
    await databaseClient.connect();

    const incomingUrl = new URL(request.url);
    const headers = Object.fromEntries(request.headers.entries());
    const req = {
      method: request.method,
      url: incomingUrl.pathname + incomingUrl.search,
      headers,
      socket: { remoteAddress: request.headers.get("cf-connecting-ip") || "unknown" },
      async *[Symbol.asyncIterator]() {
        if (request.body) yield await request.text();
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

    await handle(req, res, databaseClient);
    return new Response(responseBody || null, { status: statusCode, headers: responseHeaders });
  } catch (error) {
    console.error("Cloudflare database/API request failed:", error.message);
    return Response.json(
      { ok: false, error: "Сервер тимчасово не може підключитися до бази даних." },
      { status: 503 }
    );
  } finally {
    await databaseClient.end().catch((error) => {
      console.error("Cloudflare database connection close failed:", error.message);
    });
  }
}
