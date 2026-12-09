# Expo MQTT v1 contract

All Master messages use one site-scoped route. Floor is per-node metadata, not a topic segment, because one Master serves both floors and the separate water zone.

Configured defaults:
- `MQTT_TOPIC_ROOT=cg/v1`
- `EXPO_SITE_ID=EXPO_SITE`
- `EXPO_BUILDING_ID=BLOCK_A`
- `EXPO_MASTER_ID=CG-MASTER-00001`

Topics:
- Master -> backend: `{root}/{site}/masters/{master}/discovery`
- Backend -> Master: `{root}/{site}/masters/{master}/command`
- Master -> backend: `{root}/{site}/masters/{master}/ack`
- Master -> backend: `{root}/{site}/masters/{master}/telemetry`
- Master -> backend: `{root}/{site}/masters/{master}/status`

`POST /api/v1/demo/setup` seeds FLOOR_1/ROOM_101, FLOOR_2/ROOM_201 and WATER_MAIN (UTILITY_AREA).
`POST /api/v1/demo/commission` now publishes `node.configure` to the Master command topic. The Master must forward it over ESP-NOW and publish `node.configure.result` on the ack topic only after the node responds.
Telemetry payload is plain JSON and stored in `DemoTelemetry`.

Discovery payload:
```json
{"type":"node.discovered","schemaVersion":1,"masterId":"CG-MASTER-00001","deviceId":"CG-ROOM-F1","macAddress":"E0:98:06:91:94:B0","hardware":"ESP8266"}
```
Telemetry payload:
```json
{"type":"node.telemetry","schemaVersion":1,"masterId":"CG-MASTER-00001","deviceId":"CG-ROOM-F1","profile":"ROOM","siteId":"EXPO_SITE","buildingId":"BLOCK_A","floorId":"FLOOR_1","locationId":"ROOM_101","sequence":1,"readings":{"temperatureC":26.4,"humidityPct":58,"mq135Raw":312}}
```
Configuration result:
```json
{"type":"node.configure.result","commandId":"CMD-CG-ROOM-F1-1","deviceId":"CG-ROOM-F1","configVersion":1,"success":true,"message":"Node saved configuration"}
```

The old authenticated runtime/enrollment topics are retained for existing firmware compatibility. Expo demo messages are plaintext and must remain on an isolated demonstration network.
