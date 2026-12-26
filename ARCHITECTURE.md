# Architecture - Tomato Live

## Diagram
Customer / Restaurant / Rider / Admin
                |
        Express API (JWT auth, rate limit)
                |
   +------------+-------------+--------------+
   |            |             |              |
Orders      Dispatch      Location       Payments
(state +    (async queue, (ping, 60s     (HMAC webhook,
idempotency) nearest rider, offline)      dedupe)
             30s offer)
                |
        SSE Live Tracking + ETA
                |
        Support (grounded in order data)

## Data Model
- Actor: id, role, name, location {lat,lng}, online, capacity, lastSeen
- Order: id, customerId, restaurantId, items, amount, pickup, dropoff,
  status, paymentStatus, riderId, rejectedBy, etaMinutes, history[]
- Offer: id, orderId, riderId, status, expiresAt, distanceKm
- Idempotency: key -> orderId
- WebhookEvent: eventId (dedupe set)

## Trade-offs
- In-memory store vs PostgreSQL: chose in-memory for zero-config
  deployment and atomic single-process claims. Production: Postgres
  with SELECT ... FOR UPDATE.
- SSE vs WebSocket: SSE is simpler, HTTP-native, easy to test.
  Production: Redis Pub/Sub fan-out for multiple instances.
- Haversine nearest-rider vs Redis GEO: fine for 100 riders.
  Production: Redis GEOSEARCH.
- In-process queue vs SQS/Redis: no external dependency.
  Production: durable queue with worker fleet.
