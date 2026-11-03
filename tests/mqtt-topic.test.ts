import { describe, expect, it } from "vitest";
import { parseDeviceTopic } from "../src/services/mqttTopic";

describe("MQTT topic parser follows the frozen topic contract", () => {
  it("parses unversioned telemetry and health topics", () => {
    expect(parseDeviceTopic("cg/site-a/floor-1/ROOM/node-01/telemetry")).toEqual({
      kind: "telemetry", siteId: "site-a", floorId: "floor-1", nodeType: "ROOM", deviceId: "node-01"
    });
    expect(parseDeviceTopic("cg/site-a/floor-1/ROOM/node-01/status")).toEqual({
      kind: "status", siteId: "site-a", floorId: "floor-1", nodeType: "ROOM", deviceId: "node-01"
    });
  });

  it("parses separately versioned master acknowledgements", () => {
    expect(parseDeviceTopic("cg/v1/site-a/floor-1/masters/master-01/ack")).toEqual({
      kind: "ack", siteId: "site-a", floorId: "floor-1", masterId: "master-01"
    });
  });

  it("rejects malformed and unrelated topics", () => {
    expect(parseDeviceTopic("cg/v1/site-a/floor-1/ROOM/node-01/telemetry")).toBeNull();
    expect(parseDeviceTopic("cg/site-a/floor-1/ROOM/node-01/other")).toBeNull();
    expect(parseDeviceTopic("cg/v1/site-a/floor-1/masters/ack")).toBeNull();
  });
});
