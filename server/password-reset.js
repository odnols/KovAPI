"use strict";

const crypto = require("node:crypto");
const nodemailer = require("nodemailer");
const { rateLimit } = require("express-rate-limit");
const { hashPassword, hashToken } = require("./auth");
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

function createResetMailer(env = process.env) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM, PUBLIC_SITE_URL } = env;
  if (![SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM, PUBLIC_SITE_URL].every(Boolean)) return null;
  const port = Number(SMTP_PORT);
  let base;
  try { base = new URL(PUBLIC_SITE_URL); } catch { throw new Error("PUBLIC_SITE_URL inválida."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      !(base.protocol === "https:" || (local && base.protocol === "http:")) ||
      base.username || base.password || base.search || base.hash) {
    throw new Error("Configure SMTP_PORT e PUBLIC_SITE_URL válidos; a URL pública deve usar HTTPS.");
  }
  normalizeEmail(SMTP_FROM);
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;
  const target = new URL("pages/redefinir-senha.html", base);
  const transport = nodemailer.createTransport({
    host: SMTP_HOST, port, secure: port === 465, requireTLS: port !== 465,
    auth: { user: SMTP_USER, pass: SMTP_PASSWORD }
  });
  return {
    async send(email, token) {
      const link = new URL(target);
      link.hash = `token=${token}`;
      await transport.sendMail({
        from: SMTP_FROM, to: email, subject: "Redefinição de senha - Kova",
        text: `Para redefinir sua senha, acesse o link abaixo em até 30 minutos. Ele pode ser usado apenas uma vez.\n\n${link.href}\n\nSe você não solicitou a redefinição, ignore esta mensagem.`
      });
    }
  };
}

function mountPasswordReset(app, db, wrap, mailer) {
  const users = db.collection("users");
  const limiter = () => rateLimit({
    windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
    message: { error: "Muitas tentativas. Tente novamente mais tarde." }
  });
  app.post("/api/password-reset/request", limiter(), wrap(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    if (!mailer) throw fail(503, "O envio de e-mail não está configurado. Entre em contato com o administrador.");
    const user = await users.findOne({ emailKey: email });
    const message = { message: "Se houver uma conta habilitada com esse e-mail, enviaremos um link de redefinição." };
    if (!user || (user.accountStatus !== undefined && user.accountStatus !== "approved")) return res.json(message);
    const now = new Date();
    if (user.passwordResetSentAt && now - new Date(user.passwordResetSentAt) < 60000) return res.json(message);
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashToken(token);
    const filter = { username: user.username, emailKey: email,
      passwordResetSentAt: user.passwordResetSentAt === undefined ? { $exists: false } : user.passwordResetSentAt,
      accountStatus: user.accountStatus === undefined ? { $exists: false } : "approved" };
    const updated = await users.findOneAndUpdate(filter, { $set: {
      passwordResetHash: tokenHash, passwordResetExpiresAt: new Date(now.getTime() + 30 * 60 * 1000), passwordResetSentAt: now
    } }, { returnDocument: "after" });
    if (!updated) return res.json(message);
    try {
      await mailer.send(email, token);
    } catch (error) {
      await users.updateOne({ username: user.username, passwordResetHash: tokenHash }, {
        $unset: { passwordResetHash: "", passwordResetExpiresAt: "", passwordResetSentAt: "" }
      });
      console.error("Falha ao enviar e-mail de redefinição.", { code: error.code || "SMTP_ERROR" });
      throw fail(503, "Não foi possível enviar o e-mail. Tente novamente mais tarde.");
    }
    res.json(message);
  }));
  app.post("/api/password-reset/confirm", limiter(), wrap(async (req, res) => {
    const { token, password } = req.body || {};
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) ||
        typeof password !== "string" || password.length < 12 || password.length > 128) {
      throw fail(400, "Informe um link válido e uma senha de 12 a 128 caracteres.");
    }
    const passwordHash = await hashPassword(password);
    await transaction(db, async (session) => {
      const user = await users.findOneAndUpdate({
        passwordResetHash: hashToken(token), passwordResetExpiresAt: { $gt: new Date() },
        $or: [{ accountStatus: "approved" }, { accountStatus: { $exists: false } }]
      }, { $set: { passwordHash }, $unset: {
        passwordResetHash: "", passwordResetExpiresAt: "", passwordResetSentAt: ""
      } }, { returnDocument: "after", session });
      if (!user) throw fail(400, "Link inválido, expirado ou já utilizado.");
      await db.collection("sessions").deleteMany({ username: user.username }, { session });
    });
    res.json({ message: "Senha redefinida. Entre novamente com a nova senha." });
  }));
}

module.exports = { normalizeEmail, createResetMailer, mountPasswordReset };
