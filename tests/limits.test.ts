// Usage limits: what C keeps from the CLIs' reports, how it reads them, and the text A
// shows. Through a full C in combined.test.ts and dsh.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import {claudeLimit} from "../src/backends/claude-code/claude-turn.ts";
import {codexLimit} from "../src/backends/codex/process.ts";
import {Limits} from "../src/backends/limits.ts";
import {limitText} from "../src/shared/protocol.ts";

const hour = 60 * 60_000;

test("B2 a limit lasts until its reset, the longer of the account's and the model's counts, and one without a reset time lasts an hour", () => {
  let now = 1_000_000;
  const limits = new Limits(() => now);
  assert.equal(limits.of("opus"), undefined);
  limits.set({reason: "quota", until: now + 2 * hour}, "opus");
  limits.set({reason: "credits", until: now + hour});
  assert.deepEqual(limits.of("opus"), {reason: "quota", until: now + 2 * hour}, "the model's own lasts longer");
  assert.deepEqual(limits.of("sonnet"), {reason: "credits", until: now + hour}, "the account's covers every model");
  now += hour;
  assert.equal(limits.of("sonnet"), undefined, "gone at its reset time");
  assert.deepEqual(limits.of("opus")?.reason, "quota");
  limits.set(undefined, "opus");
  assert.equal(limits.of("opus"), undefined);
  limits.set({reason: "quota"});
  assert.deepEqual(limits.of("opus"), {reason: "quota"}, "no reset time is shown when none is known");
  now += hour - 1;
  assert.ok(limits.of("opus"));
  now += 1;
  assert.equal(limits.of("opus"), undefined, "an hour at most");
  limits.set({reason: "quota", until: now + hour});
  limits.clear();
  assert.equal(limits.of("opus"), undefined);
});

test("S1 S2 S3 S4 Claude's rate_limit_event: rejected is used up, for the account or a family of models; overage only when C may not use it", () => {
  const resetsAt = 4102444800, until = resetsAt * 1000;
  assert.deepEqual(claudeLimit({status: "rejected", rateLimitType: "five_hour", resetsAt}, false), {limit: {reason: "quota", until}, account: true});
  assert.deepEqual(claudeLimit({status: "rejected", rateLimitType: "seven_day", resetsAt}, false), {limit: {reason: "quota", until}, account: true});
  assert.deepEqual(claudeLimit({status: "rejected", rateLimitType: "seven_day_opus", resetsAt}, false), {limit: {reason: "quota", until}, account: false});
  assert.deepEqual(claudeLimit({status: "rejected"}, false), {limit: {reason: "quota"}, account: true});
  assert.deepEqual(claudeLimit({status: "allowed", rateLimitType: "five_hour", resetsAt}, false), {account: true});
  assert.deepEqual(claudeLimit({status: "allowed_warning", rateLimitType: "five_hour", resetsAt}, false), {account: true}, "nearly used up is not used up");
  assert.deepEqual(claudeLimit({status: "allowed", isUsingOverage: true, resetsAt}, false), {limit: {reason: "credits", until}, account: true});
  assert.deepEqual(claudeLimit({status: "allowed", isUsingOverage: true, resetsAt}, true), {account: true});
  assert.deepEqual(claudeLimit({isUsingOverage: true}, false), {limit: {reason: "credits"}, account: true});
  assert.deepEqual(claudeLimit(undefined, false), {account: true});
});

test("S5 S6 S7 a Codex snapshot: a full window or no ordinary use is used up, unless C may draw on credits; a sparse update cannot lift it", () => {
  const window = (usedPercent: number, resetsAt: number | null = 4102444800) => ({usedPercent, windowDurationMins: 300, resetsAt});
  const credits = (hasCredits: boolean, unlimited = false) => ({hasCredits, unlimited, balance: hasCredits ? "5" : "0"});
  assert.deepEqual(codexLimit({primary: window(3), secondary: null, credits: credits(false)}, false, true), {});
  assert.deepEqual(codexLimit({primary: window(100, 4102000000), secondary: window(100), credits: credits(false)}, false),
    {limit: {reason: "quota", until: 4102444800000}}, "the latest reset of the full windows");
  assert.deepEqual(codexLimit({primary: window(100, 4102000000), secondary: window(40), credits: null}, false),
    {limit: {reason: "quota", until: 4102000000000}}, "a window that is not full does not decide the reset");
  assert.deepEqual(codexLimit({primary: window(20, null), secondary: null}, false, false), {limit: {reason: "quota"}});
  assert.equal(codexLimit({primary: window(20), secondary: null}, false), undefined, "a sparse update leaves the other window as it was");
  assert.deepEqual(codexLimit({primary: window(20), secondary: window(40)}, false), {}, "both windows below full");
  assert.deepEqual(codexLimit({primary: window(20), secondary: null}, false, true), {}, "a read saying ordinary use is allowed");
  assert.deepEqual(codexLimit({primary: window(100), credits: credits(true)}, false), {limit: {reason: "credits", until: 4102444800000}});
  assert.deepEqual(codexLimit({primary: window(100), credits: credits(true)}, true), {});
  assert.deepEqual(codexLimit({primary: window(100), credits: credits(false, true)}, false), {}, "unlimited credits are not billed");
  assert.equal(codexLimit({primary: null, secondary: null, credits: credits(true)}, false), undefined);
  assert.equal(codexLimit(undefined, false), undefined);
});

test("S9 S10 the text beside a limited model, with the reset time in A's local time", () => {
  const now = new Date(2026, 11, 9, 10, 30);
  assert.equal(limitText({reason: "quota", until: new Date(2026, 11, 9, 14, 0).getTime()}, now), "额度已用完，14:00 恢复");
  assert.equal(limitText({reason: "quota", until: new Date(2026, 11, 11, 9, 5).getTime()}, now), "额度已用完，12月11日 9:05 恢复");
  assert.equal(limitText({reason: "credits", until: new Date(2026, 11, 9, 14, 0).getTime()}, now), "额度已用完，未开额外付费，14:00 恢复");
  assert.equal(limitText({reason: "quota"}, now), "额度已用完");
  for (const odd of [undefined, null, {}, {reason: "other"}, "quota"]) assert.equal(limitText(odd, now), undefined);
  assert.equal(limitText({reason: "quota", until: "soon"}, now), "额度已用完", "a reset time that is not a number is left out");
});
