import { createServer } from "node:http";
import { handle, importSigaCatalog } from "./server.js";

const port = Number(process.env.PORT || 3000);
const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error("Unhandled VITRANO API error:", error);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Помилка сервера." }));
  });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`VITRANO API listening on ${port}`);
  if (process.env.SIGA_IMPORT_ON_START === "true") {
    importSigaCatalog()
      .then((result) => console.log("SIGA_IMPORT_RESULT " + JSON.stringify(result)))
      .catch((error) => console.error("SIGA_IMPORT_FAILED " + error.message));
  }
});
