// Research assembled from the cited disclosures, market records and this
// conversation. The cutoff is fixed; role / cycle labels are interpretations,
// not an automated signal, a verified causal relationship or trading permission.
const NOVEMBER_6_REVIEW = {
  date: "2026-11-06",
  asOf: "2026-11-06T15:00:00+08:00",
  confidence: "中等",
  cycle: {
    title: "旧核心退潮后的分化与局部修复",
    summary:
      "前期高度核心出现明显回撤，少数个股仍能脱离旧核心走强。东方海洋的独立走势已有日线支持，但局部强势与市场多数个股下跌并存，尚不能确认新周期。",
    metrics: [
      {
        label: "主要指数",
        value: "上证 −1.10%",
        detail: "11 月 6 日收盘：上证指数 −1.10%、深证成指 −2.57%、创业板指 −3.96%。",
      },
      {
        label: "上涨 / 下跌",
        value: "758 / 4,741",
        detail: "收盘报道统计口径；多数个股走弱，不能以少数强势股代表整体修复。",
      },
      {
        label: "成交额",
        value: "1.67 万亿元",
        detail: "11 月 6 日市场成交额，按收盘报道口径。",
      },
      {
        label: "涨停 / 连板",
        value: "32 / 11",
        detail: "财联社收盘复盘口径；东方海洋为 13 天 8 板，不是连续 8 板。",
      },
      {
        label: "炸板 / 封板率",
        value: "14 / 70%",
        detail: "财联社报道数值，封板率为报道中的取整结果。",
      },
    ],
    caveat:
      "周期定位是截至该日的研究判断。不同报道的广度和涨停统计口径不能直接拼接为统一情绪评分；新周期仍需核心、接力梯队及剔除核心后的扩散共同验证。",
    sourceIds: ["market-close", "limit-review", "daye-drawdown", "king-daily"],
  },
  leaders: [
    {
      symbol: "sz002724",
      name: "海洋王",
      role: "前期高度 / 情绪核心",
      status: "明显回撤后的弱修复",
      note:
        "11 月 2—4 日分别下跌 9.99%、3.70%、8.62%；5—6 日分别上涨 1.11%、1.53%。保留其旧核心观察地位，不把两日小幅回升视为退潮结束。",
      sourceIds: ["king-daily", "name-theme-origin"],
    },
    {
      symbol: "sh603278",
      name: "大业股份",
      role: "机器人连板情绪核心",
      status: "前期六连板后的回撤观察",
      note:
        "10 月 23 日已达六连板；公司后续公告确认 11 月 2—4 日下跌偏离值累计超过 20%。机器人腱绳尚处研发送样阶段，题材地位不等于量产订单或与宇树的供货关系。",
      sourceIds: ["robotics-six-boards", "daye-concept", "daye-drawdown"],
    },
    {
      symbol: "sh688836",
      name: "宇树科技",
      role: "机器人趋势 / 容量核心观察",
      status: "与连板高度分开观察",
      note:
        "2026 年 8 月 19 日在科创板上市，代码 688836。10 月 23 日出现上市后首次 20% 涨停，10 月 22、23、26 日上涨偏离累计超过 30%；这些事实支持核心观察身份，不自动证明截至周五仍有板块带动性。",
      sourceIds: ["unitree-listing", "robotics-six-boards", "unitree-volatility"],
    },
    {
      symbol: "sh600825",
      name: "新华传媒",
      role: "前期十一连板的高度 / 情绪核心",
      status: "前期核心身份与后续强弱分开",
      note:
        "以其前期十一连板形成的高度和辨识度作为观察依据；个股的重组与内容题材叙事不能直接代表全部 AI 传媒，更不能仅凭旧有高度认定其仍在领涨。",
      sourceIds: ["xinhua-height"],
    },
    {
      symbol: "sz002086",
      name: "东方海洋",
      role: "补涨晋级的阶段核心",
      status: "独立走势已具备，带动性待确认",
      note:
        "海洋王 11 月 2—3 日下跌时，东方海洋仍连续涨停；11 月 4 日断板后，5 日收盘越过 3 日收盘价，6 日才超过 4 日日高。13 天 8 板体现阶段辨识度，仍需验证其他个股是否持续跟随。",
      sourceIds: ["oriental-daily", "king-daily", "limit-review"],
    },
  ],
  relationship: {
    title: "补涨晋级的阶段核心",
    summary:
      "东方海洋已走出独立性，可上调为阶段核心观察；独立龙头身份仍待持续带动性确认。",
    origin:
      "补涨起源属于研究解释：10 月 21 日海洋王四连板、东方海洋涨停，九阳股份、百洋股份等名称相关个股同时受到关注。共同的“洋 / 羊”标签提供情绪映射线索，不能据此认定资金从海洋王转移到东方海洋。",
    checks: [
      {
        title: "相对独立",
        status: "observed",
        label: "已有证据",
        detail:
          "11 月 2—3 日，海洋王连续下跌，东方海洋连续涨停；东方的强势已不依赖海洋王同步上涨。日线能够证明走势分化，不能识别具体资金来源。",
        sourceIds: ["oriental-daily", "king-daily"],
      },
      {
        title: "分歧修复",
        status: "observed",
        label: "已完成",
        detail:
          "东方海洋 11 月 4 日断板，收 3.28 元、日高 3.67 元；5 日收 3.61 元，高于 3 日的 3.42 元，但尚未超过 4 日日高；6 日收 3.97 元才超过 3.67 元。",
        sourceIds: ["oriental-daily"],
      },
      {
        title: "持续带动",
        status: "pending",
        label: "待确认",
        detail:
          "11 月 6 日盘中报道提到东方创业、大东方、日出东方、东方新能、东方嘉盛等触及涨停。东方海洋叠加“东方”和“洋”标签；同日上涨不足以证明由它带动，持续性及分时先后仍待验证。",
        sourceIds: ["oriental-name-spread"],
      },
    ],
    days: [
      {
        date: "2026-11-02",
        orientalClose: 3.11,
        orientalChange: 9.89,
        kingClose: 13.25,
        kingChange: -9.99,
        event: "东方继续涨停，海洋王跌停，走势开始明显分化。",
      },
      {
        date: "2026-11-03",
        orientalClose: 3.42,
        orientalChange: 9.97,
        kingClose: 12.76,
        kingChange: -3.7,
        event: "东方完成自 10 月 29 日起的四连板，海洋王继续下跌。",
      },
      {
        date: "2026-11-04",
        orientalClose: 3.28,
        orientalChange: -4.09,
        kingClose: 11.66,
        kingChange: -8.62,
        event: "东方断板，日高 3.67 元；海洋王再度大跌。",
      },
      {
        date: "2026-11-05",
        orientalClose: 3.61,
        orientalChange: 10.06,
        kingClose: 11.79,
        kingChange: 1.11,
        event: "东方涨停收复 11 月 3 日收盘价，尚未超过 11 月 4 日日高。",
      },
      {
        date: "2026-11-06",
        orientalClose: 3.97,
        orientalChange: 9.97,
        kingClose: 11.97,
        kingChange: 1.53,
        event: "东方再次涨停，才超过 11 月 4 日的 3.67 元日高；海洋王小幅修复。",
      },
    ],
    confirmation: [
      "东方海洋在下一次分歧中仍有承接，并能跨日保持相对旧核心的强度。",
      "剔除东方海洋后，名称题材跟随股的强势能够延续，接力梯队与分时联动同时改善。",
    ],
    invalidation: [
      "东方海洋的分歧修复失败，随后持续走弱，独立强势不能跨日延续。",
      "名称相关个股只有单日冲高，次日普遍失去承接，带动性始终无法确认。",
    ],
    boundaries: [
      "补涨、阶段核心、趋势核心及周期定位均为研究判断，不是客观认证。",
      "两只股票的日线分化不证明同一批资金从海洋王转移到东方海洋。",
      "东方海洋主营海洋养殖加工与大健康，海洋王主营专业照明；已核查披露未证实双方存在集团控制或直接业务合作关系。",
      "观察到同日名称题材扩散，不等于已确认东方海洋的分时带动因果。",
      "收复 11 月 3 日收盘价发生在 11 月 5 日，超过 11 月 4 日日高发生在 11 月 6 日，两者不能混写。",
      "本页固定于 2026 年 11 月 6 日收盘，不随实时行情自动更新；后续确认条件均是待验证情景。",
    ],
    sourceIds: [
      "oriental-daily",
      "king-daily",
      "name-theme-origin",
      "oriental-name-spread",
      "oriental-disclosure",
      "king-business",
    ],
  },
  sources: [
    {
      id: "market-close",
      title: "同花顺：2026 年 11 月 6 日收盘综述",
      url: "https://yuanchuang.10jqka.com.cn/20261106/c681546775.shtml",
    },
    {
      id: "limit-review",
      title: "财联社：2026 年 11 月 6 日涨停与连板复盘",
      url: "https://api3.cls.cn/share/article/2527311?app=&os=CailianpressWeb&sv=870",
    },
    {
      id: "oriental-daily",
      title: "英为财情：东方海洋历史日线（收盘、日高及涨跌幅）",
      url: "https://cn.investing.com/equities/oriental-ocean-a-historical-data",
    },
    {
      id: "king-daily",
      title: "英为财情：海洋王历史日线（收盘、日高及涨跌幅）",
      url: "https://cn.investing.com/equities/oceans-king-a-historical-data",
    },
    {
      id: "name-theme-origin",
      title: "2026 年 10 月 22 日报道：海洋王与名称题材行情",
      url: "https://fund.eastmoney.com/a/202610223903124614.html",
    },
    {
      id: "oriental-name-spread",
      title: "中国基金报：2026 年 11 月 6 日“东方”名称相关个股扩散",
      url: "https://finance.ifeng.com/c/8xpOlKqkhSI",
    },
    {
      id: "xinhua-height",
      title: "每日经济新闻：2026 年 10 月 16 日新华传媒前期高度回顾",
      url: "https://www.nbd.com.cn/articles/2026-10-16/4606223.html",
    },
    {
      id: "robotics-six-boards",
      title: "金融界：2026 年 10 月 23 日大业六连板、宇树首次 20% 涨停",
      url: "https://stock.jrj.com.cn/2026/10/23164858840510.shtml",
    },
    {
      id: "daye-concept",
      title: "大业股份：2026 年 10 月 24 日异动公告与机器人腱绳澄清",
      url: "https://static.cninfo.com.cn/finalpage/2026-10-24/1225620006.PDF",
    },
    {
      id: "daye-drawdown",
      title: "大业股份：2026 年 11 月 5 日股票交易异常波动公告",
      url: "https://money.finance.sina.com.cn/corp/view/vCB_AllBulletinDetail.php?id=12691334&stockid=603278",
    },
    {
      id: "unitree-listing",
      title: "宇树科技：2026 年 8 月 18 日科创板上市公告书",
      url: "https://static.cninfo.com.cn/finalpage/2026-08-18/1225478658.PDF",
    },
    {
      id: "unitree-volatility",
      title: "宇树科技：2026 年 10 月 27 日股票交易异常波动公告",
      url: "https://static.cninfo.com.cn/finalpage/2026-10-27/1225625659.PDF",
    },
    {
      id: "oriental-disclosure",
      title: "东方海洋：2026 年 10 月 31 日异动公告与主营、控制权说明",
      url: "https://static.cninfo.com.cn/finalpage/2026-10-31/1225649848.PDF",
    },
    {
      id: "king-business",
      title: "海洋王：2026 年半年度报告（专业照明业务与股权披露）",
      url: "https://static.cninfo.com.cn/finalpage/2026-08-22/1225492373.PDF",
    },
  ],
};

export const CYCLE_REVIEW = {
  date: "2026-11-18",
  asOf: "2026-11-18T15:00:00+08:00",
  cycle: {
    title: "高位股继续退潮，国产算力局部修复",
    summary: "上证指数、深证成指和创业板指均收涨，盘面仍有逾 4,100 只个股收跌。九阳股份从涨停跌至跌停，华东重机独自晋级四连板，算力方向有多只二板股呼应。",
    metrics: [
      { label: "上涨 / 下跌", value: "1,318 / 4,133", detail: "同花顺收盘统计。创业板指上涨 0.85%，个股表现仍以下跌为主。" },
      { label: "沪深成交额", value: "1.37 万亿元", detail: "两市较前一交易日减少约 880 亿元。" },
      { label: "涨停 / 连板", value: "41 / 8", detail: "财联社剔除 ST 与退市股的统计。前一日 6 只连板股中仅华东重机晋级，二进三全部失败。" },
    ],
    caveat: "下一交易日观察九阳能否打开跌停、百洋与阳光照明是否止跌，以及算力二板股能否跨日晋级。若高位股继续跌停或算力梯队断层，局部反弹尚不足以确认新周期。",
    sourceIds: ["market-close", "limit-review", "sector-ladder"],
  },
  leaders: [
    {
      name: "九阳股份", symbol: "sz002242", role: "高位情绪核心",
      status: "前一日地天板，次日天地板",
      note: "11 月 17 日盘中触及跌停后收于涨停。18 日早盘触及涨停价 34.67 元，午后跌停，收于 28.37 元（−9.99%）。九阳主营厨房小家电。公司披露持有深思考 7.92% 股权，未并表，并否认与华为有传闻中的战略合作。",
      sourceIds: ["jiuyang-close", "jiuyang-filing", "sector-ladder"],
    },
    {
      name: "华东重机", symbol: "sz002685", role: "当日连板高度",
      status: "一字四连板，三板空缺",
      note: "华东重机是 17 日连板股中唯一晋级者。公司半年报披露其控股芯片设计企业锐信图芯。后续要看低位算力股能否继续晋级，以及最高板开板后的承接。",
      sourceIds: ["sector-ladder", "huadong-filing"],
    },
    {
      name: "华胜天成", symbol: "sh600410", role: "国产算力梯队",
      status: "四天三板，观察同方向持续性",
      note: "卡莱特（301391）取得创业板 20% 涨幅的两连板，真视通（002771）、泰嘉股份（002843）均为两连板。中国电信智算超节点集采提供行业需求背景，个股是否取得订单须另查中标公告。",
      sourceIds: ["sector-ladder", "limit-review"],
    },
    {
      name: "百洋股份", symbol: "sz002696", role: "名称题材对照",
      status: "连续第四个交易日跌停",
      note: "百洋经营饲料及饲料原料业务。两家公司此前因“洋 / 阳”谐音被市场放在一起炒作，本轮百洋先于九阳走弱。",
      sourceIds: ["sector-ladder", "baiyang-filing", "name-theme"],
    },
    {
      name: "阳光照明", symbol: "sh600261", role: "照明与名称题材对照",
      status: "17 日涨停反包，18 日跌停",
      note: "阳光照明与九阳同步回吐前一日涨幅，旧核心海洋王已连续三日跌停。同期四川长虹、澳柯玛仍收涨停，家电内部存在分化。",
      sourceIds: ["sector-ladder", "jiuyang-close"],
    },
  ],
  sources: [
    { id: "market-close", title: "同花顺 · 11 月 18 日收盘快讯", url: "https://yuanchuang.10jqka.com.cn/20261118/c681948706.shtml" },
    { id: "limit-review", title: "财联社 · 11 月 18 日焦点复盘与算力行业动态", url: "https://www.cls.cn/detail/2538014" },
    { id: "sector-ladder", title: "财联社 · 11 月 18 日连板股分析", url: "https://m.cls.cn/detail/2537835" },
    { id: "jiuyang-close", title: "海报新闻 · 11 月 18 日九阳股份天地板", url: "https://www.dzwww.com/news/hlcjnews/202611/t20261118_18313886.htm" },
    { id: "jiuyang-filing", title: "九阳股份 · 11 月 18 日交易异动及风险提示", url: "https://static.cninfo.com.cn/finalpage/2026-11-18/1225675386.PDF" },
    { id: "huadong-filing", title: "华东重机 · 2026 年半年度报告", url: "https://static.cninfo.com.cn/finalpage/2026-08-25/1225496068.PDF" },
    { id: "baiyang-filing", title: "百洋股份 · 2026 年第三季度报告", url: "https://disc.static.szse.cn/download/disc/disk03/finalpage/2026-10-29/50b4a3a5-8fc9-4a5a-9052-f5479e96a6ec.PDF" },
    { id: "name-theme", title: "东方财富研究中心 · 10 月 22 日谐音股行情回顾", url: "https://fund.eastmoney.com/a/202610223903124614.html" },
  ],
};

export const CYCLE_REVIEWS = [CYCLE_REVIEW, NOVEMBER_6_REVIEW];
