"use strict";

const crypto = require("node:crypto");
const { fail, transaction, reserveDepartments } = require("./departments");

const quantity = (value, allowZero = false) => {
  const scaled = value * 1000;
  if (typeof value !== "number" || !Number.isFinite(value) || value > 1e9 ||
      value < (allowZero ? 0 : 0.001) || Math.abs(scaled - Math.round(scaled)) > 1e-6) {
    throw fail(400, "Informe quantidades válidas com até três casas decimais.");
  }
  return Math.round(scaled);
};
const name = (value) => {
  if (typeof value !== "string" || value.trim().length < 2 || value.trim().length > 120) {
    throw fail(400, "Informe um nome com 2 a 120 caracteres.");
  }
  return value.trim().replace(/\s+/g, " ");
};

function catalog(db) {
  const units = db.collection("units");
  const items = db.collection("catalogItems");
  const tenders = db.collection("tenders");
  const orders = db.collection("orders");

  const usage = async (tenderId, session, excludedId) => {
    const records = await orders.find({ tenderId }, { session }).toArray();
    const totals = new Map();
    for (const order of records) {
      if (order.id === excludedId) continue;
      for (const item of order.itens) {
        const key = `${order.departmentId}:${item.catalogItemId}`;
        totals.set(key, (totals.get(key) || 0) + quantity(item.quantidade));
      }
    }
    return totals;
  };
  const lock = async (id, session) => {
    if (typeof id !== "string") throw fail(400, "Selecione uma licitação.");
    const tender = await tenders.findOneAndUpdate({ id }, { $inc: { revision: 1 } }, { session, returnDocument: "after" });
    if (!tender) throw fail(400, "Licitação não encontrada.");
    return tender;
  };
  const validateTender = async (body, session, existingId) => {
    const title = name(body?.name);
    if (!Array.isArray(body?.items) || !body.items.length || body.items.length > 200) {
      throw fail(400, "Informe entre 1 e 200 itens na licitação.");
    }
    const ids = new Set();
    const departments = new Set();
    const entries = [];
    for (const entry of body.items) {
      if (!entry || typeof entry.itemId !== "string" || ids.has(entry.itemId)) throw fail(400, "Itens duplicados ou inválidos.");
      ids.add(entry.itemId);
      const item = await items.findOne({ id: entry.itemId }, { session });
      if (!item) throw fail(400, "Um item selecionado não está cadastrado.");
      const total = quantity(entry.total);
      if (!Array.isArray(entry.allocations) || !entry.allocations.length || entry.allocations.length > 50) {
        throw fail(400, "Informe os limites dos departamentos para cada item.");
      }
      const seen = new Set();
      const allocations = entry.allocations.map((allocation) => {
        if (!allocation || typeof allocation.departmentId !== "string" || seen.has(allocation.departmentId)) {
          throw fail(400, "Departamentos duplicados ou inválidos.");
        }
        seen.add(allocation.departmentId);
        departments.add(allocation.departmentId);
        return { departmentId: allocation.departmentId, limit: quantity(allocation.limit) };
      });
      if (allocations.reduce((sum, allocation) => sum + allocation.limit, 0) > total) {
        throw fail(400, "A soma dos limites dos departamentos não pode ultrapassar o total do item.");
      }
      entries.push({ itemId: item.id, description: item.name, unit: item.unit, total, allocations });
    }
    await reserveDepartments(db, [...departments], session);
    if (existingId) {
      const used = await usage(existingId, session);
      for (const [key, amount] of used) {
        const match = entries.flatMap((entry) => entry.allocations.map((allocation) => ({
          key: `${allocation.departmentId}:${entry.itemId}`, limit: allocation.limit
        }))).find((entry) => entry.key === key);
        if (!match || match.limit < amount) throw fail(409, "Não é possível reduzir ou remover um limite abaixo da quantidade já solicitada.");
      }
    }
    return { name: title, items: entries };
  };
  const publicTender = (tender) => ({
    id: tender.id, name: tender.name,
    items: tender.items.map((entry) => ({
      ...entry, total: entry.total / 1000,
      allocations: entry.allocations.map((allocation) => ({ ...allocation, limit: allocation.limit / 1000 }))
    }))
  });
  const validateOrder = async (fields, raw, user, session, previous) => {
    const tenderId = previous ? previous.tenderId : raw.tenderId;
    const departmentId = previous ? previous.departmentId : raw.departmentId;
    if (previous && (raw.tenderId !== tenderId || raw.departmentId !== departmentId)) {
      throw fail(400, "A licitação e o departamento do pedido não podem ser alterados.");
    }
    if (user.role === "solicitador" && !(user.departmentIds || []).includes(departmentId)) {
      throw fail(403, "O departamento não está vinculado à sua conta.");
    }
    if (typeof departmentId !== "string") throw fail(400, "Selecione um departamento.");
    const tender = await lock(tenderId, session);
    const department = await db.collection("departments").findOne({ id: departmentId }, { session });
    if (!department) throw fail(400, "Departamento não encontrado.");
    const used = await usage(tenderId, session, previous?.id);
    const seen = new Set();
    for (let index = 0; index < fields.itens.length; index++) {
      const itemId = raw.itens[index]?.catalogItemId;
      if (typeof itemId !== "string" || seen.has(itemId)) throw fail(400, "Selecione itens distintos da licitação.");
      seen.add(itemId);
      const entry = tender.items.find((candidate) => candidate.itemId === itemId);
      const allocation = entry?.allocations.find((candidate) => candidate.departmentId === departmentId);
      if (!allocation) throw fail(400, "O item não possui limite para este departamento na licitação.");
      const amount = quantity(fields.itens[index].quantidade);
      if ((used.get(`${departmentId}:${itemId}`) || 0) + amount > allocation.limit) {
        throw fail(409, `A quantidade solicitada para ${entry.description} excede o saldo do departamento.`);
      }
      Object.assign(fields.itens[index], { catalogItemId: itemId, descricao: entry.description, unidade: entry.unit });
    }
    return { tenderId, departmentId, tenderName: tender.name, departmentName: department.name };
  };
  const mount = (app, authenticate, allow, wrap) => {
    app.get("/api/units", authenticate, allow("comprador"), wrap(async (req, res) => {
      res.json(await units.find({}, { projection: { _id: 0 } }).sort({ name: 1 }).toArray());
    }));
    app.post("/api/units", authenticate, allow("comprador"), wrap(async (req, res) => {
      if (typeof req.body?.name !== "string" || !req.body.name.trim() || req.body.name.trim().length > 120) {
        throw fail(400, "Informe uma unidade de medida com até 120 caracteres.");
      }
      const unit = { id: crypto.randomUUID(), name: req.body.name.trim().replace(/\s+/g, " ") };
      await units.insertOne(unit);
      delete unit._id;
      res.status(201).json(unit);
    }));
    app.get("/api/catalog-items", authenticate, allow("comprador"), wrap(async (req, res) => {
      res.json(await items.find({}, { projection: { _id: 0 } }).sort({ name: 1 }).toArray());
    }));
    app.post("/api/catalog-items", authenticate, allow("comprador"), wrap(async (req, res) => {
      const unit = await units.findOne({ id: req.body?.unitId });
      if (!unit) throw fail(400, "Selecione uma unidade de medida cadastrada.");
      const item = { id: crypto.randomUUID(), name: name(req.body?.name), unitId: unit.id, unit: unit.name };
      await items.insertOne(item);
      delete item._id;
      res.status(201).json(item);
    }));
    app.get("/api/tenders", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      const all = await tenders.find({}, { projection: { _id: 0 } }).sort({ name: 1 }).toArray();
      const permitted = req.session.role === "solicitador" ? req.session.departmentIds : null;
      res.json(all.map(publicTender).map((tender) => permitted ? {
        ...tender,
        items: tender.items.map((item) => ({
          ...item, allocations: item.allocations.filter((allocation) => permitted.includes(allocation.departmentId))
        })).filter((item) => item.allocations.length)
      } : tender).filter((tender) => tender.items.length));
    }));
    app.get("/api/tenders/:id/availability", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      const departmentId = req.query.departmentId;
      if (typeof departmentId !== "string") throw fail(400, "Selecione um departamento.");
      if (req.session.role === "solicitador" && !req.session.departmentIds.includes(departmentId)) {
        throw fail(403, "O departamento não está vinculado à sua conta.");
      }
      const tender = await tenders.findOne({ id: req.params.id });
      if (!tender) throw fail(404, "Licitação não encontrada.");
      const used = await usage(tender.id);
      res.json(tender.items.flatMap((entry) => {
        const allocation = entry.allocations.find((candidate) => candidate.departmentId === departmentId);
        return allocation ? [{ itemId: entry.itemId, description: entry.description, unit: entry.unit,
          available: (allocation.limit - (used.get(`${departmentId}:${entry.itemId}`) || 0)) / 1000 }] : [];
      }));
    }));
    app.post("/api/tenders", authenticate, allow("comprador"), wrap(async (req, res) => {
      const tender = await transaction(db, async (session) => {
        const fields = await validateTender(req.body, session);
        const entry = { id: crypto.randomUUID(), ...fields, revision: 0 };
        await tenders.insertOne(entry, { session });
        return entry;
      });
      res.status(201).json(publicTender(tender));
    }));
    app.put("/api/tenders/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      const tender = await transaction(db, async (session) => {
        const existing = await lock(req.params.id, session);
        const fields = await validateTender(req.body, session, existing.id);
        await tenders.updateOne({ id: existing.id }, { $set: fields }, { session });
        return { ...existing, ...fields };
      });
      res.json(publicTender(tender));
    }));
  };
  return { mount, validateOrder };
}

module.exports = { catalog };
