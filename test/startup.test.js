"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");

const script = `
  const http = require("node:http");
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (...args) {
    this.once("listening", () => process.send(this.address().port));
    return listen.apply(this, args);
  };
  const dbPath = require.resolve("./server/db");
  require.cache[dbPath] = { exports: { connectDatabase: () => new Promise((resolve, reject) => {
    process.once("message", (action) => {
      process.disconnect();
      if (action === "fail") reject(new Error("erro de conexão de teste"));
      else resolve({ client: { close: async () => {} }, db: {} });
    });
  }) } };
  const appPath = require.resolve("./server/app");
  require.cache[appPath] = { exports: { createApp: () => (req, res) => res.end("pronta") } };
  require("./server/index");
`;

async function start(t) {
  const child = spawn(process.execPath, ["-e", script], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PORT: "0", ALLOWED_ORIGINS: "http://localhost:5500", TRUST_PROXY: "0" },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  const exit = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  });
  const [port] = await once(child, "message");
  return { child, exit, url: `http://127.0.0.1:${port}` };
}

test("responde 503 enquanto o banco conecta e atende após a inicialização", async (t) => {
  const { child, url } = await start(t);
  const pending = await fetch(url);
  assert.equal(pending.status, 503);
  assert.deepEqual(await pending.json(), { error: "API em inicialização." });
  const ready = once(child.stdout, "data");
  child.send("success");
  await ready;
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "pronta");
});

test("encerra com erro quando a conexão com o banco falha", async (t) => {
  const { child, exit, url } = await start(t);
  assert.equal((await fetch(url)).status, 503);
  const errorOutput = once(child.stderr, "data");
  child.send("fail");
  assert.match(String((await errorOutput)[0]), /erro de conexão de teste/);
  const [code] = await exit;
  assert.equal(code, 1);
});
