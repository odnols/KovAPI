"use strict";

const ExcelJS = require("exceljs");
const yauzl = require("yauzl");
const { fail } = require("./departments");

const legacyHeaders = ["Item", "Lote", "Descrição completa", "Unidade", "Quantidade", "Preço unitário", "Fornecedor", "CPF/CNPJ"];
const headers = ["Lote", "Item", "Descrição completa", "Marca", "Unidade", "Quantidade", "Preço unitário", "CPF/CNPJ", "Fornecedor"];
const legacyBrandHeaders = [...legacyHeaders, "Marca"];
const supplierHeaders = ["Fornecedor", "CPF/CNPJ", "Endereço", "Telefone", "E-mail", "CEP", "Número", "Complemento", "Observação"];
const itemHeaders = ["Nome abreviado", "Descrição completa", "Unidade"];
const maxExpanded = 25 * 1024 * 1024;

function checkArchive(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error) return reject(fail(400, "A planilha não é um arquivo Excel válido."));
      let total = 0;
      let finished = false;
      const abort = () => {
        if (finished) return;
        finished = true;
        zip.close();
        reject(fail(400, "A planilha é inválida ou excede o limite de descompactação."));
      };
      if (zip.entryCount > 200) return abort();
      zip.on("error", abort);
      zip.on("end", () => { if (!finished) { finished = true; resolve(); } });
      zip.on("entry", (entry) => {
        if (entry.uncompressedSize > maxExpanded - total) return abort();
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return abort();
          stream.on("error", abort);
          stream.on("data", (chunk) => {
            total += chunk.length;
            if (total > maxExpanded) { stream.destroy(); abort(); }
          });
          stream.on("end", () => { if (!finished) zip.readEntry(); });
        });
      });
      zip.readEntry();
    });
  });
}

function cellValue(row, column, label, optional = false) {
  let value = row.getCell(column).value;
  if (value && typeof value === "object" && Array.isArray(value.richText) &&
      value.richText.every((part) => typeof part.text === "string")) {
    value = value.richText.map((part) => part.text).join("");
  }
  if ((value === null || value === "") && optional) return "";
  if (typeof value !== "string" && typeof value !== "number") {
    throw fail(400, `Revise ${label} na linha ${row.number}; fórmulas e células vazias não são aceitas.`);
  }
  return value;
}

async function loadWorkbook(buffer) {
  await checkArchive(buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch (error) {
    throw fail(400, "Não foi possível ler a planilha Excel.");
  }
  return workbook;
}

function checkSheet(sheet, expected, headerRow, label, maxRecords = 200) {
  if (!sheet || sheet.rowCount > headerRow + maxRecords || sheet.columnCount > expected.length ||
      sheet.getRow(headerRow).values.slice(1).length !== expected.length ||
      expected.some((header, index) => sheet.getRow(headerRow).getCell(index + 1).value !== header)) {
    throw fail(400, `Use o modelo de ${label} sem alterar os cabeçalhos, com até ${maxRecords} linhas de registros.`);
  }
}

async function extractTenderWorkbook(buffer) {
  const workbook = await loadWorkbook(buffer);
  const sheet = workbook.getWorksheet("Pregão");
  const legacy = sheet?.getRow(4).getCell(1).value === "Item";
  const hasBrand = !legacy || sheet?.getRow(4).values[9] === "Marca";
  const expected = legacy ? (hasBrand ? legacyBrandHeaders : legacyHeaders) : headers;
  checkSheet(sheet, expected, 4, "pregão", 1000);
  const name = cellValue(sheet.getRow(1), 2, "a identificação do pregão");
  const number = cellValue(sheet.getRow(2), 2, "o número do pregão");
  const items = [];
  for (let index = 5; index <= sheet.rowCount; index++) {
    const row = sheet.getRow(index);
    if (!row.hasValues) continue;
    const item = cellValue(row, legacy ? 1 : 2, "o item");
    const lot = cellValue(row, legacy ? 2 : 1, "o lote", true);
    const description = cellValue(row, 3, "a descrição");
    const unit = cellValue(row, legacy ? 4 : 5, "a unidade");
    const quantity = cellValue(row, legacy ? 5 : 6, "a quantidade");
    const price = cellValue(row, legacy ? 6 : 7, "o preço unitário", true);
    const supplierName = cellValue(row, legacy ? 7 : 9, "o fornecedor", true);
    const supplierCnpj = cellValue(row, 8, "o CPF/CNPJ", true);
    const brand = hasBrand ? cellValue(row, legacy ? 9 : 4, "a marca", true) : "";
    if (typeof item !== "number" || (lot !== "" && typeof lot !== "number") ||
        typeof quantity !== "number" || (price !== "" && typeof price !== "number") ||
        typeof description !== "string" || typeof unit !== "string" ||
        typeof supplierName !== "string" || typeof supplierCnpj !== "string" || typeof brand !== "string") {
      throw fail(400, `Revise os tipos de dados na linha ${index}: use números para item, lote, quantidade e preço; CPF/CNPJ deve ser texto.`);
    }
    items.push({ number: item, lot: lot === "" ? 1 : lot, description, unit, quantity, price: price === "" ? null : price, supplierName, supplierCnpj, brand });
  }
  return { name, number, items };
}

async function extractCatalogWorkbook(buffer, type) {
  const workbook = await loadWorkbook(buffer);
  const supplier = type === "fornecedores";
  const expected = supplier ? supplierHeaders : itemHeaders;
  const sheet = workbook.getWorksheet(supplier ? "Fornecedores" : "Itens");
  checkSheet(sheet, expected, 1, type);
  const fields = supplier
    ? ["supplierName", "supplierCnpj", "address", "phone", "email", "cep", "supplierNumber", "complement", "observation"]
    : ["shortName", "description", "unit"];
  const items = [];
  for (let index = 2; index <= sheet.rowCount; index++) {
    const row = sheet.getRow(index);
    if (!row.hasValues) continue;
    const record = {};
    for (let column = 0; column < fields.length; column++) {
      const optional = supplier && column >= 2;
      const value = cellValue(row, column + 1, expected[column], optional);
      if (typeof value !== "string" && !(fields[column] === "supplierNumber" && typeof value === "number")) {
        throw fail(400, `Preencha ${expected[column]} como texto na linha ${index}.`);
      }
      record[fields[column]] = String(value).trim();
      if (!optional && !record[fields[column]]) throw fail(400, `Preencha ${expected[column]} na linha ${index}.`);
    }
    items.push(record);
  }
  return { name: "", number: "", items };
}

module.exports = { extractTenderWorkbook, extractCatalogWorkbook, headers, supplierHeaders, itemHeaders };
