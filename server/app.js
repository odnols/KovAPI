"use strict";

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const multer = require("multer");
const { ObjectId } = require("mongodb");
const crypto = require("node:crypto");
const { hashPassword, verifyPassword, hashToken } = require("./auth");
const { validateOrder, documentCode } = require("./order");
const { fail, transaction, validateDepartmentIds, reserveDepartments } = require("./departments");
const { catalog } = require("./catalog");

function createApp(db, origins, trustProxy = 0) {
  const app = express();
  app.disable("x-powered-by");
  if (trustProxy) app.set("trust proxy", trustProxy);
  app.use(helmet());
  app.use(cors({ origin: origins }));
  app.use(express.json({ limit: "256kb" }));
  app.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
  const orders = db.collection("orders");
  const users = db.collection("users");
  const sessions = db.collection("sessions");
  const departments = db.collection("departments");

  app.get("/api/departments", wrap(async (req, res) => {
    const items = await departments.find({}, { projection: { _id: 0, id: 1, name: 1, color: 1 } }).sort({ name: 1 }).toArray();
    res.json(items.map(({ id, name, color }) => ({ id, name, color: color || "" })));
  }));
  app.post("/api/register", rateLimit({
    windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
    message: { error: "Muitas tentativas. Tente novamente mais tarde." }
  }), wrap(async (req, res) => {
    const { username, password, role, displayName, supplierCode, departmentIds } = req.body || {};
    if (typeof username !== "string" || !/^[a-z0-9._-]{3,50}$/.test(username.trim().toLowerCase())) {
      return res.status(400).json({ error: "Informe um usuário de 3 a 50 caracteres: letras, números, ponto, traço ou sublinhado." });
    }
    if (typeof password !== "string" || password.length < 12 || password.length > 128) {
      return res.status(400).json({ error: "A senha deve ter entre 12 e 128 caracteres." });
    }
    if (typeof displayName !== "string" || displayName.trim().length < 2 || displayName.trim().length > 120) {
      return res.status(400).json({ error: "Informe o nome ou razão social com 2 a 120 caracteres." });
    }
    if (!["solicitador", "fornecedor"].includes(role)) {
      return res.status(400).json({ error: "Selecione o perfil de solicitador ou fornecedor." });
    }
    if (role === "fornecedor" ? typeof supplierCode !== "string" || !/^[a-f0-9]{16}$/i.test(supplierCode) : Boolean(supplierCode)) {
      return res.status(400).json({ error: "Informe o código de 16 caracteres apenas para fornecedores." });
    }
    if (role === "fornecedor" && departmentIds !== undefined && (!Array.isArray(departmentIds) || departmentIds.length)) {
      return res.status(400).json({ error: "Departamentos são permitidos apenas para solicitadores." });
    }
    const selected = role === "solicitador" ? validateDepartmentIds(departmentIds) : [];
    const record = {
      username: username.trim().toLowerCase(), displayName: displayName.trim(), role,
      supplierCode: role === "fornecedor" ? supplierCode.toLowerCase() : "",
      departmentIds: selected, passwordHash: await hashPassword(password), accountStatus: "pending", createdAt: new Date()
    };
    try {
      if (role === "solicitador") {
        await transaction(db, async (session) => {
          await reserveDepartments(db, selected, session);
          await users.insertOne(record, { session });
        });
      } else {
        await users.insertOne(record);
      }
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: "Nome de usuário indisponível." });
      throw error;
    }
    res.status(201).json({ message: "Cadastro enviado para aprovação." });
  }));
  app.post("/api/login", rateLimit({
    windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
    message: { error: "Muitas tentativas. Tente novamente mais tarde." }
  }), wrap(async (req, res) => {
    const { username, password } = req.body || {};
    if (typeof username !== "string" || username.length > 50 || typeof password !== "string" || password.length > 128) {
      return res.status(400).json({ error: "Informe usuário e senha." });
    }
    const user = await users.findOne({ username: username.trim().toLowerCase() });
    const dummy = `${"0".repeat(32)}:${"0".repeat(128)}`;
    if (!await verifyPassword(password, user ? user.passwordHash : dummy) || !user) {
      return res.status(401).json({ error: "Usuário ou senha inválidos." });
    }
    if (user.accountStatus === "pending") return res.status(403).json({ error: "Sua conta aguarda aprovação de um comprador." });
    if (user.accountStatus === "rejected") return res.status(403).json({ error: "Seu cadastro não foi aprovado. Entre em contato com um comprador." });
    if (user.accountStatus !== undefined && user.accountStatus !== "approved") {
      return res.status(403).json({ error: "Conta indisponível. Entre em contato com um comprador." });
    }
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000);
    await sessions.insertOne({ tokenHash: hashToken(token), username: user.username, expiresAt });
    res.json({ token, username: user.username, role: user.role, expiresAt });
  }));
  const identify = wrap(async (req, res, next) => {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(req.get("authorization") || "");
    if (!match && !req.get("authorization")) return next();
    if (!match) return res.status(401).json({ error: "Sessão inválida. Entre novamente." });
    const session = await sessions.findOne({ tokenHash: hashToken(match[1]), expiresAt: { $gt: new Date() } });
    if (!session) return res.status(401).json({ error: "Sessão expirada. Entre novamente." });
    const user = await users.findOne({ username: session.username });
    if (!user || (user.accountStatus !== undefined && user.accountStatus !== "approved") ||
      !["solicitador", "comprador", "administrador", "fornecedor"].includes(user.role) ||
      (user.role === "fornecedor" && !/^[a-f0-9]{16}$/.test(user.supplierCode || ""))) {
      return res.status(401).json({ error: "Conta inválida. Entre novamente." });
    }
    req.session = { ...session, role: user.role, supplierCode: user.supplierCode, displayName: user.displayName || user.username, departmentIds: user.departmentIds || [] };
    next();
  });
  const authenticate = [identify, (req, res, next) => {
    if (!req.session) return res.status(401).json({ error: "Entre na sua conta para alterar pedidos." });
    next();
  }];
  const allow = (...roles) => (req, res, next) => (roles.includes(req.session.role) || (req.session.role === "administrador" && roles.includes("comprador")))
    ? next() : res.status(403).json({ error: "Seu perfil não tem permissão para esta ação." });
  const released = { $in: ["em aberto", "concluido"] };
  const accessibleOrder = async (req) => orders.findOne({
    id: req.params.id,
    ...(req.session.role === "fornecedor" ? { codigo_fornecedor: req.session.supplierCode, status: released } : {})
  }, { projection: { _id: 0 } });
  app.get("/api/me", authenticate, (req, res) => {
    res.json({ username: req.session.username, displayName: req.session.displayName, role: req.session.role, departmentIds: req.session.departmentIds });
  });
  app.post("/api/logout", authenticate, wrap(async (req, res) => {
    await sessions.deleteOne({ tokenHash: req.session.tokenHash });
    res.status(204).end();
  }));
  const catalogs = catalog(db);
  catalogs.mount(app, authenticate, allow, wrap);
  const departmentName = (value, color = "") => {
    if (typeof value !== "string") throw fail(400, "Informe o nome do departamento.");
    const name = value.trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 120) throw fail(400, "O nome deve ter de 2 a 120 caracteres.");
    const colorValue = typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : "";
    return { name, nameKey: name.normalize("NFKC").toLocaleLowerCase("pt-BR"), color: colorValue };
  };
  app.post("/api/departments", authenticate, allow("comprador"), wrap(async (req, res) => {
    const fields = departmentName(req.body?.name, req.body?.color);
    const item = { id: crypto.randomUUID(), ...fields, revision: 0 };
    try { await departments.insertOne(item); }
    catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: "Já existe um departamento com este nome." });
      throw error;
    }
    res.status(201).json({ id: item.id, name: item.name, color: item.color });
  }));
  app.patch("/api/departments/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    const fields = departmentName(req.body?.name, req.body?.color);
    let item;
    try {
      item = await departments.findOneAndUpdate({ id: req.params.id }, { $set: fields }, { returnDocument: "after" });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: "Já existe um departamento com este nome." });
      throw error;
    }
    if (!item) return res.status(404).json({ error: "Departamento não encontrado." });
    res.json({ id: item.id, name: item.name, color: item.color || "" });
  }));
  app.delete("/api/departments/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    await transaction(db, async (session) => {
      const item = await departments.findOne({ id: req.params.id }, { session });
      if (!item) throw fail(404, "Departamento não encontrado.");
      if (await users.findOne({ departmentIds: item.id }, { session })) {
        throw fail(409, "Não é possível excluir um departamento vinculado a usuários.");
      }
      if (await db.collection("tenders").findOne({ "items.allocations.departmentId": item.id }, { session })) {
        throw fail(409, "Não é possível excluir um departamento vinculado a uma licitação.");
      }
      await departments.deleteOne({ id: item.id }, { session });
    });
    res.status(204).end();
  }));
  app.get("/api/registrations", authenticate, allow("comprador"), wrap(async (req, res) => {
    const pending = await users.find({ accountStatus: "pending" }, { projection: { _id: 0, passwordHash: 0 } }).sort({ createdAt: 1 }).toArray();
    res.json(pending.map(({ username, displayName, role, supplierCode, departmentIds, createdAt }) => ({ username, displayName, role, supplierCode, departmentIds: departmentIds || [], createdAt })));
  }));
  app.patch("/api/registrations/:username", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { decision, departmentIds } = req.body || {};
    if (!["approved", "rejected"].includes(decision)) return res.status(400).json({ error: "Decisão inválida." });
    const updated = await transaction(db, async (session) => {
      const filter = { username: req.params.username, accountStatus: "pending", role: { $in: ["solicitador", "fornecedor"] } };
      const user = await users.findOne(filter, { session });
      if (!user) throw fail(409, "Cadastro indisponível ou já avaliado. Atualize a lista.");
      const fields = { accountStatus: decision, reviewedBy: req.session.username, reviewedAt: new Date() };
      if (decision === "approved" && user.role === "solicitador") {
        fields.departmentIds = validateDepartmentIds(departmentIds === undefined ? user.departmentIds : departmentIds);
        await reserveDepartments(db, fields.departmentIds, session);
      } else if (departmentIds !== undefined && (user.role !== "solicitador" || decision !== "approved")) {
        throw fail(400, "Não é possível alterar departamentos nesta decisão.");
      }
      const result = await users.findOneAndUpdate(filter, { $set: fields }, { returnDocument: "after", projection: { _id: 0, passwordHash: 0 }, session });
      if (!result) throw fail(409, "Cadastro indisponível ou já avaliado. Atualize a lista.");
      return result;
    });
    res.json({ username: updated.username, accountStatus: updated.accountStatus });
  }));
  app.get("/api/orders", identify, wrap(async (req, res) => {
    let filter = {};
    let projection = { _id: 0 };
    if (!req.session) {
      if (typeof req.query.code !== "string" || !/^[a-f0-9]{16}$/i.test(req.query.code)) {
        return res.status(400).json({ error: "Informe o código do fornecedor com 16 caracteres." });
      }
      filter = { codigo_fornecedor: req.query.code.toLowerCase(), status: released };
      projection = { _id: 0, comentarios: 0 };
    } else if (req.session.role === "fornecedor") {
      filter = { codigo_fornecedor: req.session.supplierCode, status: released };
    }
    res.json(await orders.find(filter, { projection }).sort({ id: -1 }).toArray());
  }));
  const makeComments = (comments, session) => comments.map((texto) => ({
    texto, autor: session.username, autor_nome: session.displayName, autor_tipo: session.role, data: new Date().toISOString()
  }));
  const roleNames = { solicitador: "Solicitador", comprador: "Comprador", administrador: "Administrador", fornecedor: "Fornecedor" };
  const actor = (session) => `${session.displayName} (${roleNames[session.role]})`;
  const systemComment = (texto) => ({ tipo: "sistema", autor: "Sistema", texto, data: new Date().toISOString() });
  const formatDate = (date) => /^\d{4}-\d{2}-\d{2}$/.test(date || "") ? date.split("-").reverse().join("/") : "não informado";
  const deadlineComment = (previous, next, session) =>
    systemComment(`Prazo de entrega alterado de ${formatDate(previous)} para ${formatDate(next)} por ${actor(session)}.`);
  const writeOrder = async (operation) => {
    try { return await operation(); }
    catch (error) {
      if (error.code === 11000 && error.keyPattern?.codigos_documento) throw fail(409, "Já existe um pedido com esta AF ou OS e ano.");
      throw error;
    }
  };
  const documentFields = (fields, current = {}) => {
    const code = documentCode(fields.tipo_documento, fields.AF, fields.data);
    const previous = current.identificado ? (current.codigos_documento || []) : [];
    const codes = [...new Set([...previous, ...(current.identificado && current.codigo_documento ? [current.codigo_documento] : []), ...(code ? [code] : [])])];
    return { code, codes };
  };
  app.post("/api/orders", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
    let order;
    try { order = validateOrder(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
    if (!order.fields.tipo_documento) return res.status(400).json({ error: "Selecione AF ou OS." });
    const created = await writeOrder(() => transaction(db, async (session) => {
      const binding = await catalogs.validateOrder(order.fields, req.body, req.session, session);
      const counter = await db.collection("counters").findOneAndUpdate(
        { _id: "orders" }, { $inc: { value: 1 } }, { upsert: true, returnDocument: "after", session }
      );
      const record = {
        id: `PED-${String(counter.value).padStart(6, "0")}`, ...order.fields, ...binding, status: "pendente",
        comentarios: makeComments(order.comments, req.session), versao: 1
      };
      const { code, codes } = documentFields(record);
      if (code) Object.assign(record, { codigo_documento: code, codigos_documento: codes });
      await orders.insertOne(record, { session });
      return record;
    }));
    delete created._id;
    res.status(201).json(created);
  }));
  app.put("/api/orders/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    let order;
    try { order = validateOrder(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
    if (!Number.isSafeInteger(req.body.versao) || req.body.versao < 1) return res.status(400).json({ error: "Versão inválida." });
    const filter = { id: req.params.id, versao: req.body.versao };
    const updated = await writeOrder(() => transaction(db, async (session) => {
      const current = await orders.findOne(filter, { session });
      if (!current) throw fail(409, "Pedido alterado ou removido. Recarregue a página antes de salvar.");
      if (current.identificado && (!order.fields.tipo_documento || !order.fields.AF)) {
        throw fail(400, "Informe o tipo e o número da AF ou OS para este pedido.");
      }
      if (current.tenderId) Object.assign(order.fields, await catalogs.validateOrder(order.fields, req.body, req.session, session, current));
      else if (req.body.tenderId || req.body.departmentId) throw fail(400, "Pedidos antigos não podem ser vinculados nesta edição.");
      const comments = makeComments(order.comments, req.session);
      if (current.data_entrega !== order.fields.data_entrega) comments.push(deadlineComment(current.data_entrega, order.fields.data_entrega, req.session));
      const update = { $set: order.fields, $inc: { versao: 1 } };
      const { code, codes } = documentFields(order.fields, current);
      if (code) Object.assign(update.$set, { codigo_documento: code, codigos_documento: codes });
      else update.$unset = { codigo_documento: "", codigos_documento: "" };
      if (comments.length) update.$push = { comentarios: { $each: comments } };
      const result = await orders.findOneAndUpdate(filter, update, { returnDocument: "after", projection: { _id: 0 }, session });
      if (!result) throw fail(409, "Pedido alterado ou removido. Recarregue a página antes de salvar.");
      return result;
    }));
    res.json(updated);
  }));
  app.patch("/api/orders/:id/status", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { status, versao } = req.body || {};
    if (!["em aberto", "concluido"].includes(status) || !Number.isSafeInteger(versao) || versao < 1) {
      return res.status(400).json({ error: "Status ou versão inválidos." });
    }
    const filter = { id: req.params.id, versao };
    const current = await orders.findOne(filter);
    if (!current) return res.status(409).json({ error: "Pedido alterado ou removido. Atualize a lista e tente novamente." });
    const update = { $set: { status }, $inc: { versao: 1 } };
    if (current.status !== status) {
      if (current.status === "pendente" && status !== "em aberto") {
        return res.status(400).json({ error: "Libere o pedido como em aberto antes de concluí-lo." });
      }
      const tipo = req.body.tipo_documento === undefined ? current.tipo_documento : req.body.tipo_documento;
      const numero = req.body.AF === undefined ? current.AF : req.body.AF;
      if (!["AF", "OS"].includes(tipo) || typeof numero !== "string" || !/^\d{1,80}$/.test(numero.trim())) {
        return res.status(400).json({ error: "Informe o tipo e o número da AF ou OS, usando apenas dígitos." });
      }
      let document;
      try { document = documentFields({ tipo_documento: tipo, AF: numero.trim(), data: current.data }, current); }
      catch (error) { return res.status(400).json({ error: error.message }); }
      Object.assign(update.$set, { tipo_documento: tipo, AF: numero.trim(), identificado: true, codigo_documento: document.code, codigos_documento: document.codes });
      const event = status === "concluido" ? "concluído" : current.status === "pendente" ? "liberado" : "reaberto";
      update.$push = { comentarios: systemComment(`Pedido ${event} por ${actor(req.session)}.`) };
    }
    const updated = await writeOrder(() => orders.findOneAndUpdate(filter, update, { returnDocument: "after", projection: { _id: 0 } }));
    if (!updated) return res.status(409).json({ error: "Pedido alterado ou removido. Atualize a lista e tente novamente." });
    res.json(updated);
  }));
  app.patch("/api/orders/:id/deadline", authenticate, allow("fornecedor"), wrap(async (req, res) => {
    const { data_entrega, versao } = req.body || {};
    const parsed = typeof data_entrega === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data_entrega)
      ? new Date(`${data_entrega}T00:00:00Z`) : new Date(NaN);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== data_entrega ||
      !Number.isSafeInteger(versao) || versao < 1) return res.status(400).json({ error: "Prazo ou versão inválidos." });
    const filter =     { id: req.params.id, codigo_fornecedor: req.session.supplierCode, status: released, versao };
    const current = await orders.findOne(filter);
    if (!current) return res.status(409).json({ error: "Pedido indisponível ou alterado. Atualize a página." });
    const update = { $set: { data_entrega }, $inc: { versao: 1 } };
    if (current.data_entrega !== data_entrega) update.$push = { comentarios: deadlineComment(current.data_entrega, data_entrega, req.session) };
    const updated = await orders.findOneAndUpdate(filter, update, { returnDocument: "after", projection: { _id: 0 } });
    if (!updated) return res.status(409).json({ error: "Pedido indisponível ou alterado. Atualize a página." });
    res.json(updated);
  }));
  app.post("/api/orders/:id/comments", authenticate, wrap(async (req, res) => {
    const texto = req.body?.texto;
    if (typeof texto !== "string" || !texto.trim() || texto.trim().length > 2000) {
      return res.status(400).json({ error: "Informe um comentário de até 2000 caracteres." });
    }
    const filter = { id: req.params.id, ...(req.session.role === "fornecedor" ? { codigo_fornecedor: req.session.supplierCode, status: released } : {}) };
    const comment = makeComments([texto.trim()], req.session)[0];
    const result = await orders.updateOne(filter, { $push: { comentarios: comment }, $inc: { versao: 1 } });
    if (!result.matchedCount) return res.status(404).json({ error: "Pedido não encontrado." });
    res.status(201).json(comment);
  }));
  const invoices = db.collection("invoices");
  app.get("/api/orders/:id/invoices", authenticate, wrap(async (req, res) => {
    if (!await accessibleOrder(req)) return res.status(404).json({ error: "Pedido não encontrado." });
    const list = await invoices.find({ orderId: req.params.id }, { projection: { data: 0 } }).sort({ createdAt: -1 }).toArray();
    res.json(list.map((invoice) => ({ id: invoice._id.toString(), filename: invoice.filename, numero: invoice.numero, createdAt: invoice.createdAt, autor: invoice.autor })));
  }));
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 1, fieldSize: 1024 } });
  app.post("/api/orders/:id/invoices", authenticate, allow("fornecedor"), wrap(async (req, res, next) => {
    if (!await accessibleOrder(req)) return res.status(404).json({ error: "Pedido não encontrado." });
    next();
  }), upload.single("file"), wrap(async (req, res) => {
    const file = req.file;
    if (!file || !/\.(pdf|xml)$/i.test(file.originalname)) return res.status(400).json({ error: "Envie um arquivo PDF ou XML." });
    const numero = typeof req.body.numero === "string" ? req.body.numero.trim() : "";
    if (!numero || numero.length > 50 || /[\x00-\x1f\x7f]/.test(numero)) return res.status(400).json({ error: "Informe o número da nota fiscal com até 50 caracteres." });
    const filename = file.originalname.replace(/[\x00-\x1f\x7f/\\]/g, "_").slice(-120);
    const result = await transaction(db, async (session) => {
      const updated = await orders.updateOne(
        { id: req.params.id, codigo_fornecedor: req.session.supplierCode, status: released },
        { $push: { comentarios: systemComment(`Uma nova nota fiscal Nº ${numero} foi vinculada por ${actor(req.session)}.`) }, $inc: { versao: 1 } },
        { session }
      );
      if (!updated.matchedCount) throw fail(404, "Pedido não encontrado.");
      return invoices.insertOne({
        orderId: req.params.id, filename, numero, data: file.buffer,
        autor: req.session.username, createdAt: new Date()
      }, { session });
    });
    res.status(201).json({ id: result.insertedId.toString(), filename, numero });
  }));
  app.get("/api/orders/:id/invoices/:invoiceId", authenticate, wrap(async (req, res) => {
    if (!await accessibleOrder(req)) return res.status(404).json({ error: "Pedido não encontrado." });
    if (!ObjectId.isValid(req.params.invoiceId)) return res.status(404).json({ error: "Nota fiscal não encontrada." });
    const invoice = await invoices.findOne({ _id: new ObjectId(req.params.invoiceId), orderId: req.params.id });
    if (!invoice) return res.status(404).json({ error: "Nota fiscal não encontrada." });
    res.set({
      "Content-Type": "application/octet-stream", "Content-Disposition": "attachment",
      "X-Content-Type-Options": "nosniff"
    }).send(Buffer.isBuffer(invoice.data) ? invoice.data : invoice.data.value(true));
  }));
  app.use((error, req, res, next) => {
    if ([400, 403, 404, 409].includes(error.status)) return res.status(error.status).json({ error: error.message });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "JSON inválido." });
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Dados muito grandes." });
    if (error instanceof multer.MulterError) return res.status(400).json({ error: "Arquivo inválido ou maior que 5 MB." });
    console.error("Erro na API:", error);
    res.status(500).json({ error: "Erro interno da API." });
  });
  return app;
}

module.exports = { createApp };
