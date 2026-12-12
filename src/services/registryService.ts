import { Device } from "../models/Device";
import { Location } from "../models/Location";
import { AuditEvent } from "../models/AuditEvent";
import { AppError } from "../lib/errors";
import { DeviceCredential } from "../models/DeviceCredential";
import { EnrollmentSession } from "../models/EnrollmentSession";
import { EnrollmentRecord } from "../models/EnrollmentRecord";
import { DeviceConfiguration } from "../models/DeviceConfiguration";
import { CommandJob } from "../models/CommandJob";
import { publishMasterQuarantineSnapshot } from "./mqttService";

export async function audit(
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

export async function createLocation(
  input: any,
  actorUserId: string,
  requestId?: string,
) {
  let parent: any = null;
  if (input.parentLocationId) {
    parent = await Location.findOne({
      locationId: input.parentLocationId,
      status: "ACTIVE",
    }).lean();
    if (!parent)
      throw new AppError(
        422,
        "INVALID_PARENT_LOCATION",
        "Parent location does not exist or is disabled",
      );
    const allowed: Record<string, string[]> = {
      SITE: [],
      BUILDING: ["SITE"],
      FLOOR: ["BUILDING"],
      ROOM: ["FLOOR"],
      UTILITY_AREA: ["SITE", "BUILDING", "FLOOR"],
    };
    if (!allowed[input.type]?.includes(parent.type))
      throw new AppError(
        422,
        "INVALID_LOCATION_HIERARCHY",
        "Parent location type is not valid for this location type",
      );
  } else if (input.type !== "SITE") {
    throw new AppError(
      422,
      "PARENT_REQUIRED",
      "Only a SITE may be created without a parent location",
    );
  }
  const doc = await Location.create({
    ...input,
    siteId:
      input.type === "SITE"
        ? input.locationId
        : parent.siteId || parent.locationId,
    buildingId:
      input.type === "BUILDING"
        ? input.locationId
        : (parent.buildingId ?? null),
    floorId:
      input.type === "FLOOR" ? input.locationId : (parent.floorId ?? null),
    path: [
      ...(parent?.path ?? []),
      ...(parent ? [parent.locationId] : []),
      input.locationId,
    ],
  });
  await audit(
    actorUserId,
    "LOCATION_CREATED",
    "LOCATION",
    input.locationId,
    null,
    doc.toObject(),
    undefined,
    requestId,
  );
  return doc;
}

export async function createDevice(
  input: any,
  actorUserId: string,
  requestId?: string,
) {
  const existing = await Device.findOne({ deviceId: input.deviceId }).lean();
  if (existing)
    throw new AppError(
      409,
      "DEVICE_ID_EXISTS",
      "A device with this deviceId already exists",
    );
  const device = await Device.create({
    ...input,
    commissioningState: "UNCLAIMED",
    status: "UNKNOWN",
    masterId: null,
    siteId: null,
    buildingId: null,
    floorId: null,
    locationId: null,
  });
  await audit(
    actorUserId,
    "DEVICE_REGISTERED",
    "DEVICE",
    input.deviceId,
    null,
    device.toObject(),
    undefined,
    requestId,
  );
  return device;
}

export async function transitionDevice(
  deviceId: string,
  action: string,
  actorUserId: string,
  details: any = {},
  requestId?: string,
) {
  const device = await Device.findOne({ deviceId });
  if (!device) throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
  const before = device.toObject();
  const state = device.commissioningState;

  if (action === "claim") {
    throw new AppError(
      410,
      "CLAIM_SECRET_REQUIRED",
      "Devices must enter commissioning through one-time claim validation and cryptographic enrollment",
    );
  } else if (action === "configure") {
    // A Master is provisioned with a pending credential, assigned to a utility
    // location, then transferred to the hardware over the authenticated BLE flow.
    if (device.deviceRole !== "MASTER" || state !== "UNCLAIMED")
      throw new AppError(
        409,
        "INVALID_MASTER_CONFIGURATION",
        "Only an UNCLAIMED Master can enter configuration",
      );
    const pendingCredential = await DeviceCredential.exists({
      deviceId,
      status: "PENDING",
    });
    if (!pendingCredential)
      throw new AppError(
        409,
        "MASTER_CREDENTIAL_UNAVAILABLE",
        "Master requires a pending device credential before configuration",
      );
    const location = await Location.findOne({
      locationId: details.locationId,
      status: "ACTIVE",
    }).lean();
    if (!location || location.type !== "UTILITY_AREA")
      throw new AppError(
        422,
        "INVALID_MASTER_LOCATION",
        "Master must be assigned to an active UTILITY_AREA location",
      );
    device.masterId = null;
    device.siteId = location.siteId;
    device.buildingId = location.buildingId;
    device.floorId = location.floorId;
    device.locationId = location.locationId;
    device.commissioningState = "CONFIGURING";
  } else if (action === "approve") {
    if (state !== "PENDING_APPROVAL")
      throw new AppError(
        409,
        "INVALID_COMMISSIONING_TRANSITION",
        "Only PENDING_APPROVAL devices can be approved",
      );
    if (device.deviceRole === "SENSING_NODE") {
      const verifiedSession = await EnrollmentSession.findOne({
        deviceId,
        status: "PENDING_APPROVAL",
      })
        .sort({ proofVerifiedAt: -1 })
        .lean();
      if (!verifiedSession)
        throw new AppError(
          409,
          "DEVICE_PROOF_REQUIRED",
          "A sensing node must pass cryptographic enrollment before approval",
        );
      if (verifiedSession.masterId !== details.masterId)
        throw new AppError(
          409,
          "ENROLLMENT_MASTER_MISMATCH",
          "Device must be assigned to the same Master that relayed its verified enrollment proof",
        );
      const activeCredential = await DeviceCredential.exists({
        deviceId,
        status: "ACTIVE",
        $or: [
          { acceptUntil: null },
          { acceptUntil: { $exists: false } },
          { acceptUntil: { $gt: new Date() } },
        ],
      });
      if (!activeCredential)
        throw new AppError(
          409,
          "DEVICE_CREDENTIAL_INACTIVE",
          "Device credential must be active before approval",
        );
    }
    const location = await Location.findOne({
      locationId: details.locationId,
      status: "ACTIVE",
    }).lean();
    const requestedNodeType = details.nodeType ?? device.nodeType;
    if (device.deviceRole === "SENSING_NODE" && requestedNodeType !== "ROOM" && requestedNodeType !== "WATER")
      throw new AppError(422, "INVALID_NODE_PROFILE", "Sensing nodes support only ROOM or WATER profiles");
    const expectedLocationType = device.deviceRole === "MASTER"
      ? "UTILITY_AREA"
      : requestedNodeType === "ROOM" ? "ROOM" : "UTILITY_AREA";
    if (!location || location.type !== expectedLocationType)
      throw new AppError(
        422,
        "INVALID_DEVICE_LOCATION",
        device.deviceRole === "MASTER"
          ? "Master devices require an active UTILITY_AREA location"
          : "ROOM nodes require an active ROOM location; WATER nodes require an active UTILITY_AREA location",
      );
    let masterId: string | null = null;
    if (device.deviceRole === "SENSING_NODE") {
      masterId = details.masterId;
      const master = await Device.findOne({
        deviceId: masterId,
        deviceRole: "MASTER",
        commissioningState: "ACTIVE",
      }).lean();
      if (!master)
        throw new AppError(
          422,
          "INVALID_MASTER",
          "Sensing node must be assigned to an ACTIVE registered Master",
        );
      if (master.siteId && master.siteId !== location.siteId)
        throw new AppError(
          422,
          "MASTER_SITE_MISMATCH",
          "Master and node must belong to the same site",
        );
    } else if (details.masterId) {
      throw new AppError(
        422,
        "MASTER_CANNOT_HAVE_PARENT",
        "A Master device cannot be assigned to another Master",
      );
    }
    device.masterId = masterId;
    if (device.deviceRole === "SENSING_NODE") device.nodeType = requestedNodeType;
    device.siteId = location.siteId;
    device.buildingId = location.buildingId;
    device.floorId = location.floorId;
    device.locationId = location.locationId;
    device.commissioningState = "CONFIGURING";
  } else if (action === "activate") {
    if (state !== "CONFIGURING")
      throw new AppError(
        409,
        "INVALID_COMMISSIONING_TRANSITION",
        "Only CONFIGURING devices can be activated",
      );
    if (
      !device.locationId ||
      (device.deviceRole === "SENSING_NODE" && !device.masterId)
    )
      throw new AppError(
        409,
        "DEVICE_ASSIGNMENT_INCOMPLETE",
        "Device requires an approved location and Master assignment before activation",
      );
    if (device.deviceRole === "SENSING_NODE") {
      // Prevent the manual activate action from bypassing the hardware
      // configuration acknowledgement required by the commissioning flow.
      const [configuration, completedJob] = await Promise.all([
        DeviceConfiguration.findOne({
          deviceId,
          desiredConfigVersion: { $gt: 0 },
          $expr: { $eq: ["$appliedConfigVersion", "$desiredConfigVersion"] },
        }).lean(),
        CommandJob.findOne({
          targetDeviceId: deviceId,
          status: "COMPLETED",
        }).sort({ createdAt: -1 }).lean(),
      ]);
      if (!configuration || !completedJob || completedJob.configVersion !== configuration.desiredConfigVersion)
        throw new AppError(
          409,
          "DEVICE_CONFIGURATION_NOT_VERIFIED",
          "A sensing node can only be activated after its configuration is applied and a successful COMPLETED acknowledgement is recorded",
        );
    }
    device.commissioningState = "ACTIVE";
    if (device.deviceRole === "MASTER") {
      const activated = await DeviceCredential.updateOne(
        { deviceId, status: "PENDING" },
        { $set: { status: "ACTIVE" } },
      );
      if (
        activated.modifiedCount !== 1 &&
        !(await DeviceCredential.exists({
          deviceId,
          status: "ACTIVE",
          $or: [
            { acceptUntil: null },
            { acceptUntil: { $exists: false } },
            { acceptUntil: { $gt: new Date() } },
          ],
        }))
      ) {
        throw new AppError(
          409,
          "MASTER_CREDENTIAL_UNAVAILABLE",
          "Master cannot be activated without a pending device credential",
        );
      }
    }
  } else if (action === "quarantine") {
    if (["RETIRED", "QUARANTINED"].includes(state))
      throw new AppError(
        409,
        "INVALID_COMMISSIONING_TRANSITION",
        "Device cannot be quarantined from its current state",
      );
    if (!details.reason || String(details.reason).trim().length < 8)
      throw new AppError(
        422,
        "REASON_REQUIRED",
        "A reason of at least 8 characters is required",
      );
    device.commissioningState = "QUARANTINED";
    device.status = "DISABLED";
  } else if (action === "retire") {
    if (state === "RETIRED")
      throw new AppError(
        409,
        "INVALID_COMMISSIONING_TRANSITION",
        "Device is already retired",
      );
    if (!details.reason || String(details.reason).trim().length < 8)
      throw new AppError(
        422,
        "REASON_REQUIRED",
        "A reason of at least 8 characters is required",
      );
    device.commissioningState = "RETIRED";
    device.status = "DISABLED";
  } else {
    throw new AppError(
      400,
      "UNKNOWN_DEVICE_ACTION",
      "Unknown device commissioning action",
    );
  }
  await device.save();
  if (action === "approve" && device.deviceRole === "SENSING_NODE") {
    const verifiedSession = await EnrollmentSession.findOne({
      deviceId,
      status: "PENDING_APPROVAL",
    }).sort({ proofVerifiedAt: -1 });
    if (verifiedSession) {
      verifiedSession.status = "APPROVED";
      verifiedSession.cleanupAt = new Date(
        Date.now() + 90 * 24 * 60 * 60 * 1000,
      );
      await verifiedSession.save();
      await EnrollmentRecord.updateOne(
        { sessionId: verifiedSession.sessionId },
        {
          $set: {
            result: "APPROVED",
            approvedBy: actorUserId,
            assignedLocation: device.locationId,
            updatedAt: new Date(),
          },
        },
      );
    }
  }
  await audit(
    actorUserId,
    `DEVICE_${action.toUpperCase()}`,
    "DEVICE",
    deviceId,
    before,
    device.toObject(),
    details.reason,
    requestId,
  );
  if (
    device.masterId &&
    ["activate", "quarantine", "retire"].includes(action)
  ) {
    try {
      await publishMasterQuarantineSnapshot(device.masterId);
    } catch {
      /* Registry state is authoritative; startup reconciliation republishes retained snapshots. */
    }
  }
  return device;
}
