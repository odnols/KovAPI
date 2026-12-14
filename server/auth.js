"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scrypt = promisify(crypto.scrypt);
const options = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

async function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = await scrypt(password, salt, 64, options);
  return `${salt}:${hash.toString("hex")}`;
}

async function verifyPassword(password, stored) {
  const [salt, expected] = stored.split(":");
  if (!/^[a-f0-9]{32}$/.test(salt) || !/^[a-f0-9]{128}$/.test(expected || "")) return false;
  const hash = await scrypt(password, salt, 64, options);
  return crypto.timingSafeEqual(hash, Buffer.from(expected, "hex"));
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function isStrongPassword(password) {
  return typeof password === "string" && password.length >= 8 && password.length <= 128 &&
    /\p{L}/u.test(password) && /\p{N}/u.test(password) && /[\p{P}\p{S}]/u.test(password);
}

module.exports = { hashPassword, verifyPassword, hashToken, isStrongPassword };
