"use strict";

const { reserveRecord } = require("./catalog-links");

const crypto = require("node:crypto");
const multer = require("multer");
const { fail, transaction } = require("./departments");
const { supplierIdentity, supplierContactFields } = require("./suppliers");
const { extractHomologation } = require("./import-parser");
const { extractTenderWorkbook, extractCatalogWorkbook } = require("./excel-import");
const { expirationDate } = require("./tender-date");

const key = (value) => value.trim().replace(/\s+/g, " ").toLocaleLowerCase("pt-BR");
const normalizeUnit = (value) => {
  const singularize = (word) => {
    if (word === "meses") return "mês";
    if (word.endsWith("ões") || word.endsWith("ães") || word.endsWith("ãos")) return `${word.slice(0, -3)}ão`;
    if (word.endsWith("ais")) return `${word.slice(0, -3)}al`;
    if (word.endsWith("éis")) return `${word.slice(0, -3)}el`;
    if (word.endsWith("óis")) return `${word.slice(0, -3)}ol`;
    if (word.endsWith("zes") || word.endsWith("res")) return word.slice(0, -2);
    return word.endsWith("s") ? word.slice(0, -1) : word;
  };
  const normalized = value.trim().replace(/\s+/g, " ").toLocaleLowerCase("pt-BR")
    .split(" ").map(singularize).join(" ");
  return normalized ? `${normalized[0].toLocaleUpperCase("pt-BR")}${normalized.slice(1)}` : normalized;
};
const unitKey = (value) => key(normalizeUnit(value)).normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const shortNameFromDescription = (description) => {
  const normalized = description.replace(/\s+/g, " ").trim();
  let shortName = "";
  for (const word of normalized.split(" ")) {
    const candidate = shortName ? `${shortName} ${word}` : word;
    if (candidate.length > 100) break;
    shortName = candidate;
  }
  return shortName || normalized.slice(0, 100);
};
const text = (value, label, max, preserveWhitespace = false) => {
  if (typeof value !== "string" || value.trim().length < 1 || value.trim().length > max) {
    throw fail(400, `Informe ${label} com até ${max} caracteres.`);
  }
  const trimmed = value.trim();
  return preserveWhitespace ? trimmed : trimmed.replace(/\s+/g, " ");
};

function validateImport(body, preview = false) {
  const { type } = body || {};
  let items = body?.items;
  if (body?.batches !== undefined) {
    if (type !== "pregoes" || items !== undefined || !Array.isArray(body.batches) || !body.batches.length ||
        body.batches.length > 5 || body.batches.some((batch) => !Array.isArray(batch) || !batch.length || batch.length > 200)) {
      throw fail(400, "Informe até 5 blocos de 1 a 200 itens de pregão.");
    }
    items = body.batches.flat();
  }
  const maxItems = type === "pregoes" && (preview || body?.batches !== undefined) ? 1000 : 200;
  if (!["pregoes", "fornecedores", "itens"].includes(type) || !Array.isArray(items) || !items.length || items.length > maxItems) {
    throw fail(400, `Selecione o tipo e informe entre 1 e ${maxItems} registros.`);
  }
  const name = type === "pregoes" ? text(body.name, "a identificação do pregão", 120) : "";
  const number = type === "pregoes" ? text(body.number, "o número do pregão", 30) : "";
  const expiresOn = type === "pregoes" && !preview ? expirationDate(body.expiresOn) : "";
  if (type === "pregoes" && !/^\d{1,20}\/\d{4}$/.test(number)) throw fail(400, "Informe o número do pregão no formato número/ano.");
  const seen = new Set();
  const records = items.map((item) => {
    if (!item || typeof item !== "object") throw fail(400, "Registro de importação inválido.");
    const record = {};
    if (type === "fornecedores" || (type === "pregoes" && (item.supplierName || item.supplierCnpj))) {
      record.supplier = supplierIdentity({ name: item.supplierName, cnpj: item.supplierCnpj });
    }
    if (type === "fornecedores") {
      const contact = { address: item.address, phone: item.phone, email: item.email, cep: item.cep,
        number: item.supplierNumber, complement: item.complement, observation: item.observation };
      if (Object.values(contact).some((value) => value !== undefined && value !== "")) {
        Object.assign(record.supplier, supplierContactFields(contact));
      }
    }
    if (type !== "fornecedores") {
      record.description = text(item.description, "a descrição do item", 2000, true);
      if (record.description.length < 2) throw fail(400, "A descrição do item deve ter pelo menos dois caracteres.");
      record.unit = normalizeUnit(text(item.unit, "a unidade", 20));
      if (type === "itens" && item.shortName !== undefined && item.shortName !== "") {
        record.shortName = text(item.shortName, "o nome abreviado", 100);
        if (record.shortName.length < 2) throw fail(400, "O nome abreviado deve ter pelo menos dois caracteres.");
      }
    }
    if (type === "pregoes") {
      const brand = item.brand === undefined ? "" : item.brand;
      record.brand = typeof brand === "string" && !brand.trim() && (preview || !record.supplier) ? "" : text(brand, "a marca", 120);
      const { lot, number, quantity, price } = item;
      if (!preview && !Number.isSafeInteger(quantity)) throw fail(400, "Informe quantidades inteiras para os itens.");
      if (!Number.isSafeInteger(lot) || lot < 1 || !Number.isSafeInteger(number) || number < 1 ||
          typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0 || quantity > 1e9 ||
          Math.abs(quantity * 1000 - Math.round(quantity * 1000)) > 1e-6 ||
          (((record.supplier && !preview) || price != null) && (typeof price !== "number" || !Number.isFinite(price) || price < 0 || price > 1e9 ||
          Math.abs(price * 100 - Math.round(price * 100)) > 1e-6))) {
        throw fail(400, "Revise lote, item, quantidade e preço na prévia.");
      }
      const identity = `${lot}:${number}`;
      if (seen.has(identity)) throw fail(400, "Há itens duplicados no mesmo lote.");
      seen.add(identity);
      Object.assign(record, { lot, number, quantity, price });
    }
    return record;
  });
  return { type, name, number, expiresOn, records };
}

function mountImports(app, db, authenticate, allow, wrap) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 1, fieldSize: 100 } });
  app.post("/api/imports/preview", authenticate, allow("comprador"), upload.single("file"), wrap(async (req, res) => {
    const type = req.body.type || "fornecedores";
    if (!["pregoes", "fornecedores", "itens"].includes(type)) throw fail(400, "Tipo de importação inválido.");
    if (type === "pregoes" || (req.file && /\.xlsx$/i.test(req.file.originalname))) {
      if (!req.file || !/\.xlsx$/i.test(req.file.originalname) || !req.file.buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
        throw fail(400, "Envie uma planilha .xlsx válida de até 5 MB.");
      }
      const result = type === "pregoes" ? await extractTenderWorkbook(req.file.buffer) : await extractCatalogWorkbook(req.file.buffer, type);
      const validated = validateImport({ type, ...result }, true);
      result.items.forEach((item, index) => {
        if (validated.records[index].unit) item.unit = validated.records[index].unit;
      });
      return res.json(result);
    }
    if (!req.file || !/\.pdf$/i.test(req.file.originalname) || req.file.buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw fail(400, "Envie um PDF válido de até 5 MB.");
    }
    const result = await extractHomologation(req.file.buffer);
    if (result.items.length > 200) throw fail(400, "O PDF contém mais de 200 itens; divida o documento antes de importar.");
    res.json(result);
  }));
  app.post("/api/imports", authenticate, allow("comprador"), wrap(async (req, res) => {
    const { type, name, number, expiresOn, records } = validateImport(req.body);
    let response;
    try {
      response = await transaction(db, async (session) => {
        await db.collection("counters").findOneAndUpdate({ _id: "imports" }, { $inc: { value: 1 } },
          { upsert: true, returnDocument: "after", session });
        if (type === "pregoes") {
          const tenders = await db.collection("tenders").find({}, { session, projection: { name: 1, number: 1 } }).toArray();
          const numberKey = number.replace(/^0+(?=\d)/, "");
          if (tenders.some((tender) => typeof tender.name === "string" && typeof tender.number === "string" &&
              key(tender.name) === key(name) && tender.number.trim().replace(/^0+(?=\d)/, "") === numberKey)) {
            throw fail(409, "Já existe um pregão com este nome e número. Nenhuma alteração foi salva.");
          }
        }
        const suppliers = await db.collection("suppliers").find({}, { session }).toArray();
        const units = await db.collection("units").find({}, { session }).toArray();
        const products = await db.collection("catalogItems").find({}, { session }).toArray();
        const counts = { suppliers: 0, units: 0, items: 0 };
        const entries = [];
        for (const record of records) {
          let supplier;
          if (record.supplier) {
            supplier = suppliers.find((entry) => entry.code === record.supplier.code);
            if (!supplier) {
              supplier = { id: crypto.randomUUID(), address: "", phone: "", email: "", ...record.supplier };
              await db.collection("suppliers").insertOne(supplier, { session });
              suppliers.push(supplier);
              counts.suppliers++;
            }
          }
          let product;
          if (record.description) {
            const matchingUnits = units.filter((entry) => unitKey(entry.name) === unitKey(record.unit) ||
              (entry.abbreviation && unitKey(entry.abbreviation) === unitKey(record.unit)));
            if (matchingUnits.length > 1) throw fail(409, `Há mais de uma unidade correspondente a ${record.unit}.`);
            let unit = matchingUnits[0];
            if (!unit) {
              unit = { id: crypto.randomUUID(), name: normalizeUnit(record.unit), abbreviation: normalizeUnit(record.unit), description: "" };
              await db.collection("units").insertOne(unit, { session });
              units.push(unit);
              counts.units++;
            }
            if (!await reserveRecord(db, "units", { id: unit.id }, session)) throw fail(409, "Unidade removida durante a importação.");
            const unitName = normalizeUnit(unit.name);
            const matches = products.filter((entry) => entry.unitId === unit.id &&
              key(entry.description || entry.name) === key(record.description));
            if (matches.length > 1) throw fail(409, "Há mais de um item correspondente à mesma descrição e unidade.");
            product = matches[0];
            if (!product) {
              const shortName = record.shortName || shortNameFromDescription(record.description);
              product = { id: crypto.randomUUID(), name: shortName, abbreviation: shortName.slice(0, 20),
                description: record.description, unitId: unit.id, unit: unitName };
              await db.collection("catalogItems").insertOne(product, { session });
              products.push(product);
              counts.items++;
            }
          }
          if (type === "pregoes") {
            if (!await reserveRecord(db, "catalogItems", { id: product.id }, session)) throw fail(409, "Item removido durante a importação.");
            if (supplier && !await reserveRecord(db, "suppliers", { id: supplier.id }, session)) throw fail(409, "Fornecedor removido durante a importação.");
            entries.push({
            id: crypto.randomUUID(), itemId: product.id, description: product.name, unit: normalizeUnit(product.unit),
            lot: record.lot, number: record.number, winnerMode: "item",
            ...(supplier ? { supplierId: supplier.id, supplierCode: supplier.code, supplierName: supplier.name } : {}),
            ...(record.price != null ? { price: record.price } : {}), brand: record.brand,
            total: Math.round(record.quantity * 1000), allocations: []
            });
          }
        }
        let tenderId = "";
        if (type === "pregoes") {
          const tender = { id: crypto.randomUUID(), name, number, expiresOn, items: entries,
            limitsByDepartment: false, incompleta: false, revision: 0 };
          await db.collection("tenders").insertOne(tender, { session });
          tenderId = tender.id;
        }
        return { ...counts, tenderId };
      });
    } catch (error) {
      if (error.code === 11000) throw fail(409, "O cadastro já existe ou foi importado por outro usuário. Atualize e tente novamente.");
      throw error;
    }
    res.status(201).json(response);
  }));
}

module.exports = { mountImports, normalizeUnit, shortNameFromDescription, validateImport };
