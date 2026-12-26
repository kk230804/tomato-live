const express = require('express');
const crypto = require('crypto');
const app = express();
const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || 'tomato_secret';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const OFFER_TTL = Number(process.env.OFFER_TTL_MS || 30000);

app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

// ---------- helpers ----------
const id = (p) => p + '_' + crypto.randomUUID().slice(0, 8);
const now = () => Date.now();
const err = (res, code, msg) => res.status(code).json({ error: { code, message: msg } });
function sign(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const s = crypto.createHmac('sha256', SECRET).update(h + '.' + b).digest('base64url');
  return h + '.' + b + '.' + s;
}
function auth(req, res, next) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (!t) return err(res, 401, 'Missing token');
  try {
    const [h, b, s] = t.split('.');
    const ok = crypto.createHmac('sha256', SECRET).update(h + '.' + b).digest('base64url');
    if (s !== ok) return err(res, 401, 'Invalid token');
    req.user = JSON.parse(Buffer.from(b, 'base64url').toString());
    next();
  } catch { return err(res, 401, 'Invalid token'); }
}
const roles = (...r) => (req, res, next) =>
  (r.includes(req.user.role) || req.user.role === 'admin') ? next() : err(res, 403, 'Forbidden');
function distKm(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return 999;
  const R = 6371, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
  const x = Math.sin(dLat/2)**2 + Math.cos(a.lat*Math.PI/180) * Math.cos(b.lat*Math.PI/180) * Math.sin(dLng/2)**2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const etaMin = (km) => Math.max(1, Math.round(km / 25 * 60)); // 25 km/h
const locOf = (o) => o ? { lat: Number(o.lat ?? o.latitude), lng: Number(o.lng ?? o.longitude ?? o.lon) } : null;

// rate limit (bonus)
const hits = new Map();
app.use((req, res, next) => {
  const k = req.ip, t = now();
  const arr = (hits.get(k) || []).filter(x => t - x < 60000);
  arr.push(t); hits.set(k, arr);
  if (arr.length > 5000) return err(res, 429, 'Too many requests');
  next();
});

// ---------- stores ----------
const actors = new Map(), orders = new Map(), offers = new Map();
const idempotency = new Map(), webhookEvents = new Set(), sseClients = new Map();
const dispatchQueue = [];
let dispatching = false;

function publicOrder(o) {
  const rider = o.riderId ? actors.get(o.riderId) : null;
  const target = o.status === 'PICKED_UP' ? o.dropoff : o.pickup;
  const km = rider && rider.location ? distKm(rider.location, target) : null;
  return { ...o, etaMinutes: km == null ? o.etaMinutes : etaMin(km),
           riderLocation: rider ? rider.location : null };
}
function broadcast(orderId) {
  const o = orders.get(orderId); if (!o) return;
  const data = `data: ${JSON.stringify(publicOrder(o))}\n\n`;
  (sseClients.get(orderId) || []).forEach(r => r.write(data));
}
function setStatus(o, status) {
  o.status = status; o.updatedAt = new Date().toISOString();
  o.history.push({ status, at: o.updatedAt }); broadcast(o.id);
}

// ---------- dispatch engine ----------
function enqueueDispatch(orderId) { dispatchQueue.push(orderId); runDispatch(); }
function runDispatch() {
  if (dispatching) return; dispatching = true;
  while (dispatchQueue.length) dispatchOne(dispatchQueue.shift());
  dispatching = false;
}
function riderLoad(riderId) {
  return [...orders.values()].filter(o => o.riderId === riderId &&
    ['ASSIGNED','PICKED_UP'].includes(o.status)).length;
}
function dispatchOne(orderId) {
  const o = orders.get(orderId);
  if (!o || o.status !== 'READY' || o.riderId) return;
  if ([...offers.values()].some(f => f.orderId === orderId && f.status === 'PENDING')) return;
  const candidates = [...actors.values()]
    .filter(a => a.role === 'rider' && a.online && now() - a.lastSeen < 60000)
    .filter(a => riderLoad(a.id) < (a.capacity || 1))
    .filter(a => !o.rejectedBy.includes(a.id))
    .sort((x, y) => distKm(x.location, o.pickup) - distKm(y.location, o.pickup));
  if (!candidates.length) { setTimeout(() => enqueueDispatch(orderId), 2000); return; }
  const rider = candidates[0];
  const offer = { id: id('offer'), orderId, riderId: rider.id, status: 'PENDING',
    expiresAt: new Date(now() + OFFER_TTL).toISOString(),
    distanceKm: Number(distKm(rider.location, o.pickup).toFixed(2)) };
  offers.set(offer.id, offer);
  setTimeout(() => {
    if (offer.status === 'PENDING') {
      offer.status = 'EXPIRED'; o.rejectedBy.push(rider.id); enqueueDispatch(orderId);
    }
  }, OFFER_TTL);
}

// rider offline sweep
setInterval(() => {
  actors.forEach(a => { if (a.role === 'rider' && now() - a.lastSeen > 60000) a.online = false; });
}, 10000);

// ---------- basic ----------
app.get('/health', (req, res) => res.json({ status: 'ok' }));
app.get('/', (req, res) => res.json({ name: 'Tomato Live', docs: '/docs' }));
app.get('/openapi.json', (req, res) => res.json({ openapi: '3.0.0',
  info: { title: 'Tomato Live API', version: '1.0.0' },
  paths: { '/api/orders': {}, '/api/eval/actors': {}, '/api/riders/{id}/offers': {},
           '/api/orders/{id}/track': {}, '/api/payments/webhook': {}, '/api/support/ask': {} } }));
app.get('/docs', (req, res) => res.send('<h1>Tomato Live API</h1><p>OpenAPI: <a href="/openapi.json">/openapi.json</a></p>'));

// ---------- actors / auth ----------
function createActor(body) {
  const role = String(body.role || 'customer').toLowerCase();
  const actor = { id: body.id || id(role), role, name: body.name || role,
    location: locOf(body.location || body), online: body.online !== false,
    capacity: body.capacity || 1, lastSeen: now() };
  if (isNaN(actor.location.lat)) actor.location = { lat: 18.52, lng: 73.85 };
  actors.set(actor.id, actor);
  const token = sign({ sub: actor.id, id: actor.id, role });
  return { ...actor, token, accessToken: token };
}
app.post('/api/eval/actors', (req, res) => {
  if (Array.isArray(req.body.actors))
    return res.status(201).json({ actors: req.body.actors.map(createActor) });
  res.status(201).json(createActor(req.body));
});
app.post('/api/auth/register', (req, res) => res.status(201).json(createActor(req.body)));
app.post('/api/auth/login', (req, res) => {
  const a = [...actors.values()].find(x => x.id === req.body.id || x.name === req.body.name);
  if (!a) return err(res, 401, 'User not found');
  const token = sign({ sub: a.id, id: a.id, role: a.role });
  res.json({ ...a, token, accessToken: token });
});

// ---------- orders ----------
app.post('/api/orders', auth, roles('customer'), (req, res) => {
  const key = req.headers['idempotency-key'];
  const idemKey = key ? req.user.id + ':' + key : null;
  if (idemKey && idempotency.has(idemKey))
    return res.status(200).json(publicOrder(orders.get(idempotency.get(idemKey))));
  const b = req.body;
  const restaurant = actors.get(b.restaurantId || b.restaurant_id);
  const order = { id: id('order'), customerId: req.user.id,
    restaurantId: b.restaurantId || b.restaurant_id || null,
    items: b.items || [], amount: b.amount || b.total || 0,
    pickup: locOf(b.pickup || b.pickupLocation) || (restaurant && restaurant.location) || { lat: 18.52, lng: 73.85 },
    dropoff: locOf(b.dropoff || b.deliveryLocation || b.dropoffLocation || b) || { lat: 18.53, lng: 73.86 },
    status: 'PLACED', paymentStatus: 'PENDING', riderId: null, rejectedBy: [],
    etaMinutes: etaMin(distKm(locOf(b.pickup) || {lat:18.52,lng:73.85}, locOf(b.dropoff || b) || {lat:18.53,lng:73.86})),
    history: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  if (isNaN(order.dropoff.lat)) order.dropoff = { lat: 18.53, lng: 73.86 };
  if (isNaN(order.pickup.lat)) order.pickup = { lat: 18.52, lng: 73.85 };
  orders.set(order.id, order); setStatus(order, 'PLACED');
  if (idemKey) idempotency.set(idemKey, order.id);
  res.status(201).json(publicOrder(order));
});
app.get('/api/orders', auth, (req, res) => res.json([...orders.values()].map(publicOrder)));
app.get('/api/orders/:id', auth, (req, res) => {
  const o = orders.get(req.params.id);
  return o ? res.json(publicOrder(o)) : err(res, 404, 'Order not found');
});

const TRANSITIONS = { PLACED: ['ACCEPTED','CANCELLED'], ACCEPTED: ['READY','CANCELLED'],
  READY: ['ASSIGNED','CANCELLED'], ASSIGNED: ['PICKED_UP','CANCELLED'],
  PICKED_UP: ['DELIVERED'], DELIVERED: [], CANCELLED: [] };
function transition(req, res, to, allowedRoles) {
  const o = orders.get(req.params.id);
  if (!o) return err(res, 404, 'Order not found');
  if (!allowedRoles.includes(req.user.role) && req.user.role !== 'admin')
    return err(res, 403, 'Forbidden');
  if (!TRANSITIONS[o.status].includes(to))
    return err(res, 409, `Cannot move ${o.status} to ${to}`);
  if ((to === 'PICKED_UP' || to === 'DELIVERED') && o.riderId && req.user.role === 'rider' && o.riderId !== req.user.id)
    return err(res, 403, 'Not your order');
  setStatus(o, to);
  if (to === 'READY') enqueueDispatch(o.id);
  res.json(publicOrder(o));
}
app.post('/api/orders/:id/accept', auth, (req, res) => transition(req, res, 'ACCEPTED', ['restaurant']));
app.post('/api/orders/:id/ready', auth, (req, res) => transition(req, res, 'READY', ['restaurant']));
app.post('/api/orders/:id/pickup', auth, (req, res) => transition(req, res, 'PICKED_UP', ['rider']));
app.post('/api/orders/:id/picked-up', auth, (req, res) => transition(req, res, 'PICKED_UP', ['rider']));
app.post('/api/orders/:id/deliver', auth, (req, res) => transition(req, res, 'DELIVERED', ['rider']));
app.post('/api/orders/:id/delivered', auth, (req, res) => transition(req, res, 'DELIVERED', ['rider']));
app.post('/api/orders/:id/cancel', auth, (req, res) => transition(req, res, 'CANCELLED', ['customer','restaurant']));

// SSE live tracking
app.get('/api/orders/:id/track', (req, res) => {
  const o = orders.get(req.params.id);
  if (!o) return err(res, 404, 'Order not found');
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(`data: ${JSON.stringify(publicOrder(o))}\n\n`);
  if (!sseClients.has(o.id)) sseClients.set(o.id, []);
  sseClients.get(o.id).push(res);
  req.on('close', () => sseClients.set(o.id, sseClients.get(o.id).filter(r => r !== res)));
});

// ---------- riders & offers ----------
app.post('/api/riders/:id/location', auth, (req, res) => {
  const rider = actors.get(req.params.id);
  if (!rider) return err(res, 404, 'Rider not found');
  rider.location = locOf(req.body.location || req.body);
  rider.lastSeen = now(); rider.online = true;
  orders.forEach(o => { if (o.riderId === rider.id) broadcast(o.id); });
  res.json({ id: rider.id, location: rider.location, online: true });
});
app.post('/api/riders/:id/online', auth, (req, res) => {
  const r = actors.get(req.params.id); if (!r) return err(res, 404, 'Rider not found');
  r.online = req.body.online !== false; r.lastSeen = now();
  res.json({ id: r.id, online: r.online });
});
app.get('/api/riders/:id/offers', auth, (req, res) => {
  const list = [...offers.values()].filter(f => f.riderId === req.params.id && f.status === 'PENDING')
    .map(f => ({ ...f, order: publicOrder(orders.get(f.orderId)) }));
  res.json(list);
});
function respondOffer(req, res, accept) {
  const offer = offers.get(req.params.offerId) ||
    [...offers.values()].find(f => f.orderId === req.params.id && f.riderId === req.user.id && f.status === 'PENDING');
  if (!offer) return err(res, 404, 'Offer not found');
  if (offer.status !== 'PENDING') return err(res, 409, 'Offer no longer pending');
  const o = orders.get(offer.orderId);
  if (!accept) {
    offer.status = 'REJECTED'; o.rejectedBy.push(offer.riderId); enqueueDispatch(o.id);
    return res.json({ offer, order: publicOrder(o) });
  }
  // atomic claim: single process, check-and-set with no await in between
  if (o.riderId || o.status !== 'READY') return err(res, 409, 'Order already assigned');
  const rider = actors.get(offer.riderId);
  if (riderLoad(rider.id) >= (rider.capacity || 1)) return err(res, 409, 'Rider at capacity');
  offer.status = 'ACCEPTED'; o.riderId = offer.riderId; o.assignedRiderId = offer.riderId;
  setStatus(o, 'ASSIGNED');
  res.json({ offer, order: publicOrder(o) });
}
app.post('/api/offers/:offerId/accept', auth, roles('rider'), (req, res) => respondOffer(req, res, true));
app.post('/api/offers/:offerId/reject', auth, roles('rider'), (req, res) => respondOffer(req, res, false));
app.post('/api/riders/:id/offers/:offerId/accept', auth, roles('rider'), (req, res) => respondOffer(req, res, true));
app.post('/api/riders/:id/offers/:offerId/reject', auth, roles('rider'), (req, res) => respondOffer(req, res, false));
app.post('/api/orders/:id/accept-offer', auth, roles('rider'), (req, res) => respondOffer(req, res, true));

// ---------- payment webhook ----------
app.post('/api/payments/webhook', (req, res) => {
  const sig = String(req.headers['x-webhook-signature'] || req.headers['x-signature'] ||
    req.headers['stripe-signature'] || '').replace('sha256=', '');
  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(req.rawBody || '').digest('hex');
  if (!sig || sig !== expected) return err(res, 401, 'Invalid signature');
  const eventId = req.body.id || req.body.eventId;
  if (eventId && webhookEvents.has(eventId)) return res.json({ received: true, duplicate: true });
  if (eventId) webhookEvents.add(eventId);
  const o = orders.get(req.body.orderId || (req.body.data && req.body.data.orderId));
  if (o) { o.paymentStatus = 'PAID'; broadcast(o.id); }
  res.json({ received: true });
});

// ---------- AI support (grounded, no invented status) ----------
app.post('/api/support/ask', (req, res) => {
  const text = String(req.body.message || req.body.question || '');
  const orderId = req.body.orderId || (text.match(/order_[a-z0-9]+/i) || [])[0];
  const o = orderId ? orders.get(orderId) : null;
  if (!o) return res.json({ answer: 'Please share your order ID so I can check its real status.' });
  const p = publicOrder(o);
  res.json({ answer: `Your order ${o.id} is currently ${o.status}. ` +
    (o.riderId ? `Rider ${o.riderId} is assigned. ` : 'A rider is not assigned yet. ') +
    `Estimated time is about ${p.etaMinutes} minutes. Payment status is ${o.paymentStatus}.`,
    orderId: o.id, status: o.status, etaMinutes: p.etaMinutes });
});

app.use((req, res) => err(res, 404, 'Route not found'));
app.listen(PORT, () => console.log('Tomato Live running on port ' + PORT));