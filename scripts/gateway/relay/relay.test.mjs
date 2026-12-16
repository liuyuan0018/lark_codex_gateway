import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {startMaster} from "./master.mjs";
import {connectWorker} from "./worker.mjs";

const worker = {id:"one", token:"a".repeat(40), cardsIn:["oc_shared"], chats:["oc_one"],
  allowRoutesIn:["oc_new","oc_shared"]};
const other = {id:"two", token:"b".repeat(40), cardsIn:["oc_shared"], allowRoutesIn:"*",
  threads:[{chatId:"oc_one",threadId:"omt_two"}],commands:[{chatId:"oc_one",command:"/two"}]};
const binding = {chatId:"oc_shared",messageId:"om_card"};
const card = (event_id, open_message_id = "om_card", open_chat_id = "oc_shared") => ({
  header:{event_type:"card.action.trigger",event_id},
  event:{context:{open_message_id,open_chat_id}, operator:{open_id:"ou_a"},
    token:"do-not-forward",action:{tag:"button", name:"reply_x", form_value:{reply_text:"hello"}}},
});
const message = (event_id, chat_id, text, thread_id) => ({
  header:{event_type:"im.message.receive_v1",event_id},
  event:{message:{chat_id,thread_id,content:JSON.stringify({text})}},
});
async function until(fn) {
  for (let i=0; i<200 && !fn(); i++) await wait(10);
  assert.ok(fn());
}
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"gateway-relay-"));
  const clients = [];
  let master;
  t.after(() => {
    for (const c of clients) c.close();
    master?.close();
    rmSync(dir,{recursive:true,force:true});
  });
  async function start() {
    master?.close();
    master = await startMaster({port:0,workers:[worker,other]},dir, id => id==="om_local", () => {});
    master.connected(true);
    return master;
  }
  function connect(settings, cards, receive, status = () => {}) {
    const client = connectWorker({...settings,url:"ws://127.0.0.1:"+master.port+"/v1/events"},
      {cards:() => cards, receive, status});
    clients.push(client);
    return client;
  }
  return {start,connect};
}

test("one owner per event, scoped cards, topic > command > chat, remaining events stay local", async t => {
  const f = await fixture(t);
  const m = await f.start();
  const a=[], b=[], states=[];
  const bindings=[];
  const client=f.connect(worker, bindings, raw=>a.push(raw), value=>states.push(value));
  f.connect(other, [{...binding,messageId:"om_two"}], raw=>b.push(raw));
  await until(()=>states[0]);
  assert.equal(m.route(card("a")),true);
  assert.equal(m.status().pending,1);
  bindings.push(binding);
  client.register();
  await until(()=>states.length===2);
  assert.equal(m.route(card("local","om_local")),false);
  assert.equal(m.route(card("wrong","om_card","oc_else")),false);
  assert.equal(m.route(message("local","oc_else","hello")),false);
  assert.equal(m.route(card("a")),true);
  assert.equal(m.route(card("a")),true);
  assert.equal(m.route(card("b","om_two")),true);
  assert.equal(m.route(message("c","oc_one","hello")),true);
  assert.equal(m.route(message("d","oc_one","@_user_1 /two do it")),true);
  assert.equal(m.route(message("e","oc_one","hello","omt_two")),true);
  await until(()=>m.status().pending===0);
  assert.deepEqual(a.map(r=>r.header.event_id),["a","c"]);
  assert.deepEqual(b.map(r=>r.header.event_id),["b","d","e"]);
  assert.ok(!JSON.stringify(a).includes("do-not-forward"));
  m.connected(false);
  await until(()=>states.at(-1)===false);
});

test("worker registers, replaces and releases routes without master changes", {timeout:5000}, async t => {
  const f=await fixture(t);
  const m=await f.start();
  const routes={chats:["oc_new"],threads:[{chatId:"oc_shared",threadId:"omt_bound"}],
    commands:[{chatId:"oc_shared",command:"/test"}]};
  const ids=[], statuses=[];
  const c=f.connect({...worker,routes},[],raw=>ids.push(raw.header.event_id),v=>statuses.push(v));
  await until(()=>statuses[0]);
  assert.equal(m.route(message("a","oc_new","hello")),true);
  assert.equal(m.route(message("b","oc_shared","/test do")),true);
  assert.equal(m.route(message("c","oc_shared","hi","omt_bound")),true);
  assert.equal(m.route(message("local","oc_shared","hi")),false);
  await until(()=>m.status().pending===0);
  assert.deepEqual(ids,["a","b","c"]);
  await f.connect({...other,routes:{chats:["oc_new"]}},[],()=>{}).done;
  await until(()=>m.status().workers===1);
  await f.connect({...other,routes:{chats:["oc_one"]}},[],()=>{}).done;
  routes.chats=[];
  c.register();
  await until(()=>statuses.length===2);
  assert.equal(m.route(message("released","oc_new","hi")),false);
  c.close();
  await c.done;
  const next=await f.start();
  assert.equal(next.route(message("offline","oc_shared","/test")),true);
  await f.connect({...worker,routes:{chats:["oc_forbidden"]}},[],()=>{}).done;
  await until(()=>next.status().workers===0);
  assert.equal(next.route(message("denied","oc_forbidden","hi")),false);
  f.connect({...worker,routes},[],raw=>ids.push(raw.header.event_id));
  await until(()=>next.status().pending===0);
  assert.deepEqual(ids,["a","b","c","offline"]);
});

test("disconnect before ACK, offline enqueue, master restart, replay in order and dedup", async t => {
  const f=await fixture(t);
  const m=await f.start();
  let ready=false, attempts=0;
  const c=f.connect(worker,[binding],()=>{attempts++;throw Error("offline");},v=>{ready=v;});
  await until(()=>ready);
  m.route(card("first"));
  await c.done;
  assert.equal(attempts,1);
  m.route(card("second"));
  const next=await f.start();
  assert.equal(next.status().pending,2);
  const ids=[];
  f.connect(worker,[binding],raw=>ids.push(raw.header.event_id));
  await until(()=>next.status().pending===0);
  assert.equal(next.route(card("first")),true);
  assert.equal(next.status().pending,0);
  assert.deepEqual(ids,["first","second"]);
});

test("reject invalid credentials, unauthorized claims and duplicate owners", {timeout:5000}, async t=>{
  const f=await fixture(t);
  const m=await f.start();
  const unexpected=()=>assert.fail("unexpected delivery");
  for (const [settings, claim] of [[{...worker,token:"c".repeat(40)},binding],
    [worker,{...binding,chatId:"oc_invalid"}],[worker,{...binding,messageId:"om_local"}]]) {
    await f.connect(settings,[claim],unexpected).done;
    await until(()=>m.status().workers===0);
  }
  let ready=false;
  f.connect(worker,[binding],unexpected,v=>{ready=v;});
  await until(()=>ready);
  await f.connect(worker,[binding],unexpected).done;
  await f.connect(other,[binding],unexpected).done;
  assert.ok(ready);
  await assert.rejects(startMaster({host:"0.0.0.0",workers:[]}, "."),/TLS/);
  assert.throws(()=>connectWorker({...worker,url:"ws://remote.example/v1/events"},{}), /endpoint/);
});
