"use strict";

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
  const { client, db } = await connectDatabase();
  const server = createApp(db, origins, proxy).listen(process.env.PORT || 3000, () => console.log("API iniciada."));
  server.on("error", async (error) => { console.error("Falha ao iniciar a API:", error); await client.close(); process.exitCode = 1; });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => server.close(async () => { await client.close(); process.exit(0); }));
  }
}

main().catch((error) => { console.error("Falha ao iniciar a API:", error.message); process.exitCode = 1; });
