import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { connectWorker } from "./worker.mjs";

// NDJSON adapter for non-Node card consumers. Credentials stay out of stdout and argv.
const config = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
if (config.mode !== "worker") throw Error("Expected worker configuration");
const pending = new Map();
const write = frame => process.stdout.write(JSON.stringify(frame) + "\n");
let client, cards;
function receive(raw, key) {
  if (raw.header.event_type !== "card.action.trigger") throw Error("Expected a card event");
  const {context, operator, action, host} = raw.event;
  const event = {type:raw.header.event_type, event_id:raw.header.event_id, timestamp:raw.header.create_time,
    chat_id:context.open_chat_id, message_id:context.open_message_id, operator_id:operator?.open_id,
    action_tag:action?.tag, action_name:action?.name, form_value:action?.form_value, host};
  return new Promise(resolve => {
    pending.set(key, resolve);
    write({type:"event", key, event});
  });
}
const input = createInterface({input:process.stdin, crlfDelay:Infinity});
input.on("line", line => {
  const frame = JSON.parse(line);
  if (frame.type === "register") {
    cards = frame.cards;
    if (!client) {
      client = connectWorker(config, {cards:() => cards, receive, status:online => write({type:"status",online})});
      client.done.then(() => process.exit(0));
    } else client.register();
  } else if (frame.type === "ack") {
    pending.get(frame.key)?.();
    pending.delete(frame.key);
  }
});
input.on("close", () => client?.close());
