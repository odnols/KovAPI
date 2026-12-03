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
  const requester = "1".repeat(64), supplier = "2".repeat(64), buyer = "3".repeat(64);
  const departmentId = crypto.randomUUID(), itemId = crypto.randomUUID(), tenderId = crypto.randomUUID();
  await db.collection("departments").insertOne({ id: departmentId, name: "Setor", nameKey: "setor", revision: 0 });
  await db.collection("users").insertMany([
    { username: "ana", role: "solicitador", departmentIds: [departmentId] },
    { username: "loja", role: "fornecedor", supplierCode: "a".repeat(16) },
    { username: "bia", role: "comprador" }
  ]);
  await db.collection("tenders").insertOne({ id: tenderId, name: "Pregão", revision: 0, items: [
    { itemId, description: "Item", unit: "un", total: 1000000000, allocations: [{ departmentId, limit: 1000000000 }] }
  ] });
  await db.collection("sessions").insertMany([
    { username: "ana", tokenHash: hashToken(requester), expiresAt: new Date(Date.now() + 60000) },
    { username: "loja", tokenHash: hashToken(supplier), expiresAt: new Date(Date.now() + 60000) },
    { username: "bia", tokenHash: hashToken(buyer), expiresAt: new Date(Date.now() + 60000) }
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
    codigo_fornecedor: "a".repeat(16), AF: "", tipo_documento: "OS", tenderId, departmentId,
    itens: [{ catalogItemId: itemId, descricao: "Item", quantidade: 5, quantidade_entregue: 2, valor_unitario: 3 }],
    novos_comentarios: [] };
  const createdResponse = await request("/api/orders", requester, "POST", data);
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.id, "PED-000001");
  assert.equal(created.status, "pendente");
  assert.equal((await (await request("/api/orders", supplier)).json()).length, 0);
  const release = await request(`/api/orders/${created.id}/status`, buyer, "PATCH", { status: "em aberto", versao: 1, AF: "12" });
  assert.equal(release.status, 200);
  const deadline = await request(`/api/orders/${created.id}/deadline`, supplier, "PATCH", { data_entrega: "2027-01-03", versao: 2 });
  assert.equal(deadline.status, 200);
  const comment = await request(`/api/orders/${created.id}/comments`, supplier, "POST", { texto: "Entregue" });
  assert.equal(comment.status, 201);
  const form = new FormData();
  form.append("numero", "123");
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
    assert.match(stored.comentarios[0].texto, /Pedido liberado/);
    assert.match(stored.comentarios[1].texto, /Prazo de entrega alterado/);
    assert.equal(stored.comentarios[2].texto, "Entregue");
    assert.equal(stored.comentarios[2].autor_tipo, "fornecedor");
    assert.match(stored.comentarios[3].texto, /nota fiscal Nº 123/);
    assert.equal(stored.versao, 5);
    await db.command({ collMod: "invoices", validator: { numero: { $ne: "invalida" } } });
    const invalid = new FormData();
    invalid.append("numero", "invalida");
    invalid.append("file", new Blob(["nota"]), "erro.pdf");
    assert.equal((await request(`/api/orders/${created.id}/invoices`, supplier, "POST", invalid)).status, 500);
    const afterFailure = await secondClient.db(process.env.MONGODB_DB).collection("orders").findOne({ id: created.id });
    assert.equal(afterFailure.versao, 5);
    assert.equal(afterFailure.comentarios.length, 4);
    assert.equal(await db.collection("invoices").countDocuments({ orderId: created.id }), 1);
    const status = await request(`/api/orders/${created.id}/status`, buyer, "PATCH", { status: "concluido", versao: 5 });
    assert.equal(status.status, 200);
    const identified = await status.json();
    assert.deepEqual([identified.id, identified.tipo_documento, identified.AF, identified.identificado, identified.codigo_documento], [created.id, "OS", "12", true, "OS12.2026"]);
    assert.equal(await (await request(`/api/orders/${created.id}/invoices/${invoice.id}`, requester)).text(), "conteúdo da nota");
    const changed = await request(`/api/orders/${created.id}/status`, buyer, "PATCH", { status: "em aberto", versao: 6, AF: "13" });
    assert.equal(changed.status, 200);
    assert.deepEqual((await changed.json()).codigos_documento, ["OS12.2026", "OS13.2026"]);
    const duplicate = await request("/api/orders", requester, "POST", { ...data, AF: "00012" });
    assert.equal(duplicate.status, 409);
    const race = await Promise.all([1, 2].map(() => request("/api/orders", requester, "POST", { ...data, AF: "701" })));
    assert.deepEqual(race.map((response) => response.status).sort(), [201, 409]);
  } finally { await secondClient.close(); }
});

test("cadastro e aprovação persistem no MongoDB", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const buyerToken = "3".repeat(64);
  await db.collection("users").insertOne({ username: "comprador", role: "comprador" });
  await db.collection("sessions").insertOne({ username: "comprador", tokenHash: hashToken(buyerToken), expiresAt: new Date(Date.now() + 60000) });
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, method, body, token) => fetch(base + path, {
    method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  });

  await t.test("limites por licitação e departamento são atômicos e preservados na edição", async (t) => {
    process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
    process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
    const { client, db } = await connectDatabase();
    t.after(async () => { await db.dropDatabase(); await client.close(); });
    const buyer = "4".repeat(64), requester = "5".repeat(64), other = "6".repeat(64);
    const departments = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await db.collection("departments").insertMany(departments.map((id, index) => ({ id, name: `Setor ${index}`, nameKey: `setor ${index}`, revision: 0 })));
    await db.collection("users").insertMany([
      { username: "admin", role: "administrador" },
      { username: "ana", role: "solicitador", departmentIds: [departments[0]] },
      { username: "bia", role: "solicitador", departmentIds: [departments[1]] }
    ]);
    await db.collection("sessions").insertMany([["admin", buyer], ["ana", requester], ["bia", other]].map(([username, token]) => ({
      username, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60000)
    })));
    const server = createApp(db, ["http://localhost:5500"]).listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = (path, token, method = "GET", body) => fetch(base + path, {
      method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    assert.equal((await request("/api/units", requester, "POST", { name: "un" })).status, 403);
    const unit = await (await request("/api/units", buyer, "POST", { name: "un" })).json();
    assert.equal((await request("/api/catalog-items", buyer, "POST", { name: "Produto", unitId: "inválida" })).status, 400);
    const item = await (await request("/api/catalog-items", buyer, "POST", { name: "Produto", unitId: unit.id })).json();
    const tenderData = { name: "Pregão 01", items: [{
      itemId: item.id, total: 50, allocations: departments.map((departmentId, index) => ({ departmentId, limit: [25, 10, 15][index] }))
    }] };
    const invalid = structuredClone(tenderData);
    invalid.items[0].allocations[0].limit = 26;
    assert.equal((await request("/api/tenders", buyer, "POST", invalid)).status, 400);
    const response = await request("/api/tenders", buyer, "POST", tenderData);
    assert.equal(response.status, 201);
    const tender = await response.json();
    assert.equal((await request(`/api/departments/${departments[2]}`, buyer, "DELETE")).status, 409);
    const order = { data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Pedido", fornecedor: "Loja",
      codigo_fornecedor: "a".repeat(16), AF: "", tipo_documento: "AF", tenderId: tender.id, departmentId: departments[0],
      itens: [{ catalogItemId: item.id, descricao: "Produto", quantidade: 16, quantidade_entregue: 0, valor_unitario: 3 }], novos_comentarios: [] };
    assert.equal((await request("/api/orders", requester, "POST", { ...order, departmentId: departments[1] })).status, 403);
    assert.equal((await request("/api/orders", requester, "POST", { ...order, tenderId: "" })).status, 400);
    const race = await Promise.all([1, 2].map(() => request("/api/orders", requester, "POST", order)));
    assert.deepEqual(race.map((entry) => entry.status).sort(), [201, 409]);
    const saved = await race.find((entry) => entry.status === 201).json();
    assert.equal(saved.itens[0].unidade, "un");
    let availability = await (await request(`/api/tenders/${tender.id}/availability?departmentId=${departments[0]}`, requester)).json();
    assert.equal(availability[0].available, 9);
    assert.equal((await request(`/api/tenders/${tender.id}`, buyer, "PUT", { ...tenderData, items: [{ ...tenderData.items[0],
      allocations: [{ departmentId: departments[0], limit: 15 }, ...tenderData.items[0].allocations.slice(1)] }] })).status, 409);
    const second = { ...order, itens: [{ ...order.itens[0], quantidade: 9 }] };
    assert.equal((await request("/api/orders", requester, "POST", second)).status, 201);
    assert.equal((await request("/api/orders", requester, "POST", { ...second, itens: [{ ...second.itens[0], quantidade: 0.001 }] })).status, 409);
    assert.equal((await request(`/api/orders/${saved.id}/status`, buyer, "PATCH", { status: "em aberto", versao: 1, AF: "22" })).status, 200);
    assert.equal((await request(`/api/orders/${saved.id}/status`, buyer, "PATCH", { status: "concluido", versao: 2 })).status, 200);
    availability = await (await request(`/api/tenders/${tender.id}/availability?departmentId=${departments[0]}`, requester)).json();
    assert.equal(availability[0].available, 0);
    const change = { ...order, AF: "22", versao: 3, itens: [{ ...order.itens[0], quantidade: 10 }] };
    assert.equal((await request(`/api/orders/${saved.id}`, buyer, "PUT", { ...change, departmentId: departments[1] })).status, 400);
    assert.equal((await request(`/api/orders/${saved.id}`, buyer, "PUT", change)).status, 200);
    availability = await (await request(`/api/tenders/${tender.id}/availability?departmentId=${departments[0]}`, requester)).json();
    assert.equal(availability[0].available, 6);
    assert.equal((await request("/api/orders", other, "POST", { ...order, departmentId: departments[1],
      itens: [{ ...order.itens[0], quantidade: 10 }] })).status, 201);
  });
  const registration = { username: "nova", displayName: "Nova Empresa", password: "senha longa segura", role: "fornecedor", supplierCode: "a".repeat(16) };
  assert.equal((await request("/api/register", "POST", registration)).status, 201);
  assert.equal((await request("/api/register", "POST", registration)).status, 409);
  assert.equal((await request("/api/login", "POST", { username: registration.username, password: registration.password })).status, 403);
  assert.equal((await request("/api/registrations/nova", "PATCH", { decision: "approved" }, buyerToken)).status, 200);
  assert.equal((await request("/api/registrations/nova", "PATCH", { decision: "rejected" }, buyerToken)).status, 409);
  assert.equal((await request("/api/login", "POST", { username: registration.username, password: registration.password })).status, 200);
  const stored = await db.collection("users").findOne({ username: "nova" });
  assert.equal(stored.accountStatus, "approved");
  assert.equal(stored.reviewedBy, "comprador");
  const department = await (await request("/api/departments", "POST", { name: "Engenharia" }, buyerToken)).json();
  const applicant = { username: "solicitante", displayName: "Pessoa Exemplo", password: "senha longa segura", role: "solicitador", departmentIds: [department.id] };
  const [signup, removal] = await Promise.all([
    request("/api/register", "POST", applicant),
    fetch(`${base}/api/departments/${department.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${buyerToken}` } })
  ]);
  if (signup.status === 201) {
    assert.equal(removal.status, 409);
    assert.ok(await db.collection("departments").findOne({ id: department.id }));
  } else {
    assert.equal(signup.status, 400);
    assert.equal(removal.status, 204);
    assert.equal(await db.collection("users").findOne({ username: applicant.username }), null);
  }
});
