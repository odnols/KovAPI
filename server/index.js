"use strict";

const http = require("node:http");
const cors = require("cors");
const { connectDatabase } = require("./db");
const { createApp } = require("./app");

async function main() {
  const origins = (process.env.ALLOWED_ORIGINS || "").split(",").map((origin) => origin.trim()).filter(Boolean);
  if (!origins.length || origins.some((origin) => {
    try { return new URL(origin).origin !== origin || !["https:", "http:"].includes(new URL(origin).protocol); }
    catch { return true; }
  })) throw new Error("Configure ALLOWED_ORIGINS com origens HTTP(S) explícitas.");
  const proxy = Number(process.env.TRUST_PROXY || 0);
  if (!Number.isInteger(proxy) || proxy < 0) throw new Error("TRUST_PROXY deve ser um número inteiro não negativo.");

  let app;
  let client;
  let stopping = false;
  const startupCors = cors({ origin: origins });
  const server = http.createServer((req, res) => {
    if (req.url === "/api/health" && req.method === "GET") {
      return startupCors(req, res, () => {
        res.writeHead(app ? 200 : 503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(app ? { ready: true } : { error: "API em inicialização." }));
      });
    }
    if (app) return app(req, res);
    startupCors(req, res, () => {
      res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "5" });
      res.end(JSON.stringify({ error: "API em inicialização." }));
    });
  });
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    await new Promise((resolve) => server.close(resolve));
    if (client) await client.close();
  }
  server.on("error", (error) => {
    console.error("Falha ao iniciar a API:", error.message);
    process.exitCode = 1;
    shutdown().catch((shutdownError) => console.error("Falha ao encerrar a API:", shutdownError.message));
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      shutdown().catch((error) => { console.error("Falha ao encerrar a API:", error.message); process.exitCode = 1; });
    });
  }
  server.listen(process.env.PORT || 3000);
  try {
    const connection = await connectDatabase();
    client = connection.client;
    if (stopping) {
      await client.close();
      return;
    }
    app = createApp(connection.db, origins, proxy);
    console.log("API iniciada.");
  } catch (error) {
    await shutdown();
    throw error;
  }
}

main().catch((error) => { console.error("Falha ao iniciar a API:", error.message); process.exitCode = 1; });
