import type { Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { verifyAccessToken, type AuthPrincipal } from "../services/authService";
import { Location } from "../models/Location";
import { Device } from "../models/Device";
import { deviceScopeFilter } from "../middleware/authenticate";
import { AppError } from "../lib/errors";
import { corsOrigins } from "../config/env";
import { attachRealtimeServer } from "./events";

type ClientSocket = Socket & {
  data: { auth?: AuthPrincipal; accessToken?: string };
};

interface SubscriptionPayload {
  locationIds?: unknown;
  deviceIds?: unknown;
}

interface SubscriptionError {
  code?: string;
  message?: string;
}

interface SubscriptionAck {
  ok: boolean;
  subscribed?: string[];
  error?: {
    code: string;
    message: string;
  };
}

type SubscriptionAcknowledgement = (result: SubscriptionAck) => void;

const stringIds = (value: unknown): string[] => {
  if (
    !Array.isArray(value) ||
    value.length > 100 ||
    value.some((v) => typeof v !== "string" || v.length < 1 || v.length > 100)
  ) {
    throw new AppError(
      400,
      "INVALID_SUBSCRIPTION",
      "Subscription IDs must be an array of at most 100 valid strings",
    );
  }
  return [...new Set(value)];
};

export function initializeRealtime(httpServer: HttpServer) {
  const io = new Server(httpServer, {
    path: "/socket.io",
    cors: { origin: corsOrigins, credentials: true },
    transports: ["websocket", "polling"],
    maxHttpBufferSize: 16 * 1024,
    connectTimeout: 10000,
  });
  attachRealtimeServer(io);

  io.use(async (socket, next) => {
    try {
      const auth = socket.handshake.auth?.accessToken;
      const header = socket.handshake.headers.authorization;
      const token =
        typeof auth === "string"
          ? auth
          : typeof header === "string" && header.startsWith("Bearer ")
            ? header.slice(7)
            : "";
      if (!token || token.length > 4096)
        return next(new Error("AUTHENTICATION_REQUIRED"));
      const principal = await verifyAccessToken(token);
      const client = socket as ClientSocket;
      client.data.auth = principal;
      client.data.accessToken = token;
      next();
    } catch {
      next(new Error("UNAUTHORIZED"));
    }
  });

  io.on("connection", (rawSocket) => {
    const socket = rawSocket as ClientSocket;
    // Private room: only this authenticated principal receives personal notifications.
    void socket.join(`user:${socket.data.auth!.userId}`);
    // Re-check the database-backed session and current role/scope periodically.
    const authTimer = setInterval(async () => {
      try {
        const latest = await verifyAccessToken(socket.data.accessToken!);
        const current = socket.data.auth!;
        if (JSON.stringify(latest) !== JSON.stringify(current))
          socket.disconnect(true);
      } catch {
        socket.disconnect(true);
      }
    }, 30000);
    socket.on("disconnect", () => clearInterval(authTimer));

    socket.on(
      "subscribe",
      async (
        payload: unknown,
        ack?: SubscriptionAcknowledgement,
      ): Promise<void> => {
        try {
          if (!payload || typeof payload !== "object")
            throw new AppError(
              400,
              "INVALID_SUBSCRIPTION",
              "Subscription payload is required",
            );
          const request = payload as SubscriptionPayload;
          const locationIds =
            request.locationIds === undefined
              ? []
              : stringIds(request.locationIds);
          const deviceIds =
            request.deviceIds === undefined ? [] : stringIds(request.deviceIds);
          if (locationIds.length + deviceIds.length === 0)
            throw new AppError(
              400,
              "EMPTY_SUBSCRIPTION",
              "At least one location or device is required",
            );
          const principal = socket.data.auth!;
          const scope = deviceScopeFilter(principal);
          const allowedLocations = locationIds.length
            ? await Location.find({
                locationId: { $in: locationIds },
                ...scope,
              })
                .select("locationId")
                .lean()
            : [];
          const allowedDevices = deviceIds.length
            ? await Device.find({ deviceId: { $in: deviceIds }, ...scope })
                .select("deviceId")
                .lean()
            : [];
          const permittedLocationIds = new Set(
            allowedLocations.map((x) => x.locationId),
          );
          const permittedDeviceIds = new Set(
            allowedDevices.map((x) => x.deviceId),
          );
          const denied = [
            ...locationIds
              .filter((id) => !permittedLocationIds.has(id))
              .map((id) => `location:${id}`),
            ...deviceIds
              .filter((id) => !permittedDeviceIds.has(id))
              .map((id) => `device:${id}`),
          ];
          if (denied.length)
            throw new AppError(
              403,
              "SUBSCRIPTION_FORBIDDEN",
              "One or more requested resources are outside your permitted scope",
            );
          for (const id of locationIds) await socket.join(`location:${id}`);
          for (const id of deviceIds) await socket.join(`device:${id}`);
          ack?.({
            ok: true,
            subscribed: [
              ...locationIds.map((id) => `location:${id}`),
              ...deviceIds.map((id) => `device:${id}`),
            ],
          });
        } catch (error) {
          const err = error as SubscriptionError;
          ack?.({
            ok: false,
            error: {
              code: err.code ?? "INVALID_SUBSCRIPTION",
              message: err.message ?? "Subscription failed",
            },
          });
        }
      },
    );

    socket.on(
      "unsubscribe",
      (
        payload: unknown,
        ack?: SubscriptionAcknowledgement,
      ): void => {
        try {
          if (!payload || typeof payload !== "object")
            throw new AppError(
              400,
              "INVALID_SUBSCRIPTION",
              "Subscription payload is required",
            );
          const request = payload as SubscriptionPayload;
          const locationIds =
            request.locationIds === undefined
              ? []
              : stringIds(request.locationIds);
          const deviceIds =
            request.deviceIds === undefined ? [] : stringIds(request.deviceIds);
          for (const id of locationIds) void socket.leave(`location:${id}`);
          for (const id of deviceIds) void socket.leave(`device:${id}`);
          ack?.({ ok: true });
        } catch (error) {
          const err = error as SubscriptionError;
          ack?.({
            ok: false,
            error: {
              code: err.code ?? "INVALID_SUBSCRIPTION",
              message: err.message ?? "Unsubscribe failed",
            },
          });
        }
      },
    );
  });
  return io;
}
