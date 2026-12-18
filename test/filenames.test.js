"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeFilename, safeFilename, contentDisposition } = require("../server/filenames");

test("corrige nomes multipart UTF-8 interpretados como Latin-1", () => {
  assert.equal(normalizeFilename("LicitaÃ§Ã£o.pdf"), "Licitação.pdf");
  assert.equal(normalizeFilename("AÃ§Ã£o.pdf"), "Ação.pdf");
});

test("preserva nomes já corretos e nomes ASCII", () => {
  assert.equal(normalizeFilename("Licitação.pdf"), "Licitação.pdf");
  assert.equal(normalizeFilename("documento-123.pdf"), "documento-123.pdf");
});

test("normaliza nomes antigos também na saída e cria Content-Disposition UTF-8", () => {
  assert.equal(safeFilename("LicitaÃ§Ã£o.pdf"), "Licitação.pdf");
  assert.ok(contentDisposition("attachment", "Licitação.pdf").includes("filename*=UTF-8''Licita%C3%A7%C3%A3o.pdf"));
});
