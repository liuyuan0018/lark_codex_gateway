import { readFileSync } from "node:fs";
import { WebSocket } from "ws";

// One connection per worker. The caller owns reconnect/backoff and business deduplication.
export function connectWorker({url, id, token, ca}, {cards, receive, status}) {
  const address = new URL(url);
  if (address.pathname !== "/v1/events" || address.username || address.password ||
      !(address.protocol === "wss:" || (address.protocol === "ws:" && ["127.0.0.1","[::1]"].includes(address.hostname))) ||
      !/^[\w-]{1,64}$/.test(id || "") || !/^[\w-]{32,128}$/.test(token || "")) {
    throw Error("Invalid worker identity or relay endpoint");
  }
  const socket = new WebSocket(address, {
    headers: {"X-Worker-Id":id, Authorization:"Bearer " + token},
    ...(ca ? {ca:readFileSync(ca)} : {}), rejectUnauthorized:true,
    handshakeTimeout:10000, maxPayload:1024 * 1024, perMessageDeflate:false,
  });
  let lastPing = Date.now(), lastCards = null;
  function register() {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      const frame = JSON.stringify({type:"register", cards:cards()});
      if (frame === lastCards) return;
      socket.send(frame);
      lastCards = frame;
    } catch { socket.terminate(); }
  }
  socket.on("open", register);
  socket.on("ping", () => { lastPing = Date.now(); });
  const timer = setInterval(() => {
    if (Date.now() - lastPing > 45000) socket.terminate();
  }, 5000);
  socket.on("error", () => socket.terminate());
  socket.on("message", async bytes => {
    try {
      const frame = JSON.parse(bytes);
      if (frame.type === "status") return status(frame.online === true);
      if (frame.type !== "event") throw Error("Unknown relay frame");
      await receive(frame.raw, frame.key);
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type:"ack", key:frame.key}));
    } catch { socket.terminate(); }
  });
  const done = new Promise(resolve => socket.once("close", () => {
    clearInterval(timer);
    status(false);
    resolve();
  }));
  return { register, done, close: () => socket.terminate() };
}
