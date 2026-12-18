import { createServer as http } from "node:http";
import { createServer as https } from "node:https";
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer } from "ws";
import { digest, pairingService, pairingTLS } from "./pairing.mjs";

const CARD = "card.action.trigger";
const MESSAGE = "im.message.receive_v1";
const maxAge = 24 * 3600_000;
const maxFrame = 1024 * 1024;
const check = (ok, why) => { if (!ok) throw Error(why); };
const id = (v, prefix) => typeof v === "string" && v.startsWith(prefix) && /^[\w-]{4,256}$/.test(v);

function routeKeys(spec) {
  const keys = new Set();
  for (const field of ["chats","threads","commands"]) {
    check(spec[field] === undefined || Array.isArray(spec[field]), "Expected route list");
  }
  for (const chat of spec.chats ?? []) {
    check(id(chat, "oc_"), "Invalid chat route");
    keys.add(chat);
  }
  for (const {chatId, threadId} of spec.threads ?? []) {
    check(id(chatId, "oc_") && (id(threadId, "omt_") || id(threadId, "om_")), "Invalid topic route");
    keys.add(chatId + ":" + threadId);
  }
  for (const {chatId, command} of spec.commands ?? []) {
    check(id(chatId, "oc_") && typeof command === "string" && /^\/[\w-]{1,48}$/.test(command), "Invalid command route");
    keys.add(chatId + ":" + command);
  }
  return [...keys];
}

function scope(value) {
  if (value === "*") return () => true;
  check(Array.isArray(value) && value.every(c => id(c, "oc_")), "Invalid worker scope");
  const chats = new Set(value);
  return chat => chats.has(chat);
}

function rules(workers) {
  const peers = new Map(), routes = new Map(), keys = new Set();
  function assign(route, name) {
    check(!routes.has(route), "Duplicate relay route");
    routes.set(route, name);
  }
  for (const w of workers) {
    check(typeof w.id === "string" && /^[\w-]{1,64}$/.test(w.id) && !peers.has(w.id), "Invalid worker ID");
    check(typeof w.token === "string" && /^[\w-]{32,128}$/.test(w.token) && !keys.has(w.token), "Invalid or reused worker token");
    keys.add(w.token);
    for (const route of routeKeys(w)) assign(route, w.id);
    peers.set(w.id, { allowsCard:scope(w.cardsIn ?? []), allowsRoute:scope(w.allowRoutesIn ?? []),
      key: digest(w.token) });
  }
  return { peers, routes };
}

function messageOwner(routes, raw) {
  const m = raw.event?.message ?? raw.event ?? raw;
  const chat = m.chat_id;
  if (!id(chat, "oc_")) return;
  const topic = routes.get(chat + ":" + m.thread_id) || routes.get(chat + ":" + m.root_id);
  if (topic) return topic;
  let body = m.content;
  try { body = JSON.parse(body).text; } catch {}
  const command = typeof body === "string" && body.trim().match(/^(?:@_user_\d+\s+)*(\/[\w-]+)(?:\s|$)/)?.[1];
  return routes.get(chat + ":" + command) || routes.get(chat);
}

// Only forward the card action. In particular, omit Feishu's update token and original card.
function project(raw) {
  const {context, operator, action, host} = raw.event;
  const {event_type, event_id, create_time} = raw.header;
  return { header: {event_type, event_id, create_time}, event: {
    context: {open_chat_id: context.open_chat_id, open_message_id: context.open_message_id},
    operator: {open_id: operator?.open_id}, host,
    action: {name: action?.name, tag: action?.tag, value: action?.value, form_value: action?.form_value,
      input_value: action?.input_value},
  }};
}

export async function startMaster(options, stateDir, ownsLocal = () => false, warn = console.warn) {
  const pairingEnabled = options.pairing === true;
  const {host = pairingEnabled ? "0.0.0.0" : "127.0.0.1", port = 47932, tls, workers = []} = options;
  check(Number.isInteger(port) && port >= 0 && port <= 65535, "Invalid relay port");
  check(host === "127.0.0.1" || host === "::1" || tls || pairingEnabled, "Remote workers require TLS");
  const {peers, routes:fixed} = rules(workers);
  const cardChat = chat => id(chat,"oc_") && [...peers.values()].some(peer => peer.allowsCard(chat));
  mkdirSync(stateDir, {recursive: true, mode: 0o700});
  const file = join(stateDir, "relay-state.json");
  let data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {cards: {}, pending: [], seen: []};
  const pairing = pairingEnabled ? pairingService(stateDir, {
    connected: name => Boolean(live.get(name)?.registered),
    add(record) {
      check(!peers.has(record.id), "Duplicate paired identity");
      peers.set(record.id, {allowsCard:scope(record.cardsIn), allowsRoute:scope(record.allowRoutesIn),
        key:Buffer.from(record.hash, "hex")});
    },
    remove(name) {
      const cards = Object.fromEntries(Object.entries(data.cards).filter(([,v]) => v.worker !== name));
      peers.delete(name);
      live.get(name)?.terminate();
      for (const [route, worker] of routes) if (worker === name) routes.delete(route);
      commit({...data, cards, claims:data.claims.filter(([,w]) => w !== name),
        pending:data.pending.filter(e => e.worker !== name)});
    },
  }) : null;
  // Keep offline owners across restarts, subject to the current master's grants.
  const routes = new Map(fixed);
  // Finish cleanup if the process exited between saving a revocation and clearing its bindings.
  if (pairingEnabled) {
    const revoked = name => /^paired-[a-f0-9]{24}$/.test(name) && !peers.has(name);
    data.cards = Object.fromEntries(Object.entries(data.cards).filter(([,v]) => !revoked(v.worker)));
    data.pending = data.pending.filter(event => !revoked(event.worker));
  }
  data.claims = (data.claims || []).filter(([route, name]) =>
    !fixed.has(route) && peers.get(name)?.allowsRoute(route.split(":")[0]));
  for (const [route, name] of data.claims) routes.set(route, name);
  const live = new Map();
  let online = false;
  function commit(next) {
    const tmp = file + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify(next), {mode: 0o600, flush: true});
    renameSync(tmp, file);
    data = next;
  }
  function owner(raw) {
    const type = raw.header?.event_type ?? raw.type ?? raw.event_type;
    if (type === MESSAGE) return messageOwner(routes, raw);
    if (type !== CARD) return;
    const context = raw.event?.context;
    const mid = context?.open_message_id;
    if (!id(mid, "om_") || ownsLocal(mid)) return;
    const binding = data.cards[mid];
    if (binding && binding.chat === context.open_chat_id) return binding.worker;
  }
  function authorized(job) {
    if (!peers.has(job.worker) || job.expires <= Date.now()) return false;
    if (job.card) return peers.get(job.worker).allowsCard(job.raw.event.context.open_chat_id) &&
      owner(job.raw) === job.worker;
    return owner(job.raw) === job.worker;
  }
  function drain(name) {
    const socket = live.get(name);
    if (!socket?.registered || !online || socket.readyState !== 1) return;
    for (const job of data.pending) {
      if (job.worker !== name || socket.sent.has(job.key) || !authorized(job)) continue;
      if (socket.sent.size >= 64 || socket.bufferedAmount > maxFrame) break;
      socket.sent.add(job.key);
      socket.send(JSON.stringify({type:"event", key:job.key, raw:job.raw}));
    }
  }
  function route(raw) {
    const worker = owner(raw);
    const card = raw.header?.event_type === CARD;
    // The first click may beat the send receipt and worker registration.
    const ctx = raw.event?.context;
    if (!worker && !(card && cardChat(ctx?.open_chat_id) && id(ctx?.open_message_id, "om_") &&
        !data.cards[ctx.open_message_id] && !ownsLocal(ctx.open_message_id))) return false;
    const eventId = raw.header?.event_id || raw.event_id || raw.event?.message?.message_id;
    check(typeof eventId === "string" && eventId.length <= 256, "Missing relay event ID");
    const key = JSON.stringify([card ? CARD : MESSAGE, eventId]);
    if (data.seen.includes(key) || data.pending.some(job => job.key === key)) return true;
    const job = {worker, key, card, expires: Date.now() + (worker ? maxAge : 60000), raw:card ? project(raw) : raw};
    if (worker) check(authorized(job), "Inactive relay route");
    check(Buffer.byteLength(JSON.stringify(job)) < 65536, "Event too large");
    check(data.pending.length < 2000, "Offline queue full");
    commit({...data, pending: [...data.pending, job]});
    if (worker) drain(worker);
    return true;
  }
  const reject = (_, res) => res.writeHead(404).end();
  const identity = tls ? {cert: readFileSync(tls.cert), key: readFileSync(tls.key)}
    : pairingEnabled ? pairingTLS(stateDir) : null;
  const server = identity ? https(identity, reject) : http(reject);
  const wss = new WebSocketServer({noServer:true, maxPayload:maxFrame, perMessageDeflate:false});
  server.on("upgrade", (req, sock, head) => {
    if (pairing && req.url === "/v1/pair") return pairing.upgrade(req, sock, head);
    const name = req.headers["x-worker-id"];
    const peer = peers.get(name);
    const supplied = digest((req.headers.authorization || "").replace(/^Bearer /, ""));
    if (!peer || req.url !== "/v1/events" || req.headers.origin || !req.headers.authorization?.startsWith("Bearer ") ||
        peer.key.length !== supplied.length ||
        !timingSafeEqual(peer.key, supplied) || live.has(name)) return sock.destroy();
    wss.handleUpgrade(req, sock, head, ws => {
      live.set(name, ws);
      ws.sent = new Set();
      ws.alive = true;
      const registration = setTimeout(() => { if (!ws.registered) ws.terminate(); }, 10000);
      ws.on("pong", () => { ws.alive = true; });
      ws.on("error", () => ws.terminate());
      ws.on("close", () => { clearTimeout(registration); live.delete(name); });
      ws.on("message", bytes => {
        try {
          check(peers.get(name) === peer, "Revoked worker");
          const frame = JSON.parse(bytes);
          if (frame.type === "register") {
            check(Array.isArray(frame.cards) && frame.cards.length <= 5000, "Invalid card registration");
            let claims = data.claims;
            if (frame.routes !== undefined) {
              check(frame.routes && typeof frame.routes === "object" && !Array.isArray(frame.routes) &&
                Object.keys(frame.routes).every(k => ["chats","threads","commands"].includes(k)), "Invalid route spec");
              claims = claims.filter(([, worker]) => worker !== name);
              const requested = routeKeys(frame.routes);
              check(requested.length <= 5000, "Too many routes");
              for (const key of requested) {
                check(peer.allowsRoute(key.split(":")[0]), "Route out of scope");
                check(!routes.has(key) || routes.get(key) === name, "Route already owned");
                if (!fixed.has(key)) claims.push([key, name]);
              }
            }
            const cards = {...data.cards};
            for (const {chatId, messageId} of frame.cards) {
              check(id(chatId, "oc_") && peer.allowsCard(chatId) && id(messageId, "om_") && !ownsLocal(messageId), "Card out of scope");
              const old = cards[messageId];
              check(!old || (old.worker === name && old.chat === chatId), "Card already bound");
              cards[messageId] = {worker:name, chat:chatId};
            }
            if (claims !== data.claims || Object.keys(cards).length !== Object.keys(data.cards).length) {
              const pending = data.pending.map(job => {
                if (job.worker || !job.card || job.expires <= Date.now()) return job;
                const ctx = job.raw.event.context;
                const binding = cards[ctx.open_message_id];
                return binding?.worker === name && binding.chat === ctx.open_chat_id
                  ? {...job, worker:name, expires:Date.now()+maxAge} : job;
              });
              commit({...data,cards,pending,claims});
              routes.clear();
              for (const [key, value] of fixed) routes.set(key, value);
              for (const [key, value] of claims) routes.set(key, value);
            }
            ws.registered = true;
            ws.send(JSON.stringify({type:"status", online, routesAccepted:true}));
          } else if (frame.type === "ack" && ws.sent.has(frame.key)) {
            commit({...data, pending:data.pending.filter(e => e.key !== frame.key),
              seen:[...data.seen.slice(-4095), frame.key]});
            ws.sent.delete(frame.key);
          } else throw Error("Unexpected frame");
          drain(name);
        } catch {
          warn("Relay registration or acknowledgment failed");
          ws.close(1008, "Invalid registration or acknowledgment");
        }
      });
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const heartbeat = setInterval(() => {
    const pending = data.pending.filter(job => job.expires > Date.now());
    if (pending.length !== data.pending.length) {
      try { commit({...data,pending}); warn("Expired unacknowledged relay events"); }
      catch { warn("Relay queue cleanup failed"); }
    }
    for (const [name, ws] of live) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
      drain(name);
    }
  }, 15000);
  return {
    port:server.address().port, route, pairing,
    status: () => ({online, workers:live.size, pending:data.pending.length, routes:routes.size}),
    connected(value) {
      online = value;
      for (const [name, ws] of live) {
        if (ws.registered) ws.send(JSON.stringify({type:"status",online,routesAccepted:true}));
        drain(name);
      }
    },
    close() {
      clearInterval(heartbeat);
      pairing?.close();
      for (const ws of live.values()) ws.terminate();
      wss.close();
      server.close();
    },
  };
}
