import type { HealthMessage, TelemetryMessage } from "../contracts/telemetry";

type TopicContext = {
  siteId: string;
  floorId: string;
  nodeType: string;
  deviceId: string;
};

/**
 * Legacy JSON telemetry is deliberately disabled by Patch 2F. It does not carry the
 * original node-authenticated ESP-NOW frame, so accepting it would bypass HMAC checks.
 * A later signed sensor-payload mapping can safely re-enable this ingestion path.
 */
export async function ingestTelemetry(
  _message: TelemetryMessage,
  _topic: TopicContext,
) {
  return { accepted: false as const, reason: "DEVICE_AUTHENTICATION_REQUIRED" };
}

/** Health JSON is also unauthenticated in the current wire contract and fails closed. */
export async function ingestHealth(
  _message: HealthMessage,
  _topic: TopicContext,
) {
  return { accepted: false as const, reason: "DEVICE_AUTHENTICATION_REQUIRED" };
}
