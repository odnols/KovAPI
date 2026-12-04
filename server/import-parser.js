"use strict";

const { fail } = require("./departments");

const money = (value) => Number(value.replace(/\./g, "").replace(",", "."));
const normalize = (value) => value.replace(/\s+/g, " ").trim();

function parseHomologation(text) {
  const heading = /preg[aã]o\s+eletr[oô]nico[\s\S]{0,150}?(\d+\s*\/\s*\d{4})/i.exec(text);
  if (!heading) throw fail(400, "Não foi possível identificar o número do pregão no PDF.");
  const suppliers = [...text.matchAll(/para\s+(?:a|o)\s+licitante\s+([\s\S]{1,200}?),\s*inscrit[ao]\s+no\s+CNPJ\s+sob\s+o\s+n[\sº°o.]*([\d./-]{14,18})/gi)];
  const supplierMarkers = [...text.matchAll(/para\s+(?:a|o)\s+(?:licitante|empresa)\b/gi)];
  if (!suppliers.length || supplierMarkers.length !== suppliers.length) throw fail(400, "Não foi possível identificar todos os fornecedores no PDF.");
  const result = [];
  for (let index = 0; index < suppliers.length; index++) {
    const supplier = suppliers[index];
    const block = text.slice(supplier.index + supplier[0].length, suppliers[index + 1]?.index ?? text.length);
    if (/\bITEM\s+LOTE\b/i.test(block)) throw fail(400, "A ordem das colunas de lote deste PDF não é suportada.");
    const lotColumn = /\bLOTE\s+ITEM\b/i.test(block);
    const lots = [...block.matchAll(/\bLOTE\s+(?:N[º°o.]?\s*)?(\d+)\b/gi)];
    const pairs = [...block.matchAll(/R\$\s*([\d.]+,\d{2})\s+R\$\s*([\d.]+,\d{2})/g)];
    let previous = 0;
    for (const pair of pairs) {
      const start = previous;
      const segment = block.slice(start, pair.index);
      previous = pair.index + pair[0].length;
      if (segment.length > 4000) throw fail(400, "Uma linha do PDF é muito grande para ser conferida.");
      const row = (lotColumn ? /(?:^|\n)\s*(\d+)\s+(\d+)\s+/ : /(?:^|\n)\s*(\d+)\s+/).exec(segment);
      if (!row) throw fail(400, "Não foi possível identificar o número de um item no PDF.");
      const itemNumber = row[lotColumn ? 2 : 1];
      const price = money(pair[1]);
      const total = money(pair[2]);
      if (price === 0) throw fail(400, `O item ${itemNumber} tem preço zero e não pode ser conferido automaticamente.`);
      const prefix = segment.slice(row.index + row[0].length);
      const candidates = [...prefix.matchAll(/(?:^|\s)(\d+(?:[.,]\d{1,3})?)\s+([A-ZÀ-Ú][A-ZÀ-Ú0-9/.-]*)(?=\s|$)/g)]
        .filter((entry) => {
          const value = Number(entry[1].replace(",", "."));
          return Number.isFinite(value) && value > 0 && Math.abs(Math.round(value * price * 100) - Math.round(total * 100)) <= 1;
        });
      const candidate = candidates.at(-1);
      if (!candidate || !Number.isFinite(price)) {
        throw fail(400, `Não foi possível conferir o valor total do item ${itemNumber}.`);
      }
      const description = normalize(prefix.slice(0, candidate.index));
      if (description.length < 2 || description.length > 2000 || /\bp[aá]gina\b/i.test(description)) {
        throw fail(400, `Não foi possível conferir a descrição do item ${itemNumber}.`);
      }
      const lot = lots.filter((entry) => entry.index < start + row.index).at(-1);
      result.push({ number: Number(itemNumber), lot: lotColumn ? Number(row[1]) : lot ? Number(lot[1]) : 1,
        description,
        quantity: Number(candidate[1].replace(",", ".")), unit: normalize(candidate[2]), price, supplierName: normalize(supplier[1]),
        supplierCnpj: supplier[2].replace(/\D/g, "") });
    }
    if (!pairs.length) throw fail(400, "Não foi possível identificar os itens de um dos fornecedores.");
  }
  const totalPairs = [...text.matchAll(/R\$\s*[\d.]+,\d{2}\s+R\$\s*[\d.]+,\d{2}/g)].length;
  if (totalPairs !== result.length) throw fail(400, "O PDF contém valores que não foram associados aos itens com segurança.");
  const number = heading[1].replace(/\s/g, "");
  return { name: `Pregão Eletrônico ${number}`, number, items: result };
}

async function extractHomologation(buffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loading = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: false });
  let document;
  try {
    document = await loading.promise;
    if (document.numPages > 200) throw fail(400, "O PDF ultrapassa o limite de 200 páginas.");
    const pages = [];
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      pages.push(content.items.map((item) => `${item.str || ""}${item.hasEOL ? "\n" : " "}`).join(""));
      if (pages.reduce((size, page) => size + page.length, 0) > 250000) throw fail(400, "O texto do PDF é muito grande para importar.");
    }
    return parseHomologation(pages.join("\n"));
  } catch (error) {
    if (error.status) throw error;
    throw fail(400, "Não foi possível ler o PDF. Verifique se contém texto selecionável.");
  } finally {
    await loading.destroy();
  }
}

module.exports = { extractHomologation, parseHomologation };
