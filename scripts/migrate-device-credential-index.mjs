import mongoose from "mongoose";
import "dotenv/config";

const uri = process.env.MONGODB_URI;
if (!uri) throw new Error("MONGODB_URI is required");
await mongoose.connect(uri);
try {
  const db = mongoose.connection.db;
  const collection = mongoose.connection.collection("devicecredentials");
  const hasCredentialCollection = await db
    .listCollections({ name: "devicecredentials" })
    .hasNext();
  const indexes = hasCredentialCollection ? await collection.indexes() : [];
  const legacy = indexes.filter(
    (index) =>
      index.unique === true &&
      index.key?.deviceId === 1 &&
      Object.keys(index.key).length === 1,
  );
  for (const index of legacy) {
    await collection.dropIndex(index.name);
    console.log(`Dropped legacy unique ${index.name} index.`);
  }
  if (!legacy.length) {
    console.log("No legacy unique deviceId_1 index found.");
  }
  await collection.createIndex(
    { deviceId: 1, keyVersion: 1 },
    { unique: true, name: "deviceId_1_keyVersion_1" },
  );
  await collection.createIndex(
    { deviceId: 1, status: 1 },
    { name: "deviceId_1_status_1" },
  );
  console.log("Credential lifecycle indexes are ready.");

  const claims = mongoose.connection.collection("deviceclaims");
  const hasClaimCollection = await db
    .listCollections({ name: "deviceclaims" })
    .hasNext();
  const claimIndexes = hasClaimCollection ? await claims.indexes() : [];
  const uniqueDeviceClaimIndexes = claimIndexes.filter(
    (index) =>
      index.unique === true &&
      index.key?.deviceId === 1 &&
      Object.keys(index.key).length === 1,
  );
  for (const index of uniqueDeviceClaimIndexes) {
    await claims.dropIndex(index.name);
    console.log(`Dropped legacy unique claim ${index.name} index.`);
  }
  await claims.createIndex(
    { deviceId: 1, status: 1 },
    { name: "deviceId_1_status_1" },
  );
  console.log("Device claim history indexes are ready.");
} finally {
  await mongoose.disconnect();
}
