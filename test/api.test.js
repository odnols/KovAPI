"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const crypto = require("node:crypto");
const ExcelJS = require("exceljs");
const { headers, supplierHeaders, itemHeaders } = require("../server/excel-import");
const { createApp } = require("../server/app");
const { normalizeUnit } = require("../server/imports");
const { hashPassword, hashToken, isStrongPassword } = require("../server/auth");
const { today } = require("../server/tender-date");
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
    invoices: [], issuedDocuments: [], cancellationAttachments: [], exemptionDocuments: [], notificationReads: [], userNotifications: [], passwordResetRequests: [],
    deliveryLocations: [{ id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", name: "Local" }], counters: [{ _id: "orders", value: 2 }],
    departments: [
      { id: departmentA, name: "Compras", nameKey: "compras", revision: 0 },
      { id: departmentB, name: "Engenharia", nameKey: "engenharia", revision: 0 },
      { id: departmentC, name: "Saúde", nameKey: "saúde", revision: 0 }
    ],
    units: [{ id: "unit", name: "un" }],
    itemNatures: [],
    suppliers: [{ id: "supplier", name: "Loja", code: "a".repeat(16), cnpj: "12345678000199", address: "Rua A", phone: "123", email: "loja@example.test" }],
    catalogItems: [{ id: "item", name: "Item", unitId: "unit", unit: "un" }],
    tenders: [{ id: "tender", name: "Pregão", expiresOn: "2099-12-31", limitsByDepartment: true, revision: 0,
      items: [{ id: "item", itemId: "item", description: "Item", unit: "un", total: 1000000000,
        lot: 1, number: 1, winnerMode: "item", supplierId: "supplier", supplierName: "Loja", supplierCode: "a".repeat(16), price: 3,
        allocations: [{ departmentId: departmentC, limit: 1000000000 }] }] }]
  };
  const valuesAt = (value, parts) => {
    if (Array.isArray(value)) return value.flatMap((entry) => valuesAt(entry, parts));
    if (!parts.length) return [value];
    return valuesAt(value?.[parts[0]], parts.slice(1));
  };
  const matches = (item, query) => Object.entries(query).every(([key, value]) => {
    if (key === "$or") return value.some((clause) => matches(item, clause));
    const found = valuesAt(item, key.split("."));
    if (value && value.$gt) return found.some((entry) => entry > value.$gt);
    if (value && value.$in) return found.some((entry) => value.$in.includes(entry));
    if (value && value.$nin) return found.every((entry) => !value.$nin.includes(entry));
    if (value && Object.hasOwn(value, "$exists")) return found.some((entry) => (entry !== undefined) === value.$exists);
    if (value && Object.hasOwn(value, "$ne")) return found.every((entry) => entry !== value.$ne);
    if (value instanceof ObjectId) return found.some((entry) => String(entry) === String(value));
    return found.some((entry) => entry === value);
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
        return { sort() { return this; }, limit(count) { this.limitCount = count; return this; },
          async toArray() { return items.filter((item) => matches(item, query)).slice(0, this.limitCount).map((item) => projected(item, options.projection)); } };
      },
      async countDocuments(query) { return items.filter((item) => matches(item, query)).length; },
      async insertOne(item) {
        checkCodes(null, item.codigos_documento);
        if (name === "issuedDocuments" && items.some((existing) => existing._id === item._id)) {
          const error = new Error("duplicate key");
          error.code = 11000;
          throw error;
        }
        if (name === "suppliers" && items.some((existing) => existing.code === item.code)) {
          const error = new Error("duplicate key");
          error.code = 11000;
          throw error;
        }
        if (name === "users" && items.some((existing) => existing.username === item.username || (item.emailKey && existing.emailKey === item.emailKey))) {
          const error = new Error("duplicate key");
          error.code = 11000;
          throw error;
        }
        if (name === "departments" && items.some((existing) => existing.nameKey === item.nameKey)) {
          const error = new Error("duplicate key");
          error.code = 11000;
          throw error;
        }
        const _id = item._id === undefined ? new ObjectId() : item._id;
        items.push({ ...item, _id });
        return { insertedId: _id };
      },
      async insertMany(entries) {
        const insertedIds = {};
        entries.forEach((item, index) => {
          checkCodes(null, item.codigos_documento);
          const _id = new ObjectId();
          items.push({ ...item, _id });
          insertedIds[index] = _id;
        });
        return { insertedCount: entries.length, insertedIds };
      },
      async deleteOne(query) {
        const index = items.findIndex((item) => matches(item, query));
        if (index >= 0) items.splice(index, 1);
        return { deletedCount: index >= 0 ? 1 : 0 };
      },
      async deleteMany(query) {
        let deletedCount = 0;
        for (let index = items.length - 1; index >= 0; index--) {
          if (matches(items[index], query)) { items.splice(index, 1); deletedCount++; }
        }
        return { deletedCount };
      },
      async findOneAndUpdate(query, update, options = {}) {
        let item = items.find((candidate) => matches(candidate, query));
        if (!item && options.upsert) { item = { ...query, ...(update.$setOnInsert || {}) }; items.push(item); }
        if (!item) return null;
        checkCodes(item, update.$set?.codigos_documento);
        if (name === "suppliers" && update.$set?.shareCode && items.some((other) => other !== item && other.shareCode === update.$set.shareCode)) {
          const error = new Error("duplicate key");
          error.code = 11000;
          error.keyPattern = { shareCode: 1 };
          throw error;
        }
        if (name === "users" && update.$set?.emailKey && items.some((other) => other !== item && other.emailKey === update.$set.emailKey)) {
          const error = new Error("duplicate key");
          error.code = 11000;
          throw error;
        }
        for (const [key, value] of Object.entries(update.$set || {})) {
          const parts = key.split(".");
          if (parts.length === 1) item[key] = value;
          else {
            item[parts[0]] = { ...(item[parts[0]] || {}), [parts[1]]: value };
          }
        }
        for (const key of Object.keys(update.$unset || {})) delete item[key];
        for (const [key, value] of Object.entries(update.$inc || {})) item[key] = (item[key] || 0) + value;
        for (const [key, value] of Object.entries(update.$push || {})) {
          item[key] = [...(item[key] || []), ...(value.$each || [value])];
        }
        for (const [key, value] of Object.entries(update.$addToSet || {})) {
          if (!(item[key] || []).includes(value)) item[key] = [...(item[key] || []), value];
        }
        for (const [key, value] of Object.entries(update.$pull || {})) {
          if (item[key]) item[key] = item[key].filter((entry) => entry !== value);
        }
        return projected(item, options.projection);
      },
      async updateOne(query, update, options = {}) {
        const item = await this.findOneAndUpdate(query, update, options);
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
  deliveryLocationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", desdobros: [1, 2],
  itens: [{ catalogItemId: "item", descricao: "Item", quantidade: 5, quantidade_entregue: 2, valor_unitario: 3 }],
  novos_comentarios: []
};

test("compartilhamento por fornecedor é estável, autorizado e limitado aos pedidos públicos", async (t) => {
  const { request, records, token } = await setup(t);
  const first = records.orders[0];
  Object.assign(first, { identificado: true, itens: [], cancelamentos: [{ motivo: "privado" }],
    notificationFollowers: ["bia"], creatorName: "Privado" });
  const individual = "c".repeat(32);
  records.orders.push(
    { ...first, id: "PED-CONCLUIDO", status: "concluido", codigo_publico: individual,
      itens: [{ codigo: 1, descricao: "Item", quantidade: 5, quantidade_entregue: 2, valor_unitario: 3 }],
      comentarios: [...first.comentarios, { texto: "Pedido concluído por comprador.", data: "2026-12-01T10:00:00.000Z" }] },
    { ...first, id: "PED-PENDENTE", status: "pendente" },
    { ...first, id: "PED-INDEFERIDO", status: "indeferido" },
    { ...first, id: "PED-PAI", pedidoPai: true },
    { ...first, id: "PED-OUTRO", codigo_fornecedor: "b".repeat(16) }
  );
  assert.equal((await request(`/api/orders/${first.id}/supplier-share-code`, { method: "POST" })).status, 401);
  assert.equal((await request("/api/orders/PED-OUTRO/supplier-share-code", { method: "POST", token: token("3") })).status, 404);
  const calls = await Promise.all(Array.from({ length: 8 }, () =>
    request(`/api/orders/${first.id}/supplier-share-code`, { method: "POST", token: token("2") })));
  assert.ok(calls.every((response) => response.status === 200));
  const codes = await Promise.all(calls.map(async (response) => (await response.json()).code));
  assert.match(codes[0], /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])[A-Za-z0-9]{10}$/);
  assert.ok(codes.every((code) => code === codes[0]));
  assert.equal(records.suppliers[0].shareCode, codes[0]);
  const sameSupplier = await request("/api/orders/PED-CONCLUIDO/supplier-share-code", { method: "POST", token: token("3") });
  assert.equal((await sameSupplier.json()).code, codes[0]);
  for (const bearer of [undefined, token("2"), token("3")]) {
    const response = await request(`/api/orders?code=${codes[0]}`, { token: bearer });
    assert.equal(response.status, 200);
    const results = await response.json();
    assert.deepEqual(results.map((order) => order.id).sort(), ["PED-000001", "PED-CONCLUIDO"]);
    const completed = results.find((order) => order.id === "PED-CONCLUIDO");
    assert.equal(completed.completedAt, "2026-12-01T10:00:00.000Z");
    assert.deepEqual([completed.itens[0].quantidade_entregue, completed.valor_entregue, completed.valor_aberto], [5, 15, 0]);
    for (const result of results) {
      for (const field of ["comentarios", "cancelamentos", "notificationFollowers", "creatorName"]) {
        assert.equal(Object.hasOwn(result, field), false);
      }
      const wrongCase = codes[0].replace(/[a-z]/, (letter) => letter.toUpperCase());
      assert.deepEqual(await (await request(`/api/orders?code=${wrongCase}`, { token: token("2") })).json(), []);
    }
  }
  assert.deepEqual(await (await request(`/api/orders?code=${"f".repeat(64)}`)).json(), []);
  const legacy = await (await request(`/api/orders?code=${"a".repeat(16)}`)).json();
  assert.deepEqual(legacy.map((order) => order.id).sort(), ["PED-000001", "PED-PAI"]);
  const specific = await (await request(`/api/orders?code=${individual}`)).json();
  assert.deepEqual(specific.map((order) => order.id), ["PED-CONCLUIDO"]);
});

test("código antigo é substituído atomicamente e seu link deixa de funcionar", async (t) => {
  const { request, records, token } = await setup(t);
  records.orders[0].identificado = true;
  const old = "f".repeat(64);
  records.suppliers[0].shareCode = old;
  assert.equal((await (await request(`/api/orders?code=${old}`)).json()).length, 1);
  const responses = await Promise.all(Array.from({ length: 8 }, () =>
    request("/api/orders/PED-000001/supplier-share-code", { method: "POST", token: token("2") })));
  assert.ok(responses.every((response) => response.status === 200));
  const codes = await Promise.all(responses.map(async (response) => (await response.json()).code));
  assert.match(codes[0], /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])[A-Za-z0-9]{10}$/);
  assert.ok(codes.every((code) => code === codes[0]));
  assert.deepEqual(await (await request(`/api/orders?code=${old}`)).json(), []);
  assert.equal((await (await request(`/api/orders?code=${codes[0]}`)).json()).length, 1);
});

test("colisão de código entre fornecedores é resolvida com nova geração", async (t) => {
  const { request, records, token } = await setup(t);
  records.orders[0].identificado = true;
  records.suppliers.push({ id: "other", code: "b".repeat(16), shareCode: "Aa0Aa0Aa0A" });
  const original = crypto.randomInt;
  const chars = "Aa0Aa0Aa0ABb1Bb1Bb1B";
  let index = 0;
  crypto.randomInt = () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789".indexOf(chars[index++]);
  try {
    const response = await request("/api/orders/PED-000001/supplier-share-code", { method: "POST", token: token("2") });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).code, "Bb1Bb1Bb1B");
  } finally {
    crypto.randomInt = original;
  }
});

test("geração exige AF/OS identificada e fornecedor cadastrado", async (t) => {
  const { request, records, token } = await setup(t);
  const call = (id) => request(`/api/orders/${id}/supplier-share-code`, { method: "POST", token: token("2") });
  assert.equal((await call("PED-000001")).status, 400);
  Object.assign(records.orders[1], { identificado: true });
  const missing = await call("PED-000002");
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /Fornecedor não cadastrado/);
  records.orders[0].identificado = true;
  records.suppliers[0].shareCode = null;
  const invalid = await call("PED-000001");
  assert.equal(invalid.status, 409);
  assert.match((await invalid.json()).error, /inválido/);
});

test("desdobros são obrigatórios e estritos na criação e edição, inclusive de pedidos antigos", async (t) => {
  const { request, records, token } = await setup(t);
  const invalid = [undefined, null, [], "1", [0], [-1], [1.5], ["1"], [true], [null], [1, 1], [Number.MAX_SAFE_INTEGER + 1]];
  const old = { ...validOrder, id: "PED-ANTIGO", status: "pendente", versao: 1 };
  delete old.tenderId;
  delete old.departmentId;
  delete old.desdobros;
  records.orders.push(old);
  const edit = { ...validOrder, versao: 1 };
  delete edit.tenderId;
  delete edit.departmentId;
  const listed = await (await request("/api/orders", { token: token("2") })).json();
  assert.equal(Object.hasOwn(listed.find((entry) => entry.id === old.id), "desdobros"), false);
  for (const desdobros of invalid) {
    const create = await request("/api/orders", { method: "POST", token: token("1"), body: { ...validOrder, desdobros } });
    const update = await request(`/api/orders/${old.id}`, { method: "PUT", token: token("2"), body: { ...edit, desdobros } });
    assert.equal(create.status, 400, JSON.stringify(desdobros));
    assert.equal(update.status, 400, JSON.stringify(desdobros));
  }
  assert.equal(Object.hasOwn(old, "desdobros"), false);
  const values = [Number.MAX_SAFE_INTEGER, 1, 3];
  const updated = await request(`/api/orders/${old.id}`, { method: "PUT", token: token("2"), body: { ...edit, desdobros: values } });
  assert.equal(updated.status, 200);
  assert.deepEqual((await updated.json()).desdobros, values);
  assert.deepEqual(old.desdobros, values);
  const created = await request("/api/orders", { method: "POST", token: token("1"), body: { ...validOrder, AF: "", desdobros: [7] } });
  assert.equal(created.status, 201);
  assert.deepEqual((await created.json()).desdobros, [7]);
});

test("licitações exigem quantidades inteiras e mantêm o saldo histórico fracionário", async (t) => {
  const { request, records, token } = await setup(t);
  const buyer = token("2");
  const item = { itemId: "item", lot: 1, number: 1, winnerMode: "item", supplierId: "supplier", brand: "Marca",
    price: 3.5, total: 10, allocations: [{ departmentId: departmentC, limit: 5 }] };
  const create = (entry) => request("/api/tenders", { method: "POST", token: buyer,
    body: { name: "Nova licitação", expiresOn: "2099-12-31", limitsByDepartment: true, items: [entry] } });
  assert.equal((await create({ ...item, total: 10.5 })).status, 400);
  assert.equal((await create({ ...item, allocations: [{ departmentId: departmentC, limit: 2.5 }] })).status, 400);
  assert.equal((await create(item)).status, 201);
  records.orders.push({ id: "historico", tenderId: "tender", departmentId: departmentC,
    itens: [{ tenderItemId: "item", quantidade: 1.5, quantidade_devolvida: 0.5 }] });
  const response = await request(`/api/tenders/tender/availability?departmentId=${departmentC}`, { token: buyer });
  assert.equal(response.status, 200);
  assert.equal((await response.json())[0].available, 999999);
});

test("indeferir pedido libera saldo do pregão e reabertura reserva novamente", async (t) => {
  const { request, records, token } = await setup(t);
  const buyer = token("2");
  records.tenders[0].items[0].total = 5000;
  records.tenders[0].items[0].allocations[0].limit = 5000;
  const order = {
    id: "PED-INDEFERIDO", versao: 1, status: "pendente", tenderId: "tender", departmentId: departmentC,
    codigo_fornecedor: "a".repeat(16), data: "2026-12-03", tipo_documento: "AF", AF: "987",
    itens: [{ codigo: 1, tenderItemId: "item", catalogItemId: "item", quantidade: 5, quantidade_entregue: 0, valor_unitario: 3 }]
  };
  records.orders.push(order);
  const path = `/api/orders/${order.id}/status`;
  const availability = async () => (await (await request(`/api/tenders/tender/availability?departmentId=${departmentC}`, { token: buyer })).json())[0].available;
  assert.equal(await availability(), 0);

  const denied = await request(path, { method: "PATCH", token: buyer, body: { status: "indeferido", versao: 1 } });
  assert.equal(denied.status, 200);
  assert.match((await denied.json()).comentarios.at(-1).texto, /indeferido.*saldo do pregão liberado/i);
  assert.equal(await availability(), 5);

  const competing = { id: "PED-COMPETINDO", status: "pendente", tenderId: "tender", departmentId: departmentC,
    itens: [{ tenderItemId: "item", quantidade: 5 }] };
  records.orders.push(competing);
  assert.equal((await request(path, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 2 } })).status, 409);

  records.orders.splice(records.orders.indexOf(competing), 1);
  const reopened = await request(path, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 2 } });
  assert.equal(reopened.status, 200);
  assert.equal((await reopened.json()).status, "em aberto");
  assert.equal(await availability(), 0);
});

test("pedido indeferido mantém consumidas as quantidades entregues e canceladas sem devolução", async (t) => {
  const { request, records, token } = await setup(t);
  records.tenders[0].items[0].total = 10000;
  records.tenders[0].items[0].allocations[0].limit = 10000;
  records.orders.push({ id: "PED-PARCIAL-INDEFERIDO", status: "indeferido", tenderId: "tender", departmentId: departmentC,
    itens: [{ tenderItemId: "item", quantidade: 5, quantidade_entregue: 2, quantidade_cancelada: 2, quantidade_devolvida: 1 }] });
  const response = await request(`/api/tenders/tender/availability?departmentId=${departmentC}`, { token: token("2") });
  assert.equal(response.status, 200);
  assert.equal((await response.json())[0].available, 7);
});

test("exclusão de pedido aceita qualquer status e mantém proteções de registros associados", async (t) => {
  const { request, records, token } = await setup(t);
  const order = { id: "PED-EXCLUIR", versao: 1, status: "pendente", tenderId: "tender", departmentId: departmentC,
    itens: [{ tenderItemId: "item", quantidade: 5, quantidade_entregue: 0 }] };
  records.orders.push(order);
  records.notificationReads.push({ orderId: order.id, eventId: "evento" });
  const remove = (user, versao, id = order.id) => request(`/api/orders/${id}`, { method: "DELETE", token: user, body: { versao } });
  const availability = async () => (await (await request(`/api/tenders/tender/availability?departmentId=${departmentC}`, { token: token("2") })).json())[0].available;
  assert.equal(await availability(), 999995);
  assert.equal((await remove(token("1"), 1)).status, 403);
  assert.equal((await remove(token("2"), 2)).status, 409);
  order.itens[0].quantidade_entregue = 1;
  assert.equal((await remove(token("2"), 1)).status, 409);
  order.itens[0].quantidade_entregue = 0;
  records.invoices.push({ orderId: order.id });
  assert.equal((await remove(token("2"), 1)).status, 409);
  records.invoices.pop();
  order.cancelamentos = [{ status: "recusado" }];
  assert.equal((await remove(token("2"), 1)).status, 409);
  order.cancelamentos = [];
  records.cancellationAttachments.push({ orderId: order.id });
  assert.equal((await remove(token("2"), 1)).status, 409);
  records.cancellationAttachments.pop();
  order.origem = "dispensa";
  assert.equal((await remove(token("2"), 1)).status, 409);
  delete order.origem;
  for (const [index, status] of ["pendente", "em aberto", "concluido", "indeferido"].entries()) {
    const current = index === 0 ? order : { ...order, id: `PED-EXCLUIR-${index}`, versao: 1,
      itens: [{ ...order.itens[0] }], comentarios: [] };
    current.status = status;
    if (index > 0) records.orders.push(current);
    assert.equal((await request(`/api/orders/${current.id}`, { method: "DELETE", token: token("2"),
      body: { versao: current.versao } })).status, 204, `status ${status}`);
    assert.equal(records.orders.some((item) => item.id === current.id), false);
  }
  assert.equal(await availability(), 1000000);
  assert.equal(records.notificationReads.length, 0);

  const openAf = { ...order, id: "PED-AF-ABERTA", status: "em aberto", versao: 1,
    tipo_documento: "AF", AF: "123", identificado: true };
  records.orders.push(openAf);
  records.invoices.push({ orderId: openAf.id });
  assert.equal((await remove(token("2"), 1, openAf.id)).status, 409);
  records.invoices.pop();
  assert.equal((await remove(token("2"), 1, openAf.id)).status, 204);
  assert.equal(records.orders.some((item) => item.id === openAf.id), false);
  assert.equal(await availability(), 1000000);
});

test("compradores excluem dispensa aprovada e vínculos somente sem registros protegidos", async (t) => {
  const { request, records, token } = await setup(t);
  const parent = { id: "PED-DISPENSA", origem: "dispensa", status: "aprovado", versao: 3, itens: [{ quantidade_entregue: 0 }] };
  const child = { id: "PED-FILHO", dispensaId: parent.id, versao: 2, itens: [{ quantidade_entregue: 0 }] };
  records.orders.push(parent, child);
  records.exemptionDocuments.push({ orderId: parent.id }, { orderId: "outro" });
  records.notificationReads.push({ orderId: parent.id }, { orderId: child.id }, { orderId: "outro" });
  const remove = (auth, versao) => request(`/api/exemptions/${parent.id}`, { method: "DELETE", token: auth, body: { versao } });

  assert.equal((await remove(token("1"), 3)).status, 403);
  assert.equal((await remove(token("2"), 0)).status, 400);
  assert.equal((await remove(token("2"), 2)).status, 409);
  for (const target of [parent, child]) {
    target.itens[0].quantidade_entregue = 1;
    assert.equal((await remove(token("2"), 3)).status, 409);
    target.itens[0].quantidade_entregue = 0;
    target.cancelamentos = [{ status: "recusado" }];
    assert.equal((await remove(token("2"), 3)).status, 409);
    target.cancelamentos = [];
    for (const collection of [records.invoices, records.cancellationAttachments]) {
      collection.push({ orderId: target.id });
      assert.equal((await remove(token("2"), 3)).status, 409);
      collection.pop();
    }
  }
  assert.ok(records.orders.includes(parent) && records.orders.includes(child));
  assert.equal(records.exemptionDocuments.length, 2);
  assert.equal((await remove(token("2"), 3)).status, 204);
  assert.equal(records.orders.includes(parent), false);
  assert.equal(records.orders.includes(child), false);
  assert.deepEqual(records.exemptionDocuments, [{ orderId: "outro" }]);
  assert.deepEqual(records.notificationReads, [{ orderId: "outro" }]);

  records.users.push({ username: "admin", role: "administrador" });
  records.sessions.push({ username: "admin", tokenHash: hashToken(token("4")), expiresAt: new Date(Date.now() + 60000) });
  records.orders.push({ ...parent, id: "PED-ADMIN", versao: 1 });
  assert.equal((await request("/api/exemptions/PED-ADMIN", {
    method: "DELETE", token: token("4"), body: { versao: 1 }
  })).status, 204);
});

function examplePdf() {
  const lines = [
    "Pregao Eletronico Registro de Precos n 010/2026",
    "Para a licitante FORNECEDOR EXEMPLO, inscrita no CNPJ sob o n 12.345.678/0001-90,",
    "ITEM DESCRICAO QUANT UNIDADE MARCA VALOR UNIT VALOR TOTAL",
    "1", "BLOCO COM 50 FOLHAS", "5 UNIDADE MARCA R$ 20,30 R$ 101,50"
  ];
  const stream = `BT /F1 10 Tf 40 780 Td 14 TL ${lines.map((line) => `(${line}) Tj T*`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const start = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return pdf;
}

test("prévia lê PDF localmente e exige autorização de comprador", async (t) => {
  const { request, token } = await setup(t);
  const file = (contents, filename = "homologacao.pdf") => {
    const form = new FormData();
    form.append("file", new Blob([contents]), filename);
    return form;
  };
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("1"), body: file(examplePdf()) })).status, 403);
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: file("inválido") })).status, 400);
  const response = await request("/api/imports/preview", { method: "POST", token: token("2"), body: file(examplePdf()) });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.items.length, 1);
  assert.equal(preview.items[0].quantity, 5);
  assert.equal(preview.items[0].price, 20.3);
});

test("importa pregão a partir de planilha revisada e rejeita dados inseguros", async (t) => {
  const { request, token, records } = await setup(t);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Pregão");
  sheet.getCell("B1").value = "Pregão exemplo";
  sheet.getCell("B2").value = "010/2026";
  sheet.getRow(4).values = headers;
  sheet.getRow(5).values = [3, 7, "Papel A4", "Marca A", "PACOTE", 10.5, 25.5, "01234567000189", "Fornecedor"];
  const form = async (type = "pregoes", filename = "pregao.xlsx", book = workbook) => {
    const data = new FormData();
    data.append("type", type);
    data.append("file", new Blob([await book.xlsx.writeBuffer()]), filename);
    return data;
  };
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("1"), body: await form() })).status, 403);
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("pregoes", "arquivo.pdf") })).status, 400);
  const response = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form() });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.deepEqual(preview.items[0], { number: 7, lot: 3, description: "Papel A4", unit: "Pacote",
    quantity: 10.5, price: 25.5, supplierName: "Fornecedor", supplierCnpj: "01234567000189", brand: "Marca A" });
  assert.equal((await request("/api/imports", { method: "POST", token: token("2"), body: {
    type: "pregoes", ...preview, expiresOn: "2099-12-31", items: [{ ...preview.items[0], brand: "  " }]
  } })).status, 400);
  assert.equal((await request("/api/imports", { method: "POST", token: token("2"), body: {
    type: "pregoes", ...preview, expiresOn: "2099-12-31"
  } })).status, 400);
  const confirmed = await request("/api/imports", { method: "POST", token: token("2"), body: {
    type: "pregoes", ...preview, expiresOn: "2099-12-31", items: [{ ...preview.items[0], quantity: 10 }]
  } });
  assert.equal(confirmed.status, 201);
  assert.equal(records.tenders.at(-1).items[0].total, 10000);
  assert.equal(records.tenders.at(-1).items[0].brand, "Marca A");
  assert.equal(records.tenders.at(-1).name, "Pregão exemplo");
  assert.equal(records.tenders.at(-1).number, "010/2026");
  sheet.getCell("B1").value = { richText: [{ text: "Pregão " }, { text: "formatado", font: { bold: true } }] };
  sheet.getCell("C5").value = { richText: [{ text: "Papel " }, { text: "A4", font: { bold: true } }] };
  const formatted = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form() });
  assert.equal(formatted.status, 200);
  const formattedPreview = await formatted.json();
  assert.equal(formattedPreview.name, "Pregão formatado");
  assert.equal(formattedPreview.number, "010/2026");
  assert.equal(formattedPreview.items[0].description, "Papel A4");
  sheet.getCell("C5").value = { formula: "\"Papel A4\"", result: "Papel A4" };
  const formulaDescription = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form() });
  assert.equal(formulaDescription.status, 400);
  sheet.getCell("C5").value = "Papel A4";
  sheet.getCell("D5").value = null;
  const blankBrand = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form() });
  assert.equal((await blankBrand.json()).items[0].brand, "");
  const oldWorkbook = new ExcelJS.Workbook();
  const oldSheet = oldWorkbook.addWorksheet("Pregão");
  oldSheet.getCell("B1").value = "Pregão exemplo";
  oldSheet.getCell("B2").value = "010/2026";
  oldSheet.getRow(4).values = ["Item", "Lote", "Descrição completa", "Unidade", "Quantidade", "Preço unitário", "Fornecedor", "CPF/CNPJ"];
  oldSheet.getRow(5).values = [1, null, "Papel A4", "PACOTE", 10.5, 25.5, "Fornecedor", "01234567000189"];
  const legacy = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("pregoes", "pregao.xlsx", oldWorkbook) });
  assert.equal(legacy.status, 200);
  assert.equal((await legacy.json()).items[0].brand, "");
  oldSheet.getCell("I4").value = "Marca";
  oldSheet.getCell("I5").value = "Marca antiga";
  const legacyBrand = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("pregoes", "pregao.xlsx", oldWorkbook) });
  assert.equal(legacyBrand.status, 200);
  assert.equal((await legacyBrand.json()).items[0].brand, "Marca antiga");
  oldSheet.getCell("I4").value = null;
  oldSheet.getCell("I5").value = null;
  oldSheet.getRow(5).values = [1, null, "Papel A4", "PACOTE", 10.5];
  const desert = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("pregoes", "pregao.xlsx", oldWorkbook) });
  assert.equal(desert.status, 200);
  assert.deepEqual([(await desert.json()).items[0].price], [null]);
  sheet.getCell("D5").value = "Marca A";
  sheet.getCell("H5").value = 1234567000189;
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form() })).status, 400);
  sheet.getCell("H5").value = "01234567000189";
  sheet.getCell("G5").value = { formula: "1+1", result: 2 };
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form() })).status, 400);
  sheet.getCell("G5").value = 25.5;
  sheet.getRow(1005).values = [2, 1, "Outro", "Marca", "UN", 1, 1, "01234567000189", "Fornecedor"];
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form() })).status, 400);
});

test("importação em blocos valida itens e identifica pregões por nome e número", async (t) => {
  const { request, token, records } = await setup(t);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Pregão");
  sheet.getCell("B1").value = "Pregão exemplo";
  sheet.getCell("B2").value = "010/2026";
  sheet.getRow(4).values = headers;
  for (let i = 1; i <= 1000; i++) sheet.getRow(i + 4).values = [1, i, "Papel", "", "un", 1, null, "", ""];
  const form = new FormData();
  form.append("type", "pregoes");
  form.append("file", new Blob([await workbook.xlsx.writeBuffer()]), "pregao.xlsx");
  const previewResponse = await request("/api/imports/preview", { method: "POST", token: token("2"), body: form });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.items.length, 1000);
  const batches = Array.from({ length: 5 }, (_, index) => preview.items.slice(index * 200, (index + 1) * 200));
  const post = (body) => request("/api/imports", { method: "POST", token: token("2"), body });
  const base = { type: "pregoes", name: preview.name, number: preview.number, expiresOn: "2099-12-31", batches };
  records.tenders.push({ id: "legacy", name: "Pregão legado", number: "0010/2026", importKey: "pregao:10/2026", items: [] });
  assert.equal((await post({ ...base, name: "Pregão legado" })).status, 409);
  const duplicate = [batches[0], [{ ...batches[1][0], number: 1 }]];
  assert.equal((await post({ ...base, batches: duplicate })).status, 400);
  assert.equal(records.tenders.length, 2);
  assert.equal((await post({ ...base, batches: [preview.items.slice(0, 201)] })).status, 400);
  assert.equal((await post({ ...base, batches: [...batches, [preview.items[0]]] })).status, 400);
  assert.equal((await post(base)).status, 201);
  assert.equal(records.tenders.at(-1).items.length, 1000);
  const imported = records.tenders.at(-1);
  const edit = { name: imported.name, expiresOn: imported.expiresOn, items: imported.items.map((item) => ({
    ...item, total: item.total / 1000
  })) };
  assert.equal((await request(`/api/tenders/${imported.id}`, { method: "PUT", token: token("2"), body: edit })).status, 200);
  assert.equal((await post({ ...base, name: "  PREGÃO   EXEMPLO ", number: "10/2026" })).status, 409);
  assert.equal((await post({ ...base, name: "Outro pregão" })).status, 201);
  assert.equal((await post({ ...base, number: "11/2026" })).status, 201);
});

test("exclui somente licitações sem pedidos e exige permissão de comprador", async (t) => {
  const { request, token, records } = await setup(t);
  assert.equal((await request("/api/tenders/tender", { method: "DELETE", token: token("1") })).status, 403);
  records.orders.push({ id: "PED-000003", tenderId: "tender", status: "concluido" });
  assert.equal((await request("/api/tenders/tender", { method: "DELETE", token: token("2") })).status, 409);
  assert.ok(records.tenders.some((entry) => entry.id === "tender"));
  records.orders.pop();
  assert.equal((await request("/api/tenders/tender", { method: "DELETE", token: token("2") })).status, 204);
  assert.equal(records.tenders.length, 0);
  assert.equal(records.catalogItems.length, 1);
  assert.equal(records.suppliers.length, 1);
});

test("descrições longas de pregão são importadas e disponibilizadas com nome abreviado", async (t) => {
  const { request, token, records } = await setup(t);
  const description = `${"Produto com embalagem ".repeat(5)}${"A".repeat(1890)}`;
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Pregão");
  sheet.getCell("B1").value = "Pregão longo";
  sheet.getCell("B2").value = "101/2026";
  sheet.getRow(4).values = headers;
  sheet.getRow(5).values = [1, 1, description, "", "un", 2, null, "", ""];
  const form = async () => {
    const data = new FormData();
    data.append("type", "pregoes");
    data.append("file", new Blob([await workbook.xlsx.writeBuffer()]), "pregao.xlsx");
    return data;
  };
  let response = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form() });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.items[0].description, description);
  response = await request("/api/imports", { method: "POST", token: token("2"), body: { type: "pregoes", ...preview, expiresOn: "2099-12-31" } });
  assert.equal(response.status, 201);
  const product = records.catalogItems.find((item) => item.description === description);
  assert.equal(product.name, "Produto com embalagem Produto com embalagem Produto com embalagem Produto com embalagem Produto com");
  assert.equal(product.description, description);
  assert.equal(product.description.length, 2000);
  sheet.getCell("C5").value = description + "A";
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form() })).status, 400);
  records.catalogItems[0].description = description;
  const available = await (await request(`/api/tenders/tender/availability?departmentId=${departmentC}`, { token: token("1") })).json();
  assert.equal(available[0].description, "Item");
  assert.equal(available[0].fullDescription, description);
});

test("cadastro manual e importação de itens respeitam limites de nome e descrição", async (t) => {
  const { request, token } = await setup(t);
  const item = { name: "N".repeat(100), abbreviation: "Nome", unitId: "unit", itemType: "material", description: `${"D".repeat(999)}\n${"D".repeat(1000)}` };
  const create = (body) => request("/api/catalog-items", { method: "POST", token: token("1"), body });
  let response = await create(item);
  assert.equal(response.status, 201);
  const saved = await response.json();
  assert.equal(saved.description, item.description);
  assert.equal((await create({ ...item, name: item.name + "N" })).status, 400);
  assert.equal((await create({ ...item, description: item.description + "D" })).status, 400);
  assert.equal((await request(`/api/catalog-items/${saved.id}`, { method: "PATCH", token: token("2"), body: item })).status, 200);
  assert.equal((await request(`/api/catalog-items/${saved.id}`, { method: "PATCH", token: token("2"), body: { ...item, name: item.name + "N" } })).status, 400);
  const record = { shortName: item.name, description: item.description, unit: "un" };
  const importItems = (entry) => request("/api/imports", { method: "POST", token: token("2"), body: { type: "itens", items: [entry] } });
  assert.equal((await importItems(record)).status, 201);
  assert.equal((await importItems({ ...record, shortName: record.shortName + "N" })).status, 400);
  assert.equal((await importItems({ ...record, description: record.description + "D" })).status, 400);
});

test("classificação é obrigatória no cadastro manual e ao editar itens antigos", async (t) => {
  const { request, token } = await setup(t);
  const buyer = token("2");
  const body = { name: "Produto", abbreviation: "Produto", unitId: "unit", description: "" };
  const create = (item) => request("/api/catalog-items", { method: "POST", token: buyer, body: item });
  for (const itemType of [undefined, "", "outro", null]) {
    assert.equal((await create({ ...body, itemType })).status, 400);
  }
  for (const itemType of ["material", "servico", "patrimonio"]) {
    const response = await create({ ...body, itemType });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).itemType, itemType);
  }
  const update = (item) => request("/api/catalog-items/item", { method: "PATCH", token: buyer, body: item });
  assert.equal((await update(body)).status, 400);
  const typeOnly = await update({ itemType: "material" });
  assert.equal(typeOnly.status, 200);
  const updatedItem = await typeOnly.json();
  assert.equal(updatedItem.itemType, "material");
  assert.equal(updatedItem.unitId, "unit");
  assert.equal(updatedItem.unit, "un");
  const response = await update({ ...body, itemType: "servico" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).itemType, "servico");
  const items = await (await request("/api/catalog-items", { token: buyer })).json();
  assert.equal(items.find((item) => item.id === "item").itemType, "servico");
});

test("naturezas são opcionais, editáveis e protegidas enquanto vinculadas a itens", async (t) => {
  const { request, token } = await setup(t);
  const buyer = token("2");
  assert.equal((await request("/api/item-natures", { method: "POST", token: token("1"), body: { name: "Consumo" } })).status, 403);
  let response = await request("/api/item-natures", { method: "POST", token: buyer, body: { name: "Materiais de expediente" } });
  assert.equal(response.status, 201);
  const nature = await response.json();
  const item = { name: "Papel", abbreviation: "PAP", unitId: "unit", description: "", natureId: nature.id, itemType: "material" };
  response = await request("/api/catalog-items", { method: "POST", token: buyer, body: item });
  assert.equal(response.status, 201);
  const saved = await response.json();
  assert.equal(saved.natureId, nature.id);
  assert.equal((await request(`/api/item-natures/${nature.id}`, { method: "DELETE", token: buyer })).status, 409);
  assert.equal((await request(`/api/item-natures/${nature.id}`, { method: "PATCH", token: buyer, body: { name: "Expediente" } })).status, 200);
  assert.equal((await (await request("/api/item-natures", { token: buyer })).json())[0].name, "Expediente");
  const { natureId, ...legacyItem } = item;
  response = await request(`/api/catalog-items/${saved.id}`, { method: "PATCH", token: buyer, body: legacyItem });
  assert.equal((await response.json()).natureId, nature.id);
  assert.equal((await request(`/api/catalog-items/${saved.id}`, { method: "PATCH", token: buyer, body: { ...item, natureId: "inexistente" } })).status, 400);
  response = await request(`/api/catalog-items/${saved.id}`, { method: "PATCH", token: buyer, body: { ...item, natureId: "" } });
  assert.equal((await response.json()).natureId, "");
  assert.equal((await request(`/api/item-natures/${nature.id}`, { method: "DELETE", token: buyer })).status, 204);
  assert.equal((await request("/api/catalog-items", { method: "POST", token: buyer, body: { ...item, natureId: nature.id } })).status, 400);
  assert.equal((await request("/api/catalog-items", { method: "POST", token: buyer, body: { ...item, natureId: null } })).status, 400);
  assert.equal((await request("/api/catalog-items", { method: "POST", token: buyer, body: legacyItem })).status, 201);
});

test("emoji da natureza é opcional, persistido e validado", async (t) => {
  const { request, token } = await setup(t);
  const buyer = token("2");
  let response = await request("/api/item-natures", { method: "POST", token: buyer, body: { name: "Consumo", emoji: "📦" } });
  assert.equal(response.status, 201);
  const nature = await response.json();
  assert.equal(nature.emoji, "📦");
  assert.equal((await (await request("/api/item-natures", { token: buyer })).json())[0].emoji, "📦");
  const update = (body) => request(`/api/item-natures/${nature.id}`, { method: "PATCH", token: buyer, body });
  response = await update({ name: "Materiais" });
  assert.equal((await response.json()).emoji, "📦");
  response = await update({ name: "Materiais", emoji: "👩‍🔬" });
  assert.equal((await response.json()).emoji, "👩‍🔬");
  response = await update({ name: "Materiais", emoji: "🇧🇷" });
  assert.equal((await response.json()).emoji, "🇧🇷");
  for (const emoji of ["texto", "📦📦", null]) {
    assert.equal((await update({ name: "Materiais", emoji })).status, 400);
  }
  response = await update({ name: "Materiais", emoji: "" });
  assert.equal((await response.json()).emoji, "");
  response = await request("/api/item-natures", { method: "POST", token: buyer, body: { name: "Antiga" } });
  assert.equal((await response.json()).emoji, "");
});

test("vínculos impedem exclusões e a API informa os motivos em todos os cadastros", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2");
  const nature = { id: "n1", name: "Consumo" };
  const unit = { id: "u1", name: "Caixa" };
  const product = { id: "i1", name: "Papel", unitId: "u1", natureId: "n1" };
  const location = { id: "l1", name: "Local" };
  const tender = { id: "t1", name: "Pregão", limitsByDepartment: false, departmentIds: [departmentA],
    items: [{ itemId: "i1", supplierId: "s1", allocations: [{ departmentId: departmentB }] }] };
  const supplier = { id: "s1", name: "Empresa", code: "e".repeat(16) };
  records.itemNatures.push(nature);
  records.units.push(unit);
  records.catalogItems.push(product);
  records.deliveryLocations.push(location);
  records.tenders.push(tender);
  records.suppliers.push(supplier);
  records.orders.push({ id: "o1", tenderId: "t1", departmentId: departmentA, deliveryLocationId: "l1",
    codigo_fornecedor: supplier.code, itens: [{ catalogItemId: "i1" }] });
  records.users.push({ username: "representante", displayName: "Representante", role: "fornecedor", supplierCode: supplier.code, accountStatus: "approved" });
  records.users.push({ username: "pendente", role: "fornecedor", supplierCode: supplier.code, accountStatus: "pending" });
  records.users.push({ username: "recusado", role: "fornecedor", supplierCode: supplier.code, accountStatus: "rejected" });
  assert.equal((await request("/api/catalog/deletion-blockers", { token: token("1") })).status, 403);
  let blockers = await (await request("/api/catalog/deletion-blockers", { token: buyer })).json();
  for (const [type, id] of [["units", "u1"], ["natures", "n1"], ["items", "i1"], ["locations", "l1"],
    ["tenders", "t1"], ["departments", departmentA], ["departments", departmentB], ["suppliers", "s1"]]) assert.ok(blockers[type][id], type);
  for (const path of ["/api/units/u1", "/api/item-natures/n1", "/api/catalog-items/i1", "/api/delivery-locations/l1",
    "/api/tenders/t1", `/api/departments/${departmentA}`, `/api/departments/${departmentB}`, "/api/suppliers/s1"]) {
    assert.equal((await request(path, { method: "DELETE", token: buyer })).status, 409, path);
  }
  const representatives = await (await request("/api/suppliers/s1/representatives", { token: buyer })).json();
  assert.deepEqual(representatives, [{ username: "representante", displayName: "Representante" }]);
  assert.equal((await request("/api/suppliers/s1/representatives", { token: token("1") })).status, 403);
  records.orders.splice(records.orders.findIndex((order) => order.id === "o1"), 1);
  assert.equal((await request("/api/suppliers/s1", { method: "DELETE", token: buyer })).status, 409);
  records.tenders.splice(records.tenders.findIndex((entry) => entry.id === "t1"), 1);
  assert.equal((await request("/api/suppliers/s1", { method: "DELETE", token: buyer })).status, 409);
  records.users.splice(records.users.findIndex((user) => user.username === "representante"), 1);
  assert.equal((await request("/api/suppliers/s1", { method: "DELETE", token: buyer })).status, 409);
  records.users.splice(records.users.findIndex((user) => user.username === "pendente"), 1);
  assert.equal((await request("/api/suppliers/s1", { method: "DELETE", token: buyer })).status, 204);
  assert.equal((await request("/api/catalog-items/i1", { method: "DELETE", token: buyer })).status, 204);
  assert.equal((await request("/api/units/u1", { method: "DELETE", token: buyer })).status, 204);
  assert.equal((await request("/api/item-natures/n1", { method: "DELETE", token: buyer })).status, 204);
  assert.equal((await request("/api/delivery-locations/l1", { method: "DELETE", token: buyer })).status, 204);
  blockers = await (await request("/api/catalog/deletion-blockers", { token: buyer })).json();
  assert.equal(blockers.suppliers.s1, undefined);
});

test("importação aceita 200 descrições completas sem exceder limite do corpo JSON", async (t) => {
  const { request, token } = await setup(t);
  const items = Array.from({ length: 200 }, (_, index) => ({
    shortName: `Item ${index}`, description: `${index} ${"D".repeat(1996)}`, unit: "un"
  }));
  const response = await request("/api/imports", { method: "POST", token: token("2"), body: { type: "itens", items } });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).items, 200);
});

test("importa fornecedores e itens de planilhas sem sobrescrever cadastros existentes", async (t) => {
  const { request, token, records } = await setup(t);
  const workbook = new ExcelJS.Workbook();
  const suppliers = workbook.addWorksheet("Fornecedores");
  suppliers.getRow(1).values = supplierHeaders;
  suppliers.getRow(2).values = ["Fornecedor novo", "01234567000189", "Rua A", "11999999999", "novo@example.test",
    "01001000", 123, "Sala 1", "Observação"];
  suppliers.getRow(3).values = ["Fornecedor incompleto", "98765432000100"];
  const form = async (type) => {
    const data = new FormData();
    data.append("type", type);
    data.append("file", new Blob([await workbook.xlsx.writeBuffer()]), `${type}.xlsx`);
    return data;
  };
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("1"), body: await form("fornecedores") })).status, 403);
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("itens") })).status, 400);
  let response = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("fornecedores") });
  assert.equal(response.status, 200);
  let preview = await response.json();
  assert.equal(preview.items[0].supplierCnpj, "01234567000189");
  assert.equal(preview.items[0].supplierNumber, "123");
  response = await request("/api/imports", { method: "POST", token: token("2"), body: { type: "fornecedores", ...preview } });
  assert.equal(response.status, 201);
  const supplier = records.suppliers.find((entry) => entry.cnpj === "01234567000189");
  assert.equal(supplier.address, "Rua A");
  assert.equal(supplier.cep, "01001-000");
  assert.equal(supplier.number, "123");
  assert.equal(supplier.observation, "Observação");
  assert.equal(records.suppliers.find((entry) => entry.cnpj === "98765432000100").address, "");
  preview.items[0].address = "Endereço diferente";
  await request("/api/imports", { method: "POST", token: token("2"), body: { type: "fornecedores", ...preview } });
  assert.equal(supplier.address, "Rua A");
  suppliers.getCell("B2").value = 1234567000189;
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("fornecedores") })).status, 400);
  suppliers.getCell("B2").value = "01234567000189";
  suppliers.getCell("E2").value = "email inválido";
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("fornecedores") })).status, 400);
  suppliers.getCell("E2").value = null;
  suppliers.getCell("C2").value = null;
  suppliers.getCell("D2").value = null;
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("fornecedores") })).status, 400);

  const items = workbook.addWorksheet("Itens");
  items.getRow(1).values = itemHeaders;
  items.getRow(2).values = ["Papel A4", "Papel sulfite branco tamanho A4", "PACOTE"];
  response = await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("itens") });
  assert.equal(response.status, 200);
  preview = await response.json();
  assert.equal(preview.items[0].unit, "Pacote");
  response = await request("/api/imports", { method: "POST", token: token("2"), body: { type: "itens", ...preview } });
  assert.equal(response.status, 201);
  assert.equal(records.catalogItems.find((item) => item.description === "Papel sulfite branco tamanho A4").name, "Papel A4");
  items.getCell("A2").value = { formula: "\"Papel\"", result: "Papel" };
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("itens") })).status, 400);
  items.getCell("A2").value = "Papel A4";
  items.getRow(202).values = ["Outro", "Outro item", "UN"];
  assert.equal((await request("/api/imports/preview", { method: "POST", token: token("2"), body: await form("itens") })).status, 400);
});

test("importação reutiliza cadastros e disponibiliza o pregão para uso geral", async (t) => {
  const { request, token, records } = await setup(t);
  const doc = "12345678000190";
  const code = crypto.createHash("sha256").update(`CNPJ:${doc}`).digest("hex").slice(0, 16);
  records.suppliers.push({ id: "existing", name: "Fornecedor cadastrado", cnpj: doc, code, address: "Rua", phone: "1", email: "a@example.test" });
  const first = { lot: 1, number: 1, description: "Item", unit: "un", quantity: 5, price: 3, brand: "Marca A",
    supplierName: "Outro nome no PDF", supplierCnpj: doc };
  const second = { lot: 1, number: 2, description: "Produto novo", unit: "CAIXA", quantity: 4, price: 7, brand: "Marca B",
    supplierName: "Novo fornecedor", supplierCnpj: "98765432000100" };
  const payload = { type: "pregoes", name: "Pregão 010/2026", number: "010/2026", expiresOn: "2099-12-31", items: [first, second] };
  assert.equal((await request("/api/imports", { method: "POST", token: token("1"), body: payload })).status, 403);
  const result = await request("/api/imports", { method: "POST", token: token("2"), body: payload });
  assert.equal(result.status, 201);
  const summary = await result.json();
  assert.deepEqual([summary.suppliers, summary.units, summary.items], [1, 1, 1]);
  assert.equal(records.suppliers.find((supplier) => supplier.id === "existing").name, "Fornecedor cadastrado");
  assert.equal(records.suppliers.find((supplier) => supplier.cnpj === second.supplierCnpj).address, "");
  const tender = records.tenders.find((entry) => entry.id === summary.tenderId);
  assert.equal(tender.incompleta, false);
  assert.equal(tender.limitsByDepartment, false);
  assert.equal(tender.items[0].itemId, "item");
  assert.equal((await request(`/api/tenders/${tender.id}/availability?departmentId=${departmentC}`, { token: token("2") })).status, 200);
  assert.equal((await request("/api/orders", { method: "POST", token: token("1"), body: {
    ...validOrder, tenderId: tender.id, fornecedor: "Fornecedor cadastrado", codigo_fornecedor: code, AF: "",
    itens: [{ tenderItemId: tender.items[0].id, descricao: "Item", quantidade: 1, quantidade_entregue: 0, valor_unitario: 3 }]
  } })).status, 201);
  assert.ok((await (await request("/api/tenders", { token: token("1") })).json()).some((entry) => entry.id === tender.id));
  assert.equal((await request("/api/imports", { method: "POST", token: token("2"), body: payload })).status, 409);
  assert.equal((await request("/api/imports", { method: "POST", token: token("2"),
    body: { ...payload, name: "Outro nome", number: "10/2026" } })).status, 201);
  const edit = { name: tender.name, expiresOn: tender.expiresOn, limitsByDepartment: true, items: tender.items.map((entry, index) => ({
    ...entry, total: entry.total / 1000, allocations: index === 0 ? [{ departmentId: departmentC, limit: 5 }] : []
  })) };
  assert.equal((await request(`/api/tenders/${tender.id}`, { method: "PUT", token: token("2"), body: edit })).status, 400);
  edit.items[1].allocations = [{ departmentId: departmentC, limit: 4 }];
  assert.equal((await request(`/api/tenders/${tender.id}`, { method: "PUT", token: token("2"), body: edit })).status, 200);
  assert.equal((await request(`/api/tenders/${tender.id}/availability?departmentId=${departmentC}`, { token: token("1") })).status, 200);
  const suppliersOnly = await request("/api/imports", { method: "POST", token: token("2"), body: { type: "fornecedores", items: [first, second] } });
  assert.equal((await suppliersOnly.json()).suppliers, 0);
  const itemsOnly = await request("/api/imports", { method: "POST", token: token("2"), body: { type: "itens", items: [first, second] } });
  assert.equal((await itemsOnly.json()).items, 0);
});

test("uso geral compartilha o saldo anterior e protege a troca para limites por departamento", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2"), requester = token("1"), legacy = records.tenders[0];
  delete legacy.limitsByDepartment;
  legacy.incompleta = true;
  legacy.items[0].total = 10000;
  legacy.items[0].allocations[0].limit = 2000;
  records.orders.push(
    { id: "historico-c", tenderId: "tender", departmentId: departmentC,
      itens: [{ tenderItemId: "item", quantidade: 4, quantidade_devolvida: 1 }] },
    { id: "historico-b", tenderId: "tender", departmentId: departmentB,
      itens: [{ tenderItemId: "item", quantidade: 2 }] }
  );
  const availability = async (departmentId, user) =>
    (await (await request(`/api/tenders/tender/availability?departmentId=${departmentId}`, { token: user })).json())[0].available;
  assert.equal(await availability(departmentC, requester), 5);
  assert.equal(await availability(departmentB, buyer), 5);
  assert.equal((await request(`/api/departments/${departmentB}`, { method: "DELETE", token: buyer })).status, 409);
  assert.equal((await request(`/api/tenders/tender/availability?departmentId=${departmentB}`, { token: requester })).status, 403);
  assert.equal((await (await request("/api/tenders/summary", { token: requester })).json()).tenders[0].canCreateOrders, true);
  const tender = (await (await request("/api/tenders", { token: buyer })).json())[0];
  assert.equal(tender.limitsByDepartment, false);
  assert.equal(tender.incompleta, undefined);
  const order = { ...validOrder, departmentId: departmentB, AF: "",
    itens: [{ ...validOrder.itens[0], quantidade: 5, quantidade_entregue: 0 }] };
  const created = await request("/api/orders", { method: "POST", token: buyer, body: order });
  assert.equal(created.status, 201);
  const saved = await created.json();
  assert.equal(await availability(departmentC, requester), 0);
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: {
    ...order, departmentId: departmentC, itens: [{ ...order.itens[0], quantidade: 1 }]
  } })).status, 409);
  assert.equal((await request(`/api/orders/${saved.id}`, { method: "PUT", token: buyer, body: {
    ...order, versao: 1, itens: [{ ...order.itens[0], quantidade: 3 }]
  } })).status, 200);
  assert.equal(await availability(departmentC, requester), 2);
  const edit = { name: tender.name, expiresOn: tender.expiresOn, limitsByDepartment: true, items: [{
    ...tender.items[0], brand: "Marca", allocations: [{ departmentId: departmentC, limit: 2 }, { departmentId: departmentB, limit: 8 }]
  }] };
  assert.equal((await request("/api/tenders/tender", { method: "PUT", token: buyer, body: edit })).status, 409);
  edit.items[0].allocations = [{ departmentId: departmentC, limit: 3 }, { departmentId: departmentB, limit: 7 }];
  assert.equal((await request("/api/tenders/tender", { method: "PUT", token: buyer, body: edit })).status, 200);
  assert.equal(await availability(departmentC, requester), 0);
  assert.equal(await availability(departmentB, buyer), 2);
  edit.limitsByDepartment = false;
  edit.items[0].total = 7;
  edit.items[0].allocations = [];
  assert.equal((await request("/api/tenders/tender", { method: "PUT", token: buyer, body: edit })).status, 409);
  edit.items[0].total = 8;
  const generalUpdate = await request("/api/tenders/tender", { method: "PUT", token: buyer, body: edit });
  assert.equal(generalUpdate.status, 200);
  assert.equal((await generalUpdate.json()).items[0].allocations.length, 2);
});

test("número do pregão pode ser criado, editado e removido preservando clientes antigos", async (t) => {
  const { request, token } = await setup(t);
  const buyer = token("2");
  const body = {
    name: "Pregão manual", expiresOn: "2099-12-31",
    items: [{ itemId: "item", lot: 1, number: 1, winnerMode: "item", supplierId: "supplier", price: 3, brand: "Marca", total: 10 }]
  };
  const create = await request("/api/tenders", { method: "POST", token: buyer, body: { ...body, number: " 010/2026 " } });
  assert.equal(create.status, 201);
  const created = await create.json();
  assert.equal(created.number, "010/2026");
  const path = `/api/tenders/${created.id}`;
  const updateBody = { ...body, items: created.items };
  const edit = (value) => request(path, { method: "PUT", token: buyer, body: value });
  for (const number of ["123", "10/26", "a/2026", null]) {
    assert.equal((await edit({ ...updateBody, number })).status, 400);
  }
  const changed = await edit({ ...updateBody, number: "011/2026" });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).number, "011/2026");
  const legacy = await edit(updateBody);
  assert.equal(legacy.status, 200);
  assert.equal((await legacy.json()).number, "011/2026");
  const listed = await (await request("/api/tenders", { token: buyer })).json();
  assert.equal(listed.find((tender) => tender.id === created.id).number, "011/2026");
  const cleared = await edit({ ...updateBody, number: "" });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).number, undefined);
});

test("novo pregão usa saldo geral por padrão sem exigir alocações", async (t) => {
  const { request, token } = await setup(t);
  const response = await request("/api/tenders", { method: "POST", token: token("2"), body: {
    name: "Geral", expiresOn: "2099-12-31", items: [{
      itemId: "item", lot: 1, number: 1, winnerMode: "item", supplierId: "supplier", price: 3, brand: "Marca", total: 10
    }]
  } });
  assert.equal(response.status, 201);
  const tender = await response.json();
  assert.equal(tender.limitsByDepartment, false);
  assert.deepEqual(tender.items[0].allocations, []);
});
test("importação isolada cria apenas os fornecedores ou itens selecionados", async (t) => {
  const { request, token, records } = await setup(t);
  const record = { description: "Produto diferente", unit: "PACOTE",
    supplierName: "Fornecedor novo", supplierCnpj: "98765432000100" };
  const supplierResponse = await request("/api/imports", { method: "POST", token: token("2"),
    body: { type: "fornecedores", items: [record, record] } });
  assert.equal(supplierResponse.status, 201);
  assert.deepEqual(await supplierResponse.json(), { suppliers: 1, units: 0, items: 0, tenderId: "" });
  assert.equal(records.catalogItems.length, 1);
  const itemResponse = await request("/api/imports", { method: "POST", token: token("2"),
    body: { type: "itens", items: [record, record] } });
  assert.equal(itemResponse.status, 201);
  assert.deepEqual(await itemResponse.json(), { suppliers: 0, units: 1, items: 1, tenderId: "" });
  assert.equal(records.suppliers.length, 2);
  const saved = records.catalogItems.find((item) => item.description === record.description);
  assert.equal(saved.unit, "Pacote");
});

test("notificações respeitam participação, acesso, autor e leitura individual", async (t) => {
  const { request, token, records } = await setup(t);
  const created = await (await request("/api/orders", { method: "POST", token: token("1"),
    body: { ...validOrder, AF: "", novos_comentarios: ["Comentário anterior à liberação"] } })).json();
  const id = created.id;
  assert.equal((await (await request("/api/notifications", { token: token("2") })).json()).unread, 0);
  const initialNotifications = await (await request("/api/notifications", { token: token("1") })).json();
  assert.equal(initialNotifications.unread, 1);
  assert.equal(initialNotifications.events[0].orderId, id);
  assert.match(initialNotifications.events[0].text, /Pedido criado/);
  assert.equal((await request(`/api/orders/${id}/notifications/${initialNotifications.events[0].id}/read`,
    { method: "POST", token: token("1") })).status, 204);
  const status = await request(`/api/orders/${id}/status`, { method: "PATCH", token: token("2"),
    body: { status: "em aberto", versao: 1, tipo_documento: "AF", AF: "22" } });
  assert.equal(status.status, 200);
  const supplierNotifications = await (await request("/api/notifications", { token: token("3") })).json();
  assert.equal(supplierNotifications.unread, 1);
  assert.match(supplierNotifications.events[0].text, /liberado/);
  assert.equal((await (await request("/api/notifications", { token: token("2") })).json()).unread, 0);
  const creatorNotifications = await (await request("/api/notifications", { token: token("1") })).json();
  assert.equal(creatorNotifications.unread, 1);
  const eventId = creatorNotifications.events[0].id;
  assert.equal((await request(`/api/orders/${id}/notifications/${eventId}/read`, { method: "POST", token: token("1") })).status, 204);
  assert.equal((await request(`/api/orders/${id}/notifications/${eventId}/read`, { method: "POST", token: token("1") })).status, 204);
  assert.equal(records.notificationReads.length, 2);
  assert.equal((await (await request("/api/notifications", { token: token("1") })).json()).unread, 0);
  assert.equal((await (await request("/api/notifications", { token: token("3") })).json()).unread, 1);
  assert.equal((await request(`/api/orders/${id}/notifications/${eventId}/read`, { method: "POST", token: token("2") })).status, 404);
  assert.equal((await request(`/api/orders/${id}/follow`, { method: "PUT", token: token("3"), body: { following: false } })).status, 200);
  assert.equal((await (await request("/api/notifications", { token: token("3") })).json()).unread, 0);
  const comment = await request(`/api/orders/${id}/comments`, { method: "POST", token: token("1"), body: { texto: "Mensagem nova" } });
  assert.equal(comment.status, 201);
  assert.equal((await (await request("/api/notifications", { token: token("2") })).json()).unread, 1);
  assert.equal((await (await request("/api/notifications", { token: token("3") })).json()).unread, 0);
  assert.equal((await request(`/api/orders/${id}/follow`, { method: "PUT", token: token("3"), body: { following: true } })).status, 200);
  assert.equal((await (await request(`/api/orders/${id}/follow`, { token: token("3") })).json()).following, true);
  assert.equal((await (await request("/api/notifications", { token: token("3") })).json()).unread, 0);
  assert.equal((await request(`/api/orders/${id}/follow`, { method: "PUT", token: token("3"), body: { following: false } })).status, 200);
  await request(`/api/orders/${id}/comments`, { method: "POST", token: token("3"), body: { texto: "Representante voltou" } });
  assert.equal((await (await request(`/api/orders/${id}/follow`, { token: token("3") })).json()).following, true);
  assert.equal((await (await request("/api/notifications", { token: token("3") })).json()).unread, 0);
  await request(`/api/orders/${id}/comments`, { method: "POST", token: token("1"), body: { texto: "Após retorno" } });
  assert.equal((await (await request("/api/notifications", { token: token("3") })).json()).unread, 1);
});

test("notificações mantêm contagem completa e não permitem acompanhar pedido inacessível", async (t) => {
  const { request, token, records } = await setup(t);
  const pending = await (await request("/api/orders", { method: "POST", token: token("1"), body: { ...validOrder, AF: "" } })).json();
  assert.equal((await request(`/api/orders/${pending.id}/follow`, { method: "PUT", token: token("3"), body: { following: true } })).status, 404);
  const order = records.orders.find((entry) => entry.id === pending.id);
  for (let index = 0; index < 101; index++) order.comentarios.push({
    notificationId: crypto.randomUUID(), notificationActor: "bia", texto: `Evento ${index}`, data: new Date().toISOString()
  });
  const result = await (await request("/api/notifications", { token: token("1") })).json();
  assert.equal(result.unread, 102);
  assert.equal(result.events.length, 100);
  assert.equal((await request(`/api/orders/${pending.id}/notifications/${result.events[0].id}/read`, { method: "POST", token: token("3") })).status, 404);
  assert.equal((await request(`/api/orders/${pending.id}/notifications/${result.events[0].id}/read`, { method: "POST", token: token("1") })).status, 204);
  const next = await (await request("/api/notifications", { token: token("1") })).json();
  assert.equal(next.unread, 101);
  assert.equal(next.events.filter((entry) => !entry.read).length, 100);
});

test("pedidos de pregão exigem quantidades inteiras e agrupam itens por fornecedor", async (t) => {
  const { request, token, records } = await setup(t);
  records.catalogItems[0].itemType = "material";
  const tender = records.tenders[0];
  const firstItem = tender.items[0];
  const secondCode = "b".repeat(16);
  records.suppliers.push({ id: "supplier2", name: "Outro fornecedor", code: secondCode });
  records.catalogItems.push({ id: "item2", name: "Outro item", unit: "un", unitId: "unit", itemType: "material" });
  tender.items.push({
    ...firstItem, id: "item2", itemId: "item2", description: "Outro item", number: 2,
    supplierId: "supplier2", supplierName: "Outro fornecedor", supplierCode: secondCode, price: 4
  });
  const order = {
    data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Pregão", tipo_documento: "AF",
    tenderId: tender.id, departmentId: departmentC, deliveryLocationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    novos_comentarios: [], desdobros: [12, 34],
    itens: [
      { tenderItemId: firstItem.id, catalogItemId: firstItem.itemId, descricao: firstItem.description,
        quantidade: 2, quantidade_entregue: 0, valor_unitario: firstItem.price },
      { tenderItemId: "item2", catalogItemId: "item2", descricao: "Outro item",
        quantidade: 3, quantidade_entregue: 0, valor_unitario: 4 }
    ]
  };
  const fractional = { ...order, itens: [{ ...order.itens[0], quantidade: 1.5 }] };
  const rejected = await request("/api/order-groups", { method: "POST", token: token("1"), body: fractional });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /quantidades inteiras/i);
  for (const desdobros of [undefined, [], [1, 1], [1.5], ["1"]]) {
    assert.equal((await request("/api/order-groups", { method: "POST", token: token("1"), body: { ...order, desdobros } })).status, 400);
  }

  const response = await request("/api/order-groups", { method: "POST", token: token("1"), body: order });
  const created = await response.json();
  assert.equal(response.status, 201, created.error);
  assert.equal(created.pedidoPai, true);
  assert.equal(created.creatorName, "Ana Exemplo");
  assert.equal(created.departmentName, "Saúde");
  assert.equal(created.subPedidosDetalhes.length, 2);
  assert.deepEqual(created.desdobros, [12, 34]);
  assert.ok(created.subPedidosDetalhes.every((child) => JSON.stringify(child.desdobros) === JSON.stringify([12, 34])));
  assert.ok(created.subPedidosDetalhes.every((child) => child.creatorName === "Ana Exemplo"));
  assert.deepEqual(created.subPedidosDetalhes.map((child) => [child.fornecedor, child.itens[0].quantidade]), [
    ["Loja", 2], ["Outro fornecedor", 3]
  ]);
  const notifications = (await (await request("/api/notifications", { token: token("1") })).json()).events;
  assert.equal(notifications.filter((entry) => entry.orderId === created.id).length, 1);
  assert.match(notifications.find((entry) => entry.orderId === created.id).text, /Pedido criado/);
  assert.equal(notifications.some((entry) => created.subPedidosDetalhes.some((child) => child.id === entry.orderId)), false);
  const first = created.subPedidosDetalhes[0];
  const edited = await request(`/api/orders/${first.id}`, { method: "PUT", token: token("2"),
    body: { ...validOrder, AF: "", versao: 1, desdobros: [99] } });
  assert.equal(edited.status, 200);
  const parent = (await (await request("/api/orders", { token: token("2") })).json()).find((entry) => entry.id === created.id);
  assert.deepEqual(parent.desdobros, [12, 34]);
  assert.deepEqual(parent.subPedidosDetalhes.find((child) => child.id === first.id).desdobros, [99]);
  assert.deepEqual(parent.subPedidosDetalhes.find((child) => child.id !== first.id).desdobros, [12, 34]);
});

test("pedido misto de pregão separa fornecedor e tipo e usa desdobros independentes", async (t) => {
  const { request, token, records } = await setup(t);
  const tender = records.tenders[0];
  const first = tender.items[0];
  records.catalogItems[0].itemType = "material";
  records.catalogItems.push(
    { id: "patrimonio", name: "Mesa", unit: "un", unitId: "unit", itemType: "patrimonio" },
    { id: "servico", name: "Instalação", unit: "un", unitId: "unit", itemType: "servico" }
  );
  tender.items.push(
    { ...first, id: "patrimonio", itemId: "patrimonio", description: "Mesa", number: 2 },
    { ...first, id: "servico", itemId: "servico", description: "Instalação", number: 3 }
  );
  const body = {
    data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Pregão", tipo_documento: "OS",
    tenderId: tender.id, departmentId: departmentC, deliveryLocationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    novos_comentarios: [], desdobrosAF: [11, 33], desdobrosOS: [22],
    itens: ["item", "patrimonio", "servico"].map((id) => ({
      tenderItemId: id, descricao: id, quantidade: 1, quantidade_entregue: 0, valor_unitario: 3
    }))
  };
  const availability = await (await request(`/api/tenders/tender/availability?departmentId=${departmentC}`, { token: token("1") })).json();
  assert.deepEqual(availability.map((item) => item.itemType), ["material", "patrimonio", "servico"]);
  for (const invalid of [{ ...body, desdobrosOS: [] }, { ...body, desdobrosAF: [11, 11] }]) {
    const response = await request("/api/order-groups", { method: "POST", token: token("1"), body: invalid });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Desdobros (?:AF|OS)/);
  }
  records.catalogItems[2].itemType = "";
  const missingType = await request("/api/order-groups", { method: "POST", token: token("1"), body });
  assert.equal(missingType.status, 400);
  assert.match((await missingType.json()).error, /Classifique o item/);
  records.catalogItems[2].itemType = "servico";
  const response = await request("/api/order-groups", { method: "POST", token: token("1"), body });
  const created = await response.json();
  assert.equal(response.status, 201, created.error);
  assert.equal(created.tipo_documento, "");
  assert.deepEqual(created.desdobros, [11, 33, 22]);
  assert.deepEqual(created.subPedidosDetalhes.map((child) =>
    [child.tipo_documento, child.desdobros, child.itens.map((item) => item.itemType)]), [
    ["AF", [11, 33], ["material", "patrimonio"]], ["OS", [22], ["servico"]]
  ]);
  const child = created.subPedidosDetalhes[0];
  const edited = await request(`/api/orders/${child.id}`, { method: "PUT", token: token("2"), body: {
    ...child, novos_comentarios: [], versao: child.versao
  } });
  assert.equal(edited.status, 200);
  assert.deepEqual((await edited.json()).itens.map((item) => item.itemType), ["material", "patrimonio"]);
  const sharedResponse = await request("/api/order-groups", { method: "POST", token: token("1"),
    body: { ...body, desdobrosAF: [11], desdobrosOS: [11] } });
  const shared = await sharedResponse.json();
  assert.equal(sharedResponse.status, 201, shared.error);
  assert.deepEqual(shared.desdobros, [11]);
  const serviceOnlyResponse = await request("/api/order-groups", { method: "POST", token: token("1"),
    body: { ...body, desdobrosAF: [], itens: body.itens.filter((item) => item.tenderItemId === "servico") } });
  const serviceOnly = await serviceOnlyResponse.json();
  assert.equal(serviceOnlyResponse.status, 201, serviceOnly.error);
  assert.equal(serviceOnly.tipo_documento, "OS");
  assert.deepEqual(serviceOnly.subPedidosDetalhes.map((entry) => [entry.tipo_documento, entry.desdobros]), [["OS", [22]]]);
  const legacy = { ...body, desdobrosAF: undefined, desdobrosOS: undefined, desdobros: [99] };
  const legacyResponse = await request("/api/order-groups", { method: "POST", token: token("1"), body: legacy });
  const legacyCreated = await legacyResponse.json();
  assert.equal(legacyResponse.status, 201, legacyCreated.error);
  assert.ok(legacyCreated.subPedidosDetalhes.every((child) => JSON.stringify(child.desdobros) === "[99]"));
});

test("dispensa exige PDFs, autorização e aprovação antes de gerar AFs isoladas", async (t) => {
  const { request, token, records } = await setup(t);
  const location = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  records.deliveryLocations.push({ id: location, name: "Almoxarifado" });
  records.catalogItems[0].itemType = "material";
  records.catalogItems.push({ id: "item2", name: "Outro", unit: "un", unitId: "unit", itemType: "material" });
  records.suppliers.push({ id: "supplier2", name: "Outro fornecedor", code: "b".repeat(16) });
  records.users.push({ username: "outro", role: "solicitador", departmentIds: [departmentA] });
  records.sessions.push({ username: "outro", tokenHash: hashToken(token("4")), expiresAt: new Date(Date.now() + 60000) });
  const input = {
    data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Dispensa", titulo: "Aquisição de materiais",
    departmentId: departmentC, deliveryLocationId: location, novos_comentarios: [], desdobros: [12, 34],
    itens: ["item", "item2"].map((id, index) => ({ catalogItemId: id, descricao: "Item",
      lote: `Lote ${index + 1}`, numero: String(index + 1),
      quantidade: 2, quantidade_entregue: 0, valor_unitario: 3 }))
  };
  const form = (omit) => {
    const data = new FormData();
    data.append("order", JSON.stringify(input));
    for (const kind of ["termo", "reserva", "demanda"]) {
      if (kind !== omit) data.append(kind, new Blob(["%PDF-1.4 teste"]), `${kind}.pdf`);
    }
    return data;
  };
  assert.equal((await request("/api/exemptions", { method: "POST", token: token("1"), body: form("demanda") })).status, 400);
  const invalidPdf = form("termo");
  invalidPdf.append("termo", new Blob(["não é PDF"]), "termo.pdf");
  assert.equal((await request("/api/exemptions", { method: "POST", token: token("1"), body: invalidPdf })).status, 400);
  for (const desdobros of [undefined, [], [1, 1], [0], ["1"]]) {
    input.desdobros = desdobros;
    assert.equal((await request("/api/exemptions", { method: "POST", token: token("1"), body: form() })).status, 400);
  }
  input.desdobros = [12, 34];
  const createdResponse = await request("/api/exemptions", { method: "POST", token: token("1"), body: form() });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.status, "pendente");
  assert.equal(created.titulo, "Aquisição de materiais");
  assert.deepEqual(created.desdobros, [12, 34]);
  assert.deepEqual(created.desdobrosAF, [12, 34]);
  assert.deepEqual(created.desdobrosOS, []);
  assert.equal(created.creatorName, "Ana Exemplo");
  assert.deepEqual(created.itens.map(({ lote, numero }) => [lote, numero]), [["Lote 1", "1"], ["Lote 2", "2"]]);
  assert.equal((await request(`/api/exemptions/${created.id}/documents`, { token: token("4") })).status, 404);
  assert.equal((await request(`/api/exemptions/${created.id}/documents`, { token: token("3") })).status, 403);
  assert.equal((await (await request(`/api/exemptions/${created.id}/documents`, { token: token("1") })).json()).length, 3);
  const doc = await request(`/api/exemptions/${created.id}/documents/termo`, { token: token("2") });
  assert.equal(await doc.text(), "%PDF-1.4 teste");
  const formalization = { versao: 1, supplierId: "supplier", tipo_documento: "AF", AF: "99", itens: [{ codigo: 1, preco: 4 }] };
  assert.equal((await request(`/api/exemptions/${created.id}/formalizations`, { method: "POST", token: token("2"), body: formalization })).status, 409);
  assert.equal((await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: token("2"),
    body: { versao: 1, status: "em aberto", tipo_documento: "AF", AF: "99" } })).status, 400);
  const approved = await request(`/api/exemptions/${created.id}/decision`, { method: "PATCH", token: token("2"),
    body: { versao: 1, decision: "aprovado" } });
  assert.equal(approved.status, 200);
  assert.equal((await approved.json()).status, "aprovado");
  assert.equal(records.orders.find((order) => order.id === created.id).status, "aprovado");
  formalization.versao = 2;
  const first = await request(`/api/exemptions/${created.id}/formalizations`, { method: "POST", token: token("2"),
    body: { ...formalization, desdobros: [999] } });
  assert.equal(first.status, 201);
  const child = await first.json();
  assert.equal(child.itens.length, 1);
  assert.deepEqual(child.desdobros, [12, 34]);
  assert.equal(child.creatorName, "Ana Exemplo");
  const creatorEvents = (await (await request("/api/notifications", { token: token("1") })).json()).events;
  assert.ok(creatorEvents.some((entry) => entry.orderId === created.id && /aprovado/.test(entry.text)));
  assert.ok(creatorEvents.some((entry) => entry.orderId === child.id && /gerada/.test(entry.text)));
  assert.ok((await (await request("/api/notifications", { token: token("3") })).json()).events.some((entry) => entry.orderId === child.id));
  assert.equal(child.itens[0].valor_unitario, 4);
  assert.notEqual(child.codigo_publico, child.codigo_fornecedor);
  assert.equal(child.codigo_publico.length, 32);
  assert.equal((await request(`/api/orders/${child.id}`, { method: "PUT", token: token("2"), body: {
    ...validOrder, versao: 1
  } })).status, 400);
  assert.equal((await request(`/api/exemptions/${created.id}/formalizations`, { method: "POST", token: token("2"), body: formalization })).status, 409);
  const second = await request(`/api/exemptions/${created.id}/formalizations`, { method: "POST", token: token("2"), body: {
    versao: 3, supplierId: "supplier2", tipo_documento: "AF", AF: "100", itens: [{ codigo: 2, preco: 5 }]
  } });
  assert.equal(second.status, 201);
  assert.deepEqual((await second.json()).desdobros, [12, 34]);
  assert.equal(records.orders.find((order) => order.id === created.id).status, "formalizado");
  const updatedTitle = await request(`/api/exemptions/${created.id}/title`, { method: "PATCH", token: token("2"),
    body: { versao: 4, titulo: "Contratação atualizada" } });
  assert.equal(updatedTitle.status, 200);
  assert.equal((await updatedTitle.json()).titulo, "Contratação atualizada");
  assert.equal(records.orders.find((order) => order.id === child.id).titulo, "Contratação atualizada");
  const supplierOrders = await (await request("/api/orders", { token: token("3") })).json();
  assert.ok(supplierOrders.some((order) => order.id === child.id));
  assert.ok(!supplierOrders.some((order) => order.id === created.id || order.fornecedor === "Outro fornecedor"));
  const oldLink = await (await request(`/api/orders?code=${child.codigo_fornecedor}`)).json();
  assert.ok(!oldLink.some((order) => order.id === child.id));
  const publicOrders = await (await request(`/api/orders?code=${child.codigo_publico}`)).json();
  assert.equal(publicOrders.length, 1);
  assert.equal(publicOrders[0].id, child.id);
  assert.deepEqual(publicOrders[0].desdobros, [12, 34]);
  assert.equal(publicOrders[0].comentarios, undefined);
  const rejected = await (await request("/api/exemptions", { method: "POST", token: token("1"), body: form() })).json();
  assert.equal((await request(`/api/exemptions/${rejected.id}/decision`, { method: "PATCH", token: token("2"),
    body: { versao: 1, decision: "indeferido" } })).status, 200);
  assert.equal((await request(`/api/exemptions/${rejected.id}/decision`, { method: "PATCH", token: token("2"),
    body: { versao: 2, decision: "aprovado" } })).status, 409);
  assert.equal((await request(`/api/exemptions/${rejected.id}/formalizations`, { method: "POST", token: token("2"),
    body: { ...formalization, versao: 2 } })).status, 409);
  const legacy = await (await request("/api/exemptions", { method: "POST", token: token("1"), body: form() })).json();
  delete records.orders.find((order) => order.id === legacy.id).desdobros;
  assert.equal((await request(`/api/exemptions/${legacy.id}/decision`, { method: "PATCH", token: token("2"),
    body: { versao: 1, decision: "aprovado" } })).status, 200);
  const legacyRecord = records.orders.find((order) => order.id === legacy.id);
  delete legacyRecord.desdobrosAF;
  delete legacyRecord.desdobrosOS;
  for (const desdobros of [undefined, null, [], "1", [0], [-1], [1.5], ["1"], [true], [null], [1, 1], [Number.MAX_SAFE_INTEGER + 1]]) {
    const invalid = await request(`/api/exemptions/${legacy.id}/formalizations`, { method: "POST", token: token("2"),
      body: { ...formalization, versao: 2, AF: "101", desdobros } });
    assert.equal(invalid.status, 400, JSON.stringify(desdobros));
    assert.equal(Object.hasOwn(legacyRecord, "desdobros"), false);
    assert.equal(legacyRecord.versao, 2);
    assert.equal(records.orders.some((order) => order.dispensaId === legacy.id), false);
  }
  const legacyChild = await request(`/api/exemptions/${legacy.id}/formalizations`, { method: "POST", token: token("2"),
    body: { ...formalization, versao: 2, AF: "101", desdobros: [7, Number.MAX_SAFE_INTEGER] } });
  assert.equal(legacyChild.status, 201);
  assert.deepEqual((await legacyChild.json()).desdobros, [7, Number.MAX_SAFE_INTEGER]);
  assert.deepEqual(legacyRecord.desdobros, [7, Number.MAX_SAFE_INTEGER]);
  const legacySecond = await request(`/api/exemptions/${legacy.id}/formalizations`, { method: "POST", token: token("2"),
    body: { versao: 3, supplierId: "supplier2", tipo_documento: "AF", AF: "102",
      itens: [{ codigo: 2, preco: 5 }], desdobros: [1, 1] } });
  assert.equal(legacySecond.status, 201);
  assert.deepEqual((await legacySecond.json()).desdobros, [7, Number.MAX_SAFE_INTEGER]);
  assert.deepEqual(legacyRecord.desdobros, [7, Number.MAX_SAFE_INTEGER]);
  assert.deepEqual(records.orders.filter((order) => order.dispensaId === legacy.id).map((order) => order.desdobros),
    [[7, Number.MAX_SAFE_INTEGER], [7, Number.MAX_SAFE_INTEGER]]);
  const item = await request("/api/catalog-items", { method: "POST", token: token("1"), body: {
    name: "Produto novo", abbreviation: "Produto novo", unitId: "unit", description: "Descrição", itemType: "material"
  } });
  assert.equal(item.status, 201);
  input.departmentId = departmentB;
  assert.equal((await request("/api/exemptions", { method: "POST", token: token("2"), body: form() })).status, 201);
  assert.equal((await request(`/api/departments/${departmentB}`, { method: "DELETE", token: token("2") })).status, 409);
});

test("AF e OS identificadas preservam os itens existentes na edição", async (t) => {
  const { request, token, records } = await setup(t);
  const { tenderId, departmentId, ...base } = validOrder;
  for (const [index, type] of ["AF", "OS"].entries()) {
    const current = records.orders[index];
    const items = [
      { codigo: 1, descricao: "Primeiro", quantidade: 2, quantidade_entregue: 0, valor_unitario: 3 },
      { codigo: 2, descricao: "Segundo", quantidade: 1, quantidade_entregue: 0, valor_unitario: 4 }
    ];
    Object.assign(current, { ...base, tipo_documento: type, identificado: true, itens: items });
    const body = { ...base, tipo_documento: type, codigo_fornecedor: current.codigo_fornecedor,
      cnpj_fornecedor: "12ABC345000190",
      versao: 1, itens: items.map((item) => ({ ...item })) };
    const update = (value) => request(`/api/orders/${current.id}`, { method: "PUT", token: token("2"), body: value });
    const removed = await update({ ...body, itens: [body.itens[1]] });
    assert.equal(removed.status, 400);
    assert.match((await removed.json()).error, /não podem ser renomeados ou removidos/);
    const renamed = await update({ ...body, itens: [{ ...body.itens[0], descricao: "Alterado" }, body.itens[1]] });
    assert.equal(renamed.status, 400);
    const saved = await update({ ...body, itens: [{ ...body.itens[0], quantidade: 3 }, body.itens[1]] });
    assert.equal(saved.status, 200);
    const result = await saved.json();
    assert.equal(result.cnpj_fornecedor, "12ABC345000190");
    assert.deepEqual(result.itens.map((item) => [item.descricao, item.quantidade]), [["Primeiro", 3], ["Segundo", 1]]);
  }
});

test("dispensa mista gera AF e OS com desdobros próprios e permite editar AF finalizada", async (t) => {
  const { request, token, records } = await setup(t);
  const location = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  records.catalogItems[0].itemType = "material";
  records.catalogItems.push({ id: "service", name: "Diária", unit: "un", unitId: "unit", itemType: "servico" });
  records.suppliers.push({ id: "supplier2", name: "Prestador", code: "b".repeat(16) });
  const input = {
    data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Dispensa", titulo: "Contratação mista",
    departmentId: departmentC, deliveryLocationId: location, novos_comentarios: [],
    desdobrosAF: [11], desdobrosOS: [22],
    itens: [
      { catalogItemId: "item", descricao: "Papel", quantidade: 2, quantidade_entregue: 0, valor_unitario: 3 },
      { catalogItemId: "service", descricao: "Diária", quantidade: 1, quantidade_entregue: 0, valor_unitario: 10 }
    ]
  };
  const makeForm = (order) => {
    const form = new FormData();
    form.append("order", JSON.stringify(order));
    for (const kind of ["termo", "reserva", "demanda"]) {
      form.append(kind, new Blob(["%PDF-1.4 teste"]), `${kind}.pdf`);
    }
    return form;
  };
  assert.equal((await request("/api/exemptions", { method: "POST", token: token("1"),
    body: makeForm({ ...input, desdobrosOS: [] }) })).status, 400);
  const form = makeForm(input);
  const created = await (await request("/api/exemptions", { method: "POST", token: token("1"), body: form })).json();
  assert.deepEqual([created.desdobrosAF, created.desdobrosOS], [[11], [22]]);
  assert.equal((await request(`/api/exemptions/${created.id}/decision`, { method: "PATCH", token: token("2"),
    body: { versao: 1, decision: "aprovado" } })).status, 200);
  const result = await request(`/api/exemptions/${created.id}/formalizations`, { method: "POST", token: token("2"), body: {
    versao: 2, formalizacoes: [
      { supplierId: "supplier", numero: "301", itens: [{ codigo: 1, preco: 4 }] },
      { supplierId: "supplier2", numero: "302", itens: [{ codigo: 2, preco: 12 }] }
    ]
  } });
  assert.equal(result.status, 201);
  const { children } = await result.json();
  assert.deepEqual(children.map(({ tipo_documento, AF, fornecedor, desdobros }) =>
    [tipo_documento, AF, fornecedor, desdobros]), [
    ["AF", "301", "Loja", [11]],
    ["OS", "302", "Prestador", [22]]
  ]);
  assert.equal(children[0].itens[0].itemType, "material");
  assert.equal(children[1].itens[0].itemType, "servico");

  const child = children[0];
  const path = `/api/orders/${child.id}`;
  const completed = await (await request(`${path}/status`, { method: "PATCH", token: token("2"),
    body: { status: "concluido", versao: child.versao } })).json();
  const editBody = {
    versao: completed.versao, data: child.data, data_entrega: child.data_entrega,
    descricao: "Papel revisado", fornecedor: child.fornecedor, codigo_fornecedor: child.codigo_fornecedor,
    AF: "303", tipo_documento: "AF", departmentId: departmentB, deliveryLocationId: location, desdobros: [11],
    itens: [{ descricao: child.itens[0].descricao, quantidade: 2, quantidade_entregue: 2, valor_unitario: 8 }],
    novos_comentarios: []
  };
  const renamed = await request(path, { method: "PUT", token: token("2"), body: {
    ...editBody, itens: [{ ...editBody.itens[0], descricao: "Papel revisado" }]
  } });
  assert.equal(renamed.status, 400);
  assert.match((await renamed.json()).error, /não podem ser renomeados ou removidos/);
  const edited = await request(path, { method: "PUT", token: token("2"), body: editBody });
  assert.equal(edited.status, 200);
  const updatedChild = await edited.json();
  assert.equal(updatedChild.status, "concluido");
  assert.equal(updatedChild.completedAt, completed.completedAt);
  assert.equal(updatedChild.AF, "303");
  assert.equal(updatedChild.departmentId, departmentB);
  assert.equal(updatedChild.departmentName, "Engenharia");
  assert.deepEqual([updatedChild.total, updatedChild.valor_entregue, updatedChild.valor_aberto], [16, 16, 0]);
  const updatedParent = records.orders.find((order) => order.id === created.id);
  assert.equal(updatedParent.departmentId, departmentC);
  assert.equal(records.orders.find((order) => order.id === children[1].id).departmentId, departmentC);
  assert.equal(updatedParent.itens[0].formalizacaoIdentificador, "2026-AF-303");
  assert.equal(updatedParent.itens[0].finalPrice, 8);
  assert.equal(updatedParent.itens[0].descricao, child.itens[0].descricao);
  const title = await request(`/api/exemptions/${child.id}/title`, { method: "PATCH", token: token("2"),
    body: { versao: updatedChild.versao, titulo: "Título corrigido pelo documento" } });
  assert.equal(title.status, 200);
  assert.equal(records.orders.find((order) => order.id === created.id).titulo, "Título corrigido pelo documento");
  assert.ok(records.orders.filter((order) => order.dispensaId === created.id)
    .every((order) => order.titulo === "Título corrigido pelo documento"));
});

test("alteração de departamento em AF de pregão respeita acesso e saldo do destino", async (t) => {
  const { request, records, token } = await setup(t);
  const current = records.orders[0];
  Object.assign(current, { ...validOrder, id: current.id, versao: 1, status: "em aberto", identificado: true, comentarios: [] });
  const tender = records.tenders[0];
  tender.items[0].allocations.push({ departmentId: departmentB, limit: 4000 });
  const update = (body, bearer = token("2")) => request(`/api/orders/${current.id}`, {
    method: "PUT", token: bearer, body: { ...validOrder, versao: 1, ...body }
  });
  assert.equal((await update({ departmentId: departmentB }, token("1"))).status, 403);
  const insufficient = await update({ departmentId: departmentB });
  assert.equal(insufficient.status, 409);
  assert.match((await insufficient.json()).error, /saldo do departamento/);
  assert.equal(current.departmentId, departmentC);
  tender.items[0].allocations[1].limit = 6000;
  tender.departmentIds = [departmentC];
  assert.equal((await update({ departmentId: departmentB })).status, 403);
  tender.departmentIds = [departmentC, departmentB];
  assert.equal((await update({ departmentId: "desconhecido" })).status, 403);
  const saved = await update({ departmentId: departmentB });
  assert.equal(saved.status, 200);
  const result = await saved.json();
  assert.equal(result.departmentId, departmentB);
  assert.equal(result.departmentName, "Engenharia");
  assert.equal(result.tenderId, "tender");
  assert.equal(result.itens[0].quantidade, 5);
});

test("transferência de AF indeferida considera o saldo efetivamente consumido", async (t) => {
  const { request, records, token } = await setup(t);
  const current = records.orders[0];
  Object.assign(current, { ...validOrder, id: current.id, versao: 1, status: "indeferido", identificado: true, comentarios: [] });
  records.tenders[0].items[0].allocations.push({ departmentId: departmentB, limit: 1000 });
  const update = () => request(`/api/orders/${current.id}`, { method: "PUT", token: token("2"),
    body: { ...validOrder, departmentId: departmentB, versao: 1 } });
  assert.equal((await update()).status, 409);
  records.tenders[0].items[0].allocations[1].limit = 2000;
  assert.equal((await update()).status, 200);
});

test("dispensa salva distribuição e encerra agrupando fornecedores e itens fracassados", async (t) => {
  const { request, token, records } = await setup(t);
  records.suppliers.push({ id: "supplier2", name: "Outra loja", code: "b".repeat(16) });
  records.orders.push({
    id: "PED-000100", origem: "dispensa", status: "aprovado", versao: 1,
    data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Dispensa", titulo: "Compras",
    departmentId: departmentC, desdobros: [17], comentarios: [],
    itens: [
      { codigo: 1, itemType: "material", descricao: "Papel", quantidade: 2, quantidade_entregue: 0, valor_unitario: 3 },
      { codigo: 2, itemType: "material", descricao: "Caneta", quantidade: 1, quantidade_entregue: 0, valor_unitario: 4 },
      { codigo: 3, itemType: "material", descricao: "Mesa", quantidade: 1, quantidade_entregue: 0, valor_unitario: 10 },
      { codigo: 4, itemType: "servico", descricao: "Serviço", quantidade: 1, quantidade_entregue: 0, valor_unitario: 7 },
      { codigo: 5, itemType: "material", descricao: "Lápis", quantidade: 1, quantidade_entregue: 0, valor_unitario: 1 }
    ]
  });
  const base = "/api/exemptions/PED-000100";
  const draft = { itens: [
    { codigo: 1, supplierId: "supplier", preco: 5, fracassado: false },
    { codigo: 5, supplierId: "", preco: 1, fracassado: true }
  ], documentos: [
    { supplierId: "supplier", tipo_documento: "AF", numero: "101" },
    { supplierId: "supplier", tipo_documento: "OS", numero: "" }
  ] };
  const saved = await request(`${base}/formalization-draft`, { method: "PATCH", token: token("2"), body: { versao: 1, rascunho: draft } });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).formalizacaoRascunho, draft);
  assert.equal((await request(`${base}/formalization-draft`, { method: "PATCH", token: token("2"),
    body: { versao: 1, rascunho: draft } })).status, 409);
  assert.equal((await request(`${base}/formalization-draft`, { method: "PATCH", token: token("1"),
    body: { versao: 2, rascunho: draft } })).status, 403);
  const reloaded = await (await request("/api/orders", { token: token("2") })).json();
  assert.deepEqual(reloaded.find((entry) => entry.id === "PED-000100").formalizacaoRascunho, draft);
  const close = { versao: 2, encerrar: true, formalizacoes: [
    { supplierId: "supplier", numero: "101", itens: [{ codigo: 1, preco: 5 }, { codigo: 2, preco: 4 }] },
    { supplierId: "supplier2", numero: "102", itens: [{ codigo: 3, preco: 10 }] },
    { supplierId: "supplier2", numero: "103", itens: [{ codigo: 4, preco: 7 }] }
  ], fracassados: [5] };
  assert.equal((await request(`${base}/formalizations`, { method: "POST", token: token("2"), body: { ...close, fracassados: [] } })).status, 400);
  const duplicateSupplier = { ...close, formalizacoes: [
    { supplierId: "supplier", numero: "101", itens: [{ codigo: 1, preco: 5 }] },
    { supplierId: "supplier", numero: "102", itens: [{ codigo: 2, preco: 4 }, { codigo: 3, preco: 10 }] },
    { supplierId: "supplier2", numero: "103", itens: [{ codigo: 4, preco: 7 }] }
  ] };
  assert.equal((await request(`${base}/formalizations`, { method: "POST", token: token("2"), body: duplicateSupplier })).status, 400);
  assert.equal(records.orders.some((entry) => entry.dispensaId === "PED-000100"), false);
  const result = await request(`${base}/formalizations`, { method: "POST", token: token("2"), body: close });
  assert.equal(result.status, 201);
  const { children } = await result.json();
  assert.deepEqual(children.map((child) => [child.fornecedor, child.tipo_documento, child.itens.length]),
    [["Loja", "AF", 2], ["Outra loja", "AF", 1], ["Outra loja", "OS", 1]]);
  const parent = records.orders.find((entry) => entry.id === "PED-000100");
  assert.equal(parent.status, "formalizado");
  assert.equal(parent.itens[4].fracassado, true);
  assert.equal(parent.formalizacaoRascunho, undefined);
  assert.equal((await request(`${base}/formalizations`, { method: "POST", token: token("2"), body: close })).status, 409);
});

test("dispensa pode encerrar todos itens fracassados sem documento", async (t) => {
  const { request, token, records } = await setup(t);
  records.orders.push({ id: "PED-000100", origem: "dispensa", status: "aprovado", versao: 1,
    data: "2026-12-03", comentarios: [], itens: [{ codigo: 1, descricao: "Item" }] });
  const result = await request("/api/exemptions/PED-000100/formalizations", {
    method: "POST", token: token("2"), body: { versao: 1, encerrar: true, formalizacoes: [], fracassados: [1] }
  });
  assert.equal(result.status, 201);
  assert.deepEqual((await result.json()).children, []);
  const parent = records.orders.find((entry) => entry.id === "PED-000100");
  assert.equal(parent.status, "formalizado");
  assert.equal(parent.itens[0].fracassado, true);
});

test("dispensa agrupa por fornecedor, tipo e despesa e preserva desdobros na edição", async (t) => {
  const { request, token, records } = await setup(t);
  const parent = {
    id: "PED-000100", origem: "dispensa", status: "aprovado", versao: 1,
    data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Dispensa",
    departmentId: departmentC, deliveryLocationId: validOrder.deliveryLocationId,
    desdobros: [11, 22], desdobrosAF: [11, 22], comentarios: [],
    itens: [1, 2, 3].map((codigo) => ({ codigo, itemType: "material", descricao: `Item ${codigo}`,
      quantidade: 1, quantidade_entregue: 0, valor_unitario: 3 }))
  };
  records.orders.push(parent);
  const base = "/api/exemptions/PED-000100";
  const draft = { itens: [
    { codigo: 1, supplierId: "supplier", preco: 3, fracassado: false, desdobro: 11 },
    { codigo: 2, supplierId: "supplier", preco: 3, fracassado: false, desdobro: 22 }
  ], documentos: [
    { supplierId: "supplier", tipo_documento: "AF", numero: "101", desdobro: 11 },
    { supplierId: "supplier", tipo_documento: "AF", numero: "102", desdobro: 22 }
  ] };
  const saved = await request(`${base}/formalization-draft`, { method: "PATCH", token: token("2"), body: { versao: 1, rascunho: draft } });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).formalizacaoRascunho, draft);
  const invalidDraft = structuredClone(draft);
  invalidDraft.itens[0].desdobro = 99;
  assert.equal((await request(`${base}/formalization-draft`, { method: "PATCH", token: token("2"),
    body: { versao: 2, rascunho: invalidDraft } })).status, 400);
  const groups = [
    { supplierId: "supplier", numero: "101", desdobro: 11, itens: [{ codigo: 1, preco: 3 }, { codigo: 3, preco: 3 }] },
    { supplierId: "supplier", numero: "102", desdobro: 22, itens: [{ codigo: 2, preco: 3 }] }
  ];
  const close = (formalizacoes) => ({ versao: 2, encerrar: true, formalizacoes, fracassados: [] });
  for (const invalid of [undefined, 99]) {
    const bad = structuredClone(groups);
    bad[0].desdobro = invalid;
    assert.equal((await request(`${base}/formalizations`, { method: "POST", token: token("2"), body: close(bad) })).status, 400);
  }
  const duplicate = structuredClone(groups);
  duplicate[1].desdobro = 11;
  assert.equal((await request(`${base}/formalizations`, { method: "POST", token: token("2"), body: close(duplicate) })).status, 400);
  const response = await request(`${base}/formalizations`, { method: "POST", token: token("2"), body: close(groups) });
  assert.equal(response.status, 201);
  const { children } = await response.json();
  assert.deepEqual(children.map((child) => [child.desdobros, child.itens.map((item) => item.codigo)]),
    [[[11], [1, 3]], [[22], [2]]]);
  assert.deepEqual(parent.itens.map((item) => item.desdobroFormalizacao), [11, 22, 11]);
  const child = children[1];
  const edit = { versao: 1, data: child.data, data_entrega: child.data_entrega, descricao: child.descricao,
    fornecedor: child.fornecedor, codigo_fornecedor: child.codigo_fornecedor, AF: child.AF, tipo_documento: "AF",
    deliveryLocationId: validOrder.deliveryLocationId, desdobros: [22],
    itens: [{ descricao: "Item 2", quantidade: 1, quantidade_entregue: 0, valor_unitario: 4 }], novos_comentarios: [] };
  assert.equal((await request(`/api/orders/${child.id}`, { method: "PUT", token: token("2"),
    body: { ...edit, desdobros: [11] } })).status, 400);
  assert.equal((await request(`/api/orders/${child.id}`, { method: "PUT", token: token("2"), body: edit })).status, 200);
  assert.deepEqual(parent.desdobrosAF, [11, 22]);
  assert.deepEqual(parent.desdobros, [11, 22]);
});

test("dispensa antiga registra todos os desdobros informados e separa os documentos", async (t) => {
  const { request, token, records } = await setup(t);
  const parent = { id: "PED-000100", origem: "dispensa", status: "aprovado", versao: 1,
    data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Dispensa", comentarios: [],
    itens: [1, 2].map((codigo) => ({ codigo, itemType: "material", descricao: `Item ${codigo}`,
      quantidade: 1, quantidade_entregue: 0, valor_unitario: 3 })) };
  records.orders.push(parent);
  const formalizacoes = [11, 22].map((desdobro, index) => ({ supplierId: "supplier", numero: String(101 + index),
    desdobro, desdobros: [11, 22], itens: [{ codigo: index + 1, preco: 3 }] }));
  const response = await request("/api/exemptions/PED-000100/formalizations", {
    method: "POST", token: token("2"), body: { versao: 1, encerrar: true, formalizacoes, fracassados: [] }
  });
  assert.equal(response.status, 201);
  assert.deepEqual((await response.json()).children.map((child) => child.desdobros), [[11], [22]]);
  assert.deepEqual(parent.desdobrosAF, [11, 22]);
  assert.deepEqual(parent.desdobros, [11, 22]);
});

test("fornecedor cadastrado associa representantes somente após aprovação", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2");
  const input = { name: "Fornecedor novo", cnpj: "12.345.678/0001-90", address: "Rua A, 10", phone: "11999999999", email: "empresa@example.test" };
  const created = await request("/api/suppliers", { method: "POST", token: buyer, body: input });
  assert.equal(created.status, 201);
  const supplier = await created.json();
  assert.equal((await request("/api/suppliers", { method: "POST", token: buyer, body: input })).status, 409);
  const registration = { username: "representante", email: "representante@example.test", displayName: "Representante", password: "SenhaSegura1!", role: "fornecedor", supplierCode: supplier.code };
  const missing = { ...registration, username: "semfornecedor", email: "semfornecedor@example.test", supplierCode: "b".repeat(16) };
  assert.equal((await request("/api/register", { method: "POST", body: missing })).status, 201);
  assert.equal((await request("/api/registrations/semfornecedor", { method: "PATCH", token: buyer, body: { decision: "approved" } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: registration })).status, 201);
  let list = await (await request("/api/suppliers", { token: buyer })).json();
  assert.equal(list.find((s) => s.id === supplier.id).representativeCount, 0);
  assert.equal((await request("/api/registrations/representante", { method: "PATCH", token: buyer, body: { decision: "approved" } })).status, 200);
  list = await (await request("/api/suppliers", { token: buyer })).json();
  assert.equal(list.find((s) => s.id === supplier.id).representativeCount, 1);
  records.users.push({ username: "segundo", role: "fornecedor", supplierCode: supplier.code, accountStatus: "approved" });
  list = await (await request("/api/suppliers", { token: buyer })).json();
  assert.equal(list.find((s) => s.id === supplier.id).representativeCount, 2);
  assert.equal((await request("/api/suppliers", { token: token("1") })).status, 403);
});

test("exclusão de AF de dispensa devolve os itens para formalização", async (t) => {
  const { request, records, token } = await setup(t);
  const parentId = "PED-DISPENSA-EXCLUIR";
  const childId = "PED-AF-DISPENSA-EXCLUIR";
  const parentItem = {
    codigo: 1, itemType: "material", descricao: "Papel", quantidade: 3, quantidade_entregue: 0,
    valor_unitario: 3, formalizacaoId: childId, formalizacaoTipo: "AF",
    formalizacaoIdentificador: "2026-AF-301", supplierId: "supplier", supplierName: "Loja",
    finalPrice: 4, desdobroFormalizacao: 11
  };
  const parent = {
    id: parentId, origem: "dispensa", status: "formalizado", versao: 2,
    data: "2026-12-03", comentarios: [], itens: [parentItem]
  };
  const child = {
    id: childId, dispensaId: parentId, identificado: true, tipo_documento: "AF", AF: "301",
    status: "em aberto", versao: 1, itens: [{ codigo: 1, quantidade: 3, quantidade_entregue: 0, valor_unitario: 4 }]
  };
  records.orders.push(parent, child);
  const remove = () => request(`/api/orders/${childId}`, {
    method: "DELETE", token: token("2"), body: { versao: child.versao }
  });
  records.invoices.push({ orderId: childId });
  assert.equal((await remove()).status, 409);
  assert.equal(parent.status, "formalizado");
  assert.equal(parent.versao, 2);
  records.invoices.pop();
  assert.equal((await request(`/api/orders/${childId}`, {
    method: "DELETE", token: token("2"), body: { versao: child.versao }
  })).status, 204);
  assert.equal(records.orders.some((order) => order.id === childId), false);
  assert.equal(parent.status, "aprovado");
  assert.equal(parent.versao, 3);
  for (const field of ["formalizacaoId", "formalizacaoIdentificador", "formalizacaoTipo",
    "supplierId", "supplierName", "finalPrice", "desdobroFormalizacao"]) {
    assert.equal(Object.hasOwn(parent.itens[0], field), false, field);
  }
  assert.match(parent.comentarios.at(-1).texto, /AF 301 removida/);

  const os = { ...child, id: "PED-OS-DISPENSA-EXCLUIR", tipo_documento: "OS" };
  records.orders.push(os);
  assert.equal((await request(`/api/orders/${os.id}`, {
    method: "DELETE", token: token("2"), body: { versao: os.versao }
  })).status, 409);
});

test("fornecedor com CPF pode ser cadastrado e vinculado a representante aprovado", async (t) => {
  const { request, token } = await setup(t);
  const buyer = token("2");
  const input = { name: "Fornecedor", cnpj: "123.456.789-01", address: "Rua A", phone: "123", email: "empresa@example.test" };
  const response = await request("/api/suppliers", { method: "POST", token: buyer, body: input });
  assert.equal(response.status, 201);
  const supplier = await response.json();
  assert.equal(supplier.cnpj, "12345678901");
  assert.equal(supplier.code, crypto.createHash("sha256").update("CPF:12345678901").digest("hex").slice(0, 16));
  assert.equal((await request("/api/suppliers", { method: "POST", token: buyer, body: { ...input, cnpj: "12345678901" } })).status, 409);
  assert.equal((await request(`/api/suppliers/${supplier.id}`, { method: "PATCH", token: buyer, body: { ...input, cnpj: "12345678902" } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: { username: "representante", email: "representante@example.test", displayName: "Representante",
    password: "SenhaSegura1!", role: "fornecedor", supplierCode: supplier.code } })).status, 201);
  const pending = await (await request("/api/registrations", { token: buyer })).json();
  assert.equal(pending.find((registration) => registration.username === "representante").supplierCnpj, "12345678901");
  assert.equal((await request("/api/registrations/representante", { method: "PATCH", token: buyer, body: { decision: "approved" } })).status, 200);
});

test("dados do representante são aplicados ao fornecedor apenas na aprovação", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2");
  records.suppliers[0].observation = "Manter";
  const contact = { cep: "12345678", number: "10", address: "Rua B", complement: "Sala 2", phone: "456", email: "NOVO@example.test" };
  const input = { username: "novo", email: "novo@example.test", displayName: "Representante", password: "SenhaSegura1!", role: "fornecedor", supplierCode: "a".repeat(16), supplierContact: contact };
  assert.equal((await request("/api/register", { method: "POST", body: { ...input, supplierContact: { ...contact, cep: "123" } } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: { ...input, supplierContact: { ...contact, email: "invalido" } } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: { ...input, supplierContact: { ...contact, observation: "indevida" } } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: input })).status, 201);
  assert.equal(records.suppliers[0].address, "Rua A");
  assert.equal((await request("/api/login", { method: "POST", body: { username: "novo", password: input.password } })).status, 403);
  assert.equal((await request("/api/registrations", { token: token("1") })).status, 403);
  const pending = await (await request("/api/registrations", { token: buyer })).json();
  assert.deepEqual(pending.find((user) => user.username === "novo").supplierContact,
    { ...contact, cep: "12345-678", email: "novo@example.test" });
  assert.equal((await request("/api/register", { method: "POST", body: { ...input, username: "recusado", email: "recusado@example.test" } })).status, 201);
  assert.equal((await request("/api/registrations/recusado", { method: "PATCH", token: buyer, body: { decision: "rejected" } })).status, 200);
  assert.equal(records.suppliers[0].address, "Rua A");
  assert.equal((await request("/api/registrations/novo", { method: "PATCH", token: buyer, body: { decision: "approved" } })).status, 200);
  assert.deepEqual(Object.fromEntries(Object.keys(contact).map((key) => [key, records.suppliers[0][key]])),
    { ...contact, cep: "12345-678", email: "novo@example.test" });
  assert.equal(records.suppliers[0].observation, "Manter");
  assert.equal((await request("/api/login", { method: "POST", body: { username: "novo", password: input.password } })).status, 200);
});

test("fornecedor salva e atualiza CEP, número e observação sem perder dados em clientes antigos", async (t) => {
  const { request, token } = await setup(t);
  const buyer = token("2");
  const input = { name: "Empresa", cnpj: "12.345.678/0001-90", address: "Rua A", phone: "123", email: "empresa@example.test",
    cep: "12345678", number: " S/N ", observation: " Entrada lateral\nFundos " };
  for (const invalid of [{ cep: "1234" }, { cep: null }, { number: 123 }, { observation: "a".repeat(501) }]) {
    assert.equal((await request("/api/suppliers", { method: "POST", token: buyer, body: { ...input, ...invalid } })).status, 400);
  }
  const created = await (await request("/api/suppliers", { method: "POST", token: buyer, body: input })).json();
  assert.deepEqual([created.cep, created.number, created.observation], ["12345-678", "S/N", "Entrada lateral\nFundos"]);
  const legacyUpdate = { name: input.name, cnpj: input.cnpj, address: input.address, phone: "456", email: input.email };
  const updated = await (await request(`/api/suppliers/${created.id}`, { method: "PATCH", token: buyer, body: legacyUpdate })).json();
  assert.deepEqual([updated.cep, updated.number, updated.observation], ["12345-678", "S/N", "Entrada lateral\nFundos"]);
  const changed = await (await request(`/api/suppliers/${created.id}`, { method: "PATCH", token: buyer,
    body: { ...legacyUpdate, cep: "", number: "20", observation: "" } })).json();
  assert.deepEqual([changed.cep, changed.number, changed.observation], ["", "20", ""]);
});

test("licitação distingue produtos repetidos e exige vencedor e preço no pedido", async (t) => {
  const { request, token } = await setup(t);
  const buyer = token("2"), requester = token("1");
  const first = { itemId: "item", lot: 1, number: 1, winnerMode: "item", supplierId: "supplier", price: 3, brand: " Marca A ", total: 10,
    allocations: [{ departmentId: departmentC, limit: 10 }] };
  const second = { ...first, lot: 2, price: 5, brand: "Marca B", total: 20, allocations: [{ departmentId: departmentC, limit: 20 }] };
  assert.equal((await request("/api/tenders", { method: "POST", token: buyer, body: {
    name: "Sem marca", expiresOn: "2099-12-31", items: [{ ...first, brand: "" }]
  } })).status, 400);
  const invalidAta = await request("/api/tenders", { method: "POST", token: buyer, body: {
    name: "ATA inválida", expiresOn: "2099-12-31", items: [first], atas: [{ supplierId: "ausente", expiresOn: "2027-01-31" }]
  } });
  assert.equal(invalidAta.status, 400);
  const invalidAtaDate = await request("/api/tenders", { method: "POST", token: buyer, body: {
    name: "Data de ATA inválida", expiresOn: "2099-12-31", items: [first], atas: [{ supplierId: "supplier", expiresOn: "2027-02-30" }]
  } });
  assert.equal(invalidAtaDate.status, 400);
  const response = await request("/api/tenders", { method: "POST", token: buyer, body: {
    name: "Nova licitação", expiresOn: "2099-12-31", items: [first, second],
    atas: [{ supplierId: "supplier", expiresOn: "2027-01-31" }]
  } });
  assert.equal(response.status, 201);
  const tender = await response.json();
  assert.notEqual(tender.items[0].id, tender.items[1].id);
  assert.deepEqual(tender.items.map((item) => item.brand), ["Marca A", "Marca B"]);
  assert.deepEqual(tender.atas, [{ supplierId: "supplier", expiresOn: "2027-01-31" }]);
  const edit = { name: tender.name, expiresOn: tender.expiresOn, items: tender.items.map((item) => ({ ...item, brand: `${item.brand} editada` })) };
  const updated = await request(`/api/tenders/${tender.id}`, { method: "PUT", token: buyer, body: edit });
  assert.equal(updated.status, 200);
  const updatedTender = await updated.json();
  assert.deepEqual(updatedTender.items.map((item) => item.brand), ["Marca A editada", "Marca B editada"]);
  assert.deepEqual(updatedTender.atas, [{ supplierId: "supplier", expiresOn: "2027-01-31" }]);
  const listedBeforeOrder = (await (await request("/api/tenders", { token: buyer })).json())
    .find((entry) => entry.id === tender.id);
  assert.equal(listedBeforeOrder.hasOrders, false);
  const requesterTender = (await (await request("/api/tenders", { token: requester })).json())
    .find((entry) => entry.id === tender.id);
  assert.equal(Object.hasOwn(requesterTender, "atas"), false);
  const badLot = { ...second, lot: 1, number: 2, winnerMode: "lot" };
  assert.equal((await request("/api/tenders", { method: "POST", token: buyer, body: { name: "Inválida", expiresOn: "2099-12-31", items: [first, badLot] } })).status, 400);
  const order = { ...validOrder, tenderId: tender.id, AF: "", itens: [{ ...validOrder.itens[0], tenderItemId: tender.items[1].id, valor_unitario: 5 }] };
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: { ...order, codigo_fornecedor: "b".repeat(16) } })).status, 400);
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: { ...order, itens: [{ ...order.itens[0], valor_unitario: 3 }] } })).status, 400);
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: order })).status, 201);
  const listedAfterOrder = (await (await request("/api/tenders", { token: buyer })).json())
    .find((entry) => entry.id === tender.id);
  assert.equal(listedAfterOrder.hasOrders, true);
  const availability = await (await request(`/api/tenders/${tender.id}/availability?departmentId=${departmentC}`, { token: requester })).json();
  assert.deepEqual(availability.map((item) => item.available), [10, 15]);
  assert.deepEqual(availability.map((item) => item.brand), ["Marca A editada", "Marca B editada"]);
});

test("pregão permite acesso somente aos departamentos vinculados", async (t) => {
  const { request, token, records } = await setup(t);
  records.catalogItems[0].itemType = "material";
  const buyer = token("2"), requester = token("1"), otherRequester = token("4");
  records.users.push({ username: "bia2", role: "solicitador", departmentIds: [departmentA] });
  records.sessions.push({ username: "bia2", tokenHash: hashToken(otherRequester), expiresAt: new Date(Date.now() + 60000) });
  const item = { itemId: "item", lot: 1, number: 1, winnerMode: "item", supplierId: "supplier", price: 3, brand: "Marca", total: 10 };
  const response = await request("/api/tenders", { method: "POST", token: buyer, body: {
    name: "Pregão restrito", expiresOn: "2099-12-31", departmentIds: [departmentC, departmentB], items: [item]
  } });
  assert.equal(response.status, 201);
  const tender = await response.json();
  assert.deepEqual(tender.departmentIds, [departmentC, departmentB]);

  const requesterTenders = async (user) => (await (await request("/api/tenders", { token: user })).json());
  const unrestrictedResponse = await request("/api/tenders", { method: "POST", token: buyer, body: {
    name: "Pregão geral", expiresOn: "2099-12-31", departmentIds: [],
    items: [{ ...item, number: 2 }]
  } });
  assert.equal(unrestrictedResponse.status, 201);
  const unrestricted = await unrestrictedResponse.json();
  assert.deepEqual(unrestricted.departmentIds, []);
  assert.ok((await requesterTenders(requester)).some((entry) => entry.id === tender.id));
  assert.ok(!(await requesterTenders(otherRequester)).some((entry) => entry.id === tender.id));
  assert.ok((await requesterTenders(otherRequester)).some((entry) => entry.id === unrestricted.id));
  const summary = async (user) => (await (await request("/api/tenders/summary", { token: user })).json()).tenders;
  assert.ok((await summary(requester)).some((entry) => entry.id === tender.id));
  assert.ok(!(await summary(otherRequester)).some((entry) => entry.id === tender.id));
  assert.equal((await request(`/api/tenders/${tender.id}/availability?departmentId=${departmentC}`, { token: requester })).status, 200);
  assert.equal((await request(`/api/tenders/${tender.id}/availability?departmentId=${departmentA}`, { token: otherRequester })).status, 403);
  assert.equal((await request(`/api/tenders/${unrestricted.id}/availability?departmentId=${departmentA}`, { token: otherRequester })).status, 200);
  assert.equal((await request(`/api/tenders/${tender.id}/items`, { token: otherRequester })).status, 403);

  const order = { ...validOrder, tenderId: tender.id, departmentId: departmentA, AF: "",
    itens: [{ ...validOrder.itens[0], tenderItemId: tender.items[0].id, valor_unitario: 3 }] };
  assert.equal((await request("/api/orders", { method: "POST", token: otherRequester, body: order })).status, 403);
  const group = {
    tenderId: tender.id, departmentId: departmentA, deliveryLocationId: validOrder.deliveryLocationId,
    data: validOrder.data, data_entrega: validOrder.data_entrega, descricao: "Pedido", tipo_documento: "AF",
    novos_comentarios: [], desdobros: [1], itens: [{ tenderItemId: tender.items[0].id, catalogItemId: "item",
      descricao: "Item", quantidade: 1, quantidade_entregue: 0, valor_unitario: 3 }]
  };
  const rejectedGroup = await request("/api/order-groups", { method: "POST", token: otherRequester, body: group });
  assert.equal(rejectedGroup.status, 403);
  assert.match((await rejectedGroup.json()).error, /não possui acesso/i);
  assert.equal((await request(`/api/departments/${departmentB}`, { method: "DELETE", token: buyer })).status, 409);
});

test("itens desertos são mantidos, mas não podem ser usados em pedidos", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2"), requester = token("1");
  const item = { itemId: "item", lot: 1, number: 1, winnerMode: "item", supplierId: "supplier", price: 3, brand: "Marca",
    total: 10, allocations: [{ departmentId: departmentC, limit: 10 }] };
  const desert = { ...item, number: 2, supplierId: "", price: null, brand: "" };
  const response = await request("/api/tenders", { method: "POST", token: buyer,
    body: { name: "Com deserto", expiresOn: "2099-12-31", items: [item, desert] } });
  assert.equal(response.status, 201);
  const tender = await response.json();
  assert.equal(tender.items.length, 2);
  assert.equal(tender.items[1].supplierId, undefined);
  const available = await (await request(`/api/tenders/${tender.id}/availability?departmentId=${departmentC}`, { token: requester })).json();
  assert.deepEqual(available.map((entry) => entry.id), [tender.items[0].id]);
  const order = { ...validOrder, tenderId: tender.id, AF: "",
    itens: [{ ...validOrder.itens[0], tenderItemId: tender.items[1].id }] };
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: order })).status, 400);
  const awardedOrder = { ...order, itens: [{ ...order.itens[0], tenderItemId: tender.items[0].id }] };
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: awardedOrder })).status, 201);
  const makeDesert = { name: tender.name, expiresOn: tender.expiresOn, items: tender.items.map((entry) => ({
    ...entry, supplierId: "", brand: "", price: null
  })) };
  assert.equal((await request(`/api/tenders/${tender.id}`, { method: "PUT", token: buyer, body: makeDesert })).status, 409);
  records.orders.find((entry) => entry.tenderId === tender.id).itens[0].quantidade_devolvida = 5;
  assert.equal((await request(`/api/tenders/${tender.id}`, { method: "PUT", token: buyer, body: makeDesert })).status, 409);
  const imported = await request("/api/imports", { method: "POST", token: buyer, body: {
    type: "pregoes", name: "Importado deserto", number: "2/2026", expiresOn: "2099-12-31",
    items: [{ lot: 1, number: 1, description: "Item", unit: "un", quantity: 5, price: null,
      brand: "", supplierName: "", supplierCnpj: "" }]
  } });
  assert.equal(imported.status, 201);
  const importedId = (await imported.json()).tenderId;
  const saved = records.tenders.find((entry) => entry.id === importedId);
  assert.equal(saved.items[0].supplierId, undefined);
  assert.equal(saved.incompleta, false);
});

test("expiração bloqueia novos pedidos a partir do dia e mantém edição dos existentes", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2"), requester = token("1");
  const create = () => request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "" } });
  const created = await (await create()).json();
  const tender = records.tenders[0];
  const yesterday = new Date(Date.parse(`${today()}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(`${today()}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  tender.expiresOn = tomorrow;
  assert.equal((await create()).status, 201);
  for (const date of [today(), yesterday, undefined]) {
    tender.expiresOn = date;
    assert.equal((await create()).status, 409);
  }
  tender.expiresOn = today();
  assert.equal((await request(`/api/orders/${created.id}`, { method: "PUT", token: buyer,
    body: { ...validOrder, AF: "", versao: 1 } })).status, 200);
  const summary = await (await request("/api/tenders/summary", { token: requester })).json();
  assert.equal(summary.today, today());
  assert.equal(summary.tenders[0].expiresOn, today());
  assert.equal(summary.tenders[0].fracassado, false);
  assert.equal((await request("/api/tenders/summary", { token: token("3") })).status, 403);
  assert.equal((await request("/api/tenders", { method: "POST", token: buyer,
    body: { name: "Inválida", expiresOn: "2026-02-30", items: [] } })).status, 400);
});

test("consulta de itens do pregão mostra todos os fornecedores e desertos sem expor limites", async (t) => {
  const { request, token, records } = await setup(t);
  records.catalogItems[0].description = "Descrição completa do item";
  records.tenders[0].incompleta = true;
  records.tenders[0].items.push({ id: "deserto", description: "Deserto", unit: "un", lot: 2, number: 1,
    total: 2500, allocations: [] });
  assert.equal((await request("/api/tenders/tender/items")).status, 401);
  assert.equal((await request("/api/tenders/tender/items", { token: token("3") })).status, 403);
  assert.equal((await request("/api/tenders/inexistente/items", { token: token("1") })).status, 404);
  const response = await request("/api/tenders/tender/items", { token: token("1") });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].supplierName, "Loja");
  assert.equal(result.items[0].price, 3);
  assert.equal(result.items[0].fullDescription, "Descrição completa do item");
  assert.equal(result.items[1].total, 2.5);
  assert.equal(result.items[1].supplierId, "");
  assert.equal(result.items[1].price, null);
  assert.equal(Object.hasOwn(result.items[0], "allocations"), false);
  assert.equal(Object.hasOwn(result.items[0], "supplierCode"), false);
  assert.deepEqual(await (await request("/api/tenders", { token: token("1") })).json(), []);
  const summary = async (user) => (await (await request("/api/tenders/summary", { token: user })).json()).tenders[0];
  assert.equal((await summary(token("1"))).canCreateOrders, false);
  records.tenders[0].incompleta = false;
  assert.equal((await summary(token("1"))).canCreateOrders, true);
  records.tenders[0].items[0].allocations = [{ departmentId: departmentB, limit: 5000 }];
  assert.equal((await summary(token("1"))).canCreateOrders, false);
  assert.equal((await summary(token("2"))).canCreateOrders, true);

  records.tenders[0].expiresOn = new Date(Date.parse(`${today()}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  records.tenders[0].items.forEach((item) => { item.supplierId = ""; });
  assert.equal((await summary(token("2"))).fracassado, true);
  records.tenders[0].items[0].supplierId = "supplier";
  assert.equal((await summary(token("2"))).fracassado, false);
});

test("importação normaliza unidades no singular e reutiliza unidades cadastradas", async (t) => {
  const { request, token, records } = await setup(t);
  assert.equal(normalizeUnit("UNIDADES"), "Unidade");
  assert.equal(normalizeUnit("PACOTES"), "Pacote");
  assert.equal(normalizeUnit("BOTIJÕES"), "Botijão");
  records.units.push({ id: "packages", name: "Pacotes", abbreviation: "PCT" });
  const before = records.units.length;
  const response = await request("/api/imports", { method: "POST", token: token("2"), body: {
    type: "pregoes", name: "Pregão unidade normalizada", number: "55/2026", expiresOn: "2099-12-31",
    items: [{ lot: 1, number: 1, description: "Produto não cadastrado", unit: "PACOTES", quantity: 2,
      price: null, brand: "", supplierName: "", supplierCnpj: "" }]
  } });
  assert.equal(response.status, 201);
  assert.equal(records.units.length, before);
  assert.equal(records.catalogItems.at(-1).unitId, "packages");
  assert.equal(records.catalogItems.at(-1).unit, "Pacote");
  assert.equal(records.tenders.at(-1).items[0].unit, "Pacote");
});

test("regularização preserva consumo anterior e bloqueia fornecedor sem cadastro", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2"), requester = token("1");
  const entry = records.tenders[0].items[0];
  delete entry.id;
  delete entry.supplierId;
  delete entry.supplierCode;
  delete entry.supplierName;
  delete entry.price;
  assert.equal((await request("/api/orders", { method: "POST", token: requester, body: validOrder })).status, 400);
  records.orders.push({ id: "PED-000009", tenderId: "tender", departmentId: departmentC,
    itens: [{ catalogItemId: "item", quantidade: 4 }] });
  const regularized = { id: "item", itemId: "item", lot: 1, number: 1, winnerMode: "item", supplierId: "supplier", price: 3, brand: "Marca A",
    total: 10, allocations: [{ departmentId: departmentC, limit: 10 }] };
  const response = await request("/api/tenders/tender", { method: "PUT", token: buyer, body: { name: "Regularizada", expiresOn: "2099-12-31", items: [regularized] } });
  assert.equal(response.status, 200);
  const availability = await (await request(`/api/tenders/tender/availability?departmentId=${departmentC}`, { token: requester })).json();
  assert.equal(availability[0].available, 6);
  records.suppliers.length = 0;
  assert.equal((await request("/api/me", { token: token("3") })).status, 403);
});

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

test("consulta por link respeita os departamentos de solicitador autenticado", async (t) => {
  const { request, records, token } = await setup(t);
  records.suppliers[0].shareCode = "Aa0Aa0Aa0A";
  records.orders[0].departmentId = departmentC;
  records.orders.push({ ...records.orders[0], id: "PED-OUTRO", departmentId: departmentA });
  const url = "/api/orders?code=Aa0Aa0Aa0A";
  const ids = async (bearer) => (await (await request(url, { token: bearer })).json()).map((order) => order.id);
  assert.deepEqual(await ids(token("1")), ["PED-000001"]);
  assert.deepEqual(await ids(), ["PED-000001", "PED-OUTRO"]);
  assert.deepEqual(await ids(token("2")), ["PED-000001", "PED-OUTRO"]);
  records.users[0].departmentIds = [];
  assert.deepEqual(await ids(token("1")), []);
  const legacyCode = "f".repeat(64);
  records.suppliers[0].shareCode = legacyCode;
  assert.deepEqual(await (await request(`/api/orders?code=${legacyCode}`, { token: token("1") })).json(), []);
  assert.equal((await (await request(`/api/orders?code=${legacyCode}`)).json()).length, 2);
});

test("consulta de pedidos inclui descrições completas somente dos itens autorizados", async (t) => {
  const { request, records, token } = await setup(t);
  records.catalogItems.push({ id: "outro", name: "Outro", description: "Descrição privada de outro item" });
  records.catalogItems[0].description = "Descrição completa do item";
  records.orders[0].itens = [
    { descricao: "Item abreviado", catalogItemId: "item" },
    { descricao: "Item antigo" }
  ];
  records.orders[1].itens = [{ descricao: "Outro", catalogItemId: "outro" }];
  const publicOrders = await (await request(`/api/orders?code=${"a".repeat(16)}`)).json();
  assert.equal(publicOrders.length, 1);
  assert.equal(publicOrders[0].itens[0].fullDescription, "Descrição completa do item");
  assert.equal(publicOrders[0].itens[1].fullDescription, undefined);
  assert.doesNotMatch(JSON.stringify(publicOrders), /Descrição privada de outro item/);
  const supplierOrders = await (await request("/api/orders", { token: token("3") })).json();
  assert.equal(supplierOrders[0].itens[0].fullDescription, "Descrição completa do item");
  assert.equal(records.orders[0].itens[0].fullDescription, undefined);
});

test("consulta por endereço restringe pedidos por perfil e departamento", async (t) => {
  const { request, token, records } = await setup(t);
  records.orders.forEach((order, index) => Object.assign(order, {
    identificado: true, tipo_documento: "AF", AF: String(index + 1), codigo_documento: `AF${index + 1}.2026`
  }));
  records.orders[0].departmentId = departmentC;
  records.orders[1].departmentId = departmentB;
  records.orders.push(
    { ...records.orders[0], id: "PED-000003", status: "pendente" },
    { ...records.orders[0], id: "PED-000004", status: "indeferido" },
    { ...records.orders[0], id: "PED-000005", pedidoPai: true },
    { ...records.orders[0], id: "PED-000006", status: "concluido" },
    { ...records.orders[0], id: "PED-000007", codigo_fornecedor: "b".repeat(16) },
    { ...records.orders[0], id: "PED-000008", identificado: false, AF: "", codigo_documento: "" },
    { ...records.orders[0], id: "PED-000009", status: "formalizado" }
  );
  assert.equal((await request("/api/delivery-orders")).status, 401);
  const ids = async (character) => (await (await request("/api/delivery-orders", { token: token(character) })).json()).map((item) => item.id);
  assert.deepEqual(await ids("1"), ["PED-000001", "PED-000007"]);
  assert.deepEqual(await ids("2"), ["PED-000001", "PED-000002", "PED-000007"]);
  assert.deepEqual(await ids("3"), ["PED-000001"]);
  records.users[0].departmentIds = [];
  assert.deepEqual(await ids("1"), []);
});

test("coleta é validada, preservada em edições antigas e omitida na consulta pública", async (t) => {
  const { request, token, records } = await setup(t);
  const id = "PED-COLETA";
  const pickupLocation = {
    name: "Almoxarifado", cep: "01001-000", number: "12",
    address: "Praça da Sé, Centro, São Paulo - SP", complement: "Portão lateral"
  };
  const current = {
    ...validOrder, id, tenderId: undefined, status: "em aberto", identificado: true, versao: 1,
    departmentId: departmentC, codigo_documento: "2026-AF-42"
  };
  delete current.tenderId;
  records.orders.push(current);
  const { tenderId, departmentId, ...legacyFields } = validOrder;
  const update = (body) => request(`/api/orders/${id}`, { method: "PUT", token: token("2"), body });
  assert.equal((await update({ ...legacyFields, versao: 1, pickupRequired: true })).status, 400);
  const enabled = await update({ ...legacyFields, versao: 1, pickupRequired: true, pickupLocation });
  assert.equal(enabled.status, 200);
  assert.deepEqual((await enabled.json()).pickupLocation, pickupLocation);
  assert.equal(current.pickupRequired, true);
  const deliveryOrders = await (await request("/api/delivery-orders", { token: token("2") })).json();
  const deliveryOrder = deliveryOrders.find((order) => order.id === id);
  assert.equal(deliveryOrder.pickupRequired, true);
  assert.deepEqual(deliveryOrder.pickupLocation, pickupLocation);

  const requesterOrders = await (await request("/api/orders", { token: token("1") })).json();
  assert.deepEqual(requesterOrders.find((order) => order.id === id).pickupLocation, pickupLocation);
  const preserved = await update({ ...legacyFields, versao: 2 });
  assert.equal(preserved.status, 200);
  assert.deepEqual(current.pickupLocation, pickupLocation);
  assert.equal(current.pickupRequired, true);

  const publicOrders = await (await request(`/api/orders?code=${"a".repeat(16)}`)).json();
  const publicOrder = publicOrders.find((order) => order.id === id);
  assert.ok(publicOrder);
  assert.equal(Object.hasOwn(publicOrder, "pickupRequired"), false);
  assert.equal(Object.hasOwn(publicOrder, "pickupLocation"), false);
});

test("solicitador acessa somente pedidos de seus departamentos, em qualquer status", async (t) => {
  const { request, token, records } = await setup(t);
  const requester = token("1"), buyer = token("2");
  const invoiceId = new ObjectId();
  records.orders[0].departmentId = departmentC;
  records.orders[1].departmentId = departmentA;
  records.orders[1].notificationFollowers = ["ana"];
  records.orders[1].comentarios.push({ texto: "Privado", data: new Date().toISOString(),
    notificationId: "private-event", notificationActor: "bia" });
  records.orders.push(
    { id: "PED-000003", status: "pendente", departmentId: departmentC, comentarios: [] },
    { id: "PED-000004", status: "pendente", departmentId: departmentA, comentarios: [] },
    { id: "PED-000005", status: "indeferido", departmentId: departmentA, comentarios: [] },
    { id: "PED-000006", status: "concluido", comentarios: [] },
    { id: "PED-000007", status: "concluido", departmentId: departmentC, comentarios: [] },
    { id: "PED-000008", status: "concluido", departmentId: departmentA, comentarios: [] },
    { id: "PED-000009", status: "pendente", departmentId: departmentC, pedidoPai: true, comentarios: [] },
    { id: "PED-000010", status: "pendente", departmentId: departmentA, pedidoPaiId: "PED-000009", comentarios: [] }
  );
  records.invoices.push({ _id: invoiceId, orderId: "PED-000002", filename: "nota.pdf", data: Buffer.from("privado") });
  const visible = await (await request("/api/orders", { token: requester })).json();
  assert.deepEqual(visible.map((order) => order.id), ["PED-000001", "PED-000003", "PED-000007", "PED-000009"]);
  assert.deepEqual(visible.find((order) => order.id === "PED-000009").subPedidosDetalhes, []);
  const buyerOrders = await (await request("/api/orders", { token: buyer })).json();
  assert.equal(buyerOrders.length, 10);
  for (const id of ["PED-000002", "PED-000004", "PED-000005", "PED-000006", "PED-000008"]) {
    assert.equal((await request(`/api/orders/${id}/comments`, { method: "POST", token: requester, body: { texto: "teste" } })).status, 404);
    assert.equal((await request(`/api/orders/${id}/invoices`, { token: requester })).status, 404);
    assert.equal((await request(`/api/orders/${id}/follow`, { token: requester })).status, 404);
  }
  assert.equal((await request(`/api/orders/PED-000002/invoices/${invoiceId}`, { token: requester })).status, 404);
  assert.equal((await request("/api/orders/PED-000002/notifications/private-event/read", { method: "POST", token: requester })).status, 404);
  assert.equal((await (await request("/api/notifications", { token: requester })).json()).events.length, 0);
  assert.equal((await request("/api/orders/PED-000003/comments", { method: "POST", token: requester, body: { texto: "permitido" } })).status, 201);
  assert.equal((await request("/api/orders/PED-000004/comments", { method: "POST", token: buyer, body: { texto: "permitido" } })).status, 201);
  records.users[0].departmentIds = [departmentC, departmentA];
  assert.equal((await (await request("/api/orders", { token: requester })).json()).length, 9);
  records.users[0].departmentIds = [];
  assert.deepEqual(await (await request("/api/orders", { token: requester })).json(), []);
  assert.equal((await request("/api/orders/PED-000003/follow", { token: requester })).status, 404);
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

test("edição consulta o autor e o departamento de pedidos existentes sem expor o autor publicamente", async (t) => {
  const { request, records, token } = await setup(t);
  const oldOrder = records.orders[0];
  oldOrder.departmentId = departmentC;
  oldOrder.notificationFollowers = ["ana"];
  delete oldOrder.departmentName;
  const oldModeratorOrder = records.orders[1];
  oldModeratorOrder.departmentId = departmentC;
  oldModeratorOrder.notificationFollowers = ["bia"];
  delete oldModeratorOrder.departmentName;

  const authenticated = await request("/api/orders", { token: token("2") });
  assert.equal(authenticated.status, 200);
  const orders = await authenticated.json();
  const order = orders.find((entry) => entry.id === oldOrder.id);
  assert.equal(order.creatorName, "Ana Exemplo");
  assert.equal(order.departmentName, "Saúde");
  const moderatorOrder = orders.find((entry) => entry.id === oldModeratorOrder.id);
  assert.equal(moderatorOrder.creatorName, "🤖 Sistema");
  assert.equal(moderatorOrder.departmentName, "Saúde");

  const publicResponse = await request(`/api/orders?code=${oldOrder.codigo_fornecedor}`, { token: token("2") });
  assert.equal(publicResponse.status, 200);
  const publicOrder = (await publicResponse.json()).find((entry) => entry.id === oldOrder.id);
  assert.equal(publicOrder.creatorName, undefined);
});

test("pedidos criados por compradores e administradores usam o autor Sistema", async (t) => {
  const { request, records, token } = await setup(t);
  const buyerOrder = await request("/api/orders", { method: "POST", token: token("2"), body: validOrder });
  assert.equal(buyerOrder.status, 201);
  assert.equal((await buyerOrder.json()).creatorName, "🤖 Sistema");

  records.users[1].role = "administrador";
  const adminOrder = await request("/api/orders", {
    method: "POST", token: token("2"), body: { ...validOrder, AF: "43" }
  });
  assert.equal(adminOrder.status, 201);
  assert.equal((await adminOrder.json()).creatorName, "🤖 Sistema");
});

test("perfis, escopo do fornecedor e conflitos são aplicados na API", async (t) => {
  const { request, token } = await setup(t);
  const supplier = token("3"), requester = token("1"), buyer = token("2");
  const own = await (await request("/api/orders", { token: supplier })).json();
  assert.equal(own.length, 1);
  assert.equal((await request("/api/orders", { method: "POST", token: supplier, body: validOrder })).status, 403);
  const created = await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "" } });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).creatorName, "Ana Exemplo");
  assert.equal((await request("/api/orders/PED-000001", { method: "PUT", token: requester, body: { ...validOrder, versao: 1 } })).status, 403);
  assert.equal((await request("/api/orders/PED-000001/status", { method: "PATCH", token: requester, body: { status: "concluido", versao: 1 } })).status, 403);
  assert.equal((await request("/api/orders/PED-000002/deadline", { method: "PATCH", token: supplier, body: { data_entrega: "2027-01-01", versao: 1 } })).status, 409);
  assert.equal((await request("/api/orders/PED-000001/deadline", { method: "PATCH", token: buyer, body: { data_entrega: "2027-01-01", versao: 1 } })).status, 403);
  assert.equal((await request("/api/orders/PED-000001/deadline", { method: "PATCH", token: supplier, body: { data_entrega: "2027-01-01", versao: 1 } })).status, 200);
  assert.equal((await request("/api/orders/PED-000001/status", { method: "PATCH", token: buyer, body: { status: "concluido", versao: 1 } })).status, 409);
  assert.equal((await request("/api/orders/PED-000001/status", { method: "PATCH", token: buyer, body: { status: "concluido", versao: 2 } })).status, 200);
});

test("liberação de pedido pendente atualiza prazo e status na mesma operação", async (t) => {
  const { request, token, records } = await setup(t);
  const created = await (await request("/api/orders", { method: "POST", token: token("1"), body: { ...validOrder, AF: "" } })).json();
  const path = `/api/orders/${created.id}/status`;
  const release = { status: "em aberto", versao: 1, AF: "123", data_entrega: "2026-12-24" };
  assert.equal((await request(path, { method: "PATCH", token: token("1"), body: release })).status, 403);
  assert.equal((await request(path, { method: "PATCH", token: token("2"), body: { ...release, data_entrega: "2026-02-30" } })).status, 400);
  assert.equal((await request(path, { method: "PATCH", token: token("2"), body: { ...release, AF: "" } })).status, 400);
  const unchanged = records.orders.find((order) => order.id === created.id);
  assert.equal(unchanged.status, "pendente");
  assert.equal(unchanged.data_entrega, created.data_entrega);
  assert.equal(unchanged.versao, 1);
  const opened = await (await request(path, { method: "PATCH", token: token("2"), body: release })).json();
  assert.equal(opened.status, "em aberto");
  assert.equal(opened.data_entrega, "2026-12-24");
  assert.equal(opened.versao, 2);
  assert.equal((await request(path, { method: "PATCH", token: token("2"), body: { ...release, versao: 2 } })).status, 400);
});

test("AF ou OS identificada pode ser cancelada com data e reaberta", async (t) => {
  const { request, records, token } = await setup(t);
  const order = {
    ...validOrder, id: "PED-CANCELAR", status: "em aberto", versao: 1,
    identificado: true, tipo_documento: "AF", AF: "987",
    codigo_documento: "AF987.2026", codigos_documento: ["AF987.2026"]
  };
  records.orders.push(order);
  const path = `/api/orders/${order.id}/status`;
  const cancel = (cancelledAt, versao = 1) => request(path, {
    method: "PATCH", token: token("2"), body: { status: "cancelado", versao, cancelledAt }
  });
  const availability = async () => (await (await request(
    `/api/tenders/tender/availability?departmentId=${departmentC}`, { token: token("2") }
  )).json())[0].available;
  assert.equal(await availability(), 999995);
  assert.equal((await cancel(undefined)).status, 400);
  assert.equal((await cancel("2026-02-30")).status, 400);
  const cancelled = await (await cancel("2026-12-10")).json();
  assert.equal(cancelled.status, "cancelado");
  assert.equal(cancelled.cancelledAt, "2026-12-10");
  assert.equal(cancelled.comentarios.at(-1).texto, "AF 987 cancelada em 10 de dezembro de 2026 por bia (Comprador).");
  assert.equal(await availability(), 999998);

  const supplierOrders = await (await request("/api/orders", { token: token("3") })).json();
  assert.equal(supplierOrders.find((entry) => entry.id === order.id).cancelledAt, "2026-12-10");
  const publicOrders = await (await request(`/api/orders?code=${order.codigo_fornecedor}`)).json();
  assert.equal(publicOrders.find((entry) => entry.id === order.id).status, "cancelado");
  assert.equal(publicOrders.find((entry) => entry.id === order.id).cancelledAt, "2026-12-10");

  const changed = await (await cancel("2026-12-11", cancelled.versao)).json();
  assert.equal(changed.comentarios.at(-1).texto, "Data de cancelamento atualizada para 11 de dezembro de 2026 por bia (Comprador).");
  const reopened = await (await request(path, {
    method: "PATCH", token: token("2"), body: { status: "em aberto", versao: changed.versao }
  })).json();
  assert.equal(reopened.status, "em aberto");
  assert.equal(Object.hasOwn(reopened, "cancelledAt"), false);
  assert.equal(await availability(), 999995);

  const unidentified = { ...order, id: "PED-CANCELAR-NAO-IDENTIFICADO", status: "em aberto",
    versao: 1, identificado: false, tipo_documento: "", AF: "" };
  records.orders.push(unidentified);
  assert.equal((await request(`/api/orders/${unidentified.id}/status`, {
    method: "PATCH", token: token("2"),
    body: { status: "cancelado", versao: 1, cancelledAt: "2026-12-10" }
  })).status, 400);
  const service = { ...order, id: "PED-CANCELAR-OS", status: "em aberto", versao: 1,
    tipo_documento: "OS", AF: "456", codigo_documento: "OS456.2026", codigos_documento: ["OS456.2026"], tenderId: "" };
  records.orders.push(service);
  const serviceResponse = await request(`/api/orders/${service.id}/status`, {
    method: "PATCH", token: token("2"), body: { status: "cancelado", versao: 1, cancelledAt: "2026-01-01" }
  });
  const cancelledService = await serviceResponse.json();
  assert.equal(serviceResponse.status, 200, JSON.stringify(cancelledService));
  assert.equal(cancelledService.comentarios.at(-1).texto, "OS 456 cancelada em 01 de janeiro de 2026 por bia (Comprador).");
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
  for (const change of [{ quantidade: 2.5 }, { quantidade_entregue: 1.5 }]) {
    const body = { ...validOrder, itens: [{ ...validOrder.itens[0], ...change }] };
    const rejected = await request("/api/orders", { method: "POST", token: token("1"), body });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /quantidades inteiras/i);
  }
  assert.equal((await request("/api/orders", { method: "POST", token: token("1"), body: { ...validOrder, data: "2026-02-30" } })).status, 400);
});

test("finalizar registra como entregues as quantidades não canceladas", async (t) => {
  const { request, token, records } = await setup(t);
  const created = await (await request("/api/orders", { method: "POST", token: token("1"), body: validOrder })).json();
  const path = `/api/orders/${created.id}/status`;
  const opened = await request(path, { method: "PATCH", token: token("2"),
    body: { status: "em aberto", versao: 1 } });
  assert.equal(opened.status, 200);

  const stored = records.orders.find((order) => order.id === created.id);
  stored.itens[0] = { ...stored.itens[0], quantidade_cancelada: 2, quantidade_devolvida: 1 };
  const completed = await (await request(path, { method: "PATCH", token: token("2"),
    body: { status: "concluido", versao: 2 } })).json();

  assert.deepEqual([completed.itens[0].quantidade_entregue, completed.itens[0].quantidade_cancelada,
    completed.itens[0].quantidade_devolvida], [3, 2, 1]);
  assert.deepEqual([completed.total, completed.valor_entregue, completed.valor_aberto], [9, 9, 0]);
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

test("representante atualiza entregas somente do seu pedido aberto e registra eventos", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2"), supplier = token("3"), requester = token("1");
  records.tenders[0].items[0].lot = 3;
  records.tenders[0].items[0].number = 8;
  const created = await (await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "" } })).json();
  assert.deepEqual([created.itens[0].number, created.itens[0].lot], [8, 3]);
  records.tenders[0].items[0].number = 9;
  records.tenders[0].items[0].lot = 4;
  const path = `/api/orders/${created.id}`;
  const payload = { versao: 1, itens: [{ codigo: 1, quantidade_entregue: 4 }] };
  assert.equal((await request(`${path}/delivery`, { method: "PATCH", token: supplier, body: payload })).status, 409);
  assert.equal((await request(`${path}/delivery`, { method: "PATCH", token: requester, body: payload })).status, 409);
  assert.equal((await request(`${path}/status`, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 1, AF: "777" } })).status, 200);
  for (const itens of [[{ codigo: 1, quantidade_entregue: 6 }], [{ codigo: 1, quantidade_entregue: 2.5 }], [{ codigo: 2, quantidade_entregue: 1 }],
    [{ codigo: 1, quantidade_entregue: 2 }, { codigo: 1, quantidade_entregue: 3 }]]) {
    assert.equal((await request(`${path}/delivery`, { method: "PATCH", token: supplier, body: { versao: 2, itens } })).status, 400);
  }
  const response = await request(`${path}/delivery`, { method: "PATCH", token: supplier, body: { ...payload, versao: 2 } });
  assert.equal(response.status, 200);
  const updated = await response.json();
  assert.deepEqual([updated.itens[0].quantidade_entregue, updated.valor_entregue, updated.valor_aberto], [4, 12, 3]);
  assert.equal(updated.comentarios.at(-1).categoria, "fornecedor");
  assert.match(updated.comentarios.at(-1).texto, /Item 8, Lote 3: 2 → 4.*Loja Exemplo/);
  assert.equal((await request(`${path}/delivery`, { method: "PATCH", token: supplier, body: { ...payload, versao: 2 } })).status, 409);
  const completed = await (await request(`${path}/status`, { method: "PATCH", token: buyer,
    body: { status: "concluido", versao: 3 } })).json();
  assert.deepEqual([completed.itens[0].quantidade_entregue, completed.valor_entregue, completed.valor_aberto], [5, 15, 0]);
  assert.equal((await request(`${path}/delivery`, { method: "PATCH", token: supplier, body: { ...payload, versao: 4 } })).status, 409);
  assert.equal((await request("/api/orders/PED-000002/delivery", { method: "PATCH", token: supplier, body: payload })).status, 409);
});

test("solicitador registra apenas entregas de AFs e OSs abertas de seus departamentos", async (t) => {
  const { request, token, records } = await setup(t);
  const requester = token("1");
  const item = { codigo: 1, descricao: "Item", quantidade: 5, quantidade_entregue: 1, valor_unitario: 3 };
  for (const [index, tipo] of ["AF", "OS"].entries()) {
    records.orders.push({ id: `PED-00001${index}`, status: "em aberto", versao: 1, identificado: true,
      tipo_documento: tipo, departmentId: departmentC, codigo_fornecedor: "a".repeat(16), itens: [{ ...item }], comentarios: [] });
    const path = `/api/orders/PED-00001${index}`;
    const payload = { versao: 1, status: "concluido", itens: [{ codigo: 1, quantidade_entregue: 3, quantidade: 99, valor_unitario: 100 }] };
    const response = await request(`${path}/delivery`, { method: "PATCH", token: requester, body: payload });
    assert.equal(response.status, 200);
    const updated = await response.json();
    assert.deepEqual([updated.itens[0].quantidade, updated.itens[0].quantidade_entregue, updated.itens[0].valor_unitario, updated.status], [5, 3, 3, "em aberto"]);
    assert.match(updated.comentarios.at(-1).texto, /Ana Exemplo \(Solicitador\)/);
    assert.notEqual(updated.comentarios.at(-1).categoria, "fornecedor");
    assert.equal((await request(`${path}/status`, { method: "PATCH", token: requester, body: { status: "concluido", versao: 2 } })).status, 403);
    assert.equal((await request(path, { method: "PUT", token: requester, body: { ...validOrder, versao: 2 } })).status, 403);
    assert.equal((await request(`${path}/delivery`, { method: "PATCH", token: requester, body: payload })).status, 409);
    assert.equal((await request(`${path}/delivery`, { method: "PATCH", token: requester,
      body: { versao: 2, itens: [{ codigo: 1, quantidade_entregue: 6 }] } })).status, 400);
  }
  for (const [index, changes] of [
    { departmentId: departmentB }, { departmentId: undefined }, { status: "concluido" },
    { identificado: false }, { pedidoPai: true }, { tipo_documento: "" }
  ].entries()) {
    const id = `PED-00002${index}`;
    records.orders.push({ id, status: "em aberto", versao: 1, identificado: true, tipo_documento: "AF",
      departmentId: departmentC, codigo_fornecedor: "a".repeat(16), itens: [{ ...item }], comentarios: [], ...changes });
    assert.equal((await request(`/api/orders/${id}/delivery`, { method: "PATCH", token: requester,
      body: { versao: 1, itens: [{ codigo: 1, quantidade_entregue: 2 }] } })).status, 409);
  }
});

test("eventos de pedidos antigos consultam a licitação ou indicam lote indisponível", async (t) => {
  const { request, token, records } = await setup(t);
  const item = { codigo: 1, descricao: "Item", quantidade: 5, quantidade_entregue: 2, valor_unitario: 3, tenderItemId: "item" };
  records.tenders[0].items[0].number = 14;
  records.tenders[0].items[0].lot = 7;
  records.orders.push({ id: "PED-000003", status: "em aberto", versao: 1, codigo_fornecedor: "a".repeat(16),
    tenderId: "tender", itens: [item], comentarios: [] });
  records.orders.push({ id: "PED-000004", status: "em aberto", versao: 1, codigo_fornecedor: "a".repeat(16),
    itens: [item], comentarios: [] });
  const payload = { versao: 1, itens: [{ codigo: 1, quantidade_entregue: 3 }] };
  const linked = await (await request("/api/orders/PED-000003/delivery", { method: "PATCH", token: token("3"), body: payload })).json();
  assert.match(linked.comentarios[0].texto, /Item 14, Lote 7: 2 → 3/);
  const legacy = await (await request("/api/orders/PED-000004/delivery", { method: "PATCH", token: token("3"), body: payload })).json();
  assert.match(legacy.comentarios[0].texto, /Item do pedido 1, Lote não informado: 2 → 3/);
});

test("cancelamentos aprovados alteram entrega e devolvem saldo somente quando o comprador escolhe", async (t) => {
  const { request, token, records } = await setup(t);
  const requester = token("1"), buyer = token("2"), supplier = token("3");
  records.tenders[0].items[0].allocations[0].limit = 10000;
  const created = await (await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "" } })).json();
  const path = `/api/orders/${created.id}`;
  const availability = async () => (await (await request(`/api/tenders/tender/availability?departmentId=${departmentC}`, { token: requester })).json())[0].available;
  assert.equal(await availability(), 5);
  assert.equal((await request(`${path}/cancellations`, { method: "POST", token: supplier, body: { versao: 1, codigo: 1, tipo: "total" } })).status, 409);
  assert.equal((await request(`${path}/status`, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 1, AF: "900" } })).status, 200);
  for (const amount of [0, 3, 5, 0.0001, 1.5]) {
    assert.equal((await request(`${path}/cancellations`, { method: "POST", token: supplier,
      body: { versao: 2, codigo: 1, tipo: "parcial", quantidade: amount } })).status, 400);
  }
  assert.equal((await request(`${path}/cancellations`, { method: "POST", token: requester,
    body: { versao: 2, codigo: 1, tipo: "parcial", quantidade: 1 } })).status, 403);
  const submitted = await (await request(`${path}/cancellations`, { method: "POST", token: supplier,
    body: { versao: 2, codigo: 1, tipo: "parcial", quantidade: 1 } })).json();
  const cancellation = submitted.cancelamentos[0];
  assert.equal(cancellation.status, "pendente");
  assert.equal(await availability(), 5);
  assert.equal((await request(`${path}/cancellations`, { method: "POST", token: supplier,
    body: { versao: 3, codigo: 1, tipo: "total" } })).status, 409);
  assert.equal((await request(`${path}/cancellations/${cancellation.id}`, { method: "PATCH", token: supplier,
    body: { versao: 3, decision: "aprovado", releaseBalance: true } })).status, 403);
  assert.equal((await request(`${path}/cancellations/${cancellation.id}`, { method: "PATCH", token: buyer,
    body: { versao: 3, decision: "aprovado" } })).status, 400);
  const approved = await (await request(`${path}/cancellations/${cancellation.id}`, { method: "PATCH", token: buyer,
    body: { versao: 3, decision: "aprovado", releaseBalance: true } })).json();
  assert.deepEqual([approved.itens[0].quantidade_cancelada, approved.itens[0].quantidade_devolvida, approved.total, approved.valor_aberto], [1, 1, 12, 6]);
  assert.equal(await availability(), 6);
  assert.equal((await request(`${path}/delivery`, { method: "PATCH", token: supplier,
    body: { versao: 4, itens: [{ codigo: 1, quantidade_entregue: 5 }] } })).status, 400);
  assert.equal((await request(path, { method: "PUT", token: buyer, body: { ...validOrder, AF: "900", versao: 4,
    itens: [{ ...validOrder.itens[0], quantidade: 4 }] } })).status, 409);
  const edited = await (await request(path, { method: "PUT", token: buyer, body: { ...validOrder, AF: "900", versao: 4 } })).json();
  assert.equal(edited.itens[0].quantidade_cancelada, 1);
  assert.equal(edited.total, 12);
  const totalRequest = await (await request(`${path}/cancellations`, { method: "POST", token: supplier,
    body: { versao: 5, codigo: 1, tipo: "total" } })).json();
  assert.equal(totalRequest.cancelamentos[1].quantidade, 2);
  const rejected = await (await request(`${path}/cancellations/${totalRequest.cancelamentos[1].id}`, { method: "PATCH", token: buyer,
    body: { versao: 6, decision: "recusado" } })).json();
  assert.equal(rejected.itens[0].quantidade_cancelada, 1);
  assert.equal(await availability(), 6);
  const retry = await (await request(`${path}/cancellations`, { method: "POST", token: supplier,
    body: { versao: 7, codigo: 1, tipo: "total" } })).json();
  const final = await (await request(`${path}/cancellations/${retry.cancelamentos[2].id}`, { method: "PATCH", token: buyer,
    body: { versao: 8, decision: "aprovado", releaseBalance: false } })).json();
  assert.deepEqual([final.itens[0].quantidade_cancelada, final.itens[0].quantidade_devolvida, final.total, final.valor_aberto], [3, 1, 6, 0]);
  assert.equal(await availability(), 6);
  assert.equal((await request(`${path}/cancellations/${retry.cancelamentos[2].id}`, { method: "PATCH", token: buyer,
    body: { versao: 9, decision: "aprovado", releaseBalance: true } })).status, 409);
});

test("ofício de cancelamento PDF pode ser anexado após decisão e respeita acesso", async (t) => {
  const { request, token, records } = await setup(t);
  const supplier = token("3"), buyer = token("2"), requester = token("1");
  const created = await (await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "" } })).json();
  const path = `/api/orders/${created.id}`;
  await request(`${path}/status`, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 1, AF: "990" } });
  const submitted = await (await request(`${path}/cancellations`, { method: "POST", token: supplier,
    body: { versao: 2, codigo: 1, tipo: "total" } })).json();
  const id = submitted.cancelamentos[0].id;
  await request(`${path}/cancellations/${id}`, { method: "PATCH", token: buyer, body: { versao: 3, decision: "recusado" } });
  const bad = new FormData();
  bad.append("file", new Blob(["não é pdf"]), "oficio.pdf");
  assert.equal((await request(`${path}/cancellations/${id}/attachments`, { method: "POST", token: supplier, body: bad })).status, 400);
  const form = new FormData();
  form.append("file", new Blob(["%PDF-1.4\nconteúdo"]), "oficio.pdf");
  assert.equal((await request(`${path}/cancellations/${id}/attachments`, { method: "POST", token: buyer, body: form })).status, 403);
  const response = await request(`${path}/cancellations/${id}/attachments`, { method: "POST", token: supplier, body: form });
  assert.equal(response.status, 201);
  const attachment = await response.json();
  records.suppliers.push({ id: "outro", code: "b".repeat(16) });
  records.users.push({ username: "outro", role: "fornecedor", supplierCode: "b".repeat(16) });
  records.sessions.push({ username: "outro", tokenHash: hashToken(token("4")), expiresAt: new Date(Date.now() + 60000) });
  const list = await (await request(`${path}/cancellation-attachments`, { token: buyer })).json();
  assert.equal(list[0].cancellationId, id);
  assert.match(await (await request(`${path}/cancellation-attachments/${attachment.id}`, { token: requester })).text(), /^%PDF-/);
  assert.equal((await request(`/api/orders/PED-000002/cancellation-attachments/${attachment.id}`, { token: supplier })).status, 404);
  assert.equal((await request(`${path}/cancellation-attachments/${attachment.id}`, { token: token("4") })).status, 404);
  assert.equal((await request(`${path}/cancellation-attachments`)).status, 401);
});

test("aprovação não cancela itens entregues enquanto a solicitação aguardava", async (t) => {
  const { request, token } = await setup(t);
  const requester = token("1"), buyer = token("2"), supplier = token("3");
  const created = await (await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, AF: "" } })).json();
  const path = `/api/orders/${created.id}`;
  await request(`${path}/status`, { method: "PATCH", token: buyer, body: { status: "em aberto", versao: 1, AF: "991" } });
  const submitted = await (await request(`${path}/cancellations`, { method: "POST", token: supplier,
    body: { versao: 2, codigo: 1, tipo: "total" } })).json();
  const id = submitted.cancelamentos[0].id;
  assert.equal((await request(`${path}/delivery`, { method: "PATCH", token: supplier,
    body: { versao: 3, itens: [{ codigo: 1, quantidade_entregue: 4 }] } })).status, 200);
  const approval = await request(`${path}/cancellations/${id}`, { method: "PATCH", token: buyer,
    body: { versao: 4, decision: "aprovado", releaseBalance: true } });
  assert.equal(approval.status, 409);
  assert.match((await approval.json()).error, /quantidade disponível mudou/i);
});

test("PDF da AF/OS é acessível somente aos autorizados e pode ser removido pelo comprador", async (t) => {
  const { request, token, records } = await setup(t);
  const buyer = token("2"), requester = token("1"), supplier = token("3");
  Object.assign(records.orders[0], { departmentId: departmentC, identificado: true });
  Object.assign(records.orders[1], { departmentId: departmentB, identificado: true, tipo_documento: "OS" });
  const path = "/api/orders/PED-000001/issued-document";
  const pdf = new FormData();
  pdf.append("file", new Blob(["%PDF-1.4\nconteúdo"]), "af.pdf");
  const invalid = new FormData();
  invalid.append("file", new Blob(["não é PDF"]), "af.pdf");
  assert.equal((await request(path, { method: "POST", token: buyer, body: invalid })).status, 400);
  const tooLarge = new FormData();
  tooLarge.append("file", new Blob([Buffer.alloc(5 * 1024 * 1024 + 1)]), "af.pdf");
  assert.equal((await request(path, { method: "POST", token: buyer, body: tooLarge })).status, 400);
  assert.equal((await request(path, { method: "POST", token: supplier, body: pdf })).status, 403);
  assert.equal((await request(path, { method: "POST", token: requester, body: pdf })).status, 403);
  assert.equal((await request(path, { method: "POST", token: buyer, body: pdf })).status, 201);
  assert.equal(records.issuedDocuments.length, 1);
  assert.equal((await request(path, { method: "POST", token: buyer, body: pdf })).status, 409);
  for (const user of [buyer, requester, supplier]) {
    assert.equal((await (await request(path, { token: user })).json()).filename, "af.pdf");
    const response = await request(`${path}/file`, { token: user });
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.match(await response.text(), /^%PDF-/);
  }
  assert.equal((await request(path)).status, 401);
  assert.equal((await request("/api/orders/PED-000002/issued-document", { token: requester })).status, 404);
  assert.equal((await request("/api/orders/PED-000002/issued-document", { token: supplier })).status, 404);
  assert.equal((await request("/api/orders/PED-000002/issued-document/file", { token: supplier })).status, 404);
  assert.equal((await request(path, { method: "DELETE", token: supplier })).status, 403);
  assert.equal((await request(path, { method: "DELETE", token: requester })).status, 403);
  assert.equal((await request(path, { method: "DELETE", token: buyer })).status, 204);
  assert.equal(records.issuedDocuments.length, 0);
  assert.equal(await (await request(path, { token: requester })).json(), null);
  assert.equal((await request(`${path}/file`, { token: requester })).status, 404);
  const osPath = "/api/orders/PED-000002/issued-document";
  records.users.push({ username: "admin", role: "administrador" });
  records.sessions.push({ username: "admin", tokenHash: hashToken(token("4")), expiresAt: new Date(Date.now() + 60000) });
  assert.equal((await request(osPath, { method: "POST", token: token("4"), body: pdf })).status, 201);
  assert.equal((await request(osPath, { method: "DELETE", token: token("4") })).status, 204);
});

test("excluir pedido remove PDF da AF do banco", async (t) => {
  const { request, token, records } = await setup(t);
  Object.assign(records.orders[0], { departmentId: departmentC, identificado: true });
  const path = "/api/orders/PED-000001";
  const pdf = new FormData();
  pdf.append("file", new Blob(["%PDF-1.4\nconteúdo"]), "af.pdf");
  assert.equal((await request(`${path}/issued-document`, { method: "POST", token: token("2"), body: pdf })).status, 201);
  const versao = records.orders[0].versao;
  assert.equal((await request(path, { method: "DELETE", token: token("2"), body: { versao } })).status, 204);
  assert.equal(records.issuedDocuments.length, 0);
});

test("mensagens e anexos exigem acesso ao pedido", async (t) => {
  const { request, token, records } = await setup(t);
  records.orders[0].departmentId = departmentC;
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
  assert.equal((await (await request("/api/orders", { token: supplier })).json())[0].comentarios.at(-1).categoria, "fornecedor");
});

test("comentários identificam autor e eventos refletem alterações reais", async (t) => {
  const { request, token, records } = await setup(t);
  const supplier = token("3"), requester = token("1"), buyer = token("2");
  const created = await (await request("/api/orders", { method: "POST", token: requester, body: { ...validOrder, novos_comentarios: ["Inicial"] } })).json();
  assert.deepEqual([created.comentarios[0].autor, created.comentarios[0].autor_nome, created.comentarios[0].autor_tipo], ["ana", "Ana Exemplo", "solicitador"]);
  assert.match(created.comentarios.at(-1).texto, /Pedido criado/);
  const edited = await (await request(`/api/orders/${created.id}`, { method: "PUT", token: buyer,
    body: { ...validOrder, data_entrega: "2027-01-03", versao: 1, novos_comentarios: ["Revisado"] } })).json();
  assert.deepEqual([edited.comentarios[2].autor, edited.comentarios[2].autor_tipo], ["bia", "comprador"]);
  assert.match(edited.comentarios[3].texto, /14\/12\/2026.*03\/01\/2027.*bia/);
  assert.equal(edited.comentarios[3].tipo, "sistema");
  const opened = await (await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "em aberto", versao: 2 } })).json();
  assert.match(opened.comentarios[4].texto, /liberado.*bia/);
  const unchanged = await (await request(`/api/orders/${created.id}/deadline`, { method: "PATCH", token: supplier,
    body: { data_entrega: "2027-01-03", versao: 3 } })).json();
  assert.equal(unchanged.comentarios.length, 5);
  const deadline = await (await request(`/api/orders/${created.id}/deadline`, { method: "PATCH", token: supplier,
    body: { data_entrega: "2027-01-04", versao: 4 } })).json();
  assert.match(deadline.comentarios[5].texto, /03\/01\/2027.*04\/01\/2027.*Loja Exemplo/);
  assert.equal(deadline.comentarios[5].categoria, "fornecedor");
  const concluded = await (await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "concluido", versao: 5 } })).json();
  assert.match(concluded.comentarios[6].texto, /concluído.*bia/);
  assert.match(concluded.completedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const completedAt = concluded.completedAt;
  const repeated = await (await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "concluido", versao: 6 } })).json();
  assert.equal(repeated.comentarios.length, 7);
  assert.equal(repeated.completedAt, completedAt);
  assert.equal((await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "em aberto", versao: 6 } })).status, 409);
  assert.equal(records.orders.find((order) => order.id === created.id).comentarios.length, 7);
  const reopened = await (await request(`/api/orders/${created.id}/status`, { method: "PATCH", token: buyer,
    body: { status: "em aberto", versao: 7 } })).json();
  assert.match(reopened.comentarios[7].texto, /reaberto/);
  assert.equal(reopened.completedAt, undefined);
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

test("cadastro exige e-mail exclusivo e normalizado", async (t) => {
  const { request, records } = await setup(t);
  const registration = { username: "nova", displayName: "Pessoa Exemplo", password: "SenhaSegura1!", role: "solicitador" };
  assert.equal(isStrongPassword("12345678"), false);
  assert.equal(isStrongPassword("senha sem numeros!"), false);
  assert.equal(isStrongPassword("SenhaSegura1!"), true);
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, password: "senhasemnumero!", email: "fraca@example.test" } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: registration })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, email: "inválido" } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, email: "a,b@example.test" } })).status, 400);
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, email: " Nova@Example.Test " } })).status, 201);
  assert.equal(records.users.find((user) => user.username === "nova").email, "nova@example.test");
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, username: "outra", email: "NOVA@example.test" } })).status, 409);
});

test("redefinição cria ticket, exige aprovação e força troca de senha no próximo login", async (t) => {
  const { request, records, token } = await setup(t);
  Object.assign(records.users[0], {
    accountStatus: "approved", email: "ana@example.test", emailKey: "ana@example.test",
    passwordHash: await hashPassword("SenhaAntiga1!")
  });
  const ask = (email) => request("/api/password-reset/request", { method: "POST", body: { email } });
  const unknown = await (await ask("naoexiste@example.test")).json();
  assert.equal(unknown.code, undefined);
  const requested = await (await ask(" ANA@example.test ")).json();
  assert.match(requested.code, /^[A-HJ-NP-Z2-9]{12}$/);
  assert.equal(records.userNotifications[0].type, "passwordReset");
  assert.equal(records.passwordResetRequests[0].codeHash, hashToken(requested.code));
  assert.notEqual(records.passwordResetRequests[0].codeHash, requested.code);
  const unauthenticated = await request("/api/password-reset/requests", { token: token("1") });
  assert.equal(unauthenticated.status, 403);
  const ticketList = await (await request("/api/password-reset/requests", { token: token("2") })).json();
  assert.equal(ticketList[0].code, requested.code);
  assert.equal((await request("/api/login", { method: "POST", body: { username: "ana", password: requested.code } })).status, 401);

  const approvalPath = `/api/password-reset/requests/${requested.ticketId}`;
  assert.equal((await request(approvalPath, { method: "PATCH", token: token("2"), body: { decision: "approved" } })).status, 400);
  assert.equal((await request(approvalPath, {
    method: "PATCH", token: token("2"), body: { decision: "approved", confirmationCode: "AAAAAAAAAAAA" }
  })).status, 400);
  const approval = await request(`/api/password-reset/requests/${requested.ticketId}`, {
    method: "PATCH", token: token("2"), body: { decision: "approved", confirmationCode: requested.code }
  });
  assert.equal(approval.status, 200);
  assert.equal(records.users[0].mustChangePassword, true);
  assert.equal(records.sessions.some((session) => session.username === "ana"), false);
  const login = await request("/api/login", { method: "POST", body: { username: "ana", password: requested.code } });
  const loginResult = await login.json();
  assert.equal(loginResult.mustChangePassword, true);
  assert.equal((await request("/api/me", { token: loginResult.token })).status, 403);
  assert.equal((await request("/api/account/password", {
    method: "POST", token: loginResult.token, body: { password: "senhasemnumero!" }
  })).status, 400);
  const changed = await request("/api/account/password", {
    method: "POST", token: loginResult.token, body: { password: "NovaSenha2!" }
  });
  assert.equal(changed.status, 200);
  assert.equal(records.users[0].mustChangePassword, undefined);
  assert.equal(records.passwordResetRequests[0].status, "completed");
  assert.equal(records.passwordResetRequests[0].code, undefined);
  assert.equal((await request("/api/me", { token: loginResult.token })).status, 200);
  assert.equal((await request("/api/login", { method: "POST", body: { username: "ana", password: requested.code } })).status, 401);
  const newLogin = await request("/api/login", { method: "POST", body: { username: "ana", password: "NovaSenha2!" } });
  assert.equal((await newLogin.json()).mustChangePassword, false);
  assert.equal((await request("/api/password-reset/confirm", { method: "POST", body: {} })).status, 410);
});

test("modo de recuperação permite login apenas com username e força troca de senha", async (t) => {
  const { request, records, token } = await setup(t);
  Object.assign(records.users[0], {
    accountStatus: "approved", email: "ana@example.test", emailKey: "ana@example.test",
    passwordHash: await hashPassword("SenhaAntiga1!")
  });
  const ask = (email) => request("/api/password-reset/request", { method: "POST", body: { email } });
  const requested = await (await ask("ANA@example.test")).json();
  
  const approvalPath = `/api/password-reset/requests/${requested.ticketId}`;
  const approval = await request(approvalPath, {
    method: "PATCH", token: token("2"), body: { decision: "approved", confirmationCode: requested.code }
  });
  assert.equal(approval.status, 200);
  assert.equal(records.users[0].recoveryMode, true);
  assert.notEqual(records.users[0].recoveryModeSince, undefined);
  
  const loginWithoutPassword = await request("/api/login", { method: "POST", body: { username: "ana", password: "" } });
  const recoveryLogin = await loginWithoutPassword.json();
  assert.equal(recoveryLogin.inRecoveryMode, true);
  assert.equal(recoveryLogin.mustChangePassword, true);
  
  const changed = await request("/api/account/password", {
    method: "POST", token: recoveryLogin.token, body: { password: "NovaSenha3!" }
  });
  assert.equal(changed.status, 200);
  assert.equal(records.users[0].recoveryMode, undefined);
  assert.equal(records.users[0].recoveryModeSince, undefined);
  
  const normalLogin = await request("/api/login", { method: "POST", body: { username: "ana", password: "NovaSenha3!" } });
  const normalResult = await normalLogin.json();
  assert.equal(normalResult.inRecoveryMode, false);
  assert.equal(normalResult.mustChangePassword, false);
});

test("gestão de e-mail protege administradores e cancela tickets pendentes", async (t) => {
  const { request, records, token } = await setup(t);
  records.users.push({ username: "admin", role: "administrador", emailKey: "admin@example.test", email: "admin@example.test" });
  records.sessions.push({ username: "admin", tokenHash: hashToken(token("4")), expiresAt: new Date(Date.now() + 60000) });
  const update = (username, email, auth) => request(`/api/users/${username}/email`, { method: "PATCH", token: auth, body: { email } });
  assert.equal((await request("/api/users", { token: token("1") })).status, 403);
  assert.equal((await request("/api/users", { token: token("2") })).status, 200);
  assert.equal((await update("admin", "novo@example.test", token("2"))).status, 403);
  assert.equal((await update("ana", " ANA@example.test ", token("2"))).status, 200);
  assert.equal((await update("bia", "ana@example.test", token("2"))).status, 409);
  records.users[0].accountStatus = "approved";
  await request("/api/password-reset/request", { method: "POST", body: { email: "ana@example.test" } });
  assert.equal(records.passwordResetRequests[0].status, "pending");
  assert.equal((await update("ana", "outro@example.test", token("2"))).status, 200);
  assert.equal(records.passwordResetRequests[0].status, "cancelled");
  assert.equal(records.passwordResetRequests[0].code, undefined);
  assert.equal((await update("admin", "admin2@example.test", token("4"))).status, 200);
});

test("bloqueio revoga sessões e impede login, inclusive por recuperação, até desbloquear", async (t) => {
  const { request, records, token } = await setup(t);
  Object.assign(records.users[0], { passwordHash: await hashPassword("SenhaAntiga1!"), accountStatus: "approved", recoveryMode: true });
  records.users.push({ username: "admin", role: "administrador", accountStatus: "approved" });
  const block = (username, blocked, auth = token("2")) => request(`/api/users/${username}/block`, { method: "PATCH", token: auth, body: { blocked } });
  assert.equal((await block("ana", "true")).status, 400);
  assert.equal((await block("ana", true, token("1"))).status, 403);
  assert.equal((await block("bia", true)).status, 400);
  assert.equal((await block("admin", true)).status, 403);
  assert.equal((await block("ana", true)).status, 200);
  assert.equal(records.sessions.some((session) => session.username === "ana"), false);
  assert.equal((await request("/api/me", { token: token("1") })).status, 401);
  records.sessions.push({ username: "ana", tokenHash: hashToken(token("5")), expiresAt: new Date(Date.now() + 60000) });
  assert.equal((await request("/api/me", { token: token("5") })).status, 401);
  const login = (password) => request("/api/login", { method: "POST", body: { username: "ana", password } });
  assert.equal((await login("SenhaAntiga1!")).status, 403);
  assert.equal((await login("")).status, 403);
  assert.equal((await (await request("/api/users", { token: token("2") })).json()).find((user) => user.username === "ana").blocked, true);
  assert.equal((await block("ana", false)).status, 200);
  assert.equal((await login("SenhaAntiga1!")).status, 200);
  assert.equal((await request("/api/me", { token: token("1") })).status, 401);
  assert.equal((await request("/api/me", { token: token("5") })).status, 401);
});

test("exclusão reserva identidade histórica e remove credenciais e sessões", async (t) => {
  const { request, records, token } = await setup(t);
  Object.assign(records.users[0], { passwordHash: await hashPassword("SenhaAntiga1!"), email: "ana@example.test", emailKey: "ana@example.test" });
  records.passwordResetRequests.push({ username: "ana", code: "SEGREDO" });
  records.users.push({ username: "admin", role: "administrador", accountStatus: "approved" });
  const remove = (username, auth = token("2")) => request(`/api/users/${username}`, { method: "DELETE", token: auth });
  assert.equal((await remove("admin")).status, 403);
  assert.equal((await remove("bia")).status, 400);
  assert.equal((await remove("ana", token("1"))).status, 403);
  assert.equal((await remove("ana")).status, 204);
  assert.equal((await remove("ana")).status, 404);
  const deleted = records.users.find((user) => user.username === "ana");
  assert.equal(deleted.accountStatus, "deleted");
  assert.equal(deleted.passwordHash, undefined);
  assert.equal(deleted.email, undefined);
  assert.equal(records.passwordResetRequests.length, 0);
  assert.equal((await request("/api/me", { token: token("1") })).status, 401);
  assert.equal((await request("/api/login", { method: "POST", body: { username: "ana", password: "SenhaAntiga1!" } })).status, 401);
  assert.equal((await (await request("/api/users", { token: token("2") })).json()).some((user) => user.username === "ana"), false);
  assert.equal((await request("/api/users/ana", { method: "PATCH", token: token("2"), body: { displayName: "Outra pessoa" } })).status, 404);
  assert.equal((await request("/api/users/ana/role", { method: "PATCH", token: token("2"), body: { role: "comprador" } })).status, 404);
  assert.equal((await request("/api/register", { method: "POST", body: {
    username: "ana", displayName: "Outra Pessoa", email: "outra@example.test", password: "SenhaNova1!", role: "solicitador"
  } })).status, 409);
});

test("atualização combinada de usuário salva e-mail e perfil na mesma operação", async (t) => {
  const { request, records, token } = await setup(t);
  const update = (username, body, auth = token("2")) => request(`/api/users/${username}`, { method: "PATCH", token: auth, body });

  const listedUsers = await (await request("/api/users", { token: token("2") })).json();
  assert.deepEqual(listedUsers.find((user) => user.username === "ana").departmentIds, [departmentC]);
  const departmentUpdate = await update("ana", { departmentIds: [departmentB] });
  assert.equal(departmentUpdate.status, 200);
  assert.deepEqual((await departmentUpdate.json()).departmentIds, [departmentB]);
  assert.deepEqual(records.users.find((user) => user.username === "ana").departmentIds, [departmentB]);
  assert.equal((await update("bia", { departmentIds: [departmentA] })).status, 400);

  const anaResponse = await update("ana", { email: "ANA@example.test", role: "comprador" });
  assert.equal(anaResponse.status, 200);
  assert.deepEqual(await anaResponse.json(), {
    username: "ana", displayName: "Ana Exemplo", email: "ana@example.test", role: "comprador", departmentIds: []
  });
  assert.equal(records.users.find((user) => user.username === "ana").role, "comprador");

  const departmentRevision = records.departments.find((department) => department.id === departmentB).revision;
  assert.equal((await update("bia", {
    email: "ana@example.test", role: "solicitador", departmentIds: [departmentB]
  })).status, 409);
  assert.equal(records.users.find((user) => user.username === "bia").role, "comprador");
  assert.equal(records.users.find((user) => user.username === "bia").email, undefined);
  assert.equal(records.departments.find((department) => department.id === departmentB).revision, departmentRevision);

  assert.equal((await update("bia", {
    email: "nao-salvar@example.test", role: "solicitador", departmentIds: []
  })).status, 400);
  assert.equal(records.users.find((user) => user.username === "bia").email, undefined);
  assert.equal((await update("ana", {}, token("2"))).status, 400);

  const biaResponse = await update("bia", {
    email: "bia@example.test", role: "solicitador", departmentIds: [departmentA]
  });
  assert.equal(biaResponse.status, 200);
  assert.equal(records.users.find((user) => user.username === "bia").email, "bia@example.test");
  assert.deepEqual(records.users.find((user) => user.username === "bia").departmentIds, [departmentA]);
  assert.equal((await update("ana", { email: "sem-permissao@example.test" }, token("3"))).status, 403);
});

test("alteração do nome de exibição preserva o usuário e protege contas administradoras", async (t) => {
  const { request, records, token } = await setup(t);
  records.users.push({ username: "admin", displayName: "Admin", role: "administrador", accountStatus: "approved" });
  records.sessions.push({ username: "admin", tokenHash: hashToken(token("4")), expiresAt: new Date(Date.now() + 60000) });
  const update = (username, body, auth = token("2")) => request(`/api/users/${username}`, { method: "PATCH", token: auth, body });
  for (const displayName of ["", " a ", "x".repeat(121), null, 123]) {
    assert.equal((await update("ana", { displayName, email: "nao-salvar@example.test" })).status, 400);
  }
  assert.equal(records.users[0].displayName, "Ana Exemplo");
  assert.equal(records.users[0].email, undefined);
  assert.equal((await update("admin", { displayName: "Novo Admin" })).status, 403);
  assert.equal((await update("ana", { displayName: "Novo Nome" }, token("3"))).status, 403);
  const response = await update("ana", { displayName: "  Ana Corrigida  ", email: "ana@example.test" });
  assert.equal(response.status, 200);
  const updated = await response.json();
  assert.equal(updated.username, "ana");
  assert.equal(updated.displayName, "Ana Corrigida");
  assert.equal(updated.email, "ana@example.test");
  assert.equal(records.users[0].username, "ana");
  assert.equal(records.users[0].displayName, "Ana Corrigida");
  assert.equal((await (await request("/api/me", { token: token("1") })).json()).displayName, "Ana Corrigida");
  assert.equal((await update("admin", { displayName: "Admin Corrigido" }, token("4"))).status, 200);
});

test("alteração de tipo de usuário é restrita e gerenciada por compradores", async (t) => {
  const { request, records, token } = await setup(t);
  const buyer = token("2");
  const changeRole = (username, role, auth, departmentIds) => request(`/api/users/${encodeURIComponent(username)}/role`, { method: "PATCH", token: auth, body: { role, departmentIds } });
  // Solicitador não pode mudar papéis
  assert.equal((await changeRole("ana", "comprador", token("1"))).status, 403);
  // Comprador pode mudar solicitador para comprador
  assert.equal((await changeRole("ana", "comprador", buyer)).status, 200);
  assert.equal(records.users.find((u) => u.username === "ana").role, "comprador");
  // Comprador pode mudar comprador para solicitador (com depts)
  assert.equal((await changeRole("bia", "solicitador", buyer, [departmentC])).status, 200);
  assert.equal(records.users.find((u) => u.username === "bia").role, "solicitador");
  // Ana (agora comprador) pode mudar bia de volta
  assert.equal((await changeRole("bia", "comprador", token("1"))).status, 200);
  assert.equal(records.users.find((u) => u.username === "bia").role, "comprador");
  // Não pode mudar fornecedor
  assert.equal((await changeRole("loja", "comprador", buyer)).status, 400);
  // Administrador não pode ser modificado por comprador
  records.users.push({ username: "admin", role: "administrador", emailKey: "admin@example.test", email: "admin@example.test" });
  assert.equal((await changeRole("admin", "comprador", buyer)).status, 403);
});

test("contas inativas não recebem ticket e solicitações repetidas preservam o código", async (t) => {
  const { request, records } = await setup(t);
  Object.assign(records.users[0], { emailKey: "ana@example.test", accountStatus: "pending" });
  const ask = () => request("/api/password-reset/request", { method: "POST", body: { email: "ana@example.test" } });
  const pending = await (await ask()).json();
  assert.equal(pending.code, undefined);
  assert.equal(records.passwordResetRequests.length, 0);
  records.users[0].accountStatus = "approved";
  const first = await (await ask()).json();
  const repeated = await (await ask()).json();
  assert.match(first.code, /^[A-HJ-NP-Z2-9]{12}$/);
  assert.equal(repeated.code, first.code);
  assert.equal(repeated.ticketId, first.ticketId);
  assert.equal(records.passwordResetRequests.length, 1);
});

test("consulta de pedidos inclui somente os locais dos pedidos autorizados", async (t) => {
  const { request, records, token } = await setup(t);
  records.deliveryLocations.push({ id: "local1", name: "Almoxarifado", description: "Rua A, 10" },
    { id: "local2", name: "Outro", description: "Rua B, 20" });
  records.orders[0].deliveryLocationId = "local1";
  records.orders[1].deliveryLocationId = "local2";
  const publicOrders = await (await request(`/api/orders?code=${"a".repeat(16)}`)).json();
  assert.equal(publicOrders.length, 1);
  assert.deepEqual(publicOrders[0].deliveryLocation, { name: "Almoxarifado", description: "Rua A, 10" });
  delete records.orders[0].deliveryLocationId;
  const authenticated = await (await request("/api/orders", { token: token("3") })).json();
  assert.equal(authenticated[0].deliveryLocation, null);
});

test("novos cadastros notificam compradores e administradores ativos, com leitura individual", async (t) => {
  const { request, records, token } = await setup(t);
  records.users.push({ username: "admin", role: "administrador", accountStatus: "approved" },
    { username: "inativo", role: "comprador", accountStatus: "rejected" });
  records.sessions.push({ username: "admin", tokenHash: hashToken(token("4")), expiresAt: new Date(Date.now() + 60000) });
  const base = { displayName: "Pessoa Exemplo", password: "SenhaSegura1!" };
  for (const body of [
    { ...base, username: "novo", email: "novo@example.test", role: "solicitador" },
    { ...base, username: "empresa", email: "empresa@example.test", role: "fornecedor", supplierCode: "a".repeat(16) }
  ]) {
    assert.equal((await request("/api/register", { method: "POST", body })).status, 201);
  }
  assert.equal(records.userNotifications.length, 2);
  for (const notification of records.userNotifications) assert.deepEqual(notification.notifiedTo, ["bia", "admin"]);
  const admin = await (await request("/api/notifications/users", { token: token("4") })).json();
  assert.equal(admin.unread, 2);
  assert.equal((await request(`/api/notifications/users/${admin.notifications[0].id}/read`, {
    method: "POST", token: token("4")
  })).status, 204);
  assert.equal((await (await request("/api/notifications/users", { token: token("4") })).json()).unread, 1);
  assert.equal((await (await request("/api/notifications/users", { token: token("2") })).json()).unread, 2);
  assert.equal((await request("/api/notifications/users", { token: token("1") })).status, 403);
  for (let index = 0; index < 50; index++) records.userNotifications.unshift({
    id: `vista-${index}`, notifiedTo: ["admin"], readBy: ["admin"], createdAt: new Date()
  });
  const withOlderUnread = await (await request("/api/notifications/users", { token: token("4") })).json();
  assert.equal(withOlderUnread.notifications.length, 50);
  assert.ok(withOlderUnread.notifications.some((entry) => entry.id === admin.notifications[1].id));
});

test("cadastros aguardam decisão de comprador e não permitem criar compradores", async (t) => {
  const { request, records, token } = await setup(t);
  const registration = { username: "Novo", email: "novo@example.test", displayName: "Nova Empresa", password: "SenhaSegura1!", role: "fornecedor", supplierCode: "a".repeat(16) };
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
  const registration = { username: "solicitante", email: "solicitante@example.test", displayName: "Pessoa Exemplo", password: "SenhaSegura1!", role: "solicitador" };
  assert.equal((await request("/api/register", { method: "POST", body: registration })).status, 201);
  assert.equal((await request("/api/registrations/solicitante", { method: "PATCH", token: token("2"), body: { decision: "rejected" } })).status, 200);
  assert.equal((await request("/api/login", { method: "POST", body: { username: registration.username, password: registration.password } })).status, 403);
  records.sessions.push({ username: registration.username, tokenHash: hashToken(token("5")), expiresAt: new Date(Date.now() + 60000) });
  assert.equal((await request("/api/me", { token: token("5") })).status, 401);
  assert.equal((await request("/api/me", { token: token("1") })).status, 200);
});

test("departamentos validam endereço padrão e impedem a exclusão de locais vinculados", async (t) => {
  const { request, token } = await setup(t);
  const buyer = token("2");
  const locationId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const post = (body) => request("/api/departments", { method: "POST", token: buyer, body });
  assert.equal((await post({ name: "Setor", color: "#123456" })).status, 400);
  assert.equal((await post({ name: "Setor", color: "#7a7a7a", defaultDeliveryLocationId: "inexistente" })).status, 400);
  assert.equal((await post({ name: "Setor", color: "#7a7a7a", defaultDeliveryLocationId: null })).status, 400);
  const created = await post({ name: "Setor", color: "#e6b098", defaultDeliveryLocationId: locationId });
  assert.equal(created.status, 201);
  const department = await created.json();
  assert.equal(department.defaultDeliveryLocationId, locationId);
  const listed = await (await request("/api/departments")).json();
  assert.equal(listed.find((entry) => entry.id === department.id).defaultDeliveryLocationId, locationId);
  const blockers = await (await request("/api/catalog/deletion-blockers", { token: buyer })).json();
  assert.match(blockers.locations[locationId], /padrão/);
  assert.equal((await request(`/api/delivery-locations/${locationId}`, { method: "DELETE", token: buyer })).status, 409);
  const patch = (body) => request(`/api/departments/${department.id}`, { method: "PATCH", token: buyer, body });
  assert.equal((await patch({ name: "Setor", color: "#37c85b", defaultDeliveryLocationId: "inexistente" })).status, 400);
  const preserved = await patch({ name: "Setor", color: "#37c85b" });
  assert.equal((await preserved.json()).defaultDeliveryLocationId, locationId);
  const cleared = await patch({ name: "Setor", color: "#fbff00", defaultDeliveryLocationId: "" });
  assert.equal((await cleared.json()).defaultDeliveryLocationId, "");
  assert.equal((await request(`/api/delivery-locations/${locationId}`, { method: "DELETE", token: buyer })).status, 204);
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
  const registration = { username: "nova", email: "nova@example.test", displayName: "Pessoa Exemplo", password: "SenhaSegura1!", role: "solicitador" };
  assert.equal((await request("/api/register", { method: "POST", body: registration })).status, 201);
  assert.equal((await request("/api/register", { method: "POST", body: { ...registration, departmentIds: [] } })).status, 409);
  const pending = await (await request("/api/registrations", { token: buyer })).json();
  assert.deepEqual(pending[0].departmentIds, []);
  assert.equal((await request(`/api/departments/${departmentA}`, { method: "DELETE", token: buyer })).status, 204);
  assert.equal((await request("/api/registrations/nova", { method: "PATCH", token: buyer, body: { decision: "approved", departmentIds: [] } })).status, 400);
  assert.equal((await request("/api/registrations/nova", { method: "PATCH", token: buyer, body: { decision: "approved", departmentIds: [departmentB, department.id] } })).status, 200);
  assert.deepEqual(records.users.find((item) => item.username === "nova").departmentIds, [departmentB, department.id]);
  assert.equal((await request(`/api/departments/${department.id}`, { method: "DELETE", token: buyer })).status, 409);
  assert.equal((await request(`/api/departments/${departmentB}`, { method: "DELETE", token: buyer })).status, 409);
});
