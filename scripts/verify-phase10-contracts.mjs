import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const backend = path.resolve(here, "..");
const firmware = path.resolve(backend, "..", "..", "firmware");
const read = (p) => fs.readFileSync(p, "utf8");

const enrollmentCrypto = read(
  path.join(backend, "src/crypto/enrollmentProof.ts"),
);
const enrollmentRoutes = read(
  path.join(backend, "src/routes/enrollmentRoutes.ts"),
);
const mqttTopics = read(path.join(backend, "src/services/mqttTopic.ts"));
const mqttService = read(path.join(backend, "src/services/mqttService.ts"));
const runtimeTs = read(path.join(backend, "src/crypto/runtimeFrame.ts"));
const runtimeCpp = read(path.join(firmware, "include/cg/runtime_frame.h"));
const enrollCpp = read(path.join(firmware, "include/cg/enrollment_crypto.h"));
const enrollFrameCpp = read(
  path.join(firmware, "include/cg/enrollment_frame.h"),
);
const relayCpp = read(
  path.join(firmware, "include/cg/master_enrollment_relay.h"),
);
const masterEspNow = read(path.join(firmware, "src/master/espnow.cpp"));
const masterMqtt = read(path.join(firmware, "src/master/mqtt_gateway.cpp"));
const masterMain = read(path.join(firmware, "src/master/main.cpp"));

assert.match(enrollmentCrypto, /CG-ENROLLMENT-HMAC-SHA256-V1/);
assert.match(enrollCpp, /CG-ENROLLMENT-HMAC-SHA256-V1/);
assert.match(enrollmentCrypto, /CAMPUS-GUARDIAN-ENROLLMENT-PROOF-V1/);
assert.match(enrollCpp, /CAMPUS-GUARDIAN-ENROLLMENT-PROOF-V1/);
assert.match(
  enrollFrameCpp,
  /kFrameSize=kHeaderBytes\+kDeviceIdBytes\+kSessionIdBytes\+kMasterIdBytes/,
);
assert.match(
  enrollmentRoutes,
  /expiresAtUnixMs:\s*challenge\.expiresAt\.getTime\(\)/,
);
assert.match(enrollmentRoutes, /publishEnrollmentChallenge/);
assert.match(mqttTopics, /\/enrollment\/command/);
assert.match(mqttTopics, /channel === "enrollment"/);
assert.match(mqttService, /enrollmentProofEventSchema/);
assert.match(mqttService, /submitDeviceProof\(\s*event\.sessionId/);

assert.match(masterMqtt, /buildEnrollmentCommandTopic/);
assert.match(masterMqtt, /mqttClient\.subscribe\(enrollmentTopic,\s*1\)/);
assert.match(masterMqtt, /masterEspNowSendEnrollmentChallenge/);
assert.match(masterEspNow, /CGMasterEnrollmentRelay::acceptProof/);
assert.match(masterEspNow, /CGEnrollmentFrame::kFrameSize/);
assert.match(masterMain, /masterMqttPublishEnrollmentProof/);
assert.match(masterMqtt, /enrollment\.proof/);
assert.match(masterMqtt, /\/enrollment\/event/);

assert.match(runtimeTs, /CG-ESP-NOW-HMAC-SHA256-128-V1/);
assert.match(runtimeCpp, /CG-ESP-NOW-HMAC-SHA256-128-V1/);
assert.match(relayCpp, /expiresAtUnix/);
assert.doesNotMatch(masterMqtt, /setInsecure\s*\(/);
const firmwareGitignore = read(path.join(firmware, ".gitignore"));

assert.match(
  firmwareGitignore,
  /^include\/cg\/secrets\.h$/m,
  "Local firmware secrets.h must be excluded from Git",
);

assert.ok(
  fs.existsSync(path.join(firmware, "include/cg/secrets.example.h")),
  "A safe secrets.example.h template must exist",
);

console.log("Phase 10 cross-component contract checks passed.");
