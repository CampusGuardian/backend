# Campus Guardian — Phase 3 Notification Engine

## Delivered

- Persistent MongoDB `Notification` records, indexed by recipient and creation time, with a unique recipient/idempotency key.
- Authenticated APIs: `GET /api/v1/notifications`, `POST /api/v1/notifications/:notificationId/read`, and `POST /api/v1/notifications/read-all`.
- Per-user Socket.IO room (`user:<userId>`) created only after access-token verification. `notification.created` is emitted to that private room, not a location-wide room.
- Incident notifications for scoped managers/admins and the incident reporter; incident update notifications for scoped operators, reporter, and assigned person. The acting user is excluded.
- Work-order notifications for scoped managers/admins and the assigned worker. Residents are intentionally not sent work-order notifications because the current API does not authorize resident access to work-order records.
- Assignment validation now rejects an assignee whose account scope does not include the incident/work-order location (unless the assignee is a globally scoped admin).
- Web notification bell with unread count, list, mark-read, mark-all-read, and navigation to the related record. Existing 20-second REST refresh is the fallback when Socket.IO is unavailable.

## Recipient and privacy rules

- Notification list/read operations are filtered by the authenticated recipient's user ID. A user cannot read or mark another user's notification.
- Location-level operator recipients are derived from active MANAGER/ADMIN accounts with matching location, floor, building, site, or global scope.
- Resident notifications are limited to the resident's own reported incident. Work-order notifications are not sent to residents in this phase.
- Notification bodies contain concise operational summaries, not incident descriptions, evidence, credentials, or sensor payloads.

## Deliberate limits

- No Expo push notification delivery, FCM/APNs credentials, mobile device-token registration, email, SMS, or notification preference controls.
- No notification retention/archival job or delivery guarantee across a server crash between database persistence and Socket.IO emission. The persistent REST list is authoritative; live events are a convenience.
- No background outbox worker or retry queue. Failures are logged and do not make an already-committed incident/work-order mutation appear to fail.
- Existing incident/work-order mutations are the notification triggers; no new notification is generated for historical records.

## Validation performed

- TypeScript transpile/syntax diagnostics run across API and Web `.ts`/`.tsx` sources: passed with no syntax diagnostics.
- ZIP integrity checked after packaging.
- Full dependency-backed TypeScript typecheck, API tests, Next.js production build, MongoDB integration, Socket.IO integration, browser testing, and device testing were not run in this environment.
