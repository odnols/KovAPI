"use strict";

const readline = require("node:readline");
const { Writable } = require("node:stream");
const { connectDatabase } = require("./db");
const { hashPassword } = require("./auth");
const { transaction, validateDepartmentIds, reserveDepartments } = require("./departments");

async function main() {
  const username = (process.argv[2] || "").trim().toLowerCase();
  const role = process.argv[3];
  const extra = (process.argv[4] || "").toLowerCase();
  if (!/^[a-z0-9._-]{3,50}$/.test(username)) throw new Error("Informe um usuário de 3 a 50 caracteres: letras, números, ponto, traço ou sublinhado.");
  if (!["solicitador", "comprador", "administrador", "fornecedor"].includes(role)) throw new Error("Informe o perfil: solicitador, comprador, administrador ou fornecedor.");
  if (role === "fornecedor" ? !/^[a-f0-9]{16}$/.test(extra) : ["comprador", "administrador"].includes(role) && Boolean(extra)) {
    throw new Error("Informe o código de 16 caracteres apenas para contas de fornecedor.");
  }
  const departmentIds = role === "solicitador" ? validateDepartmentIds(extra ? extra.split(",") : []) : [];
  if (!process.stdin.isTTY) throw new Error("Execute este comando em um terminal interativo.");
  const output = new Writable({ write(chunk, encoding, callback) { callback(); } });
  const prompt = readline.createInterface({ input: process.stdin, output, terminal: true });
  process.stdout.write("Senha (mínimo 12 caracteres): ");
  const password = await new Promise((resolve) => prompt.question("", resolve));
  process.stdout.write("\nConfirme a senha: ");
  const confirmation = await new Promise((resolve) => prompt.question("", resolve));
  prompt.close();
  process.stdout.write("\n");
  if (password.length < 12 || password.length > 128) throw new Error("A senha deve ter entre 12 e 128 caracteres.");
  if (password !== confirmation) throw new Error("As senhas não coincidem.");
  const { client, db } = await connectDatabase();
  try {
    const user = { username, role, supplierCode: role === "fornecedor" ? extra : "", departmentIds, passwordHash: await hashPassword(password) };
    if (role === "solicitador") {
      await transaction(db, async (session) => {
        await reserveDepartments(db, departmentIds, session);
        await db.collection("users").insertOne(user, { session });
      });
    } else {
      await db.collection("users").insertOne(user);
    }
    console.log("Conta criada.");
  } finally {
    await client.close();
  }
}

main().catch((error) => { console.error("Não foi possível criar a conta:", error.code === 11000 ? "Usuário já existe." : error.message); process.exitCode = 1; });
