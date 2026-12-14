"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { MongoClient } = require("mongodb");
const { connectDatabase } = require("../server/db");
const { createApp } = require("../server/app");
const { hashPassword, hashToken } = require("../server/auth");

test("código de fornecedor é único e permanece igual sob geração concorrente", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const buyer = "2".repeat(64);
  await db.collection("users").insertOne({ username: "bia", role: "comprador" });
  await db.collection("sessions").insertOne({ username: "bia", tokenHash: hashToken(buyer), expiresAt: new Date(Date.now() + 60000) });
  await db.collection("suppliers").insertOne({ id: "s1", code: "a".repeat(16) });
  await db.collection("orders").insertOne({ id: "PED-1", identificado: true, codigo_fornecedor: "a".repeat(16) });
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const responses = await Promise.all(Array.from({ length: 10 }, () => fetch(`${base}/api/orders/PED-1/supplier-share-code`, {
    method: "POST", headers: { Authorization: `Bearer ${buyer}` }
  })));
  assert.ok(responses.every((response) => response.status === 200));
  const codes = await Promise.all(responses.map(async (response) => (await response.json()).code));
  assert.match(codes[0], /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])[A-Za-z0-9]{10}$/);
  assert.ok(codes.every((code) => code === codes[0]));
  await assert.rejects(db.collection("suppliers").insertOne({ id: "s2", code: "b".repeat(16), shareCode: codes[0] }),
    (error) => error.code === 11000);
  const old = "f".repeat(64);
  await db.collection("suppliers").updateOne({ id: "s1" }, { $set: { shareCode: old } });
  const migrated = await Promise.all(Array.from({ length: 10 }, () => fetch(`${base}/api/orders/PED-1/supplier-share-code`, {
    method: "POST", headers: { Authorization: `Bearer ${buyer}` }
  })));
  assert.ok(migrated.every((response) => response.status === 200));
  const newCodes = await Promise.all(migrated.map(async (response) => (await response.json()).code));
  assert.match(newCodes[0], /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])[A-Za-z0-9]{10}$/);
  assert.ok(newCodes.every((code) => code === newCodes[0]));
  assert.equal(await db.collection("suppliers").countDocuments({ shareCode: old }), 0);
});

test("PDF da AF persiste no MongoDB e não aceita anexos concorrentes", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const buyer = "2".repeat(64);
  await db.collection("users").insertOne({ username: "bia", role: "comprador" });
  await db.collection("sessions").insertOne({ username: "bia", tokenHash: hashToken(buyer), expiresAt: new Date(Date.now() + 60000) });
  await db.collection("orders").insertOne({ id: "PED-1", identificado: true, tipo_documento: "AF", AF: "1",
    versao: 1, status: "em aberto", comentarios: [] });
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/orders/PED-1/issued-document`;
  const headers = { Authorization: `Bearer ${buyer}` };
  const upload = () => {
    const form = new FormData();
    form.append("file", new Blob(["%PDF-1.4\nconteúdo"]), "af.pdf");
    return fetch(url, { method: "POST", headers, body: form });
  };
  const responses = await Promise.all([upload(), upload()]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  assert.equal(await db.collection("issuedDocuments").countDocuments({ _id: "PED-1" }), 1);
  assert.match(await (await fetch(`${url}/file`, { headers })).text(), /^%PDF-/);
  assert.equal((await fetch(url, { method: "DELETE", headers })).status, 204);
  assert.equal(await db.collection("issuedDocuments").countDocuments({ _id: "PED-1" }), 0);
});

test("exclusão concorrente de fornecedor não deixa pregão sem vínculo", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const buyer = "2".repeat(64), supplierId = crypto.randomUUID(), itemId = crypto.randomUUID();
  await db.collection("users").insertOne({ username: "bia", role: "comprador" });
  await db.collection("sessions").insertOne({ username: "bia", tokenHash: hashToken(buyer), expiresAt: new Date(Date.now() + 60000) });
  await db.collection("suppliers").insertOne({ id: supplierId, name: "Loja", code: "a".repeat(16) });
  await db.collection("catalogItems").insertOne({ id: itemId, name: "Papel", unit: "un" });
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${buyer}`, "Content-Type": "application/json" };
  const tender = { name: "Pregão", expiresOn: "2099-12-31", items: [{
    itemId, lot: 1, number: 1, winnerMode: "item", supplierId, price: 3, brand: "Marca", total: 10, allocations: []
  }] };
  const [created, deleted] = await Promise.all([
    fetch(`${base}/api/tenders`, { method: "POST", headers, body: JSON.stringify(tender) }),
    fetch(`${base}/api/suppliers/${supplierId}`, { method: "DELETE", headers })
  ]);
  assert.ok((created.status === 201 && deleted.status === 409) || (created.status === 400 && deleted.status === 204));
  assert.equal(await db.collection("tenders").countDocuments({ "items.supplierId": supplierId }), created.status === 201 ? 1 : 0);
  assert.equal(await db.collection("suppliers").countDocuments({ id: supplierId }), deleted.status === 204 ? 0 : 1);
});

test("vínculo e exclusão concorrentes de natureza não deixam item órfão", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const buyer = "2".repeat(64);
  const natureId = crypto.randomUUID();
  await db.collection("users").insertOne({ username: "bia", role: "comprador" });
  await db.collection("sessions").insertOne({ username: "bia", tokenHash: hashToken(buyer), expiresAt: new Date(Date.now() + 60000) });
  await db.collection("units").insertOne({ id: "unit", name: "Unidade" });
  await db.collection("itemNatures").insertOne({ id: natureId, name: "Consumo", revision: 0 });
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${buyer}`, "Content-Type": "application/json" };
  const [created, deleted] = await Promise.all([
    fetch(`${base}/api/catalog-items`, { method: "POST", headers, body: JSON.stringify({ name: "Papel", abbreviation: "PAP", unitId: "unit", natureId, itemType: "material" }) }),
    fetch(`${base}/api/item-natures/${natureId}`, { method: "DELETE", headers })
  ]);
  assert.ok((created.status === 201 && deleted.status === 409) || (created.status === 400 && deleted.status === 204));
  assert.equal(await db.collection("catalogItems").countDocuments({ natureId }), created.status === 201 ? 1 : 0);
  assert.equal(await db.collection("itemNatures").countDocuments({ id: natureId }), deleted.status === 204 ? 0 : 1);
});

test("vínculo e exclusão concorrentes de endereço padrão não deixam departamento órfão", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const buyer = "2".repeat(64), locationId = crypto.randomUUID();
  await db.collection("users").insertOne({ username: "bia", role: "comprador" });
  await db.collection("sessions").insertOne({ username: "bia", tokenHash: hashToken(buyer), expiresAt: new Date(Date.now() + 60000) });
  await db.collection("deliveryLocations").insertOne({ id: locationId, name: "Local" });
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${buyer}`, "Content-Type": "application/json" };
  const [created, deleted] = await Promise.all([
    fetch(`${base}/api/departments`, { method: "POST", headers, body: JSON.stringify({ name: "Setor", color: "#7a7a7a", defaultDeliveryLocationId: locationId }) }),
    fetch(`${base}/api/delivery-locations/${locationId}`, { method: "DELETE", headers })
  ]);
  assert.ok((created.status === 201 && deleted.status === 409) || (created.status === 400 && deleted.status === 204));
  assert.equal(await db.collection("departments").countDocuments({ defaultDeliveryLocationId: locationId }), created.status === 201 ? 1 : 0);
  assert.equal(await db.collection("deliveryLocations").countDocuments({ id: locationId }), deleted.status === 204 ? 0 : 1);
});

test("importações concorrentes não criam pregões duplicados", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const buyer = "2".repeat(64);
  await db.collection("users").insertOne({ username: "bia", role: "comprador" });
  await db.collection("sessions").insertOne({ username: "bia", tokenHash: hashToken(buyer), expiresAt: new Date(Date.now() + 60000) });
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/imports`;
  const body = { type: "pregoes", name: "Pregão", number: "01/2026", expiresOn: "2099-12-31",
    batches: [[{ lot: 1, number: 1, description: "Papel", unit: "un", quantity: 1, price: null }]] };
  const send = () => fetch(url, { method: "POST", headers: { Authorization: `Bearer ${buyer}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const responses = await Promise.all([send(), send()]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  assert.equal(await db.collection("tenders").countDocuments({ name: "Pregão" }), 1);
});

test("aprovação de redefinição e troca de senha são atômicas no MongoDB", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const requester = "1".repeat(64), buyer = "2".repeat(64);
  await db.collection("users").insertMany([
    { username: "ana", role: "solicitador", email: "ana@example.test", emailKey: "ana@example.test",
      accountStatus: "approved", passwordHash: await hashPassword("SenhaAntiga1!") },
    { username: "bia", role: "comprador", accountStatus: "approved" }
  ]);
  await db.collection("sessions").insertMany([["ana", requester], ["bia", buyer]].map(([username, token]) => ({
    username, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60000)
  })));
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (path, method, body, token) => fetch(base + path, {
    method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  });
  const requested = await (await send("/api/password-reset/request", "POST", { email: "ana@example.test" })).json();
  assert.match(requested.code, /^[A-HJ-NP-Z2-9]{12}$/);
  const approvals = await Promise.all([1, 2].map(() => send(
    `/api/password-reset/requests/${requested.ticketId}`, "PATCH",
    { decision: "approved", confirmationCode: requested.code }, buyer
  )));
  assert.deepEqual(approvals.map((response) => response.status).sort(), [200, 404]);
  assert.equal(await db.collection("sessions").countDocuments({ username: "ana" }), 0);
  const login = await (await send("/api/login", "POST", { username: "ana", password: requested.code })).json();
  assert.equal(login.mustChangePassword, true);
  const changes = await Promise.all([1, 2].map(() => send(
    "/api/account/password", "POST", { password: "NovaSenha2!" }, login.token
  )));
  assert.deepEqual(changes.map((response) => response.status).sort(), [200, 409]);
  assert.equal((await db.collection("users").findOne({ username: "ana" })).mustChangePassword, undefined);
});

test("dispensa persiste PDFs e impede formalização concorrente duplicada", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const requester = "1".repeat(64), buyer = "2".repeat(64);
  const departmentId = crypto.randomUUID(), locationId = crypto.randomUUID(), itemId = crypto.randomUUID(), supplierId = crypto.randomUUID();
  await db.collection("users").insertMany([
    { username: "ana", role: "solicitador", departmentIds: [departmentId] },
    { username: "bia", role: "comprador" }
  ]);
  await db.collection("sessions").insertMany([["ana", requester], ["bia", buyer]].map(([username, token]) => ({
    username, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60000)
  })));
  await db.collection("departments").insertOne({ id: departmentId, name: "Setor", nameKey: "setor" });
  await db.collection("deliveryLocations").insertOne({ id: locationId, name: "Local" });
  await db.collection("catalogItems").insertOne({ id: itemId, name: "Papel", unit: "un" });
  await db.collection("suppliers").insertOne({ id: supplierId, name: "Loja", code: "a".repeat(16) });
  const server = createApp(db, ["http://localhost:5500"]).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, token, method = "GET", body) => fetch(base + path, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}) },
    body: body && !(body instanceof FormData) ? JSON.stringify(body) : body
  });
  const data = new FormData();
  data.append("order", JSON.stringify({ data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Dispensa",
    departmentId, deliveryLocationId: locationId, novos_comentarios: [], desdobros: [12, 34],
    itens: [{ catalogItemId: itemId, descricao: "Papel", quantidade: 2, quantidade_entregue: 0, valor_unitario: 3 }] }));
  for (const type of ["termo", "reserva", "demanda"]) data.append(type, new Blob(["%PDF-1.4 teste"]), `${type}.pdf`);
  const createdResponse = await request("/api/exemptions", requester, "POST", data);
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(await db.collection("exemptionDocuments").countDocuments({ orderId: created.id }), 3);
  await db.collection("orders").updateOne({ id: created.id }, { $unset: { desdobros: "" } });
  assert.equal((await request(`/api/exemptions/${created.id}/decision`, buyer, "PATCH", { versao: 1, decision: "aprovado" })).status, 200);
  const form = { versao: 2, supplierId, tipo_documento: "AF", AF: "100", itens: [{ codigo: 1, preco: 4 }], desdobros: [12, 34] };
  const race = await Promise.all([1, 2].map(() => request(`/api/exemptions/${created.id}/formalizations`, buyer, "POST", form)));
  assert.deepEqual(race.map((response) => response.status).sort(), [201, 409]);
  assert.equal(await db.collection("orders").countDocuments({ dispensaId: created.id }), 1);
  assert.deepEqual((await db.collection("orders").findOne({ dispensaId: created.id })).desdobros, [12, 34]);
  const parent = await db.collection("orders").findOne({ id: created.id });
  assert.equal(parent.status, "formalizado");
  assert.deepEqual(parent.desdobros, [12, 34]);
});

test("persistência real de pedido, prazo, mensagens e nota fiscal", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const requester = "1".repeat(64), supplier = "2".repeat(64), buyer = "3".repeat(64), otherRequester = "4".repeat(64);
  const departmentId = crypto.randomUUID(), otherDepartmentId = crypto.randomUUID(), itemId = crypto.randomUUID(), tenderId = crypto.randomUUID(), locationId = crypto.randomUUID();
  await db.collection("deliveryLocations").insertOne({ id: locationId, name: "Local" });
  await db.collection("suppliers").insertOne({ id: crypto.randomUUID(), name: "Loja", code: "a".repeat(16) });
  await db.collection("departments").insertOne({ id: departmentId, name: "Setor", nameKey: "setor", revision: 0 });
  await db.collection("users").insertMany([
    { username: "ana", role: "solicitador", departmentIds: [departmentId] },
    { username: "outro", role: "solicitador", departmentIds: [otherDepartmentId] },
    { username: "loja", role: "fornecedor", supplierCode: "a".repeat(16) },
    { username: "bia", role: "comprador" }
  ]);
  await db.collection("tenders").insertOne({ id: tenderId, name: "Pregão", expiresOn: "2099-12-31", limitsByDepartment: true, revision: 0, items: [
    { id: itemId, itemId, description: "Item", unit: "un", total: 1000000000, supplierId: "supplier", supplierCode: "a".repeat(16), supplierName: "Loja", price: 3,
      lot: 1, number: 1, winnerMode: "item", allocations: [{ departmentId, limit: 1000000000 }] }
  ] });
  await db.collection("sessions").insertMany([
    { username: "ana", tokenHash: hashToken(requester), expiresAt: new Date(Date.now() + 60000) },
    { username: "outro", tokenHash: hashToken(otherRequester), expiresAt: new Date(Date.now() + 60000) },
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
    codigo_fornecedor: "a".repeat(16), AF: "", tipo_documento: "OS", tenderId, departmentId, deliveryLocationId: locationId, desdobros: [1],
    itens: [{ catalogItemId: itemId, descricao: "Item", quantidade: 5, quantidade_entregue: 2, valor_unitario: 3 }],
    novos_comentarios: [] };
  const createdResponse = await request("/api/orders", requester, "POST", data);
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.id, "PED-000001");
  assert.deepEqual(created.desdobros, [1]);
  assert.deepEqual((await db.collection("orders").findOne({ id: created.id })).desdobros, [1]);
  assert.equal(created.status, "pendente");
  assert.equal((await (await request("/api/orders", supplier)).json()).length, 0);
  assert.equal((await (await request("/api/orders", otherRequester)).json()).length, 0);
  assert.equal((await request(`/api/orders/${created.id}/comments`, otherRequester, "POST", { texto: "teste" })).status, 404);
  assert.equal((await request(`/api/orders/${created.id}/invoices`, otherRequester)).status, 404);
  const release = await request(`/api/orders/${created.id}/status`, buyer, "PATCH", { status: "em aberto", versao: 1, AF: "12" });
  assert.equal(release.status, 200);
  assert.equal((await (await request("/api/orders", otherRequester)).json()).length, 1);
  const deadline = await request(`/api/orders/${created.id}/deadline`, supplier, "PATCH", { data_entrega: "2027-01-03", versao: 2 });
  assert.equal(deadline.status, 200);
  const comment = await request(`/api/orders/${created.id}/comments`, supplier, "POST", { texto: "Entregue" });
  assert.equal(comment.status, 201);
  const notifications = await (await request("/api/notifications", requester)).json();
  assert.equal(notifications.unread, 3);
  const event = notifications.events.find((entry) => entry.text === "Entregue");
  assert.ok(event);
  const reads = await Promise.all([1, 2].map(() => request(`/api/orders/${created.id}/notifications/${event.id}/read`, requester, "POST")));
  assert.deepEqual(reads.map((response) => response.status), [204, 204]);
  assert.equal(await db.collection("notificationReads").countDocuments({ username: "ana", eventId: event.id }), 1);
  assert.equal((await request(`/api/orders/${created.id}/follow`, requester, "PUT", { following: false })).status, 200);
  assert.equal((await (await request("/api/notifications", requester)).json()).unread, 0);
  assert.equal((await request(`/api/orders/${created.id}/follow`, requester, "PUT", { following: true })).status, 200);
  assert.equal((await (await request("/api/notifications", requester)).json()).unread, 0);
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
    const deliveryRace = await Promise.all([3, 4].map((amount) =>
      request(`/api/orders/${created.id}/delivery`, supplier, "PATCH", { versao: 7, itens: [{ codigo: 1, quantidade_entregue: amount }] })));
    assert.deepEqual(deliveryRace.map((response) => response.status).sort(), [200, 409]);
    const finalOrder = await db.collection("orders").findOne({ id: created.id });
    assert.equal(finalOrder.versao, 8);
    assert.equal(finalOrder.comentarios.at(-1).categoria, "fornecedor");
    const remaining = 5 - finalOrder.itens[0].quantidade_entregue;
    await db.collection("tenders").updateOne({ id: tenderId }, { $set: { "items.0.allocations.0.limit": 10000 } });
    const cancelResponse = await request(`/api/orders/${created.id}/cancellations`, supplier, "POST", { versao: 8, codigo: 1, tipo: "total" });
    assert.equal(cancelResponse.status, 201);
    const cancel = (await cancelResponse.json()).cancelamentos[0];
    const competing = { ...data, AF: "", itens: [{ ...data.itens[0], quantidade: remaining, quantidade_entregue: 0 }] };
    const [approval, newOrder] = await Promise.all([
      request(`/api/orders/${created.id}/cancellations/${cancel.id}`, buyer, "PATCH", { versao: 9, decision: "aprovado", releaseBalance: true }),
      request("/api/orders", requester, "POST", competing)
    ]);
    assert.equal(approval.status, 200);
    assert.ok([201, 409].includes(newOrder.status));
    const available = await (await request(`/api/tenders/${tenderId}/availability?departmentId=${departmentId}`, requester)).json();
    assert.equal(available[0].available, newOrder.status === 201 ? 0 : remaining);
  } finally { await secondClient.close(); }
});

test("cadastro e aprovação persistem no MongoDB", { skip: !process.env.TEST_MONGODB_URI }, async (t) => {
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DB = `kova_test_${crypto.randomUUID().replace(/-/g, "")}`;
  const { client, db } = await connectDatabase();
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const buyerToken = "3".repeat(64);
  await db.collection("users").insertOne({ username: "comprador", role: "comprador" });
  await db.collection("suppliers").insertOne({ id: crypto.randomUUID(), name: "Loja", code: "a".repeat(16) });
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
    const supplierId = crypto.randomUUID();
    const locationId = crypto.randomUUID();
    await db.collection("deliveryLocations").insertOne({ id: locationId, name: "Local" });
    await db.collection("suppliers").insertOne({ id: supplierId, name: "Loja", code: "a".repeat(16) });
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
    const unit = await (await request("/api/units", buyer, "POST", { name: "un", abbreviation: "un" })).json();
    assert.equal((await request("/api/catalog-items", buyer, "POST", { name: "Produto", unitId: "inválida" })).status, 400);
    const item = await (await request("/api/catalog-items", buyer, "POST", { name: "Produto", abbreviation: "Produto", unitId: unit.id, itemType: "material" })).json();
    const tenderData = { name: "Pregão 01", expiresOn: "2099-12-31", limitsByDepartment: true, items: [{
      itemId: item.id, lot: 1, number: 1, winnerMode: "item", supplierId, price: 3, brand: "Marca A",
      total: 50, allocations: departments.map((departmentId, index) => ({ departmentId, limit: [25, 10, 15][index] }))
    }] };
    const invalid = structuredClone(tenderData);
    invalid.items[0].allocations[0].limit = 26;
    assert.equal((await request("/api/tenders", buyer, "POST", invalid)).status, 400);
    const response = await request("/api/tenders", buyer, "POST", tenderData);
    assert.equal(response.status, 201);
    const tender = await response.json();
    tenderData.items[0].id = tender.items[0].id;
    assert.equal((await request(`/api/departments/${departments[2]}`, buyer, "DELETE")).status, 409);
    const order = { data: "2026-12-03", data_entrega: "2026-12-14", descricao: "Pedido", fornecedor: "Loja",
      codigo_fornecedor: "a".repeat(16), AF: "", tipo_documento: "AF", tenderId: tender.id, departmentId: departments[0], deliveryLocationId: locationId, desdobros: [1],
      itens: [{ tenderItemId: tender.items[0].id, descricao: "Produto", quantidade: 16, quantidade_entregue: 0, valor_unitario: 3 }], novos_comentarios: [] };
    assert.equal((await request("/api/orders", requester, "POST", { ...order, departmentId: departments[1] })).status, 403);
    assert.equal((await request("/api/orders", requester, "POST", { ...order, tenderId: "" })).status, 400);
    const raceTenderResponse = await request("/api/tenders", buyer, "POST", { ...tenderData, name: "Pregão concorrente" });
    const raceTender = await raceTenderResponse.json();
    const raceOrder = { ...order, tenderId: raceTender.id, itens: [{ ...order.itens[0], tenderItemId: raceTender.items[0].id }] };
    const [deleteResponse, orderResponse] = await Promise.all([
      request(`/api/tenders/${raceTender.id}`, buyer, "DELETE"),
      request("/api/orders", requester, "POST", raceOrder)
    ]);
    assert.ok((deleteResponse.status === 204 && orderResponse.status !== 201) ||
      (deleteResponse.status === 409 && orderResponse.status === 201));
    assert.equal(await db.collection("orders").countDocuments({ tenderId: raceTender.id }), orderResponse.status === 201 ? 1 : 0);
    assert.equal(await db.collection("tenders").countDocuments({ id: raceTender.id }), deleteResponse.status === 204 ? 0 : 1);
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
    assert.equal((await request("/api/orders", requester, "POST", { ...second, itens: [{ ...second.itens[0], quantidade: 1 }] })).status, 409);
    assert.equal((await request(`/api/orders/${saved.id}/status`, buyer, "PATCH", { status: "em aberto", versao: 1, AF: "22" })).status, 200);
    assert.equal((await request(`/api/orders/${saved.id}/status`, buyer, "PATCH", { status: "concluido", versao: 2 })).status, 200);
    availability = await (await request(`/api/tenders/${tender.id}/availability?departmentId=${departments[0]}`, requester)).json();
    assert.equal(availability[0].available, 0);
    const change = { ...order, AF: "22", versao: 3, itens: [{ ...order.itens[0], quantidade: 10 }] };
    assert.equal((await request(`/api/orders/${saved.id}`, buyer, "PUT", { ...change, departmentId: departments[1] })).status, 400);
    assert.equal((await request(`/api/orders/${saved.id}`, buyer, "PUT", change)).status, 200);
    availability = await (await request(`/api/tenders/${tender.id}/availability?departmentId=${departments[0]}`, requester)).json();
    assert.equal(availability[0].available, 6);
    assert.equal((await request(`/api/orders/${saved.id}/status`, buyer, "PATCH", { status: "em aberto", versao: 4 })).status, 200);
    assert.equal((await request(`/api/orders/${saved.id}/status`, buyer, "PATCH", { status: "indeferido", versao: 5 })).status, 200);
    availability = await (await request(`/api/tenders/${tender.id}/availability?departmentId=${departments[0]}`, requester)).json();
    assert.equal(availability[0].available, 16);
    assert.equal((await request(`/api/orders/${saved.id}/status`, buyer, "PATCH", { status: "em aberto", versao: 6 })).status, 200);
    availability = await (await request(`/api/tenders/${tender.id}/availability?departmentId=${departments[0]}`, requester)).json();
    assert.equal(availability[0].available, 6);
    assert.equal((await request("/api/orders", other, "POST", { ...order, departmentId: departments[1],
      itens: [{ ...order.itens[0], quantidade: 10 }] })).status, 201);
    const generalResponse = await request("/api/tenders", buyer, "POST", {
      name: "Saldo geral concorrente", expiresOn: "2099-12-31",
      items: [{ ...tenderData.items[0], id: undefined, total: 20, allocations: [] }]
    });
    assert.equal(generalResponse.status, 201);
    const general = await generalResponse.json();
    const generalOrder = { ...order, tenderId: general.id,
      itens: [{ ...order.itens[0], tenderItemId: general.items[0].id, quantidade: 12 }] };
    const sharedRace = await Promise.all([
      request("/api/orders", requester, "POST", generalOrder),
      request("/api/orders", other, "POST", { ...generalOrder, departmentId: departments[1] })
    ]);
    assert.deepEqual(sharedRace.map((entry) => entry.status).sort(), [201, 409]);
    for (const [department, user] of [[departments[0], requester], [departments[1], other]]) {
      const balance = await (await request(`/api/tenders/${general.id}/availability?departmentId=${department}`, user)).json();
      assert.equal(balance[0].available, 8);
    }
  });
  const registration = { username: "nova", email: "nova@example.test", displayName: "Nova Empresa", password: "SenhaSegura1!", role: "fornecedor", supplierCode: "a".repeat(16),
    supplierContact: { cep: "12345-678", number: "10", address: "Rua A", complement: "Sala 2", phone: "123", email: "empresa@example.test" } };
  assert.equal((await request("/api/register", "POST", registration)).status, 201);
  assert.equal((await db.collection("suppliers").findOne({ code: registration.supplierCode })).address, undefined);
  assert.equal((await request("/api/register", "POST", registration)).status, 409);
  assert.equal((await request("/api/login", "POST", { username: registration.username, password: registration.password })).status, 403);
  assert.equal((await request("/api/registrations/nova", "PATCH", { decision: "approved" }, buyerToken)).status, 200);
  assert.equal((await request("/api/registrations/nova", "PATCH", { decision: "rejected" }, buyerToken)).status, 409);
  assert.equal((await request("/api/login", "POST", { username: registration.username, password: registration.password })).status, 200);
  const stored = await db.collection("users").findOne({ username: "nova" });
  assert.equal(stored.accountStatus, "approved");
  assert.equal(stored.reviewedBy, "comprador");
  assert.equal((await db.collection("suppliers").findOne({ code: registration.supplierCode })).complement, "Sala 2");
  const blocked = { ...registration, username: "bloqueada", email: "bloqueada@example.test", supplierContact: { ...registration.supplierContact, email: "bloqueado@example.test" } };
  assert.equal((await request("/api/register", "POST", blocked)).status, 201);
  await db.command({ collMod: "suppliers", validator: { email: { $ne: "bloqueado@example.test" } } });
  assert.equal((await request("/api/registrations/bloqueada", "PATCH", { decision: "approved" }, buyerToken)).status, 500);
  assert.equal((await db.collection("users").findOne({ username: "bloqueada" })).accountStatus, "pending");
  assert.equal((await db.collection("suppliers").findOne({ code: registration.supplierCode })).email, "empresa@example.test");
  const department = await (await request("/api/departments", "POST", { name: "Engenharia" }, buyerToken)).json();
  const applicant = { username: "solicitante", email: "solicitante@example.test", displayName: "Pessoa Exemplo", password: "SenhaSegura1!", role: "solicitador", departmentIds: [department.id] };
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
