# Install HiveMQ File RBAC extension

HiveMQ CE does not gain MQTT username/password authentication or topic ACLs merely from setting credentials in the backend. Install the official Apache-2.0 HiveMQ File RBAC extension before starting the broker:

1. Download the current compatible File RBAC extension ZIP from the [HiveMQ Marketplace](https://www.hivemq.com/products/extensions/file-rbac-extension/).
2. Extract the extension directory into this folder. Keep its directory name; the broker Dockerfile discovers the extension JAR recursively.
3. Copy `hivemq/examples/extension-config.xml` into that extension's `conf/` directory. Create `credentials.xml` in that `conf/` directory using `hivemq/examples/credentials.xml` as the starting template.
4. Replace every password-hash placeholder in `credentials.xml` using the extension's bundled password generator. Never use plain-text passwords.
5. Add one unique `master-<site>-<floor>-<masterId>` role and user for every deployed Master. In that role, enumerate the exact registered node topics assigned to the Master; do not use `+` or `#` for device IDs. The example lists three illustrative nodes that must be replaced with the actual registered IDs. Do not reuse one Master account across sites/floors.
6. Build the broker image with `docker compose build hivemq`. The build deliberately fails if the File RBAC JAR/config/credentials are absent or any placeholder hash remains. The build removes HiveMQ's allow-all test extension.
7. Confirm the broker startup log reports the File RBAC extension loaded successfully. If it does not, do not expose port 8883.

The File RBAC extension supports username/password authentication and topic-level PUBLISH/SUBSCRIBE permissions. Existing connections are not retroactively re-authorized after a credential change; reconnect clients after changes.
