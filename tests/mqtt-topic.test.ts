import { describe, expect, it } from "vitest";
import {
  parseDeviceTopic,
  enrollmentCommandTopic,
} from "../src/services/mqttTopic";

describe("MQTT topic parser follows the frozen topic contract", () => {
  it("parses unversioned telemetry and health topics", () => {
    expect(
      parseDeviceTopic("cg/site-a/floor-1/ROOM/node-01/telemetry"),
    ).toEqual({
      kind: "telemetry",
      siteId: "site-a",
      floorId: "floor-1",
      nodeType: "ROOM",
      deviceId: "node-01",
    });
    expect(parseDeviceTopic("cg/site-a/floor-1/ROOM/node-01/status")).toEqual({
      kind: "status",
      siteId: "site-a",
      floorId: "floor-1",
      nodeType: "ROOM",
      deviceId: "node-01",
    });
  });

  it("parses separately versioned master acknowledgements", () => {
    expect(
      parseDeviceTopic("cg/v1/site-a/floor-1/masters/master-01/ack"),
    ).toEqual({
      kind: "ack",
      siteId: "site-a",
      floorId: "floor-1",
      masterId: "master-01",
    });
  });

  it("rejects malformed and unrelated topics", () => {
    expect(
      parseDeviceTopic("cg/v1/site-a/floor-1/ROOM/node-01/telemetry"),
    ).toBeNull();
    expect(parseDeviceTopic("cg/site-a/floor-1/ROOM/node-01/other")).toBeNull();
    expect(parseDeviceTopic("cg/v1/site-a/floor-1/masters/ack")).toBeNull();
  });
});

// Enrollment proof events are scoped to the Master identity encoded in the broker-authorized topic.
describe("Master enrollment MQTT topics", () => {
  it("parses a Master runtime frame event topic", () => {
    expect(
      parseDeviceTopic("cg/v1/site-a/floor-1/masters/master-01/runtime/event"),
    ).toEqual({
      kind: "runtime-event",
      siteId: "site-a",
      floorId: "floor-1",
      masterId: "master-01",
    });
  });
  it("parses a Master enrollment proof event topic", () => {
    expect(
      parseDeviceTopic(
        "cg/v1/site-a/floor-1/masters/master-01/enrollment/event",
      ),
    ).toEqual({
      kind: "enrollment-event",
      siteId: "site-a",
      floorId: "floor-1",
      masterId: "master-01",
    });
  });

  it("rejects malformed enrollment event topics", () => {
    expect(
      parseDeviceTopic(
        "cg/v1/site-a/floor-1/masters/master-01/enrollment/command",
      ),
    ).toBeNull();
    expect(
      parseDeviceTopic(
        "cg/v1/site-a/floor-1/masters/master-01/enrollment/event/extra",
      ),
    ).toBeNull();
    expect(
      parseDeviceTopic("cg/v1/site-a/floor-1/masters//enrollment/event"),
    ).toBeNull();
  });
});

describe("enrollment command topic builder", () => {
  it("builds only the assigned Master's scoped command topic", () => {
    expect(enrollmentCommandTopic("site-a", "floor-1", "master-01")).toBe(
      "cg/v1/site-a/floor-1/masters/master-01/enrollment/command",
    );
  });
  it("rejects topic injection characters", () => {
    expect(() =>
      enrollmentCommandTopic("site/a", "floor-1", "master-01"),
    ).toThrow();
  });
});
