import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { env } from "../config/env";
import { User } from "../models/User";
import { logger } from "../lib/logger";

async function main() {
  const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD?.trim();
  const displayName =
    process.env.BOOTSTRAP_ADMIN_NAME ?? "Campus Guardian Administrator";
  if (!email || !password || password.length < 8) {
    throw new Error(
      "Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD (minimum 8 characters) before running this one-time command.",
    );
  }
  await mongoose.connect(env.MONGODB_URI);
  const existing = await User.findOne({ email });
  if (existing)
    throw new Error(
      "An account with this email already exists. Bootstrap will not modify existing accounts.",
    );
  const passwordHash = await bcrypt.hash(password, 12);
  await User.create({
    email,
    displayName,
    passwordHash,
    role: "ADMIN",
    status: "ACTIVE",
    scope: { global: true },
  });
  logger.info({ email }, "Created bootstrap administrator");
  await mongoose.disconnect();
}
main().catch(async (err) => {
  logger.error(
    { errorName: err instanceof Error ? err.name : "Error" },
    "Administrator bootstrap failed",
  );
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
