"use strict";

require("dotenv").config();
const { MongoClient } = require("mongodb");

async function connectDatabase() {
  if (!process.env.MONGODB_URI || !process.env.MONGODB_DB) {
    throw new Error("Configure MONGODB_URI e MONGODB_DB.");
  }
  const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    const db = client.db(process.env.MONGODB_DB);
    await Promise.all([
      db.collection("orders").createIndex({ id: 1 }, { unique: true }),
      db.collection("orders").createIndex({ codigo_publico: 1 }, { unique: true, sparse: true }),
      db.collection("orders").createIndex({ tenderId: 1 }),
      db.collection("orders").createIndex({ deliveryLocationId: 1 }),
      db.collection("orders").createIndex({ "itens.catalogItemId": 1 }),
      db.collection("orders").createIndex({ "itens.supplierId": 1 }),
      db.collection("orders").createIndex({ notificationFollowers: 1 }),
      db.collection("orders").createIndex({ codigo_fornecedor: 1, status: 1 }),
      db.collection("orders").createIndex({ codigos_documento: 1 }, { unique: true, sparse: true }),
      db.collection("users").createIndex({ username: 1 }, { unique: true }),
      db.collection("users").createIndex({ emailKey: 1 }, { unique: true, sparse: true }),
      db.collection("departments").createIndex({ id: 1 }, { unique: true }),
      db.collection("departments").createIndex({ nameKey: 1 }, { unique: true }),
      db.collection("units").createIndex({ id: 1 }, { unique: true }),
      db.collection("itemNatures").createIndex({ id: 1 }, { unique: true }),
      db.collection("catalogItems").createIndex({ natureId: 1 }),
      db.collection("catalogItems").createIndex({ unitId: 1 }),
      db.collection("catalogItems").createIndex({ id: 1 }, { unique: true }),
      db.collection("tenders").createIndex({ id: 1 }, { unique: true }),
      db.collection("tenders").createIndex({ "items.itemId": 1 }),
      db.collection("tenders").createIndex({ "items.supplierId": 1 }),
      db.collection("tenders").createIndex({ "items.supplierCode": 1 }),
      db.collection("tenders").createIndex({ "items.allocations.departmentId": 1 }),
      db.collection("tenders").createIndex({ importKey: 1 }, { unique: true, sparse: true }),
      db.collection("deliveryLocations").createIndex({ id: 1 }, { unique: true }),
      db.collection("suppliers").createIndex({ id: 1 }, { unique: true }),
      db.collection("suppliers").createIndex({ code: 1 }, { unique: true }),
      db.collection("suppliers").createIndex({ shareCode: 1 }, { unique: true, sparse: true }),
      db.collection("users").createIndex({ departmentIds: 1 }),
      db.collection("users").createIndex({ supplierCode: 1, role: 1 }),
      db.collection("invoices").createIndex({ orderId: 1 }),
      db.collection("cancellationAttachments").createIndex({ orderId: 1 }),
      db.collection("notificationReads").createIndex({ username: 1, eventId: 1 }, { unique: true }),
      db.collection("exemptionDocuments").createIndex({ orderId: 1 }),
      db.collection("sessions").createIndex({ tokenHash: 1 }, { unique: true }),
      db.collection("sessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection("passwordResetRequests").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    ]);
    return { client, db };
  } catch (error) {
    await client.close();
    throw error;
  }
}

module.exports = { connectDatabase };
