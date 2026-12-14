"use strict";

const crypto = require("node:crypto");
const { rateLimit } = require("express-rate-limit");
const { hashToken } = require("./auth");
const { fail, transaction } = require("./departments");

function normalizeEmail(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  const parts = email.split("@");
  if (email.length > 254 || parts.length !== 2 || parts[0].length > 64 ||
      !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i.test(parts[0]) ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(parts[1])) {
    throw fail(400, "Informe um e-mail válido.");
  }
  return email;
}

function mountPasswordReset(app, db, wrap, authenticate, allow) {
  const users = db.collection("users");
  const requests = db.collection("passwordResetRequests");
  const notifications = db.collection("userNotifications");
  const limiter = () => rateLimit({
    windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
    message: { error: "Muitas tentativas. Tente novamente mais tarde." }
  });
  app.post("/api/password-reset/request", limiter(), wrap(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const user = await users.findOne({ emailKey: email,
      $or: [{ accountStatus: "approved" }, { accountStatus: { $exists: false } }] });
    const message = { message: "Se houver uma conta aprovada com esse e-mail, a solicitação ficará disponível para análise de um comprador." };
    if (!user) return res.json(message);
    const now = new Date();
    const previous = await requests.findOne({ _id: user.username });
    if (previous && ["pending", "approved"].includes(previous.status) && previous.expiresAt > now) {
      return res.json({ ...message, ticketId: previous.id, code: previous.code, status: previous.status, expiresAt: previous.expiresAt });
    }
    if (user.passwordResetRequestedAt && now - new Date(user.passwordResetRequestedAt) < 60000) return res.json(message);
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const code = Array.from({ length: 12 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
    const ticket = {
      id: crypto.randomUUID(), username: user.username, displayName: user.displayName || user.username,
      email, code, codeHash: hashToken(code), status: "pending", requestedAt: now,
      expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000)
    };
    let requestCreated = false;
    try {
      await transaction(db, async (session) => {
        const currentUser = await users.updateOne({ username: user.username, emailKey: email,
          $or: [{ accountStatus: "approved" }, { accountStatus: { $exists: false } }] },
        { $set: { passwordResetRequestedAt: now } }, { session });
        if (!currentUser.matchedCount) return;
        await requests.findOneAndUpdate({ _id: user.username }, { $set: ticket }, { upsert: true, returnDocument: "after", session });
        const buyers = await users.find({ role: { $in: ["comprador", "administrador"] },
          $or: [{ accountStatus: "approved" }, { accountStatus: { $exists: false } }] },
        { projection: { _id: 0, username: 1 }, session }).toArray();
        if (buyers.length) {
          await notifications.insertOne({
            id: crypto.randomUUID(), type: "passwordReset", ticketId: ticket.id, username: user.username,
            displayName: ticket.displayName, createdAt: now, notifiedTo: buyers.map((buyer) => buyer.username)
          }, { session });
        }
        requestCreated = true;
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const concurrent = await requests.findOne({ _id: user.username });
      if (!concurrent || !["pending", "approved"].includes(concurrent.status) || concurrent.expiresAt <= now) throw error;
      return res.json({ ...message, ticketId: concurrent.id, code: concurrent.code, status: concurrent.status, expiresAt: concurrent.expiresAt });
    }
    if (!requestCreated) return res.json(message);
    const saved = await requests.findOne({ _id: user.username });
    if (!saved || !["pending", "approved"].includes(saved.status) || saved.expiresAt <= now) return res.json(message);
    res.json({ ...message, ticketId: saved.id, code: saved.code, status: saved.status, expiresAt: saved.expiresAt });
  }));

  app.get("/api/password-reset/requests", authenticate, allow("comprador"), wrap(async (req, res) => {
    const items = await requests.find({
      status: { $in: ["pending", "approved"] }, expiresAt: { $gt: new Date() }
    }, { projection: { _id: 0, id: 1, username: 1, displayName: 1, email: 1, code: 1, status: 1, requestedAt: 1, approvedAt: 1, expiresAt: 1 } })
      .sort({ requestedAt: 1 }).toArray();
    res.json(items);
  }));
  app.patch("/api/password-reset/requests/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { decision, confirmationCode } = req.body || {};
    if (!["approved", "rejected"].includes(decision)) throw fail(400, "Selecione aprovar ou recusar a solicitação.");
    if (decision === "approved" && (typeof confirmationCode !== "string" || !/^[A-HJ-NP-Z2-9]{12}$/i.test(confirmationCode.trim()))) {
      throw fail(400, "Informe o código que o solicitante comunicou pessoalmente.");
    }
    const now = new Date();
    await transaction(db, async (session) => {
      const ticket = await requests.findOne({ id: req.params.id, status: "pending", expiresAt: { $gt: now } }, { session });
      if (!ticket) throw fail(404, "Solicitação não encontrada, expirada ou já analisada.");
      const user = await users.findOne({ username: ticket.username,
        $or: [{ accountStatus: "approved" }, { accountStatus: { $exists: false } }] }, { session });
      if (!user) throw fail(409, "A conta não está mais disponível para redefinição.");
      if (decision === "approved") {
        const expected = Buffer.from(hashToken(confirmationCode.trim().toUpperCase()));
        if (typeof ticket.codeHash !== "string" || !/^[a-f0-9]{64}$/.test(ticket.codeHash) ||
            !crypto.timingSafeEqual(expected, Buffer.from(ticket.codeHash))) {
          throw fail(400, "O código informado não corresponde à solicitação.");
        }
      }
      const result = await requests.updateOne({ id: ticket.id, status: "pending" }, {
        $set: { status: decision, ...(decision === "approved"
          ? { approvedAt: now, approvedBy: req.session.username }
          : { rejectedAt: now, rejectedBy: req.session.username }) },
        ...(decision === "rejected" ? { $unset: { code: "", codeHash: "" } } : {})
      }, { session });
      if (!result.matchedCount) throw fail(409, "A solicitação já foi analisada por outro comprador.");
      if (decision === "approved") {
        await users.updateOne({ username: ticket.username }, { 
          $set: { mustChangePassword: true, recoveryMode: true, recoveryModeSince: now } 
        }, { session });
        await db.collection("sessions").deleteMany({ username: ticket.username }, { session });
      }
    });
    res.json({ message: decision === "approved" ? "Redefinição aprovada." : "Solicitação recusada." });
  }));
  app.post("/api/password-reset/confirm", limiter(), (req, res) =>
    res.status(410).json({ error: "A redefinição agora exige aprovação de um comprador. Solicite-a pela tela de login." }));
}

module.exports = { normalizeEmail, mountPasswordReset };
