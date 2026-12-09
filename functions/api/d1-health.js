// Read-only connectivity probe for the VITRANO D1 binding.
// Does not expose table names, row counts, or customer/store data.
export async function onRequest({ env }) {
  const db = env.VITRANO_DB;
  if (!db) {
    return Response.json(
      { ok: false, error: "D1 binding VITRANO_DB is not configured." },
      { status: 503, headers: { "cache-control": "no-store" } }
    );
  }

  try {
    await db.prepare("SELECT 1 AS ok").first();
    return Response.json(
      { ok: true, database: "VITRANO D1 connected" },
      { headers: { "cache-control": "no-store" } }
    );
  } catch (error) {
    console.error("VITRANO D1 health check failed:", error?.message || error);
    return Response.json(
      { ok: false, error: "D1 is not available." },
      { status: 503, headers: { "cache-control": "no-store" } }
    );
  }
}
