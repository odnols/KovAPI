"use strict";

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const multer = require("multer");
const { ObjectId } = require("mongodb");
const crypto = require("node:crypto");
const { verifyPassword, hashToken } = require("./auth");
const { validateOrder } = require("./order");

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
    if (!user || !["solicitador", "comprador", "fornecedor"].includes(user.role) ||
      (user.role === "fornecedor" && !/^[a-f0-9]{16}$/.test(user.supplierCode || ""))) {
      return res.status(401).json({ error: "Conta inválida. Entre novamente." });
    }
    req.session = { ...session, role: user.role, supplierCode: user.supplierCode };
    next();
  });
  const authenticate = [identify, (req, res, next) => {
    if (!req.session) return res.status(401).json({ error: "Entre na sua conta para alterar pedidos." });
    next();
  }];
  const allow = (...roles) => (req, res, next) => roles.includes(req.session.role)
    ? next() : res.status(403).json({ error: "Seu perfil não tem permissão para esta ação." });
  const accessibleOrder = async (req) => orders.findOne({
    id: req.params.id,
    ...(req.session.role === "fornecedor" ? { codigo_fornecedor: req.session.supplierCode } : {})
  }, { projection: { _id: 0 } });
  app.get("/api/me", authenticate, (req, res) => {
    res.json({ username: req.session.username, role: req.session.role });
  });
  app.post("/api/logout", authenticate, wrap(async (req, res) => {
    await sessions.deleteOne({ tokenHash: req.session.tokenHash });
    res.status(204).end();
  }));
  app.get("/api/orders", identify, wrap(async (req, res) => {
    let filter = {};
    let projection = { _id: 0 };
    if (!req.session) {
      if (typeof req.query.code !== "string" || !/^[a-f0-9]{16}$/i.test(req.query.code)) {
        return res.status(400).json({ error: "Informe o código do fornecedor com 16 caracteres." });
      }
      filter = { codigo_fornecedor: req.query.code.toLowerCase() };
      projection = { _id: 0, comentarios: 0 };
    } else if (req.session.role === "fornecedor") {
      filter = { codigo_fornecedor: req.session.supplierCode };
    }
    res.json(await orders.find(filter, { projection }).sort({ id: -1 }).toArray());
  }));
  const makeComments = (comments, username) => comments.map((texto) => ({ texto, autor: username, data: new Date().toISOString() }));
  app.post("/api/orders", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
    let order;
    try { order = validateOrder(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
    const counter = await db.collection("counters").findOneAndUpdate(
      { _id: "orders" }, { $inc: { value: 1 } }, { upsert: true, returnDocument: "after" }
    );
    const created = {
      id: `PED-${String(counter.value).padStart(6, "0")}`, ...order.fields, status: "em aberto",
      comentarios: makeComments(order.comments, req.session.username), versao: 1
    };
    await orders.insertOne(created);
    delete created._id;
    res.status(201).json(created);
  }));
  app.put("/api/orders/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    let order;
    try { order = validateOrder(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
    if (!Number.isSafeInteger(req.body.versao) || req.body.versao < 1) return res.status(400).json({ error: "Versão inválida." });
    const update = { $set: order.fields, $inc: { versao: 1 } };
    if (order.comments.length) update.$push = { comentarios: { $each: makeComments(order.comments, req.session.username) } };
    const updated = await orders.findOneAndUpdate({ id: req.params.id, versao: req.body.versao }, update,
      { returnDocument: "after", projection: { _id: 0 } });
    if (!updated) return res.status(409).json({ error: "Pedido alterado ou removido. Recarregue a página antes de salvar." });
    res.json(updated);
  }));
  app.patch("/api/orders/:id/status", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { status, versao } = req.body || {};
    if (!["em aberto", "concluido"].includes(status) || !Number.isSafeInteger(versao) || versao < 1) {
      return res.status(400).json({ error: "Status ou versão inválidos." });
    }
    const updated = await orders.findOneAndUpdate({ id: req.params.id, versao },
      { $set: { status }, $inc: { versao: 1 } }, { returnDocument: "after", projection: { _id: 0 } });
    if (!updated) return res.status(409).json({ error: "Pedido alterado ou removido. Atualize a lista e tente novamente." });
    res.json(updated);
  }));
  app.patch("/api/orders/:id/deadline", authenticate, allow("fornecedor"), wrap(async (req, res) => {
    const { data_entrega, versao } = req.body || {};
    const parsed = typeof data_entrega === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data_entrega)
      ? new Date(`${data_entrega}T00:00:00Z`) : new Date(NaN);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== data_entrega ||
      !Number.isSafeInteger(versao) || versao < 1) return res.status(400).json({ error: "Prazo ou versão inválidos." });
    const updated = await orders.findOneAndUpdate(
      { id: req.params.id, codigo_fornecedor: req.session.supplierCode, versao },
      { $set: { data_entrega }, $inc: { versao: 1 } }, { returnDocument: "after", projection: { _id: 0 } });
    if (!updated) return res.status(409).json({ error: "Pedido indisponível ou alterado. Atualize a página." });
    res.json(updated);
  }));
  app.post("/api/orders/:id/comments", authenticate, wrap(async (req, res) => {
    const texto = req.body?.texto;
    if (typeof texto !== "string" || !texto.trim() || texto.trim().length > 2000) {
      return res.status(400).json({ error: "Informe um comentário de até 2000 caracteres." });
    }
    const filter = { id: req.params.id, ...(req.session.role === "fornecedor" ? { codigo_fornecedor: req.session.supplierCode } : {}) };
    const comment = makeComments([texto.trim()], req.session.username)[0];
    const result = await orders.updateOne(filter, { $push: { comentarios: comment }, $inc: { versao: 1 } });
    if (!result.matchedCount) return res.status(404).json({ error: "Pedido não encontrado." });
    res.status(201).json(comment);
  }));
  const invoices = db.collection("invoices");
  app.get("/api/orders/:id/invoices", authenticate, wrap(async (req, res) => {
    if (!await accessibleOrder(req)) return res.status(404).json({ error: "Pedido não encontrado." });
    const list = await invoices.find({ orderId: req.params.id }, { projection: { data: 0 } }).sort({ createdAt: -1 }).toArray();
    res.json(list.map((invoice) => ({ id: invoice._id.toString(), filename: invoice.filename, createdAt: invoice.createdAt, autor: invoice.autor })));
  }));
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 } });
  app.post("/api/orders/:id/invoices", authenticate, allow("fornecedor"), wrap(async (req, res, next) => {
    if (!await accessibleOrder(req)) return res.status(404).json({ error: "Pedido não encontrado." });
    next();
  }), upload.single("file"), wrap(async (req, res) => {
    const file = req.file;
    if (!file || !/\.(pdf|xml)$/i.test(file.originalname)) return res.status(400).json({ error: "Envie um arquivo PDF ou XML." });
    const filename = file.originalname.replace(/[\x00-\x1f\x7f/\\]/g, "_").slice(-120);
    const result = await invoices.insertOne({
      orderId: req.params.id, filename, data: file.buffer,
      autor: req.session.username, createdAt: new Date()
    });
    res.status(201).json({ id: result.insertedId.toString(), filename });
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
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "JSON inválido." });
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Dados muito grandes." });
    if (error instanceof multer.MulterError) return res.status(400).json({ error: "Arquivo inválido ou maior que 5 MB." });
    console.error("Erro na API:", error);
    res.status(500).json({ error: "Erro interno da API." });
  });
  return app;
}

module.exports = { createApp };
