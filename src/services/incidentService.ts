import crypto from "node:crypto";
import { Incident } from "../models/Incident";
import { MaintenanceTicket } from "../models/MaintenanceTicket";
import { AuditEvent } from "../models/AuditEvent";
import { User } from "../models/User";
import { AppError } from "../lib/errors";
import { publishRealtimeEvent } from "../realtime/events";
import { notifyIncidentCreated, notifyIncidentUpdated, notifyWorkOrderCreated, notifyWorkOrderUpdated } from "./notificationService";

const incidentTransitions: Record<string, string[]> = {
  acknowledge: ["OPEN", "REOPENED"],
  assign: ["OPEN", "ACKNOWLEDGED", "REOPENED"],
  start: ["ASSIGNED", "ACKNOWLEDGED"],
  resolve: ["ASSIGNED", "IN_PROGRESS", "ACKNOWLEDGED", "REOPENED"],
  verify: ["RESOLVED"],
  close: ["RESOLVED"],
  reopen: ["RESOLVED", "CLOSED"],
};
const ticketTransitions: Record<string, string[]> = {
  assign: ["OPEN", "REOPENED", "BLOCKED"],
  start: ["ASSIGNED", "OPEN", "REOPENED"],
  block: ["ASSIGNED", "IN_PROGRESS"],
  resolve: ["ASSIGNED", "IN_PROGRESS", "BLOCKED", "REOPENED"],
  verify: ["RESOLVED", "VERIFICATION_FAILED"],
  close: ["RESOLVED"],
  reopen: ["CLOSED", "RESOLVED", "VERIFICATION_FAILED"],
};

async function audit(
  actorUserId: string,
  action: string,
  resourceType: string,
  resourceId: string,
  before: unknown,
  after: unknown,
  reason?: string,
  requestId?: string,
) {
  await AuditEvent.create({
    actorUserId,
    action,
    resourceType,
    resourceId,
    before,
    after,
    reason: reason ?? null,
    requestId: requestId ?? null,
  });
}


function assigneeHasLocationScope(user: any, resource: any) {
  if (user.role === "ADMIN" && user.scope?.global === true) return true;
  const scope = user.scope ?? {};
  return Boolean(
    scope.locationIds?.includes(resource.locationId) ||
    (resource.siteId && scope.siteIds?.includes(resource.siteId)) ||
    (resource.buildingId && scope.buildingIds?.includes(resource.buildingId)) ||
    (resource.floorId && scope.floorIds?.includes(resource.floorId))
  );
}

export function canTransitionIncident(action: string, state: string) {
  return Boolean(incidentTransitions[action]?.includes(state));
}
export function canTransitionTicket(action: string, state: string) {
  return Boolean(ticketTransitions[action]?.includes(state));
}

export async function createIncident(
  input: any,
  actorUserId: string,
  requestId?: string,
) {
  if (input.deduplicationKey) {
    const existing = await Incident.findOne({
      deduplicationKey: input.deduplicationKey,
      status: { $nin: ["CLOSED"] },
    });
    if (existing) return { incident: existing, duplicate: true };
  }
  const incidentId = `INC-${crypto.randomUUID()}`;
  const now = new Date();
  const incident = await Incident.create({
    ...input,
    incidentId,
    reporterUserId:
      input.source === "MANUAL_REPORT"
        ? actorUserId
        : (input.reporterUserId ?? null),
    timeline: [
      {
        action: "CREATED",
        fromState: null,
        toState: "OPEN",
        actorUserId,
        occurredAt: now,
      },
    ],
  });
  await audit(
    actorUserId,
    "INCIDENT_CREATED",
    "INCIDENT",
    incidentId,
    null,
    {
      status: "OPEN",
      source: input.source,
      severity: input.severity,
      locationId: input.locationId,
    },
    undefined,
    requestId,
  );
  await notifyIncidentCreated(incident, actorUserId);
  publishRealtimeEvent(
    "incident.created",
    {
      incidentId,
      status: incident.status,
      severity: incident.severity,
      title: incident.title,
      locationId: incident.locationId,
      source: incident.source,
      isSimulated: incident.isSimulated,
    },
    {
      locationId: incident.locationId,
      deviceId: incident.deviceId,
      correlationId: requestId,
    },
  );
  return { incident, duplicate: false };
}

export async function transitionIncident(
  incidentId: string,
  action: string,
  actorUserId: string,
  body: any,
  requestId?: string,
) {
  const incident = await Incident.findOne({ incidentId });
  if (!incident)
    throw new AppError(404, "INCIDENT_NOT_FOUND", "Incident not found");
  const from = incident.status;
  if (!canTransitionIncident(action, from))
    throw new AppError(
      409,
      "INVALID_INCIDENT_TRANSITION",
      `Cannot ${action} an incident in ${from} state`,
    );
  if (action === "assign") {
    const assignee = await User.findOne({
      _id: body.assignedTo,
      status: "ACTIVE",
      role: { $in: ["MAINTENANCE_WORKER", "MANAGER", "ADMIN"] },
    });
    if (!assignee || !assigneeHasLocationScope(assignee, incident))
      throw new AppError(
        422,
        "INVALID_ASSIGNEE",
        "Assignee must be active and authorized for this incident location",
      );
    incident.assignedTo = assignee._id;
    incident.status = "ASSIGNED";
  } else if (action === "acknowledge") {
    incident.acknowledgedBy = actorUserId as any;
    incident.acknowledgedAt = new Date();
    incident.status = "ACKNOWLEDGED";
  } else if (action === "start") incident.status = "IN_PROGRESS";
  else if (action === "resolve") {
    incident.status = "RESOLVED";
    incident.resolvedAt = new Date();
    incident.resolutionSummary = body.reason;
    incident.verificationStatus = "PENDING";
  } else if (action === "verify") {
    incident.verificationStatus = body.passed ? "PASSED" : "FAILED";
    if (!body.passed) incident.status = "REOPENED";
  } else if (action === "close") {
    if (
      incident.verificationStatus !== "PASSED" &&
      incident.verificationStatus !== "NOT_REQUIRED"
    )
      throw new AppError(
        409,
        "VERIFICATION_REQUIRED",
        "Incident cannot close until verification passes or is explicitly not required",
      );
    incident.status = "CLOSED";
    incident.closedAt = new Date();
    incident.closedBy = actorUserId as any;
  } else if (action === "reopen") {
    incident.status = "REOPENED";
    incident.closedAt = null;
    incident.closedBy = null;
    incident.resolvedAt = null;
    incident.verificationStatus = "PENDING";
  }
  incident.timeline.push({
    action: action.toUpperCase(),
    fromState: from,
    toState: incident.status,
    actorUserId: actorUserId as any,
    reason: body.reason ?? null,
    occurredAt: new Date(),
  } as any);
  await incident.save();
  await audit(
    actorUserId,
    `INCIDENT_${action.toUpperCase()}`,
    "INCIDENT",
    incidentId,
    { status: from },
    { status: incident.status, assignedTo: incident.assignedTo },
    body.reason,
    requestId,
  );
  await notifyIncidentUpdated(incident, actorUserId, action);
  publishRealtimeEvent(
    "incident.updated",
    {
      incidentId,
      status: incident.status,
      previousStatus: from,
      severity: incident.severity,
      locationId: incident.locationId,
    },
    {
      locationId: incident.locationId,
      deviceId: incident.deviceId,
      correlationId: requestId,
    },
  );
  return incident;
}

export async function createTicket(
  incidentId: string,
  input: any,
  actorUserId: string,
  requestId?: string,
) {
  const incident = await Incident.findOne({ incidentId });
  if (!incident)
    throw new AppError(404, "INCIDENT_NOT_FOUND", "Incident not found");
  if (incident.status === "CLOSED")
    throw new AppError(
      409,
      "INCIDENT_CLOSED",
      "Cannot create a work order for a closed incident",
    );
  const ticketId = `WO-${crypto.randomUUID()}`;
  const ticket = await MaintenanceTicket.create({
    ...input,
    ticketId,
    incidentId,
    siteId: incident.siteId,
    buildingId: incident.buildingId,
    floorId: incident.floorId,
    locationId: incident.locationId,
    deviceId: incident.deviceId,
    createdBy: actorUserId,
    transitions: [
      {
        action: "CREATED",
        fromState: null,
        toState: "OPEN",
        actorUserId,
        occurredAt: new Date(),
      },
    ],
  });
  incident.workOrderIds.push(ticketId);
  await incident.save();
  await audit(
    actorUserId,
    "WORK_ORDER_CREATED",
    "WORK_ORDER",
    ticketId,
    null,
    { incidentId, status: "OPEN" },
    undefined,
    requestId,
  );
  await notifyWorkOrderCreated(ticket, incident, actorUserId);
  publishRealtimeEvent(
    "ticket.updated",
    {
      ticketId,
      incidentId,
      status: ticket.status,
      locationId: ticket.locationId,
    },
    {
      locationId: ticket.locationId,
      deviceId: ticket.deviceId,
      correlationId: requestId,
    },
  );
  return ticket;
}

export async function transitionTicket(
  ticketId: string,
  action: string,
  actorUserId: string,
  body: any,
  requestId?: string,
) {
  const ticket = await MaintenanceTicket.findOne({ ticketId });
  if (!ticket)
    throw new AppError(
      404,
      "WORK_ORDER_NOT_FOUND",
      "Maintenance work order not found",
    );
  const from = ticket.status;
  if (!canTransitionTicket(action, from))
    throw new AppError(
      409,
      "INVALID_WORK_ORDER_TRANSITION",
      `Cannot ${action} a work order in ${from} state`,
    );
  if (action === "assign") {
    const assignee = await User.findOne({
      _id: body.assignedTo,
      status: "ACTIVE",
      role: "MAINTENANCE_WORKER",
    });
    if (!assignee || !assigneeHasLocationScope(assignee, ticket))
      throw new AppError(
        422,
        "INVALID_ASSIGNEE",
        "Assignee must be active and authorized for this work-order location",
      );
    ticket.assignedTo = assignee._id;
    ticket.status = "ASSIGNED";
  } else if (action === "start") ticket.status = "IN_PROGRESS";
  else if (action === "block") {
    ticket.status = "BLOCKED";
    ticket.workEntries.push({
      actorUserId,
      text: body.reason,
      kind: "BLOCKER",
      occurredAt: new Date(),
    } as any);
  } else if (action === "resolve") {
    ticket.status = "RESOLVED";
    ticket.resolutionSummary = body.reason;
  } else if (action === "verify") {
    if (ticket.assignedTo && String(ticket.assignedTo) === actorUserId)
      throw new AppError(
        409,
        "INDEPENDENT_VERIFIER_REQUIRED",
        "The assigned worker cannot independently verify their own work",
      );
    const passed = body.passed === true;
    ticket.verification = {
      passed,
      verifiedBy: actorUserId,
      verifiedAt: new Date(),
      notes: body.reason ?? null,
    };
    ticket.status = passed ? "RESOLVED" : "VERIFICATION_FAILED";
    const incident = await Incident.findOne({ incidentId: ticket.incidentId });
    if (incident) {
      incident.verificationStatus = passed ? "PASSED" : "FAILED";
      await incident.save();
    }
  } else if (action === "close") {
    if (!ticket.verification?.passed)
      throw new AppError(
        409,
        "VERIFICATION_REQUIRED",
        "Work order cannot close until independent verification passes",
      );
    ticket.status = "CLOSED";
  } else if (action === "reopen") {
    ticket.status = "REOPENED";
    ticket.verification = null;
  }
  ticket.transitions.push({
    action: action.toUpperCase(),
    fromState: from,
    toState: ticket.status,
    actorUserId,
    reason: body.reason ?? null,
    occurredAt: new Date(),
  } as any);
  await ticket.save();
  await audit(
    actorUserId,
    `WORK_ORDER_${action.toUpperCase()}`,
    "WORK_ORDER",
    ticketId,
    { status: from },
    { status: ticket.status, assignedTo: ticket.assignedTo },
    body.reason,
    requestId,
  );
  await notifyWorkOrderUpdated(ticket, actorUserId, action);
  publishRealtimeEvent(
    "ticket.updated",
    {
      ticketId,
      incidentId: ticket.incidentId,
      status: ticket.status,
      previousStatus: from,
      locationId: ticket.locationId,
    },
    {
      locationId: ticket.locationId,
      deviceId: ticket.deviceId,
      correlationId: requestId,
    },
  );
  return ticket;
}

export async function addTicketEntry(
  ticketId: string,
  actorUserId: string,
  text: string,
  kind: "NOTE" | "WORK" | "EVIDENCE" = "NOTE",
  requestId?: string,
) {
  const ticket = await MaintenanceTicket.findOne({ ticketId });
  if (!ticket)
    throw new AppError(
      404,
      "WORK_ORDER_NOT_FOUND",
      "Maintenance work order not found",
    );
  ticket.workEntries.push({
    actorUserId,
    text,
    kind,
    occurredAt: new Date(),
  } as any);
  await ticket.save();
  await audit(
    actorUserId,
    "WORK_ORDER_ENTRY_ADDED",
    "WORK_ORDER",
    ticketId,
    null,
    { kind },
    undefined,
    requestId,
  );
  publishRealtimeEvent(
    "ticket.updated",
    {
      ticketId,
      incidentId: ticket.incidentId,
      status: ticket.status,
      locationId: ticket.locationId,
      entryAdded: true,
    },
    {
      locationId: ticket.locationId,
      deviceId: ticket.deviceId,
      correlationId: requestId,
    },
  );
  return ticket;
}
