# Campus Guardian — Expo Demo Backend

This is a deliberately simplified backend path for the isolated Expo demonstration network. `EXPO_DEMO_MODE=true` enables the demo workflows, but `/api/v1/demo/*` still requires the normal API JWT authentication. The HiveMQ broker is anonymous plaintext and must not be exposed to a campus/public network.

## Start
1. Copy `.env.example` to `.env` and set a unique `JWT_ACCESS_SECRET` (the existing app still validates it at startup).
2. Ensure MongoDB is running and set `MONGODB_URI`.
3. Set `EXPO_DEMO_MODE=true`.
4. Set `MQTT_URL=mqtt://192.168.137.1:1883` using the laptop hotspot gateway address shown by `ipconfig`. Start the included HiveMQ Docker service; it exposes anonymous plaintext MQTT on TCP 1883 and does not require certificates, usernames or passwords. Restrict inbound TCP 1883 to the isolated hotspot interface with Windows Firewall. The REST demo endpoints do not require MQTT to be connected, but every demo HTTP request must include a valid API access token.
5. Run `pnpm install`, `pnpm typecheck`, `pnpm test`, then `pnpm dev`.

## Expo API
Base URL: `http://<backend-host>:4000/api/v1/demo`

### Seed locations — `POST /setup`
```json
{"siteId":"EXPO_SITE","buildingId":"BLOCK_A","floorId":"FLOOR_1","rooms":["ROOM_101","ROOM_102","WATER_TANK"]}
```

### Report ESP-NOW discovery — `POST /discovery`
```json
{"deviceId":"CG-PEND-ABC123","masterId":"CG-MASTER-01","macAddress":"E0:98:06:91:94:B0","hardwareFamily":"ESP8266"}
```

### Request commissioning — `POST /commission`
```json
{"deviceId":"CG-PEND-ABC123","masterId":"CG-MASTER-01","locationId":"ROOM_101","profile":"ROOM"}
```
Returns HTTP 202 and `configVersion`. The Master must forward `configuration` to the node over ESP-NOW.

### Report actual node result — `POST /commission-result`
```json
{"deviceId":"CG-PEND-ABC123","configVersion":1,"success":true,"message":"Node saved configuration"}
```
Only this successful node result changes the device to `ACTIVE`. Do not call this when the Master merely accepted the request.

### Post telemetry — `POST /telemetry`
```json
{"deviceId":"CG-PEND-ABC123","masterId":"CG-MASTER-01","profile":"ROOM","sequence":1,"readings":{"temperatureC":26.4,"humidityPct":58,"mq135Raw":312}}
```

### Read APIs
- `GET /overview`
- `GET /devices/:deviceId/config`
- `GET /devices/:deviceId/telemetry`

## Deliberate demo limitations
- No device HMAC/encrypted credentials in the demo endpoints.
- All `/api/v1/demo/*` HTTP endpoints still require the normal API JWT login/session.
- HiveMQ demo MQTT is anonymous plaintext; do not expose it to a campus/public network.
- Configuration delivery is returned to the caller; this patch does not yet forward it to the Master over MQTT.
- Telemetry is accepted as plain JSON over HTTP; it is not authenticated sensor telemetry.
- Use only on an isolated hotspot with firewall rules. Existing production routes and security modules remain intact.
