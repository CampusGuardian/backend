export type ParsedDeviceTopic =
  | { kind: "ack"; siteId: string; floorId: string; masterId: string }
  | {
      kind: "telemetry" | "status";
      siteId: string;
      floorId: string;
      nodeType: string;
      deviceId: string;
    }
  | {
      kind: "enrollment-event";
      siteId: string;
      floorId: string;
      masterId: string;
    }
  | {
      kind: "runtime-event";
      siteId: string;
      floorId: string;
      masterId: string;
    };

export function parseDeviceTopic(topic: string): ParsedDeviceTopic | null {
  const parts = topic.split("/");
  // Telemetry/status follow the frozen firmware topic contract (no v1 path segment).
  if (parts.length === 6 && parts[0] === "cg") {
    const [, siteId, floorId, nodeType, deviceId, channel] = parts;
    if (
      (channel === "telemetry" || channel === "status") &&
      siteId &&
      floorId &&
      nodeType &&
      deviceId
    ) {
      return { kind: channel, siteId, floorId, nodeType, deviceId };
    }
  }
  // Command acknowledgements use the separately versioned command topic contract.
  if (parts.length === 7 && parts[0] === "cg" && parts[1] === "v1") {
    const [, , siteId, floorId, segment4, masterId, channel] = parts;
    if (
      channel === "ack" &&
      segment4 === "masters" &&
      siteId &&
      floorId &&
      masterId
    )
      return { kind: "ack", siteId, floorId, masterId };
  }
  // A Master publishes enrollment proof events only to its own scoped topic.
  if (
    parts.length === 8 &&
    parts[0] === "cg" &&
    parts[1] === "v1" &&
    parts[4] === "masters" &&
    parts[7] === "event"
  ) {
    const [, , siteId, floorId, , masterId, channel] = parts;
    if (siteId && floorId && masterId && channel === "enrollment")
      return { kind: "enrollment-event", siteId, floorId, masterId };
    if (siteId && floorId && masterId && channel === "runtime")
      return { kind: "runtime-event", siteId, floorId, masterId };
  }
  return null;
}

export function enrollmentCommandTopic(
  siteId: string,
  floorId: string,
  masterId: string,
): string {
  for (const value of [siteId, floorId, masterId]) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(value))
      throw new Error("Invalid MQTT topic identity component");
  }
  return `cg/v1/${siteId}/${floorId}/masters/${masterId}/enrollment/command`;
}
