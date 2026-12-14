"use strict";

const crypto = require("node:crypto");
const { fail, transaction, reserveDepartments, validateDepartmentIds } = require("./departments");
const { expirationDate, isExpirationDate, today } = require("./tender-date");
const { reserveRecord, ensureDeletable } = require("./catalog-links");

const storedQuantity = (value, allowZero = false) => {
  const scaled = value * 1000;
  if (typeof value !== "number" || !Number.isFinite(value) || value > 1e9 ||
      value < (allowZero ? 0 : 0.001) || Math.abs(scaled - Math.round(scaled)) > 1e-6) {
    throw fail(400, "Informe quantidades válidas com até três casas decimais.");
  }
  return Math.round(scaled);
};
const quantity = (value, allowZero = false) => {
  if (!Number.isSafeInteger(value) || value > 1e9 || value < (allowZero ? 0 : 1)) {
    throw fail(400, "Informe quantidades inteiras válidas.");
  }
  return value * 1000;
};
const name = (value, max = 120) => {
  if (typeof value !== "string" || value.trim().length < 2 || value.trim().length > max) {
    throw fail(400, `Informe um nome com 2 a ${max} caracteres.`);
  }
  return value.trim().replace(/\s+/g, " ");
};
const abbreviation = (value) => {
  if (typeof value !== "string" || value.trim().length < 1 || value.trim().length > 20) {
    throw fail(400, "Informe uma abreviação com até 20 caracteres.");
  }
  return value.trim().replace(/\s+/g, " ");
};
const itemType = (value) => {
  if (!["material", "servico", "patrimonio"].includes(value)) {
    throw fail(400, "Selecione material, serviço ou patrimônio para o item.");
  }
  return value;
};
const description = (value, max = 300, preserveWhitespace = false) => {
  if (typeof value !== "string" || value.trim().length > max) {
    throw fail(400, `Informe uma descrição com até ${max} caracteres.`);
  }
  const trimmed = value.trim();
  return preserveWhitespace ? trimmed : trimmed.replace(/\s+/g, " ");
};
const natureEmoji = (value) => {
  if (typeof value !== "string") throw fail(400, "Informe um emoji válido para a natureza.");
  const emoji = value.trim();
  if (!emoji) return "";
  const segments = [...new Intl.Segmenter("pt-BR", { granularity: "grapheme" }).segment(emoji)];
  if (emoji.length > 32 || segments.length !== 1 ||
      !(/\p{Extended_Pictographic}/u.test(emoji) || /^\p{Regional_Indicator}{2}$/u.test(emoji) || /^[#*0-9]\uFE0F?\u20E3$/u.test(emoji))) {
    throw fail(400, "Informe apenas um emoji válido para a natureza.");
  }
  return emoji;
};

function catalog(db) {
  const units = db.collection("units");
  const natures = db.collection("itemNatures");
  const items = db.collection("catalogItems");
  const tenders = db.collection("tenders");
  const orders = db.collection("orders");
  const deliveryLocations = db.collection("deliveryLocations");

  const usage = async (tenderId, session, excludedId) => {
    const records = await orders.find({ tenderId }, { session }).toArray();
    const byDepartment = new Map();
    const byItem = new Map();
    for (const order of records) {
      if (order.id === excludedId) continue;
      for (const item of order.itens) {
        const itemId = item.tenderItemId || item.catalogItemId;
        const key = `${order.departmentId}:${itemId}`;
        const returned = item.quantidade_devolvida === undefined ? 0 : storedQuantity(item.quantidade_devolvida, true);
        const amount = ["indeferido", "cancelado"].includes(order.status)
          ? (item.quantidade_entregue === undefined ? 0 : storedQuantity(item.quantidade_entregue, true)) +
            (item.quantidade_cancelada === undefined ? 0 : storedQuantity(item.quantidade_cancelada, true)) - returned
          : storedQuantity(item.quantidade) - returned;
        if (amount < 0) throw fail(409, "O saldo de um pedido precisa ser regularizado.");
        if (amount) {
          byDepartment.set(key, (byDepartment.get(key) || 0) + amount);
          byItem.set(itemId, (byItem.get(itemId) || 0) + amount);
        }
      }
    }
    return { byDepartment, byItem };
  };
  const lock = async (id, session) => {
    if (typeof id !== "string") throw fail(400, "Selecione uma licitação.");
    const tender = await tenders.findOneAndUpdate({ id }, { $inc: { revision: 1 } }, { session, returnDocument: "after" });
    if (!tender) throw fail(400, "Licitação não encontrada.");
    return tender;
  };
  const validateTender = async (body, session, existingId) => {
    const title = name(body?.name);
    const expiresOn = expirationDate(body?.expiresOn);
    let number;
    if (body?.number !== undefined) {
      if (typeof body.number !== "string" ||
          (body.number.trim() && !/^\d{1,20}\/\d{4}$/.test(body.number.trim()))) {
        throw fail(400, "Informe o número do pregão no formato número/ano.");
      }
      number = body.number.trim();
    }
    if (!Array.isArray(body?.items) || !body.items.length || body.items.length > 1000) {
      throw fail(400, "Informe entre 1 e 1000 itens na licitação.");
    }
    const ids = new Set();
    const itemNumbers = new Set();
    const lots = new Map();
    const departments = new Set();
    const entries = [];
    const existing = existingId ? await tenders.findOne({ id: existingId }, { session }) : null;
    const rawDepartmentIds = body?.departmentIds === undefined ? existing?.departmentIds || [] : body.departmentIds;
    const departmentIds = Array.isArray(rawDepartmentIds) && rawDepartmentIds.length === 0
      ? [] : validateDepartmentIds(rawDepartmentIds);
    departmentIds.forEach((id) => departments.add(id));
    if (body?.limitsByDepartment !== undefined && typeof body.limitsByDepartment !== "boolean") {
      throw fail(400, "Informe uma modalidade válida de limites por departamento.");
    }
    const limitsByDepartment = body?.limitsByDepartment === true;
    for (const entry of body.items) {
      if (!entry || typeof entry.itemId !== "string") throw fail(400, "Item inválido.");
      const id = entry.id || crypto.randomUUID();
      if (typeof id !== "string" || ids.has(id)) throw fail(400, "Itens duplicados ou inválidos.");
      ids.add(id);
      const old = existing?.items.find((candidate) => (candidate.id || candidate.itemId) === id);
      if (old && old.itemId !== entry.itemId) throw fail(400, "Não é possível alterar o produto de um item existente.");
      if (!Number.isSafeInteger(entry.lot) || entry.lot < 1 || !Number.isSafeInteger(entry.number) || entry.number < 1) {
        throw fail(400, "Informe números inteiros positivos para lote e item.");
      }
      const numberKey = `${entry.lot}:${entry.number}`;
      if (itemNumbers.has(numberKey)) throw fail(400, "Há itens com o mesmo número no lote.");
      itemNumbers.add(numberKey);
      if (!["lot", "item"].includes(entry.winnerMode)) throw fail(400, "Selecione o tipo de vencedor.");
      const supplierId = entry.supplierId === undefined ? "" : entry.supplierId;
      if (typeof supplierId !== "string") throw fail(400, "Selecione o fornecedor vencedor ou deixe o item deserto.");
      const supplier = supplierId ? await reserveRecord(db, "suppliers", { id: supplierId }, session) : null;
      if (supplierId && !supplier) throw fail(400, "Fornecedor vencedor não encontrado.");
      if ((supplier || entry.price != null) && (typeof entry.price !== "number" || !Number.isFinite(entry.price) || entry.price < 0 ||
          entry.price > 1e9 || Math.abs(entry.price * 100 - Math.round(entry.price * 100)) > 1e-6)) {
        throw fail(400, "Informe um preço unitário válido com até duas casas decimais.");
      }
      const rawBrand = entry.brand === undefined && !supplier ? "" : entry.brand;
      if (typeof rawBrand !== "string" || (supplier && !rawBrand.trim()) || rawBrand.trim().length > 120) {
        throw fail(400, "Informe a marca com até 120 caracteres.");
      }
      const brand = rawBrand.trim().replace(/\s+/g, " ");
      const lotWinner = lots.get(entry.lot);
      if (supplier && lotWinner && (lotWinner.mode !== entry.winnerMode ||
          (entry.winnerMode === "lot" && lotWinner.supplierId !== entry.supplierId))) {
        throw fail(400, "O lote deve ter um único vencedor ou vencedores por item, sem misturar modalidades.");
      }
      if (supplier) lots.set(entry.lot, { mode: entry.winnerMode, supplierId: entry.supplierId });
      const item = await reserveRecord(db, "catalogItems", { id: entry.itemId }, session);
      if (!item) throw fail(400, "Um item selecionado não está cadastrado.");
      const total = quantity(entry.total);
      const rawAllocations = entry.allocations === undefined && !limitsByDepartment ? [] : entry.allocations;
      if (!Array.isArray(rawAllocations) || (limitsByDepartment && !rawAllocations.length && supplier && !existing?.incompleta) || rawAllocations.length > 50) {
        throw fail(400, "Informe os limites dos departamentos para cada item.");
      }
      const seen = new Set();
      const allocations = limitsByDepartment ? rawAllocations.map((allocation) => {
        if (!allocation || typeof allocation.departmentId !== "string" || seen.has(allocation.departmentId)) {
          throw fail(400, "Departamentos duplicados ou inválidos.");
        }
        seen.add(allocation.departmentId);
        departments.add(allocation.departmentId);
        return { departmentId: allocation.departmentId, limit: quantity(allocation.limit) };
      }) : old?.allocations || [];
      if (limitsByDepartment && allocations.reduce((sum, allocation) => sum + allocation.limit, 0) > total) {
        throw fail(400, "A soma dos limites dos departamentos não pode ultrapassar o total do item.");
      }
      entries.push({ id, itemId: item.id, description: item.name, unit: item.unit, total, allocations,
        lot: entry.lot, number: entry.number, winnerMode: entry.winnerMode,
        ...(supplier ? { supplierId: supplier.id, supplierCode: supplier.code, supplierName: supplier.name } : {}),
        ...(entry.price != null ? { price: entry.price } : {}), brand });
    }
    await reserveDepartments(db, [...departments], session);
    if (existingId) {
      const desertIds = new Set(entries.filter((entry) => !entry.supplierId).map((entry) => entry.id));
      if (desertIds.size) {
        const linkedOrders = await orders.find({ tenderId: existingId }, { session }).toArray();
        if (linkedOrders.some((order) => order.itens.some((item) => desertIds.has(item.tenderItemId || item.catalogItemId)))) {
          throw fail(409, "Não é possível deixar deserto um item já utilizado em pedidos.");
        }
      }
      const used = await usage(existingId, session);
      for (const [id, amount] of used.byItem) {
        const entry = entries.find((candidate) => candidate.id === id);
        if (!entry || entry.total < amount) throw fail(409, "Não é possível reduzir ou remover um item abaixo da quantidade já solicitada.");
      }
      if (limitsByDepartment) {
        for (const [key, amount] of used.byDepartment) {
          const match = entries.flatMap((entry) => entry.allocations.map((allocation) => ({
            key: `${allocation.departmentId}:${entry.id}`, limit: allocation.limit
          }))).find((entry) => entry.key === key);
          if (!match || match.limit < amount) throw fail(409, "Não é possível reduzir ou remover um limite abaixo da quantidade já solicitada.");
        }
      }
    }
    const linkedSupplierIds = new Set(entries.filter((entry) => entry.supplierId).map((entry) => entry.supplierId));
    const previousAtas = new Map((Array.isArray(existing?.atas) ? existing.atas : [])
      .filter((ata) => ata && typeof ata.supplierId === "string" && typeof ata.expiresOn === "string")
      .map((ata) => [ata.supplierId, ata.expiresOn]));
    let atas;
    if (body?.atas === undefined) {
      atas = [...linkedSupplierIds].map((supplierId) => ({
        supplierId, expiresOn: previousAtas.get(supplierId) || ""
      }));
    } else {
      if (!Array.isArray(body.atas) || body.atas.length !== linkedSupplierIds.size) {
        throw fail(400, "Informe uma data de ATA para cada empresa vencedora.");
      }
      const seenSuppliers = new Set();
      atas = body.atas.map((ata) => {
        if (!ata || typeof ata.supplierId !== "string" || !linkedSupplierIds.has(ata.supplierId) ||
            seenSuppliers.has(ata.supplierId) || typeof ata.expiresOn !== "string") {
          throw fail(400, "As empresas e datas das ATAs são inválidas.");
        }
        seenSuppliers.add(ata.supplierId);
        return { supplierId: ata.supplierId, expiresOn: ata.expiresOn === "" ? "" : expirationDate(ata.expiresOn) };
      });
    }
    return { name: title, ...(number !== undefined ? { number } : {}), expiresOn, items: entries, limitsByDepartment, departmentIds,
      atas,
      incompleta: limitsByDepartment && entries.some((entry) => entry.supplierId && !entry.allocations.length) };
  };
  const isIncomplete = (tender) => tender.limitsByDepartment === true && tender.incompleta;
  const isFailed = (tender, date = today()) => isExpirationDate(tender.expiresOn) && tender.expiresOn <= date &&
    tender.items.length > 0 && tender.items.every((item) => !item.supplierId);
  const canCreateOrders = (tender) => isExpirationDate(tender.expiresOn) && tender.expiresOn > today() && !isIncomplete(tender);
  const allowedDepartments = (tender) => Array.isArray(tender.departmentIds) && tender.departmentIds.length
    ? tender.departmentIds : null;
  const departmentHasTenderAccess = (tender, departmentId) => {
    const allowed = allowedDepartments(tender);
    return !allowed || allowed.includes(departmentId);
  };
  const matchingTenderDepartments = (tender, departmentIds) => {
    const allowed = allowedDepartments(tender);
    return allowed ? departmentIds.filter((id) => allowed.includes(id)) : departmentIds;
  };
  const publicTender = (tender) => ({
    id: tender.id, name: tender.name, ...(tender.number ? { number: tender.number } : {}),
    ...(tender.expiresOn ? { expiresOn: tender.expiresOn } : {}),
    limitsByDepartment: tender.limitsByDepartment === true,
    departmentIds: tender.departmentIds || [],
    atas: tender.atas || [],
    canCreateOrders: canCreateOrders(tender),
    ...(isIncomplete(tender) ? { incompleta: true } : {}),
    items: tender.items.map((entry) => ({
      ...entry, total: entry.total / 1000,
      allocations: entry.allocations.map((allocation) => ({ ...allocation, limit: allocation.limit / 1000 }))
    }))
  });
  const validateOrder = async (fields, raw, user, session, previous,
    reserve = !previous || !["indeferido", "cancelado"].includes(previous.status)) => {
    const tenderId = previous ? previous.tenderId : raw.tenderId;
    const canChangeDepartment = previous?.identificado && ["AF", "OS"].includes(previous.tipo_documento);
    const departmentId = previous && !canChangeDepartment ? previous.departmentId : raw.departmentId;
    if (previous && (raw.tenderId !== tenderId || (!canChangeDepartment && raw.departmentId !== departmentId))) {
      throw fail(400, "A licitação e o departamento do pedido não podem ser alterados.");
    }
    if (user.role === "solicitador" && !(user.departmentIds || []).includes(departmentId)) {
      throw fail(403, "O departamento não está vinculado à sua conta.");
    }
    if (typeof departmentId !== "string") throw fail(400, "Selecione um departamento.");
    if (fields.deliveryLocationId) {
      const location = await reserveRecord(db, "deliveryLocations", { id: fields.deliveryLocationId }, session);
      if (!location && (!previous || fields.deliveryLocationId !== previous.deliveryLocationId)) throw fail(400, "Local de entrega não encontrado.");
    }
    const tender = await lock(tenderId, session);
    if (!previous && (!isExpirationDate(tender.expiresOn) || tender.expiresOn <= today())) {
      throw fail(409, isExpirationDate(tender.expiresOn) ? "A licitação está expirada." : "A licitação não possui data de expiração válida.");
    }
    if (isIncomplete(tender)) throw fail(409, "Distribua os limites de todos os itens antes de usar este pregão.");
    if ((!previous || departmentId !== previous.departmentId) && !departmentHasTenderAccess(tender, departmentId)) {
      throw fail(403, "Este departamento não possui acesso ao pregão.");
    }
    await reserveDepartments(db, [departmentId], session);
    const department = await db.collection("departments").findOne({ id: departmentId }, { session });
    if (!department) throw fail(400, "Departamento não encontrado.");
    const used = await usage(tenderId, session, previous?.id);
    const seen = new Set();
    for (let index = 0; index < fields.itens.length; index++) {
      const itemId = raw.itens[index]?.tenderItemId || raw.itens[index]?.catalogItemId;
      if (typeof itemId !== "string" || seen.has(itemId)) throw fail(400, "Selecione itens distintos da licitação.");
      seen.add(itemId);
      const entry = tender.items.find((candidate) => (candidate.id || candidate.itemId) === itemId);
      const allocation = entry?.allocations.find((candidate) => candidate.departmentId === departmentId);
      if (!entry || (tender.limitsByDepartment === true && !allocation)) throw fail(400, "O item não possui limite para este departamento na licitação.");
      if (!entry.supplierId || typeof entry.price !== "number") throw fail(400, "Regularize o vencedor e o preço da licitação antes de usar este item.");
      if (fields.codigo_fornecedor !== entry.supplierCode) throw fail(400, "O fornecedor do pedido deve ser o vencedor de todos os itens.");
      if (fields.itens[index].valor_unitario !== entry.price) throw fail(400, "O preço do pedido deve ser igual ao preço da licitação.");
      fields.fornecedor = entry.supplierName;
      const old = previous?.itens.find((candidate) => (candidate.tenderItemId || candidate.catalogItemId) === itemId);
      const returned = old?.quantidade_devolvida === undefined ? 0 : storedQuantity(old.quantidade_devolvida, true);
      const amount = quantity(fields.itens[index].quantidade) - returned;
      if (amount < 0) throw fail(400, "A quantidade não pode ser menor que o saldo já devolvido.");
      const limited = tender.limitsByDepartment === true;
      const consumed = limited ? used.byDepartment.get(`${departmentId}:${itemId}`) || 0 : used.byItem.get(itemId) || 0;
      const transferredClosedOrder = previous && !reserve && departmentId !== previous.departmentId;
      const reservedAmount = transferredClosedOrder
        ? quantity(fields.itens[index].quantidade_entregue, true) +
          (old?.quantidade_cancelada === undefined ? 0 : storedQuantity(old.quantidade_cancelada, true)) - returned : amount;
      if (reservedAmount < 0) throw fail(409, "O saldo de um pedido precisa ser regularizado.");
      if ((reserve || transferredClosedOrder) && consumed + reservedAmount > (limited ? allocation.limit : entry.total)) {
        throw fail(409, `A quantidade solicitada para ${entry.description} excede ${limited ? "o saldo do departamento" : "o saldo geral da licitação"}.`);
      }
      Object.assign(fields.itens[index], { tenderItemId: itemId, catalogItemId: entry.itemId, descricao: entry.description, unidade: entry.unit });
      if (old?.itemType) fields.itens[index].itemType = old.itemType;
      const lot = Number.isSafeInteger(old?.lot) && old.lot > 0 ? old.lot : entry.lot;
      const number = Number.isSafeInteger(old?.number) && old.number > 0 ? old.number : entry.number;
      if (Number.isSafeInteger(lot) && lot > 0 && Number.isSafeInteger(number) && number > 0) {
        Object.assign(fields.itens[index], { lot, number });
      }
    }
    return { tenderId, departmentId, tenderName: tender.name, departmentName: department.name };
  };
  const mount = (app, authenticate, allow, wrap) => {
    app.get("/api/item-natures", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      res.json(await natures.find({}, { projection: { _id: 0 } }).sort({ name: 1 }).toArray());
    }));
    app.post("/api/item-natures", authenticate, allow("comprador"), wrap(async (req, res) => {
      const nature = { id: crypto.randomUUID(), name: name(req.body?.name), emoji: natureEmoji(req.body?.emoji === undefined ? "" : req.body.emoji), revision: 0 };
      await natures.insertOne(nature);
      delete nature._id;
      res.status(201).json(nature);
    }));
    app.patch("/api/item-natures/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      const fields = { name: name(req.body?.name) };
      if (req.body?.emoji !== undefined) fields.emoji = natureEmoji(req.body.emoji);
      const nature = await natures.findOneAndUpdate({ id: req.params.id }, { $set: fields }, { returnDocument: "after" });
      if (!nature) throw fail(404, "Natureza não encontrada.");
      delete nature._id;
      res.json(nature);
    }));
    app.delete("/api/item-natures/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      await transaction(db, async (session) => {
        const nature = await natures.findOneAndUpdate({ id: req.params.id }, { $inc: { revision: 1 } }, { session, returnDocument: "after" });
        if (!nature) throw fail(404, "Natureza não encontrada.");
        await ensureDeletable(db, "natures", nature.id, session);
        await natures.deleteOne({ id: req.params.id }, { session });
      });
      res.status(204).end();
    }));
    app.get("/api/units", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      res.json(await units.find({}, { projection: { _id: 0 } }).sort({ _id: -1 }).toArray());
    }));
    app.post("/api/units", authenticate, allow("comprador"), wrap(async (req, res) => {
      if (typeof req.body?.name !== "string" || !req.body.name.trim() || req.body.name.trim().length > 120) {
        throw fail(400, "Informe uma unidade de medida com até 120 caracteres.");
      }
      const abbr = abbreviation(req.body?.abbreviation || "");
      const unit = { id: crypto.randomUUID(), name: req.body.name.trim().replace(/\s+/g, " "), abbreviation: abbr, description: description(req.body?.description || "") };
      await units.insertOne(unit);
      delete unit._id;
      res.status(201).json(unit);
    }));
    app.patch("/api/units/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      if (typeof req.body?.name !== "string" || !req.body.name.trim() || req.body.name.trim().length > 120) {
        throw fail(400, "Informe uma unidade de medida com até 120 caracteres.");
      }
      const abbr = abbreviation(req.body?.abbreviation || "");
      const fields = { name: req.body.name.trim().replace(/\s+/g, " "), abbreviation: abbr, description: description(req.body?.description || "") };
      const unit = await units.findOneAndUpdate({ id: req.params.id }, { $set: fields }, { returnDocument: "after" });
      if (!unit) throw fail(404, "Unidade não encontrada.");
      delete unit._id;
      res.json(unit);
    }));
    app.delete("/api/units/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      await transaction(db, async (session) => {
        const unit = await reserveRecord(db, "units", { id: req.params.id }, session);
        if (!unit) throw fail(404, "Unidade não encontrada.");
        await ensureDeletable(db, "units", unit.id, session);
        await units.deleteOne({ id: unit.id }, { session });
      });
      res.status(204).end();
    }));
    app.get("/api/catalog-items", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      res.json(await items.find({}, { projection: { _id: 0 } }).sort({ _id: -1 }).toArray());
    }));
    app.post("/api/catalog-items", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      const unit = await units.findOne({ id: req.body?.unitId });
      if (!unit) throw fail(400, "Selecione uma unidade de medida cadastrada.");
      const abbr = abbreviation(req.body?.abbreviation || "");
      const desc = description(req.body?.description || "", 2000, true);
      const natureId = req.body?.natureId === undefined ? "" : req.body.natureId;
      if (typeof natureId !== "string") throw fail(400, "Selecione uma natureza válida.");
      const item = { id: crypto.randomUUID(), name: name(req.body?.name, 100), abbreviation: abbr, description: desc, unitId: unit.id, unit: unit.name, natureId, itemType: itemType(req.body?.itemType) };
      await transaction(db, async (session) => {
        if (!await reserveRecord(db, "units", { id: unit.id }, session)) throw fail(400, "Unidade não encontrada.");
        if (natureId) {
          const result = await natures.updateOne({ id: natureId }, { $inc: { revision: 1 } }, { session });
          if (!result.matchedCount) throw fail(400, "Natureza não encontrada.");
        }
        await items.insertOne(item, { session });
      });
      delete item._id;
      res.status(201).json(item);
    }));
    app.patch("/api/catalog-items/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      const updateFields = {};
      const hasStructuralChanges = req.body?.name !== undefined || req.body?.abbreviation !== undefined ||
        req.body?.description !== undefined || req.body?.unitId !== undefined;
      
      if (req.body?.name !== undefined) updateFields.name = name(req.body.name, 100);
      if (req.body?.abbreviation !== undefined) {
        const abbr = abbreviation(req.body.abbreviation || "");
        updateFields.abbreviation = abbr;
      }
      if (req.body?.description !== undefined) {
        const desc = description(req.body.description || "", 2000, true);
        updateFields.description = desc;
      }
      if (req.body?.itemType !== undefined) {
        updateFields.itemType = itemType(req.body.itemType);
      } else if (hasStructuralChanges) {
        throw fail(400, "Informe o tipo de item (material, serviço ou patrimônio).");
      }
      if (req.body?.natureId !== undefined) {
        if (req.body.natureId !== "" && req.body.natureId !== null && typeof req.body.natureId !== "string") throw fail(400, "Selecione uma natureza válida.");
        updateFields.natureId = req.body.natureId;
      }
      if (req.body?.unitId !== undefined) {
        const unit = await units.findOne({ id: req.body.unitId });
        if (!unit) throw fail(400, "Selecione uma unidade de medida cadastrada.");
        updateFields.unitId = unit.id;
        updateFields.unit = unit.name;
      }
      
      if (Object.keys(updateFields).length === 0) throw fail(400, "Nenhum campo para atualizar.");
      
      const item = await transaction(db, async (session) => {
        if (req.body?.unitId !== undefined) {
          if (!await reserveRecord(db, "units", { id: req.body.unitId }, session)) throw fail(400, "Unidade não encontrada.");
        }
        if (req.body?.natureId !== undefined && req.body.natureId !== "" && req.body.natureId !== null) {
          const result = await natures.updateOne({ id: req.body.natureId }, { $inc: { revision: 1 } }, { session });
          if (!result.matchedCount) throw fail(400, "Natureza não encontrada.");
        }
        return items.findOneAndUpdate({ id: req.params.id }, { $set: updateFields }, { session, returnDocument: "after" });
      });
      if (!item) throw fail(404, "Item não encontrado.");
      delete item._id;
      res.json(item);
    }));
    app.delete("/api/catalog-items/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      await transaction(db, async (session) => {
        const item = await reserveRecord(db, "catalogItems", { id: req.params.id }, session);
        if (!item) throw fail(404, "Item não encontrado.");
        await ensureDeletable(db, "items", item.id, session);
        await items.deleteOne({ id: item.id }, { session });
      });
      res.status(204).end();
    }));
    app.get("/api/tenders/summary", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      const all = await tenders.find({}, { projection: { _id: 0 } }).sort({ name: 1 }).toArray();
      const requester = req.session.role === "solicitador";
      const currentDate = today();
      const visible = all.filter((tender) => !requester ||
        matchingTenderDepartments(tender, req.session.departmentIds || []).length);
      res.json({ today: currentDate, tenders: visible.map((tender) => {
        const permittedDepartments = requester
          ? matchingTenderDepartments(tender, req.session.departmentIds || []) : [];
        return {
        id: tender.id, name: tender.name, ...(tender.number ? { number: tender.number } : {}),
        ...(tender.expiresOn ? { expiresOn: tender.expiresOn } : {}), ...(isIncomplete(tender) ? { incompleta: true } : {}),
        fracassado: isFailed(tender, currentDate),
        canCreateOrders: canCreateOrders(tender) && tender.items.some((item) => item.supplierId &&
          (tender.limitsByDepartment === true
            ? item.allocations.some((allocation) => !requester || permittedDepartments.includes(allocation.departmentId))
            : !requester || permittedDepartments.length > 0))
        };
      }) });
    }));
    app.get("/api/tenders", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      const all = await tenders.find({}, { projection: { _id: 0 } }).sort({ _id: -1 }).toArray();
      const permitted = req.session.role === "solicitador" ? req.session.departmentIds : null;
      const visible = all.filter((tender) => !permitted ||
        (matchingTenderDepartments(tender, permitted).length > 0 && !isIncomplete(tender)));
      const orderTenders = new Set(visible.length
        ? (await orders.find({ tenderId: { $in: visible.map((tender) => tender.id) } }, { projection: { tenderId: 1 } }).toArray())
          .map((order) => order.tenderId)
        : []);
      res.json(visible.map((tender) => {
        const result = publicTender(tender);
        result.hasOrders = orderTenders.has(tender.id);
        if (req.session.role === "solicitador") delete result.atas;
        if (!permitted) return result;
        const departments = matchingTenderDepartments(tender, permitted);
        return {
          ...result,
          departmentIds: allowedDepartments(tender) ? departments : [],
          items: result.items.map((item) => ({
            ...item, allocations: item.allocations.filter((allocation) => departments.includes(allocation.departmentId))
          })).filter((item) => tender.limitsByDepartment ? item.allocations.length : departments.length && item.supplierId)
        };
      }).filter((tender) => tender.items.length));
    }));
    app.get("/api/tenders/:id/items", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      const tender = await tenders.findOne({ id: req.params.id });
      if (!tender) throw fail(404, "Licitação não encontrada.");
      if (req.session.role === "solicitador" &&
          !matchingTenderDepartments(tender, req.session.departmentIds || []).length) {
        throw fail(403, "Seu departamento não possui acesso ao pregão.");
      }
      const products = await items.find({ id: { $in: tender.items.map((entry) => entry.itemId) } },
        { projection: { _id: 0, id: 1, description: 1 } }).toArray();
      const descriptions = new Map(products.map((item) => [item.id, item.description]));
      res.json({ name: tender.name, ...(tender.number ? { number: tender.number } : {}),
        items: tender.items.map((entry) => ({
          description: entry.description, fullDescription: descriptions.get(entry.itemId) || entry.description,
          unit: entry.unit, lot: entry.lot, number: entry.number,
          total: entry.total / 1000, supplierId: entry.supplierId || "", supplierName: entry.supplierName || "",
          price: entry.price ?? null
        }))
      });
    }));
    app.get("/api/tenders/:id/availability", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      const departmentId = req.query.departmentId;
      if (typeof departmentId !== "string") throw fail(400, "Selecione um departamento.");
      if (req.session.role === "solicitador" && !req.session.departmentIds.includes(departmentId)) {
        throw fail(403, "O departamento não está vinculado à sua conta.");
      }
      const tender = await tenders.findOne({ id: req.params.id });
      if (!tender) throw fail(404, "Licitação não encontrada.");
      if (req.session.role === "solicitador" && !departmentHasTenderAccess(tender, departmentId)) {
        throw fail(403, "Este departamento não possui acesso ao pregão.");
      }
      if (isIncomplete(tender)) throw fail(409, "Distribua os limites de todos os itens antes de usar este pregão.");
      const used = await usage(tender.id);
      const permittedEntries = tender.items.filter((entry) =>
        entry.supplierId && (tender.limitsByDepartment !== true || entry.allocations.some((allocation) => allocation.departmentId === departmentId)));
      const products = await items.find({ id: { $in: permittedEntries.map((entry) => entry.itemId) } },
        { projection: { _id: 0, id: 1, description: 1, itemType: 1 } }).toArray();
      const productsById = new Map(products.map((item) => [item.id, item]));
      res.json(tender.items.flatMap((entry) => {
        const allocation = entry.allocations.find((candidate) => candidate.departmentId === departmentId);
        const itemId = entry.id || entry.itemId;
        const limited = tender.limitsByDepartment === true;
        return entry.supplierId && (!limited || allocation) ? [{ id: itemId, itemId: entry.itemId, description: entry.description,
          fullDescription: productsById.get(entry.itemId)?.description || "", itemType: productsById.get(entry.itemId)?.itemType || "", unit: entry.unit,
          lot: entry.lot, number: entry.number, supplierId: entry.supplierId, supplierName: entry.supplierName,
          supplierCode: entry.supplierCode, price: entry.price, ...(entry.brand ? { brand: entry.brand } : {}),
          available: ((limited ? allocation.limit : entry.total) -
            (limited ? used.byDepartment.get(`${departmentId}:${itemId}`) || 0 : used.byItem.get(itemId) || 0)) / 1000 }] : [];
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
    app.delete("/api/tenders/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      await transaction(db, async (session) => {
        const tender = await lock(req.params.id, session);
        await ensureDeletable(db, "tenders", tender.id, session);
        await tenders.deleteOne({ id: tender.id }, { session });
      });
      res.status(204).end();
    }));
    app.get("/api/delivery-locations", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
      res.json(await deliveryLocations.find({}, { projection: { _id: 0 } }).sort({ _id: -1 }).toArray());
    }));
    app.post("/api/delivery-locations", authenticate, allow("comprador"), wrap(async (req, res) => {
      const address = name(req.body?.name);
      const desc = description(req.body?.description || "");
      const location = { id: crypto.randomUUID(), name: address, description: desc };
      await deliveryLocations.insertOne(location);
      delete location._id;
      res.status(201).json(location);
    }));
    app.patch("/api/delivery-locations/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      const address = name(req.body?.name);
      const desc = description(req.body?.description || "");
      const fields = { name: address, description: desc };
      const location = await deliveryLocations.findOneAndUpdate({ id: req.params.id }, { $set: fields }, { returnDocument: "after" });
      if (!location) throw fail(404, "Local de entrega não encontrado.");
      delete location._id;
      res.json(location);
    }));
    app.delete("/api/delivery-locations/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
      await transaction(db, async (session) => {
        const location = await reserveRecord(db, "deliveryLocations", { id: req.params.id }, session);
        if (!location) throw fail(404, "Local de entrega não encontrado.");
        await ensureDeletable(db, "locations", location.id, session);
        await deliveryLocations.deleteOne({ id: location.id }, { session });
      });
      res.status(204).end();
    }));
  };
  return { mount, validateOrder, lock };
}

module.exports = { catalog };
