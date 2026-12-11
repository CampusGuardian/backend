export type ParsedDeviceTopic =
  | { kind: "ack"; siteId: string; masterId: string; floorId?: string }
  | {
      kind: "discovery" | "telemetry" | "status";
      siteId: string;
      masterId: string;
    }
  | {
      kind: "telemetry" | "status";
      siteId: string;
      floorId: string;
      nodeType: string;
      deviceId: string;
    }
  | {
      kind: "enrollment-event" | "runtime-event";
      siteId: string;
      floorId: string;
      masterId: string;
    };

export function parseDeviceTopic(
  topic: string,
  root = "cg/v1",
): ParsedDeviceTopic | null {
  const p = topic.split("/");
  const rootParts = root.split("/");
  if (rootParts.length !== 2 || p.some((part) => !part)) return null;

  // Expo contract: one Master serves multiple floors/zones; node location is payload metadata.
  if (
    p.length === 6 &&
    p[0] === rootParts[0] &&
    p[1] === rootParts[1] &&
    p[3] === "masters"
  ) {
    const [, , siteId, , masterId, channel] = p;
    if (siteId && masterId) {
      if (channel === "ack") return { kind: "ack", siteId, masterId };
      if (channel === "discovery")
        return { kind: "discovery", siteId, masterId };
      if (channel === "telemetry")
        return { kind: "telemetry", siteId, masterId };
      if (channel === "status") return { kind: "status", siteId, masterId };
    }
  }

  // Frozen legacy telemetry/status contract: cg/{site}/{floor}/{nodeType}/{deviceId}/{channel}
  if (
    p.length === 6 &&
    p[0] === "cg" &&
    p[1] !== "v1" &&
    ["telemetry", "status"].includes(p[5])
  ) {
    const [, siteId, floorId, nodeType, deviceId, channel] = p;
    if (siteId && floorId && nodeType && deviceId) {
      if (channel === "telemetry")
        return { kind: "telemetry", siteId, floorId, nodeType, deviceId };
      if (channel === "status")
        return { kind: "status", siteId, floorId, nodeType, deviceId };
    }
  }

  // Existing production Master event topics remain readable.
  if (
    p.length === 8 &&
    p[0] === rootParts[0] &&
    p[1] === rootParts[1] &&
    p[4] === "masters" &&
    p[7] === "event"
  ) {
    const [, , siteId, floorId, , masterId, channel] = p;
    if (siteId && floorId && masterId && channel === "enrollment")
      return { kind: "enrollment-event", siteId, floorId, masterId };
    if (siteId && floorId && masterId && channel === "runtime")
      return { kind: "runtime-event", siteId, floorId, masterId };
  }

  // Legacy versioned Master ACK includes a floor segment.
  if (
    p.length === 7 &&
    p[0] === rootParts[0] &&
    p[1] === rootParts[1] &&
    p[4] === "masters" &&
    p[6] === "ack"
  ) {
    const [, , siteId, floorId, , masterId] = p;
    if (siteId && floorId && masterId)
      return { kind: "ack", siteId, floorId, masterId };
  }
  return null;
}

export function expoMasterTopic(
  siteId: string,
  masterId: string,
  channel: string,
  root = "cg/v1",
): string {
  for (const value of [siteId, masterId, channel]) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(value))
      throw new Error("Invalid MQTT topic component");
  }
  if (!/^[A-Za-z0-9_-]+\/v[0-9]+$/.test(root))
    throw new Error("Invalid MQTT topic root");
  return `${root}/${siteId}/masters/${masterId}/${channel}`;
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
