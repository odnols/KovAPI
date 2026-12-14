"use strict";

const { fail } = require("./departments");

async function assertOrderDeletable(db, order, session) {
  if ((order.itens || []).some((item) => Number(item.quantidade_entregue || 0) !== 0) ||
      await db.collection("invoices").findOne({ orderId: order.id }, { session }) ||
      (order.cancelamentos || []).length ||
      await db.collection("cancellationAttachments").findOne({ orderId: order.id }, { session })) {
    throw fail(409, "Pedidos com entregas, notas fiscais ou histórico de cancelamento não podem ser excluídos.");
  }
}

module.exports = { assertOrderDeletable };
