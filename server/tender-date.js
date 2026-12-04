"use strict";

const { fail } = require("./departments");

function isExpirationDate(value) {
  const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : new Date(NaN);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function expirationDate(value) {
  if (!isExpirationDate(value)) {
    throw fail(400, "Informe uma data de expiração válida.");
  }
  return value;
}

function today() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

module.exports = { expirationDate, isExpirationDate, today };
