This directory is intentionally empty in source control. Generate `credentials.xml` only after exporting the current administrator-only RBAC manifest and converting each one-time password to the exact hash format required by the installed HiveMQ File RBAC extension.

Never commit generated `credentials.xml`, password hash JSON, the manifest if it contains internal topology, or plaintext password exports.
