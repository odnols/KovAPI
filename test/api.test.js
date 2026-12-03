"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { createApp } = require("../server/app");
const { hashPassword, hashToken } = require("../server/auth");
const departmentA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const departmentB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const departmentC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function fakeDatabase() {
  const token = (character) => character.repeat(64);
  const records = {
    users: [
      { username: "ana", displayName: "Ana Exemplo", role: "solicitador", departmentIds: [departmentC] },
      { username: "bia", role: "comprador" },
      { username: "loja", displayName: "Loja Exemplo", role: "fornecedor", supplierCode: "a".repeat(16) }
    ],
    sessions: ["ana", "bia", "loja"].map((username, index) => ({
      username, tokenHash: hashToken(token(String(index + 1))), expiresAt: new Date(Date.now() + 60000)
    })),
    orders: ["a", "b"].map((character, index) => ({
      id: `PED-00000${index + 1}`, codigo_fornecedor: character.repeat(16), versao: 1, status: "em aberto", data: "2026-12-03", data_entrega: "2026-12-14", tipo_documento: "AF", AF: "42",
      comentarios: [{ texto: "privado", autor: "bia", data: new Date().toISOString() }]
    })),
    invoices: [], counters: [{ _id: "orders", value: 2 }],
    departments: [
      { id: departmentA, name: "Compras", nameKey: "compras", revision: 0 },
      { id: departmentB, name: "Engenharia", nameKey: "engenharia", revision: 0 },
      { id: departmentC, name: "Saúde", nameKey: "saúde", revision: 0 }
    ],
    units: [{ id: "unit", name: "un" }],
    catalogItems: [{ id: "item", name: "Item", unitId: "unit", unit: "un" }],
    tenders: [{ id: "tender", name: "Pregão", revision: 0,
      items: [{ itemId: "item", description: "Item", unit: "un", total: 1000000000,
        allocations: [{ departmentId: departmentC, limit: 1000000000 }] }] }]
  };
  const matches = (item, query) => Object.entries(query).every(([key, value]) => {
    if (value && value.$gt) return item[key] > value.$gt;
    if (value && value.$in) return value.$in.includes(item[key]);
    if (value instanceof ObjectId) return String(item[key]) === String(value);
    if (Array.isArray(item[key])) return item[key].includes(value);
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
    const checkCodes = (item, codes) => {
      if (name === "orders" && codes && items.some((other) => other !== item && (other.codigos_documento || []).some((code) => codes.includes(code)))) {
        const error = new Error("duplicate key");
        error.code = 11000;
        error.keyPattern = { codigos_documento: 1 };
        throw error;
      }
    };
    collections[name] = {
      async findOne(query, options = {}) { return projected(items.find((item) => matches(item, query)), options.projection); },
      find(query, options = {}) {
        return { sort() { return this; }, async toArray() { return items.filter((item) => matches(item, query)).map((item) => projected(item, options.projection)); } };
      },
      async insertOne(item) {
        checkCodes(null, item.codigos_documento);
        if (name === "users" && items.some((existing) => existing.username === item.username)) {
          const error = new Error("duplicate key");
          error.code = 11000;
          throw error;
        }
        if (name === "departments" && items.some((existing) => existing.nameKey === item.nameKey)) {
          const error = new Error("duplicate key");
          error.code = 11000;
          throw error;
        }
        const _id = new ObjectId();
        items.push({ ...item, _id });
        return { insertedId: _id };
      },
      async deleteOne(query) {
        const index = items.findIndex((item) => matches(item, query));
        if (index >= 0) items.splice(index, 1);
        return { deletedCount: index >= 0 ? 1 : 0 };
      },
      async findOneAndUpdate(query, update, options = {}) {
        let item = items.find((candidate) => matches(candidate, query));
        if (!item && options.upsert) { item = { ...query }; items.push(item); }
        if (!item) return null;
        checkCodes(item, update.$set?.codigos_documento);
        Object.assign(item, update.$set || {});
        for (const key of Object.keys(update.$unset || {})) delete item[key];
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
  const client = { startSession: () => ({ withTransaction: async (handler) => handler(), endSession: async () => {} }) };
  return { db: { collection: (name) => collections[name], client }, records, token };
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
  codigo_fornecedor: "a".repeat(16), AF: "42", tipo_documento: "AF", tenderId: "tender", departmentId: departmentC,
  itens: [{ catalogItemId: "item", descricao: "Item", quantidade: 5, quantidade_entregue: 2, valor_unitario: 3 }],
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
  assert.deepEqual(await (await request("/api/me", { token: token("1") })).json(), { username: "ana", displayName: "Ana Exemplo", role: "solicitador", departmentIds: [departmentC] });
  assert.deepEqual(await (await request("/api/me", { token: token("2") })).json(), { username: "bia", displayName: "bia", role: "comprador", departmentIds: [] });
  assert.deepEqual(await (await request("/api/me", { token: token("3") })).json(), { username: "loja", displayName: "Loja Exemplo", role: "fornecedor", departmentIds: [] });
  records.sessions[0].expiresAt = new Date(0);
  assert.equal((await request("/api/me", { token: token("1") })).status, 401);
});

test("administrador tem as permissões de comprador", async (t) => {
  const { request, token, records } = await setup(t);
  records.users[1].role = "administrador";
  const administrator = token("2");
  assert.equal((await (await request("/api/me", { token: administrator })).json()).role, "administrador");
  assert.equal((await request("/api/registrations", { token: administrator })).status, 200);
  assert.equal((await request("/api/orders/PED-000001/status", {
    method: "PATCH", token: administrator, body: { status: "concluido", versao: 1 }
  })).status, 200);
});

test("perfis, escopo do fornecedor e conflitos são aplicados na API", async (t) => {
  const { request, token } = await setup(t);
  const supplier = token("3"), requester = token("1"), buyer = token("2");
  const own = await (await request("/api/orders", { token: supplier })).json();
  assert.equal(own.length, 1);
  assert.equal((await request("/api/orders", { method: "POST", token: supplier, body: validOrder })).status, 403);
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "" } })).status, 201);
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

test("AF ou OS identifica o pedido após mudança de status sem alterar seu id", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2"), requester = token("1");
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, tipo_documento: "" } })).status, 400);
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, tipo_documento: "OUTRO" } })).status, 400);
  const created = await (await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, tipo_documento: "OS", AF: "" } })).json();
  assert.equal(created.tipo_documento, "OS");
  assert.equal(created.identificado, undefined);
  assert.equal(created.status, "pendente");
  const path = `/api/orders/${created.id}/status`;
  assert.equal((await request(path, { method: "PATCH", token: buyer, body: { status: "concluido", versao: 1, AF: "123" } })).status, 400);
  assert.equal((await request(path, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 1 } })).status, 400);
  assert.equal((await request(path, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 1, AF: " ".repeat(2) } })).status, 400);
  assert.equal((await request(path, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 1, AF: "x".repeat(81) } })).status, 400);
  const opened = await (await request(path, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 1, tipo_documento: "AF", AF: " 000123 " } })).json();
  assert.deepEqual([opened.id, opened.tipo_documento, opened.AF, opened.identificado, opened.codigo_documento], [created.id, "AF", "000123", true, "AF123.2026"]);
  const duplicate = await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "123" } });
  assert.equal(duplicate.status, 409);
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, tipo_documento: "OS", AF: "123" } })).status, 201);
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, data: "2027-01-01", AF: "123" } })).status, 201);
  assert.equal((await request(`/api/orders/${created.id}`, { method: "PUT", token: buyer,
    body: { ...validOrder, AF: "", versao: 2 } })).status, 400);
  const concluded = await (await request(path, { method: "PATCH", token: buyer, body: { status: "concluido", versao: 2, AF: "456" } })).json();
  assert.deepEqual(concluded.codigos_documento, ["AF123.2026", "AF456.2026"]);
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "123" } })).status, 409);
  const reopened = await (await request(path, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 3 } })).json();
  assert.deepEqual([reopened.id, reopened.AF, reopened.identificado], [created.id, "456", true]);
  assert.equal((await request(path, { method: "PATCH", token: buyer, body: { status: "concluido", versao: 3 } })).status, 409);

  const legacy = records.orders[0];
  delete legacy.tipo_documento;
  assert.equal((await request(`/api/orders/${legacy.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "concluido", versao: 1 } })).status, 400);
  const updatedLegacy = await (await request(`/api/orders/${legacy.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "concluido", versao: 1, tipo_documento: "AF" } })).json();
  assert.deepEqual([updatedLegacy.id, updatedLegacy.AF, updatedLegacy.tipo_documento, updatedLegacy.identificado], [legacy.id, "42", "AF", true]);
});

test("fornecedor e consulta pública acessam pedidos somente após liberação", async (t) => {
  const { request, token } = await setup(t);
  const buyer = token("2"), supplier = token("3"), requester = token("1");
  const created = await (await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "" } })).json();
  const path = `/api/orders/${created.id}`;
  assert.equal((await (await request("/api/orders", { token: supplier })).json()).some((item) => item.id === created.id), false);
  assert.equal((await (await request(`/api/orders?code=${"a".repeat(16)}`)).json()).some((item) => item.id === created.id), false);
  assert.equal((await request(`${path}/comments`, { method: "POST", token: supplier, body: { texto: "teste" } })).status, 404);
  assert.equal((await request(`${path}/invoices`, { token: supplier })).status, 404);
  assert.equal((await request(`${path}/deadline`, { method: "PATCH", token: supplier, body: { data_entrega: "2027-01-01", versao: 1 } })).status, 409);
  const release = await request(`${path}/status`, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 1, AF: "777" } });
  assert.equal(release.status, 200);
  assert.equal((await (await request("/api/orders", { token: supplier })).json()).some((item) => item.id === created.id), true);
  assert.equal((await (await request(`/api/orders?code=${"a".repeat(16)}`)).json()).some((item) => item.id === created.id), true);
  assert.equal((await request(`${path}/status`, { method: "PATCH", token: buyer, body: { status: "concluido", versao: 2 } })).status, 200);
  assert.equal((await (await request("/api/orders", { token: supplier })).json()).some((item) => item.id === created.id), true);
});

test("mensagens e anexos exigem acesso ao pedido", async (t) => {
  const { request, token } = await setup(t);
  const supplier = token("3"), requester = token("1");
  assert.equal((await request("/api/orders/PED-000002/comments", { method: "POST", token: supplier, body: { texto: "não permitido" } })).status, 404);
  const comment = await request("/api/orders/PED-000001/comments", { method: "POST", token: supplier, body: { texto: "  Recebido  " } });
  const savedComment = await comment.json();
  assert.deepEqual([savedComment.autor, savedComment.autor_nome, savedComment.autor_tipo], ["loja", "Loja Exemplo", "fornecedor"]);
  const upload = new FormData();
  upload.append("file", new Blob(["teste"], { type: "application/pdf" }), "nota.pdf");
  assert.equal((await request("/api/orders/PED-000001/invoices", { method: "POST", token: requester, body: upload })).status, 403);
  assert.equal((await request("/api/orders/PED-000001/invoices", { method: "POST", token: supplier, body: upload })).status, 400);
  upload.append("numero", "123");
  const response = await request("/api/orders/PED-000001/invoices", { method: "POST", token: supplier, body: upload });
  assert.equal(response.status, 201);
  const invoice = await response.json();
  assert.equal(invoice.numero, "123");
  assert.equal((await (await request("/api/orders/PED-000001/invoices", { token: requester })).json())[0].numero, "123");
  const downloaded = await request(`/api/orders/PED-000001/invoices/${invoice.id}`, { token: requester });
  assert.equal(await downloaded.text(), "teste");
  assert.equal((await request(`/api/orders/PED-000002/invoices/${invoice.id}`, { token: supplier })).status, 404);
});

test("comentários identificam autor e eventos refletem alterações reais", async (t) => {
  const { request, token, records } = await setup(t);
  const supplier = token("3"), requester = token("1"), buyer = token("2");
  const created = await (await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, novos_comentarios: ["Inicial"] } })).json();
  assert.deepEqual([created.comentarios[0].autor, created.comentarios[0].autor_nome, created.comentarios[0].autor_tipo], ["ana", "Ana Exemplo", "solicitador"]);
  const edited = await (await request(`/api/orders/${created.id}`, { method: "PUT", token: buyer,
    body: { ...validOrder, data_entrega: "2027-01-03", versao: 1, novos_comentarios: ["Revisado"] } })).json();
  assert.deepEqual([edited.comentarios[1].autor, edited.comentarios[1].autor_tipo], ["bia", "comprador"]);
  assert.match(edited.comentarios[2].texto, /14\/12\/2026.*03\/01\/2027.*bia/);
  assert.equal(edited.comentarios[2].tipo, "sistema");
  const opened = await (await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "em aberto", versao: 2 } })).json();
  assert.match(opened.comentarios[3].texto, /liberado.*bia/);
  const unchanged = await (await request(`/api/orders/${created.id}/deadline`, { method: "PATCH", token: supplier,
    body: { data_entrega: "2027-01-03", versao: 3 } })).json();
  assert.equal(unchanged.comentarios.length, 4);
  const deadline = await (await request(`/api/orders/${created.id}/deadline`, { method: "PATCH", token: supplier,
    body: { data_entrega: "2027-01-04", versao: 4 } })).json();
  assert.match(deadline.comentarios[4].texto, /03\/01\/2027.*04\/01\/2027.*Loja Exemplo/);
  const concluded = await (await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "concluido", versao: 5 } })).json();
  assert.match(concluded.comentarios[5].texto, /concluído.*bia/);
  const repeated = await (await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "concluido", versao: 6 } })).json();
  assert.equal(repeated.comentarios.length, 6);
  assert.equal((await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "em aberto", versao: 6 } })).status, 409);
  assert.equal(records.orders.find((order) => order.id === created.id).comentarios.length, 6);
  const reopened = await (await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "em aberto", versao: 7 } })).json();
  assert.match(reopened.comentarios[6].texto, /reaberto/);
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

test("cadastros aguardam decisão de comprador e não permitem criar compradores", async (t) => {
  const { request, records, token } = await setup(t);
  const registration = { username: "Novo", displayName: "Nova Empresa", password: "senha longa segura", role: "fornecedor", supplierCode: "a".repeat(16) };
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, role: "comprador" } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, supplierCode: "erro" } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: registration })).status, 201);
  assert.equal((await request("/api/register", { method: "POST", body: registration })).status, 409);
  const user = records.users.find((item) => item.username === "novo");
  assert.equal(user.accountStatus, "pending");
  assert.notEqual(user.passwordHash, registration.password);
  const login = () => request("/api/login", { method: "POST", body: { username: "novo", password: registration.password } });
  assert.equal((await login()).status, 403);
  records.sessions.push({ username: "novo", tokenHash: hashToken(token("4")), expiresAt: new Date(Date.now() + 60000) });
  assert.equal((await request("/api/me", { token: token("4") })).status, 401);
  assert.equal((await request("/api/registrations", { token: token("1") })).status, 403);
  assert.equal((await request("/api/registrations", { token: token("3") })).status, 403);
  assert.equal((await request("/api/registrations/novo", { method: "PATCH", token: token("1"), body: { decision: "approved" } })).status, 403);
  const pending = await (await request("/api/registrations", { token: token("2") })).json();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].displayName, registration.displayName);
  assert.equal(pending[0].supplierCode, registration.supplierCode);
  assert.equal("passwordHash" in pending[0], false);
  assert.equal((await request("/api/registrations/novo", { method: "PATCH", token: token("2"), body: { decision: "approved" } })).status, 200);
  assert.equal(user.reviewedBy, "bia");
  assert.equal((await request("/api/registrations/novo", { method: "PATCH", token: token("2"), body: { decision: "rejected" } })).status, 409);
  const approved = await login();
  assert.equal(approved.status, 200);
  const orders = await (await request("/api/orders", { token: (await approved.json()).token })).json();
  assert.equal(orders.length, 1);
});

test("cadastro recusado não pode entrar e contas antigas continuam acessíveis", async (t) => {
  const { request, records, token } = await setup(t);
  const registration = { username: "solicitante", displayName: "Pessoa Exemplo", password: "senha longa segura", role: "solicitador", departmentIds: [departmentA] };
  assert.equal((await request("/api/register", { method: "POST", body: registration })).status, 201);
  assert.equal((await request("/api/registrations/solicitante", { method: "PATCH", token: token("2"), body: { decision: "rejected" } })).status, 200);
  assert.equal((await request("/api/login", { method: "POST", body: { username: registration.username, password: registration.password } })).status, 403);
  records.sessions.push({ username: registration.username, tokenHash: hashToken(token("5")), expiresAt: new Date(Date.now() + 60000) });
  assert.equal((await request("/api/me", { token: token("5") })).status, 401);
  assert.equal((await request("/api/me", { token: token("1") })).status, 200);
});

test("departamentos são gerenciados por compradores e vinculados na aprovação", async (t) => {
  const { request, records, token } = await setup(t);
  const buyer = token("2");
  assert.equal((await request("/api/departments")).status, 200);
  assert.equal((await request("/api/departments", { method: "POST", body: { name: "Financeiro" } })).status, 401);
  assert.equal((await request("/api/departments", { method: "POST", token: token("1"), body: { name: "Financeiro" } })).status, 403);
  const created = await request("/api/departments", { method: "POST", token: buyer, body: { name: "Financeiro" } });
  assert.equal(created.status, 201);
  const department = await created.json();
  assert.equal((await request("/api/departments", { method: "POST", token: buyer, body: { name: " FINANCEIRO " } })).status, 409);
  assert.equal((await request(`/api/departments/${department.id}`, { method: "PATCH", token: buyer, body: { name: "Finanças" } })).status, 200);
  const registration = { username: "nova", displayName: "Pessoa Exemplo", password: "senha longa segura", role: "solicitador" };
  assert.equal((await request("/api/register", { method: "POST", body: registration })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, departmentIds: [departmentA, departmentA] } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, departmentIds: [departmentA, departmentB] } })).status, 201);
  const pending = await (await request("/api/registrations", { token: buyer })).json();
  assert.deepEqual(pending[0].departmentIds, [departmentA, departmentB]);
  assert.equal((await request(`/api/departments/${departmentA}`, { method: "DELETE", token: buyer })).status, 409);
  assert.equal((await request("/api/registrations/nova", { method: "PATCH", token: buyer, body: { decision: "approved", departmentIds: [] } })).status, 400);
  assert.equal((await request("/api/registrations/nova", { method: "PATCH", token: buyer, body: { decision: "approved", departmentIds: [departmentB, department.id] } })).status, 200);
  assert.deepEqual(records.users.find((item) => item.username === "nova").departmentIds, [departmentB, department.id]);
  assert.equal((await request(`/api/departments/${department.id}`, { method: "DELETE", token: buyer })).status, 409);
  assert.equal((await request(`/api/departments/${departmentA}`, { method: "DELETE", token: buyer })).status, 204);
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, username: "outra", departmentIds: [departmentA] } })).status, 400);
});
