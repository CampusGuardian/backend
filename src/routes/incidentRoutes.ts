import { Router } from "express";
import { z } from "zod";
import {
  authenticate,
  deviceScopeFilter,
  requireRoles,
} from "../middleware/authenticate";
import { Incident } from "../models/Incident";
import { MaintenanceTicket } from "../models/MaintenanceTicket";
import { Device } from "../models/Device";
import { Location } from "../models/Location";
import { AppError } from "../lib/errors";
import {
  addTicketEntry,
  createIncident,
  createTicket,
  transitionIncident,
  transitionTicket,
} from "../services/incidentService";

export const incidentRoutes = Router();
incidentRoutes.use(authenticate);
const id = z
  .string()
  .min(3)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/);
const createIncidentSchema = z
  .object({
    title: z.string().trim().min(4).max(160),
    description: z.string().trim().min(8).max(4000),
    category: z.enum([
      "WATER",
      "ENVIRONMENT",
      "DEVICE",
      "ELECTRICAL",
      "GENERAL",
    ]),
    severity: z
      .enum(["CRITICAL", "HIGH", "WARNING", "INFO"])
      .default("WARNING"),
    locationId: id,
    siteId: id,
    buildingId: id.nullable().optional(),
    floorId: id.nullable().optional(),
    deviceId: id.nullable().optional(),
    sensorId: z.string().max(64).nullable().optional(),
    evidence: z.array(z.record(z.unknown())).max(30).default([]),
    isSimulated: z.boolean().default(false),
  })
  .strict();
const transitionBody = z
  .object({
    reason: z.string().trim().min(3).max(2000).optional(),
    assignedTo: z
      .string()
      .regex(/^[a-f\d]{24}$/i)
      .optional(),
  })
  .strict();
const ticketBody = z
  .object({
    title: z.string().trim().min(4).max(160),
    description: z.string().trim().min(8).max(4000),
    priority: z.enum(["CRITICAL", "HIGH", "NORMAL", "LOW"]).default("NORMAL"),
    dueAt: z.string().datetime().optional(),
  })
  .strict();

function scope(auth: NonNullable<Express.Request["auth"]>) {
  return deviceScopeFilter(auth);
}
async function scopedIncident(
  incidentId: string,
  auth: NonNullable<Express.Request["auth"]>,
) {
  const incident = await Incident.findOne({ incidentId, ...scope(auth) });
  if (!incident)
    throw new AppError(404, "INCIDENT_NOT_FOUND", "Incident not found");
  return incident;
}
async function scopedTicket(
  ticketId: string,
  auth: NonNullable<Express.Request["auth"]>,
) {
  const ticket = await MaintenanceTicket.findOne({ ticketId, ...scope(auth) });
  if (!ticket)
    throw new AppError(
      404,
      "WORK_ORDER_NOT_FOUND",
      "Maintenance work order not found",
    );
  return ticket;
}

incidentRoutes.post("/reports", async (req, res) => {
  const body = createIncidentSchema.parse(req.body);
  const locationAllowed =
    Object.keys(scope(req.auth!)).length === 0 ||
    (await Location.exists({
      locationId: body.locationId,
      siteId: body.siteId,
      ...scope(req.auth!),
    }));
  if (!locationAllowed)
    throw new AppError(
      403,
      "LOCATION_FORBIDDEN",
      "You cannot submit a report for this location",
    );
  if (body.deviceId) {
    const device = await Device.findOne({
      deviceId: body.deviceId,
      ...scope(req.auth!),
    }).lean();
    if (!device)
      throw new AppError(
        404,
        "DEVICE_NOT_FOUND",
        "Device not found in your permitted scope",
      );
    if (device.locationId !== body.locationId || device.siteId !== body.siteId)
      throw new AppError(
        422,
        "DEVICE_LOCATION_MISMATCH",
        "Reported device does not belong to the supplied location",
      );
  }
  const result = await createIncident(
    { ...body, source: "MANUAL_REPORT", deduplicationKey: null },
    req.auth!.userId,
    req.header("x-request-id") ?? undefined,
  );
  res
    .status(result.duplicate ? 200 : 201)
    .json({
      data: result.incident,
      duplicate: result.duplicate,
      message:
        "Report recorded as user-reported; sensor verification is not implied",
    });
});

incidentRoutes.post(
  "/incidents",
  requireRoles("MANAGER", "ADMIN"),
  async (req, res) => {
    const body = createIncidentSchema.parse(req.body);
    const locationAllowed =
      Object.keys(scope(req.auth!)).length === 0 ||
      (await Location.exists({
        locationId: body.locationId,
        siteId: body.siteId,
        ...scope(req.auth!),
      }));
    if (!locationAllowed)
      throw new AppError(
        403,
        "LOCATION_FORBIDDEN",
        "Location is outside your permitted scope",
      );
    const result = await createIncident(
      { ...body, source: "STAFF_CREATED" },
      req.auth!.userId,
      req.header("x-request-id") ?? undefined,
    );
    res.status(201).json({ data: result.incident });
  },
);

incidentRoutes.get("/incidents", async (req, res) => {
  const filter: any = { ...scope(req.auth!) };
  if (req.auth!.role === "RESIDENT") filter.reporterUserId = req.auth!.userId;
  if (req.query.status)
    filter.status = z
      .enum([
        "OPEN",
        "ACKNOWLEDGED",
        "ASSIGNED",
        "IN_PROGRESS",
        "RESOLVED",
        "CLOSED",
        "REOPENED",
      ])
      .parse(req.query.status);
  if (req.query.severity)
    filter.severity = z
      .enum(["CRITICAL", "HIGH", "WARNING", "INFO"])
      .parse(req.query.severity);
  const data = await Incident.find(filter)
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  res.json({ data });
});
incidentRoutes.get("/incidents/:incidentId", async (req, res) => {
  const incident = await scopedIncident(
    id.parse(req.params.incidentId),
    req.auth!,
  );
  if (req.auth!.role === "RESIDENT" && String(incident.reporterUserId) !== req.auth!.userId)
    throw new AppError(404, "INCIDENT_NOT_FOUND", "Incident not found");
  const tickets = await MaintenanceTicket.find({
    ticketId: { $in: incident.workOrderIds },
  }).lean();
  res.json({ data: { incident, workOrders: tickets } });
});

incidentRoutes.post(
  "/incidents/:incidentId/:action",
  requireRoles("MAINTENANCE_WORKER", "MANAGER", "ADMIN"),
  async (req, res) => {
    const incidentId = id.parse(req.params.incidentId);
    const currentIncident = await scopedIncident(incidentId, req.auth!);
    if (
      req.auth!.role === "MAINTENANCE_WORKER" &&
      currentIncident.assignedTo &&
      String(currentIncident.assignedTo) !== req.auth!.userId
    )
      throw new AppError(
        403,
        "NOT_ASSIGNED_TO_USER",
        "You can only act on incidents assigned to you",
      );
    if (req.auth!.role === "MAINTENANCE_WORKER" && !currentIncident.assignedTo)
      throw new AppError(
        403,
        "INCIDENT_NOT_ASSIGNED",
        "This incident has not been assigned to you",
      );
    const action = z
      .enum([
        "acknowledge",
        "assign",
        "start",
        "resolve",
        "verify",
        "close",
        "reopen",
      ])
      .parse(req.params.action);
    const body = transitionBody
      .extend({ passed: z.boolean().optional() })
      .parse(req.body ?? {});
    if (
      ["assign", "verify", "close", "reopen"].includes(action) &&
      !["MANAGER", "ADMIN"].includes(req.auth!.role)
    )
      throw new AppError(
        403,
        "FORBIDDEN",
        "Manager or admin role required for this action",
      );
    if (["resolve", "close", "reopen"].includes(action) && !body.reason)
      throw new AppError(
        422,
        "REASON_REQUIRED",
        "A reason is required for this transition",
      );
    if (action === "verify" && typeof body.passed !== "boolean")
      throw new AppError(
        422,
        "VERIFICATION_RESULT_REQUIRED",
        "Verification result is required",
      );
    const incident = await transitionIncident(
      incidentId,
      action,
      req.auth!.userId,
      body,
      req.header("x-request-id") ?? undefined,
    );
    res.json({ data: incident });
  },
);

incidentRoutes.post(
  "/incidents/:incidentId/work-orders",
  requireRoles("MANAGER", "ADMIN"),
  async (req, res) => {
    const incidentId = id.parse(req.params.incidentId);
    await scopedIncident(incidentId, req.auth!);
    const body = ticketBody.parse(req.body);
    const ticket = await createTicket(
      incidentId,
      { ...body, dueAt: body.dueAt ? new Date(body.dueAt) : null },
      req.auth!.userId,
      req.header("x-request-id") ?? undefined,
    );
    res.status(201).json({ data: ticket });
  },
);

incidentRoutes.get("/maintenance/tickets", async (req, res) => {
  if (req.auth!.role === "RESIDENT") throw new AppError(403, "FORBIDDEN", "Residents cannot access maintenance work orders");
  const filter: any = { ...scope(req.auth!) };
  if (req.query.status)
    filter.status = z
      .enum([
        "OPEN",
        "ASSIGNED",
        "IN_PROGRESS",
        "BLOCKED",
        "RESOLVED",
        "VERIFICATION_FAILED",
        "CLOSED",
        "REOPENED",
      ])
      .parse(req.query.status);
  if (req.auth!.role === "MAINTENANCE_WORKER")
    filter.assignedTo = req.auth!.userId;
  const data = await MaintenanceTicket.find(filter)
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  res.json({ data });
});
incidentRoutes.get("/maintenance/tickets/:ticketId", async (req, res) => {
  const ticket = await scopedTicket(id.parse(req.params.ticketId), req.auth!);
  if (
    req.auth!.role === "MAINTENANCE_WORKER" &&
    String(ticket.assignedTo) !== req.auth!.userId
  )
    throw new AppError(
      403,
      "NOT_ASSIGNED_TO_USER",
      "You can only view work orders assigned to you",
    );
  res.json({ data: ticket });
});
incidentRoutes.post(
  "/maintenance/tickets/:ticketId/entries",
  requireRoles("MAINTENANCE_WORKER", "MANAGER", "ADMIN"),
  async (req, res) => {
    const ticket = await scopedTicket(id.parse(req.params.ticketId), req.auth!);
    if (
      req.auth!.role === "MAINTENANCE_WORKER" &&
      String(ticket.assignedTo) !== req.auth!.userId
    )
      throw new AppError(
        403,
        "NOT_ASSIGNED_TO_USER",
        "You can only update work orders assigned to you",
      );
    const body = z
      .object({
        text: z.string().trim().min(2).max(2000),
        kind: z.enum(["NOTE", "WORK", "EVIDENCE"]).default("NOTE"),
      })
      .strict()
      .parse(req.body);
    res.json({
      data: await addTicketEntry(
        ticket.ticketId,
        req.auth!.userId,
        body.text,
        body.kind,
        req.header("x-request-id") ?? undefined,
      ),
    });
  },
);
incidentRoutes.post(
  "/maintenance/tickets/:ticketId/:action",
  requireRoles("MAINTENANCE_WORKER", "MANAGER", "ADMIN"),
  async (req, res) => {
    const ticketId = id.parse(req.params.ticketId);
    const ticket = await scopedTicket(ticketId, req.auth!);
    if (
      req.auth!.role === "MAINTENANCE_WORKER" &&
      String(ticket.assignedTo) !== req.auth!.userId
    )
      throw new AppError(
        403,
        "NOT_ASSIGNED_TO_USER",
        "You can only update work orders assigned to you",
      );
    const action = z
      .enum([
        "assign",
        "start",
        "block",
        "resolve",
        "verify",
        "close",
        "reopen",
      ])
      .parse(req.params.action);
    const body = z
      .object({
        reason: z.string().trim().min(3).max(2000).optional(),
        assignedTo: z
          .string()
          .regex(/^[a-f\d]{24}$/i)
          .optional(),
        passed: z.boolean().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    if (
      ["assign", "verify", "close", "reopen"].includes(action) &&
      !["MANAGER", "ADMIN"].includes(req.auth!.role)
    )
      throw new AppError(
        403,
        "FORBIDDEN",
        "Manager or admin role required for this action",
      );
    if (["block", "resolve", "reopen"].includes(action) && !body.reason)
      throw new AppError(
        422,
        "REASON_REQUIRED",
        "A reason is required for this transition",
      );
    if (action === "verify" && typeof body.passed !== "boolean")
      throw new AppError(
        422,
        "VERIFICATION_RESULT_REQUIRED",
        "Verification result is required",
      );
    res.json({
      data: await transitionTicket(
        ticketId,
        action,
        req.auth!.userId,
        body,
        req.header("x-request-id") ?? undefined,
      ),
    });
  },
);
