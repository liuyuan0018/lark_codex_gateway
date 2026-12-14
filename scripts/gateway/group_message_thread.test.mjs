import assert from "node:assert/strict";
import test from "node:test";

import {
  findGroupThread,
  groupThreadReplyArgs,
  loadGroupThreadAssignments,
  renderRawMessageContent,
} from "./group_message_thread.mjs";

test("a group follow-up resumes the persisted discussion by root or Feishu thread ID", () => {
  const opened = { replied: true, nativeThreadId: "omt_first", threadId: "codex1" };
  const state = loadGroupThreadAssignments(
    JSON.parse(JSON.stringify({ oc_group: { om_first: opened } })),
    /^oc_[A-Za-z0-9]+$/,
    /^codex1$/,
  );
  const assignments = state.oc_group;
  assert.equal(assignments.om_first.threadId, "codex1");
  const followup = { message_id: "om_followup", native_thread_id: "omt_first" };
  const expected = { key: "om_first", continued: true };
  assert.deepEqual(findGroupThread(followup, assignments), expected);
  assert.deepEqual(findGroupThread({ ...followup, root_message_id: "om_first" }, assignments), expected);
  assert.deepEqual(findGroupThread({ ...followup, native_thread_id: "omt_other", root_message_id: "om_first" },
    assignments), { key: "omt_other", continued: false });
});

test("quoting a thread from the main chat does not continue that discussion", () => {
  const assignment = { om_first: { replied: true, nativeThreadId: "omt_first" } };
  assert.deepEqual(findGroupThread({
    message_id: "om_quote",
    root_message_id: "om_first",
  }, assignment), { key: "om_quote", continued: false });
});

test("thread replies keep the Bot identity and delivery key", () => {
  const args = groupThreadReplyArgs("om_question", "line 1\nline 2", "delivery-key");
  assert.deepEqual(args.slice(0, 5), ["api", "POST", "/open-apis/im/v1/messages/om_question/reply", "--as", "bot"]);
  assert.deepEqual(JSON.parse(args[args.indexOf("--data") + 1]), {
    msg_type: "text",
    content: '{"text":"line 1\\nline 2"}',
    reply_in_thread: true,
    uuid: "delivery-key",
  });
});

test("raw events preserve readable mentions, post formatting, links, and image keys", () => {
  const mentions = [{ key: "@_user_1", name: "Bot" }];
  assert.equal(renderRawMessageContent({
    message_type: "text",
    content: '{"text":"@_user_1 check this"}',
  }, mentions), "@Bot check this");
  assert.equal(renderRawMessageContent({
    message_type: "post",
    content: JSON.stringify({ zh_cn: {
      title: "Details",
      content: [[{ tag: "text", text: "@_user_1 " }, { tag: "a", text: "link", href: "https://example.com" }],
        [{ tag: "img", image_key: "img_example" }]],
    } }),
  }, mentions), "Details\n@Bot [link](https://example.com)\nimg_example");
});
