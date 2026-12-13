import { Router } from "express";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { authenticate, requireRoles, deviceScopeFilter } from "../middleware/authenticate";
import { AccountInvitation } from "../models/AccountInvitation";
import { User } from "../models/User";
import { Location } from "../models/Location";
import { AuthSession } from "../models/AuthSession";
import { AppError } from "../lib/errors";
import { AuditEvent } from "../models/AuditEvent";

export const accountRoutes = Router();
const hash = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
const scopeSchema = z.object({
  global: z.boolean().default(false),
  siteIds: z.array(z.string().min(1).max(64)).default([]),
  buildingIds: z.array(z.string().min(1).max(64)).default([]),
  floorIds: z.array(z.string().min(1).max(64)).default([]),
  locationIds: z.array(z.string().min(1).max(64)).default([]),
}).strict();

accountRoutes.post("/invitations/accept", async (req, res) => {
  const body = z.object({ token: z.string().min(32).max(200), password: z.string().min(10).max(128) }).strict().parse(req.body);
  const invitation = await AccountInvitation.findOne({ tokenHash: hash(body.token), status: "INVITED", expiresAt: { $gt: new Date() } }).select("+tokenHash");
  if (!invitation) throw new AppError(400, "INVITATION_INVALID", "Invitation is invalid, expired or already used");
  invitation.passwordHash = await bcrypt.hash(body.password, 12);
  invitation.status = "PENDING_VERIFICATION";
  await invitation.save();
  res.status(202).json({ data: { invitationId: invitation.id, status: invitation.status }, message: "Invitation accepted; account awaits manual administrator verification." });
});

accountRoutes.use(authenticate);
accountRoutes.use(requireRoles("MANAGER", "ADMIN"));

accountRoutes.get("/users", async (req, res) => {
  const filter: any = { ...deviceScopeFilter(req.auth!) };
  const users = await User.find(filter).select("email displayName role status scope lastLoginAt createdAt").sort({ createdAt: -1 }).limit(300).lean();
  res.json({ data: users });
});

accountRoutes.get("/invitations", async (req, res) => {
  const filter: any = {};
  if (req.auth!.role !== "ADMIN" || !req.auth!.scope.global) {
    filter["scope.locationIds"] = { $in: req.auth!.scope.locationIds };
  }
  const rows = await AccountInvitation.find(filter).select("-tokenHash -passwordHash").sort({ createdAt: -1 }).limit(200).lean();
  res.json({ data: rows });
});

accountRoutes.post("/invitations", async (req, res) => {
  const body = z.object({
    email: z.string().email().max(254),
    displayName: z.string().trim().min(2).max(100),
    role: z.enum(["RESIDENT", "MAINTENANCE_WORKER", "MANAGER", "ADMIN"]),
    scope: scopeSchema,
  }).strict().parse(req.body);
  if (req.auth!.role !== "ADMIN" && body.role !== "RESIDENT" && body.role !== "MAINTENANCE_WORKER")
    throw new AppError(403, "ROLE_ASSIGNMENT_FORBIDDEN", "Managers may invite residents and maintenance workers only");
  if (body.role === "ADMIN" && !(req.auth!.role === "ADMIN" && req.auth!.scope.global))
    throw new AppError(403, "GLOBAL_ADMIN_REQUIRED", "Only a global administrator may invite administrators");
  if (body.scope.global && !(req.auth!.role === "ADMIN" && req.auth!.scope.global))
    throw new AppError(403, "GLOBAL_SCOPE_FORBIDDEN", "Only a global administrator may grant global scope");
  if (req.auth!.role !== "ADMIN" || !req.auth!.scope.global) {
    const permitted = new Set(req.auth!.scope.locationIds);
    if (body.scope.locationIds.some(id => !permitted.has(id)))
      throw new AppError(403, "LOCATION_SCOPE_FORBIDDEN", "You cannot assign locations outside your own scope");
  }
  if (body.role === "RESIDENT" && body.scope.locationIds.length !== 1)
    throw new AppError(422, "RESIDENT_ROOM_REQUIRED", "Assign exactly one room location to a resident");
  if (body.scope.locationIds.length) {
    const found = await Location.countDocuments({ locationId: { $in: body.scope.locationIds }, status: "ACTIVE", ...(body.role === "RESIDENT" ? { type: "ROOM" } : {}) });
    if (found !== body.scope.locationIds.length) throw new AppError(422, "INVALID_LOCATION", "One or more assigned locations are invalid or inactive");
  }
  if (await User.exists({ email: body.email.toLowerCase() })) throw new AppError(409, "EMAIL_IN_USE", "An account already exists for this email");
  const existing = await AccountInvitation.findOne({ email: body.email.toLowerCase(), status: { $in: ["INVITED", "PENDING_VERIFICATION"] } });
  if (existing) throw new AppError(409, "INVITATION_EXISTS", "An active invitation already exists for this email");
  const token = crypto.randomBytes(32).toString("base64url");
  const invitation = await AccountInvitation.create({
    ...body, email: body.email.toLowerCase(), tokenHash: hash(token),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), createdBy: req.auth!.userId,
  });
  await AuditEvent.create({ actorUserId: req.auth!.userId, action: "ACCOUNT_INVITATION_CREATED", resourceType: "ACCOUNT_INVITATION", resourceId: invitation.id, after: { email: body.email.toLowerCase(), role: body.role, scope: body.scope } });
  // Token is returned once for the authorized administrator to deliver through the institution's approved channel.
  res.status(201).json({ data: { invitationId: invitation.id, token, expiresAt: invitation.expiresAt, status: invitation.status } });
});

accountRoutes.post("/invitations/:id/verify", async (req, res) => {
  const body = z.object({ decision: z.enum(["APPROVE", "REJECT"]), reason: z.string().trim().max(500).optional() }).strict().parse(req.body);
  const invitation = await AccountInvitation.findById(req.params.id).select("+passwordHash");
  if (!invitation || invitation.status !== "PENDING_VERIFICATION" || !invitation.passwordHash)
    throw new AppError(404, "PENDING_INVITATION_NOT_FOUND", "Pending invitation not found");
  if (req.auth!.role !== "ADMIN" || !req.auth!.scope.global) {
    if ((invitation.scope?.locationIds ?? []).some(id => !req.auth!.scope.locationIds.includes(id)))
      throw new AppError(403, "LOCATION_SCOPE_FORBIDDEN", "Invitation is outside your scope");
  }
  if (body.decision === "REJECT") {
    invitation.status = "REJECTED"; invitation.rejectionReason = body.reason || "Rejected by administrator";
    invitation.verifiedBy = req.auth!.userId as any; invitation.verifiedAt = new Date(); await invitation.save();
    return res.json({ data: { invitationId: invitation.id, status: invitation.status } });
  }
  if (await User.exists({ email: invitation.email })) throw new AppError(409, "EMAIL_IN_USE", "An account already exists for this email");
  const user = await User.create({
    email: invitation.email, displayName: invitation.displayName, passwordHash: invitation.passwordHash,
    role: invitation.role, status: "ACTIVE", scope: invitation.scope,
  });
  invitation.status = "ACCEPTED"; invitation.verifiedBy = req.auth!.userId as any; invitation.verifiedAt = new Date(); await invitation.save();
  await AuditEvent.create({ actorUserId: req.auth!.userId, action: "ACCOUNT_INVITATION_APPROVED", resourceType: "USER", resourceId: user.id, after: { email: user.email, role: user.role, scope: user.scope } });
  res.status(201).json({ data: { user: { id: user.id, email: user.email, displayName: user.displayName, role: user.role, scope: user.scope }, invitationId: invitation.id } });
});

accountRoutes.post("/users/:userId/disable", async (req, res) => {
  const target = await User.findById(req.params.userId);
  if (!target) throw new AppError(404, "USER_NOT_FOUND", "User not found");
  if (target.role === "ADMIN" && req.auth!.role !== "ADMIN") throw new AppError(403, "FORBIDDEN", "Only an administrator may disable an administrator");
  if (req.auth!.role !== "ADMIN" || !req.auth!.scope.global) {
    const allowed = target.scope?.locationIds?.some((id: string) => req.auth!.scope.locationIds.includes(id));
    if (!allowed) throw new AppError(403, "LOCATION_SCOPE_FORBIDDEN", "Account is outside your permitted scope");
  }
  target.status = "DISABLED"; await target.save();
  await AuthSession.updateMany({ userId: target._id, revokedAt: null }, { $set: { revokedAt: new Date(), revokeReason: "ACCOUNT_DISABLED" } });
  await AuditEvent.create({ actorUserId: req.auth!.userId, action: "ACCOUNT_DISABLED", resourceType: "USER", resourceId: target.id });
  res.json({ data: { userId: target.id, status: target.status } });
});

accountRoutes.post("/users/:userId/enable", async (req, res) => {
  const target = await User.findById(req.params.userId);
  if (!target) throw new AppError(404, "USER_NOT_FOUND", "User not found");
  if (req.auth!.role !== "ADMIN" || !req.auth!.scope.global) {
    const allowed = target.scope?.locationIds?.some((id: string) => req.auth!.scope.locationIds.includes(id));
    if (!allowed) throw new AppError(403, "LOCATION_SCOPE_FORBIDDEN", "Account is outside your permitted scope");
  }
  target.status = "ACTIVE"; await target.save();
  await AuditEvent.create({ actorUserId: req.auth!.userId, action: "ACCOUNT_ENABLED", resourceType: "USER", resourceId: target.id });
  res.json({ data: { userId: target.id, status: target.status } });
});
