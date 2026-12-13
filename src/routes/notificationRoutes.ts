import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/authenticate";
import { Notification } from "../models/Notification";
import { AppError } from "../lib/errors";

export const notificationRoutes = Router();
notificationRoutes.use(authenticate);

notificationRoutes.get("/", async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(100).default(40).parse(req.query.limit ?? 40);
  const before = req.query.before ? new Date(z.string().datetime().parse(req.query.before)) : null;
  const filter: any = { recipientUserId: req.auth!.userId };
  if (before) filter.createdAt = { $lt: before };
  const [items, unreadCount] = await Promise.all([
    Notification.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
    Notification.countDocuments({ recipientUserId: req.auth!.userId, readAt: null }),
  ]);
  res.json({ data: items, unreadCount, nextBefore: items.length === limit ? items[items.length - 1].createdAt : null });
});

notificationRoutes.post("/:notificationId/read", async (req, res) => {
  const notificationId = z.string().regex(/^[a-f\d]{24}$/i).parse(req.params.notificationId);
  const item = await Notification.findOneAndUpdate(
    { _id: notificationId, recipientUserId: req.auth!.userId, readAt: null },
    { $set: { readAt: new Date() } }, { new: true },
  ).lean();
  if (!item) {
    const exists = await Notification.exists({ _id: notificationId, recipientUserId: req.auth!.userId });
    if (!exists) throw new AppError(404, "NOTIFICATION_NOT_FOUND", "Notification not found");
  }
  res.json({ data: item, message: "Notification marked as read" });
});

notificationRoutes.post("/read-all", async (req, res) => {
  const result = await Notification.updateMany(
    { recipientUserId: req.auth!.userId, readAt: null },
    { $set: { readAt: new Date() } },
  );
  res.json({ data: { modifiedCount: result.modifiedCount } });
});
