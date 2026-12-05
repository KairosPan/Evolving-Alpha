// User-selected core observations and a curated comparison universe, not a
// provider constituent list or a claim that every peer follows the core.
// Read-only observations may include STAR / ChiNext; strategy admission remains
// controlled by the separate market / analysis allowlists.
const stock = (symbol, name, role = "同题材 / 行业观察") => ({ symbol, name, role });

export const CORE_GROUPS = [
  {
    id: "yang",
    name: "羊字辈",
    description: "以九阳股份观察高位情绪，同时跟踪同一名称题材中其余个股的涨跌。",
    index: null,
    cores: [stock("sz002242", "九阳股份", "羊字辈人气核心")],
    followers: [
      stock("sz002696", "百洋股份"),
      stock("sz002086", "东方海洋"),
      stock("sh600261", "阳光照明"),
      stock("sz002724", "海洋王"),
      stock("sz000678", "襄阳轴承"),
      stock("sz002708", "光洋股份"),
      stock("sz001317", "三羊马"),
      stock("sz002652", "扬子新材"),
      stock("sz300739", "明阳电路"),
    ],
    universeNote: "11 月 18 日复盘选取此前生肖行情报道点名的 10 只股票，涵盖“羊、洋、阳、扬”。历史回看沿用这份名单。各公司主营业务不同，涨跌归因需逐股核查。",
    sources: [
      { label: "中国新闻周刊 · 名称题材与代表股", url: "https://news.inewsweek.cn/finance/2026-11-04/32885.shtml" },
      { label: "界面新闻 · 九阳股份与相关个股", url: "https://www.jiemian.com/article/15338484.html" },
      { label: "21 世纪经济报道 · 三羊马", url: "https://finance.sina.com.cn/roll/2026-10-30/doc-iniwyncy2389748.shtml" },
      { label: "11 月 4 日题材回顾 · 扬子新材", url: "https://news.10jqka.com.cn/20261104/c681425642.shtml" },
    ],
  },
  {
    id: "robotics",
    name: "机器人",
    description: "大业股份与宇树科技并列观察，结合机器人板块与其他个股辨别共振。",
    index: { symbol: "BK1090", name: "机器人概念", source: "eastmoney" },
    cores: [
      stock("sh603278", "大业股份", "用户关注核心"),
      stock("sh688836", "宇树科技", "用户关注核心 · 科创板"),
    ],
    followers: [
      stock("sz002896", "中大力德"),
      stock("sh603667", "五洲新春"),
      stock("sh603119", "浙江荣泰"),
      stock("sz300718", "长盛轴承"),
      stock("sz002050", "三花智控"),
      stock("sh603728", "鸣志电器"),
    ],
    universeNote: "人工选取的机器人题材观察样本，不等于全部板块成分股，也不确认彼此供应链关系；涨跌分布剔除两只核心股。",
  },
  {
    id: "media",
    name: "传媒",
    description: "以新华传媒为核心观察，传媒行业指数作为行业参照。",
    index: { symbol: "BK0486", name: "传媒", source: "eastmoney" },
    cores: [stock("sh600825", "新华传媒", "用户关注核心")],
    followers: [
      stock("sh601599", "浙文影业"),
      stock("sh601595", "上海电影"),
      stock("sh600229", "城市传媒"),
      stock("sz002712", "思美传媒"),
      stock("sh603096", "新经典"),
      stock("sh605577", "龙版传媒"),
    ],
    universeNote: "人工选取的传媒观察样本，行业指数不代表每只股票的重组或短剧催化；涨跌分布剔除新华传媒。",
  },
  {
    id: "lighting",
    name: "照明",
    description: "以海洋王为核心观察，照明行业参照用于区分个股情绪与行业联动。",
    index: { symbol: "BK1460", name: "照明设备Ⅲ", source: "eastmoney" },
    cores: [stock("sz002724", "海洋王", "用户关注核心")],
    followers: [
      stock("sh600261", "阳光照明"),
      stock("sz000541", "佛山照明"),
      stock("sz300625", "三雄极光"),
      stock("sh603303", "得邦照明"),
      stock("sh603515", "欧普照明"),
    ],
    universeNote: "照明设备为行业参照，不代表海洋王的全部情绪题材；其余个股为人工观察样本，涨跌分布剔除海洋王。",
  },
];
