import { describe, expect, it } from "vitest";
import { buildMasterTopicPermissions, masterBrokerUsername } from "../src/services/mqttRbacService";

describe("Master MQTT identity and topic ACL contract", () => {
  it("creates a stable opaque username per Master", () => {
    expect(masterBrokerUsername("CG-MASTER-00001")).toBe(masterBrokerUsername("CG-MASTER-00001"));
    expect(masterBrokerUsername("CG-MASTER-00001")).not.toBe(masterBrokerUsername("CG-MASTER-00002"));
  });

  it("limits a Master to its own command topics and assigned node topics", () => {
    const acl = buildMasterTopicPermissions(
      { deviceId: "master-01", siteId: "site-a", floorId: "floor-1" }
    );
    expect(acl.publish).toEqual([
      "cg/v1/site-a/floor-1/masters/master-01/ack",
      "cg/v1/site-a/floor-1/masters/master-01/enrollment/event",
      "cg/v1/site-a/floor-1/masters/master-01/runtime/event"
    ]);
    expect(acl.subscribe).toEqual([
      "cg/v1/site-a/floor-1/masters/master-01/command",
      "cg/v1/site-a/floor-1/masters/master-01/enrollment/command"
    ]);
    expect([...acl.publish, ...acl.subscribe].some(topic => topic.includes("+") || topic.includes("#"))).toBe(false);
    expect([...acl.publish, ...acl.subscribe].some(topic => topic.includes("site-b") || topic.includes("master-02"))).toBe(false);
    expect(acl.publish.some(topic => topic.endsWith("/telemetry") || topic.endsWith("/status"))).toBe(false);
  });

  it("rejects topic components that could escape the assigned topic namespace", () => {
    expect(() => buildMasterTopicPermissions(
      { deviceId: "master/other", siteId: "site-a", floorId: "floor-1" }
    )).toThrow();
  });
});
