import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ROLE_WORDS, identityOf, withIdentity } from "../role-identity.mjs";

test("only the identity word is replaced", () => {
  const cases = [
    ["", "跟风", null, "跟风"],
    ["龙头", "跟风", null, "跟风"],
    ["同题材 / 行业观察", "淘汰", null, "淘汰"],
    ["前龙头，被卡位，用户关注核心", "跟风", null, "跟风，用户关注核心"],
    ["前龙头，被卡位", "龙头", "已断板", "龙头，已断板"],
    ["总龙：12-08 卡位确立的那只", "前总龙", null, "前总龙：12-08 卡位确立的那只"],
    ["用户关注核心 · 科创板", "淘汰", null, "淘汰，用户关注核心 · 科创板"],
    ["12-11 三连板，电机", "跟风", null, "跟风，12-11 三连板，电机"],
    ["中军：容量最大", "跟风", null, "跟风，中军：容量最大"],
    [undefined, "跟风", null, "跟风"],
  ];
  for (const [role, identity, suffix, want] of cases) assert.equal(withIdentity(role, identity, suffix), want, String(role));
});

test("every default role is replaced whole", () => {
  assert.deepEqual([...DEFAULT_ROLE_WORDS], ["同题材观察", "同题材 / 行业观察", "领涨", "龙头"]);
  for (const role of DEFAULT_ROLE_WORDS) assert.equal(withIdentity(` ${role} `, "淘汰"), "淘汰", role);
});

test("a suffix goes with the old identity only as the whole next piece", () => {
  const cases = [
    ["前龙头（被卡位）", "跟风", null, "跟风"],
    ["前龙头（被卡位），用户关注核心", "跟风", null, "跟风，用户关注核心"],
    ["前龙头，被卡位后回封", "跟风", null, "跟风，被卡位后回封"],
    ["前龙头，用户关注核心，被卡位", "跟风", null, "跟风，用户关注核心，被卡位"],
    ["总龙：12-08 确立", "前总龙", "被卡位", "前总龙，被卡位：12-08 确立"],
    ["还看不出，等换手", "跟风", null, "跟风，等换手"],
  ];
  for (const [role, identity, suffix, want] of cases) assert.equal(withIdentity(role, identity, suffix), want, role);
});

test("a role's identity word", () => {
  assert.equal(identityOf("跟风，间接持股宇树，主营地产"), "跟风");
  assert.equal(identityOf("用户关注核心"), null);
  assert.equal(identityOf("还看不出"), null);
});
