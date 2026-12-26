# Tomato Live - Food Delivery Backend

## Architecture
Client -> API Gateway (Express, JWT auth, rate limiting)
       -> Order Service (state machine, idempotency)
       -> Dispatch Engine (async queue, nearest-rider, offer expiry)
       -> Location Service (rider ping, 60s offline sweep)
       -> Realtime Service (SSE live tracking + ETA)
       -> Payment Service (HMAC webhook verification)
       -> Support Service (answers grounded in real order data)

## Core Requirements Covered
- Roles: customer, restaurant, rider, admin with JWT auth
- Order state machine: PLACED -> ACCEPTED -> READY -> ASSIGNED -> PICKED_UP -> DELIVERED
- Invalid transitions rejected with 409
- Idempotency-Key prevents duplicate orders on retries
- Dispatch: nearest online rider, capacity check, 30s offer expiry, cascade to next rider
- Atomic claim prevents double assignment under concurrency
- Rider location ping, offline after 60s without ping
- Live tracking over SSE with rider location and ETA
- Payment webhook HMAC-SHA256 verified, duplicate events ignored
- Support answers grounded in real order status, never invented
- Rate limiting and consistent error format

## Key Decisions
- Dispatch runs in an async queue, never inside the HTTP request.
- SSE chosen over WebSocket for simple, testable live tracking.
- Single-process atomic check-and-set guarantees one rider per order.

## Scaling to Production
- In-memory stores -> PostgreSQL with SELECT ... FOR UPDATE for order claims
- Rider locations -> Redis GEO (GEOADD / GEOSEARCH)
- Dispatch queue -> Redis / SQS workers, horizontally scalable
- SSE -> Redis Pub/Sub fan-out across instances

## Run Locally
npm install
npm start

## Test Hooks
POST /api/eval/actors
GET /api/riders/:id/offers
GET /api/orders/:id/track
POST /api/payments/webhook
POST /api/support/ask
GET /docs
GET /health

## Setup
npm install
npm start
Server runs on http://localhost:3000

## Environment
Copy .env.example to .env
PORT=3000
JWT_SECRET=change_me
WEBHOOK_SECRET=whsec_aiopen_r2_test
OFFER_TTL_MS=30000

## Test Logins
No fixed passwords. Create test actors and get JWT tokens:
POST /api/eval/actors
Body: {"role":"customer","name":"Test Customer"}
Roles: customer, restaurant, rider, admin
Use returned token as: Authorization: Bearer <token>

## Feature Status
- Auth and roles: Done
- Order state machine: Done
- Idempotency: Done
- Dispatch with offer expiry: Done
- Rider location and offline sweep: Done
- SSE live tracking and ETA: Done
- Payment webhook: Done
- Support API: Done
- Rate limiting: Done

## AI Usage Log
- Used AI to plan architecture and generate initial Express boilerplate.
- Used AI to debug npm/PowerShell setup and Render deployment.
- All endpoints manually tested via /health and /docs before submission.
