export type RuntimeCredentialWindow = {
  status: string;
  acceptUntil?: Date | null;
  rotationExpiresAt?: Date | null;
};

export function isRuntimeCredentialWithinWindow(
  credential: RuntimeCredentialWindow,
  now = new Date(),
): boolean {
  if (credential.status === "ACTIVE")
    return (
      !credential.acceptUntil ||
      credential.acceptUntil.getTime() > now.getTime()
    );
  if (credential.status === "ROTATION_PENDING")
    return Boolean(
      credential.rotationExpiresAt &&
      credential.rotationExpiresAt.getTime() > now.getTime(),
    );
  return false;
}

export function isRotationCancellationAllowed(
  overlapExpiresAt: Date | null | undefined,
  now = new Date(),
): boolean {
  return Boolean(
    overlapExpiresAt && overlapExpiresAt.getTime() > now.getTime(),
  );
}
