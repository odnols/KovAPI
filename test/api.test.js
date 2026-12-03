"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { createApp } = require("../server/app");
const { hashPassword, hashToken } = require("../server/auth");

function fakeDatabase() {
  const token = (character) => character.repeat(64);
  const records = {
    users: [
      { username: "ana", role: "solicitador" },
      { username: "bia", role: "comprador" },
      { username: "loja", role: "fornecedor", supplierCode: "a".repeat(16) }
    ],
    sessions: ["ana", "bia", "loja"].map((username, index) => ({
      username, tokenHash: hashToken(token(String(index + 1))), expiresAt: new Date(Date.now() + 60000)
    })),
    orders: ["a", "b"].map((character, index) => ({
      id: `PED-00000${index + 1}`, codigo_fornecedor: character.repeat(16), versao: 1,
      comentarios: [{ texto: "privado", autor: "bia", data: new Date().toISOString() }]
    })),
    invoices: [], counters: [{ _id: "orders", value: 2 }]
  };
  const matches = (item, query) => Object.entries(query).every(([key, value]) => {
    if (value && value.$gt) return item[key] > value.$gt;
    if (value instanceof ObjectId) return String(item[key]) === String(value);
    return item[key] === value;
  });
  const projected = (item, projection) => {
    if (!item) return null;
    const result = { ...item };
    for (const [key, value] of Object.entries(projection || {})) if (value === 0) delete result[key];
    return result;
  };
  const collections = {};
  for (const [name, items] of Object.entries(records)) {
    collections[name] = {
      async findOne(query, options = {}) { return projected(items.find((item) => matches(item, query)), options.projection); },
      find(query, options = {}) {
        return { sort() { return this; }, async toArray() { return items.filter((item) => matches(item, query)).map((item) => projected(item, options.projection)); } };
      },
      async insertOne(item) {
        const _id = new ObjectId();
        items.push({ ...item, _id });
        return { insertedId: _id };
      },
      async deleteOne(query) {
        const index = items.findIndex((item) => matches(item, query));
        if (index >= 0) items.splice(index, 1);
      },
      async findOneAndUpdate(query, update, options = {}) {
        let item = items.find((candidate) => matches(candidate, query));
        if (!item && options.upsert) { item = { ...query }; items.push(item); }
        if (!item) return null;
        Object.assign(item, update.$set || {});
        for (const [key, value] of Object.entries(update.$inc || {})) item[key] = (item[key] || 0) + value;
        for (const [key, value] of Object.entries(update.$push || {})) {
          item[key] = [...(item[key] || []), ...(value.$each || [value])];
        }
        return projected(item, options.projection);
      },
      async updateOne(query, update) {
        const item = await this.findOneAndUpdate(query, update);
        return { matchedCount: item ? 1 : 0 };
      }
    };
  }
  return { db: { collection: (name) => collections[name] }, records, token };
}

async function setup(t) {
  const state = fakeDatabase();
  const server = createApp(state.db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { token, body, ...options } = {}) => fetch(base + path, {
    ...options,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}) },
    body: body && !(body instanceof FormData) ? JSON.stringify(body) : body
  });
  return { ...state, request };
}

const validOrder = {
  data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Pedido", fornecedor: "Loja",
  codigo_fornecedor: "a".repeat(16), AF: "", itens: [{ descricao: "Item", quantidade: 5, quantidade_entregue: 2, valor_unitario: 3 }],
  novos_comentarios: []
};

test("consulta pública exige código e não revela mensagens", async (t) => {
  const { request } = await setup(t);
  assert.equal((await request("/api/orders")).status, 400);
  const response = await request(`/api/orders?code=${"a".repeat(16)}`);
  const orders = await response.json();
  assert.equal(orders.length, 1);
  assert.equal(orders[0].id, "PED-000001");
  assert.equal("comentarios" in orders[0], false);
  assert.equal((await request("/api/orders/PED-000001/invoices")).status, 401);
  assert.equal((await request("/api/orders", { method: "POST", body: validOrder })).status, 401);
});

test("perfil da sessão é informado somente a usuários autenticados", async (t) => {
  const { request, token, records } = await setup(t);
  assert.equal((await request("/api/me")).status, 401);
  assert.deepEqual(await (await request("/api/me", { token: token("1") })).json(), { username: "ana", role: "solicitador" });
  assert.deepEqual(await (await request("/api/me", { token: token("2") })).json(), { username: "bia", role: "comprador" });
  assert.deepEqual(await (await request("/api/me", { token: token("3") })).json(), { username: "loja", role: "fornecedor" });
  records.sessions[0].expiresAt = new Date(0);
  assert.equal((await request("/api/me", { token: token("1") })).status, 401);
});

test("perfis, escopo do fornecedor e conflitos são aplicados na API", async (t) => {
  const { request, token } = await setup(t);
  const supplier = token("3"), requester = token("1"), buyer = token("2");
  const own = await (await request("/api/orders", { token: supplier })).json();
  assert.equal(own.length, 1);
  assert.equal((await request("/api/orders", { method: "POST", token: supplier, body: validOrder })).status, 403);
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: validOrder })).status, 201);
  assert.equal((await request("/api/orders/PED-000001", { method: "PUT", token: requester, body: { ...validOrder, versao: 1 } })).status, 403);
  assert.equal((await request("/api/orders/PED-000001/status", { method: "PATCH", token: requester, body: { status: "concluido", versao: 1 } })).status, 403);
  assert.equal((await request("/api/orders/PED-000002/deadline", { method: "PATCH", token: supplier, body: { data_entrega: "2027-01-01", versao: 1 } })).status, 409);
  assert.equal((await request("/api/orders/PED-000001/deadline", { method: "PATCH", token: buyer, body: { data_entrega: "2027-01-01", versao: 1 } })).status, 403);
  assert.equal((await request("/api/orders/PED-000001/deadline", { method: "PATCH", token: supplier, body: { data_entrega: "2027-01-01", versao: 1 } })).status, 200);
  assert.equal((await request("/api/orders/PED-000001/status", { method: "PATCH", token: buyer, body: { status: "concluido", versao: 1 } })).status, 409);
  assert.equal((await request("/api/orders/PED-000001/status", { method: "PATCH", token: buyer, body: { status: "concluido", versao: 2 } })).status, 200);
});

test("API valida e recalcula os valores enviados", async (t) => {
  const { request, token } = await setup(t);
  const response = await request("/api/orders", { method: "POST", token: token("1"), body: { ...validOrder, total: 9999 } });
  const order = await response.json();
  assert.equal(response.status, 201);
  assert.equal(order.total, 15);
  assert.equal(order.valor_entregue, 6);
  assert.equal(order.valor_aberto, 9);
  const invalid = { ...validOrder, itens: [{ ...validOrder.itens[0], quantidade_entregue: 6 }] };
  assert.equal((await request("/api/orders", { method: "POST", token: token("1"), body: invalid })).status, 400);
  assert.equal((await request("/api/orders", { method: "POST", token: token("1"), body: { ...validOrder, data: "2026-02-30" } })).status, 400);
});

test("mensagens e anexos exigem acesso ao pedido", async (t) => {
  const { request, token } = await setup(t);
  const supplier = token("3"), requester = token("1");
  assert.equal((await request("/api/orders/PED-000002/comments", { method: "POST", token: supplier, body: { texto: "não permitido" } })).status, 404);
  const comment = await request("/api/orders/PED-000001/comments", { method: "POST", token: supplier, body: { texto: "  Recebido  " } });
  assert.equal((await comment.json()).autor, "loja");
  const upload = new FormData();
  upload.append("file", new Blob(["teste"], { type: "application/pdf" }), "nota.pdf");
  assert.equal((await request("/api/orders/PED-000001/invoices", { method: "POST", token: requester, body: upload })).status, 403);
  const response = await request("/api/orders/PED-000001/invoices", { method: "POST", token: supplier, body: upload });
  assert.equal(response.status, 201);
  const invoice = await response.json();
  const downloaded = await request(`/api/orders/PED-000001/invoices/${invoice.id}`, { token: requester });
  assert.equal(await downloaded.text(), "teste");
  assert.equal((await request(`/api/orders/PED-000002/invoices/${invoice.id}`, { token: supplier })).status, 404);
});

test("login usa senhas verificadas e sessão autenticada", async (t) => {
  const { request, records } = await setup(t);
  records.users[0].passwordHash = await hashPassword("senha de exemplo");
  assert.equal((await request("/api/login", { method: "POST", body: { username: "ana", password: "incorreta" } })).status, 401);
  const login = await request("/api/login", { method: "POST", body: { username: "ana", password: "senha de exemplo" } });
  const result = await login.json();
  assert.equal(result.role, "solicitador");
  assert.equal((await request("/api/orders", { token: result.token })).status, 200);
  assert.equal((await request("/api/logout", { method: "POST", token: result.token })).status, 204);
  assert.equal((await request("/api/orders", { token: result.token })).status, 401);
});
