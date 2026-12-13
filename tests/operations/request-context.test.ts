import { describe, expect, it, vi } from "vitest";
import { requestContext } from "../../src/middleware/requestContext";

describe("request correlation context", () => {
  it("preserves a bounded safe caller request ID", () => {
    const req: any = { header: () => "client-req:123456" };
    const headers: Record<string, string> = {};
    const res: any = { setHeader: (key: string, value: string) => { headers[key] = value; } };
    const next = vi.fn();
    requestContext(req, res, next);
    expect(req.requestId).toBe("client-req:123456");
    expect(headers["x-request-id"]).toBe("client-req:123456");
    expect(next).toHaveBeenCalledOnce();
  });

  it("replaces unsafe or oversized caller IDs", () => {
    const req: any = { header: () => "bad id\nforged" };
    const headers: Record<string, string> = {};
    const res: any = { setHeader: (key: string, value: string) => { headers[key] = value; } };
    const next = vi.fn();
    requestContext(req, res, next);
    expect(req.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(headers["x-request-id"]).toBe(req.requestId);
    expect(next).toHaveBeenCalledOnce();
  });
});
