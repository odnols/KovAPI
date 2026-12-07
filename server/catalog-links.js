"use strict";

const { fail } = require("./departments");

const reserveRecord = async (db, collection, filter, session) =>
  db.collection(collection).findOneAndUpdate(filter, { $inc: { revision: 1 } }, { session, returnDocument: "after" });

const deletionBlockers = async (db, session) => {
  const options = (projection) => ({ projection, ...(session ? { session } : {}) });
  const items = await db.collection("catalogItems").find({}, options({ unitId: 1, natureId: 1 })).toArray();
  const tenders = await db.collection("tenders").find({}, options({ id: 1, departmentIds: 1, limitsByDepartment: 1, items: 1 })).toArray();
  const orders = await db.collection("orders").find({}, options({ tenderId: 1, departmentId: 1, deliveryLocationId: 1, codigo_fornecedor: 1, itens: 1 })).toArray();
  const users = await db.collection("users").find({}, options({ departmentIds: 1, role: 1, supplierCode: 1, accountStatus: 1 })).toArray();
  const departments = await db.collection("departments").find({}, options({ defaultDeliveryLocationId: 1 })).toArray();
  const suppliers = await db.collection("suppliers").find({}, options({ id: 1, code: 1 })).toArray();
  const result = Object.fromEntries(["units", "natures", "items", "locations", "tenders", "departments", "suppliers"]
    .map((key) => [key, Object.create(null)]));
  const mark = (type, id, reason) => {
    if (typeof id === "string" && id) result[type][id] = reason;
  };
  const supplierByCode = new Map(suppliers.filter((supplier) => typeof supplier.code === "string" && supplier.code)
    .map((supplier) => [supplier.code, supplier.id]));
  for (const item of items) {
    mark("units", item.unitId, "Unidade vinculada a itens.");
    mark("natures", item.natureId, "Natureza vinculada a itens.");
  }
  for (const tender of tenders) {
    for (const id of tender.departmentIds || []) mark("departments", id, "Departamento vinculado a licitações.");
    for (const item of tender.items || []) {
      mark("items", item.itemId, "Item vinculado a licitações.");
      mark("suppliers", item.supplierId, "Fornecedor vinculado a licitações.");
      mark("suppliers", supplierByCode.get(item.supplierCode), "Fornecedor vinculado a licitações.");
      for (const allocation of item.allocations || []) mark("departments", allocation.departmentId, "Departamento vinculado a licitações.");
    }
  }
  for (const order of orders) {
    mark("tenders", order.tenderId, "Licitação vinculada a pedidos.");
    mark("departments", order.departmentId, "Departamento vinculado a pedidos.");
    mark("locations", order.deliveryLocationId, "Local vinculado a pedidos.");
    mark("suppliers", supplierByCode.get(order.codigo_fornecedor), "Fornecedor vinculado a pedidos.");
    for (const item of order.itens || []) {
      mark("items", item.catalogItemId, "Item vinculado a pedidos.");
      mark("suppliers", item.supplierId, "Fornecedor vinculado a pedidos.");
    }
  }
  for (const user of users) {
    for (const id of user.departmentIds || []) mark("departments", id, "Departamento vinculado a usuários.");
    if (user.role === "fornecedor" && user.accountStatus !== "rejected") {
      mark("suppliers", supplierByCode.get(user.supplierCode), "Fornecedor vinculado a representantes ou solicitações.");
    }
    for (const department of departments) {
      mark("locations", department.defaultDeliveryLocationId, "Local definido como endereço padrão de departamento.");
    }
  }
  return result;
};

const ensureDeletable = async (db, type, id, session) => {
  const linked = async (collection, filter) => Boolean(await db.collection(collection).findOne(filter, { session, projection: { _id: 1 } }));
  let reason = "";
  if (type === "units" && await linked("catalogItems", { unitId: id })) reason = "Unidade vinculada a itens.";
  if (type === "natures" && await linked("catalogItems", { natureId: id })) reason = "Natureza vinculada a itens.";
  if (type === "items" && (await linked("tenders", { "items.itemId": id }) || await linked("orders", { "itens.catalogItemId": id }))) {
    reason = "Item vinculado a licitações ou pedidos.";
  }
  if (type === "locations") {
    if (await linked("orders", { deliveryLocationId: id })) reason = "Local vinculado a pedidos.";
    else if (await linked("departments", { defaultDeliveryLocationId: id })) reason = "Local definido como endereço padrão de departamento.";
  }
  if (type === "tenders" && await linked("orders", { tenderId: id })) reason = "Licitação vinculada a pedidos.";
  if (type === "suppliers") {
    const supplier = await db.collection("suppliers").findOne({ id }, { session });
    const tenderLinks = [{ "items.supplierId": id }];
    const orderLinks = [{ "itens.supplierId": id }];
    if (supplier.code) {
      tenderLinks.push({ "items.supplierCode": supplier.code });
      orderLinks.push({ codigo_fornecedor: supplier.code });
    }
    if (await linked("tenders", { $or: tenderLinks })) reason = "Fornecedor vinculado a licitações.";
    else if (await linked("orders", { $or: orderLinks })) reason = "Fornecedor vinculado a pedidos.";
    else if (supplier.code && await linked("users", { role: "fornecedor", supplierCode: supplier.code, accountStatus: { $ne: "rejected" } })) {
      reason = "Fornecedor vinculado a representantes ou solicitações.";
    }
  }
  if (reason) throw fail(409, `Não é possível excluir: ${reason}`);
};

module.exports = { reserveRecord, deletionBlockers, ensureDeletable };
