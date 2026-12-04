"use strict";

const crypto = require("node:crypto");
const { fail } = require("./departments");

const supplierContactFields = (body) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "Informe os dados de contato do fornecedor.");
  const text = (value, label, max) => {
    if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
      throw fail(400, `Informe ${label} com até ${max} caracteres.`);
    }
    return value.trim().replace(/\s+/g, " ");
  };
  const address = text(body?.address, "o endereço", 300);
  const phone = text(body?.phone, "o telefone", 30);
  const email = text(body?.email, "o e-mail", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail(400, "Informe um e-mail válido.");
  const optional = (value, label, max) => {
    if (typeof value !== "string" || value.trim().length > max) throw fail(400, `Informe ${label} com até ${max} caracteres.`);
    return value.trim();
  };
  const extra = {};
  if (body.cep !== undefined) {
    const cep = optional(body.cep, "o CEP", 9);
    if (cep && !/^\d{5}-?\d{3}$/.test(cep)) throw fail(400, "Informe um CEP com 8 dígitos.");
    const digits = cep.replace("-", "");
    extra.cep = digits ? `${digits.slice(0, 5)}-${digits.slice(5)}` : "";
  }
  if (body.number !== undefined) extra.number = optional(body.number, "o número", 30);
  if (body.complement !== undefined) extra.complement = optional(body.complement, "o complemento", 120);
  if (body.observation !== undefined) extra.observation = optional(body.observation, "a observação", 500);
  return { address, phone, email, ...extra };
};

const supplierIdentity = (body) => {
  const name = body?.name;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 120) throw fail(400, "Informe o nome com até 120 caracteres.");
  if (typeof body?.cnpj !== "string" || !body.cnpj.trim() || body.cnpj.trim().length > 18) throw fail(400, "Informe o CPF ou CNPJ com até 18 caracteres.");
  const cnpj = body.cnpj.trim().toUpperCase().replace(/[\s./-]/g, "");
  if (!/^(?:\d{11}|[A-Z0-9]{14})$/.test(cnpj)) throw fail(400, "Informe um CPF com 11 dígitos ou um CNPJ com 14 caracteres.");
  const code = crypto.createHash("sha256").update(`${cnpj.length === 11 ? "CPF" : "CNPJ"}:${cnpj}`).digest("hex").slice(0, 16);
  return { name: name.trim().replace(/\s+/g, " "), cnpj, code };
};
const supplierFields = (body) => ({ ...supplierIdentity(body), ...supplierContactFields(body) });

function mountSuppliers(app, db, authenticate, allow, wrap) {
  const suppliers = db.collection("suppliers");
  app.get("/api/suppliers", authenticate, allow("comprador"), wrap(async (req, res) => {
    const [all, users] = await Promise.all([
      suppliers.find({}, { projection: { _id: 0 } }).sort({ name: 1 }).toArray(),
      db.collection("users").find({ role: "fornecedor" }, { projection: { _id: 0, supplierCode: 1, accountStatus: 1 } }).toArray()
    ]);
    res.json(all.map((supplier) => ({
      ...supplier,
      representativeCount: users.filter((user) => user.supplierCode === supplier.code &&
        (user.accountStatus === "approved" || user.accountStatus === undefined)).length
    })));
  }));
  app.post("/api/suppliers", authenticate, allow("comprador"), wrap(async (req, res) => {
    const supplier = { id: crypto.randomUUID(), ...supplierFields(req.body) };
    try { await suppliers.insertOne(supplier); }
    catch (error) {
      if (error.code === 11000) throw fail(409, "Já existe um fornecedor com este CPF ou CNPJ.");
      throw error;
    }
    delete supplier._id;
    res.status(201).json(supplier);
  }));
  app.patch("/api/suppliers/:id", authenticate, allow("comprador"), wrap(async (req, res) => {
    const fields = supplierFields(req.body);
    const existing = await suppliers.findOne({ id: req.params.id });
    if (!existing) throw fail(404, "Fornecedor não encontrado.");
    if (existing.code !== fields.code) throw fail(400, "O CPF ou CNPJ do fornecedor não pode ser alterado.");
    const result = await suppliers.findOneAndUpdate({ id: req.params.id }, { $set: fields }, { returnDocument: "after", projection: { _id: 0 } });
    res.json(result);
  }));
}

module.exports = { mountSuppliers, supplierContactFields, supplierIdentity };
