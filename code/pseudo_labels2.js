
// 0. 研究区
var wuhan = ee.FeatureCollection("projects/studied-glow-475306-v5/assets/wuhan");
var DEFAULT_ROI = wuhan;

Map.centerObject(DEFAULT_ROI, 9);
Map.addLayer(DEFAULT_ROI, {color: 'black'}, 'Wuhan');


// 1. 全局参数
// 判识阈值
var VV_THRESHOLD = -4.0;       // VV 后-前 下降超过 4 dB
var VH_THRESHOLD = -3.5;       // VH 后-前 下降超过 3.5 dB
var MNDWI_THRESHOLD = 0.2;     // 光学水体阈值
// 植被覆盖区淹没的光学辅助阈值（只在有 S2 的 High Flood 分支里用）：
//   MNDWI 判水对开阔水面很硬，但对被植被覆盖的淹没区会失效——冠层反射以 NIR 为主，
//   MNDWI 被拉低到 0.2 以下，一块真淹没的农田/林地既进不了 High Flood（要 MNDWI > 0.2），
//   又进不了 Medium Flood（要窗口内无 S2），最后落到 Unknown。
//   判据：MNDWI ≤ MNDWI_THRESHOLD 且 NDVI ≥ NDVI_VEG_FLOOD_TH，配合 SAR 六条全过才判 High Flood。
var NDVI_VEG_FLOOD_TH = 0.3;
var SLOPE_LIMIT = 5;           // 低坡度阈值（度）
var STABLE_TOLERANCE = 1.5;    // SAR 稳定区容差（dB）
var PERMANENT_WATER_TH = 90;   // JRC occurrence 永久水体阈值（%）
var S2_MAX_CLOUD = 90;         // S2 整景云量上限（%）

// ---- 抽样参数 ----
var SAMPLE_SCALE = 100;         // 统计尺度（m）：计数、面积、去偏/稳定区中值都用它
//   统计尺度与抽样尺度分开，两者不可互换：
//     SAMPLE_SCALE(100 m) 只用于统计量（计数、面积、偏移中值、稳定区中值），汇总表的列值都由它算出。
//     SAMPLE_POINT_SCALE(30 m) 只作用于 4.13 的 stratifiedSample，与判读台的判读尺度（30 m）一致。
//   用统计尺度抽点会把水/非水的混合像元平均掉，样本取值与目视判读看到的不是同一块地。
var SAMPLE_POINT_SCALE = 30;    // 抽样点位尺度（m）：只作用于 4.13 的 stratifiedSample
var POINTS_PER_CLASS = 2000;   // 每类最多抽样点数（实际取 min(该值, 该类像元数)）
var SAMPLE_SEED = 42;          // 抽样随机种子

// ---- 正负样本口径 ----
var USE_MEDIUM_AS_FLOOD = true;      // Medium Flood（无 S2 的 SAR 洪水）是否作为正样本
var USE_MEDIUM_NONFLOOD = true;      // Medium Non-Flood 是否作为负样本
var NONFLOOD_REQUIRE_LOWSLOPE = true;// 负样本是否同样要求低坡度（正负物理条件对称）

// ---- 时间窗口推导参数（天）----
var PRE_WINDOW_DAYS = 24;  // 事件前基线窗口长度
var PRE_GAP_DAYS = 5;      // 基线窗口结束 → 事件开始 之间的间隔

// 后窗口：S1 取 5 天、S2 取 7 天，两者都从事件结束时刻起算。
//   Sentinel-1：5 天是"搜索"窗口；参与后时相合成的是 post8（最早一景之后的 8 天），
//               而 post8 在本集合内过滤，跨度受 5 天窗口封顶，实际取法是"窗口内剩下的全部景"。
//               重访周期 12 天，5 天窗能否有景由轨道相位决定，无景时该场直接跳过并打印警告。
//   Sentinel-2：7 天是实际参与合成的时间跨度。光学重访 5 天，只给 5 天常常一景都落不进来；
//               7 天是"至少含两个过境相位"的下限，更长的窗口会让退水期的干燥地表进入峰值并集。
//               窗口内观测仍少时由 4.15 的覆盖质控标记（LOW_S2_COVER / NO_OPTICAL）识别。
// 标签语义 = "事件后 N 天内水体的峰值并集"（S1 5 天、S2 7 天）。窗口长度是标签的一部分，
//   面积数字只在同一窗口内可比；S1 与 S2 的跨度不同，两者的覆盖数字也不能相互折算。
var S1_POST_PAD_DAYS = 5;    // S1 后窗搜索跨度（天）
var S2_POST_PAD_DAYS = 7;    // S2 后窗跨度（天），个别事件可用 s2PostEnd 改窗口

// ---- S2 光学合成口径 ----
//  做法是"逐景先算指数 → 再在时间维取统计量"：
//      'max'    = 该像元在窗口内测到的最高水体信号，数学上必然 ≥ 中值口径，
//                 只会让水体判定更宽松、不会更严，MNDWI_THRESHOLD 的含义也清晰。当前采用。
//      'median' = 逐景指数取中值，更保守，留作对照/敏感性分析。
//  不采用"先合成波段再算指数"（无论波段取中值还是最大值）：那样得到的是由各波段拼出来的
//  虚拟景的指数，不对应任何一天的真实观测；且波段最大值口径不单调——最亮的绿波段与最强的
//  短波红外可能来自不同日期，拼出的像元并不存在。
//  注意：口径一变，导出的 MNDWI 特征含义随之改变（最大值而非典型值），不同口径的样本
//        不能混用；summary 里的 s2_index_stat 记录了本次口径。NDVI 不受本变量影响，
//        恒为逐景中位（见下）。
//  S2_Valid 与 S2_INDEX_STAT 已解耦（见 4.5 节）：有效覆盖恒取"窗口内至少一次有效观测"，
//        切到 'median' 时不会顺带收紧覆盖。
//  NDVI 已与 MNDWI 解耦（见 4.5 节）：NDVI 恒取逐景中位，本变量只控制 MNDWI。
var S2_INDEX_STAT = 'max';

// ---- S2 光学覆盖质控阈值 ----
//  用途：每场跑完自动算两个量并打标记，避免"光学证据几乎为零、标签退化成纯 SAR 推断"的事件
//  混进训练集。两个量：
//    s2_cover_valid_frac = S2 有效像元 / SAR 有效区像元（>1 表示 S2 覆盖超出 SAR 有效区之外）
//    high_flood_share    = High Flood / (High + Medium Flood)，即正样本的"光学背书纯度"
var LOW_S2_COVER_MIN = 0.5;      // 覆盖率低于此比例 → LOW_S2_COVER
var MIN_HIGH_FLOOD_SHARE = 0.3;  // 正样本 High 占比低于此值 → LOW_S2_COVER
var NO_OPTICAL_COVER = 0.05;     // 覆盖率低于此比例 → NO_OPTICAL（基本没有光学证据）

// ---- GRD 切片填充值 ----
//  Sentinel-1 GRD 按 25 秒切片存储，切片范围外的像元填的是很负的 dB 值（不是 0），
//  mask() 看不见它；不掩掉的话 vv_diff 会出现 -30000 dB 级别的假变化。
var S1_FILL_DB = -50;

// ---- Sentinel-1 IW GRD 新增初值约束（排除事件前已有水体）----
// 说明：以下均为参考初值，需按研究区轨道/入射角/地物类型用人工样本重新标定。
var VV_PRE_NONWATER_TH = -15;  // 事件前 VV > -15 dB 才视为非水
var VH_PRE_NONWATER_TH = -23;  // 事件前 VH > -23 dB 才视为非水
var VV_POST_WATER_TH = -15;    // 事件后 VV < -15 dB 才视为水体（与 VV_PRE_NONWATER_TH 同值）
var VH_POST_WATER_TH = -23;    // 事件后 VH < -23 dB 才视为水体（与 VH_PRE_NONWATER_TH 同值）

// ---- 去偏模式（背景参考化）----
//  Sentinel-1 前后时相之间存在与洪水无关的系统性后向散射偏移（土壤湿度/物候/轨道几何）。
//  同一事件内不同轨道（如 orbit 40 与 orbit 113）的背景偏移并不相同，只扣一个全局数会在两条
//  轨道覆盖区之间残留系统偏差（沿轨道条纹）。三种模式：
//    'none'     不做校正，用绝对阈值（比前窗基线低 4 dB）
//    'global'   整幅扣一个中位数（简单，但两条轨道扣的是同一个数）
//    'perImage' 每一景各自扣掉自己的偏移（推荐，消除轨道条纹）
var DEBIAS_MODE = 'perImage';

// ---- 诊断开关 ----
//  false = 正式出数据（只打每事件的结果行，不额外发请求、不加图层）
//  true  = 复核单个事件时才打开（逐景偏移一览 / 5 档阈值敏感性 / 参考期基线 / 目视图层）
//  注意：打开后每个事件会多跑十余次 reduceRegion 并往 Map 上叠图层，全量跑务必保持 false。
var DIAG = false;

// ---- S2 后窗"越界尾段"诊断开关 ----
//   只对"本场 S2 后窗伸进后面某场暴雨"的事件生效：当前 10 场里 2 场命中——
//     2020_0628 的 S2 后窗止于 07-06 13:00，伸进 2020_0705（起 07-05 06:00）约 1.3 天；
//     2024_0621 的 S2 后窗止于 06-29 07:00，伸进 2024_0628（起 06-28 03:00）约 1.2 天。
//   这两处重叠是刻意的：不加 s2PostEnd 截断，让每场都拿满 7 天窗口。
//   打开后每个命中的事件会多跑 1 次 5 波段 reduceRegion，用来回答"截掉重叠尾段会丢多少晴空观测"。
//   不命中的事件零额外开销，所以正式全量跑也可以保持 true；不想看时置 false。
var S2_TAIL_DIAG = true;

// ---- S2 云掩膜口径（回答"标签里的水有多少是残云撑起来的"）----
//   'QA60'         ：QA60 bit10（厚云）+ bit11（卷云）都为 0 才算晴空；
//                    L1C 没有 SCL 波段，走 L1C 的事件只能用这一档。
//   'SCL_AND_QA60' ：L2A 有 SCL 波段，额外排除 1 饱和 / 3 云影 / 8 中概率云 / 9 高概率云 /
//                    10 卷云 / 11 雪，并与 QA60 取交集（更严）。当前采用。
//   用法：同一事件在两种口径下各跑一次，比较 `s2_cover_valid_frac` / `high_flood_share` / 面积——
//        若换成 SCL 后 High 面积大幅下降，说明标签是"逐景 max"把残云当水撑起来的。
//   注意：L1C 无 SCL → 走 L1C 的事件自动退回 QA60（Console 会写明）。
var S2_CLOUD_MASK = 'SCL_AND_QA60';

// ---- 时区 ----
// 文档里的事件时间是北京时间，GEE 的 filterDate 按 UTC 处理，这里统一换算。
var TZ_OFFSET_HOURS = 8;

// 样本 CSV 的列（顺序即导出后的列顺序）
var SAMPLE_SELECTORS = [
  'event_id', 'year', 'storm_start_bj', 'storm_end_bj', 'area',
  'label', 'conf_flood', 'conf_nonflood',
  'VV', 'VH', 'VV_diff', 'VH_diff', 'VV_ratio',
  'NDVI', 'MNDWI', 'DEM', 'slope', 'S2_Valid'
];
var SUMMARY_SELECTORS = [
  'event_id', 'year', 'storm_start_bj', 'storm_end_bj',
  'pre_window_utc', 'post_window_utc', 'pre_days', 'post_days',
  // S1 / S2 后窗口各自的信息：
  //   post_window_utc / post_days 表示「Sentinel-1 后窗口」；
  //   S2 的窗口单独存两列。
  's2_post_window_utc', 's2_post_days',
  // MNDWI 的光学合成口径（逐景算指数后取 max 还是 median），否则不同口径的结果无法区分。
  //   NDVI 不受该列影响，恒为逐景中位。
  's2_index_stat',
  'area', 'rain_ref_mm', 'rainfall',
  's1_pre_count', 's1_post_count', 's2_source', 's2_count',
  'n_flood_px', 'n_nonflood_px', 'n_high_flood_px', 'n_medium_flood_px',
  'n_high_nonflood_px', 'n_medium_nonflood_px', 's2_valid_px',
  's1_valid_cover', 'vv_offset_db', 'vh_offset_db',
  'debias_mode',
  'offset_spread_db', 'n_flood_at_m35', 'n_flood_at_m45', 'flood_sens_ratio',
  'flood_area_km2', 'valid_area_km2',
  // S2 光学覆盖质控：覆盖率、正样本 High 占比、以及自动标记
  'n_valid_px', 's2_cover_valid_frac', 'high_flood_share', 's2_qc_flag',
  'sample_count', 'status'
];

// ============================================================================
// 2. 事件表（源数据 doc/2016_2025.docx 的 19 个暴雨时段，本表取其中 10 场）
//   筛选依据：doc/2016_2025_事件报道汇编.md 第 2.3 节「影像可用性 × 致灾判定」
//     （锚点为事件结束时刻，S1 后 5 天 / S2 后 7 天）——
//     A 档（双源齐备：S1≥1 景、S2≥2 景，且致灾为正样本）9 场：
//       2019_0620 / 2020_0628 / 2020_0705 / 2021_0823 / 2023_0618 / 2023_0719 /
//       2024_0628 / 2025_0522 / 2025_0607
//     A′档（双源但 S2=1 景，且致灾为正样本）1 场：2024_0621
//   其余 9 场不在本表内（汇编 2.3 节 C/D/E 档）：
//     2016_0601(D) 2016_0630(C) 2017_0405(E) 2017_0608(E) 2017_0824(C)
//     2018_0518(C) 2018_0630(C) 2021_0510(C) 2022_0627(E)
//     其中 2022_0627 影像条件与 A 档等同，仅因致灾程度存疑归 E，未收。
//   ⚠ 顺序必须按时间升序：尾段诊断里 `tailHits[0]` 取的是「最近的一场」（见 4.5b）。
// ----------------------------------------------------------------------------
// 字段说明：
//   name      事件编号（会写进样本属性，并作为导出文件名）
//   year      年份
//   start/end 暴雨时段起止（北京时间，格式 'YYYY-MM-DD HH:mm'）
//   area      文档中“主要影响区域”
//   rain      文档中“降雨量关键数据”原文
//   rainRefMM 文档中的代表性降雨量（mm，极值/累计值，仅作参考）
//   roi       可选，默认用武汉市全域；如需用某个区做研究区，在这里换 FeatureCollection
//   preStart/preEnd        可选，显式指定事件前基线窗口（北京时间）
//   postStart/postEnd      可选，显式指定 Sentinel-1 后窗口（北京时间）
//   s2PostStart/s2PostEnd  可选，显式指定 Sentinel-2 后窗口（北京时间）
//             不写则按下面规则自动推导：
//               preEnd   = 事件开始 - PRE_GAP_DAYS
//               preStart = preEnd - PRE_WINDOW_DAYS
//               S1 后窗  = 事件结束 ~ 事件结束 + S1_POST_PAD_DAYS(5)    ← 只做搜索，合成见 post8
//               S2 后窗  = 事件结束 ~ 事件结束 + S2_POST_PAD_DAYS(7)    ← 指数取逐景 max
//               s2PostEnd 可用于**单场**改写 S2 后窗（比默认更宽或更窄均可）；本版 10 场未使用，
//               全部按默认 7 天。默认 7 天会让 2020_0628、2024_0621 的 S2 后窗伸进下一场暴雨，
//               越界自检会报 2 处，属预期，见 4.5b。
// ============================================================================
var EVENTS = [
  {
    // 影像条件（汇编 2.3 节 #8）：S1 5 天窗 2 景（06-25 18:27×2）；
    //   S2 7 天窗 [L2A] 06-22 11:19×2、06-24 11:09×5、06-27 11:19×4，双源齐备。
    name: 'Wuhan_2019_0620',
    year: 2019,
    start: '2019-06-20 19:00',
    end: '2019-06-21 07:00',
    area: '全市，蔡甸最大',
    rain: '24小时平均150 mm；蔡甸玉贤站208 mm',
    rainRefMM: 208
  },
  {
    name: 'Wuhan_2020_0628',
    year: 2020,
    start: '2020-06-28 08:00',
    end: '2020-06-29 13:00',
    area: '全市，洪山区第二师范站最大',
    rain: '24小时最大165.9 mm；洪山第二师范站231.6 mm（28日8时–29日13时）',
    rainRefMM: 231.6
  },
  {
    name: 'Wuhan_2020_0705',
    year: 2020,
    start: '2020-07-05 06:00',
    end: '2020-07-06 06:00',
    area: '江夏区（乌龙泉）最重，武昌、汉阳',
    // 雨量取 435.4 mm（汇编 4.4 表与中新网 2020-07-06 原文），24 小时口径 = 5 日 8 时–6 日 8 时。
    //   仅作参考文本，不参与窗口与标签计算。
    rain: '江夏乌龙泉435.4 mm（单日历史极值）；最大小时88.3 mm',
    rainRefMM: 435.4
  },
  {
    name: 'Wuhan_2021_0823',
    year: 2021,
    start: '2021-08-23 08:00',
    end: '2021-08-24 08:00',
    area: '蔡甸、东西湖、黄陂南部、新洲、中心城区',
    rain: '东西湖常青路站最大143.6 mm',
    rainRefMM: 143.6
  },
  {
    // 影像条件（汇编 2.3 节 #14）：S1 5 天窗 2 景（06-23 18:19×2）；
    //   S2 7 天窗 [L2A] 06-21 11:19×2，双源齐备（S2 共 2 景，压 A 档下限）。
    name: 'Wuhan_2023_0618',
    year: 2023,
    start: '2023-06-18 18:00',
    end: '2023-06-19 06:00',
    area: '江夏区',
    rain: '舒安站224 mm；最大小时64 mm',
    rainRefMM: 224
  },
  {
    name: 'Wuhan_2023_0719',
    year: 2023,
    start: '2023-07-19 12:00',
    end: '2023-07-20 07:00',
    area: '武汉经开区（江汉大学站）',
    rain: '累计162.3 mm；最大小时雨强创1951年以来历史极值',
    rainRefMM: 162.3
  },
  {
    // 影像条件（汇编 2.3 节 #16，A′ 档）：S1 5 天窗 2 景（06-22 18:27×1、06-22 18:28×1）；
    //   S2 7 天窗 [L2A] 仅 06-27 11:09×1，[L1C] 06-25 11:19×2、06-27 11:09×2。
    //   本场走 L2A 时只有 1 景，光学验证样本量不足，按 A′ 档收；S2 后窗默认 7 天
    //   （止于 06-29 07:00）会伸进 06-28 那一场约 1.2 天，越界自检会报出，属预期。
    //   与 2024_0628 不得分处训练/验证两侧，面积也不得按场次相加。
    name: 'Wuhan_2024_0621',
    year: 2024,
    start: '2024-06-21 07:00',
    end: '2024-06-22 07:00',
    area: '黄陂、东西湖、蔡甸、江夏、经开区',
    // 雨量取汇编 2.1 判定表 #16 行的最新口径：全市 11 站大暴雨、119 站暴雨，
    //   东西湖长青街 137.9 mm（气象局另一口径 143.5 mm）。仅作参考文本，不参与计算。
    rain: '11站大暴雨、119站暴雨；东西湖长青街137.9 mm（气象局口径143.5 mm）',
    rainRefMM: 137.9
  },
  {
    // 影像条件（汇编 2.3 节 #17）：S1 5 天窗 2 景（06-29 18:19×2）；
    //   S2 7 天窗 [L2A] 06-30 11:19×3、07-02 11:09×2，[L1C] 06-30 11:19×4、07-02 11:09×2，双源齐备。
    name: 'Wuhan_2024_0628',
    year: 2024,
    start: '2024-06-28 03:00',
    end: '2024-06-28 12:00',
    area: '东西湖（长青街站）',
    rain: '东西湖长青街站147.8 mm',
    rainRefMM: 147.8
  },
  {
    name: 'Wuhan_2025_0522',
    year: 2025,
    start: '2025-05-22 00:00',
    end: '2025-05-22 16:00',
    area: '洪山区（理工大学站）',
    rain: '洪山理工大学站189 mm',
    rainRefMM: 189
  },
  {
    name: 'Wuhan_2025_0607',
    year: 2025,
    start: '2025-06-07 00:00',
    end: '2025-06-09 00:00',
    area: '北部（新洲等）',
    // 雨量取本场（6/7 7 时–8 日 7 时）的记录值：新洲邾城 185.1 mm、黄陂石门 309.8 mm，
    //   rainRefMM 取 185.1。117.2 mm 属 6/21 另一场，不是本场数值。
    //   仅作参考文本：窗口（06-07 00:00 → 06-09 00:00）、影像与标签都不受雨量文本影响。
    rain: '新洲邾城185.1 mm；黄陂石门309.8 mm（6月7日7时–8日7时）',
    rainRefMM: 185.1
  },
  // --------------------------------------------------------------------------
  // "零暴雨"对照事件（isControl）——只回答一个问题：
  //   标签里的水，是洪水还是季节性明水（泡田/灌溉/常年水面）+ 残云？
  //   做法：把**完全同一套流程**跑在"事件表里没有任何暴雨"的同期窗口上：
  //     若对照窗口也能产出量级相当的 High Flood → 那些水不是洪水撑起来的；
  //     若对照窗口几乎为 0 → 说明标签确实由暴雨驱动（这才是想看到的）。
  //   注意：
  //     ① 默认全量**不跑**（EVENTS_TO_RUN 会过滤 isControl），只在 RUN_EVENT_NAMES 里点名才跑：
  //          RUN_EVENT_NAMES = ['Wuhan_2022_0601_CTRL', 'Wuhan_2023_0525_CTRL']
  //     ② 越界自检与尾段诊断都会跳过对照事件；
  //     ③ 跑之前请用雨量记录确认这两个窗口确实没有暴雨（本事件表里它们附近没有暴雨时段）；
  //     ④ 对照事件不进任何训练/验证划分，只作为"标签是不是季节性明水"的证据。
  {
    name: 'Wuhan_2022_0601_CTRL',
    year: 2022,
    isControl: true,
    start: '2022-06-01 00:00',
    end: '2022-06-01 02:00',
    area: '对照：全市（无暴雨窗口）',
    rain: '（对照事件：非暴雨期，仅用于估计季节性明水与残云）',
    rainRefMM: null
  },
  {
    // 5 天窗止于 2023-05-30，与 06-18 的暴雨相隔近 20 天
    name: 'Wuhan_2023_0525_CTRL',
    year: 2023,
    isControl: true,
    start: '2023-05-25 00:00',
    end: '2023-05-25 02:00',
    area: '对照：全市（无暴雨窗口）',
    rain: '（对照事件：非暴雨期；S2 后窗止于 05-30，与 06-18 暴雨相距近 20 天）',
    rainRefMM: null
  }
];

// 只跑部分时段：null = 跑 EVENTS 全部（自动排除 isControl 对照事件）；
// 要单独复核某一两场时，临时把下面这行换成数组（改完记得改回来），例如：
//     var RUN_EVENT_NAMES = ['Wuhan_2025_0522'];
var RUN_EVENT_NAMES = null;         // ← 全量运行：本版 EVENTS 里 10 个暴雨时段全跑

// Map 上显示哪个时段的结果（必须是 EVENTS 里的 name）
//   注意这里是字符串，不是数组（数组会让 name === 判断永远为 false，只能靠 fallback）
var VIEW_EVENT_NAME = 'Wuhan_2020_0705';


// ============================================================================
// 3. 时间窗口工具函数（北京时间 → UTC 换算 + 事件前/后窗口推导）
//   事件表里的时间是北京时间(UTC+8)，这里统一换算成 UTC，避免短时段对不上影像。
// ============================================================================

// 北京时间字符串 -> JS Date（UTC）
function bjToUTC(dateTimeStr) {
  var m = String(dateTimeStr).trim().replace(' ', 'T')
    .match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T(\d{1,2})(?::(\d{2}))?)?/);
  if (!m) {
    throw new Error('无法解析时间字符串（需要 YYYY-MM-DD HH:mm）: ' + dateTimeStr);
  }
  var hh = (m[4] ? Number(m[4]) : 0) - TZ_OFFSET_HOURS;
  var mm = m[5] ? Number(m[5]) : 0;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hh, mm, 0));
}

function addDays(jsDate, n) {
  return new Date(jsDate.getTime() + n * 24 * 3600 * 1000);
}

function isoDate(jsDate) {
  return jsDate.toISOString().slice(0, 10);
}

// 诊断用：影像时间戳 → 北京时（带时刻）
//   带时刻输出，才能分辨同一天内某景是在事件前还是事件后。
function fmtBjDateTime(ms) {
  return ee.Date(ms).advance(TZ_OFFSET_HOURS, 'hour')
    .format('YYYY-MM-dd HH:mm');
}

// 去掉 Sentinel-1 GRD 切片的无数据填充值
//   切片的填充值是很负的 dB（不是 0），mask() 报告为有效，必须显式掩掉，
//   否则切片边界会出现 -30000 dB 级别的假变化，既污染判识也污染抽样。
function dropFill(im) {
  return im.updateMask(im.gt(S1_FILL_DB));
}

// 计算某个事件的“事件前基线窗口”和“事件后窗口”
//  后窗口拆成 S1 / S2 两个，各自有独立的结束时间，本版 S1 取 5 天、S2 取 7 天：
//    S1：事件结束 ~ 事件结束 + S1_POST_PAD_DAYS(5)  —— 只是搜索窗口，实际合成 = 最早一景之后 8 天（见 post8）
//    S2：事件结束 ~ 事件结束 + S2_POST_PAD_DAYS(7) —— "退水稀释"由逐景 max 口径解决
//  S2 比 S1 长两天，是因为光学要凑到至少两个过境相位；两个跨度不同，覆盖数字不可相互折算。
function eventWindows(ev) {
  var startUTC = bjToUTC(ev.start);
  var endUTC = bjToUTC(ev.end);

  // Sentinel-1 后窗口（ev.postStart / ev.postEnd 可选，只作用于 S1）
  var s1PostStartJs = ev.postStart ? bjToUTC(ev.postStart)
    : endUTC;
  var s1PostEndJs   = ev.postEnd ? bjToUTC(ev.postEnd)
    : addDays(endUTC, S1_POST_PAD_DAYS);

  // Sentinel-2 后窗口（起点也定在事件结束；可选用 ev.s2PostStart / ev.s2PostEnd 手工覆盖）
  var s2PostStartJs = ev.s2PostStart ? bjToUTC(ev.s2PostStart)
    : endUTC;
  var s2PostEndJs   = ev.s2PostEnd ? bjToUTC(ev.s2PostEnd)
    : addDays(endUTC, S2_POST_PAD_DAYS);
  var preEndJs = ev.preEnd ? bjToUTC(ev.preEnd)
    : addDays(startUTC, -PRE_GAP_DAYS);
  var preStartJs = ev.preStart ? bjToUTC(ev.preStart)
    : addDays(preEndJs, -PRE_WINDOW_DAYS);

  return {
    preStart: ee.Date(preStartJs),
    preEnd: ee.Date(preEndJs),

    // Sentinel-1 后时相窗口
    s1PostStart: ee.Date(s1PostStartJs),
    s1PostEnd: ee.Date(s1PostEndJs),

    // Sentinel-2 后时相窗口
    s2PostStart: ee.Date(s2PostStartJs),
    s2PostEnd: ee.Date(s2PostEndJs),

    preStartStr: isoDate(preStartJs),
    preEndStr: isoDate(preEndJs),

    s1PostStartStr: isoDate(s1PostStartJs),
    s1PostEndStr: isoDate(s1PostEndJs),

    s2PostStartStr: isoDate(s2PostStartJs),
    s2PostEndStr: isoDate(s2PostEndJs),

    preDays: Math.round((preEndJs - preStartJs) / 86400000),

    s1PostDays: Math.round((s1PostEndJs - s1PostStartJs) / 86400000),
    s2PostDays: Math.round((s2PostEndJs - s2PostStartJs) / 86400000)
  };
}


// 4. 单个时段：SAR + 光学 伪标签与训练样本
var FEATURE_NAMES = [
  'VV', 'VH', 'VV_diff', 'VH_diff', 'VV_ratio',
  'NDVI', 'MNDWI', 'DEM', 'slope', 'S2_Valid'
];

// 汇总表的基础字段（每个时段一行）
function summaryBase(ev, w, avail, s2Source) {
  return {
    event_id: ev.name,
    year: ev.year,
    storm_start_bj: ev.start,
    storm_end_bj: ev.end,
    pre_window_utc: w.preStartStr + ' ~ ' + w.preEndStr,
    // post_window_utc / post_days 表示「Sentinel-1 后窗口」
    post_window_utc: w.s1PostStartStr + ' ~ ' + w.s1PostEndStr,
    pre_days: w.preDays,
    post_days: w.s1PostDays,
    // Sentinel-2 后窗 = S2_POST_PAD_DAYS(7) 天（个别事件可用 s2PostEnd 改写），单独记两列
    s2_post_window_utc: w.s2PostStartStr + ' ~ ' + w.s2PostEndStr,
    s2_post_days: w.s2PostDays,
    // 光学合成口径，便于跨口径区分
    s2_index_stat: S2_INDEX_STAT,
    area: ev.area,
    rain_ref_mm: ev.rainRefMM,
    rainfall: ev.rain,
    s1_pre_count: avail.s1_pre_count,
    s1_post_count: avail.s1_post_count,
    s2_source: s2Source,
    s2_count: avail.s2_sr_count + avail.s2_l1c_count,
    n_flood_px: null,
    n_nonflood_px: null,
    n_high_flood_px: null,
    n_medium_flood_px: null,
    n_high_nonflood_px: null,
    n_medium_nonflood_px: null,
    s2_valid_px: null,
    // S2 光学覆盖质控（跳过的时段也保留列）
    n_valid_px: null,
    s2_cover_valid_frac: null,
    high_flood_share: null,
    s2_qc_flag: null,
    sample_count: null,
    status: 'SKIPPED_NO_S1'
  };
}

function buildEvent(ev) {
  var roi = ev.roi || DEFAULT_ROI;
  var geom = roi.geometry();
  var w = eventWindows(ev);

  // ----------------------------------------------------------
  // 4.1 Sentinel-1（事件前 / 事件后）
  // ----------------------------------------------------------
  function getS1Collection(start, end) {
    return ee.ImageCollection('COPERNICUS/S1_GRD')
      .filterBounds(roi)
      .filterDate(start, end)
      .filter(ee.Filter.eq('instrumentMode', 'IW'))
      .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VV'))
      .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VH'))
      .select(['VV', 'VH']);
  }

  var s1preCol = getS1Collection(w.preStart, w.preEnd);
  // S1 用 5 天搜索窗口（S2 后窗为 7 天，两者结束时间也可各自显式指定）
  var s1postCol = getS1Collection(w.s1PostStart, w.s1PostEnd);

  // ----------------------------------------------------------
  // 4.2 Sentinel-2（L2A 优先，窗口内为 0 景时回退 L1C；另加云量过滤）
  //   同时取 L2A 与 L1C 两套集合：早年份没有 L2A 产品，只有回退到 L1C 才能拿到光学影像。
  // ----------------------------------------------------------
  // 两档云掩膜：QA60 / QA60 ∧ SCL（更严，仅 L2A 有 SCL）
  function maskS2(image, useScl) {
    var qa = image.select('QA60');
    var clear = qa.bitwiseAnd(1 << 10).eq(0)
      .and(qa.bitwiseAnd(1 << 11).eq(0));
    if (useScl) {
      var scl = image.select('SCL');
      var bad = scl.eq(1).or(scl.eq(3)).or(scl.eq(8))
        .or(scl.eq(9)).or(scl.eq(10)).or(scl.eq(11));
      clear = clear.and(bad.not());
    }
    return image.updateMask(clear);
  }

  // 逐景的 S2 有效性指示带（云掩膜后该景是否仍有观测，0/1）。
  //   主流程（s2IdxCol）与"越界尾段诊断"共用同一写法，避免两处口径漂移。
  function s2ValidBand(im) {
    return im.select('B3').mask().unmask(0).gt(0).rename('S2_Valid');
  }

  function getS2Collection(id, useScl) {
    return ee.ImageCollection(id)
      .filterBounds(roi)
      // 只取事件结束后 S2_POST_PAD_DAYS(7) 天（个别事件可用 s2PostEnd 改写）：
      //   云量过滤与云掩膜都在这里做，保证后续 s2IdxCol 只处理有效观测。
      .filterDate(w.s2PostStart, w.s2PostEnd)
      .filter(ee.Filter.lte('CLOUDY_PIXEL_PERCENTAGE', S2_MAX_CLOUD))
      .map(function (im) { return maskS2(im, useScl); });
  }

  // L2A 才有 SCL；L1C 一律退回 QA60
  var useSclSr = (S2_CLOUD_MASK === 'SCL_AND_QA60');
  var s2srCol = getS2Collection('COPERNICUS/S2_SR_HARMONIZED', useSclSr);
  var s2l1cCol = getS2Collection('COPERNICUS/S2_HARMONIZED', false);

  // ----------------------------------------------------------
  // 4.3数据可用性检查（每个时段单独检查一次，缺 S1 的时段跳过）
  var avail = ee.Dictionary({
    s1_pre_count: s1preCol.size(),
    s1_post_count: s1postCol.size(),
    // 日期统一带北京时时刻，便于判断某景在事件前还是事件后
    s1_pre_dates: s1preCol.aggregate_array('system:time_start')
      .map(fmtBjDateTime),
    s1_post_dates: s1postCol.aggregate_array('system:time_start')
      .map(fmtBjDateTime),
    // 后窗口里真正晚于事件结束的影像：=0 说明后时相不代表洪水状态
    s1_post_after_count: s1postCol
      .filterDate(ee.Date(bjToUTC(ev.end)), w.s1PostEnd).size(),
    s1_post_after_dates: s1postCol
      .filterDate(ee.Date(bjToUTC(ev.end)), w.s1PostEnd)
      .aggregate_array('system:time_start').map(fmtBjDateTime),
    s2_sr_count: s2srCol.size(),
    s2_l1c_count: s2l1cCol.size(),
    // S2 也打印日期：光学证据取自后窗口的哪几天
    s2_sr_dates: s2srCol.aggregate_array('system:time_start')
      .map(fmtBjDateTime),
    s2_l1c_dates: s2l1cCol.aggregate_array('system:time_start')
      .map(fmtBjDateTime)
  }).getInfo();

  // 允许事件表强制指定 S2 源：ev.s2Source = 'L1C' / 'L2A'（不写则按"L2A 优先"自动选择）
  //   需要这个开关的原因：窗口内只要出现**个别** L2A 景，整场就会被换到另一套辐射口径；
  //   若这些 L2A 景在窗口内几乎全无效，覆盖率与 High Flood 会整体塌掉。
  //   "个别景把整场拖走"的情况必须能手工压回。
  var s2Source = 'NONE';
  var s2Col = s2srCol;
  var forcedS2 = ev.s2Source ? String(ev.s2Source).toUpperCase() : null;
  if (forcedS2 === 'L1C') {
    s2Source = 'S2_HARMONIZED(L1C/TOA)';
    s2Col = s2l1cCol;
    print('S2 数据源被事件表强制指定为 L1C（本窗口 L2A 景数 = '
      + avail.s2_sr_count + '）');
  } else if (forcedS2 === 'L2A') {
    s2Source = 'S2_SR_HARMONIZED(L2A)';
    s2Col = s2srCol;
    print('S2 数据源被事件表强制指定为 L2A（本窗口 L1C 景数 = '
      + avail.s2_l1c_count + '）');
  } else if (avail.s2_sr_count > 0) {
    s2Source = 'S2_SR_HARMONIZED(L2A)';
    s2Col = s2srCol;
  } else if (avail.s2_l1c_count > 0) {
    s2Source = 'S2_HARMONIZED(L1C/TOA)';
    s2Col = s2l1cCol;
  }
  // 强制指定的源若在本窗口内一景都没有，明确报出来（否则后面只会得到空集合、静默失败）
  if (forcedS2 && s2Col.size().getInfo() === 0) {
    print('⚠ ' + ev.name + '：事件表强制指定的 S2 源（' + forcedS2
      + '）在本窗口内 0 景，请改回自动选择或调整窗口。');
  }

  print('────────── ' + ev.name + '（' + ev.year + '）──────────');
  print('暴雨时段(北京时): ' + ev.start + ' ~ ' + ev.end + ' | ' + ev.area);
  print('影像窗口(UTC): 事件前 ' + w.preStartStr + ' ~ ' + w.preEndStr
    + '（' + w.preDays + '天）');
  print('  S1 后窗 ' + w.s1PostStartStr + ' ~ ' + w.s1PostEndStr
    + '（' + w.s1PostDays + '天，搜索窗口；实际合成 = 窗口内最早 S1 之后 8 天，受窗口封顶）');
  print('  S2 后窗 ' + w.s2PostStartStr + ' ~ ' + w.s2PostEndStr
    + '（' + w.s2PostDays + '天；常规 ' + S2_POST_PAD_DAYS
    + ' 天，被 s2PostEnd 改写的事件按事件表取值；光学口径 = 逐景指数取 '
    + S2_INDEX_STAT + '）');
  print('数据可用性:', avail);
  print('S2 数据源: ' + s2Source);
  // 说明本场实际用的云掩膜（L1C 无 SCL → 即使开关打开也只能用 QA60）
  print('S2 云掩膜: ' + S2_CLOUD_MASK
    + ((S2_CLOUD_MASK === 'SCL_AND_QA60')
      ? ((s2Source.indexOf('L1C') !== -1)
        ? '（本场走 L1C，无 SCL → 实际只用 QA60）'
        : '（QA60 ∧ SCL，更严）')
      : '（QA60，原口径）'));

  // 连带风险：S2 后窗内一景都没有 → 没有光学水体证据，
  //   High Flood 必为 0、SAR 候选全部落进 Medium Flood、High Non-Flood 也取不到样本。
  //   出现这条警告时，给该事件手工指定 s2PostStart / s2PostEnd 调窗口，或核对事件表里的时间。
  if (avail.s2_sr_count === 0 && avail.s2_l1c_count === 0) {
    print('⚠ ' + ev.name + '：S2 后窗口 ' + w.s2PostStartStr + ' ~ '
      + w.s2PostEndStr + ' 内没有可用影像 → 该时段没有光学水体证据，'
      + 'High Flood 会是 0，SAR 候选全部落入 Medium Flood。');
    print('   建议：为该事件手工指定 s2PostStart / s2PostEnd，或核对事件表里的起止时间。');
  }

  // 后时相审计：后窗口有影像、但没有一景晚于事件结束
  if (avail.s1_post_after_count === 0 && avail.s1_post_count > 0) {
    print('⚠ ' + ev.name + '：后窗口内有 ' + avail.s1_post_count
      + ' 景 S1，但全部早于/等于事件结束 → 后时相不代表洪水状态，'
      + '该时段伪标签不可靠。');
    print('   建议：为该事件手工指定 postStart/postEnd（把搜索窗挪到事件结束之后），'
      + '或增大 S1_POST_PAD_DAYS。');
  }

  if (avail.s1_pre_count === 0 || avail.s1_post_count === 0) {
    print('⚠ ' + ev.name + '：事件前或事件后窗口内没有 S1 影像，跳过该时段'
      + '（可增大 S1_POST_PAD_DAYS 或调整窗口后重跑）。');
    return {
      name: ev.name,
      skipped: true,
      summary: summaryBase(ev, w, avail, s2Source),
      samples: ee.FeatureCollection([])
    };
  }

  // ----------------------------------------------------------
  // 4.4 SAR 时相合成与变化特征
  // ----------------------------------------------------------
  // 前时相同样过滤填充值：前窗两条轨道景数不等，某些像元可能只有一条轨道有数据，
  //   不过滤的话 median 会被填充值污染，vv_diff 反而不准。
  var s1_pre = s1preCol.map(dropFill).median().clip(roi);

  var vv_pre = s1_pre.select('VV').rename('VV_pre');
  var vh_pre = s1_pre.select('VH').rename('VH_pre');

  // 后时相合成跨度：从后窗内最早一景起算 8 天，跨 orbit 40 与 113 两条轨道，掩膜取并集才能盖满研究区。
  //   数据源是 5 天搜索窗内的集合，所以 8 天在此被窗口本身封顶，实际跨度 = 窗口内剩余的天数，
  //   即"窗口里有几景就用几景"，不会取到窗口之外的数据。
  var t0 = ee.Date(s1postCol.aggregate_min('system:time_start'));
  var post8 = s1postCol
    .filterDate(t0, t0.advance(8, 'day'))
    .map(dropFill);

  // 逐景去偏（DEBIAS_MODE = 'perImage'）
  //   每景各自减掉"它相对前窗基线的中位偏移"。同一事件内不同轨道（orbit 40 / 113）的背景偏移
  //   并不相同，只扣一个全局中位数会在两条轨道覆盖区之间残留系统偏差：一侧偏亮（洪涝低估）、
  //   另一侧偏暗（洪涝高估），形成沿轨道的条纹。逐景扣完再合成才在空间上一致。
  function debiasOne(im) {
    var dv = im.select('VV').subtract(vv_pre);
    var dh = im.select('VH').subtract(vh_pre);
    var ov = ee.Number(dv.reduceRegion({
      reducer: ee.Reducer.median(), geometry: geom,
      scale: SAMPLE_SCALE, bestEffort: true, maxPixels: 1e10}).values().get(0));
    var oh = ee.Number(dh.reduceRegion({
      reducer: ee.Reducer.median(), geometry: geom,
      scale: SAMPLE_SCALE, bestEffort: true, maxPixels: 1e10}).values().get(0));
    // 把这一景自己的偏移记在属性里：其它模式也要靠它统计"偏移离散度"（QC 指标）
    // 【坑】image 的算术运算（subtract）会丢掉原有属性，连 system:time_start 也丢，
    //   所以诊断表要用的时间和轨道必须在这里显式带成自定义属性。
    return im.subtract(ee.Image.constant([ov, oh]))    // 波段顺序 [VV, VH]，逐波段扣自己的偏移
      .set('vv_off_db', ov).set('vh_off_db', oh)
      .set('t_bj', ee.Date(im.get('system:time_start'))
        .advance(TZ_OFFSET_HOURS, 'hour').format('MM-dd HH:mm'))
      .set('orbit', im.get('relativeOrbitNumber_start'));
  }

  // 原始合成：绝对后向散射特征（VV / VH / VV_ratio）继续用它，保持物理可解释
  var s1_post = post8.median().clip(roi);

  var vv_post = s1_post.select('VV').rename('VV');
  var vh_post = s1_post.select('VH').rename('VH');

  // 逐景去偏的结果：'perImage' 用它的合成做差值；三种模式都算，其它模式只用它带的偏移做 QC
  var postCorrCol = post8.map(debiasOne);
  var postCorr = postCorrCol.median();
  var vv_post_c = (DEBIAS_MODE === 'perImage') ? postCorr.select('VV') : vv_post;
  var vh_post_c = (DEBIAS_MODE === 'perImage') ? postCorr.select('VH') : vh_post;

  //前后时相同时有效的像元（避免把“无 SAR 数据”当成稳定区/非洪涝）
  var s1Valid = vv_pre.mask().and(vh_pre.mask())
    .and(vv_post.mask()).and(vh_post.mask())
    .unmask(0);

  var vv_diff = vv_post_c.subtract(vv_pre).rename('VV_diff');
  var vh_diff = vh_post_c.subtract(vh_pre).rename('VH_diff');

  // 场景级偏移：测量并扣除
  //   'global'   ：扣的就是这个整幅偏移；
  //   'perImage' ：扣的是"逐景校正之后剩下的残差"——逐景校正已处理掉轨道间的差异，这里只是
  //                小幅微调，目的是让 VV_diff / VH_diff 的中位数彻底回到 0，不会重现"沿轨道条纹"。
  //   summary 里的 vv_offset_db / vh_offset_db 记录被扣掉的量，便于跨事件比较。
  var vvOff = ee.Number(0);
  var vhOff = ee.Number(0);
  if (DEBIAS_MODE !== 'none') {
    vvOff = ee.Number(vv_diff.updateMask(s1Valid).reduceRegion({
      reducer: ee.Reducer.median(), geometry: geom, scale: SAMPLE_SCALE,
      bestEffort: true, maxPixels: 1e10}).values().get(0));
    vhOff = ee.Number(vh_diff.updateMask(s1Valid).reduceRegion({
      reducer: ee.Reducer.median(), geometry: geom, scale: SAMPLE_SCALE,
      bestEffort: true, maxPixels: 1e10}).values().get(0));
    vv_diff = vv_diff.subtract(vvOff).rename('VV_diff');
    vh_diff = vh_diff.subtract(vhOff).rename('VH_diff');
  }

  // dB 先转线性功率再相除；
  var vv_ratio = vv_post.expression('pow(10, b(0) / 10)')
    .divide(vv_pre.expression('pow(10, b(0) / 10)'))
    .rename('VV_ratio');

  // 新增水体判定同时要求：事件前非水 + 事件后为水 + 相对下降超阈值。
  // 这样可排除“事件前已经是水体、仅因风场/粗糙度变化使 vv_diff 继续变负”的像元。
  var sarFlood = vv_diff.lt(VV_THRESHOLD)
    .and(vh_diff.lt(VH_THRESHOLD))
    .and(vv_pre.gt(VV_PRE_NONWATER_TH))
    .and(vh_pre.gt(VH_PRE_NONWATER_TH))
    .and(vv_post_c.lt(VV_POST_WATER_TH))
    .and(vh_post_c.lt(VH_POST_WATER_TH))
    .rename('SAR_Flood');

  // 洪水候选同样用 s1Valid 约束，只有前后都有观测的像元才可能被判为洪水
  var sarFlood01 = sarFlood.unmask(0).and(s1Valid);

 
  //   var vvThreshold = -4.0;  var vhThreshold = -3.5;

 
  // 4.5 光学证据（逐景算指数 → 时间维取统计量）
  // ----------------------------------------------------------

  // 逐景先算指数，再在时间维取统计量（S2_INDEX_STAT = 'max' / 'median'）：
  //   每景输出 [NDVI, MNDWI, S2_Valid]；S2_Valid 是该景"云掩膜后仍有观测"的 0/1 指示带。
  //   S2_Valid 只作为逐景指示收集，最终**恒取 max**（见下），
  //     含义 = "窗口内至少有一次有效观测"。
  var s2IdxCol = s2Col.map(function (im) {
    var valid = s2ValidBand(im);
    return im.normalizedDifference(['B8', 'B4']).rename('NDVI')
      .addBands(im.normalizedDifference(['B3', 'B11']).rename('MNDWI'))
      .addBands(valid.rename('S2_Valid'));
  });

  // 空集合守卫：窗内一景 S2 都没有时，s2IdxCol 为空集合，
  //   max() / median() 会返回"零波段"影像，随后的 select / rename / unmask / 归约都会因波段数不符报错
  //   （与 4.5b 尾段诊断同一类报错）。此时按"无有效光学观测"处理：s2Valid 全 0，
  //   MNDWI / NDVI 用全 0 单波段图占位，下游一律经 s2Valid 掩膜，等价于整幅无光学证据。
  //   判据跟着上面选定的源走：被强制指定 L1C/L2A 时，只看该源在本窗内的景数。
  var s2Any = (forcedS2 === 'L1C') ? (avail.s2_l1c_count > 0)
    : (forcedS2 === 'L2A') ? (avail.s2_sr_count > 0)
    : (avail.s2_sr_count > 0 || avail.s2_l1c_count > 0);

  // MNDWI 按 S2_INDEX_STAT 取时间维统计量；S2_Valid 不参与该统计量。
  //   （s2Idx 里仍带一条 S2_Valid 带，该带不参与指数统计量，有效性统一走下面的 max 口径。）
  //   NDVI 不走这里、单独取逐景中位（见下），因此 S2_INDEX_STAT 只作用于 MNDWI。
  var s2Idx = s2Any
    ? ((S2_INDEX_STAT === 'median') ? s2IdxCol.median() : s2IdxCol.max()).clip(roi)
    : ee.Image(0);

  // 有效覆盖与统计量解耦
  //   若直接 `s2Idx.select('S2_Valid')`，0/1 指示带会跟着一起被 median 折叠：
  //     "窗口内至少 1 景有效" 被悄悄变成 "超过一半的景有效"，同一批影像的有效覆盖凭空下降。
  //   覆盖率一掉，SAR 洪水候选就大批落入 Medium Flood（面积虚涨）、非洪涝类同步漂移，
  //   于是 S2_INDEX_STAT='median' 的对照会同时改变"口径"和"覆盖"两个变量，无法归因。
  //   恒取 max 之后：无论统计量切到哪一档，s2_valid_px 与 Medium 两类都保持一致。
  //   （空集合时同样走上面的 s2Any 占位分支，s2Valid 全 0。）
  var s2Valid = s2Any
    ? s2IdxCol.select('S2_Valid').max().unmask(0).gt(0).rename('S2_Valid')
    : ee.Image(0).rename('S2_Valid').gt(0);
  // NDVI 与 MNDWI 解耦：NDVI 取窗口内逐景中位，MNDWI 仍走上面的 s2Idx（S2_INDEX_STAT）。
  //   若两者同用 max，植被淹没分支的 ndvi 会被窗口内最绿的一景抬高，
  //   使 opticalFloodVeg 的条件更容易满足、High Flood 虚涨。
  //   空集合时同样给全 0 单波段占位（下游都经 s2Valid 掩膜，占位值不会进入判定）
  var ndvi = s2Any
    ? s2IdxCol.select('NDVI').median().clip(roi).rename('NDVI')
    : ee.Image(0).rename('NDVI');
  var mndwi = s2Any
    ? s2Idx.select('MNDWI').rename('MNDWI')
    : ee.Image(0).rename('MNDWI');

  // 后时相真彩色合成（B4/B3/B2 逐波段 median），只用于 Map 目视
  //   数据源 s2Col：已经过整景云量筛与 maskS2 掩膜，与上面两个指数的空间掩膜同源。
  //   取 median 而不是 S2_INDEX_STAT 的 max：彩色图要的是窗口内的典型地表，
  //   逐景最大会把云边与水面提亮成一片高反，反而看不清洪泛范围。
  //   像元在某一景被云掩掉时该景无值，median 自动只用有值的景；全被掩掉则透明。
  //   窗内 S2 一景都没有时 s2Col 为空集合，median() 得不到波段会让 addLayer 报错，
  //   故先给一张全透明的三波段空图兜底（三波段才能对上 addLayer 的 bands 参数）。
  var s2TrueColor = ee.Image.constant([0, 0, 0]).rename(['R', 'G', 'B'])
    .mask(ee.Image(0));
  if (s2Any) {
    s2TrueColor = s2Col.select(['B4', 'B3', 'B2']).median().clip(roi)
      .rename(['R', 'G', 'B']);
  }

  // ----------------------------------------------------------
  // 4.5b S2 后窗"越界尾段"的晴空贡献诊断（只对与后一场暴雨重叠的事件跑）
  //   问题：本场 S2 后窗若伸进后面某场暴雨，逐景 max 会把后一场的水并进本场标签，所以"最好截掉"；
  //     但若尾段恰好是窗口里唯一的晴空观测，截完就没有光学证据了（High Flood = 0，标签退化为纯 SAR）。
  //   判据：不是 s2_count（那只是集合大小，L2A/L1C 各算一遍），而是
  //     "整窗有效像元里有多少只在尾段有效" = n_tail_excl（截掉就丢的量）。
  //   判读（与 s2_valid_px 同口径：sum 面积加权、scale = SAMPLE_SCALE）：
  //     n_tail_excl / n_window 很小 → 尾段没带来新的晴空观测，可以安全截到后一场起点之前；
  //     明显偏大                  → 不要截，把两场合并为一场。
  //   参考阈值 5%：低于它，截断造成的光学证据损失可忽略。
  // ----------------------------------------------------------
  if (S2_TAIL_DIAG) {
    var tailHits = s2WindowOverlapHits(ev);
    if (tailHits.length > 0) {
      var tailHit = tailHits[0];                       // EVENTS 按时间排序 → 最近的一场
      var tailCutJs = new Date(tailHit.startMs);       // 后一场暴雨起点（UTC）
      var tailHeadCol = s2Col.filterDate(w.s2PostStart, ee.Date(tailCutJs));
      var tailCol = s2Col.filterDate(ee.Date(tailCutJs), w.s2PostEnd);
      // 空集合守卫：ImageCollection.max() 遇到空集合不抛错，而是返回一张"零波段"影像，
      //   随后的 .unmask(0) 会因两侧波段数不等而报
      //   "Image.unmask: If one image has no bands, the other must also have no bands. Got 0 and 1"。
      //   尾段为空恰恰是"截断无损"的最理想情形（n_tail_excl = 0），必须先判集合大小再取 max。
      var tailHeadValid = tailHeadCol.size().getInfo() > 0
        ? tailHeadCol.map(s2ValidBand).select('S2_Valid').max().unmask(0).gt(0)
        : ee.Image(0).rename('S2_Valid').gt(0);
      var tailValid = tailCol.size().getInfo() > 0
        ? tailCol.map(s2ValidBand).select('S2_Valid').max().unmask(0).gt(0)
        : ee.Image(0).rename('S2_Valid').gt(0);
      var tailDiag = ee.Image.cat([
        s2Valid.toInt().rename('n_window'),                                 // 整窗并集
        tailHeadValid.toInt().rename('n_head'),                             // 截断后剩下的并集
        tailValid.toInt().rename('n_tail'),                                 // 尾段并集
        tailValid.and(tailHeadValid.not()).toInt().rename('n_tail_excl'),   // 只在尾段有效（截掉就丢）
        tailHeadValid.and(tailValid.not()).toInt().rename('n_head_excl')    // 只在截断段有效
      ]).reduceRegion({
        reducer: ee.Reducer.sum(), tileScale: 8, geometry: geom,
        scale: SAMPLE_SCALE, bestEffort: true, maxPixels: 1e10
      }).getInfo() || {};
      var nWindowValid = tailDiag.n_window || 0;
      var nHeadValid = tailDiag.n_head || 0;
      var nTailExcl = tailDiag.n_tail_excl || 0;
      var tailExclShare = (nWindowValid > 0) ? (nTailExcl / nWindowValid) : 0;
      print(ev.name + ' 的 S2 后窗越界尾段诊断（与 ' + tailHit.name
        + ' 重叠 ' + tailHit.overlapDays.toFixed(1) + ' 天；尾段起点 = '
        + tailHit.startStr + ' 北京时 / ' + isoDate(tailCutJs) + ' UTC）：');
      print('   整窗 ' + w.s2PostStartStr + ' ~ ' + w.s2PostEndStr
        + ' 有效像元 = ' + nWindowValid
        + ' | 截到后一场起点之前 = ' + nHeadValid
        + ' | 只在尾段有效（截掉就丢）= ' + nTailExcl
        + '（占整窗 ' + (tailExclShare * 100).toFixed(1) + '%）'
        + ' | 尾段总有效 = ' + (tailDiag.n_tail || 0));
      if (tailExclShare > 0.05) {
        print('   → 结论：不要截。尾段贡献超过 5% 的晴空观测，截掉会让本场失去光学证据、'
          + '标签退化成纯 SAR 推断（NO_OPTICAL）；要么保持现状，要么把两场合并为一场。');
      } else {
        print('   → 结论：可以截。尾段几乎没带来新的晴空观测，'
          + '给本场指定 s2PostEnd = （后一场暴雨起点之前）即可消除标签混叠。');
      }
    }
  }

  var opticalFlood = mndwi.gt(MNDWI_THRESHOLD).unmask(0).and(s2Valid)
    .rename('Optical_Flood');
  // 植被覆盖区淹没的光学分支（只在 High Flood 里用，见 4.7）
  //   与 opticalFlood 互斥（一个 > MNDWI_THRESHOLD，一个 ≤），合起来覆盖"光学上像水"的全部情形。
  //   注意：DIAG 分支的 sensCommon 仍用 opticalFlood，不跟着放宽，否则诊断表与历史不可比。
  var opticalFloodVeg = mndwi.lte(MNDWI_THRESHOLD)
    .and(ndvi.gte(NDVI_VEG_FLOOD_TH))
    .unmask(0).and(s2Valid)
    .rename('Optical_Flood_Veg');
  var opticalFloodUsed = opticalFlood.or(opticalFloodVeg);

  // 口径提醒：逐景取 max 之后 MNDWI 整体上移，"非水体"（MNDWI < 0）这一条件更难满足，
  //   负样本（尤其 High Non-Flood）会明显减少——那些"窗口内出现过水体信号"的像元会退出训练集，
  //   属于口径变化带来的预期副作用，跨版本比面积/样本数时要一并考虑。

  // ----------------------------------------------------------
  // 4.6 DEM / 坡度 / JRC 永久水体
  // ----------------------------------------------------------
  var dem = ee.Image('USGS/SRTMGL1_003').clip(roi).rename('DEM');
  var slope = ee.Terrain.slope(dem).rename('slope');
  var lowSlope = slope.lt(SLOPE_LIMIT).unmask(0);

  var jrc = ee.Image('JRC/GSW1_4/GlobalSurfaceWater')
    .select('occurrence')
    .clip(roi)
    .rename('JRC_occurrence');
  var permanentWater = jrc.gt(PERMANENT_WATER_TH).unmask(0);
  var nonPermanentWater = permanentWater.eq(0);

  // ----------------------------------------------------------
  // 4.7 伪标签：High / Medium Flood
  // ----------------------------------------------------------
  var highConfidenceFlood = sarFlood01
    .and(opticalFloodUsed)   // 由 opticalFlood 放宽为 opticalFlood ∨ opticalFloodVeg
    .and(nonPermanentWater)
    .and(lowSlope)
    .rename('HighConfidenceFlood');

  var mediumConfidenceFlood = sarFlood01
    .and(s2Valid.not())
    .and(nonPermanentWater)
    .and(lowSlope)
    .rename('MediumConfidenceFlood');

  var highFlood01 = highConfidenceFlood.unmask(0);
  var mediumFlood01 = mediumConfidenceFlood.unmask(0);

  // ----------------------------------------------------------
  // 4.8 SAR 稳定区（相对全 ROI 差值中位数 ± tolerance）
  //   本区产出 vvMedian / vhMedian / sarStable01，只作诊断输出（`return` 里的
  //   sarStable 键、以及在面板外自查"稳定像元占比"时使用），不参与标签判定。
  //   语义注意：|vv_diff − 中位| < 1.5 筛的是"这一景没采到洪峰"，与"没被淹"只是相关
  //   不是因果（S1 重访 12 天、洪水持续 2–5 天），不宜当作非洪涝判据。
  // ----------------------------------------------------------
  var vvMedian = ee.Number(
    vv_diff.updateMask(s1Valid).reduceRegion({
      reducer: ee.Reducer.median(),
      geometry: geom,
      scale: SAMPLE_SCALE,
      bestEffort: true,
      maxPixels: 1e10
    }).get('VV_diff')
  );
  var vhMedian = ee.Number(
    vh_diff.updateMask(s1Valid).reduceRegion({
      reducer: ee.Reducer.median(),
      geometry: geom,
      scale: SAMPLE_SCALE,
      bestEffort: true,
      maxPixels: 1e10
    }).get('VH_diff')
  );

  var vvStable = vv_diff.subtract(vvMedian).abs().lt(STABLE_TOLERANCE);
  var vhStable = vh_diff.subtract(vhMedian).abs().lt(STABLE_TOLERANCE);
  var sarStable01 = vvStable.unmask(0).and(vhStable.unmask(0))
    .and(s1Valid)
    .rename('SAR_Stable');

  // ----------------------------------------------------------
  // 4.9 伪标签：High / Medium Non-Flood（与洪水类互斥）
  //   负类判据是两条互不约束的**绝对量级**路径，取「或」：
  //     pathPreWater     = 事件前已在 VV/VH 水体量级（本来就不是"新增洪涝"）
  //     pathPostNotWater = 事件后在 VV/VH 非水体量级（没到水体量级就不是洪涝）
  //   不用 sarStable01 的理由：|vv_diff − 中位| < 1.5 筛的是"这一景没采到洪峰"，
  //   不是"没被淹"，与洪涝与否只是相关不是因果；按它判负类会把变化很大但都不成水
  //   的像元（如 vv_pre=−5 → vv_post=−10、vv_pre=−18 → vv_post=−22）排除在负类外。
  //   阈值：两条路径各修一条轴，交叉引用对侧常量——
  //     pathPreWater     VV 用 VV_PRE_NONWATER_TH(-15)、VH 用 VH_POST_WATER_TH(-23)
  //     pathPostNotWater VV 用 VV_POST_WATER_TH(-15)、VH 用 VH_PRE_NONWATER_TH(-23)
  //   两侧同为 −15 / −23，故正负在两条轴上严格互补：
  //     pathPreWater    要 vv_pre  < −15，sarFlood01 要 vv_pre  > −15 → 互斥
  //     pathPostNotWater 要 vv_post_c > −15，sarFlood01 要 vv_post_c < −15 → 互斥
  //   口径：pre 侧用 raw（vv_pre 无去偏版本，去偏只作用于 post 侧），
  //   post 侧用 vv_post_c / vh_post_c（与正类 sarFlood01 同源）。
  //   注意交叉引用：若只改一侧常量，两条路径的配对会重新分叉。
  // ----------------------------------------------------------
  var pathPreWater = vv_pre.lt(VV_PRE_NONWATER_TH)
    .and(vh_pre.lt(VH_POST_WATER_TH));
  var pathPostNotWater = vv_post_c.gt(VV_POST_WATER_TH)
    .and(vh_post_c.gt(VH_PRE_NONWATER_TH));

  // 负类 SAR 核：两条路径取或，且必须有 S1 观测（绝对量级判定离不开 SAR）。
  var negSarCore = pathPreWater.or(pathPostNotWater).unmask(0).and(s1Valid);

  // High Non-Flood 的光学项与 SAR 路径配对（不再与 SAR 项并列取"且"）：
  //   pathPreWater     → 光学也判水（MNDWI > 0.2）："事件前就是水面"两套传感器一致；
  //   pathPostNotWater → 光学也判干（MNDWI < 0.2）："事件后未成水"两套传感器一致。
  //   post 侧门槛是 MNDWI < 0.2（= MNDWI_THRESHOLD），与 pre 侧的 MNDWI > 0.2 在光学轴上互补。
  //   mndwi 只在 s2Valid 内有意义，故先 updateMask(s2Valid) 再判，
  //   最后统一 unmask(0).and(s2Valid)：无 S2 处直接判否，交给 Medium 列承载。
  var mndwiW = mndwi.updateMask(s2Valid);
  var highNonFloodOptical = pathPreWater.and(mndwiW.gt(MNDWI_THRESHOLD))
    .or(pathPostNotWater.and(mndwiW.lt(MNDWI_THRESHOLD)))
    .unmask(0).and(s2Valid);

  // 与正类互斥由 negSarCore / highNonFloodOptical 的构造保证，不需要额外的 .not()：
  //   highFlood01 / mediumFlood01 都由 sarFlood01 再加条件得到（⊂ sarFlood01），
  //   而 sarFlood01 与 negSarCore 在 VV 两条轴上以同一常量严格互补。
  //   调阈值后的最终兜底仍在下面的 anyFlood01.not()。
  var highConfidenceNonFlood = negSarCore
    .and(highNonFloodOptical)
    .and(nonPermanentWater)
    .rename('HighConfidenceNonFlood');

  // Medium Non-Flood 不含任何光学项（它的定义就是"窗口内无 S2"）。
  var mediumConfidenceNonFlood = negSarCore
    .and(s2Valid.not())
    .and(nonPermanentWater)
    .rename('MediumConfidenceNonFlood');

  if (NONFLOOD_REQUIRE_LOWSLOPE) {
    highConfidenceNonFlood = highConfidenceNonFlood.and(lowSlope);
    mediumConfidenceNonFlood = mediumConfidenceNonFlood.and(lowSlope);
  }

  // 冲突保护：万一某像元同时进入正负类，优先保留洪水证据
  var anyFlood01 = highFlood01.or(mediumFlood01);
  var highNonFlood01 = highConfidenceNonFlood.unmask(0).and(anyFlood01.not());
  var mediumNonFlood01 = mediumConfidenceNonFlood.unmask(0)
    .and(anyFlood01.not()).and(highNonFlood01.not());

  // ----------------------------------------------------------
  // 4.10 最终 label 与置信度来源（含正负冲突保护 + conf 分带）
  // ----------------------------------------------------------
  var floodUsed = USE_MEDIUM_AS_FLOOD ? anyFlood01 : highFlood01;
  var nonFloodUsed = (USE_MEDIUM_NONFLOOD
    ? highNonFlood01.or(mediumNonFlood01)
    : highNonFlood01).and(floodUsed.not());

  var knownArea = floodUsed.or(nonFloodUsed);

  var label = ee.Image(0)
    .where(floodUsed, 1)
    .updateMask(knownArea)
    .rename('label');

  // conf_flood: 2 = High Flood, 1 = Medium Flood, 0 = 非洪涝
  // conf_nonflood: 2 = High Non-Flood, 1 = Medium Non-Flood, 0 = 非非洪涝
  var confFlood = ee.Image(0)
    .where(mediumFlood01, 1)
    .where(highFlood01, 2)
    .unmask(0)
    .rename('conf_flood');
  var confNonFlood = ee.Image(0)
    .where(mediumNonFlood01, 1)
    .where(highNonFlood01, 2)
    .unmask(0)
    .rename('conf_nonflood');

  // ----------------------------------------------------------
  // 4.11 特征栈（波段名与顺序是下游脚本的输入约定，不要改动）
  // ----------------------------------------------------------
  var featureStack = ee.Image.cat([
    vv_post.unmask(0),
    vh_post.unmask(0),
    vv_diff.unmask(0),
    vh_diff.unmask(0),
    vv_ratio.unmask(0),
    ndvi.unmask(0),
    mndwi.unmask(0),
    dem.unmask(0),
    slope.unmask(0),
    s2Valid.toFloat()
  ]).rename(FEATURE_NAMES).clip(roi);

  // label 保留掩膜 → Unknown 区域不会进入抽样
  var sampleImage = featureStack
    .addBands(label)
    .addBands(confFlood)
    .addBands(confNonFlood);

  // ----------------------------------------------------------
  // 4.12 每时段像元统计（一次 reduceRegion 取回全部计数）
  //   把各分类计数拼成多波段影像，一次求和取回，避免多次阻塞请求。
  // ----------------------------------------------------------
  var countImage = floodUsed.toInt().rename('n_flood')
    .addBands(nonFloodUsed.toInt().rename('n_nonflood'))
    .addBands(highFlood01.toInt().rename('n_high_flood'))
    .addBands(mediumFlood01.toInt().rename('n_medium_flood'))
    .addBands(highNonFlood01.toInt().rename('n_high_nonflood'))
    .addBands(mediumNonFlood01.toInt().rename('n_medium_nonflood'))
    .addBands(s2Valid.toInt().rename('n_s2valid'))
    // SAR 有效像元数（= 面积加权），作为 S2 覆盖率的分母，同一次 reduceRegion 取回
    .addBands(s1Valid.unmask(0).toInt().rename('n_valid'));

  var counts = countImage.reduceRegion({
    reducer: ee.Reducer.sum(),
    tileScale: 8,
    geometry: geom,
    scale: SAMPLE_SCALE,
    bestEffort: true,
    maxPixels: 1e10
  }).getInfo() || {};

  // ----------------------------------------------------------
  // 4.13某类像元不足时会硬抽，这里按各时段实际像元数动态取 min。
  // ----------------------------------------------------------
  var nFloodC = Math.round(Math.min(POINTS_PER_CLASS, counts.n_flood || 0));
  var nNonFloodC = Math.round(Math.min(POINTS_PER_CLASS, counts.n_nonflood || 0));

  var samples = ee.FeatureCollection([]);
  if (nFloodC > 0 && nNonFloodC > 0) {
    samples = sampleImage.stratifiedSample({
      numPoints: nFloodC + nNonFloodC,
      classBand: 'label',
      region: roi,
      scale: SAMPLE_POINT_SCALE,
      classValues: [0, 1],
      classPoints: [nNonFloodC, nFloodC],
      geometries: true,
      seed: SAMPLE_SEED,
      tileScale: 4
    });
  } else {
    print('⚠ ' + ev.name + '：正/负样本像元不足（flood='
      + nFloodC + ', nonflood=' + nNonFloodC + '），该时段跳过抽样。');
  }

  // 样本属性：带上事件标识，便于按时间段/年份筛选与分层验证
  //   （没有这些字段，多时段混在一个表里就分不清来源）
  samples = samples.map(function (f) {
    return f.set({
      event_id: ev.name,
      year: ev.year,
      storm_start_bj: ev.start,
      storm_end_bj: ev.end,
      area: ev.area
    });
  });

  var nSamples = ee.Number(samples.size()).getInfo();

  print('像元统计(scale=' + SAMPLE_SCALE + 'm):', counts);
  print('该时段结果: 洪涝 ' + (counts.n_flood || 0)
    + ' 像元 / 非洪涝 ' + (counts.n_nonflood || 0)
    + ' 像元 / 样本 ' + nSamples + ' 条（抽样尺度 '
    + SAMPLE_POINT_SCALE + 'm）| S2 有效像元 '
    + (counts.n_s2valid || 0));

  // QC 指标的两个量（都写进汇总表，各事件导出来一张表就能横向比）
  //   sensCommon：除 SAR 阈值以外的其余标签条件（与最终洪涝标签同一套，忽略 High/Medium 之分）
  var sensCommon = s1Valid.and(lowSlope).and(nonPermanentWater)
    .and(opticalFlood.or(s2Valid.not()));
  function nFloodAt(thr) {
    var candAt = vv_diff.lt(thr).and(vh_diff.lt(VH_THRESHOLD))
      .unmask(0).and(sensCommon);
    // 必须用 sum（与标签的 countImage.reduceRegion 口径一致）。
    // 注意两者的物理含义不同：sum 是"面积加权像元数"——部分覆盖的 100 m 像元按覆盖比例计入；
    //   而 count(selfMask()) 数的是"至少含一个洪水像元的网格数"，一个只覆盖极小部分的网格
    //   也被算作 1，结果会明显偏大，两者不可混用。
    return ee.Number(candAt.reduceRegion({
      reducer: ee.Reducer.sum(), geometry: geom,
      scale: SAMPLE_SCALE, bestEffort: true, maxPixels: 1e10}).values().get(0));
  }

  // ----------------------------------------------------------
  // 4.14 汇总行
  // ----------------------------------------------------------
  var summary = summaryBase(ev, w, avail, s2Source);
  summary.n_flood_px = counts.n_flood || 0;
  summary.n_nonflood_px = counts.n_nonflood || 0;
  summary.n_high_flood_px = counts.n_high_flood || 0;
  summary.n_medium_flood_px = counts.n_medium_flood || 0;
  summary.n_high_nonflood_px = counts.n_high_nonflood || 0;
  summary.n_medium_nonflood_px = counts.n_medium_nonflood || 0;
  summary.s2_valid_px = counts.n_s2valid || 0;
  // 覆盖率与去偏量写进汇总表，便于追溯（有效区占比、扣掉的偏移量）
  summary.s1_valid_cover = s1Valid.reduceRegion({
    reducer: ee.Reducer.mean(), geometry: geom, scale: 200,
    bestEffort: true, maxPixels: 1e9}).values().get(0);
  summary.debias_mode = DEBIAS_MODE;
  summary.vv_offset_db = vvOff;
  summary.vh_offset_db = vhOff;
  // 偏移离散度 = 后时相各景自身偏移的 max − min。
  //   >0.5 dB 说明两条轨道/日期的背景差得多，全局去偏不够用，该事件必须用 perImage。
  summary.offset_spread_db = ee.Number(postCorrCol.aggregate_max('vv_off_db'))
    .subtract(ee.Number(postCorrCol.aggregate_min('vv_off_db')));
  // 阈值敏感性：洪涝像元数在 -3.5 / -4.5 两档的比值（>1，越接近 1 越稳）
  var nSensLo = nFloodAt(-3.5);
  var nSensHi = nFloodAt(-4.5);
  summary.n_flood_at_m35 = nSensLo;
  summary.n_flood_at_m45 = nSensHi;
  summary.flood_sens_ratio = nSensLo.divide(nSensHi);
  // 面积口径：n_flood_px 用的 sum 本身就是"面积加权像元数"（部分覆盖按比例计入），
  //   乘 0.01 km² 即得面积。这里再用 pixelArea 直接算物理面积，二者互为校验，应该接近。
  //   valid_area_km2 是有效区（s1Valid = 1）的面积，作为占比的分母。
  summary.flood_area_km2 = floodUsed.unmask(0)
    .multiply(ee.Image.pixelArea()).divide(1e6)
    .reduceRegion({reducer: ee.Reducer.sum(), geometry: geom, scale: SAMPLE_SCALE,
      bestEffort: true, maxPixels: 1e10}).values().get(0);
  summary.valid_area_km2 = s1Valid.unmask(0)
    .multiply(ee.Image.pixelArea()).divide(1e6)
    .reduceRegion({reducer: ee.Reducer.sum(), geometry: geom, scale: SAMPLE_SCALE,
      bestEffort: true, maxPixels: 1e10}).values().get(0);
  summary.sample_count = nSamples;
  summary.status = (nSamples > 0) ? 'OK' : 'NO_SAMPLE';

  // ----------------------------------------------------------
  // 4.15 S2 光学覆盖质控（每场自动标记）
  //   两个量都在 JS 侧算（counts 已经从一次 reduceRegion 取回，不额外增加阻塞调用）：
  //     s2_cover_valid_frac = S2 有效像元 / SAR 有效像元
  //     high_flood_share    = High / (High + Medium)，正样本的"光学背书纯度"
  //   标记规则：
  //     NO_OPTICAL     —— 覆盖率 < 5%，或正样本 High 占比 = 0（标签退化成纯 SAR 推断）
  //     LOW_S2_COVER   —— 覆盖率 < 50%，或 High 占比 < 30%（光学证据明显不足）
  //     OK             —— 其余
  //   注：`status` 列只记运行状态（OK / NO_SAMPLE / SKIPPED_NO_S1），
  //       质控结果单独放 `s2_qc_flag`，两者互不覆盖。
  // ----------------------------------------------------------
  var nValidPx = counts.n_valid || 0;
  var nFloodTot = counts.n_flood || 0;
  var s2CoverFrac = (nValidPx > 0) ? (counts.n_s2valid || 0) / nValidPx : 0;
  var highFloodShare = (nFloodTot > 0) ? (counts.n_high_flood || 0) / nFloodTot : 0;

  summary.n_valid_px = nValidPx;
  summary.s2_cover_valid_frac = s2CoverFrac;
  summary.high_flood_share = highFloodShare;

  var noOptical = (nFloodTot > 0)
    && (s2CoverFrac < NO_OPTICAL_COVER || highFloodShare === 0);
  var lowS2Cover = (s2CoverFrac < LOW_S2_COVER_MIN)
    || (nFloodTot > 0 && highFloodShare < MIN_HIGH_FLOOD_SHARE);
  summary.s2_qc_flag = noOptical ? 'NO_OPTICAL' : (lowS2Cover ? 'LOW_S2_COVER' : 'OK');

  if (noOptical || lowS2Cover) {
    print('⚠ ' + ev.name + '：S2 光学证据不足（s2_qc_flag = ' + summary.s2_qc_flag + '）'
      + '—— S2 有效覆盖 ' + (s2CoverFrac * 100).toFixed(1) + '%（阈值 '
      + (LOW_S2_COVER_MIN * 100) + '%）、正样本 High 占比 '
      + (highFloodShare * 100).toFixed(1) + '%（阈值 ' + (MIN_HIGH_FLOOD_SHARE * 100)
      + '%）。该事件的正样本多为"无光学背书"的 Medium Flood，标签语义与光学双确认事件不同，'
      + '建议核实 S2 源/窗口（看上面的 s2_source / s2_count / s2_sr_date 打印）后重跑，或单独剔除。');
  }

  // ----------------------------------------------------------
  // 4.16 诊断输出（DIAG = true 时才跑）
  //   正式跑数据保持 false；复核单个事件时打开，看四项：
  //   (1) 逐景偏移一览  —— QC：有无偏移离群的景、两条轨道差多少
  //   (2) 5 档阈值敏感性 —— 论文稳健性表（比值已进 summary，这里是全表）
  //   (3) 参考期基线检验 —— 论证"背景漂移真实存在"，换研究区/换季节时重跑
  //   (4) 目视图层 —— 判断"去偏新增"像元的形态；三层是包含关系，一次只开一层看
  // ----------------------------------------------------------
  if (DIAG) {
    print(ev.name + ' 逐景偏移 [时间, 轨道, ΔVV]:', postCorrCol.map(function (im) {
      return ee.Feature(null, {
        t: im.get('t_bj'),
        orbit: im.get('orbit'),
        off_db: im.get('vv_off_db')
      });
    }));

    print(ev.name + ' VV 阈值敏感性（最终洪涝像元数）:', ee.FeatureCollection(
      [-3.0, -3.5, -4.0, -4.5, -5.0].map(function (t) {
        var candAt = vv_diff.lt(t).and(vh_diff.lt(VH_THRESHOLD))
          .unmask(0).and(sensCommon);
        return ee.Feature(null, {
          vv_thr: t,
          n_flood_px: candAt.reduceRegion({
            reducer: ee.Reducer.sum(), geometry: geom,
            scale: SAMPLE_SCALE, bestEffort: true, maxPixels: 1e10}).values().get(0)
        });
      })));

    print(ev.name + ' 参考期(无洪水)VV 中位差 [后一景 − 前一景]:', ee.FeatureCollection(
      s1preCol.aggregate_array('relativeOrbitNumber_start').distinct()
        .map(function (ob) {
          var col = s1preCol.filter(ee.Filter.eq('relativeOrbitNumber_start', ob))
            .sort('system:time_start');
          var early = ee.Image(col.first()).select('VV');
          var late = ee.Image(col.sort('system:time_start', false).first()).select('VV');
          return ee.Feature(null, {
            orbit: ob,
            n: col.size(),
            ref_median_diff_db: late.subtract(early).reduceRegion({
              reducer: ee.Reducer.median(), geometry: geom,
              scale: SAMPLE_SCALE, bestEffort: true, maxPixels: 1e10}).values().get(0)
          });
        })));

    var vvRaw = vv_diff.add(vvOff);
    var vhRaw = vh_diff.add(vhOff);
    var floodRawOnly = vvRaw.lt(VV_THRESHOLD).and(vhRaw.lt(VH_THRESHOLD))
      .unmask(0).and(s1Valid);
    Map.addLayer(floodRawOnly.selfMask(), {palette: ['yellow']}, '洪涝-不去偏');
    Map.addLayer(sarFlood01.selfMask(), {palette: ['red']}, '洪涝-去偏');
    // 新增像元数量少，zoom 到 12 级以上才看得清；
    // 需要更醒目可以自己加膨胀，例如 .focal_max(2)
    Map.addLayer(sarFlood01.and(floodRawOnly.not()).selfMask(),
      {palette: ['magenta']}, '去偏新增');
  }

  return {
    name: ev.name,
    skipped: false,
    summary: summary,
    samples: samples,
    featureStack: featureStack,
    label: label,
    highConfidenceFlood: highConfidenceFlood,
    mediumConfidenceFlood: mediumConfidenceFlood,
    highConfidenceNonFlood: highConfidenceNonFlood,
    mediumConfidenceNonFlood: mediumConfidenceNonFlood,
    sarFlood: sarFlood,
    sarStable: sarStable01,
    mndwi: mndwi,
    permanentWater: permanentWater,
    s2Valid: s2Valid,
    s1_pre: s1_pre,
    s1_post: s1_post,
    // 逐景去偏后的后时相合成：与 vv_post_c 同源（DEBIAS_MODE='perImage' 时
    // 直接就是它的来源），用于在 Map 上与 sarFlood 对照查看去偏效果。
    s1_post_c: postCorr.clip(roi),
    s2TrueColor: s2TrueColor
  };
}

// ============================================================================
// 把"本场 S2 后窗是否伸进后面某场暴雨"抽成一个可复用的小函数：
//   启动自检（下面 reportS2WindowOverlaps）用它打全表；buildEvent 里的
//   "越界尾段诊断"（4.5b）用同一条判定，避免两处各写一份、日后改一处忘一处。
//   返回 [] 或 [{name, startMs, startStr, overlapDays, s2StartMs, s2EndMs}, ...]
// ============================================================================
function s2WindowOverlapHits(ev) {
  var MS_DAY = 24 * 3600 * 1000;
  var aEnd = bjToUTC(ev.end).getTime();
  var aS2Start = ev.s2PostStart ? bjToUTC(ev.s2PostStart).getTime() : aEnd;
  var aS2End = ev.s2PostEnd ? bjToUTC(ev.s2PostEnd).getTime()
    : aEnd + S2_POST_PAD_DAYS * MS_DAY;
  var hits = [];
  for (var j = 0; j < EVENTS.length; j++) {
    var b = EVENTS[j];
    if (b.name === ev.name) continue;
    if (b.isControl) continue;      // 对照事件不是暴雨，不参与越界判定
    var bStart = bjToUTC(b.start).getTime();
    // 只关心"在本场结束之后、且落在本场 S2 后窗之内"的其它暴雨起点
    if (bStart > aEnd && bStart < aS2End) {
      hits.push({
        name: b.name,
        startMs: bStart,
        startStr: b.start,
        overlapDays: (aS2End - bStart) / MS_DAY,
        s2StartMs: aS2Start,
        s2EndMs: aS2End
      });
    }
  }
  return hits;
}

// ============================================================================
// 相邻暴雨的"S2 后窗越界"启动自检（纯 JS，不连 GEE，脚本加载时跑一次）
//   问题：相邻暴雨的 S2 后窗重叠时，逐景 max 取的是窗口内的**峰值**，重叠就等于把后一场的水
//   并进前一场的标签（同一批像元被两个事件重复打标 → 标签混淆；若两场分处训练/验证两侧
//   → 训练集泄漏）。这类约束靠人手工指定 s2PostEnd 记住，必然会有漏网的，所以做成启动自检。
//   做法：把全部暴雨事件两两比一遍，凡"另一场的暴雨起点落在本场 S2 后窗之内"就报警。
//   处置：给前一场指定 s2PostEnd（截到后一场起点之前），或把两场合并为一场。
// ============================================================================
function reportS2WindowOverlaps() {
  var hits = [];
  // 只对真正的暴雨事件做越界自检（对照事件排除在外，否则会误报）
  var stormEvents = EVENTS.filter(function (e) { return !e.isControl; });
  for (var i = 0; i < stormEvents.length; i++) {
    var a = stormEvents[i];
    s2WindowOverlapHits(a).forEach(function (h) {
      hits.push(a.name + ' 的 S2 后窗（止于 ' + isoDate(new Date(h.s2EndMs))
        + '）与 ' + h.name + '（起于 ' + h.startStr + '）重叠 '
        + h.overlapDays.toFixed(1) + ' 天');
    });
  }
  if (hits.length === 0) {
    print('S2 后窗越界自检：未发现相邻暴雨窗口重叠。');
  } else {
    print('⚠ S2 后窗越界自检：发现 ' + hits.length
      + ' 处与下一场暴雨重叠——逐景 max 会把后一场的水并进前一场标签，'
      + '请给前一场指定 s2PostEnd（截到后一场起点之前）或把两场合并为一场。');
    hits.forEach(function (h) { print('   · ' + h); });
  }
}
reportS2WindowOverlaps();


// 5. 逐时段执行
var EVENTS_TO_RUN = EVENTS;
if (RUN_EVENT_NAMES !== null) {
  EVENTS_TO_RUN = EVENTS.filter(function (ev) {
    return RUN_EVENT_NAMES.indexOf(ev.name) !== -1;
  });
  print('仅运行指定时段:', RUN_EVENT_NAMES);
} else {
  // 全量运行 = 只跑暴雨事件（本版 10 场）；对照事件（isControl）必须点名才跑，
  //   否则它们会混进汇总表、把"训练候选/仅验证"的划分搅乱。
  EVENTS_TO_RUN = EVENTS.filter(function (ev) { return !ev.isControl; });
  print('全量运行：暴雨事件 ' + EVENTS_TO_RUN.length + ' 场（对照事件需在 RUN_EVENT_NAMES 里点名）');
}

var results = EVENTS_TO_RUN.map(buildEvent);

// 合并所有时段的样本
var allSamples = ee.FeatureCollection([]);
results.forEach(function (r) {
  if (!r.skipped) {
    allSamples = allSamples.merge(r.samples);
  }
});

// 每时段汇总表（降雨量 + 数据可用性 + 像元数 + 样本数）
var summaryFC = ee.FeatureCollection(results.map(function (r) {
  return ee.Feature(null, r.summary);
}));

print('========================================');
print('完成时段数: ' + results.length
  + ' | 其中有样本的时段: ' + results.filter(function (r) {
    return !r.skipped && r.summary.sample_count > 0;
  }).length);
print('所有时段合并样本总数:', allSamples.size());
print('按事件统计样本数:', allSamples.aggregate_histogram('event_id'));
print('按标签统计样本数:', allSamples.aggregate_histogram('label'));
print('每时段汇总表:', summaryFC);


// ============================================================================
// 6. 显示
//   Map 面板上挂一个事件选择框，切换时重绘该时段的全部图层。
//   各时段的影像对象在 results 里已构造完毕，切换只重挂图层，
//   不重新 reduceRegion，切一次是毫秒级。
//   只列未跳过的时段；被跳过的时段没有可用影像，不进选择框。
// ============================================================================
var viewable = results.filter(function (r) { return !r.skipped; });

// 把一个时段的全部图层挂到 Map 上（12 层）
//   四类标签与 Final Label 默认关闭：它们是不透明的分类色块，
//   一叠上去就把底下的影像盖住，先看影像、需要核对分类时再在图层面板勾开。
function addEventLayers(out) {
  Map.addLayer(out.highConfidenceFlood.selfMask(),
    {palette: ['blue']}, out.name + ' High Flood', false);
  Map.addLayer(out.mediumConfidenceFlood.selfMask(),
    {palette: ['orange']}, out.name + ' Medium Flood', false);
  Map.addLayer(out.highConfidenceNonFlood.selfMask(),
    {palette: ['green']}, out.name + ' High Non-Flood', false);
  Map.addLayer(out.mediumConfidenceNonFlood.selfMask(),
    {palette: ['darkgreen']}, out.name + ' Medium Non-Flood', false);
  Map.addLayer(out.label,
    {min: 0, max: 1, palette: ['white', 'blue']},
    out.name + ' Final Label', false);
  Map.addLayer(out.s1_pre, {bands: ['VV'], min: -20, max: 0},
    out.name + ' S1 Pre VV（原始）');
  Map.addLayer(out.s1_post, {bands: ['VV'], min: -20, max: 0},
    out.name + ' S1 Post VV（原始）');
  // 去偏后的后时相：每景已扣除相对前窗的中位偏移，跨轨道背景差异被拉平。
  // 与上面「原始」层的灰度含义不同（那是绝对后向散射），
  // 因此同一 min/max 只是显示拉伸，不能靠亮度直接比两层的深浅。
  Map.addLayer(out.s1_post_c, {bands: ['VV'], min: -20, max: 0},
    out.name + ' S1 Post VV（去偏）');
  // 后时相真彩色（B4/B3/B2 逐波段中位合成），掩膜与下面两层 S2 指数同源。
  //   拉伸必须按原始像素值写：S2_SR_HARMONIZED（L2A）与 S2_HARMONIZED（L1C）
  //   都是"反射率 ×10000"的整型量纲，GEE 的 min/max 直接作用在像素值上、不做折算，
  //   所以成年地表反射率约 0.1~0.3 对应原始值 1000~3000。这里取 0~3000，
  //   与判读台 validation_review_v1.js 的真彩色层一致。
  //   写成 max: 0.3 会让几乎所有像元都超过上限、整幅饱和成白色。
  //   放在 MNDWI 之下：指数层叠在彩色底图上看更容易判读。
  Map.addLayer(out.s2TrueColor, {bands: ['R', 'G', 'B'], min: 0, max: 3000},
    out.name + ' S2 真彩色（中位合成）');
  Map.addLayer(out.mndwi, {min: -0.5, max: 0.8},
    out.name + ' MNDWI');
  // JRC 全球地表水 occurrence > PERMANENT_WATER_TH 的像元，
  //   就是标签里被当作永久水体排除掉的那部分，单独叠一层便于核对。
  Map.addLayer(out.permanentWater.selfMask(),
    {palette: ['purple']}, out.name + ' 永久水体(JRC)');
  Map.addLayer(out.samples, {}, out.name + ' Samples');
}

// 切换事件：清空 Map 后重挂。reset 会把手绘的几何与导入的资产一并清掉，
// 每次都要把 Wuhan 边界补回去。
function drawEvent(name) {
  Map.layers().reset();
  Map.addLayer(DEFAULT_ROI, {color: 'black'}, 'Wuhan');
  var out = null;
  for (var j = 0; j < viewable.length; j++) {
    if (viewable[j].name === name) { out = viewable[j]; break; }
  }
  if (!out) {
    print('⚠ 事件 ' + name + ' 没有可显示的影像。');
    return;
  }
  addEventLayers(out);
}

if (viewable.length === 0) {
  print('⚠ 没有可用时段可以在 Map 上显示。');
} else {
  // 默认选中 VIEW_EVENT_NAME；该场被跳过时退回第一个可用时段
  var defaultName = viewable[0].name;
  for (var k = 0; k < viewable.length; k++) {
    if (viewable[k].name === VIEW_EVENT_NAME) { defaultName = viewable[k].name; break; }
  }

  var picker = ui.Select({
    items: viewable.map(function (r) { return r.name; }),
    value: defaultName,
    onChange: drawEvent,
    style: {width: '200px'}
  });

  // Map.add() 把 widget 挂到 Code Editor 的地图面板上（左上角）。
  //   不用 ui.root.widgets().get(1)：ui.root 在 Code Editor 里只有地图一个子项，
  //   取第 2 个会得到 undefined，再 .add 就报 "Cannot read property 'add' of undefined"。
  //   面板只在这里挂一次，drawEvent 里的 Map.layers().reset() 只清图层、不清它。
  Map.add(ui.Panel({
    widgets: [
      ui.Label('显示事件', {fontWeight: 'bold', margin: '0 0 4px 0'}),
      picker
    ],
    style: {position: 'top-left', padding: '6px 8px'}
  }));

  drawEvent(defaultName);
}


// 7. 导出
//   每个时段一条单独 CSV + 1 条合并 CSV + 1 条每时段汇总表 CSV。
var EXPORT_ALL = true;         // 所有时段合并成一份 CSV（含 event_id / year）
var EXPORT_PER_EVENT = true;   // 每个时段单独一份 CSV（按时间段取数据用这个）
var EXPORT_SUMMARY = true;     // 每时段汇总表（降雨量 + 像元数 + 样本数）

if (EXPORT_ALL) {
  Export.table.toDrive({
    collection: allSamples,
    description: 'Wuhan_2016_2025_Flood_PseudoLabel_All_A7',
    fileFormat: 'CSV',
    selectors: SAMPLE_SELECTORS
  });
}

if (EXPORT_SUMMARY) {
  Export.table.toDrive({
    collection: summaryFC,
    description: 'Wuhan_2016_2025_Flood_Event_Summary_A7',
    fileFormat: 'CSV',
    selectors: SUMMARY_SELECTORS
  });
}

if (EXPORT_PER_EVENT) {
  results.forEach(function (r) {
    if (r.skipped || r.summary.sample_count === 0) {
      print('跳过导出（该时段无可用样本）: ' + r.name);
      return;
    }
    Export.table.toDrive({
      collection: r.samples,
      description: 'Flood_' + r.name,
      fileFormat: 'CSV',
      selectors: SAMPLE_SELECTORS
    });
  });
}
