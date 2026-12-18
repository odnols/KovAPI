"use strict";

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const multer = require("multer");
const { ObjectId } = require("mongodb");
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { hashPassword, verifyPassword, hashToken, isStrongPassword } = require("./auth");
const { validateOrder, validateDesdobros, documentCode, recalculateOrder, finalizeOrder } = require("./order");
const { fail, transaction, validateDepartmentIds, reserveDepartments } = require("./departments");
const { catalog } = require("./catalog");
const { mountSuppliers, supplierContactFields } = require("./suppliers");
const { reserveRecord, deletionBlockers } = require("./catalog-links");
const { mountExemptions } = require("./exemptions");
const { assertOrderDeletable } = require("./order-deletion");
const { normalizeFilename, safeFilename, contentDisposition } = require("./filenames");
const { mountImports } = require("./imports");
const { eventFields, followKey, participationUpdate, mountNotifications } = require("./notifications");
const { normalizeEmail, mountPasswordReset } = require("./password-reset");

const isSupplierShareCode = (code) => typeof code === "string" && /^[A-Za-z0-9]{10}$/.test(code);
const isLegacySupplierShareCode = (code) => typeof code === "string" && /^[a-f0-9]{64}$/.test(code);
const generateSupplierShareCode = () => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let code;
  do {
    code = Array.from({ length: 10 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
  } while (!/[A-Z]/.test(code) || !/[a-z]/.test(code) || !/[0-9]/.test(code));
  return code;
};

function createApp(db, origins, trustProxy = 0) {
  const app = express();
  app.disable("x-powered-by");
  if (trustProxy) app.set("trust proxy", trustProxy);
  app.use(helmet());
  app.use(cors({ origin: origins }));
  app.use("/api/imports", express.json({ limit: "16mb" }));
  app.use("/api/tenders", express.json({ limit: "4mb" }));
  app.use(express.json({ limit: "256kb" }));
  app.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
  const orders = db.collection("orders");
  const orderProjection = { _id: 0, notificationFollowers: 0, notificationMuted: 0, notificationFollowStarts: 0, notificationMuteStarts: 0 };
  const finalizedOrder = (order) => order.status === "concluido" && Array.isArray(order.itens) && order.itens.length
    ? { ...order, ...finalizeOrder(order.itens) }
    : order;
  const users = db.collection("users");
  const userNotifications = db.collection("userNotifications");
  const passwordResetRequests = db.collection("passwordResetRequests");
  const creatorLabel = (user) => ["comprador", "administrador"].includes(user.role)
    ? "🤖 Sistema" : user.displayName || user.username;
  const sessions = db.collection("sessions");
  const departments = db.collection("departments");
  app.get("/api/departments", wrap(async (req, res) => {
    const items = await departments.find({}, { projection: { _id: 0, id: 1, name: 1, color: 1, defaultDeliveryLocationId: 1 } }).sort({ _id: -1 }).toArray();
    res.json(items.map(({ id, name, color, defaultDeliveryLocationId }) => ({ id, name, color: color || "", defaultDeliveryLocationId: defaultDeliveryLocationId || "" })));
  }));
  app.post("/api/register", rateLimit({
    windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
    message: { error: "Muitas tentativas. Tente novamente mais tarde." }
  }), wrap(async (req, res) => {
    const { username, password, role, displayName, supplierCode, departmentIds, supplierContact } = req.body || {};
    const email = normalizeEmail(req.body?.email);
    if (typeof username !== "string" || !/^[a-z0-9._-]{3,50}$/.test(username.trim().toLowerCase())) {
      return res.status(400).json({ error: "Informe um usuário de 3 a 50 caracteres: letras, números, ponto, traço ou sublinhado." });
    }
    if (!isStrongPassword(password)) {
      return res.status(400).json({ error: "A senha deve ter de 8 a 128 caracteres e incluir letras, números e símbolos." });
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
    if (role === "solicitador" && departmentIds !== undefined && (!Array.isArray(departmentIds) || departmentIds.length)) {
      return res.status(400).json({ error: "Departamentos serão atribuídos pelo comprador/moderador." });
    }
    if (role !== "fornecedor" && supplierContact !== undefined) {
      return res.status(400).json({ error: "Dados de fornecedor são permitidos apenas para representantes." });
    }
    const contact = supplierContact === undefined ? undefined : supplierContactFields(supplierContact);
    if (contact && Object.hasOwn(contact, "observation")) return res.status(400).json({ error: "Observação não é permitida no cadastro de representante." });
    const record = {
      username: username.trim().toLowerCase(), displayName: displayName.trim(), role, email, emailKey: email,
      supplierCode: role === "fornecedor" ? supplierCode.toLowerCase() : "",
      departmentIds: role === "solicitador" ? [] : [], passwordHash: await hashPassword(password), accountStatus: "pending", createdAt: new Date()
    };
    if (contact) record.supplierContact = contact;
    try {
      if (role === "fornecedor") {
        await transaction(db, async (session) => {
          await reserveRecord(db, "suppliers", { code: record.supplierCode }, session);
          await users.insertOne(record, { session });
          const comps = await users.find({ role: { $in: ["comprador", "administrador"] },
            $or: [{ accountStatus: "approved" }, { accountStatus: { $exists: false } }] }, { projection: { username: 1 }, session }).toArray();
          if (comps.length) {
            const notification = {
              id: crypto.randomUUID(),
              type: "newUser",
              username: record.username,
              displayName: record.displayName,
              role: record.role,
              createdAt: new Date(),
              notifiedTo: comps.map((c) => c.username)
            };
            await userNotifications.insertOne(notification, { session });
          }
        });
      } else {
        await users.insertOne(record);
        const comps = await users.find({ role: { $in: ["comprador", "administrador"] },
          $or: [{ accountStatus: "approved" }, { accountStatus: { $exists: false } }] }, { projection: { username: 1 } }).toArray();
        if (comps.length) {
          const notification = {
            id: crypto.randomUUID(),
            type: "newUser",
            username: record.username,
            displayName: record.displayName,
            role: record.role,
            createdAt: new Date(),
            notifiedTo: comps.map((c) => c.username)
          };
          await userNotifications.insertOne(notification);
        }
      }
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: "Nome de usuário ou e-mail indisponível." });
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
    const passwordMatches = await verifyPassword(password, user?.passwordHash || dummy);
    const resetTicket = !passwordMatches && user?.mustChangePassword ? await passwordResetRequests.findOne({
      username: user.username, status: "approved", codeHash: hashToken(password.toUpperCase()), expiresAt: { $gt: new Date() }
    }) : null;
    
    const inRecoveryMode = user?.recoveryMode === true;
    const recoveryLogin = inRecoveryMode && !passwordMatches && !password;
    
    if ((!passwordMatches && !resetTicket && !recoveryLogin) || !user) {
      return res.status(401).json({ error: "Usuário ou senha inválidos." });
    }
    if (user.accountStatus === "pending") return res.status(403).json({ error: "Sua conta aguarda aprovação de um comprador." });
    if (user.accountStatus === "rejected") return res.status(403).json({ error: "Seu cadastro não foi aprovado. Entre em contato com um comprador." });
    if (user.blocked === true) return res.status(403).json({ error: "Sua conta está bloqueada. Entre em contato com um comprador." });
    if (user.accountStatus !== undefined && user.accountStatus !== "approved") {
      return res.status(403).json({ error: "Conta indisponível. Entre em contato com um comprador." });
    }
    if (user.role === "fornecedor" && !await db.collection("suppliers").findOne({ code: user.supplierCode })) {
      return res.status(403).json({ error: "O fornecedor ainda não está cadastrado. Entre em contato com um comprador para regularizar a conta." });
    }
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000);
    await sessions.insertOne({ tokenHash: hashToken(token), username: user.username, expiresAt, sessionVersion: user.sessionVersion || 0 });
    res.json({ 
      token, 
      username: user.username, 
      role: user.role, 
      expiresAt, 
      mustChangePassword: Boolean(user.mustChangePassword),
      inRecoveryMode: inRecoveryMode
    });
  }));
  const identify = wrap(async (req, res, next) => {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(req.get("authorization") || "");
    if (!match && !req.get("authorization")) return next();
    if (!match) return res.status(401).json({ error: "Sessão inválida. Entre novamente." });
    const session = await sessions.findOne({ tokenHash: hashToken(match[1]), expiresAt: { $gt: new Date() } });
    if (!session) return res.status(401).json({ error: "Sessão expirada. Entre novamente." });
    const user = await users.findOne({ username: session.username });
    if (!user || user.blocked === true || (session.sessionVersion || 0) !== (user.sessionVersion || 0) ||
      (user.accountStatus !== undefined && user.accountStatus !== "approved") ||
      !["solicitador", "comprador", "administrador", "fornecedor"].includes(user.role) ||
      (user.role === "fornecedor" && !/^[a-f0-9]{16}$/.test(user.supplierCode || ""))) {
      return res.status(401).json({ error: "Conta inválida. Entre novamente." });
    }
    req.session = { ...session, role: user.role, supplierCode: user.supplierCode, displayName: user.displayName || user.username, departmentIds: user.departmentIds || [] };
    req.session.mustChangePassword = Boolean(user.mustChangePassword);
    if (req.session.mustChangePassword && !["/api/account/password", "/api/logout"].includes(req.path)) {
      return res.status(403).json({ error: "Altere sua senha para continuar usando o sistema." });
    }
    if (user.role === "fornecedor" && !await db.collection("suppliers").findOne({ code: user.supplierCode })) {
      return res.status(403).json({ error: "O fornecedor ainda não está cadastrado. Entre em contato com um comprador para regularizar a conta." });
    }
    next();
  });
  const authenticate = [identify, (req, res, next) => {
    if (!req.session) return res.status(401).json({ error: "Entre na sua conta para alterar pedidos." });
    next();
  }];
  const allow = (...roles) => (req, res, next) => (roles.includes(req.session.role) || (req.session.role === "administrador" && roles.includes("comprador")))
    ? next() : res.status(403).json({ error: "Seu perfil não tem permissão para esta ação." });
  mountPasswordReset(app, db, wrap, authenticate, allow);
  app.post("/api/account/password", authenticate, wrap(async (req, res) => {
    const { password } = req.body || {};
    if (!req.session.mustChangePassword) throw fail(409, "Não há alteração obrigatória de senha para esta conta.");
    if (!isStrongPassword(password)) {
      throw fail(400, "A senha deve ter de 8 a 128 caracteres e incluir letras, números e símbolos.");
    }
    const passwordHash = await hashPassword(password);
    await transaction(db, async (session) => {
      const updated = await users.updateOne({ username: req.session.username, mustChangePassword: true }, {
        $set: { passwordHash }, $unset: { mustChangePassword: "", recoveryMode: "", recoveryModeSince: "" }
      }, { session });
      if (!updated.matchedCount) throw fail(409, "A senha já foi alterada. Entre novamente.");
      await passwordResetRequests.updateOne({ _id: req.session.username, status: "approved" }, {
        $set: { status: "completed", completedAt: new Date() }, $unset: { code: "", codeHash: "" }
      }, { session });
      await sessions.deleteMany({ username: req.session.username, tokenHash: { $ne: req.session.tokenHash } }, { session });
    });
    res.json({ message: "Senha alterada. Você já pode continuar usando o sistema." });
  }));
  app.get("/api/catalog/deletion-blockers", authenticate, allow("comprador"), wrap(async (req, res) => {
    res.json(await deletionBlockers(db));
  }));
  mountSuppliers(app, db, authenticate, allow, wrap);
  const released = { $in: ["em aberto", "concluido", "cancelado"] };
  const orderAccess = (session) => {
    if (session.role === "fornecedor") return { codigo_fornecedor: session.supplierCode, status: released };
    if (session.role === "solicitador") return { departmentId: { $in: session.departmentIds } };
    return {};
  };
  const accessibleOrder = async (req) => orders.findOne({
    id: req.params.id,
    ...orderAccess(req.session)
  }, { projection: { _id: 0 } });
  app.post("/api/orders/:id/supplier-share-code", authenticate, wrap(async (req, res) => {
    const order = await accessibleOrder(req);
    if (!order) throw fail(404, "Pedido não encontrado ou acesso não autorizado.");
    if (!order.identificado || !order.codigo_fornecedor) {
      throw fail(400, "A AF/OS precisa ter um fornecedor identificado para gerar o link.");
    }
    const suppliers = db.collection("suppliers");
    let supplier = await suppliers.findOne({ code: order.codigo_fornecedor }, { projection: { _id: 0, shareCode: 1 } });
    if (!supplier) throw fail(404, "Fornecedor não cadastrado. Regularize o cadastro para gerar o link.");
    for (let attempt = 0; attempt < 3; attempt++) {
      if (isSupplierShareCode(supplier.shareCode)) return res.json({ code: supplier.shareCode });
      if (Object.hasOwn(supplier, "shareCode") && !isLegacySupplierShareCode(supplier.shareCode)) {
        throw fail(409, "Código de compartilhamento do fornecedor inválido. Contate o administrador.");
      }
      try {
        const updated = await suppliers.findOneAndUpdate(
          { code: order.codigo_fornecedor, shareCode: Object.hasOwn(supplier, "shareCode") ? supplier.shareCode : { $exists: false } },
          { $set: { shareCode: generateSupplierShareCode() } },
          { returnDocument: "after", projection: { _id: 0, shareCode: 1 } }
        );
        if (updated) return res.json({ code: updated.shareCode });
      } catch (error) {
        if (error.code !== 11000 || !error.keyPattern?.shareCode || attempt === 2) throw error;
      }
      supplier = await suppliers.findOne({ code: order.codigo_fornecedor }, { projection: { _id: 0, shareCode: 1 } });
      if (!supplier) throw fail(404, "Fornecedor não cadastrado. Regularize o cadastro para gerar o link.");
    }
    throw fail(409, "Não foi possível gerar o código de compartilhamento. Tente novamente.");
  }));
  mountNotifications(app, db, authenticate, wrap, orderAccess);
  app.get("/api/me", authenticate, (req, res) => {
    res.json({ username: req.session.username, displayName: req.session.displayName, role: req.session.role, departmentIds: req.session.departmentIds });
  });
  app.post("/api/logout", authenticate, wrap(async (req, res) => {
    await sessions.deleteOne({ tokenHash: req.session.tokenHash });
    res.status(204).end();
  }));
  const catalogs = catalog(db);
  catalogs.mount(app, authenticate, allow, wrap);
  mountExemptions(app, db, authenticate, allow, wrap);
  mountImports(app, db, authenticate, allow, wrap);
  const departmentName = (value, color = "") => {
    if (typeof value !== "string") throw fail(400, "Informe o nome do departamento.");
    const name = value.trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 120) throw fail(400, "O nome deve ter de 2 a 120 caracteres.");
    if (typeof color !== "string" || (color && !["#7a7a7a", "#e6b098", "#37c85b", "#fbff00"].includes(color.toLowerCase()))) {
      throw fail(400, "Selecione uma das cores disponíveis para o departamento.");
    }
    const colorValue = color.toLowerCase();
    return { name, nameKey: name.normalize("NFKC").toLocaleLowerCase("pt-BR"), color: colorValue };
  };
  const defaultDepartmentLocation = (value) => {
    if (typeof value !== "string") throw fail(400, "Selecione um endereço de entrega válido.");
    return value;
  };
  const withDepartmentLocation = async (locationId, action) => {
    if (!locationId) return action();
    return transaction(db, async (session) => {
      if (!await reserveRecord(db, "deliveryLocations", { id: locationId }, session)) {
        throw fail(400, "Endereço de entrega não encontrado.");
      }
      return action(session);
    });
  };
  app.post("/api/departments", authenticate, allow("comprador"), wrap(async (req, res) => {
    const fields = departmentName(req.body?.name, req.body?.color);
    const defaultDeliveryLocationId = defaultDepartmentLocation(req.body?.defaultDeliveryLocationId === undefined ? "" : req.body.defaultDeliveryLocationId);
    const item = { id: crypto.randomUUID(), ...fields, defaultDeliveryLocationId, revision: 0 };
    try { await withDepartmentLocation(defaultDeliveryLocationId, (session) => departments.insertOne(item, { session })); }
    catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: "Já existe um departamento com este nome." });
      throw error;
    }
    res.status(201).json({ id: item.id, name: item.name, color: item.color, defaultDeliveryLocationId: item.defaultDeliveryLocationId });
  }));
  app.patch("/api/departments/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    const fields = departmentName(req.body?.name, req.body?.color);
    if (req.body?.defaultDeliveryLocationId !== undefined) {
      fields.defaultDeliveryLocationId = defaultDepartmentLocation(req.body.defaultDeliveryLocationId);
    }
    let item;
    try {
      item = await withDepartmentLocation(fields.defaultDeliveryLocationId, (session) =>
        departments.findOneAndUpdate({ id: req.params.id }, { $set: fields }, { session, returnDocument: "after" }));
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: "Já existe um departamento com este nome." });
      throw error;
    }
    if (!item) return res.status(404).json({ error: "Departamento não encontrado." });
    res.json({ id: item.id, name: item.name, color: item.color || "", defaultDeliveryLocationId: item.defaultDeliveryLocationId || "" });
  }));
  app.delete("/api/departments/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    await transaction(db, async (session) => {
      const item = await departments.findOne({ id: req.params.id }, { session });
      if (!item) throw fail(404, "Departamento não encontrado.");
      if (await users.findOne({ departmentIds: item.id }, { session })) {
        throw fail(409, "Não é possível excluir um departamento vinculado a usuários.");
      }
      if (await db.collection("tenders").findOne({ departmentIds: item.id }, { session }) ||
          await db.collection("tenders").findOne({ "items.allocations.departmentId": item.id }, { session })) {
        throw fail(409, "Não é possível excluir um departamento vinculado a uma licitação.");
      }
      if (await orders.findOne({ departmentId: item.id }, { session })) {
        throw fail(409, "Não é possível excluir um departamento vinculado a um pedido.");
      }
      await departments.deleteOne({ id: item.id }, { session });
    });
    res.status(204).end();
  }));
  app.get("/api/registrations", authenticate, allow("comprador"), wrap(async (req, res) => {
    const pending = await users.find({ accountStatus: "pending" }, { projection: { _id: 0, passwordHash: 0 } }).sort({ createdAt: 1 }).toArray();
    const codes = pending.filter((user) => user.role === "fornecedor").map((user) => user.supplierCode);
    const suppliers = await db.collection("suppliers").find({ code: { $in: codes } }, { projection: { _id: 0, code: 1, name: 1, cnpj: 1 } }).toArray();
    res.json(pending.map(({ username, displayName, email, role, supplierCode, departmentIds, createdAt, supplierContact }) => {
      const supplier = suppliers.find((item) => item.code === supplierCode);
      return { username, displayName, email: email || "", role, supplierCode, departmentIds: departmentIds || [], createdAt,
        ...(role === "fornecedor" ? { supplierName: supplier?.name || "", supplierCnpj: supplier?.cnpj || "", ...(supplierContact ? { supplierContact } : {}) } : {}) };
    }));
  }));
  app.get("/api/users", authenticate, allow("comprador"), wrap(async (req, res) => {
    const all = await users.find({ accountStatus: { $ne: "deleted" } }, { projection: {
      _id: 0, username: 1, displayName: 1, email: 1, role: 1, accountStatus: 1, departmentIds: 1, blocked: 1
    } }).sort({ username: 1 }).toArray();
    res.json(all.map(({ username, displayName, email, role, accountStatus, departmentIds, blocked }) => ({
      username, displayName: displayName || username, email: email || "", role,
      accountStatus: accountStatus || "approved", departmentIds: departmentIds || [], blocked: blocked === true
    })));
  }));
  app.patch("/api/users/:username/block", authenticate, allow("comprador"), wrap(async (req, res) => {
    if (typeof req.body?.blocked !== "boolean") throw fail(400, "Informe se a conta deve ser bloqueada.");
    await transaction(db, async (session) => {
      const existing = await users.findOne({ username: req.params.username }, { session });
      if (!existing || (existing.accountStatus !== undefined && existing.accountStatus !== "approved")) throw fail(404, "Usuário aprovado não encontrado.");
      if (existing.username === req.session.username) throw fail(400, "Não é possível bloquear a própria conta.");
      if (existing.role === "administrador" && req.session.role !== "administrador") throw fail(403, "Somente administradores podem gerenciar uma conta administradora.");
      const updated = await users.findOneAndUpdate({ username: existing.username, role: existing.role }, {
        $set: { blocked: req.body.blocked, blockChangedBy: req.session.username, blockChangedAt: new Date() },
        ...(req.body.blocked ? { $inc: { sessionVersion: 1 } } : {})
      }, { session, returnDocument: "after" });
      if (!updated) throw fail(409, "Usuário alterado. Atualize e tente novamente.");
      if (req.body.blocked) await sessions.deleteMany({ username: existing.username }, { session });
    });
    res.json({ username: req.params.username, blocked: req.body.blocked });
  }));
  app.delete("/api/users/:username", authenticate, allow("comprador"), wrap(async (req, res) => {
    await transaction(db, async (session) => {
      const existing = await users.findOne({ username: req.params.username }, { session });
      if (!existing || (existing.accountStatus !== undefined && existing.accountStatus !== "approved")) throw fail(404, "Usuário aprovado não encontrado.");
      if (existing.username === req.session.username) throw fail(400, "Não é possível excluir a própria conta.");
      if (existing.role === "administrador" && req.session.role !== "administrador") throw fail(403, "Somente administradores podem gerenciar uma conta administradora.");
      const deleted = await users.deleteOne({ username: existing.username, role: existing.role }, { session });
      if (!deleted.deletedCount) throw fail(409, "Usuário alterado. Atualize e tente novamente.");
      await users.insertOne({ username: existing.username, accountStatus: "deleted", deletedAt: new Date(), deletedBy: req.session.username }, { session });
      await sessions.deleteMany({ username: existing.username }, { session });
      await passwordResetRequests.deleteMany({ username: existing.username }, { session });
    });
    res.status(204).end();
  }));
  app.patch("/api/users/:username", authenticate, allow("comprador"), wrap(async (req, res) => {
    const body = req.body || {};
    const hasDisplayName = Object.hasOwn(body, "displayName");
    const hasEmail = Object.hasOwn(body, "email");
    const hasRole = Object.hasOwn(body, "role");
    const hasDepartments = Object.hasOwn(body, "departmentIds");
    if (!hasDisplayName && !hasEmail && !hasRole && !hasDepartments) throw fail(400, "Informe ao menos um campo para atualizar.");
    if (hasDisplayName && (typeof body.displayName !== "string" ||
        body.displayName.trim().length < 2 || body.displayName.trim().length > 120)) {
      throw fail(400, "Informe o nome ou razão social com 2 a 120 caracteres.");
    }
    const email = hasEmail ? normalizeEmail(body.email) : "";

    let updated;
    try {
      updated = await transaction(db, async (session) => {
        const existing = await users.findOne({ username: req.params.username }, { session });
        if (!existing || existing.accountStatus === "deleted") throw fail(404, "Usuário não encontrado.");
        if (hasDisplayName && existing.role === "administrador" && req.session.role !== "administrador") {
          throw fail(403, "Somente administradores podem alterar o nome de um administrador.");
        }
        if (hasEmail && existing.role === "administrador" && req.session.role !== "administrador") {
          throw fail(403, "Somente administradores podem alterar o e-mail de um administrador.");
        }

        const fields = {};
        const unset = {};
        if (hasDisplayName) Object.assign(fields, {
          displayName: body.displayName.trim(), displayNameChangedBy: req.session.username, displayNameChangedAt: new Date()
        });
        if (hasEmail) {
          const emailChanged = email !== (existing.emailKey || existing.email || "");
          const other = await users.findOne({ emailKey: email }, { session });
          if (other && other.username !== existing.username) throw fail(409, "Este e-mail já está vinculado a outra conta.");
          Object.assign(fields, {
            email, emailKey: email, emailChangedBy: req.session.username, emailChangedAt: new Date()
          });
          Object.assign(unset, {
            passwordResetHash: "", passwordResetExpiresAt: "", passwordResetSentAt: "", passwordResetRequestedAt: ""
          });
          if (emailChanged) await passwordResetRequests.updateOne({ _id: existing.username, status: "pending" }, {
            $set: { status: "cancelled", cancelledAt: new Date(), cancelledBy: req.session.username },
            $unset: { code: "", codeHash: "" }
          }, { session });
        }
        if (hasRole) {
          if (existing.role === "administrador" && req.session.role !== "administrador") {
            throw fail(403, "Somente administradores podem alterar o perfil de um administrador.");
          }
          if (existing.role === "fornecedor") throw fail(400, "Não é possível alterar o perfil de um fornecedor.");
          if (!["solicitador", "comprador"].includes(body.role)) {
            throw fail(400, "Perfil inválido. Apenas 'solicitador' ou 'comprador' são permitidos.");
          }
          Object.assign(fields, { role: body.role, roleChangedBy: req.session.username, roleChangedAt: new Date() });
          if (body.role === "solicitador") {
            fields.departmentIds = validateDepartmentIds(body.departmentIds === undefined ? existing.departmentIds : body.departmentIds);
            await reserveDepartments(db, fields.departmentIds, session);
          } else {
            fields.departmentIds = [];
          }
        } else if (hasDepartments) {
          if (existing.role !== "solicitador") throw fail(400, "Somente solicitadores podem ter departamentos vinculados.");
          fields.departmentIds = validateDepartmentIds(body.departmentIds);
          await reserveDepartments(db, fields.departmentIds, session);
        }

        const result = await users.findOneAndUpdate(
          { username: existing.username, role: existing.role },
          { $set: fields, ...(hasEmail ? { $unset: unset } : {}) },
          { returnDocument: "after", projection: { _id: 0, passwordHash: 0 }, session }
        );
        if (!result) throw fail(409, "Usuário alterado. Atualize e tente novamente.");
        return result;
      });
    } catch (error) {
      if (error.code === 11000) throw fail(409, "Este e-mail já está vinculado a outra conta.");
      throw error;
    }

    res.json({
      username: updated.username, displayName: updated.displayName || updated.username, email: updated.email || "", role: updated.role,
      departmentIds: updated.departmentIds || []
    });
  }));
  app.patch("/api/users/:username/email", authenticate, allow("comprador"), wrap(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const existing = await users.findOne({ username: req.params.username });
    if (!existing || existing.accountStatus === "deleted") throw fail(404, "Usuário não encontrado.");
    if (existing.role === "administrador" && req.session.role !== "administrador") throw fail(403, "Somente administradores podem alterar o e-mail de um administrador.");
    let updated;
    try {
      updated = await users.findOneAndUpdate({ username: existing.username, role: existing.role }, {
        $set: { email, emailKey: email, emailChangedBy: req.session.username, emailChangedAt: new Date() },
        $unset: { passwordResetHash: "", passwordResetExpiresAt: "", passwordResetSentAt: "" }
      }, { returnDocument: "after" });
    } catch (error) {
      if (error.code === 11000) throw fail(409, "Este e-mail já está vinculado a outra conta.");
      throw error;
    }
    if (!updated) throw fail(409, "Usuário alterado. Atualize e tente novamente.");
    if (email !== (existing.emailKey || existing.email || "")) {
      await passwordResetRequests.updateOne({ _id: existing.username, status: "pending" }, {
        $set: { status: "cancelled", cancelledAt: new Date(), cancelledBy: req.session.username },
        $unset: { code: "", codeHash: "" }
      });
      await users.updateOne({ username: existing.username }, { $unset: { passwordResetRequestedAt: "" } });
    }
    res.json({ username: updated.username, email: updated.email });
  }));
  app.patch("/api/users/:username/role", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { role, departmentIds } = req.body || {};
    const existing = await users.findOne({ username: req.params.username });
    if (!existing || existing.accountStatus === "deleted") throw fail(404, "Usuário não encontrado.");
    if (existing.role === "administrador" && req.session.role !== "administrador") {
      throw fail(403, "Somente administradores podem alterar o perfil de um administrador.");
    }
    if (existing.role === "fornecedor") {
      throw fail(400, "Não é possível alterar o perfil de um fornecedor.");
    }
    if (!["solicitador", "comprador"].includes(role)) {
      return res.status(400).json({ error: "Perfil inválido. Apenas 'solicitador' ou 'comprador' são permitidos." });
    }
    const updated = await transaction(db, async (session) => {
      const fields = { role, roleChangedBy: req.session.username, roleChangedAt: new Date() };
      if (role === "solicitador") {
        const selected = validateDepartmentIds(departmentIds === undefined ? existing.departmentIds : departmentIds);
        fields.departmentIds = selected;
        if (selected.length > 0) {
          await reserveDepartments(db, selected, session);
        }
      } else if (role === "comprador") {
        fields.departmentIds = [];
      }
      const result = await users.findOneAndUpdate(
        { username: existing.username },
        { $set: fields },
        { returnDocument: "after", projection: { _id: 0, passwordHash: 0 }, session }
      );
      if (!result) throw fail(409, "Usuário alterado. Atualize e tente novamente.");
      return result;
    });
    res.json({ username: updated.username, role: updated.role, departmentIds: updated.departmentIds || [] });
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
      } else if (decision === "approved" && user.role === "fornecedor") {
        if (departmentIds !== undefined) throw fail(400, "Não é possível alterar departamentos nesta decisão.");
        const supplier = await reserveRecord(db, "suppliers", { code: user.supplierCode }, session);
        if (!supplier) throw fail(400, "Cadastre o fornecedor com o CPF ou CNPJ correspondente antes de aprovar o representante.");
        if (user.supplierContact) {
          const contact = supplierContactFields(user.supplierContact);
          const result = await db.collection("suppliers").updateOne({ id: supplier.id, code: user.supplierCode }, { $set: contact }, { session });
          if (!result.matchedCount) throw fail(409, "Fornecedor alterado ou removido. Atualize a lista.");
        }
      } else if (departmentIds !== undefined && (user.role !== "solicitador" || decision !== "approved")) {
        throw fail(400, "Não é possível alterar departamentos nesta decisão.");
      }
      const result = await users.findOneAndUpdate(filter, { $set: fields }, { returnDocument: "after", projection: { _id: 0, passwordHash: 0 }, session });
      if (!result) throw fail(409, "Cadastro indisponível ou já avaliado. Atualize a lista.");
      return result;
    });
    res.json({ username: updated.username, accountStatus: updated.accountStatus });
  }));
  app.get(["/api/orders", "/api/delivery-orders"], identify, wrap(async (req, res) => {
    let filter = {};
    let projection = orderProjection;
    if (req.path === "/api/delivery-orders") {
      if (!req.session) return res.status(401).json({ error: "Entre na sua conta para consultar os endereços de entrega." });
      filter = { status: "em aberto", pedidoPai: { $ne: true }, identificado: true,
        tipo_documento: { $in: ["AF", "OS"] }, AF: { $exists: true, $ne: "" },
        codigo_documento: { $exists: true, $ne: "" } };
      if (req.session.role === "solicitador") filter.departmentId = { $in: req.session.departmentIds };
      if (req.session.role === "fornecedor") filter.codigo_fornecedor = req.session.supplierCode;
    } else if (!req.session || isSupplierShareCode(req.query.code) ||
      (typeof req.query.code === "string" && /^[a-f0-9]{64}$/i.test(req.query.code))) {
      const shortCode = isSupplierShareCode(req.query.code);
      if (!shortCode && (typeof req.query.code !== "string" || !/^(?:[a-f0-9]{16}|[a-f0-9]{32}|[a-f0-9]{64})$/i.test(req.query.code))) {
        return res.status(400).json({ error: "Informe um código de consulta válido." });
      }
      const code = shortCode ? req.query.code : req.query.code.toLowerCase();
      if (shortCode || code.length === 64) {
        const supplier = await db.collection("suppliers").findOne({ shareCode: code }, { projection: { _id: 0, code: 1 } });
        if (!supplier) return res.json([]);
        filter = { status: released, pedidoPai: { $ne: true }, codigo_fornecedor: supplier.code };
      } else {
        filter = code.length === 32
          ? { status: released, codigo_publico: code }
          : { status: released, codigo_fornecedor: code, codigo_publico: { $exists: false } };
      }
      projection = { _id: 0, comentarios: 0, cancelamentos: 0, notificationFollowers: 0, notificationMuted: 0,
        notificationFollowStarts: 0, notificationMuteStarts: 0, creatorName: 0, pickupRequired: 0, pickupLocation: 0 };
      if (req.session?.role === "solicitador") Object.assign(filter, orderAccess(req.session));
    } else {
      filter = orderAccess(req.session);
    }
    const result = (await orders.find(filter, { projection }).sort({ id: -1 }).toArray()).map(finalizedOrder);
    const completionDateFromComments = (comments) => [...(comments || [])].reverse()
      .find((comment) => typeof comment.texto === "string" && comment.texto.startsWith("Pedido concluído por "))?.data;
    const legacyCompletionDates = new Map();
    if (req.query.code) {
      const missingCompletionIds = result.filter((order) => order.status === "concluido" && !order.completedAt)
        .map((order) => order.id);
      if (missingCompletionIds.length) {
        const legacyOrders = await orders.find({ id: { $in: missingCompletionIds } }, {
          projection: { _id: 0, id: 1, comentarios: 1 }
        }).toArray();
        legacyOrders.forEach((order) => {
          const date = completionDateFromComments(order.comentarios);
          if (date) legacyCompletionDates.set(order.id, date);
        });
      }
    }
    const creatorByOrder = new Map();
    const departmentById = new Map();
    if (req.session && !req.query.code && result.length) {
      const missingCreatorIds = result.filter((order) => !order.creatorName).map((order) => order.id);
      if (missingCreatorIds.length) {
        const records = await orders.find({ id: { $in: missingCreatorIds } }, {
          projection: { _id: 0, id: 1, notificationFollowers: 1 }
        }).toArray();
        const usernames = [...new Set(records.map((order) => order.notificationFollowers?.[0]).filter(Boolean))];
        const creators = usernames.length ? await users.find({ username: { $in: usernames } }, {
          projection: { _id: 0, username: 1, displayName: 1, role: 1 }
        }).toArray() : [];
        const names = new Map(creators.map((creator) => [creator.username, creatorLabel(creator)]));
        records.forEach((order) => {
          const creatorName = names.get(order.notificationFollowers?.[0]);
          if (creatorName) creatorByOrder.set(order.id, creatorName);
        });
      }
      const missingDepartmentIds = [...new Set(result.filter((order) => !order.departmentName && order.departmentId)
        .map((order) => order.departmentId))];
      if (missingDepartmentIds.length) {
        const records = await departments.find({ id: { $in: missingDepartmentIds } }, {
          projection: { _id: 0, id: 1, name: 1 }
        }).toArray();
        records.forEach((department) => departmentById.set(department.id, department.name));
      }
    }
    const ids = [...new Set(result.map((order) => order.deliveryLocationId).filter(Boolean))];
    const locations = ids.length ? await db.collection("deliveryLocations").find({ id: { $in: ids } }, {
      projection: { _id: 0, id: 1, name: 1, description: 1 }
    }).toArray() : [];
    const byId = new Map(locations.map((location) => [location.id, location]));
    const itemIds = [...new Set(result.flatMap((order) => (order.itens || []).map((item) => item.catalogItemId)).filter(Boolean))];
    const products = itemIds.length ? await db.collection("catalogItems").find({ id: { $in: itemIds } }, {
      projection: { _id: 0, id: 1, description: 1 }
    }).toArray() : [];
    const descriptions = new Map(products.map((item) => [item.id, item.description]));
    const parentIds = result.filter((order) => order.pedidoPai).map((order) => order.id);
    const children = parentIds.length ? (await orders.find({ pedidoPaiId: { $in: parentIds },
      ...(req.session?.role === "solicitador" ? orderAccess(req.session) : {}) }, {
      projection: { _id: 0, id: 1, pedidoPaiId: 1, fornecedor: 1, status: 1, total: 1,
        valor_entregue: 1, valor_aberto: 1, desdobros: 1, itens: 1 }
    }).sort({ id: 1 }).toArray()).map(finalizedOrder) : [];
    const summaryOf = (parentId) => children.filter((child) => child.pedidoPaiId === parentId)
      .map(({ itens, ...child }) => child);
    const groupStatus = (list) => !list.length || list.every((child) => child.status === "pendente") ? "pendente"
      : list.every((child) => child.status === "indeferido") ? "indeferido"
        : list.every((child) => child.status === "concluido") ? "concluido" : "em aberto";
    res.json(result.map((order) => {
      const location = byId.get(order.deliveryLocationId);
      const list = order.pedidoPai ? summaryOf(order.id) : [];
      const sum = (field) => Number(list.reduce((total, child) => total + (child[field] || 0), 0).toFixed(2));
      const creatorName = order.creatorName || creatorByOrder.get(order.id);
      const departmentName = order.departmentName || departmentById.get(order.departmentId);
      const completedAt = order.completedAt || completionDateFromComments(order.comentarios) || legacyCompletionDates.get(order.id);
      const extra = order.pedidoPai ? { subPedidosDetalhes: list, status: groupStatus(list),
        ...(list.length ? { total: sum("total"), valor_entregue: sum("valor_entregue"), valor_aberto: sum("valor_aberto") } : {}) } : {};
      const itens = order.itens?.map((item) => {
        const fullDescription = descriptions.get(item.catalogItemId);
        return fullDescription ? { ...item, fullDescription } : item;
      });
      return { ...order, ...(completedAt ? { completedAt } : {}), ...(itens ? { itens } : {}),
        ...(creatorName ? { creatorName } : {}), ...(departmentName ? { departmentName } : {}),
        ...extra, deliveryLocation: location ? { name: location.name, description: location.description } : null };
    }));
  }));
  const makeComments = (comments, session) => comments.map((texto) => ({
    texto, autor: session.username, autor_nome: session.displayName, autor_tipo: session.role, data: new Date().toISOString(),
    ...eventFields(session)
  }));
  const roleNames = { solicitador: "Solicitador", comprador: "Comprador", administrador: "Administrador", fornecedor: "Fornecedor" };
  const actor = (session) => `${session.displayName} (${roleNames[session.role]})`;
  const systemComment = (texto, session, category) => ({ tipo: "sistema", autor: "Sistema", texto, data: new Date().toISOString(),
    ...eventFields(session),
    ...(category ? { categoria: category } : {}) });
  const orderCreatedComment = () => ({
    tipo: "sistema", autor: "Sistema", texto: "Pedido criado. Acompanhe as atualizações deste pedido nesta caixa de notificações.",
    data: new Date().toISOString(), notificationId: crypto.randomUUID()
  });
  const formatDate = (date) => /^\d{4}-\d{2}-\d{2}$/.test(date || "") ? date.split("-").reverse().join("/") : "não informado";
  const cancellationDateFormatter = new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit", month: "long", year: "numeric", timeZone: "UTC"
  });
  const deadlineComment = (previous, next, session) =>
    systemComment(`Prazo de entrega alterado de ${formatDate(previous)} para ${formatDate(next)} por ${actor(session)}.`, session,
      session.role === "fornecedor" ? "fornecedor" : undefined);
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
  const generateShareCode = async (session) => {
    let code;
    do {
      const hash = crypto.createHash("sha256").update(crypto.randomBytes(16)).digest("hex");
      code = hash.substring(0, 8).toUpperCase();
    } while (await orders.findOne({ codigo_compartilhamento: code }, { session }));
    return code;
  };
  app.post("/api/orders", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
    let order;
    try { order = validateOrder(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
    if (!order.fields.tipo_documento) return res.status(400).json({ error: "Selecione AF ou OS." });
    if (order.fields.pickupRequired) return res.status(400).json({ error: "A coleta só pode ser configurada em AFs ou OSs identificadas." });
    const created = await writeOrder(() => transaction(db, async (session) => {
      const binding = await catalogs.validateOrder(order.fields, req.body, req.session, session);
      const counter = await db.collection("counters").findOneAndUpdate(
        { _id: "orders" }, { $inc: { value: 1 } }, { upsert: true, returnDocument: "after", session }
      );
      const comps = await users.find({ role: "comprador", accountStatus: "approved" }, { projection: { username: 1 }, session }).toArray();
      const compradores = comps.map((u) => u.username);
      const followers = [...new Set([req.session.username, ...compradores])];
      const record = {
        id: `PED-${String(counter.value).padStart(6, "0")}`, ...order.fields, ...binding, status: "pendente",
        creatorName: creatorLabel(req.session),
        comentarios: [...makeComments(order.comments, req.session),
          ...(req.session.role === "solicitador" ? [orderCreatedComment()] : [])],
        notificationFollowers: followers,
        notificationFollowStarts: Object.fromEntries(followers.map((f) => [followKey(f), 0])), versao: 1
      };
      const { code, codes } = documentFields(record);
      if (code) Object.assign(record, { codigo_documento: code, codigos_documento: codes });
      await orders.insertOne(record, { session });
      return record;
    }));
    delete created._id;
    delete created.notificationFollowers;
    delete created.notificationFollowStarts;
    res.status(201).json(created);
  }));
  app.post("/api/order-groups", authenticate, allow("solicitador", "comprador"), wrap(async (req, res) => {
    const body = req.body || {};
    if (typeof body.tenderId !== "string" || !Array.isArray(body.itens) || !body.itens.length || body.itens.length > 500) {
      return res.status(400).json({ error: "Informe a licitação e os itens do pedido." });
    }
    if (body.itens.some((item) => !Number.isSafeInteger(item?.quantidade))) {
      return res.status(400).json({ error: "Informe quantidades inteiras para os itens do pregão." });
    }
    const created = await transaction(db, async (session) => {
      const tender = await db.collection("tenders").findOne({ id: body.tenderId }, { session });
      if (!tender) throw fail(400, "Licitação não encontrada.");
      if (req.session.role === "solicitador" && !(req.session.departmentIds || []).includes(body.departmentId)) {
        throw fail(403, "O departamento não está vinculado à sua conta.");
      }
      if (Array.isArray(tender.departmentIds) && tender.departmentIds.length && !tender.departmentIds.includes(body.departmentId)) {
        throw fail(403, "Este departamento não possui acesso ao pregão.");
      }
      const groups = new Map();
      const catalogItems = new Map();
      for (const raw of body.itens) {
        const entry = tender.items.find((candidate) => (candidate.id || candidate.itemId) === raw?.tenderItemId);
        if (!entry || !entry.supplierCode) throw fail(400, "Regularize o vencedor e o preço da licitação antes de usar este item.");
        if (!catalogItems.has(entry.itemId)) {
          catalogItems.set(entry.itemId, await reserveRecord(db, "catalogItems", { id: entry.itemId }, session));
        }
        const itemType = catalogItems.get(entry.itemId)?.itemType;
        if (!["material", "servico", "patrimonio"].includes(itemType)) {
          throw fail(400, `Classifique o item "${entry.description}" como material, serviço ou patrimônio no cadastro antes de criar o pedido.`);
        }
        const documentType = itemType === "servico" ? "OS" : "AF";
        const key = JSON.stringify([entry.supplierCode, documentType]);
        if (!groups.has(key)) groups.set(key, { code: entry.supplierCode, name: entry.supplierName, documentType, itens: [], itemTypes: [] });
        groups.get(key).itens.push(raw);
        groups.get(key).itemTypes.push(itemType);
      }
      const legacyDesdobros = body.desdobrosAF === undefined && body.desdobrosOS === undefined ? body.desdobros : undefined;
      const desdobrosByType = {};
      for (const type of ["AF", "OS"]) {
        const required = [...groups.values()].some((group) => group.documentType === type);
        const value = body[`desdobros${type}`] ?? (required ? legacyDesdobros : undefined);
        if (!required && (value === undefined || (Array.isArray(value) && !value.length))) {
          desdobrosByType[type] = [];
          continue;
        }
        try { desdobrosByType[type] = validateDesdobros(value); }
        catch (error) { throw fail(400, `Desdobros ${type}: ${error.message}`); }
      }
      const nextId = async () => {
        const counter = await db.collection("counters").findOneAndUpdate(
          { _id: "orders" }, { $inc: { value: 1 } }, { upsert: true, returnDocument: "after", session }
        );
        return `PED-${String(counter.value).padStart(6, "0")}`;
      };
      const comps = await users.find({ role: "comprador", accountStatus: "approved" }, { projection: { username: 1 }, session }).toArray();
      const compradores = comps.map((u) => u.username);
      const followers = [...new Set([req.session.username, ...compradores])];
      const parentId = await nextId();
      const children = [];
      for (const group of groups.values()) {
        let validated;
        try {
          validated = validateOrder({ ...body, AF: "", tipo_documento: group.documentType, desdobros: desdobrosByType[group.documentType],
            codigo_fornecedor: group.code, fornecedor: group.name, itens: group.itens });
        } catch (error) { throw fail(400, error.message); }
        const binding = await catalogs.validateOrder(validated.fields, { ...body, itens: group.itens }, req.session, session);
        validated.fields.itens.forEach((item, index) => { item.itemType = group.itemTypes[index]; });
        children.push({
          id: await nextId(), ...validated.fields, ...binding, status: "pendente", pedidoPaiId: parentId,
          creatorName: creatorLabel(req.session),
          comentarios: makeComments(validated.comments, req.session), notificationFollowers: followers,
          notificationFollowStarts: Object.fromEntries(followers.map((f) => [followKey(f), 0])), versao: 1
        });
      }
      const first = children[0];
      const itens = children.flatMap((child) => child.itens.map((item) => ({ ...item, fornecedor: child.fornecedor, subPedidoId: child.id })))
        .map((item, index) => ({ ...item, codigo: index + 1 }));
      const parent = {
        id: parentId, pedidoPai: true, subPedidos: children.map((child) => child.id),
        data: first.data, data_entrega: first.data_entrega, descricao: first.descricao, fornecedor: "", codigo_fornecedor: "",
        tipo_documento: new Set(children.map((child) => child.tipo_documento)).size === 1 ? first.tipo_documento : "",
        AF: "", deliveryLocationId: first.deliveryLocationId,
        desdobrosAF: desdobrosByType.AF, desdobrosOS: desdobrosByType.OS,
        desdobros: [...new Set([...desdobrosByType.AF, ...desdobrosByType.OS])],
        departmentId: first.departmentId, departmentName: first.departmentName, tenderName: first.tenderName,
        ...recalculateOrder(itens), status: "pendente",
        creatorName: creatorLabel(req.session),
        comentarios: req.session.role === "solicitador" ? [orderCreatedComment()] : [],
        notificationFollowers: followers,
        notificationFollowStarts: Object.fromEntries(followers.map((f) => [followKey(f), 0])), versao: 1
      };
      await orders.insertOne(parent, { session });
      await orders.insertMany(children, { session });
      return { parent, children };
    });
    const clean = ({ _id, notificationFollowers, notificationFollowStarts, ...rest }) => rest;
    res.status(201).json({ ...clean(created.parent), subPedidosDetalhes: created.children.map(clean) });
  }));
  app.put("/api/orders/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    let order;
    try { order = validateOrder(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
    if (!Number.isSafeInteger(req.body.versao) || req.body.versao < 1) return res.status(400).json({ error: "Versão inválida." });
    const filter = { id: req.params.id, versao: req.body.versao };
    const updated = await writeOrder(() => transaction(db, async (session) => {
      const current = await orders.findOne(filter, { session });
      if (!current) throw fail(409, "Pedido alterado ou removido. Recarregue a página antes de salvar.");
      const pickupWasProvided = Object.hasOwn(req.body, "pickupRequired") || Object.hasOwn(req.body, "pickupLocation");
      if (!pickupWasProvided) {
        order.fields.pickupRequired = Boolean(current.pickupRequired);
        order.fields.pickupLocation = current.pickupLocation || null;
      } else if (order.fields.pickupRequired &&
          (!current.identificado || !["AF", "OS"].includes(current.tipo_documento))) {
        throw fail(400, "A coleta só pode ser configurada em AFs ou OSs identificadas.");
      }
      if (!current.tenderId) {
        if (order.fields.codigo_fornecedor) {
          await reserveRecord(db, "suppliers", { code: order.fields.codigo_fornecedor }, session);
        }
        if (order.fields.deliveryLocationId) {
          const location = await reserveRecord(db, "deliveryLocations", { id: order.fields.deliveryLocationId }, session);
          if (!location && order.fields.deliveryLocationId !== current.deliveryLocationId) throw fail(400, "Local de entrega não encontrado.");
        }
      }
      if (current.origem === "dispensa") throw fail(400, "A dispensa deve ser avaliada nos seus detalhes.");
      if (current.pedidoPai) throw fail(400, "Edite os sub-pedidos individualmente.");
      const issuedDocument = current.identificado && ["AF", "OS"].includes(current.tipo_documento);
      if (issuedDocument && (order.fields.itens.length < current.itens.length ||
          current.itens.some((item, index) => {
            const next = order.fields.itens[index];
            const raw = req.body.itens[index];
            return !next || item.descricao !== next.descricao ||
              (current.tenderId && (item.tenderItemId || item.catalogItemId) !== (raw.tenderItemId || raw.catalogItemId));
          }))) {
        throw fail(400, "Os itens cadastrados da AF/OS não podem ser renomeados ou removidos nesta edição.");
      }
      if (current.dispensaId) {
        if (current.desdobroFormalizacao !== undefined &&
            (order.fields.desdobros.length !== 1 || order.fields.desdobros[0] !== current.desdobroFormalizacao)) {
          throw fail(400, "O desdobro desta AF/OS de dispensa não pode ser alterado após a formalização.");
        }
        if (current.itens.length !== order.fields.itens.length) {
          throw fail(400, "Os itens de uma AF/OS de dispensa não podem ser adicionados ou removidos nesta edição.");
        }
        order.fields.itens = order.fields.itens.map((item, index) => ({
          ...current.itens[index], ...item, codigo: current.itens[index].codigo
        }));
        const expectedType = current.tipo_documento;
        if (!["AF", "OS"].includes(expectedType) || current.itens.some((item) => item.itemType &&
            (item.itemType === "servico" ? "OS" : "AF") !== expectedType) || order.fields.tipo_documento !== expectedType) {
          throw fail(400, "O tipo do documento de dispensa deve corresponder aos itens formalizados.");
        }
      }
      if (current.status === "concluido" && (current.itens.length !== order.fields.itens.length ||
          current.itens.some((item, index) => item.quantidade !== order.fields.itens[index]?.quantidade ||
            item.quantidade_entregue !== order.fields.itens[index]?.quantidade_entregue))) {
        throw fail(409, "As quantidades de um pedido finalizado não podem ser alteradas nesta edição.");
      }
      if ((current.cancelamentos || []).length && current.codigo_fornecedor !== order.fields.codigo_fornecedor) {
        throw fail(409, "Não é possível alterar o fornecedor de um pedido com histórico de cancelamento.");
      }
      const protectedItems = (current.cancelamentos || []).some((entry) => ["pendente", "aprovado"].includes(entry.status));
      if (protectedItems && (current.itens.length !== order.fields.itens.length || current.itens.some((item, index) => {
        const next = order.fields.itens[index];
        const raw = req.body.itens[index];
        return !next || item.quantidade !== next.quantidade || item.quantidade_entregue !== next.quantidade_entregue ||
          item.valor_unitario !== next.valor_unitario || (!current.tenderId && item.descricao !== next.descricao) ||
          (current.tenderId && (item.tenderItemId || item.catalogItemId) !== (raw.tenderItemId || raw.catalogItemId));
      }))) throw fail(409, "Itens com solicitações de cancelamento pendentes ou aprovadas não podem ser alterados nesta edição.");
      if (current.identificado && (!order.fields.tipo_documento || !order.fields.AF)) {
        throw fail(400, "Informe o tipo e o número da AF ou OS para este pedido.");
      }
      if (current.tenderId) Object.assign(order.fields, await catalogs.validateOrder(order.fields, req.body, req.session, session, current));
      else if (req.body.tenderId || (req.body.departmentId !== undefined && !issuedDocument)) {
        throw fail(400, "Pedidos antigos não podem ser vinculados nesta edição.");
      } else if (req.body.departmentId !== undefined) {
        validateDepartmentIds([req.body.departmentId]);
        await reserveDepartments(db, [req.body.departmentId], session);
        const department = await db.collection("departments").findOne({ id: req.body.departmentId }, { session });
        if (!department) throw fail(400, "Departamento não encontrado.");
        Object.assign(order.fields, { departmentId: department.id, departmentName: department.name });
      }
      if (issuedDocument) {
        current.itens.forEach((item, index) => { order.fields.itens[index].descricao = item.descricao; });
      }
      if (protectedItems) {
        order.fields.itens.forEach((item, index) => {
          for (const key of ["quantidade_cancelada", "quantidade_devolvida"]) {
            if (current.itens[index][key] !== undefined) item[key] = current.itens[index][key];
          }
        });
        Object.assign(order.fields, recalculateOrder(order.fields.itens));
      }
      const comments = makeComments(order.comments, req.session);
      if (current.data_entrega !== order.fields.data_entrega) comments.push(deadlineComment(current.data_entrega, order.fields.data_entrega, req.session));
      if (!comments.length && Object.entries(order.fields).some(([field, value]) => !isDeepStrictEqual(current[field], value))) {
        comments.push(systemComment(`Pedido atualizado por ${actor(req.session)}.`, req.session));
      }
      const update = { $set: order.fields, $inc: { versao: 1 } };
      if (comments.length) Object.assign(update, participationUpdate(req.session));
      const { code, codes } = documentFields(order.fields, current);
      if (code) Object.assign(update.$set, { codigo_documento: code, codigos_documento: codes });
      else update.$unset = { codigo_documento: "", codigos_documento: "" };
      if (comments.length) update.$push = { comentarios: { $each: comments } };
      if (current.dispensaId) {
        const parent = await orders.findOne({ id: current.dispensaId, origem: "dispensa" }, { session });
        if (!parent) throw fail(409, "Dispensa vinculada não encontrada. Atualize a página.");
        const supplier = await db.collection("suppliers").findOne({ code: order.fields.codigo_fornecedor }, { session });
        const identifier = `${order.fields.data.slice(0, 4)}-${order.fields.tipo_documento}-${order.fields.AF.replace(/^0+(?=\d)/, "")}`;
        let linkedItems = 0;
        const parentItems = parent.itens.map((item) => {
          if (item.formalizacaoId !== current.id) return item;
          const childItem = order.fields.itens.find((entry) => entry.codigo === item.codigo);
          if (!childItem) throw fail(409, "Os itens da AF/OS não correspondem à dispensa vinculada.");
          linkedItems++;
          const updatedItem = {
            ...item, descricao: childItem.descricao, quantidade: childItem.quantidade,
            quantidade_entregue: childItem.quantidade_entregue, finalPrice: childItem.valor_unitario,
            formalizacaoTipo: order.fields.tipo_documento, formalizacaoIdentificador: identifier,
            supplierName: order.fields.fornecedor
          };
          if (supplier) updatedItem.supplierId = supplier.id;
          else delete updatedItem.supplierId;
          return updatedItem;
        });
        if (linkedItems !== order.fields.itens.length) {
          throw fail(409, "Os itens da AF/OS não correspondem à dispensa vinculada.");
        }
        const desdobrosAF = current.desdobroFormalizacao === undefined && order.fields.tipo_documento === "AF"
          ? order.fields.desdobros : parent.desdobrosAF || [];
        const desdobrosOS = current.desdobroFormalizacao === undefined && order.fields.tipo_documento === "OS"
          ? order.fields.desdobros : parent.desdobrosOS || [];
        const desdobros = current.desdobroFormalizacao === undefined
          ? [...new Set([...desdobrosAF, ...desdobrosOS])] : parent.desdobros || [];
        const parentUpdate = await orders.updateOne({ id: parent.id, versao: parent.versao, origem: "dispensa" }, {
          $set: { ...recalculateOrder(parentItems), desdobrosAF, desdobrosOS,
            desdobros },
          $inc: { versao: 1 },
          $push: { comentarios: systemComment(`AF/OS ${order.fields.tipo_documento} ${order.fields.AF} atualizada por ${actor(req.session)}.`, req.session) },
          ...participationUpdate(req.session)
        }, { session });
        if (!parentUpdate.matchedCount) throw fail(409, "Dispensa alterada. Atualize a página.");
      }
      const result = await orders.findOneAndUpdate(filter, update, { returnDocument: "after", projection: orderProjection, session });
      if (!result) throw fail(409, "Pedido alterado ou removido. Recarregue a página antes de salvar.");
      return result;
    }));
    res.json(updated);
  }));
  app.delete("/api/orders/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { versao } = req.body || {};
    if (!Number.isSafeInteger(versao) || versao < 1) throw fail(400, "Versão inválida.");
    await transaction(db, async (session) => {
      const filter = { id: req.params.id, versao };
      const current = await orders.findOne(filter, { session });
      if (!current) throw fail(409, "Pedido alterado ou removido. Recarregue a página.");
      if (current.pedidoPai) throw fail(409, "Exclua os sub-pedidos individualmente.");
      if (current.origem === "dispensa") {
        throw fail(409, "Dispensas não podem ser excluídas nesta operação.");
      }
      if (current.dispensaId && (!current.identificado || current.tipo_documento !== "AF")) {
        throw fail(409, "Somente AFs identificadas geradas por dispensa podem ser excluídas nesta operação.");
      }
      await assertOrderDeletable(db, current, session);
      if (current.dispensaId) {
        const parent = await orders.findOne({ id: current.dispensaId, origem: "dispensa" }, { session });
        if (!parent) throw fail(409, "Dispensa vinculada não encontrada. Atualize a página.");
        const childCodes = new Set((current.itens || []).map((item) => item.codigo));
        const linkedItems = parent.itens.filter((item) => item.formalizacaoId === current.id);
        if (!childCodes.size || childCodes.size !== current.itens.length || linkedItems.length !== childCodes.size ||
            linkedItems.some((item) => !childCodes.has(item.codigo))) {
          throw fail(409, "Os itens da AF não correspondem à dispensa vinculada. Atualize a página.");
        }
        const parentItems = parent.itens.map((item) => {
          if (item.formalizacaoId !== current.id) return item;
          const restored = { ...item };
          for (const field of ["formalizacaoId", "formalizacaoIdentificador", "formalizacaoTipo",
            "supplierId", "supplierName", "finalPrice", "desdobroFormalizacao"]) {
            delete restored[field];
          }
          return restored;
        });
        const parentUpdate = await orders.updateOne({ id: parent.id, versao: parent.versao, origem: "dispensa" }, {
          $set: { ...recalculateOrder(parentItems), status: "aprovado" },
          $inc: { versao: 1 },
          $push: { comentarios: systemComment(`AF ${current.AF} removida por ${actor(req.session)}.`, req.session) },
          ...participationUpdate(req.session)
        }, { session });
        if (!parentUpdate.matchedCount) throw fail(409, "Dispensa alterada. Atualize a página.");
      }
      if (current.tenderId) await catalogs.lock(current.tenderId, session);
      const result = await orders.deleteOne(filter, { session });
      if (!result.deletedCount) throw fail(409, "Pedido alterado ou removido. Recarregue a página.");
      await db.collection("issuedDocuments").deleteOne({ _id: current.id }, { session });
      if (current.pedidoPaiId) {
        const parent = await orders.findOne({ id: current.pedidoPaiId, pedidoPai: true }, { session });
        const remaining = (parent?.subPedidos || []).filter((id) => id !== current.id);
        if (parent && !remaining.length) await orders.deleteOne({ id: parent.id }, { session });
        else if (parent) {
          const itens = parent.itens.filter((item) => item.subPedidoId !== current.id).map((item, index) => ({ ...item, codigo: index + 1 }));
          await orders.updateOne({ id: parent.id }, { $set: { subPedidos: remaining, itens, ...recalculateOrder(itens) }, $inc: { versao: 1 } }, { session });
        }
      }
      await db.collection("notificationReads").deleteMany({ orderId: current.id }, { session });
    });
    res.status(204).end();
  }));
  app.patch("/api/orders/:id/status", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { status, versao, data_entrega, cancelledAt } = req.body || {};
    if (!["em aberto", "concluido", "indeferido", "cancelado"].includes(status) || !Number.isSafeInteger(versao) || versao < 1) {
      return res.status(400).json({ error: "Status ou versão inválidos." });
    }
    if (status === "cancelado") {
      const parsed = typeof cancelledAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(cancelledAt)
        ? new Date(`${cancelledAt}T00:00:00Z`) : new Date(NaN);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== cancelledAt) {
        return res.status(400).json({ error: "Informe uma data de cancelamento válida." });
      }
    } else if (cancelledAt !== undefined) {
      return res.status(400).json({ error: "A data de cancelamento só pode ser informada ao cancelar o pedido." });
    }
    if (data_entrega !== undefined) {
      const parsed = typeof data_entrega === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data_entrega)
        ? new Date(`${data_entrega}T00:00:00Z`) : new Date(NaN);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== data_entrega) {
        return res.status(400).json({ error: "Prazo inválido." });
      }
    }
    const filter = { id: req.params.id, versao };
    const updated = await writeOrder(() => transaction(db, async (session) => {
      const current = await orders.findOne(filter, { session });
      if (!current) return null;
      if (current.origem === "dispensa") throw fail(400, "A dispensa deve ser avaliada nos seus detalhes.");
      if (current.pedidoPai) throw fail(400, "Altere o status dos sub-pedidos individualmente.");
      if (status === "cancelado" && (!current.identificado || !["AF", "OS"].includes(current.tipo_documento))) {
        throw fail(400, "Somente AFs ou OSs identificadas podem ser canceladas.");
      }
      if (status === "cancelado" && current.status === "pendente") {
        throw fail(400, "Libere o pedido antes de cancelá-lo.");
      }
      if (data_entrega !== undefined && (current.status !== "pendente" || status !== "em aberto")) {
        throw fail(400, "O prazo só pode ser informado na liberação de um pedido pendente.");
      }
      const update = { $set: { status }, $inc: { versao: 1 } };
      if (status === "cancelado") update.$set.cancelledAt = cancelledAt;
      else update.$unset = { cancelledAt: "" };
      if (status === "concluido" && Array.isArray(current.itens) && current.itens.length) {
        try { Object.assign(update.$set, finalizeOrder(current.itens)); }
        catch (error) { throw fail(409, error.message); }
      }
      const cancellationDateChanged = status === "cancelado" && current.cancelledAt !== cancelledAt;
      if (current.status !== status || cancellationDateChanged) {
        if (current.status === "pendente" && !["em aberto", "indeferido"].includes(status)) {
          throw fail(400, "Libere o pedido como em aberto antes de concluí-lo.");
        }
        if (current.status === "indeferido" && status === "concluido") {
          throw fail(400, "Reabra o pedido antes de concluí-lo.");
        }
        if (current.status === "cancelado" && status === "concluido") {
          throw fail(400, "Reabra o pedido antes de concluí-lo.");
        }
        if (status === "indeferido" && !["pendente", "em aberto"].includes(current.status)) {
          throw fail(400, "Somente pedidos pendentes ou em aberto podem ser indeferidos.");
        }
        if (status !== "indeferido") {
          const tipo = req.body.tipo_documento === undefined ? current.tipo_documento : req.body.tipo_documento;
          const numero = req.body.AF === undefined ? current.AF : req.body.AF;
          if (!["AF", "OS"].includes(tipo) || typeof numero !== "string" || !/^\d{1,80}$/.test(numero.trim())) {
            throw fail(400, "Informe o tipo e o número da AF ou OS, usando apenas dígitos.");
          }
          let document;
          try { document = documentFields({ tipo_documento: tipo, AF: numero.trim(), data: current.data }, current); }
          catch (error) { throw fail(400, error.message); }
          Object.assign(update.$set, { tipo_documento: tipo, AF: numero.trim(), identificado: true, codigo_documento: document.code, codigos_documento: document.codes });
        }
        let event;
        if (status === "indeferido") {
          event = `Pedido indeferido por ${actor(req.session)}${current.tenderId ? "; saldo do pregão liberado." : "."}`;
        } else if (status === "cancelado") {
          const date = cancellationDateFormatter.format(new Date(`${cancelledAt}T00:00:00Z`));
          event = current.status === "cancelado"
            ? `Data de cancelamento atualizada para ${date} por ${actor(req.session)}.`
            : `${current.tipo_documento} ${current.AF} cancelada em ${date} por ${actor(req.session)}.`;
        } else {
          event = `Pedido ${status === "concluido" ? "concluído" : current.status === "pendente" ? "liberado" : "reaberto"} por ${actor(req.session)}.`;
        }
        const statusComment = systemComment(event, req.session);
        update.$push = { comentarios: statusComment };
        if (status === "concluido") update.$set.completedAt = statusComment.data;
        else if (current.status === "concluido" && status === "em aberto") update.$unset.completedAt = "";
        if (current.status === "pendente" && status === "em aberto") {
          update.$set.notificationReleaseEventId = statusComment.notificationId;
          if (data_entrega !== undefined) {
            update.$set.data_entrega = data_entrega;
            if (current.data_entrega !== data_entrega) {
              update.$push.comentarios = { $each: [deadlineComment(current.data_entrega, data_entrega, req.session), statusComment] };
            }
          }
          if (!current.codigo_compartilhamento) {
            update.$set.codigo_compartilhamento = await generateShareCode(session);
          }
        }
        Object.assign(update, participationUpdate(req.session));
        if (current.tenderId && (["indeferido", "cancelado"].includes(status) ||
            ["indeferido", "cancelado"].includes(current.status))) {
          if (status === "em aberto") {
            await catalogs.validateOrder(current, current, req.session, session, current, true);
          } else {
            await catalogs.lock(current.tenderId, session);
          }
        }
      }
      return orders.findOneAndUpdate(filter, update, { returnDocument: "after", projection: orderProjection, session });
    }));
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
    if (current.data_entrega !== data_entrega) {
      update.$push = { comentarios: deadlineComment(current.data_entrega, data_entrega, req.session) };
      Object.assign(update, participationUpdate(req.session));
    }
    const updated = await orders.findOneAndUpdate(filter, update, { returnDocument: "after", projection: orderProjection });
    if (!updated) return res.status(409).json({ error: "Pedido indisponível ou alterado. Atualize a página." });
    res.json(updated);
  }));
  app.patch("/api/orders/:id/delivery", authenticate, allow("fornecedor", "solicitador"), wrap(async (req, res) => {
    const { versao, itens } = req.body || {};
    if (!Number.isSafeInteger(versao) || versao < 1 || !Array.isArray(itens) || !itens.length || itens.length > 500) {
      throw fail(400, "Informe a versão e as quantidades entregues.");
    }
    const filter = { id: req.params.id, ...orderAccess(req.session), status: "em aberto", versao,
      ...(req.session.role === "solicitador" ? { identificado: true, tipo_documento: { $in: ["AF", "OS"] }, pedidoPai: { $ne: true } } : {}) };
    const current = await orders.findOne(filter);
    if (!current) throw fail(409, "Pedido indisponível ou alterado. Atualize a página.");
    if (!Array.isArray(current.itens) || current.itens.some((item) => !item || typeof item !== "object" ||
      (req.session.role === "fornecedor" && item.supplierCode && item.supplierCode !== req.session.supplierCode) ||
      (req.session.role === "fornecedor" && item.codigo_fornecedor && item.codigo_fornecedor !== req.session.supplierCode))) {
      throw fail(409, "Não é possível atualizar itens de fornecedores diferentes neste pedido.");
    }
    const hasTenderNumbers = (item) => Number.isSafeInteger(item.lot) && item.lot > 0 &&
      Number.isSafeInteger(item.number) && item.number > 0;
    const tender = current.tenderId && current.itens.some((item) => !hasTenderNumbers(item))
      ? await db.collection("tenders").findOne({ id: current.tenderId }) : null;
    const changes = new Map();
    for (const item of itens) {
      if (!item || !Number.isSafeInteger(item.codigo) || changes.has(item.codigo) ||
          !Number.isSafeInteger(item.quantidade_entregue)) {
        throw fail(400, "Informe itens distintos e quantidades entregues inteiras.");
      }
      changes.set(item.codigo, item.quantidade_entregue);
    }
    const comments = [];
    const itemCodes = new Set();
    const updatedItems = current.itens.map((item) => {
      if (!Number.isSafeInteger(item.codigo) || typeof item.quantidade !== "number" || !Number.isFinite(item.quantidade) ||
          typeof item.quantidade_entregue !== "number" || !Number.isFinite(item.quantidade_entregue) ||
          typeof item.valor_unitario !== "number" || !Number.isFinite(item.valor_unitario) ||
          itemCodes.has(item.codigo) || item.quantidade <= 0 || item.quantidade_entregue < 0 ||
          item.quantidade_entregue > item.quantidade || item.valor_unitario < 0) {
        throw fail(409, "Os itens deste pedido precisam ser regularizados antes da atualização.");
      }
      itemCodes.add(item.codigo);
      if (!changes.has(item.codigo)) return item;
      const delivered = changes.get(item.codigo);
      changes.delete(item.codigo);
      if (delivered < 0 || delivered + (item.quantidade_cancelada || 0) > item.quantidade + 1e-9) {
        throw fail(400, "A quantidade entregue não pode ultrapassar a quantidade não cancelada.");
      }
      if (delivered !== item.quantidade_entregue) {
        const tenderItem = Array.isArray(tender?.items)
          ? tender.items.find((entry) => (entry.id || entry.itemId) === (item.tenderItemId || item.catalogItemId)) : null;
        const numbers = hasTenderNumbers(item) ? item : tenderItem;
        const label = numbers && hasTenderNumbers(numbers)
          ? `Item ${numbers.number}, Lote ${numbers.lot}` : `Item do pedido ${item.codigo}, Lote não informado`;
        comments.push(systemComment(`${label}: ${item.quantidade_entregue} → ${delivered} (quantidade entregue), alterado por ${actor(req.session)}.`, req.session,
          req.session.role === "fornecedor" ? "fornecedor" : undefined));
      }
      return { ...item, quantidade_entregue: delivered };
    });
    if (changes.size) throw fail(400, "Um item informado não pertence ao pedido.");
    let amounts;
    try { amounts = recalculateOrder(updatedItems); } catch (error) { throw fail(409, error.message); }
    const update = { $set: amounts, $inc: { versao: 1 } };
    if (comments.length) {
      update.$push = { comentarios: { $each: comments } };
      Object.assign(update, participationUpdate(req.session));
    }
    const updated = await orders.findOneAndUpdate(filter, update, { returnDocument: "after", projection: orderProjection });
    if (!updated) throw fail(409, "Pedido indisponível ou alterado. Atualize a página.");
    res.json(updated);
  }));
  app.post("/api/orders/:id/cancellations", authenticate, allow("fornecedor"), wrap(async (req, res) => {
    const { versao, codigo, tipo, quantidade } = req.body || {};
    if (!Number.isSafeInteger(versao) || versao < 1 || !Number.isSafeInteger(codigo) || !["parcial", "total"].includes(tipo)) {
      throw fail(400, "Informe o item, o tipo e a versão do pedido.");
    }
    const filter = { id: req.params.id, codigo_fornecedor: req.session.supplierCode, status: "em aberto", versao };
    const current = await orders.findOne(filter);
    if (!current) throw fail(409, "Pedido indisponível ou alterado. Atualize a página.");
    if (!Array.isArray(current.itens) || current.itens.some((item) => !item ||
        (item.supplierCode && item.supplierCode !== req.session.supplierCode) ||
        (item.codigo_fornecedor && item.codigo_fornecedor !== req.session.supplierCode))) {
      throw fail(409, "Não é possível solicitar cancelamento para itens de fornecedores diferentes neste pedido.");
    }
    const item = current.itens.find((entry) => entry.codigo === codigo);
    if (!item || current.itens.filter((entry) => entry.codigo === codigo).length !== 1) throw fail(400, "Item inválido.");
    try { recalculateOrder(current.itens); } catch (error) { throw fail(409, error.message); }
    if ((current.cancelamentos || []).some((entry) => entry.codigo === codigo && entry.status === "pendente")) {
      throw fail(409, "Este item já possui uma solicitação pendente.");
    }
    const remaining = item.quantidade - item.quantidade_entregue - (item.quantidade_cancelada || 0);
    const amount = tipo === "total" ? Number(remaining.toFixed(3)) : quantidade;
    if (!Number.isSafeInteger(amount)) throw fail(400, "A quantidade a cancelar deve ser inteira. Regularize o saldo do item se necessário.");
    if (!Number.isFinite(remaining) || typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 ||
        Math.abs(remaining * 1000 - Math.round(remaining * 1000)) > 1e-6 ||
        amount > remaining + 1e-9 || (tipo === "parcial" && amount >= remaining - 1e-9)) {
      throw fail(400, "Informe uma quantidade válida não entregue; para cancelar todo o saldo, selecione cancelamento total.");
    }
    const cancellation = { id: crypto.randomUUID(), codigo, descricao: item.descricao, lot: item.lot, number: item.number,
      tipo, quantidade: amount, status: "pendente", supplierCode: req.session.supplierCode,
      criadoPor: req.session.username, criadoEm: new Date().toISOString() };
    const comment = systemComment(`Solicitação de cancelamento ${tipo} do item ${codigo}: ${amount} unidade(s), por ${actor(req.session)}.`, req.session, "fornecedor");
    const updated = await orders.findOneAndUpdate(filter, {
      $push: { cancelamentos: cancellation, comentarios: comment }, $inc: { versao: 1 }, ...participationUpdate(req.session)
    }, { returnDocument: "after", projection: orderProjection });
    if (!updated) throw fail(409, "Pedido indisponível ou alterado. Atualize a página.");
    res.status(201).json(updated);
  }));
  app.patch("/api/orders/:id/cancellations/:cancellationId", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { versao, decision, releaseBalance } = req.body || {};
    if (!Number.isSafeInteger(versao) || versao < 1 || !["aprovado", "recusado"].includes(decision) ||
        (decision === "aprovado" && typeof releaseBalance !== "boolean")) {
      throw fail(400, "Informe a decisão, a versão e se o saldo será devolvido.");
    }
    const updated = await transaction(db, async (session) => {
      const filter = { id: req.params.id, versao };
      const current = await orders.findOne(filter, { session });
      if (!current) throw fail(409, "Pedido alterado ou removido. Atualize a página.");
      const cancellation = (current.cancelamentos || []).find((entry) => entry.id === req.params.cancellationId);
      if (!cancellation || cancellation.status !== "pendente") throw fail(409, "Solicitação não encontrada ou já avaliada.");
      let amounts = {};
      if (decision === "aprovado") {
        if (current.status !== "em aberto") throw fail(409, "Reabra o pedido antes de aprovar o cancelamento.");
        const index = current.itens.findIndex((entry) => entry.codigo === cancellation.codigo);
        const item = current.itens[index];
        if (!item || current.itens.filter((entry) => entry.codigo === cancellation.codigo).length !== 1 ||
            item.quantidade_entregue + (item.quantidade_cancelada || 0) + cancellation.quantidade > item.quantidade + 1e-9) {
          throw fail(409, "A quantidade disponível mudou. Recuse esta solicitação e solicite o cancelamento novamente.");
        }
        if (releaseBalance) {
          if (!current.tenderId) throw fail(400, "O pedido não está vinculado a uma licitação; não é possível devolver saldo.");
          await catalogs.lock(current.tenderId, session);
        }
        const items = current.itens.slice();
        items[index] = { ...item, quantidade_cancelada: Number(((item.quantidade_cancelada || 0) + cancellation.quantidade).toFixed(3)),
          quantidade_devolvida: Number(((item.quantidade_devolvida || 0) + (releaseBalance ? cancellation.quantidade : 0)).toFixed(3)) };
        try { amounts = recalculateOrder(items); } catch (error) { throw fail(409, error.message); }
      }
      const cancelamentos = current.cancelamentos.map((entry) => entry.id === cancellation.id ? {
        ...entry, status: decision, ...(decision === "aprovado" ? { saldoDevolvido: releaseBalance } : {}),
        avaliadoPor: req.session.username, avaliadoEm: new Date().toISOString()
      } : entry);
      const comment = systemComment(`Cancelamento ${decision} do item ${cancellation.codigo}: ${cancellation.quantidade} unidade(s) por ${actor(req.session)}${decision === "aprovado" ? (releaseBalance ? "; saldo devolvido à licitação" : "; saldo não devolvido à licitação") : ""}.`, req.session);
      const result = await orders.findOneAndUpdate(filter, {
        $set: { ...amounts, cancelamentos }, $push: { comentarios: comment }, $inc: { versao: 1 }, ...participationUpdate(req.session)
      }, { session, returnDocument: "after", projection: orderProjection });
      if (!result) throw fail(409, "Pedido alterado ou removido. Atualize a página.");
      return result;
    });
    res.json(updated);
  }));
  app.post("/api/orders/:id/comments", authenticate, wrap(async (req, res) => {
    const texto = req.body?.texto;
    if (typeof texto !== "string" || !texto.trim() || texto.trim().length > 2000) {
      return res.status(400).json({ error: "Informe um comentário de até 2000 caracteres." });
    }
    const filter = { id: req.params.id, ...orderAccess(req.session) };
    const comment = makeComments([texto.trim()], req.session)[0];
    const result = await orders.updateOne(filter, { $push: { comentarios: comment }, $inc: { versao: 1 }, ...participationUpdate(req.session) });
    if (!result.matchedCount) return res.status(404).json({ error: "Pedido não encontrado." });
    res.status(201).json(comment);
  }));
  const invoices = db.collection("invoices");
  app.get("/api/orders/:id/invoices", authenticate, wrap(async (req, res) => {
    if (!await accessibleOrder(req)) return res.status(404).json({ error: "Pedido não encontrado." });
    const list = await invoices.find({ orderId: req.params.id }, { projection: { data: 0 } }).sort({ createdAt: -1 }).toArray();
    res.json(list.map((invoice) => ({ id: invoice._id.toString(), filename: normalizeFilename(invoice.filename), numero: invoice.numero, createdAt: invoice.createdAt, autor: invoice.autor })));
  }));
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 1, fieldSize: 1024 } });
  const issuedDocuments = db.collection("issuedDocuments");
  const isIssuedDocument = (order) => order && !order.pedidoPai && order.identificado &&
    ["AF", "OS"].includes(order.tipo_documento) && order.AF;
  app.get("/api/orders/:id/issued-document", authenticate, wrap(async (req, res) => {
    if (!isIssuedDocument(await accessibleOrder(req))) throw fail(404, "AF/OS não encontrada.");
    const file = await issuedDocuments.findOne({ _id: req.params.id }, { projection: { data: 0 } });
    res.json(file ? { filename: normalizeFilename(file.filename), createdAt: file.createdAt } : null);
  }));
  app.get("/api/orders/:id/issued-document/file", authenticate, wrap(async (req, res) => {
    if (!isIssuedDocument(await accessibleOrder(req))) throw fail(404, "AF/OS não encontrada.");
    const file = await issuedDocuments.findOne({ _id: req.params.id });
    if (!file) throw fail(404, "Documento não encontrado.");
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": contentDisposition("inline", normalizeFilename(file.filename)), "X-Content-Type-Options": "nosniff" })
      .send(Buffer.isBuffer(file.data) ? file.data : file.data.value(true));
  }));
  app.post("/api/orders/:id/issued-document", authenticate, allow("comprador"), wrap(async (req, res, next) => {
    if (!isIssuedDocument(await accessibleOrder(req))) throw fail(404, "AF/OS não encontrada.");
    next();
  }), upload.single("file"), wrap(async (req, res) => {
    const file = req.file;
    if (!file || !/\.pdf$/i.test(file.originalname) || file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw fail(400, "Envie um arquivo PDF válido.");
    }
    const filename = safeFilename(file.originalname);
    try {
      await transaction(db, async (session) => {
        const current = await orders.findOne({ id: req.params.id }, { session });
        if (!isIssuedDocument(current)) throw fail(404, "AF/OS não encontrada.");
        if (await issuedDocuments.findOne({ _id: current.id }, { session })) {
          throw fail(409, "Já existe um PDF anexado. Remova-o antes de enviar outro.");
        }
        const updated = await orders.updateOne({ id: current.id, versao: current.versao }, {
          $push: { comentarios: systemComment(`PDF da ${current.tipo_documento} anexado por ${actor(req.session)}.`, req.session) },
          $inc: { versao: 1 }, ...participationUpdate(req.session)
        }, { session });
        if (!updated.matchedCount) throw fail(409, "Pedido alterado. Atualize a página.");
        await issuedDocuments.insertOne({ _id: current.id, filename, data: file.buffer,
          autor: req.session.username, createdAt: new Date() }, { session });
      });
    } catch (error) {
      if (error.code === 11000) throw fail(409, "Já existe um PDF anexado. Remova-o antes de enviar outro.");
      throw error;
    }
    res.status(201).json({ filename });
  }));
  app.delete("/api/orders/:id/issued-document", authenticate, allow("comprador"), wrap(async (req, res) => {
    await transaction(db, async (session) => {
      const current = await orders.findOne({ id: req.params.id }, { session });
      if (!isIssuedDocument(current)) throw fail(404, "AF/OS não encontrada.");
      if (!await issuedDocuments.findOne({ _id: current.id }, { session })) throw fail(404, "Documento não encontrado.");
      const updated = await orders.updateOne({ id: current.id, versao: current.versao }, {
        $push: { comentarios: systemComment(`PDF da ${current.tipo_documento} removido por ${actor(req.session)}.`, req.session) },
        $inc: { versao: 1 }, ...participationUpdate(req.session)
      }, { session });
      if (!updated.matchedCount) throw fail(409, "Pedido alterado. Atualize a página.");
      const deleted = await issuedDocuments.deleteOne({ _id: current.id }, { session });
      if (!deleted.deletedCount) throw fail(409, "Documento alterado. Atualize a página.");
    });
    res.status(204).end();
  }));
  const cancellationAttachments = db.collection("cancellationAttachments");
  app.get("/api/orders/:id/cancellation-attachments", authenticate, wrap(async (req, res) => {
    if (!await accessibleOrder(req)) throw fail(404, "Pedido não encontrado.");
    const filter = { orderId: req.params.id, ...(req.session.role === "fornecedor" ? { supplierCode: req.session.supplierCode } : {}) };
    const list = await cancellationAttachments.find(filter, { projection: { data: 0 } }).sort({ createdAt: -1 }).toArray();
    res.json(list.map((item) => ({ id: item._id.toString(), cancellationId: item.cancellationId, filename: normalizeFilename(item.filename), createdAt: item.createdAt })));
  }));
  app.post("/api/orders/:id/cancellations/:cancellationId/attachments", authenticate, allow("fornecedor"), wrap(async (req, res, next) => {
    const order = await accessibleOrder(req);
    if (!order || !(order.cancelamentos || []).some((entry) => entry.id === req.params.cancellationId && entry.supplierCode === req.session.supplierCode)) {
      throw fail(404, "Solicitação não encontrada.");
    }
    next();
  }), upload.single("file"), wrap(async (req, res) => {
    const file = req.file;
    if (!file || !/\.pdf$/i.test(file.originalname) || file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw fail(400, "Envie um ofício em PDF válido.");
    }
    const filename = safeFilename(file.originalname);
    const result = await transaction(db, async (session) => {
      const filter = { id: req.params.id, codigo_fornecedor: req.session.supplierCode, status: released };
      const current = await orders.findOne(filter, { session });
      if (!current || !(current.cancelamentos || []).some((entry) => entry.id === req.params.cancellationId && entry.supplierCode === req.session.supplierCode)) {
        throw fail(404, "Solicitação não encontrada.");
      }
      const updated = await orders.updateOne({ ...filter, versao: current.versao }, {
        $push: { comentarios: systemComment(`Ofício de solicitação de cancelamento anexado por ${actor(req.session)}.`, req.session, "fornecedor") },
        $inc: { versao: 1 }, ...participationUpdate(req.session)
      }, { session });
      if (!updated.matchedCount) throw fail(409, "Pedido alterado. Atualize a página.");
      return cancellationAttachments.insertOne({ orderId: req.params.id, cancellationId: req.params.cancellationId,
        supplierCode: req.session.supplierCode, filename, data: file.buffer, autor: req.session.username, createdAt: new Date() }, { session });
    });
    res.status(201).json({ id: result.insertedId.toString(), cancellationId: req.params.cancellationId, filename });
  }));
  app.get("/api/orders/:id/cancellation-attachments/:attachmentId", authenticate, wrap(async (req, res) => {
    if (!await accessibleOrder(req) || !ObjectId.isValid(req.params.attachmentId)) throw fail(404, "Ofício não encontrado.");
    const filter = { _id: new ObjectId(req.params.attachmentId), orderId: req.params.id,
      ...(req.session.role === "fornecedor" ? { supplierCode: req.session.supplierCode } : {}) };
    const attachment = await cancellationAttachments.findOne(filter);
    if (!attachment) throw fail(404, "Ofício não encontrado.");
    res.set({ "Content-Type": "application/octet-stream", "Content-Disposition": contentDisposition("attachment", normalizeFilename(attachment.filename)), "X-Content-Type-Options": "nosniff" })
      .send(Buffer.isBuffer(attachment.data) ? attachment.data : attachment.data.value(true));
  }));
  app.post("/api/orders/:id/invoices", authenticate, allow("fornecedor"), wrap(async (req, res, next) => {
    if (!await accessibleOrder(req)) return res.status(404).json({ error: "Pedido não encontrado." });
    next();
  }), upload.single("file"), wrap(async (req, res) => {
    const file = req.file;
    if (!file || !/\.(pdf|xml)$/i.test(file.originalname)) return res.status(400).json({ error: "Envie um arquivo PDF ou XML." });
    const numero = typeof req.body.numero === "string" ? req.body.numero.trim() : "";
    if (!numero || numero.length > 50 || /[\x00-\x1f\x7f]/.test(numero)) return res.status(400).json({ error: "Informe o número da nota fiscal com até 50 caracteres." });
    const filename = safeFilename(file.originalname);
    const result = await transaction(db, async (session) => {
      const updated = await orders.updateOne(
        { id: req.params.id, codigo_fornecedor: req.session.supplierCode, status: released },
        { $push: { comentarios: systemComment(`Uma nova nota fiscal Nº ${numero} foi vinculada por ${actor(req.session)}.`, req.session, "fornecedor") },
          $inc: { versao: 1 }, ...participationUpdate(req.session) },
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
      "Content-Type": "application/octet-stream", "Content-Disposition": contentDisposition("attachment", normalizeFilename(invoice.filename)),
      "X-Content-Type-Options": "nosniff"
    }).send(Buffer.isBuffer(invoice.data) ? invoice.data : invoice.data.value(true));
  }));
  app.use((error, req, res, next) => {
    if ([400, 403, 404, 409, 503].includes(error.status)) return res.status(error.status).json({ error: error.message });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "JSON inválido." });
    if (error.type === "entity.too.large") return res.status(413).json({ error: "Dados muito grandes." });
    if (error instanceof multer.MulterError) return res.status(400).json({ error: "Arquivo inválido ou maior que 5 MB." });
    console.error("Erro na API:", error);
    res.status(500).json({ error: "Erro interno da API." });
  });
  return app;
}

module.exports = { createApp };
