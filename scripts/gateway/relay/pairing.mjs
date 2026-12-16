import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer } from "ws";

export const digest = token => createHash("sha256").update(token).digest();

// Both operators see a value derived independently from this exact TLS connection.
export function pairingCode(socket) {
  return socket.exportKeyingMaterial(4, "EXPORTER-lark-codex-pair-v1").toString("hex").toUpperCase();
}

export function pairingTLS(dir) {
  const file = join(dir, "relay-identity.json");
  if (!existsSync(file)) {
    const gitSSL = join(process.env.ProgramFiles || "C:/Program Files", "Git/usr/bin/openssl.exe");
    const cmd = process.platform === "win32" && existsSync(gitSSL) ? gitSSL : "openssl";
    const pem = execFileSync(cmd, ["req","-x509","-newkey","rsa:3072","-nodes","-days","730",
      "-subj","/CN=Feishu Relay","-keyout","-","-out","-"],
      {encoding:"utf8", windowsHide:true, stdio:["ignore","pipe","ignore"]});
    const key = pem.match(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/)?.[0];
    const cert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
    if (!key || !cert) throw Error("Unable to generate pairing identity");
    writeFileSync(file, JSON.stringify({key,cert}), {mode:0o600,flag:"wx"});
  }
  return JSON.parse(readFileSync(file,"utf8"));
}

export function pairingService(dir, {add, remove, connected}) {
  const file = join(dir, "relay-paired.json");
  let saved = existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : [];
  for (const record of saved) add(record);
  const pending = new Map();
  const server = new WebSocketServer({noServer:true, maxPayload:32768, perMessageDeflate:false});
  function save(records) {
    const temp = file + "." + process.pid + ".tmp";
    writeFileSync(temp, JSON.stringify(records), {mode:0o600, flush:true});
    renameSync(temp,file);
    saved = records;
  }
  function upgrade(req, socket, head) {
    if (!socket.encrypted || req.headers.origin || server.clients.size >= 12) return socket.destroy();
    server.handleUpgrade(req, socket, head, ws => {
      const id = "paired-" + randomBytes(12).toString("hex");
      const info = {id, ip:socket.remoteAddress, code:pairingCode(socket), expires:Date.now()+120000};
      pending.set(id,{ws,info});
      const timer = setTimeout(() => { pending.delete(id); ws.close(1008,"expired"); },120000);
      ws.on("close", () => { clearTimeout(timer); pending.delete(id); });
      ws.on("error", () => ws.terminate());
      ws.on("message", bytes => {
        try {
          const {cardsIn,allowRoutesIn} = JSON.parse(bytes);
          if (info.cardsIn || ![cardsIn,allowRoutesIn].every(list => Array.isArray(list) && list.length <= 256 &&
              list.every(c => typeof c === "string" && /^oc_[\w-]{1,128}$/.test(c)))) throw Error();
          Object.assign(info,{cardsIn,allowRoutesIn});
        } catch { pending.delete(id); ws.close(1008,"invalid"); }
      });
      ws.send(JSON.stringify({type:"hello",version:1,capabilities:["cards","chats","threads","commands"]}));
    });
  }
  function decide({action,id}) {
    if (action === "revoke") {
      if (!saved.some(r => r.id === id)) return false;
      save(saved.filter(r => r.id !== id));
      remove(id);
      return true;
    }
    const request = pending.get(id);
    if (!request || request.info.expires <= Date.now() || request.ws.readyState !== 1) return false;
    const {ws,info} = request;
    if (action === "reject") {
      pending.delete(id);
      ws.close(1008,"rejected");
      return true;
    }
    if (action !== "approve" || !info.cardsIn) return false;
    const token = randomBytes(32).toString("hex");
    const record = {id,ip:info.ip,created:Date.now(),cardsIn:info.cardsIn,allowRoutesIn:info.allowRoutesIn,
      hash:digest(token).toString("hex")};
    save([...saved,record]);
    add(record);
    pending.delete(id);
    ws.send(JSON.stringify({type:"approved",id,token}));
    ws.close();
    return true;
  }
  return {
    upgrade,decide,
    list: () => ({
      pending:[...pending.values()].map(r => r.info),
      paired:saved.map(({hash,...r}) => ({...r,online:connected(r.id)})),
    }),
    close() {
      for (const ws of server.clients) ws.terminate();
      server.close();
    },
  };
}
