"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { MongoClient } = require("mongodb");
const { connectDatabase } = require("../server/db");
const { createApp } = require("../server/app");
const { hashToken } = require("../server/auth");

test("persistência real de pedido, prazo, mensagens e nota fiscal", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const requester = "1".repeat(64), supplier = "2".repeat(64);
  await db.collection("users").insertMany([
    { username: "ana", role: "solicitador" },
    { username: "loja", role: "fornecedor", supplierCode: "a".repeat(16) }
  ]);
  await db.collection("sessions").insertMany([
    { username: "ana", tokenHash: hashToken(requester), expiresAt: new Date(Date.now() + 60000) },
    { username: "loja", tokenHash: hashToken(supplier), expiresAt: new Date(Date.now() + 60000) }
  ]);
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, token, method = "GET", body) => fetch(base + path, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}) },
    body: body && !(body instanceof FormData) ? JSON.stringify(body) : body
  });
  const data = { data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Pedido", fornecedor: "Loja",
    codigo_fornecedor: "a".repeat(16), AF: "", itens: [{ descricao: "Item", quantidade: 5, quantidade_entregue: 2, valor_unitario: 3 }],
    novos_comentarios: [] };
  const createdResponse = await request("/api/orders", requester, "POST", data);
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.id, "PED-000001");
  const deadline = await request(`/api/orders/${created.id}/deadline`, supplier, "PATCH", { data_entrega: "2027-01-03", versao: 1 });
  assert.equal(deadline.status, 200);
  const comment = await request(`/api/orders/${created.id}/comments`, supplier, "POST", { texto: "Entregue" });
  assert.equal(comment.status, 201);
  const form = new FormData();
  form.append("file", new Blob(["conteúdo da nota"]), "nota.pdf");
  const upload = await request(`/api/orders/${created.id}/invoices`, supplier, "POST", form);
  assert.equal(upload.status, 201);
  const invoice = await upload.json();
  const download = await request(`/api/orders/${created.id}/invoices/${invoice.id}`, requester);
  assert.equal(await download.text(), "conteúdo da nota");
  const secondClient = new MongoClient(process.env.TEST_MONGODB_URI);
  await secondClient.connect();
  try {
    const stored = await secondClient.db(process.env.MONGODB_DB).collection("orders").findOne({ id: created.id });
    assert.equal(stored.data_entrega, "2027-01-03");
    assert.equal(stored.comentarios[0].texto, "Entregue");
    assert.equal(stored.versao, 3);
  } finally { await secondClient.close(); }
});
