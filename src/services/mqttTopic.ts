export function parseDeviceTopic(
  topic: string,
): {
  kind: "ack" | "telemetry" | "status";
  siteId: string;
  floorId: string;
  nodeType?: string;
  deviceId?: string;
  masterId?: string;
} | null {
  const parts = topic.split("/");
  // Telemetry/status follow the frozen firmware topic contract (no v1 path segment).
  if (parts.length === 6 && parts[0] === "cg") {
    const [, siteId, floorId, nodeType, deviceId, channel] = parts;
    if (
      (channel === "telemetry" || channel === "status") &&
      nodeType &&
      deviceId
    ) {
      return { kind: channel, siteId, floorId, nodeType, deviceId };
    }
  }
  // Command acknowledgements use the separately versioned command topic contract.
  if (parts.length === 7 && parts[0] === "cg" && parts[1] === "v1") {
    const [, , siteId, floorId, segment4, masterId, channel] = parts;
    if (channel === "ack" && segment4 === "masters" && masterId)
      return { kind: "ack", siteId, floorId, masterId };
  }
  return null;
}
