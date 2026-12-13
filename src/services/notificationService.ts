import { Notification } from "../models/Notification";
import { User } from "../models/User";
import { logger } from "../lib/logger";
import { publishUserNotification } from "../realtime/events";

type NoticeInput = {
  userId: string;
  type: "INCIDENT_CREATED" | "INCIDENT_UPDATED" | "WORK_ORDER_CREATED" | "WORK_ORDER_ASSIGNED" | "WORK_ORDER_UPDATED";
  title: string;
  body: string;
  resourceType: "INCIDENT" | "WORK_ORDER";
  resourceId: string;
  locationId: string;
  deduplicationKey: string;
};

async function deliver(input: NoticeInput) {
  try {
    const item = await Notification.create({
      recipientUserId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      locationId: input.locationId,
      deduplicationKey: input.deduplicationKey,
    });
    publishUserNotification(input.userId, item.toObject());
  } catch (error: any) {
    // A notification failure must not make a committed incident/work-order mutation
    // appear to have failed to the caller. Duplicate keys are normal on retries.
    if (error?.code !== 11000) logger.error({ err: error, recipientUserId: input.userId, resourceId: input.resourceId }, "Notification persistence failed");
  }
}

async function scopedOperators(location: { locationId: string; siteId: string; buildingId?: string | null; floorId?: string | null }) {
  const clauses: any[] = [{ "scope.locationIds": location.locationId }];
  if (location.siteId) clauses.push({ "scope.siteIds": location.siteId });
  if (location.buildingId) clauses.push({ "scope.buildingIds": location.buildingId });
  if (location.floorId) clauses.push({ "scope.floorIds": location.floorId });
  return User.find({ status: "ACTIVE", role: { $in: ["MANAGER", "ADMIN"] }, $or: [{ "scope.global": true }, ...clauses] }).select("_id").lean();
}

export async function notifyIncidentCreated(incident: any, actorUserId: string) {
  try {
  const recipients = new Set<string>();
  for (const user of await scopedOperators(incident)) recipients.add(String(user._id));
  if (incident.reporterUserId) recipients.add(String(incident.reporterUserId));
  recipients.delete(actorUserId);
  await Promise.all([...recipients].map(userId => deliver({
    userId, type: "INCIDENT_CREATED", title: "Incident reported",
    body: `${incident.title} · ${incident.severity} · ${incident.status}`,
    resourceType: "INCIDENT", resourceId: incident.incidentId, locationId: incident.locationId,
    deduplicationKey: `incident:${incident.incidentId}:created`,
  })));
  } catch (error) { logger.error({ err: error, incidentId: incident.incidentId }, "Incident notification fan-out failed"); }
}

export async function notifyIncidentUpdated(incident: any, actorUserId: string, action: string) {
  try {
  const recipients = new Set<string>();
  for (const user of await scopedOperators(incident)) recipients.add(String(user._id));
  if (incident.reporterUserId) recipients.add(String(incident.reporterUserId));
  if (incident.assignedTo) recipients.add(String(incident.assignedTo));
  recipients.delete(actorUserId);
  await Promise.all([...recipients].map(userId => deliver({
    userId, type: "INCIDENT_UPDATED", title: "Incident updated",
    body: `${incident.incidentId} · ${action.toUpperCase()} · ${incident.status}`,
    resourceType: "INCIDENT", resourceId: incident.incidentId, locationId: incident.locationId,
    deduplicationKey: `incident:${incident.incidentId}:${incident.updatedAt?.getTime?.() ?? Date.now()}:${action}:${userId}`,
  })));
  } catch (error) { logger.error({ err: error, incidentId: incident.incidentId }, "Incident update notification fan-out failed"); }
}

export async function notifyWorkOrderCreated(ticket: any, incident: any, actorUserId: string) {
  try {
  const recipients = new Set<string>();
  for (const user of await scopedOperators(ticket)) recipients.add(String(user._id));
  recipients.delete(actorUserId);
  await Promise.all([...recipients].map(userId => deliver({
    userId, type: "WORK_ORDER_CREATED", title: "Maintenance work order created",
    body: `${ticket.title} · ${ticket.priority}`,
    resourceType: "WORK_ORDER", resourceId: ticket.ticketId, locationId: ticket.locationId,
    deduplicationKey: `work-order:${ticket.ticketId}:created:${userId}`,
  })));
  } catch (error) { logger.error({ err: error, ticketId: ticket.ticketId }, "Work-order notification fan-out failed"); }
}

export async function notifyWorkOrderUpdated(ticket: any, actorUserId: string, action: string) {
  try {
  const recipients = new Set<string>();
  for (const user of await scopedOperators(ticket)) recipients.add(String(user._id));
  if (ticket.assignedTo) recipients.add(String(ticket.assignedTo));
  recipients.delete(actorUserId);
  await Promise.all([...recipients].map(userId => deliver({
    userId, type: action === "assign" ? "WORK_ORDER_ASSIGNED" : "WORK_ORDER_UPDATED",
    title: action === "assign" ? "Work order assigned" : "Work order updated",
    body: `${ticket.ticketId} · ${action.toUpperCase()} · ${ticket.status}`,
    resourceType: "WORK_ORDER", resourceId: ticket.ticketId, locationId: ticket.locationId,
    deduplicationKey: `work-order:${ticket.ticketId}:${ticket.updatedAt?.getTime?.() ?? Date.now()}:${action}:${userId}`,
  })));
  } catch (error) { logger.error({ err: error, ticketId: ticket.ticketId }, "Work-order update notification fan-out failed"); }
}
