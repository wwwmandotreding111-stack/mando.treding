# MANDO AI WhatsApp QR Service

Private Railway service for isolated per-merchant WhatsApp Web QR sessions.

## Runtime configuration

- `INTERNAL_API_KEY`: required high-entropy service-to-service key. Never expose it in browser code.
- `DATA_DIR`: persistent directory (Railway volume mount, recommended `/data`).
- `PORT`: provided by Railway.

## Internal API

All routes except `GET /health` require `x-mando-internal-key`.

- `POST /internal/sessions/:storeId/start`
- `GET /internal/sessions/:storeId`
- `POST /internal/sessions/:storeId/disconnect`
- `POST /internal/sessions/:storeId/test-message` with JSON `{ "phone": "...", "message": "..." }`

Store IDs must be UUIDs. Session credentials are stored under `DATA_DIR/auth/<storeId>`; attach a persistent Railway volume at `/data`.

## Important

This uses an unofficial WhatsApp Web client library, not Meta WhatsApp Cloud API. WhatsApp may disconnect or restrict unofficial sessions. Keep merchant sessions separate and obtain each merchant's explicit consent. Automated replies are intentionally not implemented in this service yet; they require a separate server-side message processor and verified store ownership before being enabled.
