export type ParsedDeviceTopic =
  | { kind: "ack"; siteId: string; masterId: string; floorId?: string }
  | { kind: "discovery" | "telemetry" | "status"; siteId: string; masterId: string }
  | { kind: "enrollment-event" | "runtime-event"; siteId: string; floorId: string; masterId: string };

export function parseDeviceTopic(topic: string): ParsedDeviceTopic | null {
  const p = topic.split("/");
  // Expo v1 routes all traffic through the single Master; floor is node metadata.
  if (p.length === 6 && p[0] === "cg" && p[1] === "v1" && p[3] === "masters") {
    const [, , siteId, , masterId, channel] = p;
    if (!siteId || !masterId) return null;
    if (["ack", "discovery", "telemetry", "status"].includes(channel))
      return { kind: channel as "ack" | "discovery" | "telemetry" | "status", siteId, masterId };
  }
  // Existing production topic contracts remain readable.
  if (p.length === 8 && p[0] === "cg" && p[1] === "v1" && p[4] === "masters" && p[7] === "event") {
    const [, , siteId, floorId, , masterId, channel] = p;
    if (siteId && floorId && masterId && channel === "enrollment") return { kind: "enrollment-event", siteId, floorId, masterId };
    if (siteId && floorId && masterId && channel === "runtime") return { kind: "runtime-event", siteId, floorId, masterId };
  }
  if (p.length === 7 && p[0] === "cg" && p[1] === "v1" && p[4] === "masters" && p[6] === "ack") {
    const [, , siteId, floorId, , masterId] = p;
    if (siteId && floorId && masterId) return { kind: "ack", siteId, masterId };
  }
  return null;
}

export function expoMasterTopic(siteId: string, masterId: string, channel: string, root = "cg/v1"): string {
  for (const value of [siteId, masterId, channel]) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error("Invalid MQTT topic component");
  }
  if (!/^[A-Za-z0-9_-]+\\/v[0-9]+$/.test(root)) throw new Error("Invalid MQTT topic root");\n  return `${root}/${siteId}/masters/${masterId}/${channel}`;
}

export function enrollmentCommandTopic(siteId: string, floorId: string, masterId: string): string {
  for (const value of [siteId, floorId, masterId]) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error("Invalid MQTT topic identity component");
  }
  return `cg/v1/${siteId}/${floorId}/masters/${masterId}/enrollment/command`;
}
