"use strict";

const crypto = require("node:crypto");
const { fail } = require("./departments");

const eventFields = (session) => ({ notificationId: crypto.randomUUID(), notificationActor: session.username });
const followKey = (username) => Buffer.from(username).toString("base64url");
const participationUpdate = (session) => ({
  $addToSet: { notificationFollowers: session.username },
  $pull: { notificationMuted: session.username }
});
const following = (order, session) => !(order.notificationMuted || []).includes(session.username) &&
  ((order.notificationFollowers || []).includes(session.username) ||
    (session.role === "fornecedor" && order.codigo_fornecedor === session.supplierCode &&
      ["em aberto", "concluido", "cancelado"].includes(order.status)));
const visibleEvents = (order, session) => {
  const comments = order.comentarios || [];
  const key = followKey(session.username);
  const start = order.notificationFollowStarts?.[key];
  const muted = order.notificationMuteStarts?.[key] ?? -1;
  let first = Number.isSafeInteger(start) && start >= muted ? start : -1;
  if (first < 0 && session.role === "fornecedor" && muted < 0) first = 0;
  if (first < 0) first = comments.findIndex((entry, position) => position >= muted && entry.notificationActor === session.username);
  if (first < 0) return [];
  if (session.role === "fornecedor" && order.notificationReleaseEventId) {
    const releaseIndex = comments.findIndex((entry) => entry.notificationId === order.notificationReleaseEventId);
    if (releaseIndex < 0) return [];
    first = Math.max(first, releaseIndex);
  }
  return comments.slice(first).filter((entry) => entry.notificationId && entry.notificationActor !== session.username);
};

function mountNotifications(app, db, authenticate, wrap, orderAccess) {
  const orders = db.collection("orders");
  const reads = db.collection("notificationReads");
  const userNotifications = db.collection("userNotifications");
  
  app.get("/api/notifications/users", authenticate, wrap(async (req, res) => {
    if (req.session.role !== "comprador" && req.session.role !== "administrador") {
      return res.status(403).json({ error: "Acesso negado." });
    }
    const unreadCount = await userNotifications.countDocuments({
      notifiedTo: req.session.username,
      readBy: { $nin: [req.session.username] }
    });
    const unread = await userNotifications.find(
      { notifiedTo: req.session.username, readBy: { $nin: [req.session.username] } },
      { projection: { _id: 0 } }
    ).sort({ createdAt: -1 }).limit(50).toArray();
    const read = unread.length < 50 ? await userNotifications.find(
      { notifiedTo: req.session.username, readBy: req.session.username },
      { projection: { _id: 0 } }
    ).sort({ createdAt: -1 }).limit(50 - unread.length).toArray() : [];
    const notifications = [...unread, ...read];
    res.json({ unread: unreadCount, notifications });
  }));

  app.post("/api/notifications/users/:id/read", authenticate, wrap(async (req, res) => {
    if (req.session.role !== "comprador" && req.session.role !== "administrador") {
      return res.status(403).json({ error: "Acesso negado." });
    }
    const result = await userNotifications.updateOne(
      { id: req.params.id, notifiedTo: req.session.username },
      { $addToSet: { readBy: req.session.username } }
    );
    if (!result.matchedCount) {
      return res.status(404).json({ error: "Notificação não encontrada." });
    }
    res.status(204).end();
  }));

  app.get("/api/notifications", authenticate, wrap(async (req, res) => {
    const filter = { ...orderAccess(req.session),
      ...(req.session.role === "fornecedor" ? {} : { notificationFollowers: req.session.username }) };
    const candidates = await orders.find(filter, { projection: {
      _id: 0, id: 1, data: 1, AF: 1, tipo_documento: 1, identificado: 1, codigo_documento: 1,
      status: 1, codigo_fornecedor: 1, notificationReleaseEventId: 1, notificationFollowers: 1, notificationMuted: 1,
      notificationFollowStarts: 1, notificationMuteStarts: 1, comentarios: 1
    } }).toArray();
    const seen = new Set((await reads.find({ username: req.session.username }, { projection: { eventId: 1 } }).toArray())
      .map((entry) => entry.eventId));
    const events = candidates.filter((order) => following(order, req.session)).flatMap((order) =>
      visibleEvents(order, req.session).map((event) => ({
        id: event.notificationId, orderId: order.id,
        orderLabel: order.identificado && order.tipo_documento && order.AF && order.data
          ? `${order.data.slice(0, 4)}-${order.tipo_documento}-${order.AF.replace(/^0+(?=\d)/, "")}` : order.id,
        text: event.texto, date: event.data, read: seen.has(event.notificationId)
      })));
    events.sort((a, b) => Number(a.read) - Number(b.read) || b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    res.json({ unread: events.filter((event) => !event.read).length, events: events.slice(0, 100) });
  }));
  app.post("/api/orders/:id/notifications/:eventId/read", authenticate, wrap(async (req, res) => {
    const order = await orders.findOne({ id: req.params.id, ...orderAccess(req.session) });
    const event = order && following(order, req.session)
      ? visibleEvents(order, req.session).find((entry) => entry.notificationId === req.params.eventId) : null;
    if (!event) {
      throw fail(404, "Notificação não encontrada.");
    }
    try {
      await reads.updateOne({ username: req.session.username, eventId: event.notificationId },
        { $setOnInsert: { orderId: order.id, readAt: new Date() } }, { upsert: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    res.status(204).end();
  }));
  app.get("/api/orders/:id/follow", authenticate, wrap(async (req, res) => {
    const order = await orders.findOne({ id: req.params.id, ...orderAccess(req.session) });
    if (!order) throw fail(404, "Pedido não encontrado.");
    res.json({ following: following(order, req.session) });
  }));
  app.put("/api/orders/:id/follow", authenticate, wrap(async (req, res) => {
    if (typeof req.body?.following !== "boolean") throw fail(400, "Informe se deseja acompanhar o pedido.");
    const filter = { id: req.params.id, ...orderAccess(req.session) };
    const order = await orders.findOne(filter);
    if (!order) throw fail(404, "Pedido não encontrado.");
    if (following(order, req.session) === req.body.following) return res.json({ following: req.body.following });
    const update = req.body.following ? participationUpdate(req.session) : {
      $pull: { notificationFollowers: req.session.username }, $addToSet: { notificationMuted: req.session.username }
    };
    const field = req.body.following ? "notificationFollowStarts" : "notificationMuteStarts";
    update.$set = { [`${field}.${followKey(req.session.username)}`]: (order.comentarios || []).length };
    const result = await orders.updateOne({ ...filter, versao: order.versao }, update);
    if (!result.matchedCount) throw fail(409, "Pedido alterado. Atualize e tente novamente.");
    res.json({ following: req.body.following });
  }));
}

module.exports = { eventFields, followKey, participationUpdate, mountNotifications };
