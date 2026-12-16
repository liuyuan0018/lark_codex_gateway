import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { WebSocket } from "ws";
import { pairingCode } from "./pairing.mjs";
import { loadGatewayConfig } from "../../config.mjs";

export function pair(ip, {port=47932, file, cardsIn=[], allowRoutesIn=[], confirm}) {
  if (!isIP(ip)) throw Error("请输入主网关 IP 地址");
  if (existsSync(file)) throw Error("已存在配对文件，请先在主网关撤销旧配对并移走旧文件");
  const address = "wss://" + (isIP(ip) === 6 ? "[" + ip + "]" : ip) + ":" + port;
  mkdirSync(dirname(file), {recursive:true,mode:0o700});
  return new Promise((resolvePair, reject) => {
    // First contact carries no bot or worker credentials. The human checks the TLS
    // exporter against the master's local console before revealing requested scopes.
    const ws = new WebSocket(address+"/v1/pair", {rejectUnauthorized:false, handshakeTimeout:8000,
      maxPayload:4096,perMessageDeflate:false});
    const abort = new AbortController();
    const timer = setTimeout(() => fail("配对超时"), 120000);
    let code, pinnedCert, phase="hello";
    function finish() {
      phase = "closed";
      clearTimeout(timer);
      abort.abort();
      ws.terminate();
    }
    function fail(reason) {
      if (phase === "closed") return;
      finish();
      reject(Error(reason));
    }
    ws.on("upgrade", res => {
      code = pairingCode(res.socket);
      pinnedCert = new X509Certificate(res.socket.getPeerCertificate().raw).toString();
    });
    ws.on("error", () => fail("无法连接主网关，请检查 IP、47932 端口及配对开关"));
    ws.on("close", (_, reason) => fail(reason.toString() === "rejected" ? "主网关已拒绝配对" : "配对连接已关闭"));
    ws.on("message", async bytes => {
      try {
        const frame = JSON.parse(bytes);
        if (phase === "hello" && code && frame.type === "hello" && frame.version === 1) {
          phase = "confirm";
          if (!await confirm(code,abort.signal)) return fail("已取消配对");
          if (phase !== "confirm") return;
          phase = "waiting";
          ws.send(JSON.stringify({cardsIn,allowRoutesIn}));
          return;
        }
        if (phase !== "waiting" || frame.type !== "approved" || !/^paired-[a-f0-9]{24}$/.test(frame.id) ||
            !/^[a-f0-9]{64}$/.test(frame.token)) return fail("配对响应无效");
        const data = {mode:"worker", id:frame.id, url:address+"/v1/events", token:frame.token,
          pinnedCert, cardsIn, registerChatRoutes:allowRoutesIn.length>0};
        writeFileSync(file,JSON.stringify(data)+"\n",{mode:0o600,flag:"wx"});
        finish();
        resolvePair(frame.id);
      } catch { fail("配对未完成，请核对证书和本机配置目录"); }
    });
  });
}

async function main() {
  const [ip,mode,path,chat] = process.argv.slice(2);
  let file, cardsIn, allowRoutesIn=[];
  if (mode === "--board") {
    file = resolve(path);
    cardsIn = [chat];
  } else {
    const root = fileURLToPath(new URL("../../../",import.meta.url));
    const {config} = await loadGatewayConfig(root);
    if (config.relayFile || process.env.GATEWAY_RELAY_FILE || config.pollUserMessages) {
      throw Error("请先移除旧 relayFile 并关闭 pollUserMessages");
    }
    file = join(config.stateDir,"relay-worker.json");
    allowRoutesIn = [...new Set([...config.chatRoutes,...config.topicChatRoutes].map(r=>r.chatId))];
    cardsIn = [...new Set([...allowRoutesIn,...config.progressCardChatIds,...config.allowedChatIds])];
    if (!cardsIn.length) throw Error("本机网关没有可登记的聊天，请检查已有聊天配置");
  }
  const id = await pair(ip,{file,cardsIn,allowRoutesIn,async confirm(code,signal) {
    const reader = createInterface({input:process.stdin,output:process.stdout});
    try {
      const answer = await reader.question("配对码 " + code + "。与主网关观察台一致时按回车，其他输入取消。",{signal});
      if (answer !== "") return false;
      console.log("等待主网关管理员批准…");
      return true;
    } finally { reader.close(); }
  }});
  console.log("配对成功，已保存独立凭证。子网关 " + id);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error=>{ console.error(error.message); process.exitCode=1; });
}
