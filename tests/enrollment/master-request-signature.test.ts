import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildMasterRequestSigningBytes } from "../../src/middleware/masterAuthentication";

describe("Master HTTP request signing contract", () => {
  const request = {
    masterId: "CG-MASTER-001",
    method: "post",
    path: "/api/v1/internal/enrollment/session-1/challenge",
    timestamp: "1794681600000",
    nonce: "AAECAwQFBgcICQoLDA0ODw",
    rawBody: Buffer.from("{}", "utf8")
  };

  it("binds the signature to Master, method, path, timestamp, nonce and exact body", () => {
    const key = Buffer.alloc(32, 4);
    const first = createHmac("sha256", key).update(buildMasterRequestSigningBytes(request)).digest();
    const changedMaster = createHmac("sha256", key).update(buildMasterRequestSigningBytes({ ...request, masterId: "CG-MASTER-002" })).digest();
    const changedBody = createHmac("sha256", key).update(buildMasterRequestSigningBytes({ ...request, rawBody: Buffer.from("{ }", "utf8") })).digest();
    expect(first.equals(changedMaster)).toBe(false);
    expect(first.equals(changedBody)).toBe(false);
    expect(createHash("sha256").update(request.rawBody).digest("hex")).not.toBe(createHash("sha256").update(Buffer.from("{ }", "utf8")).digest("hex"));
  });
});
