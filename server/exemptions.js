"use strict";

const { reserveRecord } = require("./catalog-links");

const crypto = require("node:crypto");
const multer = require("multer");
const { validateOrder, validateDesdobros, recalculateOrder, documentCode } = require("./order");
const { fail, transaction, reserveDepartments } = require("./departments");
const { eventFields, followKey, participationUpdate } = require("./notifications");
const { saveDraft, closeFormalization } = require("./formalization");
const { assertOrderDeletable } = require("./order-deletion");
const { normalizeFilename, safeFilename, contentDisposition } = require("./filenames");

function mountExemptions(app, db, authenticate, allow, wrap) {
  const orders = db.collection("orders");
  const orderProjection = { _id: 0, notificationFollowers: 0, notificationMuted: 0, notificationFollowStarts: 0, notificationMuteStarts: 0 };
  const documents = db.collection("exemptionDocuments");
  const types = ["termo", "reserva", "demanda"];
  const creatorLabel = (user) => ["comprador", "administrador"].includes(user.role)
    ? "🤖 Sistema" : user.displayName || user.username;
  const upload = multer({ storage: multer.memoryStorage(), limits: {
    fileSize: 5 * 1024 * 1024, files: 3, fields: 1, fieldSize: 256 * 1024
  } }).fields(types.map((name) => ({ name, maxCount: 1 })));
  const counter = async (session) => {
    const result = await db.collection("counters").findOneAndUpdate(
      { _id: "orders" }, { $inc: { value: 1 } }, { upsert: true, returnDocument: "after", session }
    );
    return `PED-${String(result.value).padStart(6, "0")}`;
  };
  const visible = (session) => session.role === "solicitador"
    ? { departmentId: { $in: session.departmentIds } }
    : {};
  const systemComment = (text, session) => ({ tipo: "sistema", autor: "Sistema", texto: text,
    data: new Date().toISOString(), ...eventFields(session) });

  const buildChild = ({ parent, session, id, supplier, documentType, code, number, selected, desdobros, releaseComment }) => ({
    id, data: parent.data, data_entrega: parent.data_entrega, descricao: parent.descricao, titulo: parent.titulo,
    desdobros: [...desdobros],
    departmentId: parent.departmentId, departmentName: parent.departmentName, deliveryLocationId: parent.deliveryLocationId,
    ...(parent.creatorName ? { creatorName: parent.creatorName } : {}),
    fornecedor: supplier.name, codigo_fornecedor: supplier.code, codigo_publico: crypto.randomBytes(16).toString("hex"),
    tipo_documento: documentType, AF: number, identificado: true, codigo_documento: code, codigos_documento: [code],
    ...recalculateOrder(selected), status: "em aberto", versao: 1, dispensaId: parent.id,
    notificationReleaseEventId: releaseComment.notificationId,
    notificationFollowers: [...new Set([...(parent.notificationFollowers || []), session.username])],
    notificationFollowStarts: Object.fromEntries([...new Set([...(parent.notificationFollowers || []), session.username])]
      .filter((username) => username === session.username || !(parent.notificationMuted || []).includes(username))
      .map((username) => [followKey(username), 0])),
    notificationMuted: (parent.notificationMuted || []).filter((username) => username !== session.username),
    notificationMuteStarts: Object.fromEntries((parent.notificationMuted || [])
      .filter((username) => username !== session.username).map((username) => [followKey(username), 0])),
    comentarios: [releaseComment]
  });
  const formalizationDeps = { db, orders, orderProjection, counter, systemComment, buildChild };

  app.post("/api/exemptions", authenticate, allow("solicitador", "comprador"), upload, wrap(async (req, res) => {
    let input;
    try { input = JSON.parse(req.body.order); }
    catch { throw fail(400, "Dados da dispensa inválidos."); }
    const title = typeof input?.titulo === "string" ? input.titulo.trim() : "";
    if (!title || title.length > 180) throw fail(400, "Informe o título da contratação com até 180 caracteres.");
    const files = types.map((type) => {
      const file = req.files?.[type]?.[0];
      if (!file || !/\.pdf$/i.test(file.originalname) || file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
        throw fail(400, "Anexe os três documentos em PDF válido.");
      }
      return { type, filename: safeFilename(file.originalname), data: file.buffer };
    });
    if (!input || typeof input.departmentId !== "string" ||
        (req.session.role === "solicitador" && !req.session.departmentIds.includes(input.departmentId))) {
      throw fail(403, "Selecione um departamento vinculado à sua conta.");
    }
    const combinedDesdobros = input.desdobros ?? [
      ...(Array.isArray(input.desdobrosAF) ? input.desdobrosAF : []),
      ...(Array.isArray(input.desdobrosOS) ? input.desdobrosOS : [])
    ];
    let validated;
    try {
      validated = validateOrder({ ...input, desdobros: combinedDesdobros, fornecedor: "Dispensa", codigo_fornecedor: "0".repeat(16),
        tipo_documento: "", AF: "", novos_comentarios: input.novos_comentarios || [] });
    } catch (error) { throw fail(400, error.message); }
    const created = await transaction(db, async (session) => {
      await reserveDepartments(db, [input.departmentId], session);
      const department = await db.collection("departments").findOne({ id: input.departmentId }, { session });
      const location = await reserveRecord(db, "deliveryLocations", { id: validated.fields.deliveryLocationId }, session);
      if (!department || !location) throw fail(400, "Departamento ou local de entrega não encontrado.");
      const seen = new Set();
      for (let index = 0; index < validated.fields.itens.length; index++) {
        const raw = input.itens[index];
        const item = validated.fields.itens[index];
        if (typeof raw.catalogItemId !== "string" || seen.has(raw.catalogItemId)) throw fail(400, "Selecione itens distintos do catálogo.");
        seen.add(raw.catalogItemId);
        const catalogItem = await reserveRecord(db, "catalogItems", { id: raw.catalogItemId }, session);
        if (!catalogItem) throw fail(400, "Um item do catálogo não está mais disponível.");
        const optionalItemText = (value) => {
          if (value === undefined) return undefined;
          if (typeof value !== "string" || value.trim().length > 80) throw fail(400, "Lote e número do item devem ter até 80 caracteres.");
          return value.trim();
        };
        const lot = optionalItemText(raw.lote);
        const number = optionalItemText(raw.numero);
        if (item.quantidade_entregue !== 0 ||
            Math.abs(item.valor_unitario * 100 - Math.round(item.valor_unitario * 100)) > 1e-6) {
          throw fail(400, "A quantidade entregue deve ser zero e os preços devem ter até duas casas decimais.");
        }
        if (!["material", "servico", "patrimonio"].includes(catalogItem.itemType)) {
          throw fail(400, "Um item do catálogo não possui um tipo válido.");
        }
        Object.assign(item, { catalogItemId: catalogItem.id, itemType: catalogItem.itemType,
          descricao: catalogItem.name, unidade: catalogItem.unit,
          ...(lot === undefined ? {} : { lote: lot }), ...(number === undefined ? {} : { numero: number }) });
      }
      const needsAF = validated.fields.itens.some((item) => item.itemType !== "servico");
      const needsOS = validated.fields.itens.some((item) => item.itemType === "servico");
      const readDesdobros = (value, required) => {
        if (!required && (value === undefined || (Array.isArray(value) && value.length === 0))) return [];
        try { return validateDesdobros(value); }
        catch (error) { throw fail(400, error.message); }
      };
      const hasBothDocumentTypes = needsAF && needsOS;
      const desdobrosAF = readDesdobros(input.desdobrosAF ?? (!hasBothDocumentTypes ? input.desdobros : undefined), needsAF);
      const desdobrosOS = readDesdobros(input.desdobrosOS ?? (!hasBothDocumentTypes ? input.desdobros : undefined), needsOS);
      const record = {
        ...validated.fields, titulo: title, desdobrosAF, desdobrosOS,
        desdobros: [...new Set([...desdobrosAF, ...desdobrosOS])],
        ...recalculateOrder(validated.fields.itens), id: await counter(session),
        origem: "dispensa", departmentId: department.id, departmentName: department.name,
        creatorName: creatorLabel(req.session),
        fornecedor: "", codigo_fornecedor: "", status: "pendente", versao: 1, notificationFollowers: [req.session.username],
        notificationFollowStarts: { [followKey(req.session.username)]: 0 },
        comentarios: validated.comments.map((texto) => ({ texto, autor: req.session.username,
          autor_nome: req.session.displayName, autor_tipo: req.session.role, data: new Date().toISOString(), ...eventFields(req.session) }))
      };
      await orders.insertOne(record, { session });
      for (const file of files) await documents.insertOne({ ...file, orderId: record.id }, { session });
      delete record._id;
      delete record.notificationFollowers;
      delete record.notificationFollowStarts;
      return record;
    });
    res.status(201).json(created);
  }));

  app.get("/api/exemptions/:id/documents", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
    const order = await orders.findOne({ id: req.params.id, origem: "dispensa", ...visible(req.session) });
    if (!order) throw fail(404, "Dispensa não encontrada.");
    const files = await documents.find({ orderId: order.id }, { projection: { data: 0, _id: 0 } }).toArray();
    res.json(files.map(({ type, filename }) => ({ type, filename: normalizeFilename(filename) })));
  }));
  app.delete("/api/exemptions/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { versao } = req.body || {};
    if (!Number.isSafeInteger(versao) || versao < 1) throw fail(400, "Versão inválida.");
    await transaction(db, async (session) => {
      const parent = await orders.findOne({ id: req.params.id, origem: "dispensa", versao }, { session });
      if (!parent) throw fail(409, "Dispensa alterada ou removida. Atualize a página.");
      const children = await orders.find({ dispensaId: parent.id }, { session }).toArray();
      for (const order of [parent, ...children]) await assertOrderDeletable(db, order, session);
      for (const order of [parent, ...children]) {
        const filter = { id: order.id, versao: order.versao, ...(order === parent ? { origem: "dispensa" } : { dispensaId: parent.id }) };
        const result = await orders.deleteOne(filter, { session });
        if (!result.deletedCount) throw fail(409, "Dispensa ou pedido vinculado alterado. Atualize a página.");
        await db.collection("notificationReads").deleteMany({ orderId: order.id }, { session });
      }
      await documents.deleteMany({ orderId: parent.id }, { session });
    });
    res.status(204).end();
  }));
  app.get("/api/exemptions/:id/documents/:type", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
    const order = await orders.findOne({ id: req.params.id, origem: "dispensa", ...visible(req.session) });
    if (!order || !types.includes(req.params.type)) throw fail(404, "Documento não encontrado.");
    const file = await documents.findOne({ orderId: order.id, type: req.params.type });
    if (!file) throw fail(404, "Documento não encontrado.");
    res.set({ "Content-Type": "application/octet-stream", "Content-Disposition": contentDisposition("attachment", normalizeFilename(file.filename)), "X-Content-Type-Options": "nosniff" })
      .send(Buffer.isBuffer(file.data) ? file.data : file.data.value(true));
  }));
  app.patch("/api/exemptions/:id/decision", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { versao, decision } = req.body || {};
    if (!Number.isSafeInteger(versao) || versao < 1 || !["aprovado", "indeferido"].includes(decision)) {
      throw fail(400, "Decisão ou versão inválida.");
    }
    const result = await orders.findOneAndUpdate(
      { id: req.params.id, origem: "dispensa", status: "pendente", versao },
      { $set: { status: decision, reviewedBy: req.session.username, reviewedAt: new Date() }, $inc: { versao: 1 },
        $push: { comentarios: systemComment(`Dispensa ${decision} por ${req.session.displayName}.`, req.session) },
        ...participationUpdate(req.session) },
      { returnDocument: "after", projection: orderProjection }
    );
    if (!result) throw fail(409, "Dispensa já avaliada ou alterada. Atualize a página.");
    res.json(result);
  }));
  app.patch("/api/exemptions/:id/title", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { versao, titulo } = req.body || {};
    const title = typeof titulo === "string" ? titulo.trim() : "";
    if (!Number.isSafeInteger(versao) || versao < 1 || !title || title.length > 180) {
      throw fail(400, "Informe um título válido com até 180 caracteres e a versão atual.");
    }
    const updated = await transaction(db, async (session) => {
      const target = await orders.findOne({ id: req.params.id, versao }, { session });
      if (!target || (target.origem !== "dispensa" && typeof target.dispensaId !== "string")) {
        throw fail(409, "Pedido alterado ou não vinculado a uma dispensa. Atualize a página.");
      }
      const parentId = target.origem === "dispensa" ? target.id : target.dispensaId;
      const parent = await orders.findOne({ id: parentId, origem: "dispensa" }, { session });
      if (!parent) throw fail(409, "Dispensa vinculada não encontrada. Atualize a página.");
      const result = await orders.updateOne({ id: parent.id, versao: parent.versao, origem: "dispensa" }, {
        $set: { titulo: title }, $inc: { versao: 1 },
        $push: { comentarios: systemComment(`Título da contratação atualizado por ${req.session.displayName}.`, req.session) }
      }, { session });
      if (!result.matchedCount) throw fail(409, "Dispensa alterada. Atualize a página.");
      const children = await orders.find({ dispensaId: parent.id }, { session }).toArray();
      for (const child of children) {
        const childUpdate = await orders.updateOne({ id: child.id, versao: child.versao },
          { $set: { titulo: title }, $inc: { versao: 1 } }, { session });
        if (!childUpdate.matchedCount) throw fail(409, "Um pedido vinculado foi alterado. Atualize a página.");
      }
      return orders.findOne({ id: target.id }, { session, projection: orderProjection });
    });
    res.json(updated);
  }));
  app.patch("/api/exemptions/:id/formalization-draft", authenticate, allow("comprador"), wrap((req, res) => saveDraft(req, res, formalizationDeps)));
  app.post("/api/exemptions/:id/formalizations", authenticate, allow("comprador"), wrap(async (req, res) => {
    if (req.body?.encerrar !== undefined && typeof req.body.encerrar !== "boolean") throw fail(400, "Valor inv\u00e1lido para encerrar.");
    if (req.body?.encerrar === true) return closeFormalization(req, res, formalizationDeps);
    const { versao } = req.body || {};
    const legacyContract = !Array.isArray(req.body?.formalizacoes);
    const formalizations = legacyContract ? [req.body || {}] : req.body.formalizacoes.map((entry) =>
      entry && typeof entry === "object" && !Array.isArray(entry) ? { ...entry, AF: entry.numero } : entry);
    if (!Number.isSafeInteger(versao) || versao < 1 || !formalizations.length || formalizations.length > 2) {
      throw fail(400, "Informe uma ou duas formalizações e a versão atual da dispensa.");
    }
    const seen = new Set();
    for (const formalization of formalizations) {
      if (typeof formalization?.supplierId !== "string" || !formalization.supplierId ||
          typeof formalization.AF !== "string" || !/^\d{1,80}$/.test(formalization.AF) ||
          !Array.isArray(formalization.itens) || !formalization.itens.length || formalization.itens.length > 500) {
        throw fail(400, "Informe fornecedor, itens e número da AF/OS para cada documento.");
      }
      for (const item of formalization.itens) {
        if (!Number.isSafeInteger(item?.codigo) || seen.has(item.codigo) || typeof item.preco !== "number" ||
            !Number.isFinite(item.preco) || item.preco < 0 || item.preco > 1e9 ||
            Math.abs(item.preco * 100 - Math.round(item.preco * 100)) > 1e-6) {
          throw fail(400, "Itens ou preços finais inválidos.");
        }
        seen.add(item.codigo);
      }
    }
    let children;
    try {
      children = await transaction(db, async (session) => {
        const parent = await orders.findOne({ id: req.params.id, origem: "dispensa", status: "aprovado", versao }, { session });
        if (!parent) throw fail(409, "Dispensa não aprovada ou alterada. Atualize a página.");
        const documentTypes = new Set();
        const staged = [];
        for (const formalization of formalizations) {
          let documentType = "";
          const selected = [];
          for (const entry of formalization.itens) {
            const item = parent.itens.find((candidate) => candidate.codigo === entry.codigo);
            if (!item || item.formalizacaoId) throw fail(409, "Um item já foi formalizado ou não existe.");
            let itemType = item.itemType;
            if (!["material", "servico", "patrimonio"].includes(itemType) && item.catalogItemId) {
              const catalogItem = await db.collection("catalogItems").findOne({ id: item.catalogItemId }, { session });
              itemType = catalogItem?.itemType;
            }
            if (!["material", "servico", "patrimonio"].includes(itemType)) {
              throw fail(409, "Não foi possível identificar o tipo de um item da dispensa.");
            }
            const itemDocumentType = itemType === "servico" ? "OS" : "AF";
            if (documentType && documentType !== itemDocumentType) {
              throw fail(400, "Separe materiais/patrimônio e serviços em documentos distintos.");
            }
            documentType = itemDocumentType;
            selected.push({ ...item, itemType, valor_unitario: entry.preco });
          }
          if (formalization.tipo_documento && formalization.tipo_documento !== documentType) {
            throw fail(400, "O tipo do documento deve corresponder aos tipos dos itens selecionados.");
          }
          if (documentTypes.has(documentType)) throw fail(400, "Envie no máximo uma AF e uma OS por operação.");
          documentTypes.add(documentType);
          const desdobroField = documentType === "AF" ? "desdobrosAF" : "desdobrosOS";
          let desdobros = parent[desdobroField];
          if (!Array.isArray(desdobros) || !desdobros.length) desdobros = parent.desdobros;
          if (!Array.isArray(desdobros) || !desdobros.length) {
            const requested = formalization.desdobros ?? (legacyContract ? req.body.desdobros : undefined);
            try { desdobros = validateDesdobros(requested); }
            catch (error) { throw fail(400, error.message); }
          } else {
            desdobros = [...desdobros];
          }
          const supplier = await reserveRecord(db, "suppliers", { id: formalization.supplierId }, session);
          if (!supplier) throw fail(400, "Fornecedor não encontrado.");
          staged.push({ formalization, documentType, selected, desdobros, supplier });
        }
        const itemFormalizations = new Map();
        const createdChildren = [];
        for (const entry of staged) {
          const { formalization, documentType, selected, desdobros, supplier } = entry;
          const code = documentCode(documentType, formalization.AF, parent.data);
          const id = await counter(session);
          const releaseComment = systemComment(`AF/OS gerada por ${req.session.displayName}.`, req.session);
          const child = buildChild({ parent, session: req.session, id, supplier, documentType, code, number: formalization.AF,
            selected, desdobros, releaseComment });
          for (const selectedItem of selected) {
            const itemInput = formalization.itens.find((item) => item.codigo === selectedItem.codigo);
            itemFormalizations.set(selectedItem.codigo, {
              formalizacaoId: id,
              formalizacaoIdentificador: `${parent.data.slice(0, 4)}-${documentType}-${formalization.AF.replace(/^0+(?=\d)/, "")}`,
              formalizacaoTipo: documentType, itemType: selectedItem.itemType,
              supplierId: supplier.id, supplierName: supplier.name, finalPrice: itemInput.preco
            });
          }
          await orders.insertOne(child, { session });
          delete child._id;
          delete child.notificationFollowers;
          delete child.notificationMuted;
          delete child.notificationFollowStarts;
          delete child.notificationMuteStarts;
          createdChildren.push(child);
        }
        const updatedItems = parent.itens.map((item) => itemFormalizations.has(item.codigo)
          ? { ...item, ...itemFormalizations.get(item.codigo) } : item);
        const setFields = {
          itens: updatedItems,
          status: updatedItems.every((item) => item.formalizacaoId) ? "formalizado" : "aprovado"
        };
        const allDesdobros = new Set(Array.isArray(parent.desdobros) ? parent.desdobros : []);
        for (const { documentType, desdobros } of staged) {
          const field = documentType === "AF" ? "desdobrosAF" : "desdobrosOS";
          if (!Array.isArray(parent[field]) || !parent[field].length) setFields[field] = desdobros;
          desdobros.forEach((value) => allDesdobros.add(value));
        }
        if (allDesdobros.size) setFields.desdobros = [...allDesdobros];
        const update = await orders.updateOne({ id: parent.id, origem: "dispensa", status: "aprovado", versao },
          { $set: setFields,
            $inc: { versao: 1 }, $push: { comentarios: { $each: staged.map(({ documentType, formalization }) =>
              systemComment(`AF/OS ${documentType} ${formalization.AF} gerada por ${req.session.displayName}.`, req.session)) } },
            ...participationUpdate(req.session) }, { session });
        if (!update.matchedCount) throw fail(409, "Dispensa alterada. Atualize a página.");
        return createdChildren;
      });
    } catch (error) {
      if (error.code === 11000 && error.keyPattern?.codigos_documento) throw fail(409, "Já existe um pedido com esta AF ou OS e ano.");
      throw error;
    }
    res.status(201).json(legacyContract ? children[0] : { children });
  }));
}

module.exports = { mountExemptions };
