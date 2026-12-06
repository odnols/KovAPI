"use strict";

const { reserveRecord } = require("./catalog-links");

const crypto = require("node:crypto");
const multer = require("multer");
const { validateOrder, validateDesdobros, recalculateOrder, documentCode } = require("./order");
const { fail, transaction, reserveDepartments } = require("./departments");
const { eventFields, followKey, participationUpdate } = require("./notifications");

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

  app.post("/api/exemptions", authenticate, allow("solicitador", "comprador"), upload, wrap(async (req, res) => {
    let input;
    try { input = JSON.parse(req.body.order); }
    catch { throw fail(400, "Dados da dispensa inválidos."); }
    const files = types.map((type) => {
      const file = req.files?.[type]?.[0];
      if (!file || !/\.pdf$/i.test(file.originalname) || file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
        throw fail(400, "Anexe os três documentos em PDF válido.");
      }
      return { type, filename: file.originalname.replace(/[\x00-\x1f\x7f/\\]/g, "_").slice(-120), data: file.buffer };
    });
    if (!input || typeof input.departmentId !== "string" ||
        (req.session.role === "solicitador" && !req.session.departmentIds.includes(input.departmentId))) {
      throw fail(403, "Selecione um departamento vinculado à sua conta.");
    }
    let validated;
    try {
      validated = validateOrder({ ...input, fornecedor: "Dispensa", codigo_fornecedor: "0".repeat(16),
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
        Object.assign(item, { catalogItemId: catalogItem.id, descricao: catalogItem.name, unidade: catalogItem.unit,
          ...(lot === undefined ? {} : { lote: lot }), ...(number === undefined ? {} : { numero: number }) });
      }
      const record = {
        ...validated.fields, ...recalculateOrder(validated.fields.itens), id: await counter(session),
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
    res.json(files.map(({ type, filename }) => ({ type, filename })));
  }));
  app.get("/api/exemptions/:id/documents/:type", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
    const order = await orders.findOne({ id: req.params.id, origem: "dispensa", ...visible(req.session) });
    if (!order || !types.includes(req.params.type)) throw fail(404, "Documento não encontrado.");
    const file = await documents.findOne({ orderId: order.id, type: req.params.type });
    if (!file) throw fail(404, "Documento não encontrado.");
    res.set({ "Content-Type": "application/octet-stream", "Content-Disposition": "attachment", "X-Content-Type-Options": "nosniff" })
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
  app.post("/api/exemptions/:id/formalizations", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { versao, supplierId, itens, tipo_documento, AF } = req.body || {};
    if (!Number.isSafeInteger(versao) || versao < 1 || typeof supplierId !== "string" ||
        !Array.isArray(itens) || !itens.length || itens.length > 500 || !["AF", "OS"].includes(tipo_documento) ||
        typeof AF !== "string" || !/^\d{1,80}$/.test(AF)) throw fail(400, "Informe fornecedor, itens e número da AF/OS.");
    const seen = new Set();
    for (const item of itens) {
      if (!Number.isSafeInteger(item?.codigo) || seen.has(item.codigo) || typeof item.preco !== "number" ||
          !Number.isFinite(item.preco) || item.preco < 0 || item.preco > 1e9 ||
          Math.abs(item.preco * 100 - Math.round(item.preco * 100)) > 1e-6) throw fail(400, "Itens ou preços finais inválidos.");
      seen.add(item.codigo);
    }
    let result;
    try {
      result = await transaction(db, async (session) => {
        const parent = await orders.findOne({ id: req.params.id, origem: "dispensa", status: "aprovado", versao }, { session });
        if (!parent) throw fail(409, "Dispensa não aprovada ou alterada. Atualize a página.");
        const missingDesdobros = parent.desdobros === undefined;
        let desdobros;
        try { desdobros = missingDesdobros ? validateDesdobros(req.body.desdobros) : [...parent.desdobros]; }
        catch (error) { throw fail(400, error.message); }
        const supplier = await reserveRecord(db, "suppliers", { id: supplierId }, session);
        if (!supplier) throw fail(400, "Fornecedor não encontrado.");
        const selected = itens.map((entry) => {
          const item = parent.itens.find((candidate) => candidate.codigo === entry.codigo);
          if (!item || item.formalizacaoId) throw fail(409, "Um item já foi formalizado ou não existe.");
          return { ...item, valor_unitario: entry.preco };
        });
        const code = documentCode(tipo_documento, AF, parent.data);
        const id = await counter(session);
        const releaseComment = systemComment(`AF/OS gerada por ${req.session.displayName}.`, req.session);
        const child = {
          id, data: parent.data, data_entrega: parent.data_entrega, descricao: parent.descricao,
          desdobros: [...desdobros],
          departmentId: parent.departmentId, departmentName: parent.departmentName, deliveryLocationId: parent.deliveryLocationId,
          ...(parent.creatorName ? { creatorName: parent.creatorName } : {}),
          fornecedor: supplier.name, codigo_fornecedor: supplier.code, codigo_publico: crypto.randomBytes(16).toString("hex"),
          tipo_documento, AF, identificado: true, codigo_documento: code, codigos_documento: [code],
          ...recalculateOrder(selected), status: "em aberto", versao: 1, dispensaId: parent.id,
          notificationReleaseEventId: releaseComment.notificationId,
          notificationFollowers: [...new Set([...(parent.notificationFollowers || []), req.session.username])],
          notificationFollowStarts: Object.fromEntries([...new Set([...(parent.notificationFollowers || []), req.session.username])]
            .filter((username) => username === req.session.username || !(parent.notificationMuted || []).includes(username))
            .map((username) => [followKey(username), 0])),
          notificationMuted: (parent.notificationMuted || []).filter((username) => username !== req.session.username),
          notificationMuteStarts: Object.fromEntries((parent.notificationMuted || [])
            .filter((username) => username !== req.session.username).map((username) => [followKey(username), 0])),
          comentarios: [releaseComment]
        };
        const updatedItems = parent.itens.map((item) => seen.has(item.codigo) ? {
          ...item, formalizacaoId: id, formalizacaoIdentificador: `${parent.data.slice(0, 4)}-${tipo_documento}-${AF.replace(/^0+(?=\d)/, "")}`,
          supplierId: supplier.id, supplierName: supplier.name,
          finalPrice: itens.find((entry) => entry.codigo === item.codigo).preco
        } : item);
        const update = await orders.updateOne({ id: parent.id, origem: "dispensa", status: "aprovado", versao },
          { $set: { itens: updatedItems, status: updatedItems.every((item) => item.formalizacaoId) ? "formalizado" : "aprovado",
            ...(missingDesdobros ? { desdobros: [...desdobros] } : {}) },
            $inc: { versao: 1 }, $push: { comentarios: systemComment(`AF/OS ${tipo_documento} ${AF} gerada por ${req.session.displayName}.`, req.session) },
            ...participationUpdate(req.session) }, { session });
        if (!update.matchedCount) throw fail(409, "Dispensa alterada. Atualize a página.");
        await orders.insertOne(child, { session });
        delete child._id;
        delete child.notificationFollowers;
        delete child.notificationMuted;
        delete child.notificationFollowStarts;
        delete child.notificationMuteStarts;
        return child;
      });
    } catch (error) {
      if (error.code === 11000 && error.keyPattern?.codigos_documento) throw fail(409, "Já existe um pedido com esta AF ou OS e ano.");
      throw error;
    }
    res.status(201).json(result);
  }));
}

module.exports = { mountExemptions };
