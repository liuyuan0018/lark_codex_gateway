import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { loadGatewayConfig, gatewayEnvironment } from "../config.mjs";

// Each function becomes a fake CLI entry point under a temporary cwd. Neither
// the real CLI, its credentials nor the user's Codex sessions are used.
function im() {
  if (process.argv.includes("+messages-reply")) throw new Error("Unexpected standalone reply");
  console.log(JSON.stringify({data:{reaction_id:"re",message_id:"om_done",
    messages:[{message_id:"om_abc",chat_id:"oc_card",content:"请看列表",sender:{id:"ou_alice",name:"小王"}}]}}));
}
function api() {
  const fs = require("node:fs");
  const data = process.argv[process.argv.indexOf("--data") + 1];
  const body = JSON.parse(data === "-" ? fs.readFileSync(0,"utf8") : data);
  if (body.msg_type === "text") {
    throw new Error("Unexpected standalone thread reply");
  }
  fs.appendFileSync("cards", JSON.stringify({method:process.argv[2], path:process.argv[3], target:body.receive_id,
    inThread:body.reply_in_thread, card:JSON.parse(body.content)})+"\n");
  console.log(JSON.stringify({data:{message_id:"om_bound"}}));
}
async function event() {
  const fs = require("node:fs");
  // A real subscription outlives the last click. Only the gateway should close it.
  process.stdin.resume();
  fs.appendFileSync("subscriptions", "start\n");
  console.error("Connected. Waiting for events");
  while (process.env.FIXTURE_WAIT_FOR_WORKER && !fs.existsSync("master/relay-state.json")) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const emit = x => console.log(JSON.stringify(x));
  emit({header:{event_type:"im.message.receive_v1",event_id:"e1"},event:{
    sender:{sender_id:{open_id:"ou_alice"},sender_type:"user",name:"小王"},
    message:{chat_id:"oc_card",chat_type:process.env.FIXTURE_CHAT_TYPE,message_type:"text",message_id:"om_abc",
      mentions:process.env.FIXTURE_CHAT_TYPE==="group" ? [{id:{open_id:"ou_testbot"}}] : [],
      content:JSON.stringify({text:"请看列表"})}
  }});
  let step = 0;
  const poll = setInterval(()=>{
    if (!fs.existsSync("state.json") || !fs.existsSync("cards")) return;
    const state = JSON.parse(fs.readFileSync("state.json","utf8"));
    if (!state.sessionCards?.om_bound) return;
    const rows = fs.readFileSync("cards","utf8").trim().split("\n");
    const card = JSON.parse(rows.at(-1)).card;
    const flatten = node => [node, ...(node.elements ?? node.columns ?? []).flatMap(flatten)];
    const buttons = card.body.elements.filter(x=>x.tag==="form").flatMap(flatten).filter(i=>i.tag==="button");
    const answer = buttons.find(b=>b.name.startsWith("ask_"));
    const reply = buttons.find(b=>b.name.startsWith("reply_")) ||
      flatten(card.body).find(node=>node.tag==="input" && node.behaviors?.[0].value.reply);
    const send = (name,text)=>emit({header:{event_type:"card.action.trigger",event_id:"callback"+step},
      event:{host:"im_message",operator:{open_id:step===3 && process.env.FIXTURE_CHAT_TYPE==="group" ? "ou_other" : "ou_alice"},context:{open_message_id:"om_bound",open_chat_id:"oc_card"},
      action:text && reply.tag==="input" ? {tag:"input",value:reply.behaviors[0].value,input_value:text}
        : {tag:"button",name,form_value:{reply_text:text}}}});
    if(step===0 && answer){step++;send(answer.name,"");}
    else if(step===1 && !answer && state.sessionCards.om_bound.status==="running"){step++;send(reply.name,"也看详情");}
    else if(step===2 && state.sessionCards.om_bound.status==="completed"){step++;send(reply.name,"继续");clearInterval(poll);}
  },25);
}
function codex() {
  const fs = require("node:fs");
  const send=x=>console.log(JSON.stringify(x));
  const threadId=process.env.FIXTURE_THREAD, turnId=fs.existsSync("ran") ? "t2" : "t1";
  const finish=()=>send({method:"turn/completed",params:{threadId,turn:{id:turnId,status:"completed",
    items:[{type:"agentMessage",phase:"final_answer",text:"已处理 "+turnId}]}}});
  require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const {id,method}=JSON.parse(line);
    if(method==="initialized")return;
    fs.appendFileSync("trace",line+"\n");
    if(method==="turn/start"){
      fs.writeFileSync("ran","1");
      send({id,result:{turn:{id:turnId}}});
      if(turnId==="t2")return finish();
      send({id:100,method:"item/tool/requestUserInput",params:{threadId,turnId,itemId:"i1",isBlocking:true,
        questions:[{id:"part",question:"先看什么？",options:[{label:"列表",description:""}]}]}});
    } else if(method==="turn/steer"){send({id,result:{turnId}});finish();}
    else if(method)send({id,result:{thread:{id:threadId}}});
  });
}

for (const chatType of ["p2p", "group"]) {
  test("gateway keeps one named card across input, steer and idle reply in " + chatType, async t => {
    await exerciseSession(t, chatType);
  });
}

if (process.env.npm_lifecycle_event === "test:relay" || process.env.TEST_GATEWAY_RELAY === "1") {
  test("one master subscription feeds the worker's question, steer and idle resume", async t => {
    await exerciseSession(t, "group", true);
  });
}

test("a fixed group can reply in the chat without creating a subtopic", async t => {
  await exerciseSession(t, "group", false, false);
});

test("compact group card stays in its thread across steering and idle replies", async t => {
  await exerciseSession(t, "group", false, true, true);
});

async function exerciseSession(t, chatType, relay = false, replyInThread = undefined, compact = false) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "session-card-e2e-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const threadId = "01234567-1234-1234-1234-123456789abc";
  const configPath = path.join(dir, "config.json");
  const raw = { codexWorkdir: dir, stateDir: dir, dashboardPort: port,
    codexCliCommand: process.execPath, codexModel: "test-model", codexReasoningEffort: "medium",
    chatRoutes: [{ chatId: "oc_card", threadId, replyInThread }], acceptGroupMessages: true,
    allowedSenderIds: chatType === "group" ? ["ou_other"] : ["ou_alice"],
    groupCardAdmin: { openId:"ou_other", name:"小李" },
    chatMentionSenderIds: { oc_card: ["ou_alice"] },
    compactCardChatIds: compact ? ["oc_card"] : [],
    progressCardsForAllGroups: false, progressCardChatIds: ["oc_card"],
    sessionCardsEnabled:true, codexTimeoutMs: 6000 };
  await writeFile(configPath, JSON.stringify(raw));
  const {config, fingerprint} = await loadGatewayConfig(dir, configPath);
  const environment = gatewayEnvironment(config, fingerprint, configPath);
  assert.equal(environment.LARK_SESSION_CARDS_ENABLED, "1");
  for (const [command, fn] of Object.entries({im,api,event,"app-server":codex})) {
    await writeFile(path.join(dir,command),"("+fn.toString()+")()");
  }
  const entry = fileURLToPath(new URL("./gateway.mjs", import.meta.url));
  const env = { ...environment, CODEX_HOME:dir, LARK_CLI_COMMAND:process.execPath,
    FIXTURE_CHAT_TYPE: chatType,
    LARK_BOT_NAME:"fixture", LARK_BOT_OPEN_ID:"ou_testbot", FIXTURE_THREAD:threadId,
    GATEWAY_MAX_EVENTS:"4", GATEWAY_RUN_TIMEOUT_MS:"10500" };
  for (const k of ["SystemRoot","PATH","TEMP","TMP","ComSpec","HOME","USERPROFILE"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  let master;
  if (relay) {
    const allocate = async () => {
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      const value = server.address().port;
      await new Promise(resolve => server.close(resolve));
      return value;
    };
    const relayPort = await allocate();
    const token = "fixture".repeat(6);
    const masterFile = path.join(dir, "master.json");
    const workerFile = path.join(dir, "worker.json");
    await writeFile(masterFile, JSON.stringify({mode:"master", port:relayPort, workers:[
      {id:"test",token,cardsIn:["oc_card"],allowRoutesIn:["oc_card"]},
    ]}));
    await writeFile(workerFile, JSON.stringify({mode:"worker",id:"test",token,registerChatRoutes:true,
      url:"ws://127.0.0.1:" + relayPort + "/v1/events"}));
    master = promisify(execFile)(process.execPath,[entry], {cwd:dir,windowsHide:true,timeout:20000,
      env:{...env,FIXTURE_WAIT_FOR_WORKER:"1",GATEWAY_RELAY_FILE:masterFile,GATEWAY_DASHBOARD_PORT:String(await allocate()),
        GATEWAY_STATE_DIR:path.join(dir,"master"),GATEWAY_MAX_EVENTS:"0",GATEWAY_RUN_TIMEOUT_MS:"7000"}});
    env.GATEWAY_RELAY_FILE = workerFile;
    env.LARK_RECONNECT_DELAY_MS = "300";
  }
  const [{stdout,stderr}, upstream] = await Promise.all([promisify(execFile)(process.execPath,[entry],
    { cwd:dir,env,timeout:20000,windowsHide:true }), master]);
  if (relay) assert.doesNotMatch(upstream.stderr, /分发失败|处理飞书请求失败/);
  const lines = async file => (await readFile(path.join(dir,file),"utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(!stderr.includes("失败"),stderr);
  assert.equal(await readFile(path.join(dir,"subscriptions"),"utf8"), "start\n");
  const cards = await lines("cards");
  const calls = await lines("trace");
  assert.equal(cards.filter(c => c.method === "POST").length, 1);
  assert.ok(cards.some(c => JSON.stringify(c).includes("等你回答")));
  assert.ok(cards.some(c => c.method === "PATCH" && JSON.stringify(c).includes("已处理 t1")));
  assert.deepEqual(calls.filter(c=>c.method==="thread/resume").map(c=>c.params.threadId),
    [threadId,threadId], stdout + stderr);
  assert.deepEqual(calls.find(c=>c.id===100).result.answers.part.answers, ["列表"]);
  assert.equal(calls.find(c=>c.method==="turn/steer").params.expectedTurnId, "t1");
  const saved = JSON.parse(await readFile(path.join(dir,"state.json"),"utf8")).sessionCards.om_bound;
  assert.equal(saved.status, "completed");
  if (compact) {
    assert.match(JSON.stringify(cards.at(-1).card), /"More"/i);
    assert.doesNotMatch(JSON.stringify(cards.at(-1).card), /本轮已完成/);
  }
  assert.equal(saved.route.sender_type, "user");
  if (chatType === "group") {
    assert.equal(saved.route.group_thread_key, replyInThread === false ? undefined : "om_abc");
    assert.equal(cards.find(c => c.method === "POST").inThread, replyInThread === false ? undefined : true);
    assert.equal(Boolean(saved.route.chat_wide_card), replyInThread === false);
    if (replyInThread === false) {
      const sent = cards.find(c => c.method === "POST");
      assert.equal(sent.path, "/open-apis/im/v1/messages");
      assert.equal(sent.target, "oc_card");
      assert.ok(cards.every(c => !c.path.endsWith("/reply")));
    }
  }
  const lastTurn = calls.filter(c => c.method === "turn/start").at(-1);
  assert.match(JSON.stringify(lastTurn), chatType === "group" ? /ou_other.*小李.*oc_card/ : /ou_alice.*小王.*oc_card/);
  assert.equal(saved.route.sender_id, "ou_alice");
  assert.deepEqual(saved.messages.map(({author,text})=>[author,text]), [
    ["小王","请看列表"],["Codex","先看什么？"],["小王","列表"],["小王","也看详情"],
    ["Codex","已处理 t1"],[chatType === "group" ? "小李" : "小王","继续"],["Codex","已处理 t2"],
  ]);
}
