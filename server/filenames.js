"use strict";

function normalizeFilename(value) {
  if (typeof value !== "string") return value;
  // Busboy/Multer can decode UTF-8 multipart filename bytes as Latin-1.
  // Repair only the recognizable mojibake pattern; already-correct names stay untouched.
  if (!/(?:Ã[\u0080-\u00ff]|Â[\u0080-\u00ff])/.test(value)) return value;
  const repaired = Buffer.from(value, "latin1").toString("utf8");
  return repaired.includes("\uFFFD") ? value : repaired;
}

function safeFilename(value) {
  return normalizeFilename(value)
    .replace(/[\x00-\x1f\x7f/\\]/g, "_")
    .slice(-120);
}

function contentDisposition(disposition, filename) {
  const safe = safeFilename(filename || "documento");
  const fallback = safe.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

module.exports = { normalizeFilename, safeFilename, contentDisposition };
