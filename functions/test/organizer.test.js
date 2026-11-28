const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

const entryPath = path.join(__dirname, "../index.js");
const entryRequire = createRequire(entryPath);

// 実際の通知関数を動かし、時計・Firestore・LINE送信をテスト用に置き換える。
function createFixture(now, { failPush = false } = {}) {
  const sent = [];
  const writes = [];
  const schedules = [];
  const organizers = { rotation: ["前の担当", "今回の担当", "次担当"], index: 1 };
  const documents = {
    "config/group": { groupId: "test-group" },
    "config/organizers": organizers,
    "config/members": { 今回の担当: "test-organizer-user" },
  };
  const db = {
    doc(name) {
      return {
        async get() { return { exists: !!documents[name], data: () => documents[name] }; },
        async set(data, options) { writes.push({ name, data: JSON.parse(JSON.stringify(data)), options }); },
      };
    },
  };
  class FixedDate extends Date {
    static now() { return Date.parse(now); }
  }
  const context = {
    exports: {}, console, Date: FixedDate,
    require(name) {
      if (name === "firebase-functions/v2/https") return { onRequest: (_, handler) => handler };
      if (name === "firebase-functions/v2/scheduler") return {
        onSchedule(options, handler) { schedules.push(options); return handler; },
      };
      if (name === "firebase-functions/params") return { defineSecret: () => ({ value: () => "test" }) };
      if (name === "firebase-admin") return { apps: [{}], firestore: () => db };
      if (name === "@line/bot-sdk") return {
        messagingApi: { MessagingApiClient: class {
          async pushMessage(payload) {
            if (failPush) throw new Error("LINE unavailable");
            sent.push(JSON.parse(JSON.stringify(payload)));
          }
        } },
      };
      return entryRequire(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(entryPath, "utf8"), context, { filename: entryPath });
  return { announce: context.exports.announceOrganizer, sent, writes, schedules };
}

for (const [now, targetMonth] of [
  ["2026-10-20T01:00:00Z", 12],
  ["2026-11-20T01:00:00Z", 1],
  ["2026-12-20T01:00:00Z", 2],
  ["2027-01-20T01:00:00Z", 3],
  // UTCでは11月でも日本では12月なので、2月分を案内する。
  ["2026-11-30T15:00:00Z", 2],
]) {
  test(`${now} の通知は翌々月の${targetMonth}月分を依頼する`, async () => {
    const fixture = createFixture(now);
    await fixture.announce();
    assert.equal(fixture.schedules[0].schedule, "0 10 20 * *");
    assert.equal(fixture.schedules[0].timeZone, "Asia/Tokyo");
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.sent[0].to, "test-group");
    const message = fixture.sent[0].messages[0];
    assert.equal(message.type, "textV2");
    assert.equal(message.substitution.user.mentionee.userId, "test-organizer-user");
    assert.equal(message.text,
      `{user} さん、${targetMonth}月のポーカー幹事をお願いします!🃏\nみんなの都合を聞いて日程調整をお願いします。\n金曜夜か土日祝で予定のアンケートを取ってください。\n決まったら「@poker 開催日 8/8」の形式で登録してください(リマインドが有効になります)`);
    assert.equal(fixture.writes.length, 1);
    assert.equal(fixture.writes[0].name, "config/organizers");
    assert.equal(fixture.writes[0].data.index, 2);
  });
}

test("通知に失敗した場合は輪番を進めない", async () => {
  const fixture = createFixture("2026-12-20T01:00:00Z", { failPush: true });
  await assert.rejects(fixture.announce(), /LINE unavailable/);
  assert.equal(fixture.writes.length, 0);
});
