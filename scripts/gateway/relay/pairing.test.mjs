import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, existsSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {startMaster} from "./master.mjs";
import {connectWorker} from "./worker.mjs";
import {pair} from "./pair.mjs";
import {createObservability} from "../observability.mjs";

async function until(predicate) {
  for (let i=0; i<300 && !predicate(); i++) await wait(10);
  assert.ok(predicate());
}

test("TLS pairing, local approval, card delivery, restart, certificate mismatch and revocation", {timeout:30000}, async t => {
  const dir = mkdtempSync(join(tmpdir(),"relay-pair-"));
  const file = join(dir,"relay-worker.json");
  const host = "127.0.0.1";
  const opts = {host,port:0,pairing:true};
  let master, dashboard, worker, other;
  t.after(async () => {
    worker?.close();
    master?.close();
    other?.close();
    await dashboard?.stop();
    rmSync(dir,{recursive:true,force:true});
  });
  master = await startMaster(opts,dir);
  dashboard = await createObservability({stateDir:dir,port:0,getPairing:()=>master.pairing});
  const origin = await dashboard.start();
  const api = origin+"/api/relay/pairing";
  const decide = (action,id,source=origin) => fetch(api,{method:"POST",
    headers:{origin:source,"content-type":"application/json","x-relay-admin":"1"},body:JSON.stringify({action,id})});
  const pending = () => master.pairing.list().pending[0];
  const request = confirm => pair(host,{file,port:master.port,cardsIn:["oc_demo"],confirm});
  await assert.rejects(request(()=>false),/取消/);
  await until(()=>!pending());
  const rejected = assert.rejects(request(()=>true),/拒绝/);
  await until(()=>pending()?.cardsIn);
  assert.equal((await decide("reject",pending().id)).status,200);
  await rejected;
  assert.ok(!existsSync(file));
  let displayed;
  const approved = request(code => { displayed=code; return true; });
  await until(()=>pending()?.cardsIn);
  const {pending:[item]} = await (await fetch(api)).json();
  assert.equal(item.code,displayed);
  assert.match(displayed,/^[A-F0-9]{8}$/);
  assert.deepEqual(item.cardsIn,["oc_demo"]);
  assert.equal((await decide("approve",item.id,"http://foreign.invalid")).status,403);
  assert.equal((await decide("approve",item.id)).status,200);
  assert.equal(await approved,item.id);
  assert.equal((await decide("approve",item.id)).status,409);
  const config = JSON.parse(readFileSync(file,"utf8"));
  assert.ok(!readFileSync(join(dir,"relay-paired.json"),"utf8").includes(config.token));
  assert.doesNotMatch(await (await fetch(api)).text(),/"hash"|"token"/);
  assert.throws(()=>request(()=>true),/已存在/);
  const received = [];
  const hooks = {cards:()=>[{chatId:"oc_demo",messageId:"om_card"}], receive:r=>received.push(r),status:()=>{}};
  master.connected(true);
  worker = connectWorker(config,hooks);
  await until(()=>master.pairing.list().paired[0].online);
  assert.equal(master.route({header:{event_type:"card.action.trigger",event_id:"evt"},
    event:{context:{open_message_id:"om_card",open_chat_id:"oc_demo"},operator:{open_id:"ou_demo"},
      action:{tag:"button",name:"reply_x"}}}),true);
  await until(()=>received.length===1);
  worker.close();
  await worker.done;
  master.close();
  master = await startMaster(opts,dir);
  config.url = "wss://127.0.0.1:"+master.port+"/v1/events";
  other = await startMaster(opts,join(dir,"other"));
  const mismatch = JSON.parse(readFileSync(join(dir,"other","relay-identity.json"),"utf8")).cert;
  worker = connectWorker({...config,pinnedCert:mismatch},hooks);
  await worker.done;
  assert.equal(master.pairing.list().paired[0].online,false);
  worker = connectWorker(config,hooks);
  await until(()=>master.pairing.list().paired[0].online);
  assert.equal((await decide("revoke",config.id)).status,200);
  await worker.done;
  worker = connectWorker(config,hooks);
  await worker.done;
  assert.deepEqual(master.pairing.list().paired,[]);
});
