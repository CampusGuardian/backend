import crypto from "node:crypto";
import type { Server } from "socket.io";

export type RealtimeEventType =
  | "telemetry.updated"
  | "device.online"
  | "device.offline"
  | "incident.created"
  | "incident.updated"
  | "ticket.updated"
  | "configuration.updated"
  | "notification.created";

export type RealtimeEvent<T = unknown> = {
  schemaVersion: 1;
  eventId: string;
  eventType: RealtimeEventType;
  occurredAt: string;
  correlationId: string | null;
  data: T;
};

let io: Server | undefined;
export function attachRealtimeServer(server: Server) {
  io = server;
}

export function publishRealtimeEvent<T>(
  eventType: RealtimeEventType,
  data: T,
  targets: {
    locationId?: string | null;
    deviceId?: string | null;
    correlationId?: string | null;
  },
) {
  if (!io) return;
  const event: RealtimeEvent<T> = {
    schemaVersion: 1,
    eventId: crypto.randomUUID(),
    eventType,
    occurredAt: new Date().toISOString(),
    correlationId: targets.correlationId ?? null,
    data,
  };
  const rooms = new Set<string>();
  if (targets.locationId) rooms.add(`location:${targets.locationId}`);
  if (targets.deviceId) rooms.add(`device:${targets.deviceId}`);
  for (const room of rooms) io.to(room).emit(eventType, event);
}


export function publishUserNotification(userId: string, data: unknown) {
  if (!io || !userId) return;
  const event: RealtimeEvent = {
    schemaVersion: 1, eventId: crypto.randomUUID(),
    eventType: "notification.created", occurredAt: new Date().toISOString(),
    correlationId: null, data,
  };
  io.to(`user:${userId}`).emit("notification.created", event);
}
