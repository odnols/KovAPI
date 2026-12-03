"use strict";

const fail = (status, message) => Object.assign(new Error(message), { status });
const transaction = async (db, handler) => {
  const session = db.client.startSession();
  try { return await session.withTransaction(() => handler(session)); }
  finally { await session.endSession(); }
};
const validateDepartmentIds = (ids) => {
  if (!Array.isArray(ids) || !ids.length || ids.length > 50 ||
    ids.some((id) => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) ||
    new Set(ids).size !== ids.length) {
    throw fail(400, "Selecione de 1 a 50 departamentos válidos, sem duplicatas.");
  }
  return ids;
};
const reserveDepartments = async (db, ids, session) => {
  for (const id of [...ids].sort()) {
    const result = await db.collection("departments").updateOne({ id }, { $inc: { revision: 1 } }, { session });
    if (!result.matchedCount) throw fail(400, "Um departamento selecionado não está mais disponível. Atualize a lista.");
  }
};

module.exports = { fail, transaction, validateDepartmentIds, reserveDepartments };
