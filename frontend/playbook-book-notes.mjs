// What each playbook of the repo's definitions (packages/playbooks/data/batch-1.json)
// does differently from 《轮回》 (references/lunhui/), beyond the definition's own
// note: written against the book after Fable's review of 2026-12-09, keyed by
// playbook id. Only the differences, each with its passages, and never a number
// taken from the rules, so a changed parameter cannot make one wrong. The
// definitions are frozen; this file is where what their notes leave out is said.
// Read by the server only (playbook-defs.mjs); the browser gets it with the definitions.

export const BOOK_NOTES = Object.freeze({
  "S01-D-core-repair":
    "书里这是主升期大分歧时的做法，分歧当天低吸、拿先手博次日修复（P0264、P0273），并把修复之后的「修复延续」列为卖点（P0333）；定义要等修复那天收盘确认，下一个交易日开盘才买。",
  "R05-D-first-yin":
    "书里还要排除情绪主杀的股和板块（P0984），要不是一字板涨上来的（P0988），定义只查了前一天不是一字；书里说首阴调整不超过 3 个交易日（P0987），定义不等反包板，到期就在开盘卖掉。",
  "R05-D-upper-shadow":
    "定义说明引的 P1033 讲的是反包板别过昨日高点，定义限的却是开盘买价不高于信号日最高价；上影线够长时，这个上限很少起作用。书里这种上影线之前要先有平台整理（P1031），定义没查。",
  "R06-D-old-dragon-platform":
    "这一条由书里三处拼成：龙平台（P1108–P1113）、龙三波（P1166–P1169），以及龙头 20 日线低吸（P0325，书里写在震荡期）。名字里有「平台」，条件里却没查横盘；书里的买点是下杀到最开始加速的位置（P1113），定义没用；书里的回踩按上涨空间的 0.38–0.5 算（P1169），定义按近期最高收盘价往下算，基准不一样。",
});
