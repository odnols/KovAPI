"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseHomologation } = require("../server/import-parser");

const sample = `TERMO DE HOMOLOGACAO
Pregao Eletronico - Registro de Precos n 010/2026
Para a licitante FORNECEDOR EXEMPLO LTDA, inscrita no CNPJ sob o n 12.345.678/0001-90,
ITEM DESCRICAO QUANT. UNIDADE MARCA VALOR UNIT. VALOR TOTAL
1
BLOCO COM 50 FOLHAS
5 UNIDADE MARCA R$ 20,30 R$ 101,50
16 PAPEL COM 100 FOLHAS
15 PACOTE MARCA R$ 31,90 R$ 478,50`;

test("lê itens do fornecedor e usa lote padrão quando não informado", () => {
  const result = parseHomologation(sample);
  assert.equal(result.name, "Pregão Eletrônico 010/2026");
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.items.map(({ number, lot, quantity, unit, price }) => ({ number, lot, quantity, unit, price })), [
    { number: 1, lot: 1, quantity: 5, unit: "UNIDADE", price: 20.3 },
    { number: 16, lot: 1, quantity: 15, unit: "PACOTE", price: 31.9 }
  ]);
  assert.equal(result.items[0].description, "BLOCO COM 50 FOLHAS");
  assert.equal(result.items[0].supplierCnpj, "12345678000190");
});

test("não aceita dados ausentes, linhas ignoradas ou valores divergentes", () => {
  assert.throws(() => parseHomologation(sample.replace("R$ 101,50", "R$ 102,50")), /conferir/);
  assert.throws(() => parseHomologation(sample.replace("Pregao Eletronico", "PROCESSO")), /número do pregão/);
  assert.throws(() => parseHomologation(sample + "\nR$ 1,00 R$ 2,00"), /identificar o número/);
});

test("aceita descrições de até 2000 caracteres em PDFs reconhecidos", () => {
  assert.equal(parseHomologation(sample.replace("BLOCO COM 50 FOLHAS", "A".repeat(2000))).items[0].description.length, 2000);
  assert.throws(() => parseHomologation(sample.replace("BLOCO COM 50 FOLHAS", "A".repeat(2001))), /descrição/);
});

test("reconhece lote indicado e lote em coluna", () => {
  const withLot = sample.replace("ITEM DESCRICAO", "LOTE 3\nITEM DESCRICAO");
  assert.deepEqual(parseHomologation(withLot).items.map((item) => item.lot), [3, 3]);
  const withColumn = sample.replace("ITEM DESCRICAO", "LOTE ITEM DESCRICAO").replace("\n1\n", "\n3 1\n").replace("\n16 PAPEL", "\n4 16 PAPEL");
  assert.deepEqual(parseHomologation(withColumn).items.map((item) => [item.lot, item.number]), [[3, 1], [4, 16]]);
  assert.throws(() => parseHomologation(sample.replace("ITEM DESCRICAO", "ITEM LOTE DESCRICAO")), /ordem das colunas/);
});
