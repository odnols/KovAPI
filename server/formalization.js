"use strict";

const { reserveRecord } = require("./catalog-links");
const { validateDesdobros, documentCode } = require("./order");
const { fail, transaction } = require("./departments");
const { participationUpdate } = require("./notifications");

const validPrice = (value) => typeof value === "number" && Number.isFinite(value) &&
  value >= 0 && value <= 1e9 && Math.abs(value * 100 - Math.round(value * 100)) <= 1e-6;
const validVersion = (value) => Number.isSafeInteger(value) && value > 0;
const validSupplier = (value) => typeof value === "string" && value.length > 0 && value.length <= 100;
const validType = (value) => value === "AF" || value === "OS";
const validDesdobro = (value) => Number.isSafeInteger(value) && value > 0;
const parentDesdobros = (parent, type) => {
  const typed = parent[`desdobros${type}`];
  if (Array.isArray(typed) && typed.length) return typed;
  if (!parent.desdobrosAF?.length && !parent.desdobrosOS?.length) return parent.desdobros || [];
  const other = type === "AF" ? "OS" : "AF";
  const hasOther = parent.itens.some((item) => !item.formalizacaoId &&
    (item.itemType === "servico" ? "OS" : "AF") === other);
  return hasOther ? [] : parent.desdobros || [];
};

async function saveDraft(req, res, { db, orders, orderProjection }) {
  const { versao, rascunho } = req.body || {};
  if (!validVersion(versao) || !rascunho || typeof rascunho !== "object" || Array.isArray(rascunho) ||
      !Array.isArray(rascunho.itens) || rascunho.itens.length > 500 ||
      !Array.isArray(rascunho.documentos) || rascunho.documentos.length > 1500) {
    throw fail(400, "Rascunho ou versão inválidos.");
  }
  const codes = new Set();
  const items = rascunho.itens.map((item) => {
    if (!item || !Number.isSafeInteger(item.codigo) || item.codigo < 1 || codes.has(item.codigo) ||
        typeof item.supplierId !== "string" || (item.supplierId && !validSupplier(item.supplierId)) ||
        typeof item.fracassado !== "boolean" || (item.fracassado && item.supplierId) || !validPrice(item.preco) ||
        (item.desdobro !== undefined && !validDesdobro(item.desdobro))) {
      throw fail(400, "Itens do rascunho inválidos.");
    }
    codes.add(item.codigo);
    return { codigo: item.codigo, supplierId: item.supplierId, preco: item.preco, fracassado: item.fracassado,
      ...(item.desdobro === undefined ? {} : { desdobro: item.desdobro }) };
  });
  const pairs = new Set();
  const suppliers = new Set();
  const documents = rascunho.documentos.map((doc) => {
    if (!doc || !validSupplier(doc.supplierId) || !validType(doc.tipo_documento) ||
        typeof doc.numero !== "string" || !/^\d{0,80}$/.test(doc.numero) ||
        (doc.desdobro !== undefined && !validDesdobro(doc.desdobro))) {
      throw fail(400, "Documentos do rascunho inválidos.");
    }
    const key = JSON.stringify([doc.supplierId, doc.tipo_documento, doc.desdobro ?? null]);
    if (pairs.has(key)) throw fail(400, "Fornecedor e tipo duplicados no rascunho.");
    pairs.add(key);
    suppliers.add(doc.supplierId);
    return { supplierId: doc.supplierId, tipo_documento: doc.tipo_documento, numero: doc.numero,
      ...(doc.desdobro === undefined ? {} : { desdobro: doc.desdobro }) };
  });
  if (items.some((item) => item.supplierId && !suppliers.has(item.supplierId))) {
    throw fail(400, "Fornecedor de item ausente do rascunho.");
  }
  const draft = { itens: items, documentos: documents };
  for (const type of ["AF", "OS"]) {
    const field = `desdobros${type}`;
    if (rascunho[field] !== undefined) {
      try { draft[field] = validateDesdobros(rascunho[field]); }
      catch (error) { throw fail(400, error.message); }
    }
  }
  const updated = await transaction(db, async (session) => {
    const parent = await orders.findOne({ id: req.params.id, origem: "dispensa", status: "aprovado", versao }, { session });
    if (!parent) throw fail(409, "Dispensa não aprovada ou alterada. Atualize a página.");
    if (items.some((entry) => !parent.itens.some((item) => item.codigo === entry.codigo && !item.formalizacaoId && !item.fracassado))) {
      throw fail(409, "Um item do rascunho não está disponível.");
    }
    const available = (type) => parentDesdobros(parent, type).length
      ? parentDesdobros(parent, type) : draft[`desdobros${type}`] || [];
    if (items.some((entry) => {
      if (entry.desdobro === undefined) return false;
      const item = parent.itens.find((candidate) => candidate.codigo === entry.codigo);
      return !available(item.itemType === "servico" ? "OS" : "AF").includes(entry.desdobro);
    }) || documents.some((doc) => doc.desdobro !== undefined && !available(doc.tipo_documento).includes(doc.desdobro))) {
      throw fail(400, "Desdobro do rascunho não pertence à dispensa.");
    }
    for (const id of suppliers) {
      if (!await db.collection("suppliers").findOne({ id }, { session })) throw fail(400, "Fornecedor não encontrado.");
    }
    const result = await orders.findOneAndUpdate(
      { id: parent.id, origem: "dispensa", status: "aprovado", versao },
      { $set: { formalizacaoRascunho: draft }, $inc: { versao: 1 } },
      { session, returnDocument: "after", projection: orderProjection }
    );
    if (!result) throw fail(409, "Dispensa alterada. Atualize a página.");
    return result;
  });
  res.json(updated);
}

async function closeFormalization(req, res, { db, orders, counter, systemComment, buildChild }) {
  const { versao, formalizacoes, fracassados } = req.body || {};
  if (!validVersion(versao) || !Array.isArray(formalizacoes) || formalizacoes.length > 500 ||
      !Array.isArray(fracassados) || fracassados.length > 500) {
    throw fail(400, "Informe os documentos, itens fracassados e a versão atual.");
  }
  const seen = new Set();
  for (const code of fracassados) {
    if (!Number.isSafeInteger(code) || code < 1 || seen.has(code)) throw fail(400, "Itens fracassados inválidos.");
    seen.add(code);
  }
  for (const doc of formalizacoes) {
    if (!doc || !validSupplier(doc.supplierId) || typeof doc.numero !== "string" || !/^\d{1,80}$/.test(doc.numero) ||
        !Array.isArray(doc.itens) || !doc.itens.length || doc.itens.length > 500) {
      throw fail(400, "Informe fornecedor, itens e número de cada documento.");
    }
    for (const item of doc.itens) {
      if (!Number.isSafeInteger(item?.codigo) || item.codigo < 1 || seen.has(item.codigo) || !validPrice(item.preco)) {
        throw fail(400, "Itens ou preços finais inválidos.");
      }
      seen.add(item.codigo);
    }
  }
  let children;
  try {
    children = await transaction(db, async (session) => {
      const parent = await orders.findOne({ id: req.params.id, origem: "dispensa", status: "aprovado", versao }, { session });
      if (!parent) throw fail(409, "Dispensa não aprovada ou alterada. Atualize a página.");
      const pending = parent.itens.filter((item) => !item.formalizacaoId && !item.fracassado);
      if (seen.size !== pending.length || pending.some((item) => !seen.has(item.codigo))) {
        throw fail(400, "Distribua todos os itens pendentes ou marque-os como fracassados.");
      }
      const staged = [];
      const pairs = new Set();
      const desdobrosByType = new Map();
      for (const doc of formalizacoes) {
        let type = "";
        const selected = [];
        for (const entry of doc.itens) {
          const item = pending.find((candidate) => candidate.codigo === entry.codigo);
          if (!item) throw fail(409, "Um item não está disponível.");
          let itemType = item.itemType;
          if (!["material", "servico", "patrimonio"].includes(itemType) && item.catalogItemId) {
            const catalogItem = await db.collection("catalogItems").findOne({ id: item.catalogItemId }, { session });
            itemType = catalogItem?.itemType;
          }
          if (!["material", "servico", "patrimonio"].includes(itemType)) throw fail(409, "Não foi possível identificar o tipo de um item da dispensa.");
          const itemDocType = itemType === "servico" ? "OS" : "AF";
          if (type && type !== itemDocType) throw fail(400, "Separe materiais/patrimônio e serviços em documentos distintos.");
          type = itemDocType;
          selected.push({ ...item, itemType, valor_unitario: entry.preco });
        }
        let desdobros = parentDesdobros(parent, type);
        if (!Array.isArray(desdobros) || !desdobros.length) {
          try { desdobros = validateDesdobros(doc.desdobros); }
          catch (error) { throw fail(400, error.message); }
        }
        const previous = desdobrosByType.get(type);
        if (previous && JSON.stringify(previous) !== JSON.stringify(desdobros)) throw fail(400, `Use os mesmos desdobros em todos os documentos ${type}.`);
        desdobrosByType.set(type, [...desdobros]);
        if ((desdobros.length > 1 && !validDesdobro(doc.desdobro)) ||
            (doc.desdobro !== undefined && !desdobros.includes(doc.desdobro))) {
          throw fail(400, "Selecione um desdobro válido da dispensa para cada documento.");
        }
        const desdobro = desdobros.length > 1 ? doc.desdobro : desdobros[0];
        const key = JSON.stringify([doc.supplierId, type, desdobro]);
        if (pairs.has(key)) throw fail(400, "Agrupe os itens de cada fornecedor, tipo e desdobro em um único documento.");
        pairs.add(key);
        if (parent.itens.some((item) => item.formalizacaoId && item.supplierId === doc.supplierId &&
            (item.formalizacaoTipo || (item.itemType === "servico" ? "OS" : "AF")) === type &&
            (item.desdobroFormalizacao === undefined || item.desdobroFormalizacao === desdobro))) {
          throw fail(409, "Este fornecedor já possui documento para o mesmo tipo e desdobro; os itens não podem ser reunidos automaticamente.");
        }
        const supplier = await reserveRecord(db, "suppliers", { id: doc.supplierId }, session);
        if (!supplier) throw fail(400, "Fornecedor não encontrado.");
        staged.push({ doc, type, selected, desdobros: [desdobro], split: desdobros.length > 1, supplier });
      }
      const itemResults = new Map();
      const created = [];
      for (const entry of staged) {
        const { doc, type, selected, desdobros, split, supplier } = entry;
        const code = documentCode(type, doc.numero, parent.data);
        const id = await counter(session);
        const releaseComment = systemComment(`AF/OS gerada por ${req.session.displayName}.`, req.session);
        const child = buildChild({ parent, session: req.session, id, supplier, documentType: type,
          code, number: doc.numero, selected, desdobros, releaseComment });
        if (split) child.desdobroFormalizacao = desdobros[0];
        await orders.insertOne(child, { session });
        for (const item of selected) {
          itemResults.set(item.codigo, {
            formalizacaoId: id, formalizacaoIdentificador: `${parent.data.slice(0, 4)}-${type}-${doc.numero.replace(/^0+(?=\d)/, "")}`,
            formalizacaoTipo: type, itemType: item.itemType, supplierId: supplier.id, supplierName: supplier.name,
            ...(split ? { desdobroFormalizacao: desdobros[0] } : {}),
            finalPrice: doc.itens.find((input) => input.codigo === item.codigo).preco
          });
        }
        delete child._id;
        delete child.notificationFollowers;
        delete child.notificationMuted;
        delete child.notificationFollowStarts;
        delete child.notificationMuteStarts;
        created.push(child);
      }
      const failed = new Set(fracassados);
      const setFields = {
        itens: parent.itens.map((item) => itemResults.has(item.codigo) ? { ...item, ...itemResults.get(item.codigo) }
          : failed.has(item.codigo) ? { ...item, fracassado: true } : item),
        status: "formalizado"
      };
      const allDesdobros = new Set(parent.desdobros || []);
      for (const [type, values] of desdobrosByType) {
        if (!parent[`desdobros${type}`]?.length) setFields[`desdobros${type}`] = values;
        values.forEach((value) => allDesdobros.add(value));
      }
      if (allDesdobros.size) setFields.desdobros = [...allDesdobros];
      const comments = staged.map(({ type, doc }) => systemComment(`AF/OS ${type} ${doc.numero} gerada por ${req.session.displayName}.`, req.session));
      if (failed.size) comments.push(systemComment(`Dispensa encerrada com ${failed.size} item(ns) fracassado(s).`, req.session));
      const result = await orders.updateOne({ id: parent.id, origem: "dispensa", status: "aprovado", versao }, {
        $set: setFields, $unset: { formalizacaoRascunho: "" }, $inc: { versao: 1 },
        $push: { comentarios: { $each: comments } }, ...participationUpdate(req.session)
      }, { session });
      if (!result.matchedCount) throw fail(409, "Dispensa alterada. Atualize a página.");
      return created;
    });
  } catch (error) {
    if (error.code === 11000 && error.keyPattern?.codigos_documento) throw fail(409, "Já existe um pedido com esta AF ou OS e ano.");
    throw error;
  }
  res.status(201).json({ children });
}

module.exports = { saveDraft, closeFormalization };
