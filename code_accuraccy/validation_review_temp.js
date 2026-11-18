
// ============================================================================
// validation_review.js —— 第二阶段：伪标签精度验证的「目视判读工作台」
//   （第 7 步 人工判读 + 第 8 步 Reference / confidence 录入）
// ----------------------------------------------------------------------------
// 本文件由 code/validation_points.js 复制而来，事件表、阈值、窗口与它一致；
// 【改动34】之前，前半部分（0~5 节与导出开关）与它完全相同，判读点与
// validation_points.js 导出的 CSV 一一对应。引入【改动34】后这条对应关系被有意打破：
// 本文件同步了 Sentinel-1 预/后向散射约束，并把判读点改成按分层抽样（【改动44】起六层）
// （含"版本差异层"——约束前判洪、约束后被删的像元，这类点在训练样本里根本不存在）。
// 与 validation_points.js 的差异（文件内均以「【第二阶段】」「【改动34】」「【改动37】」标注）：
//   1) 顶部加本说明；
//   2)【改动37】已移除训练/验证样本点链（样本抽样 + EXPORT_ALL / EXPORT_PER_EVENT 两个导出）；
//      【改动38】又移除了汇总表链（countImage/counts、4.14 汇总行、4.15 质控、summaryFC 与
//      EXPORT_SUMMARY），本文件此后**没有任何 Export**，唯一出口是判读结果 CSV；
//      【改动39】再移除 4.5b 的 S2 后窗越界尾段诊断（S2_TAIL_DIAG）——它只服务
//      当年给三场定 s2PostEnd，窗定案后恒不命中；越界报警仍由末尾启动自检承担；
//   3) 去掉旧的"显示"块（它会把伪标签图层叠到 Map 上，违反文档第十六节）；
//   4) buildEvent 返回值里多带一张 S2 RGB 真彩色合成（只用于判读显示，不影响抽样）；
//   5)【改动34】同步 4 个新阈值 + 新增判读分层带（stratum）/ 新旧标签（new_label、
//      old_label、old_sar_flood）/ 事件前与事件后原始后向散射（VV_pre / VH_pre /
//      VV_post_c / VH_post_c），判读点改从 reviewImage 上按层抽样；并按事件留出
//      tune / valid 两组。
//   6)【改动40】判读点抽样显式 dropNulls:false，并加"请求数 vs 实际返回数"诊断 print。
//      原因：reviewImage 带 label 带（掩膜 = knownArea），差异层 3/4 按构造在 knownArea
//      之外、label 无值，默认 dropNulls:true 会把这两层整层剔掉（实测请求 140、返回 60）。
//   7)【改动41】判读点抽样尺度 REVIEW_SAMPLE_SCALE 由 10 m 改为 30 m（10 m 下点位过多、
//      单场判读台跑不出来）。只作用于 7.1 的判读点抽样与 4.10b 的分层像元计数；
//      统计尺度 SAMPLE_SCALE(100 m)、特征栈与四个阈值均未动。
//   8)【改动44】新增第 5 层 `missed_optical`（漏检候选：SAR 六条全过、非永久水、坡度合格，
//      但窗口内有 S2 且光学判为非水）。此前这类像元既不在 knownArea 也不在 droppedByNewThr，
//      改动前的五层里抽不到一个点，是「Recall 恒为 1.000」的构造性原因。同时订正了原先设想的
//      漏检层定义 `oldSarFlood01 ∧ ¬s1Valid`——它与 `oldSarFlood01` 自带的 `.and(s1Valid)`
//      互斥，是空集。
// 文件末尾追加第二部分：判读面板 + Reference 录入 + 判读结果导出。
// ============================================================================
// 0. 研究区
var wuhan = ee.FeatureCollection("projects/studied-glow-475306-v5/assets/wuhan");
var DEFAULT_ROI = wuhan;

Map.centerObject(DEFAULT_ROI, 9);
Map.addLayer(DEFAULT_ROI, {color: 'black'}, 'Wuhan');


// 1. 全局参数
// 判识阈值
var VV_THRESHOLD = -4.0;       // VV 后-前 下降超过 4 dB
var VH_THRESHOLD = -3.5;       // VH 后-前 下降超过 3.5 dB
// 【改动34】Sentinel-1 IW GRD 预/后向散射初值约束（与 code/pseudo_labels1.js 逐条一致）
//   判读台自带一份标签生成代码，不同步这 4 个阈值与 6 项条件的话，判读点仍按旧规则生成，
//   评价对象就不是 Summary11，而是被改动前的旧规则。
//   为什么需要它：只要求"相对下降"会把事件前就已经是水的像元（河湖、沟渠、坑塘、泡田、
//   季节性明水、临时积水）算成新增洪水——水面后向散射不是常数，风场（水面粗糙度）、
//   轨道/入射角变化、基线土壤湿度漂移都能让同一个水面再掉几个 dB，差值条件照样成立。
//   脚本里唯一与"已有水"有关的条件是 JRC 永久水体（occurrence > 90%），季节性水体、
//   小水面它一概挡不住。
//   注意：这 4 个值是 IW GRD 的**参考初值**，未按本区标定；标定它们正是本判读台这一轮的任务。
var VV_PRE_NONWATER_TH = -15;  // 事件前 VV > -15 dB 才视为非水
var VH_PRE_NONWATER_TH = -23;  // 事件前 VH > -23 dB 才视为非水【改动42】
var VV_POST_WATER_TH = -16;    // 事件后 VV < -16 dB 才视为水体
var VH_POST_WATER_TH = -22;    // 事件后 VH < -22 dB 才视为水体
var MNDWI_THRESHOLD = 0.2;     // 光学水体阈值
// 【改动57】植被覆盖区淹没的光学辅助阈值（与 code_accuraccy/validation_review_v1.js:71 同值同义）
//   背景：MNDWI 判水对"水面"很硬，但对**被植被覆盖的淹没区**会失效——冠层反射以 NIR 为主，
//   MNDWI 被拉低到 0.2 以下，于是一块真淹没的农田/林地既进不了 high_flood（要 MNDWI > 0.2），
//   又进不了 medium_flood（要窗口内无 S2），最后落到 label = −1（掩膜未定），表现为"漏检"。
//   判据：MNDWI ≤ MNDWI_THRESHOLD 且 NDVI ≥ NDVI_VEG_FLOOD_TH —— 光学上"不亮的水面 + 有植被"，
//   配合 SAR 六条全过（sarFlood01）才判 High Flood，不单独成判据。
//   0.3 的依据（两批 700 + 385 判读点）：层5 内 NDVI 分箱真洪率在 0.3 处有明显跳变
//   （[0.2,0.3) 17.4% → [0.3,0.4) 44.4%），且门槛提到 0.4 / 0.5 后增益饱和。
var NDVI_VEG_FLOOD_TH = 0.3;
var SLOPE_LIMIT = 5;           // 低坡度阈值（度）
var STABLE_TOLERANCE = 1.5;    // SAR 稳定区容差（dB）
var PERMANENT_WATER_TH = 90;   // JRC occurrence 永久水体阈值（%）
var S2_MAX_CLOUD = 90;         // S2 整景云量上限（%）

// ---- 抽样参数 ----
var SAMPLE_SCALE = 100;         // 统计尺度（m）：计数列、面积、稳定区中值都用它
// 【改动37】原 POINTS_PER_CLASS（训练样本每类上限）已随样本点链一并移除。
var SAMPLE_SEED = 20260927;          // 抽样随机种子（【改动37】起只用于判读点抽样）

// ---- 【改动35】判读点抽样尺度（只作用于第二部分目视判读）----
//   为什么要单独一个常量：SAMPLE_SCALE = 100 m 是**统计**尺度（Summary 的计数列、面积、
//   稳定区中值都建立在它上面），而判读点要回答的是"眼前这个像元是不是新增水体"。
//   判读员看的是原生影像，若用 100 m 格的取值去比对，双方测的根本不是同一块地
//   （100 m 格在武汉纬度上东西向只有 ~86 m，一个格子里装的是上百个像元的均值或多数类）。
//   【改动35】原取 10 m 以求"判定尺度 = 判读尺度"；【改动41】改为 30 m，取折中：
//   10 m 下点位过多、单场判读台跑不出来，30 m 仍是像元级（非格内大幅聚合）。
//   已知代价：30 m 是聚合值，用它标定像元级阈值不能直接回填主脚本的 10 m 逻辑。
//   本常量只用于第二部分的判读点抽样（7.1）与它的分层像元计数（4.10b）：
//   不动任何统计量、不动特征栈、不动四个阈值，因此 Summary 表与阈值标定都不受影响。
var REVIEW_SAMPLE_SCALE = 30;   // 判读点抽样尺度（m）

// ---- 正负样本口径 ----
var USE_MEDIUM_AS_FLOOD = true;      // Medium Flood（无 S2 的 SAR 洪水）是否作为正样本
var USE_MEDIUM_NONFLOOD = true;      // Medium Non-Flood 是否作为负样本
var NONFLOOD_REQUIRE_LOWSLOPE = true;// 负样本是否同样要求低坡度（正负物理条件对称）

// ---- 时间窗口推导参数（天）----
var PRE_WINDOW_DAYS = 24;  // 事件前基线窗口长度
var PRE_GAP_DAYS = 5;      // 基线窗口结束 → 事件开始 之间的间隔

// 【改动24】后窗口按传感器拆开（原来 S1/S2 共用一个 POST_PAD_DAYS = 18）
//   Sentinel-1：保持较长的"搜索"窗口，保证重访影像数量足够（12 天重访 + 余量）。
//               注意 18 天只是搜索范围，真正参与后时相合成的是 post8（最早 S1 之后的 8 天）。
//   Sentinel-2：事件结束后 S2_POST_PAD_DAYS 天内的光学观测。
//               洪水消退远快于 SAR 重访，当初担心"后半段影像已经是退水后"会把 MNDWI 拉低。
//   【改动25】实测三档（5 / 10 / 18 天）后发现：真正的问题不是"退水稀释"，而是**云的稀释**——
//     5 天：洪水区常被云盖住，S2 有效覆盖从 ~100% 掉到 0~81%（2021_0823 直接 0%），
//           有光学背书的 High Flood 被大批推成"无 S2"的 Medium Flood，面积虚涨；
//     10 天：覆盖补回大半，但 2020_0705 仍只有 23.6%，对照事件依旧不可用；
//     18 天：覆盖回到 86.5%~100%（与基线一致），配合下面的"逐景算指数再取 max"，
//           四个低面积事件的 High 全部回升（+37%~+752%），而中值口径下被稀释掉的
//           恰恰是短历时暴雨的积水面。→ 故最终定为 18 天，"退水稀释"改由 max 口径解决。
//   注意：标签语义随之变为"事件后 18 天内水体的峰值并集"，窗口一旦定稿不要再改，
//         否则所有面积都会跟着变（实测 2023_0618 仅窗口 10→18 天，面积就从 6.80 涨到 25.26 km²）。
var S1_POST_PAD_DAYS = 18;
var S2_POST_PAD_DAYS = 18;

// ---- 【改动25】S2 光学合成口径 ----
//  旧口径是"先合成波段、再算指数"：
//      var s2 = s2Col.median();
//      var mndwi = s2.normalizedDifference(['B3', 'B11']);
//  这样得到的其实是"由各波段中值拼出来的虚拟景"的指数，不对应任何一天的真实观测。
//  若只把它换成 s2Col.max()，得到的是"由各波段最大值拼出来的虚拟景"的指数：
//      ① 不单调——实测 2021_0823（High 543→496）、2020_0705（126→122）的水体判定反而变少；
//      ② 不可解释——最亮的绿波段与最强的短波红外可能来自不同日期，混出来的像元不存在。
//  现在改为"逐景先算指数 → 再在时间维取统计量"：
//      'max'    = 该像元在窗口内测到的最高水体信号，数学上必然 ≥ 中值口径，
//                 只会让水体判定更宽松、不会更严，MNDWI_THRESHOLD 的含义也清晰（推荐）
//      'median' = 逐景指数取中值，更保守，留作对照/敏感性分析
//  注意：换口径后导出的 MNDWI / NDVI 特征含义随之变化（最大值而非典型值），
//        与改动25 之前那几版样本不能直接混用；汇总表里的 s2_index_stat 记录本次口径
//        （【改动38】本文件已不产出汇总表，口径记录只在主脚本 code/pseudo_labels1.js 里）。
//  【改动26】S2_Valid 已与 S2_INDEX_STAT 解耦（见 4.5 节）：有效覆盖恒取"窗口内至少一次有效观测"，
//        切到 'median' 时不再顺带收紧覆盖。此前 18 天档的 median 配对（Summary7）就是被这个耦合污染的。
var S2_INDEX_STAT = 'max';

// ---- 【改动38】S2 光学覆盖质控阈值（LOW_S2_COVER_MIN / MIN_HIGH_FLOOD_SHARE /
//   NO_OPTICAL_COVER）已随 4.15 汇总表质控一并移除：它们的唯一用途是写 s2_qc_flag 列，
//   而本文件只做目视判读精度评价，不再产出汇总表。

// ---- GRD 切片填充值 ----
//  Sentinel-1 GRD 按 25 秒切片存储，切片范围外的像元填的是很负的 dB 值（不是 0），
//  mask() 看不见它；不掩掉的话 vv_diff 会出现 -30000 dB 级别的假变化。
var S1_FILL_DB = -50;

// ---- 去偏模式（背景参考化）----
//  Sentinel-1 前后时相之间存在与洪水无关的系统性后向散射偏移（土壤湿度/物候/轨道几何）。
//  实测同一事件内 orbit 40 与 orbit 113 的背景偏移可差 ~0.9 dB，只扣一个全局数会在两条
//  轨道覆盖区之间残留 ±0.4 dB 的系统偏差（沿轨道条纹）。三种模式：
//    'none'     不做校正，用绝对阈值（比前窗基线低 4 dB）
//    'global'   整幅扣一个中位数（简单，但两条轨道扣的是同一个数）
//    'perImage' 每一景各自扣掉自己的偏移（推荐，消除轨道条纹）
var DEBIAS_MODE = 'perImage';

// ---- 诊断开关 ----
//  false = 正式出数据（只打每事件的结果行，不额外发请求、不加图层）
//  true  = 复核单个事件时才打开（逐景偏移一览 / 5 档阈值敏感性 / 参考期基线 / 目视图层）
//  注意：打开后每个事件会多跑十余次 reduceRegion 并往 Map 上叠图层，全量跑务必保持 false。
var DIAG = false;

// ---- 【改动39】原【改动31】S2 后窗"越界尾段"诊断开关（S2_TAIL_DIAG）已删除 ----
//   该诊断与 4.5b 整块移除：三场靠它定案的 s2PostEnd（2020_0628 / 2024_0621_0628 /
//   2025_0522）都已写进事件表，当前窗口下越界命中为 0，分支不会执行。
//   越界报警改由文件末尾【改动29】的 reportS2WindowOverlaps() 承担（纯 JS、零算力）。

// ---- 【改动32】S2 云掩膜口径（回答"标签里的水有多少是残云撑起来的"）----
//   'QA60'         ：原口径 —— QA60 bit10（厚云）+ bit11（卷云）都为 0 才算晴空；
//                    L1C 没有 SCL 波段，走 L1C 的事件只能用这一档。
//   'SCL_AND_QA60' ：L2A 有 SCL 波段，额外排除 1 饱和 / 3 云影 / 8 中概率云 / 9 高概率云 /
//                    10 卷云 / 11 雪，并与 QA60 取交集（更严）。
//   用法：同一事件在两种口径下各跑一次，比较 s2_cover_valid_frac / high_flood_share / 面积——
//        （这两个量原本由 4.15 质控写进汇总表；【改动38】汇总表已删，
//         现在只能看主脚本 code/pseudo_labels1.js 的 Summary 表或本文件 DIAG 诊断输出。）
//        若换成 SCL 后 High 面积塌掉，说明标签是"逐景 max"把残云当水撑起来的。
//   注意：L1C 无 SCL → 走 L1C 的事件自动退回 QA60（Console 会写明）。
//  【改动47】切到 'SCL_AND_QA60'，与主脚本 code/pseudo_labels1.js:135 对齐：
//    主脚本在【改动46】已改为 SCL_AND_QA60 并据此产出 Summary13，而本文件仍停在 QA60，
//    于是判读台的标签/分层口径落后主脚本一个版本——700 个已判点的 stratum 归属对应的是
//    Summary12 口径（QA60 + VH_pre=-23），不是 Summary13。不改这一行，任何"在判读台上
//    核对 Summary13"的动作都会原样复现旧口径，看不出差异。
var S2_CLOUD_MASK = 'SCL_AND_QA60';

// ---- 时区 ----
// 文档里的事件时间是北京时间，GEE 的 filterDate 按 UTC 处理，这里统一换算。
var TZ_OFFSET_HOURS = 8;

// 【改动38】原 SUMMARY_SELECTORS（41 列汇总表列名）与 4.14/4.15 汇总表链一并移除；
//   更早的 SAMPLE_SELECTORS（样本 CSV 列）已在【改动37】随样本点链移除。
//   本文件不再产出任何汇总 CSV，只产出判读结果 CSV（第二部分 exportRecords）。

// ============================================================================
// 2.【改动1】事件表（数据来自 doc/2016_2025.docx，共 19 个时段）
//   原 temp.js 这里是写死的 4 个变量：
//     var preStart = '2016-05-20'; ... var postEnd = '2016-07-25';
//   现在改成下面的事件表，一个条目 = 文档里的一个暴雨时段。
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
//               S1 后窗  = 事件结束 ~ 事件结束 + S1_POST_PAD_DAYS(18)   ← 只做搜索，合成见 post8
//               S2 后窗  = 事件结束 ~ 事件结束 + S2_POST_PAD_DAYS(18)   ←【改动24/25】18 天，指数取逐景 max
//               s2PostEnd 可用于**单场**收窄 S2 后窗：当下一场暴雨落在本场后窗内时（见
//               Wuhan_2020_0628 / Wuhan_2024_0621 两条），必须截到下一场开始之前，
//               否则 max 会把下一场的水算到本场头上。
// ============================================================================
var EVENTS = [
  {
    name: 'Wuhan_2016_0601',
    year: 2016,
    start: '2016-06-01 03:00',
    end: '2016-06-01 10:00',
    area: '洪山、光谷、汉阳、沌口',
    rain: '洪山、光谷97–115 mm；汉阳、沌口56 mm；华中农业大学附近1小时40 mm',
    rainRefMM: 115
  },
  {
    name: 'Wuhan_2016_0630',
    year: 2016,
    start: '2016-06-30 20:00',
    end: '2016-07-06 10:00',
    area: '全市，重灾区：新洲、江夏、蔡甸、南湖周边',
    rain: '全市周累计560.5 mm（历史极值）；蔡甸玉贤346.5 mm；城区挽月中学341.3 mm；主城区14小时229.1 mm',
    rainRefMM: 560.5,
    // 这一场沿用你之前已经跑通的窗口（北京时间写法）
    //   【改动24】postEnd 从这里起只对 Sentinel-1 生效；Sentinel-2 走默认规则
    //   （事件结束 + S2_POST_PAD_DAYS = 2016-07-24），不再被这个 7-25 的长窗口拖到退水后。
    preStart: '2016-05-20 00:00',
    preEnd: '2016-06-10 00:00',
    postStart: '2016-07-06 10:00',
    postEnd: '2016-07-25 00:00'
  },
  {
    name: 'Wuhan_2017_0405',
    year: 2017,
    start: '2017-04-05 17:00',
    end: '2017-04-06 07:00',
    area: '东西湖、汉口、黄陂南部、新洲',
    rain: '黄陂五湖站最大70.2 mm；城区47 mm',
    rainRefMM: 70.2
  },
  {
    name: 'Wuhan_2017_0608',
    year: 2017,
    start: '2017-06-08 20:00',
    end: '2017-06-09 20:00',
    area: '中心城区为主',
    rain: '局部暴雨，中心城区无明显渍水（文档只给“6月8日晚–9日”，此处按24小时窗口处理）',
    rainRefMM: null
  },
  {
    name: 'Wuhan_2017_0824',
    year: 2017,
    start: '2017-08-24 00:00',
    end: '2017-08-25 00:00',
    area: '市区多区',
    rain: '发布暴雨橙色预警，多区降雨量50 mm以上',
    rainRefMM: 50,
    // 【改动30】强制走 L1C：Summary8 里该场被窗口内个别 L2A 景"拖"过去后，S2 有效覆盖从
    //   98.0% 掉到 1.3%、High Flood 归零、面积虚涨 +230%（基线走 L1C 时覆盖 98.0%、
    //   High 占比 93.7%）。这里压回 L1C 以恢复基线行为。
    //   注意：仍需在 Console 核对本行的 s2_sr_count / s2_l1c_count 打印，
    //   若确认该窗口确实已有可用的 L2A 覆盖，可把本行删掉改回自动选择。
    s2Source: 'L1C'
  },
  {
    name: 'Wuhan_2018_0518',
    year: 2018,
    start: '2018-05-18 00:00',
    end: '2018-05-19 00:00',
    area: '洪山、硚口、江夏等',
    rain: '洪山中心气象台最大52.2 mm；江夏永丰水库累计105 mm',
    rainRefMM: 105
  },
  {
    name: 'Wuhan_2018_0630',
    year: 2018,
    start: '2018-06-30 20:00',
    end: '2018-07-01 20:00',
    area: '全市',
    rain: '累计315.8 mm（1998年以来最强）',
    rainRefMM: 315.8
  },
  {
    name: 'Wuhan_2019_0620',
    year: 2019,
    start: '2019-06-20 19:00',
    end: '2019-06-21 07:00',
    area: '全市，蔡甸雨量最大',
    rain: '24小时平均150 mm；蔡甸最大208 mm；最强小时雨量超2016年',
    rainRefMM: 208
  },
  {
    name: 'Wuhan_2020_0628',
    year: 2020,
    start: '2020-06-28 08:00',
    end: '2020-06-29 13:00',
    area: '全市，洪山区第二师范站最大',
    rain: '24小时最大165.9 mm；洪山第二师范站231.6 mm（28日8时–29日13时）',
    rainRefMM: 231.6,
    // 【改动25】下一场暴雨 Wuhan_2020_0705 于 07-05 06:00 开始，而默认 S2 后窗会延到 07-17；
    //   逐景 max 会把 0705 那场的水算进本场（同一批像元会被两个事件重复打上洪涝标签），
    //   故把 S2 后窗截到下一场开始之前（约 5.5 天）。
    //   副作用：观测变少、S2 有效覆盖可能明显下降（无 S2 的 SAR 候选会落入 Medium Flood）；
    //   跑完全量后请核对本行的 s2_count / s2_valid_px，若覆盖过低就要考虑单独处理本场。
    s2PostEnd: '2020-07-05 00:00'
  },
  {
    name: 'Wuhan_2020_0705',
    year: 2020,
    start: '2020-07-05 06:00',
    end: '2020-07-06 06:00',
    area: '江夏区（乌龙泉）最重，武昌、汉阳',
    rain: '江夏乌龙泉432.5 mm（单日历史极值）；最大小时88.3 mm',
    rainRefMM: 432.5,
    // 6月28–29日刚下过一场暴雨，基线窗口往前挪，避免把上一场洪水当背景
    preStart: '2020-05-25 00:00',
    preEnd: '2020-06-15 00:00'
  },
  {
    name: 'Wuhan_2021_0510',
    year: 2021,
    start: '2021-05-10 14:00',
    end: '2021-05-10 22:00',
    area: '东湖风景区、洪山区',
    rain: '东湖城市学院站122.1 mm；洪山中心气象台小时94.7 mm',
    rainRefMM: 122.1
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
    name: 'Wuhan_2022_0627',
    year: 2022,
    start: '2022-06-27 19:00',
    end: '2022-06-28 06:00',
    area: '蔡甸、新洲',
    rain: '蔡甸侏儒站156.4 mm；武荆高速站小时61.6 mm',
    rainRefMM: 156.4
  },
  {
    name: 'Wuhan_2023_0618',
    year: 2023,
    start: '2023-06-18 18:00',
    end: '2023-06-19 06:00',
    area: '江夏区',
    rain: '江夏舒安站224 mm；最大小时64 mm',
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
    // 【改动28】原 Wuhan_2024_0621 与 Wuhan_2024_0628 相隔 7 天，已合并为一场"6 月双峰暴雨"。
    //   合并理由（见文档【改动28】）：
    //     ① 保持两场独立 + 给 0621 手工截断到 06-28（原【改动25(c)】）→ 06-22~06-27 只有 5 景且几乎
    //        全被云盖，High Flood = 0、标签退化成纯 SAR 推断（Summary8：S2 覆盖 0.3%）；
    //     ② 取消截断 → 两场会共用 06-28 之后的 11.8 天影像（占各自窗口 65.5%），同一批像元被两个
    //        事件重复打标签，既有标签混淆也有训练集泄漏风险；
    //     ③ 合并后只剩一条标签，既无重复也不丢观测。
    name: 'Wuhan_2024_0621_0628',
    year: 2024,
    // start = 首场起点；end = **首场终点**（不是次场终点）——
    //   因为 end 决定 SAR 后时相合成的起点（最早 S1 = t0 → 合成跨度 [t0, t0+8 天]）。
    //   取首场终点可以让后时相合成尽早开始，8 天跨度才有可能同时覆盖 06-28 的次场；
    //   若取次场终点（06-28 12:00），后时相全部晚于次场，首场的积水面会被整体丢掉。
    start: '2024-06-21 07:00',
    end: '2024-06-22 07:00',
    area: '首场：黄陂、东西湖、蔡甸、江夏、经开区；次场：东西湖（长青街站）',
    rain: '首场（6/21–22）多个区 24 小时累计超 100 mm；次场（6/28）东西湖长青街站 147.8 mm；两场合计约 247.8 mm',
    rainRefMM: 247.8,
    // 【改动28】S2 后窗取两场默认窗口之并（06-21 ~ 07-16，24 天，比常规 18 天长）：
    //   常规 18 天会在 07-10 就截止，丢掉次场后段的晴空观测。这是本场唯一的窗口特例，须在方法里写明。
    // 已核对的副作用：合并后 SAR 后时相从首场结束（06-22）起算，8 天跨度若只覆盖到次场的一部分，
    //   "只在首场积水、之后已退"的像元会漏检——属欠检（不会把没水的地方标成水），
    //   表现为面积偏小而非虚涨。重跑后请核对本行的 s1_post_after_dates / s2_count / s2_qc_flag。
    s2PostEnd: '2024-07-16 00:00'
  },
  {
    name: 'Wuhan_2025_0522',
    year: 2025,
    start: '2025-05-22 00:00',
    end: '2025-05-22 16:00',
    area: '洪山区（理工大学站）',
    rain: '洪山理工大学站189 mm',
    rainRefMM: 189,
    // 【改动31】S2 后窗原为默认 18 天（止于 2025-06-09），会伸进 06-07 00:00（北京时）起爆的
    //   第二场暴雨 2.7 天 —— 逐景 max 会把后一场的水并进本场标签。
    //   按【改动31】诊断实测（`doc/labelConsole2.md`）：整窗有效像元 755,178，其中"只在尾段有效
    //   （截掉就丢）"仅 4,444 px = **0.6% ≤ 5% 阈值** → 尾段（06-07 那 4 景，共 11,732 px 有效）
    //   没有提供新的晴空观测，可以安全截掉，不会重演 2024_0621 的"截完就 NO_OPTICAL"。
    //   代价与连带检查：06-07 的 4 景退出本场标签；它们也不属于 `Wuhan_2025_0607` 的后窗
    //   （那场从事件结束 06-09 起算 → 06-08 16:00 UTC 起），所以不会让另一场丢观测。
    //   截断后【改动29】自检不再命中本场，尾段诊断（【改动39】已移除）也不再触发（无重叠可诊断）。
    s2PostEnd: '2025-06-07 00:00'
  },
  {
    name: 'Wuhan_2025_0607',
    year: 2025,
    start: '2025-06-07 00:00',
    end: '2025-06-09 00:00',
    area: '北部（新洲等）',
    rain: '新洲张渡湖站117.2 mm（6月21日数据，同期另有高考期间强降雨）',
    rainRefMM: 117.2,
    // 5月22日刚下过一场暴雨，基线窗口往前挪
    preStart: '2025-04-25 00:00',
    preEnd: '2025-05-15 00:00'
  },
  // --------------------------------------------------------------------------
  // 【改动33】"零暴雨"对照事件（isControl）——只回答一个问题：
  //   `2022_0627`、`2023_0618` 标签里的水，是洪水还是季节性明水（泡田/灌溉/常年水面）+ 残云？
  //   做法：把**完全同一套流程**跑在"事件表里没有任何暴雨"的同期窗口上：
  //     若对照窗口也能产出量级相当的 High Flood → 那些水不是洪水撑起来的；
  //     若对照窗口几乎为 0 → 说明标签确实由暴雨驱动（这才是想看到的）。
  //   注意：
  //     ① 默认全量**不跑**（EVENTS_TO_RUN 会过滤 isControl），只在 RUN_EVENT_NAMES 里点名才跑：
  //          RUN_EVENT_NAMES = ['Wuhan_2022_0601_CTRL', 'Wuhan_2023_0525_CTRL']
  //     ② 越界自检（【改动29】）会跳过对照事件（尾段诊断【改动39】已移除）；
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
    // 窗口止于 2023-06-12，避开 06-18 的暴雨（那场 06-18 18:00 起）
    name: 'Wuhan_2023_0525_CTRL',
    year: 2023,
    isControl: true,
    start: '2023-05-25 00:00',
    end: '2023-05-25 02:00',
    area: '对照：全市（无暴雨窗口）',
    rain: '（对照事件：非暴雨期；S2 后窗止于 06-12，避开 06-18 暴雨）',
    rainRefMM: null
  }
];

// 只跑部分时段：null = 跑 EVENTS 全部；
// 想单独取某一段数据时，例如：var RUN_EVENT_NAMES = ['Wuhan_2020_0705'];
//
// 【改动24】先做 5 事件对照，别一上来就全量重跑（rivision.md 第 11 节）：
//   前 4 个是"面积/雨量比明显偏低"（且 n_medium_flood_px = 0）的事件，
//   2020_0705 作为大面积对照；重点看缩短 S2 后 High Flood 是否回升、S1 覆盖率是否稳定。
//   对照通过后，把下面这行改回 null 再全量重跑 19 个事件。
// 【改动31】默认值改回全量：Summary9 已经是 18 事件全量结果，默认值必须与它一致，
//   否则点一下 Run 只会出 5 行、看起来像"数据丢了"。要单独复核某一两场时，
//   临时把下面这行换成数组即可（改完记得改回来）：
//     var RUN_EVENT_NAMES = ['Wuhan_2025_0522'];
// 【伪标签精度验证·第2轮（改动34 阈值标定）】只跑第 1 轮的三场代表性事件：
//   2020_0705（大面积，且第一轮已判读 401 点，可直接复用）、
//   2021_0823（多云、低面积）、2023_0618（雨量大但面积很小，最可疑）。
//   三场判读点合计上限 3 × 140 = 420 个。
//   在这三场里 split 会自动分成：tune = 2020_0705 / 2023_0618，valid = 2021_0823
//   （依据下面的 VALIDATION_EVENT_NAMES）。验证集只有一场，代表性有限——结论先当"方向性判断"，
//   要扩到全量时把这一行改回 `var RUN_EVENT_NAMES = null;`，或点名更多事件
//   （例如 `var RUN_EVENT_NAMES = tuneEventNames();` 只跑调参集）。
// 【改动44】第 3 轮：换成两场**尚未判读过**的事件（2016_0630 + 2023_0719，2026-10-20 定）。
//   第 2 轮那三场不能再引：2020_0705（tune 140 点）、2023_0618（tune 120 点）已用于调参，
//   2021_0823（valid 125 点）已被【改动42】的留一事件三折消耗，三者都不再是独立样本。
//   选这两场的理由（数据条件互补）：
//     2016_0630 —— 面积最大（77.02 km²）、S2 有效覆盖仅 0.231（光学最弱）、本次新增面积
//                  占总新增 26.6%，SAR 信号可与光学隔离，最利于检验第 5 层与四条 S1 阈值；
//     2023_0719 —— 面积最小（2.80 km²）、per100 最低（1.72）、S2 覆盖 1.00（光学最好），
//                  用于判定"低面积究竟是真漏检还是正确剔除"。
//   两场都在 VALIDATION_EVENT_NAMES 里，因此本轮产出的点 split 全是 valid；第 2 轮那 385 点
//   在这轮分析里按 tune 处理（其中 2021_0823 的 125 点虽在旧 CSV 里记为 valid，但已被留一
//   事件三折消耗，不能再当独立验证）。**注意**：`Wuhan_2021_0823` 目前仍留在下面的
//   VALIDATION_EVENT_NAMES 里，是否移出待定；不移出只是让它的旧点标号仍是 valid，
//   不影响本轮两场的 split。
//   注意：本轮先只当**分层诊断**跑（看 30 m 下 stratumHist 各层格数能否填满配额，再定配额），
//   配额定稿前不要开始正式目视判读。
// 【改动50】第 4 轮：回到第 2 轮那三场（2020_0705 / 2021_0823 / 2023_0618），
//   用**旧口径下已判读的 385 个点**在现值口径（SCL_AND_QA60 + VH_pre -23 + NDVI median）
//   下重取像元值，不重抽、不重判读。
//   为什么必须重新取数：385 点是在 QA60 掩膜 + VH_pre = -20 下抽的，掩膜与阈值都变了，
//   旧 CSV 里的 NDVI / MNDWI / stratum / new_label 都已是另一套口径。
//   【关键】用 202123 批次时这里必须写**三场**，且与下面 RECOLLECT_POINTS_202123 的
//   event_id 集合完全一致；用 2307 批次（【改动59】当前值）时须写**两场**
//   （2016_0630 + 2023_0719），同样与 RECOLLECT_POINTS 的 event_id 集合一致。
//   7.4 块里有一处双向断言（防漏/防多），只要两边对不上就会打印 ⚠ 并列出差集——
//   排查"三个事件实际只跑了两场"就靠它（见 7.4 的「批次自检」）。
// 【改动59】第 5 轮：切回**两场 700 点**批次（2016_0630 + 2023_0719），与
//   RECOLLECT_SET = '2307' 同步；两处必须成对改，否则 7.4 批次自检会打 ⚠。
var RUN_EVENT_NAMES = [
  'Wuhan_2016_0630',
  'Wuhan_2023_0719'
];

// 【改动34】按事件留出：独立验证集（**不参与调阈值**）
//   其余事件（split = 'tune'）用于标定 4 个新阈值；验证集只用于最终的独立精度评价，
//   两组事件不重叠，避免"用同一批点既调参又评价"。
//   选取原则：跨年份、跨 S2 覆盖档（OK / LOW_S2_COVER）、跨"面积—雨量"档：
//     2016_0630 历史极值（大面积）、2017_0824 强制 L1C（唯一的非 L2A 源）、
//     2021_0823 多云低面积、2023_0719 A→B 降级、2025_0607 最新年度。
//   注意：`Wuhan_2020_0705` **不**放进验证集——第一轮已判读的 401 点
//     （csvdata/validation_points/Wuhan_validation_reference_20200705.csv）会用于调参，
//     同一场不能再当独立验证。
//   【改动44】本轮只跑两场（见上面的 RUN_EVENT_NAMES：2016_0630 / 2023_0719），两者都在
//     本名单里，因此实际参与判读的 valid 就是这两场；名单里其余事件在将来扩跑时自动生效。
//     `Wuhan_2021_0823` 是否移出本名单待定：它在第 2 轮是唯一 valid 场（125 点），已被
//     【改动42】的留一事件三折消耗，不再是独立验证；留着不影响新两场的 split，只是旧点标号不变。
var VALIDATION_EVENT_NAMES = [
  'Wuhan_2016_0630',
  'Wuhan_2017_0824',
  'Wuhan_2021_0823',
  'Wuhan_2023_0719',
  'Wuhan_2025_0607'
];
function eventSplit(name) {
  return VALIDATION_EVENT_NAMES.indexOf(name) >= 0 ? 'valid' : 'tune';
}
function tuneEventNames() {
  return EVENTS.filter(function (e) {
    return !e.isControl && eventSplit(e.name) === 'tune';
  }).map(function (e) { return e.name; });
}

// var RUN_EVENT_NAMES = [           // ← 【改动24】的 5 事件对照名单（已跑完，留档备查）
//   'Wuhan_2021_0823',   // 低面积：143.6 mm / 面积偏小
//   'Wuhan_2022_0627',   // 低面积
//   'Wuhan_2023_0618',   // 低面积（雨量 224 mm 但面积很小，最可疑）
//   'Wuhan_2023_0719',   // 低面积
//   'Wuhan_2020_0705'    // 对照：大面积、雨量最大
// ];

// Map 上显示哪个时段的结果（必须是 EVENTS 里的 name）
//   注意这里是字符串，不是数组（数组会让 name === 判断永远为 false，只能靠 fallback）
var VIEW_EVENT_NAME = 'Wuhan_2020_0705';


// ============================================================================
// 3.【改动2】时间窗口工具函数（北京时间 → UTC 换算 + 事件前/后窗口推导）
//   原 temp.js 没有这一节：窗口是手工写死的，且直接当 UTC 用；
//   文档里的时间是北京时间(UTC+8)，这里统一换算，避免短时段对不上影像。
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
//   原来只打印到天，同一天的影像分不出是事件前还是事件后。
function fmtBjDateTime(ms) {
  return ee.Date(ms).advance(TZ_OFFSET_HOURS, 'hour')
    .format('YYYY-MM-dd HH:mm');
}

// 【改动18】去掉 Sentinel-1 GRD 切片的无数据填充值
//   切片的填充值是很负的 dB（不是 0），mask() 报告为有效，必须显式掩掉，
//   否则切片边界会出现 -30000 dB 级别的假变化，既污染判识也污染抽样。
function dropFill(im) {
  return im.updateMask(im.gt(S1_FILL_DB));
}

// 计算某个事件的“事件前基线窗口”和“事件后窗口”
//  【改动24】后窗口拆成 S1 / S2 两个，各自有独立的结束时间：
//    S1：事件结束 ~ 事件结束 + S1_POST_PAD_DAYS(18)  —— 只是搜索窗口，实际合成 = 最早 S1 之后 8 天（见 post8）
//    S2：事件结束 ~ 事件结束 + S2_POST_PAD_DAYS(18)  —— 覆盖优先，"退水稀释"由逐景 max 口径解决
//  拆开的原因：S1 受重访周期限制，缩短窗口会让部分事件后时相影像不足；S2 受退水速度限制，
//  窗口太长会把"已经退水"的影像平均进来。两者诉求相反，不能再共用一个参数。
function eventWindows(ev) {
  var startUTC = bjToUTC(ev.start);
  var endUTC = bjToUTC(ev.end);

  // Sentinel-1 后窗口（旧的 ev.postStart / ev.postEnd 仍然有效，语义收敛为"只作用于 S1"）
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


// 4.【改动3】单个时段：SAR + 光学 伪标签与训练样本
var FEATURE_NAMES = [
  'VV', 'VH', 'VV_diff', 'VH_diff', 'VV_ratio',
  'NDVI', 'MNDWI', 'DEM', 'slope', 'S2_Valid'
];

// 【改动38】原 summaryBase(ev, w, avail, s2Source)：逐时段汇总表的 41 列基础字段。
//   本文件只做目视判读精度评价，汇总表（4.14/4.15）已在【改动38】整块移除，
//   summaryBase 的调用点（跳过分支 / 4.14）也一并去掉，故整个函数删除。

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
  // 【改动24】S1 仍用 18 天搜索窗口（不受 S2 缩短影响）
  var s1postCol = getS1Collection(w.s1PostStart, w.s1PostEnd);

  // ----------------------------------------------------------
  // 4.2【改动6】Sentinel-2（L2A 优先，窗口内为 0 景时回退 L1C；另加云量过滤）
  //   原 temp.js 只用 COPERNICUS/S2_SR_HARMONIZED，且不按云量筛选，
  //   2016 年没有 L2A 产品 → 原脚本 2016 时段拿不到任何 S2。
  // ----------------------------------------------------------
  // 【改动32】两档云掩膜：QA60（原口径）/ QA60 ∧ SCL（更严，仅 L2A 有 SCL）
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

  // 【改动31】逐景的 S2 有效性指示带（云掩膜后该景是否仍有观测，0/1）。
  //   主流程（s2IdxCol）用它；原先 4.5b 的"越界尾段诊断"也复用同一写法，
  //   那段已在【改动39】移除。
  function s2ValidBand(im) {
    return im.select('B3').mask().unmask(0).gt(0).rename('S2_Valid');
  }

  function getS2Collection(id, useScl) {
    return ee.ImageCollection(id)
      .filterBounds(roi)
      // 【改动24/25】只取事件结束后 S2_POST_PAD_DAYS(18) 天：
      //   洪水消退远快于 SAR/S2 重访，18 天窗口后半段的影像多半已经退水，
      //   会把实际有水的像元算成 MNDWI 偏低（High Flood 漏检、面积低估）。
      .filterDate(w.s2PostStart, w.s2PostEnd)
      .filter(ee.Filter.lte('CLOUDY_PIXEL_PERCENTAGE', S2_MAX_CLOUD))
      .map(function (im) { return maskS2(im, useScl); });
  }

  // 【改动32】L2A 才有 SCL；L1C 一律退回 QA60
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

  // 【改动30】允许事件表强制指定 S2 源：ev.s2Source = 'L1C' / 'L2A'（不写则沿用"L2A 优先"自动选择）
  //   背景：2017_0824 在 Summary8 里从 L1C 翻成了 L2A——窗口内只要出现**个别** L2A 景，
  //         整场就被换到另一套辐射口径，而那个 L2A 在窗口内几乎全无效：
  //         S2 覆盖 98.0% → 1.3%、High Flood 归零、面积虚涨 +230%。
  //         这类"个别景把整场拖走"的问题必须能手工压回，所以加这个开关。
  var s2Source = 'NONE';
  var s2Col = s2srCol;
  var forcedS2 = ev.s2Source ? String(ev.s2Source).toUpperCase() : null;
  if (forcedS2 === 'L1C') {
    s2Source = 'S2_HARMONIZED(L1C/TOA)';
    s2Col = s2l1cCol;
    print('【改动30】S2 数据源被事件表强制指定为 L1C（本窗口 L2A 景数 = '
      + avail.s2_sr_count + '）');
  } else if (forcedS2 === 'L2A') {
    s2Source = 'S2_SR_HARMONIZED(L2A)';
    s2Col = s2srCol;
    print('【改动30】S2 数据源被事件表强制指定为 L2A（本窗口 L1C 景数 = '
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
    + '（' + w.s1PostDays + '天，搜索窗口；实际合成 = 最早 S1 之后 8 天）');
  print('  S2 后窗 ' + w.s2PostStartStr + ' ~ ' + w.s2PostEndStr
    + '（' + w.s2PostDays + '天；常规 ' + S2_POST_PAD_DAYS
    + ' 天，被截断/合并的事件按事件表取值【改动25/28】；光学口径 = 逐景指数取 '
    + S2_INDEX_STAT + '）');
  print('数据可用性:', avail);
  print('S2 数据源: ' + s2Source);
  // 【改动32】说明本场实际用的云掩膜（L1C 无 SCL → 即使开关打开也只能用 QA60）
  print('S2 云掩膜: ' + S2_CLOUD_MASK
    + ((S2_CLOUD_MASK === 'SCL_AND_QA60')
      ? ((s2Source.indexOf('L1C') !== -1)
        ? '（本场走 L1C，无 SCL → 实际只用 QA60）'
        : '（QA60 ∧ SCL，更严）')
      : '（QA60，原口径）'));

  // 【改动24】S2 窗口缩短后的连带风险：窗口内一景都没有 → 没有光学水体证据，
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
    print('   建议：为该事件手工指定 postEnd（事件结束后 12~18 天），'
      + '或增大 S1_POST_PAD_DAYS。');
  }

  if (avail.s1_pre_count === 0 || avail.s1_post_count === 0) {
    print('⚠ ' + ev.name + '：事件前或事件后窗口内没有 S1 影像，跳过该时段'
      + '（可增大 S1_POST_PAD_DAYS 或调整窗口后重跑）。');
    // 【改动38】原先这里还带一份 summaryBase(...) 摘要行，随汇总表链一并移除。
    return {
      name: ev.name,
      skipped: true
    };
  }

  // ----------------------------------------------------------
  // 4.4 SAR 时相合成与变化特征
  // ----------------------------------------------------------
  // 【改动18】前时相同样过滤填充值：前窗两条轨道各 4 景，某些像元可能只有一条轨道有数据，
  //   不过滤的话 median 会被填充值污染，vv_diff 反而不准。
  var s1_pre = s1preCol.map(dropFill).median().clip(roi);

  var vv_pre = s1_pre.select('VV').rename('VV_pre');
  var vh_pre = s1_pre.select('VH').rename('VH_pre');

  // 事件后最早 8 天：跨 orbit 40 与 113 两条轨道，掩膜取并集才能盖满研究区
  var t0 = ee.Date(s1postCol.aggregate_min('system:time_start'));
  var post8 = s1postCol
    .filterDate(t0, t0.advance(8, 'day'))
    .map(dropFill);

  // 【改动21】逐景去偏（DEBIAS_MODE = 'perImage'）
  //   每景各自减掉"它相对前窗基线的中位偏移"。实测本事件里 orbit 40 的偏移 +1.31~+1.75 dB、
  //   orbit 113 是 +0.25~+0.63 dB，差接近 0.9 dB；只扣一个全局中位数的话，orbit 40 区域会
  //   偏亮（洪涝低估）、orbit 113 区域会偏暗（洪涝高估），形成沿轨道的条纹。逐景扣完再合成
  //   才在空间上一致。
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

  // 【改动21】场景级偏移：测量并扣除
  //   'global'   ：扣的就是这个整幅偏移；
  //   'perImage' ：扣的是"逐景校正之后剩下的残差"（实测 +0.25 dB 量级）。
  //                逐景校正已经处理掉轨道间的差异（~1.06 dB），这里只是 0.25 dB 级微调，
  //                目的是让 VV_diff / VH_diff 的中位数彻底回到 0；不会重现"沿轨道条纹"。
  //   vvOff / vhOff 就是被扣掉的量（【改动38】原记录进汇总表 vv_offset_db / vh_offset_db 列，
  //   汇总表删除后只在 DIAG 输出的逐景偏移表里可见）。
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

  // 【改动34】新增水体判定同时要求：事件前非水 + 事件后为水 + 相对下降超阈值。
  //   前两项（vv_diff / vh_diff）是原规则，后四项是新增的"绝对量级"维度：
  //     事件前要够亮（> -15 / > -20）才承认是陆面，事件后要够暗（< -16 / < -22）才承认是水面。
  //   这样可排除"事件前已经是水体、仅因风场/粗糙度变化使 vv_diff 继续变负"的像元。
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

 
  // 4.5【改动25/26】光学证据（逐景算指数 → 时间维取统计量）
  // ----------------------------------------------------------

  // 逐景先算指数，再在时间维取统计量（S2_INDEX_STAT = 'max' / 'median'）：
  //   每景输出 [NDVI, MNDWI, S2_Valid]；S2_Valid 是该景"云掩膜后仍有观测"的 0/1 指示带。
  //   【改动26】S2_Valid 只作为逐景指示收集，最终**恒取 max**（见下），
  //     含义 = "窗口内至少有一次有效观测"，与原 temp1.5 的 s2Valid 语义完全一致。
  var s2IdxCol = s2Col.map(function (im) {
    var valid = s2ValidBand(im);
    return im.normalizedDifference(['B8', 'B4']).rename('NDVI')
      .addBands(im.normalizedDifference(['B3', 'B11']).rename('MNDWI'))
      .addBands(valid.rename('S2_Valid'));
  });

  // 指数（NDVI / MNDWI）按 S2_INDEX_STAT 取时间维统计量；S2_Valid 不参与该统计量。
  //   （s2Idx 里仍带一条 S2_Valid 带，但它已不再被使用，有效性统一走下面的 max 口径。）
  var s2Idx = ((S2_INDEX_STAT === 'median') ? s2IdxCol.median() : s2IdxCol.max())
    .clip(roi);

  // 【改动26】有效覆盖与统计量解耦（修复）
  //   旧写法 `s2Idx.select('S2_Valid')` 会让 0/1 指示带跟着一起被 median 折叠：
  //     "窗口内至少 1 景有效" 被悄悄变成 "超过一半的景有效"。
  //   同一批影像、同一个窗口，S2 有效覆盖会凭空下降——实测 18 天档（Summary7）：
  //     2020_0705 86.5% → 34.5%、2021_0823 99.8% → 91.9%（其余 3 场几乎不变）。
  //   覆盖率一掉，SAR 洪水候选就大批落入 Medium Flood（面积虚涨）、非洪涝类同步漂移，
  //   于是 S2_INDEX_STAT='median' 的对照会同时改动"口径"和"覆盖"两个变量，无法归因。
  //   恒取 max 之后：无论统计量切到哪一档，s2_valid_px 与 Medium 两类都与 'max' 档完全一致。
  var s2Valid = s2IdxCol.select('S2_Valid').max().unmask(0).gt(0).rename('S2_Valid');
  // 【改动48】NDVI 与 MNDWI 解耦：NDVI 改取窗口内逐景中位（median），
  //   MNDWI 仍走上面的 s2Idx（S2_INDEX_STAT = 'max'），否则会连带改
  //   opticalFlood -> label / stratum，违反「除 NDVI 外口径不动」。
  //   动机：共用 max 时 MNDWI 取自最湿那一景、NDVI 取自最绿那一景，
  //   可能不是同一天；实测 MNDWI>=0.2 且 NDVI>=0.5 有 50 点、仅 1 点真洪。
  //   median 下 NDVI(max) - NDVI(median) 即「被淹压低幅度」，本地可直接算。
  var ndvi = s2IdxCol.select('NDVI').median().clip(roi).rename('NDVI');
  var mndwi = s2Idx.select('MNDWI').rename('MNDWI');

  // ----------------------------------------------------------
  // 4.5b【改动39】原 4.5b 尾段诊断（【改动31】，开关 S2_TAIL_DIAG）已整块移除。
  //   它只回答"把重叠尾段截掉会丢多少晴空观测"，供当时给 2020_0628 /
  //   2024_0621_0628 / 2025_0522 定 s2PostEnd 用；三场都已定案，事件表按当前
  //   窗口实测越界命中为 0，该分支根本不会执行（其 reduceRegion 也确实包在
  //   `if (tailHits.length > 0)` 之内），留着只是死码。
  //   护栏保留：文件末尾的【改动29】启动自检 reportS2WindowOverlaps() 仍然每
  //   次加载跑一遍（纯 JS、不连 GEE、零算力），日后新增事件或改窗时照样报警。
  //   若某天真要重新量化"尾段丢多少"，按 doc/labelConsole2.md 的口径单独跑即可。
  // ----------------------------------------------------------

  var opticalFlood = mndwi.gt(MNDWI_THRESHOLD).unmask(0).and(s2Valid)
    .rename('Optical_Flood');
  // 【改动57】植被覆盖区淹没的光学分支（只在 High Flood 里用，见 highConfidenceFlood）
  //   与 opticalFlood 互斥（一个 > MNDWI_THRESHOLD，一个 ≤），合起来覆盖"光学上像水"的全部情形。
  //   注意：DIAG 分支的 sensCommon 仍用 opticalFlood，不跟着放宽，否则诊断表与历史不可比。
  var opticalFloodVeg = mndwi.lte(MNDWI_THRESHOLD)
    .and(ndvi.gte(NDVI_VEG_FLOOD_TH))
    .unmask(0).and(s2Valid)
    .rename('Optical_Flood_Veg');
  var opticalFloodUsed = opticalFlood.or(opticalFloodVeg);
  // 【改动57】原 opticalNonWater（`mndwi < 0 ∧ s2Valid`，与两条负类并列取"且"）已删除：
  //   负类光学改为与 SAR 路径配对（见 4.9），旧写法会让"事件前是水"路径在 High 列
  //   永远无法生效（真水面 MNDWI 通常 > 0）。与 v1 的【改动54】同一处理。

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
    .and(opticalFloodUsed)   // 【改动57】由 opticalFlood 放宽为 opticalFlood ∨ opticalFloodVeg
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
  //   【改动57】负类判据由「SAR 相对稳定（sarStable01）」改为两条互不约束的
  //   **绝对量级**路径，取「或」（与 code_accuraccy/validation_review_v1.js:1057-1109 同源）：
  //     pathPreWater     = 事件前已在 VV/VH 水体量级（本来就不是"新增洪涝"）
  //     pathPostNotWater = 事件后在 VV/VH 非水体量级（没到水体量级就不是洪涝）
  //   理由：|vv_diff − 中位| < 1.5 筛的是"这一景没采到洪峰"，不是"没被淹"，
  //   与洪涝与否只是相关不是因果；按它判负类会把变化很大但都不成水的像元
  //   （如 vv_pre=−5 → vv_post=−10、vv_pre=−18 → vv_post=−22）排除在负类外，
  //   覆盖面过窄。
  //   阈值（【改动57】按 v1 说明文档 5.1 表【改动56】落地）：两条路径各修一条轴，交叉不动。
  //     pathPreWater     VV 用 VV_PRE_NONWATER_TH(-15)、VH 仍用 VH_POST_WATER_TH(-22)
  //     pathPostNotWater VV 仍用 VV_POST_WATER_TH(-16)、VH 用 VH_PRE_NONWATER_TH(-23)
  //   ①pre 侧 VV −16 → −15 是**补死区**：正类"事件前非水"要 vv_pre > -15，原负类要
  //     vv_pre < -16，[−16,−15] 宽 1 dB 两类都不认领；对齐后两类在该轴严格互补。
  //   ②post 侧 VH −22 → −23 是**放宽覆盖面、不是补死区**：post 侧 VV 以 −16 精确互补
  //     本无死区，VH 侧原也以 −22 精确互补；改成 −23 后 VH_post_c ∈ (−23,−22] 的像元
  //     也满足"事件后非水"，负类在 VH 轴扩大 1 dB，代价是夹带少量真淹没。
  //   ③交叉组（pre 的 VH、post 的 VV）不动：两处调整各修一条轴，交叉改会同时动到
  //     另一条路径的语义。
  //   口径：pre 侧用 raw（vv_pre 无去偏版本，去偏只作用于 post 侧，见 :870-871），
  //   post 侧用 vv_post_c / vh_post_c（与正类 sarFlood 同源）。
  // ----------------------------------------------------------
  var pathPreWater = vv_pre.lt(VV_PRE_NONWATER_TH)
    .and(vh_pre.lt(VH_POST_WATER_TH));
  var pathPostNotWater = vv_post_c.gt(VV_POST_WATER_TH)
    .and(vh_post_c.gt(VH_PRE_NONWATER_TH));

  // 负类 SAR 核：两条路径取或，且必须有 S1 观测（绝对量级判定离不开 SAR）。
  var negSarCore = pathPreWater.or(pathPostNotWater).unmask(0).and(s1Valid);

  // High Non-Flood 的光学项与 SAR 路径配对（取代原 opticalNonWater 并列取"且"）：
  //   pathPreWater     → 光学也判水（MNDWI > 0.2）："事件前就是水面"两套传感器一致；
  //   pathPostNotWater → 光学也判干（MNDWI < 0.2）："事件后未成水"两套传感器一致。
  //   【改动58】post 侧门槛由 MNDWI < 0 放宽到 MNDWI < 0.2（= MNDWI_THRESHOLD），
  //     与 pre 侧的 MNDWI > 0.2 在光学轴上严格互补，5.1 表光学行据此对齐。
  //   mndwi 只在 s2Valid 内有意义，故先 updateMask(s2Valid) 再判，
  //   最后统一 unmask(0).and(s2Valid)：无 S2 处直接判否，交给 Medium 列承载。
  var mndwiW = mndwi.updateMask(s2Valid);
  var highNonFloodOptical = pathPreWater.and(mndwiW.gt(MNDWI_THRESHOLD))
    .or(pathPostNotWater.and(mndwiW.lt(MNDWI_THRESHOLD)))
    .unmask(0).and(s2Valid);

  // 本列不再重复写 .and(s2Valid)：该约束已由 highNonFloodOptical 末尾的 .and(s2Valid) 承载。
  // 与正类互斥由构造保证，故不再写三条 .not()：
  //   pathPreWater    要 vv_pre  < VV_PRE_NONWATER_TH(-15)，sarFlood 要 vv_pre  > -15 → 互斥
  //                   （按 5.1 表对齐到 −15 后，两侧仍以同一常量严格互补）；
  //   pathPostNotWater 要 vv_post_c > -16，                 sarFlood 要 vv_post_c < -16 → 互斥；
  //   而 highFlood01 / mediumFlood01 都由 sarFlood01 再加条件得到（⊂ sarFlood01）。
  //   调阈值后的最终兜底仍在下方的 anyFlood01.not()。
  var highConfidenceNonFlood = negSarCore
    .and(highNonFloodOptical)
    .and(nonPermanentWater)
    .rename('HighConfidenceNonFlood');

  // Medium Non-Flood 不含任何光学项（它的定义就是"窗口内无 S2"）。
  // 与正类互斥同样由 negSarCore 的构造保证，最终兜底在下面的 anyFlood01.not()。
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
  // 4.10【改动8】最终 label 与置信度来源（含正负冲突保护 + conf 分带）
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
  // 4.10b【改动34】判读分层带 + 旧规则标签（回答"新阈值到底删掉了什么"）
  //   分层值：
  //     0 = 非洪涝（新规则 label = 0，含 High / Medium Non-Flood）
  //     1 = High Flood（新规则判洪 + 光学背书，conf_flood = 2）
  //     2 = Medium Flood（新规则判洪 + 窗口内无 S2，conf_flood = 1）
  //     3 = 版本差异层：约束前判洪、约束后不判洪，原因 = 事件前已经是水（未过 pre 条件）
  //     4 = 版本差异层：约束前判洪、约束后不判洪，原因 = 事件前非水、但事件后不够暗（未过 post 条件）
  //     5 =【改动44】漏检候选层：SAR 六条件（两条相对阈值 + 四条绝对阈值）全部成立、非永久水、
  //         坡度合格，但窗口内有 S2 且光学判为非水（MNDWI ≤ MNDWI_THRESHOLD）。这类像元最终
  //         **被掩掉（label = −1 掩膜未定）而不是记 0**，见下面的推导。它是"SAR 说水、光学
  //         说干"，是当前标签唯一还有系统性漏检风险的来源；单独拆出来才有可估的漏检样本。
  //         注意：该层是固定配额的非随机分层抽样，且像元 label = −1、不在 knownArea 的
  //         混淆矩阵内，因此**不能直接并入 Recall** 的分子分母，须先定加权口径。
  //         【改动44】之前第 5 层不存在：这类像元既不在 knownArea（label 无值），也不在
  //         droppedByNewThr，改动前的五层里**一个都抽不到**——这正是 "Recall 恒为 1.000" 的构造性原因。
  //   差异层按**最终标签**定义（旧规则 label = 1 且新规则 label ≠ 1），也就是 Summary10 比
  //   Summary11 多出来（随后被删掉）的那些像元；候选层面被删、但本来就不进标签的像元
  //   （永久水体、坡度不合格、光学/时相不满足）不在其中，也不需要判读。
  //   第 3、4 层正是本次阈值评价的关键：
  //     第 3 层若多数被判为"事件前确实已有水体" → 排除旧水是对的，pre 阈值可以保留甚至收紧；
  //     第 4 层若大量被判为真洪水        → post 阈值（-16 / -22）偏严，砍掉了真实淹没。
  //   （新规则 ⊂ 旧规则：新增的 4 个条件只会删像元、不会新增像元，所以"新判洪但旧不判"不存在。）
  //   【改动44】勘误：先前设想的漏检层定义 `oldSarFlood01 ∧ ¬s1Valid`（"SAR 相对下降成立
  //   但缺 S1 有效观测"）是**空集**——`oldSarFlood01`（见下方 var oldSarFlood01 定义）末尾
  //   已 `.and(s1Valid)`，再与 `s1Valid.not()` 相交恒为空。第 5 层因此改用下面的"光学否决"定义。
  // ----------------------------------------------------------
  var oldSarFlood01 = vv_diff.lt(VV_THRESHOLD).and(vh_diff.lt(VH_THRESHOLD))
    .unmask(0).and(s1Valid);
  // 旧规则的洪涝标签（约束前的 floodUsed，其余条件与新版完全相同；同样尊重
  //   USE_MEDIUM_AS_FLOOD 开关，否则把开关改成 false 时 old_label 会算错）
  // 【改动57·有意保留】旧规则基线仍用**严格** opticalFlood（不含植被分支）：
  //   old_label / old_sar_flood / 第 3、4 层都是"改动34 口径"的对照基线，
  //   若把植被分支并进 oldHighFlood01，droppedByNewThr 会额外吃进"相对阈值过、
  //   绝对阈值不过、但 NDVI ≥ 0.3"的像元，层 3/4 的含义就不再是单纯的阈值效应。
  //   正类新口径只作用于 highConfidenceFlood（见 4.7）。
  var oldHighFlood01 = oldSarFlood01.and(opticalFlood)
    .and(nonPermanentWater).and(lowSlope).unmask(0);
  var oldMediumFlood01 = oldSarFlood01.and(s2Valid.not())
    .and(nonPermanentWater).and(lowSlope).unmask(0);
  var oldFloodUsed = USE_MEDIUM_AS_FLOOD
    ? oldHighFlood01.or(oldMediumFlood01) : oldHighFlood01;
  var droppedByNewThr = oldFloodUsed.and(floodUsed.not());
  var preLooksWater = vv_pre.lte(VV_PRE_NONWATER_TH).unmask(0)
    .or(vh_pre.lte(VH_PRE_NONWATER_TH).unmask(0));
  var cutPreWater = droppedByNewThr.and(preLooksWater);
  var cutPostWeak = droppedByNewThr.and(preLooksWater.not());

  // 【改动44】第 5 层：漏检候选层（SAR 说水、光学说干）
  //   条件 = SAR 六条全过（sarFlood01 已含 s1Valid）∧ 非永久水 ∧ 坡度合格
  //          ∧ 窗口内有 S2 观测 ∧ 光学判为非水（既非 MNDWI > MNDWI_THRESHOLD，
  //          也未触发【改动57】的植被分支，即 ¬opticalFloodUsed）
  //   这类像元最终 label 被掩掉而非记为 0：
  //     floodUsed = highFlood01 ∨ mediumFlood01，前者要 opticalFloodUsed、后者要 s2Valid.not()，
  //     这里两者都不满足 → floodUsed = false；而 nonFloodUsed 要 negSarCore ∧ sarFlood01.not()
  //     （【改动57】起；旧口径是 sarStable01 ∧ sarFlood01.not()），
  //     这里 sarFlood01 = true → 也被否掉。于是 knownArea = false。
  //   所以【改动44】之前它们既不在 knownArea，也不在 droppedByNewThr（后者要 oldFloodUsed，
  //   oldHigh 要光学、oldMedium 要无 S2），此前的五层一个都抽不到 —— 这解释了「前三层 135 点
  //   在阈值放宽到极限时预测零变化」，也解释了 Recall 恒为 1.000。
  //   【口径说明】这一层问的是"S2 判非水是否否掉了真淹没"，而不是"SAR 变化本身不成立"
  //   （后者是旧规则的漏检，与【改动34】四条绝对阈值无关）。若该层判读后真洪占比高，
  //   说明矛盾在光学项（MNDWI_THRESHOLD / S2 时相），而不是四条 S1 阈值。
  //   【改动57】判据里的 ¬opticalFlood 改为 ¬opticalFloodUsed，否则已由植被分支判成
  //   High Flood 的像元会同时落进本层，而本层的 .where 在 stratum 里写在层 1 之后、
  //   会把它们覆盖成 5（层间不再互斥）。与 v1 的 :1182 同口径。
  var missedByOptical = sarFlood01.and(s2Valid).and(opticalFloodUsed.not())
    .and(nonPermanentWater).and(lowSlope).unmask(0);

  // 可抽样区 = 新规则有标签的像元 ∪ 被删掉的像元 ∪【改动44】漏检候选层
  //   （其余像元是 Unknown：前后缺 SAR 观测、永久水体、坡度不合格等，不参与判读）
  var samplable = knownArea.or(droppedByNewThr).or(missedByOptical);
  var stratum = ee.Image(0)
    .where(cutPreWater, 3)
    .where(cutPostWeak, 4)
    .where(highFlood01, 1)
    .where(mediumFlood01, 2)
    .where(missedByOptical, 5)
    .updateMask(samplable)
    .rename('stratum');
  // 新标签（1 = 洪涝 / 0 = 非洪涝 / -1 = 掩膜未定）
  var newLabelBand = label.unmask(-1).rename('new_label');
  // 旧标签：非旧洪涝像元在新旧两版里的"非洪涝判定"条件完全相同（改动34 没动 s2Valid /
  //   nonPermanentWater / lowSlope，【改动57】改的是 negSarCore 与 highNonFloodOptical，
  //   对新旧两版同样生效、不构成差异），所以
  //   旧标签 = 新标签，仅在"旧规则判洪"处强制为 1。这样导出的 CSV 能直接做前后 2×2 对比。
  var oldLabelBand = newLabelBand.where(oldFloodUsed, 1).rename('old_label');
  var oldSarFloodBand = oldSarFlood01.toInt().rename('old_sar_flood');

  // 各层像元数（在判读抽样尺度 REVIEW_SAMPLE_SCALE 上数像元，与 7.1 的抽样尺度一致）：
  //   判读抽样按"每层实际像元数"取 min，像元少的层不会被硬抽。频率直方图只发一次请求，
  //   正式判读时在 console 打印备查。
  //   【改动35】这里从 SAMPLE_SCALE(100 m) 改为 REVIEW_SAMPLE_SCALE：直方图的计数单位必须
  //   与抽样单位相同，否则 min() 拿到的是"100 m 格数"，会把像元少的层压到上限以下（例如某层
  //   10 m 有 1800 个像元、落到 100 m 只剩 18 格，就只会抽 18 点而不是 20 点）。
  //   【改动41】REVIEW_SAMPLE_SCALE 由 10 m 改为 30 m（10 m 下点数过多、单场跑不出来）。
  var stratumHist = stratum.reduceRegion({
    reducer: ee.Reducer.frequencyHistogram(), tileScale: 8, geometry: geom,
    scale: REVIEW_SAMPLE_SCALE, bestEffort: true, maxPixels: 1e10
  });
  print('【改动34】' + ev.name + ' 判读分层像元数'
    + '（0=非洪涝 / 1=High洪涝 / 2=Medium洪涝 / 3=版本差异·前已是水 / 4=版本差异·后不够暗'
    + ' / 5=【改动44】漏检·SAR说水光学说干）:',
    stratumHist);

  // ----------------------------------------------------------
  // 4.11 特征栈（波段名/顺序与原 temp.js 完全一致，下游脚本无需改）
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

  // label 保留掩膜：Unknown 区域（knownArea 之外）在 label 带上无值。
  //   注意——抽样时必须配 dropNulls:false（见 7.1 buildReviewPoints），
  //   否则层 3/4 的像元按构造就在 knownArea 之外，会被整层当作含 null 丢弃。
  var sampleImage = featureStack
    .addBands(label)
    .addBands(confFlood)
    .addBands(confNonFlood);

  // 【改动34】判读用影像 = 训练样本影像 + 分层带 + 新旧标签 + 事件前/后原始后向散射。
  //   VV_pre / VH_pre / VV_post_c / VH_post_c 正是 4 个新阈值的直接输入，
  //   判读"事件前是不是已经是水、事件后到底有没有到水体量级"必须看得到，
  //   否则只凭 VV_diff / VH_diff 无法区分"旧水"和"真实新增洪水"。
  //   注意：这些带只加在判读影像上，不进入 featureStack（训练样本列保持原样）。
  var reviewImage = sampleImage
    .addBands(stratum)
    .addBands(newLabelBand)
    .addBands(oldLabelBand)
    .addBands(oldSarFloodBand)
    .addBands(vv_pre.rename('VV_pre'))
    .addBands(vh_pre.rename('VH_pre'))
    .addBands(vv_post_c.rename('VV_post_c'))
    .addBands(vh_post_c.rename('VH_post_c'));

  // ----------------------------------------------------------
  // 4.12【改动38】原每时段像元统计（countImage 8 波段 + counts reduceRegion，scale = 100 m，
  //   tileScale 8，bestEffort，maxPixels 1e10）已整块移除。
  //   它此前只被两处消费：4.14 汇总表（已移除）与两条 print。
  //   本文件只做目视判读精度评价，逐场洪涝/非洪涝像元数不再是判读输入；
  //   删掉后每场少一次全幅 100 m sum（对标度最大的那次 reduceRegion）。
  //   需要这些计数时看主脚本 code/pseudo_labels1.js 的 Summary 表或它自己的 console 打印。
  // ----------------------------------------------------------

  // 【改动38】原 4.14 汇总行（summaryBase + counts 7 列 + s1_valid_cover + 偏移量 +
  //   nFloodAt(-3.5/-4.5) 阈值敏感性 + flood_area_km2/valid_area_km2 两次 pixelArea
  //   + sample_count/status）与 4.15 S2 光学覆盖质控（s2_qc_flag）已整块移除。
  //   它们只产出汇总表，判读台不消费；其中 nFloodAt 两次全幅 sum、两次 pixelArea 全幅 sum
  //   是每场较重的阻塞调用。
  //   注：sensCommon / lowSlope / nonPermanentWater / opticalFlood / s2Valid 等局部量本身保留，
  //   它们仍是标签与分层带（label / conf_* / stratum）的上游。

  // ----------------------------------------------------------
  // 4.16【改动22】诊断输出（DIAG = true 时才跑）
  //   正式跑数据保持 false；复核单个事件时打开，看四项：
  //   (1) 逐景偏移一览  —— QC：有无偏移离群的景、两条轨道差多少
  //   (2) 5 档阈值敏感性 —— 论文稳健性表（【改动38】汇总表已移除，这里只打全表）
  //   (3) 参考期基线检验 —— 论证"背景漂移真实存在"，换研究区/换季节时重跑
  //                         2025_0607 的结论备查：orbit 40 ≈ 0，orbit 113 ≈ −1.1 dB
  //   (4) 目视图层 —— 判断"去偏新增"像元的形态；三层是包含关系，一次只开一层看
  // ----------------------------------------------------------
  if (DIAG) {
    // 【改动38】sensCommon 原本定义在 4.14 汇总行里（nFloodAt 的共用条件），
    //   汇总行删除后它只剩这里的诊断用途，故移进 DIAG 分支本身。
    var sensCommon = s1Valid.and(lowSlope).and(nonPermanentWater)
      .and(opticalFlood.or(s2Valid.not()));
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
    // 新增像元只有几百个 100 m 像元，zoom 到 12 级以上才看得清；
    // 需要更醒目可以自己加膨胀，例如 .focal_max(2)
    Map.addLayer(sarFlood01.and(floodRawOnly.not()).selfMask(),
      {palette: ['magenta']}, '去偏新增');
  }

  return {
    name: ev.name,
    skipped: false,
    // 【改动38】原 summary: summary 已移除（汇总表链整块删除）。
    // 【改动34】判读台专用：分层抽样影像、分层带、分层像元数、本事件 ROI
    reviewImage: reviewImage,
    stratum: stratum,
    stratumHist: stratumHist,
    roi: roi,
    featureStack: featureStack,
    label: label,
    highConfidenceFlood: highConfidenceFlood,
    mediumConfidenceFlood: mediumConfidenceFlood,
    highConfidenceNonFlood: highConfidenceNonFlood,
    mediumConfidenceNonFlood: mediumConfidenceNonFlood,
    sarFlood: sarFlood,
    sarStable: sarStable01,
    mndwi: mndwi,
    s2Valid: s2Valid,
    s2_rgb: s2Col.median().clip(roi),   // 【第二阶段】判读用 S2 真彩色（不影响伪标签与抽样）
    s1_pre: s1_pre,
    s1_post: s1_post
  };
}

// ============================================================================
// 【改动31】把"本场 S2 后窗是否伸进后面某场暴雨"抽成一个可复用的小函数：
//   【改动29】的启动自检（下面 reportS2WindowOverlaps）用它打全表。
//   （原先 4.5b 的越界尾段诊断也用它做判定，那段已在【改动39】移除。）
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
    if (b.isControl) continue;      // 【改动33】对照事件不是暴雨，不参与越界判定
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
// 【改动29】相邻暴雨的"S2 后窗越界"启动自检（纯 JS，不连 GEE，脚本加载时跑一次）
//   背景：2020_0628 / 2024_0621 都是靠**手工** s2PostEnd 躲开"下一场暴雨"的。这种"靠人记得"
//   的约束必然会有漏网的：Summary8 里就发现 2025_0522 的 S2 后窗（止于 2025-06-09）
//   已经伸进了 2025_0607 的暴雨时段（起于 2025-06-07），重叠 2.7 天，此前无人察觉。
//   而逐景 max 取的是窗口内的**峰值**，重叠就等于把后一场的水并进前一场的标签
//   （同一批像元被两个事件重复打标 → 标签混淆；若两场分处训练/验证两侧 → 训练集泄漏）。
//   这里把全部事件两两比一遍：凡"另一场的暴雨起点落在本场 S2 后窗之内"就报警。
//   处置：给前一场指定 s2PostEnd（截到后一场起点之前），或把两场合并为一场（见【改动28】）。
// ============================================================================
function reportS2WindowOverlaps() {
  var hits = [];
  // 【改动33】只对真正的暴雨事件做越界自检（对照事件排除在外，否则会误报）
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
    print('【改动29】S2 后窗越界自检：未发现相邻暴雨窗口重叠。');
  } else {
    print('⚠ 【改动29】S2 后窗越界自检：发现 ' + hits.length
      + ' 处与下一场暴雨重叠——逐景 max 会把后一场的水并进前一场标签，'
      + '请给前一场指定 s2PostEnd（截到后一场起点之前）或把两场合并为一场。');
    hits.forEach(function (h) { print('   · ' + h); });
  }
}
reportS2WindowOverlaps();


// 5.【改动12】逐时段执行（原 temp.js 只执行一次 2016 事件）
var EVENTS_TO_RUN = EVENTS;
if (RUN_EVENT_NAMES !== null) {
  EVENTS_TO_RUN = EVENTS.filter(function (ev) {
    return RUN_EVENT_NAMES.indexOf(ev.name) !== -1;
  });
  print('仅运行指定时段:', RUN_EVENT_NAMES);
} else {
  // 【改动33】全量运行 = 只跑 18 场暴雨；对照事件（isControl）必须点名才跑，
  //   否则它们会混进汇总表、把"训练候选/仅验证"的划分搅乱。
  EVENTS_TO_RUN = EVENTS.filter(function (ev) { return !ev.isControl; });
  print('全量运行：暴雨事件 ' + EVENTS_TO_RUN.length + ' 场（对照事件需在 RUN_EVENT_NAMES 里点名）');
}

var results = EVENTS_TO_RUN.map(buildEvent);

print('========================================');
print('完成时段数: ' + results.length
  + ' | 其中跳过（无 S1）的时段: ' + results.filter(function (r) {
    return r.skipped;
  }).length);
// 【改动38】原「每时段汇总表: summaryFC」这条 print 已随汇总表链移除
//   （它一旦出现在 Console，GEE 就会把整条 4.14/4.15 汇总链求值一遍）。


// ============================================================================
// 6.【改动14】显示 —— 【第二阶段】已移除：伪标签图层会暴露答案（文档第十六节），
//    判读阶段的图层统一交给文件末尾的判读台 renderEventLayers()。

// 7.【改动13】导出 —— 【改动38】已无任何 Export：
//   原 EXPORT_SUMMARY（每时段汇总表）随汇总表链移除；
//   更早的 EXPORT_ALL / EXPORT_PER_EVENT（样本 CSV）在【改动37】随样本点链移除。
//   本文件唯一的成果出口是第二部分的「导出判读结果 CSV」按钮（exportRecords()）。


// ============================================================================
// ==============  第二部分（第 7–9 步）：目视判读 · Reference 录入  =========
// ============================================================================
// 本段完全复用上面 results 里已经算好的证据图层与验证点，不重算任何特征。
//
// 为什么这么接：
//   1) 点位来源：伪标签生成脚本导出的点 CSV 只有属性、没有几何（selectors 里没写
//      '.geo'），拿回来无法落图；所以判读点位直接在内存里按层抽（geometries: true），
//      用同一套 SAMPLE_SEED；【改动35】抽样尺度改用 REVIEW_SAMPLE_SCALE，不再用统计尺度
//      SAMPLE_SCALE；【改动41】该常量由 10 m 改为 30 m（10 m 下点数过多、单场跑不出来）。
//      【改动34】抽法从"按 label 抽正负两类"改成"按分层抽"（见 7.1；【改动44】起六层）：
//      非洪涝 / High Flood / Medium Flood / 版本差异·前已是水 / 版本差异·后不够暗 /
//      漏检候选·SAR说水光学说干，
//      每层上限见 REVIEW_POINTS_PER_STRATUM（像元不足时取实际数量）。
//   2) 开卷偏差：文档第十六节要求正式判读**不显示伪标签**。这里默认不加载 label /
//      High Flood / Medium Flood 图层，验证点统一成一种颜色，也不显示
//      conf_flood / conf_nonflood（它们是"答案"的一部分）；自查时才用开关打开。
//   3) 记录方式：GEE 不能把人工判断写回 FeatureCollection 属性，所以判读结果先存在
//      JS 内存里（面板上点 Flood / Non-Flood / Uncertain 记录一条并自动跳下一点），
//      判读完成后一次性导出 CSV，并另打印一份精简 JSON 作为备份。
//
// 【重要】Code Editor 每次 Run 都会重置脚本状态：请在一次会话内判读完并导出；
//         中途要停，先点"打印已判 JSON"把结果贴到本地保存。
// ============================================================================

// ---- 判读台配置 ----
var REVIEW_SHOW_EVIDENCE = true;     // 证据图层总开关（S1 / S2 / JRC / DEM / Slope）
var REVIEW_HIDE_PSEUDO = true;       // 隐藏伪标签置信度（对应文档第十六节）
var REVIEW_POINT_COLOR = 'yellow';   // 待判点统一颜色（不按伪标签着色）
var REVIEW_CURRENT_COLOR = 'red';    // 当前判读点高亮色
var REVIEW_JUMP_ZOOM = 15;           // 跳到某点时的缩放级别
var REVIEW_AUTO_NEXT = true;         // 记录后自动跳到下一点
var EXPORT_BLANK_SHEET = false;      // true = 另导一份"线下判读底表"（reference / confidence 留空）

// ---- 【改动34】判读分层与每层点数 ----
//   值 = buildEvent 里 stratum 带的像元值；六层含义见 4.10b。
//   3、4 两层是"约束前判洪、约束后被删"的差异层，是判断阈值松紧的关键，点数给得多一些。
//   【改动44】新增第 5 层（漏检候选：SAR 六条全过、非永久水、坡度合格，但窗口内有 S2 且
//     光学判为非水）——它补上了"SAR 说水、光学说干"这个此前抽不到的格子，才有可估的漏检样本
//     （固定配额的非随机分层抽样，且像元 label = −1，**加权口径未定前不能直接并入 Recall**）。
//   0/1/2 三层用于算 Precision / Recall 的总体水平，对四阈值不敏感，不必多抽。
//   总点数 ≈ 事件数 × Σ(下面六个数)，【改动45】后每场 360、全量 18 场最多 6480 点；
//   单次会话判不完就按事件分批跑（用 RUN_EVENT_NAMES 点名几场）。
var REVIEW_STRATA = [
  {value: 0, key: 'nonflood',     name: '非洪涝（新规则未判洪）'},
  {value: 1, key: 'high_flood',   name: 'High Flood（判洪 + 光学背书）'},
  {value: 2, key: 'medium_flood', name: 'Medium Flood（判洪 + 无 S2）'},
  {value: 3, key: 'cut_prewater', name: '版本差异·事件前已是水（被删）'},
  {value: 4, key: 'cut_postweak', name: '版本差异·前非水但后不够暗（被删）'},
  {value: 5, key: 'missed_optical', name: '漏检候选·SAR说水但光学说干'}
];
// 【改动45】配额定稿（2026-10-20）：0/1/2 = 20/20/20，3/4/5 = 100/100/100，每场 360 点。
//   依据是 30 m 分层诊断实测格数（2016_0630 六层 1,794,269 / 92,940 / 156,065 / 51,615 /
//   86,301 / 38,397；2023_0719 层 2 为 0，其余 1,098,431 / 9,151 / - / 5,352 / 11,631 /
//   5,982），上限远低于格数，`min(上限, 该层格数)` 不会压点。
//   3/4/5 各 100 点：这三层是唯一带阈值信号的层，单场 100 点把误删率 CI 从 40 点时的
//   ±12.6pp 压到 ±8.0pp，两场合并 200 点约 ±5.7pp；否则连"误删率是 10% 还是 30%"都分不开。
//   0/1/2 本轮无阈值信号（放宽到 −99/−99/+1/+1 时预测零变化），保留 20 点只做标签抽查，
//   精度评价留到新阈值重跑主脚本后另抽，不在这批点上勉强兼顾。
//   2023_0719 层 2 按构造为空（该场 S2 覆盖 1.000，mediumFlood01 要求 s2Valid.not()），
//   实际返回点数应为 360 / 340，【改动40】的请求数 vs 返回数 print 可自检。
var REVIEW_POINTS_PER_STRATUM = {
  nonflood: 20,
  high_flood: 20,
  medium_flood: 20,
  cut_prewater: 100,
  cut_postweak: 100,
  missed_optical: 100
};
function stratumName(v) {
  var x = Number(v);
  for (var i = 0; i < REVIEW_STRATA.length; i++) {
    if (REVIEW_STRATA[i].value === x) { return REVIEW_STRATA[i].key; }
  }
  return 'unknown(' + v + ')';
}
// 服务端用的同一张表（按 stratum 值索引，顺序必须与 REVIEW_STRATA 一致）
var STRATUM_NAMES = ee.List(REVIEW_STRATA.map(function (s) { return s.key; }));

// 判读结果导出的列 = 判读底表列 + reference / confidence
//   split        = tune（调参集）/ valid（独立验证集），按事件留出，见第 2 节
//   stratum      = 抽样分层（0/1/2/3/4/5，分析时用它分组）
//   stratum_name = 分层名（服务端按 stratum 值映射，便于直接读表）
//   new_label    = 【改动34】新规则标签（1 = 洪涝 / 0 = 非洪涝 / -1 = 掩膜未定）
//   old_label    = 旧规则标签（同口径），new_label 与 old_label 的差异就是这次加约束的净效应
//   old_sar_flood= 旧 SAR 候选（只看 vv_diff / vh_diff 两项，1/0），用于区分"候选层面被删"与"标签层面被删"
//   pseudo_label = 等价于 new_label，保留旧列名，供本地精度核算直接读
//   VV_pre / VH_pre / VV_post_c / VH_post_c = 4 个新阈值的直接输入，便于事后复核与标定
var REVIEW_SELECTORS = [
  'point_id', 'event_id', 'split', 'stratum', 'stratum_name',
  'pseudo_label', 'new_label', 'old_label', 'old_sar_flood',
  'longitude', 'latitude',
  'conf_flood', 'conf_nonflood',
  'VV_pre', 'VH_pre', 'VV_post_c', 'VH_post_c',
  'VV', 'VH', 'VV_diff', 'VH_diff', 'VV_ratio',
  'NDVI', 'MNDWI', 'DEM', 'slope', 'S2_Valid'
];

// 静态判读参考图层（与事件无关）
var REVIEW_JRC = ee.Image('JRC/GSW1_4/GlobalSurfaceWater')
  .select('occurrence').clip(DEFAULT_ROI);

// ---------------------------------------------------------------------------
// 7.1【改动34】判读点表：按"分层"抽样（【改动44】起六层），不再是"按 label 抽正负两类"
//   旧写法只从训练样本里取 label = 0 / 1，**永远抽不到"版本差异层"**（约束前判洪、
//   约束后被删的像元）——而那一层恰恰是判断阈值松紧的关键，Summary11 面积 -65.6% 是否
//   合理就靠它。这里直接从 r.reviewImage（含 stratum 带）上抽，每层点数取
//     min(REVIEW_POINTS_PER_STRATUM[key], 该层实际像元数)
//   像元少的层不会被硬抽；某层像元数为 0 时该层不出点。
//   点自带 point_id / split / stratum / pseudo_label(= new_label) / old_label / 经纬度。
// ---------------------------------------------------------------------------
// ===========================================================================
// 【改动48】判读台整块停用（2026-10-22）—— temp 副本同步版
//   本轮不做抽样、不做判读：用已有 700 个判读点的坐标，在新口径
//   （S2_CLOUD_MASK = 'SCL_AND_QA60' + NDVI 取 median）下按事件逐场重采
//   NDVI / MNDWI，导出后与旧 CSV 按 point_id 对齐做差值分析。
//   停用范围：7.1 分层抽样建点（histCount / buildReviewPoints / results.forEach）、
//   7.2 判读状态与图层管理、7.3 判读面板与启动调用。
//   仍生效的：REVIEW_STRATA / REVIEW_POINTS_PER_STRATUM / STRATUM_NAMES /
//   REVIEW_SELECTORS（重采用得到），以及 buildEvent 里的 stratumHist 诊断打印。
//   恢复方式：删掉本块每行行首的 '// '，并把末尾 RECOLLECT_MODE 置 false。
// ===========================================================================
// function histCount(hist, v) {
//   // frequencyHistogram 的键是字符串；整数带一般是 '3'，这里兼容 '3.0'
//   var a = hist[String(v)];
//   if (a === undefined) { a = hist[String(v) + '.0']; }
//   return a || 0;
// }
//
// function buildReviewPoints(r) {
//   // 返回 {fc, requested}：requested = min(上限, 该层像元数) 求和（发出去的点数），
//   //   fc.size() = 实际返回的点数。两者不等说明抽样影像里有波段把候选点筛掉了
//   //   （【改动40】之前 label 带的掩膜就造成过 140 → 60）。
//   var hist = (r.stratumHist.getInfo() || {}).stratum || {};
//   var classValues = [];
//   var classPoints = [];
//   var total = 0;
//   REVIEW_STRATA.forEach(function (s) {
//     var cap = REVIEW_POINTS_PER_STRATUM[s.key] || 0;
//     var n = Math.round(Math.min(cap, histCount(hist, s.value)));
//     if (n > 0) {
//       classValues.push(s.value);
//       classPoints.push(n);
//       total += n;
//     }
//   });
//   if (total === 0) { return {fc: ee.FeatureCollection([]), requested: 0}; }
//
//   var fc = r.reviewImage.stratifiedSample({
//     numPoints: total,
//     classBand: 'stratum',
//     region: r.roi,
//     // 【改动35】判读点按 REVIEW_SAMPLE_SCALE 抽，不再用统计尺度 SAMPLE_SCALE(100 m)：
//     //   用 100 m 会把点位落到格中心、取值是格内聚合值，与判读员在原生影像上目视的
//     //   "这一点是不是水"错位（实测同一可差 5 dB 量级）。
//     //   【改动41】该常量由 10 m 改为 30 m，取折中：既不是统计尺度的百来米聚合值，
//     //   又比 10 m 点数少一个量级（10 m 下单场点数过多、判读台跑不出来）。
//     //   已知代价：30 m 下导出的 VV_pre/VH_pre/VV_post_c/VH_post_c/MNDWI 都是 30 m 聚合值，
//     //   而它们正是四个阈值的直接输入；用聚合值标定像元级阈值不能直接回填主脚本。
//     scale: REVIEW_SAMPLE_SCALE,
//     classValues: classValues,
//     classPoints: classPoints,
//     geometries: true,
//     seed: SAMPLE_SEED,
//     // 【改动40】必须显式关掉 dropNulls：reviewImage 里带着 label 带（sampleImage
//     //   :1194-1197），而 label 的掩膜是 knownArea（:1063 / :1027-1047）；层 3/4 的像元
//     //   按构造是 droppedByNewThr = oldFloodUsed ∧ ¬floodUsed（:1118），全在 knownArea
//     //   之外 → label 带上无值。默认 dropNulls:true 会把这些候选点当"含 null"整层剔掉，
//     //   请求 140 点只返回 60 点（实测 2020_0705 = 20/20/20/0/0）。层 0/1/2 在 knownArea
//     //   内、label 有值，所以只有 3/4 两层消失。排除 Unknown 已由 stratum 自身的掩膜
//     //   samplable（:1142）完成，此处不需要 label 再筛一次。第 5 层同理（label 也是 −1）。
//     dropNulls: false,
//     tileScale: 4
//   });
//   var mapped = fc.map(function (f) {
//     var c = f.geometry().coordinates();
//     return f.set({
//       point_id: ee.String(r.name).cat('_').cat(ee.String(f.get('system:index'))),
//       event_id: r.name,
//       // 按事件留出：调参集 / 独立验证集（见第 2 节 VALIDATION_EVENT_NAMES）
//       split: eventSplit(r.name),
//       stratum_name: STRATUM_NAMES.get(ee.Number(f.get('stratum')).toInt()),
//       pseudo_label: f.get('new_label'), // 新规则标签：1 / 0 / -1（-1 = 掩膜，未定）
//       longitude: c.get(0),
//       latitude: c.get(1)
//     });
//   });
//   return {fc: mapped, requested: total};
// }
//
// var REVIEW_EVENTS = [];    // 参与判读的事件名
// var REVIEW_POINTS = [];    // 与 REVIEW_EVENTS 一一对应的验证点表
// var REVIEW_COUNTS = [];    // 与 REVIEW_EVENTS 一一对应的实际点数（JS 数值）
// var REVIEW_RESULTS = [];   // 与 REVIEW_EVENTS 一一对应的 results 元素（取证图层用）
// var REVIEW_REQUESTED = []; // 与 REVIEW_EVENTS 一一对应的请求点数（Σ min(上限, 该层像元数)）
//
// results.forEach(function (r) {
//   if (r.skipped) { return; }
//   var built = buildReviewPoints(r);
//   var n = built.fc.size().getInfo();
//   if (n === 0) { return; }
//   REVIEW_EVENTS.push(r.name);
//   REVIEW_RESULTS.push(r);
//   REVIEW_POINTS.push(built.fc);
//   REVIEW_COUNTS.push(n);
//   REVIEW_REQUESTED.push(built.requested);
// });
//
// print('判读事件与候选点数（每场最多 6 层 × 每层上限，见 REVIEW_POINTS_PER_STRATUM）：',
//   ee.Dictionary.fromLists(REVIEW_EVENTS, REVIEW_COUNTS));
// // 【改动40】请求数 vs 实际返回数：两者不等说明抽样影像里有波段掩膜把候选点筛掉了。
// print('【改动40】请求点数 vs 实际返回点数（不等即有波段掩膜在筛点）：',
//   ee.Dictionary.fromLists(REVIEW_EVENTS, REVIEW_REQUESTED), '→',
//   ee.Dictionary.fromLists(REVIEW_EVENTS, REVIEW_COUNTS));
// print('【改动34】按事件留出：独立验证集 valid = ' + REVIEW_EVENTS.filter(function (nm) {
//   return eventSplit(nm) === 'valid';
// }).join(', ') + '；其余为调参集 tune（' + REVIEW_EVENTS.filter(function (nm) {
//   return eventSplit(nm) === 'tune';
// }).join(', ') + '）');
//
// var allReviewPoints = ee.FeatureCollection([]);
// REVIEW_POINTS.forEach(function (fc) { allReviewPoints = allReviewPoints.merge(fc); });
//
// // 线下判读底表（可选）：reference / confidence 留空，供 Excel / QGIS 判读
// if (EXPORT_BLANK_SHEET) {
//   Export.table.toDrive({
//     collection: allReviewPoints.map(function (f) {
//       return f.set({reference: '', confidence: ''});
//     }),
//     description: 'Wuhan_validation_review_sheet',
//     fileFormat: 'CSV',
//     selectors: REVIEW_SELECTORS.concat(['reference', 'confidence'])
//   });
//   print('已提交"线下判读底表"导出：Wuhan_validation_review_sheet'
//     + '（reference / confidence 留空，需到 Tasks 面板点 Run）。');
// }
//
// // ---------------------------------------------------------------------------
// // 7.2 判读状态与图层管理
// //   记录存在内存里：point_id -> {point_id, event_id, pseudo_label, longitude,
// //                                 latitude, reference, confidence, props}
// // ---------------------------------------------------------------------------
// var reviewState = {
//   evIdx: 0,
//   ptIdx: 0,
//   records: {},
//   order: []          // 记录顺序，供"撤销上一条"使用
// };
//
// function pointsOf(i) { return REVIEW_POINTS[i]; }
// function countOf(i) { return REVIEW_COUNTS[i]; }
// function resultOf(i) { return REVIEW_RESULTS[i]; }
// function nameOf(i) { return REVIEW_EVENTS[i]; }
//
// function currentFeature() {
//   return ee.Feature(pointsOf(reviewState.evIdx)
//     .toList(countOf(reviewState.evIdx)).get(reviewState.ptIdx));
// }
//
// var evidenceLayers = [];
// var pointLayers = [];
// var highlightLayers = [];
//
// function addLayerKeep(obj, vis, name, shown) {
//   Map.addLayer(obj, vis, name, shown);
//   return Map.layers().get(Map.layers().length() - 1);
// }
// function dropLayers(arr) {
//   arr.forEach(function (ly) { Map.layers().remove(ly); });
//   return [];
// }
//
// function renderEventLayers() {
//   evidenceLayers = dropLayers(evidenceLayers);
//   pointLayers = dropLayers(pointLayers);
//   highlightLayers = dropLayers(highlightLayers);
//
//   var r = resultOf(reviewState.evIdx);
//   var fs = r.featureStack;
//
//   if (REVIEW_SHOW_EVIDENCE) {
//     // 13.1 Sentinel-1（前/后 VV 与变化量）
//     evidenceLayers.push(addLayerKeep(r.s1_pre.select('VV'),
//       {min: -20, max: 0}, r.name + ' S1 Pre VV'));
//     evidenceLayers.push(addLayerKeep(r.s1_post.select('VV'),
//       {min: -20, max: 0}, r.name + ' S1 Post VV'));
//     evidenceLayers.push(addLayerKeep(fs.select('VV_diff'),
//       {min: -6, max: 6, palette: ['red', 'white', 'blue']},
//       r.name + ' S1 VV 差值(后-前)', false));
//     evidenceLayers.push(addLayerKeep(fs.select('VH_diff'),
//       {min: -6, max: 6, palette: ['red', 'white', 'blue']},
//       r.name + ' S1 VH 差值(后-前)', false));
//     // 13.2 Sentinel-2（真彩色 / MNDWI / NDVI）
//     evidenceLayers.push(addLayerKeep(r.s2_rgb,
//       {bands: ['B4', 'B3', 'B2'], min: 0, max: 3000}, r.name + ' S2 RGB 真彩色'));
//     evidenceLayers.push(addLayerKeep(r.mndwi,
//       {min: -0.5, max: 0.8}, r.name + ' S2 MNDWI(水体)', false));
//     evidenceLayers.push(addLayerKeep(fs.select('NDVI'),
//       {min: -0.2, max: 0.8}, r.name + ' S2 NDVI(植被)', false));
//     // 13.3 辅助判读
//     evidenceLayers.push(addLayerKeep(REVIEW_JRC,
//       {min: 0, max: 100, palette: ['white', 'blue']}, 'JRC 永久水体(%)', false));
//     evidenceLayers.push(addLayerKeep(fs.select('DEM'),
//       {min: 0, max: 100}, 'DEM 高程(m)', false));
//     evidenceLayers.push(addLayerKeep(fs.select('slope'),
//       {min: 0, max: 10}, 'Slope 坡度(度)', false));
//   }
//
//   // 【改动34】自查模式（REVIEW_HIDE_PSEUDO = false）才显示分层图层，盲判时不给提示
//   if (!REVIEW_HIDE_PSEUDO) {
//     evidenceLayers.push(addLayerKeep(r.stratum,
//       {min: 0, max: 5,
//         palette: ['d9d9d9', '2166ac', '92c5de', 'f4a582', 'b2182b', '000000']},
//       r.name + ' 判读分层（0非洪涝/1High/2Medium/3差异·前已是水/4差异·后不够暗/5漏检·SAR水光学干）',
//       false));
//   }
//
//   pointLayers.push(addLayerKeep(pointsOf(reviewState.evIdx), {color: REVIEW_POINT_COLOR},
//     '验证点 ' + nameOf(reviewState.evIdx) + '（' + countOf(reviewState.evIdx)
//     + ' 个，颜色不含类别信息）'));
// }
//
// function setHighlight(feat) {
//   highlightLayers = dropLayers(highlightLayers);
//   highlightLayers.push(addLayerKeep(feat.buffer(150),
//     {color: 'FF0000', fillColor: '00000000'}, '当前判读点 150 m 圈'));
//   highlightLayers.push(addLayerKeep(feat, {color: REVIEW_CURRENT_COLOR}, '当前判读点'));
// }
//
// function fmtNum(v, d) {
//   if (v === null || v === undefined || v === '') { return 'NA'; }
//   var x = Number(v);
//   return isNaN(x) ? String(v) : x.toFixed(d === undefined ? 2 : d);
// }
//
// // ---------------------------------------------------------------------------
// // 7.3 判读面板
// // ---------------------------------------------------------------------------
// var titleLabel = ui.Label('第二阶段 · 伪标签精度验证判读台',
//   {fontWeight: 'bold', fontSize: '14px', margin: '2px 0 6px 0'});
// var evSelect = ui.Select({items: REVIEW_EVENTS, value: REVIEW_EVENTS[0],
//   style: {stretch: 'horizontal'}});
// var posLabel = ui.Label('', {fontSize: '12px', margin: '6px 0 2px 0'});
// var idLabel = ui.Label('', {fontSize: '12px'});
// var evidLabel = ui.Label('', {fontSize: '12px', whiteSpace: 'pre'});
// var confSelect = ui.Select({
//   items: [
//     {label: '2 = 高可信', value: '2'},
//     {label: '1 = 一般可信', value: '1'},
//     {label: '0 = 无法判断', value: '0'}
//   ],
//   value: '2',
//   style: {stretch: 'horizontal'}
// });
// var statLabel = ui.Label('', {fontSize: '12px', margin: '6px 0 0 0'});
// var lastLabel = ui.Label('', {fontSize: '11px', color: 'gray'});
// var jumpBox = ui.Textbox({placeholder: '点序号 1~N', style: {stretch: 'horizontal'}});
//
// function updateStat() {
//   var total = 0;
//   REVIEW_COUNTS.forEach(function (n) { total += n; });
//   var done = Object.keys(reviewState.records).length;
//   statLabel.setValue('判读进度：已判 ' + done + ' / ' + total
//     + ' 点（剩余 ' + (total - done) + '）');
// }
//
// function updateCurrent(zoom) {
//   var i = reviewState.evIdx;
//   var feat = currentFeature();
//   posLabel.setValue('当前位置：第 ' + (reviewState.ptIdx + 1) + ' / ' + countOf(i)
//     + ' 点　（事件 ' + nameOf(i) + '）');
//   setHighlight(feat);
//
//   var info = feat.getInfo();
//   var p = (info && info.properties) ? info.properties : {};
//   idLabel.setValue('point_id: ' + p.point_id + '　|　经纬度: '
//     + fmtNum(p.longitude, 5) + ', ' + fmtNum(p.latitude, 5));
//
//   var lines = [
//     // 【改动34】抽样分层（导航用；真正的伪标签在本行之后的"自查模式"里才显示）
//     '抽样层: ' + (stratumName(p.stratum) || 'NA') + '（stratum=' + p.stratum + '）',
//     // 4 个新阈值的直接输入：事件前是否已是水、事件后是否到水体量级
//     'S1 事件前 VV_pre: ' + fmtNum(p.VV_pre) + ' dB   VH_pre: ' + fmtNum(p.VH_pre) + ' dB'
//       + '　（非水要求 > ' + VV_PRE_NONWATER_TH + ' / ' + VH_PRE_NONWATER_TH + '）',
//     'S1 事件后 VV_post_c: ' + fmtNum(p.VV_post_c) + ' dB   VH_post_c: ' + fmtNum(p.VH_post_c)
//       + ' dB　（水体要求 < ' + VV_POST_WATER_TH + ' / ' + VH_POST_WATER_TH + '）',
//     'S1 综合 VV(原始): ' + fmtNum(p.VV) + ' dB     VH: ' + fmtNum(p.VH) + ' dB',
//     'S1 变化量 VV_diff: ' + fmtNum(p.VV_diff) + ' dB   VH_diff: ' + fmtNum(p.VH_diff)
//       + ' dB   VV_ratio: ' + fmtNum(p.VV_ratio, 3),
//     'S2 MNDWI: ' + fmtNum(p.MNDWI, 3) + '   NDVI: ' + fmtNum(p.NDVI, 3)
//       + '   S2_Valid: ' + fmtNum(p.S2_Valid, 0),
//     'DEM: ' + fmtNum(p.DEM, 1) + ' m   坡度: ' + fmtNum(p.slope, 2) + ' 度'
//   ];
//   if (!REVIEW_HIDE_PSEUDO) {
//     lines.push('（自查模式）事件划分: ' + p.split
//       + '　新规则标签 new_label: ' + p.new_label + '　旧规则标签 old_label: ' + p.old_label
//       + '　旧 SAR 候选 old_sar_flood: ' + p.old_sar_flood
//       + '　conf_flood: ' + p.conf_flood + '　conf_nonflood: ' + p.conf_nonflood);
//   }
//   evidLabel.setValue(lines.join('\n'));
//
//   if (zoom) { Map.centerObject(feat, REVIEW_JUMP_ZOOM); }
//   updateStat();
//   var rec = reviewState.records[p.point_id];
//   lastLabel.setValue(rec
//     ? ('本点已判：reference = ' + rec.reference + '，confidence = ' + rec.confidence)
//     : '本点尚未判读');
// }
//
// function goto(idx, zoom) {
//   var n = countOf(reviewState.evIdx);
//   if (idx < 0) { idx = 0; }
//   if (idx > n - 1) { idx = n - 1; }
//   reviewState.ptIdx = idx;
//   updateCurrent(zoom === undefined ? true : zoom);
// }
//
// function switchEvent(name) {
//   reviewState.evIdx = REVIEW_EVENTS.indexOf(name);
//   reviewState.ptIdx = 0;
//   renderEventLayers();
//   updateCurrent(true);
// }
// evSelect.onChange(switchEvent);
//
// // 记录一条判读结果（reference: 1 = Flood / 0 = Non-Flood / -1 = Uncertain）
// function record(reference) {
//   var info = currentFeature().getInfo();
//   var p = (info && info.properties) ? info.properties : {};
//   var rec = {
//     point_id: p.point_id,
//     event_id: p.event_id,
//     pseudo_label: p.pseudo_label,
//     longitude: p.longitude,
//     latitude: p.latitude,
//     reference: reference,
//     confidence: Number(confSelect.getValue()),
//     props: p
//   };
//   if (!reviewState.records[rec.point_id]) { reviewState.order.push(rec.point_id); }
//   reviewState.records[rec.point_id] = rec;
//   if (REVIEW_AUTO_NEXT) {
//     goto(reviewState.ptIdx + 1, true);
//   } else {
//     updateCurrent(false);
//   }
// }
//
// function undoLast() {
//   var id = reviewState.order.pop();
//   if (!id) { lastLabel.setValue('没有可撤销的记录'); return; }
//   delete reviewState.records[id];
//   updateStat();
//   lastLabel.setValue('已撤销：' + id);
// }
//
// // 精简备份（只留判读必需字段，便于贴回后续精度核算）
// function leanRecords() {
//   var arr = [];
//   reviewState.order.forEach(function (id) {
//     var r = reviewState.records[id];
//     if (!r) { return; }
//     arr.push({
//       point_id: r.point_id,
//       event_id: r.event_id,
//       pseudo_label: r.pseudo_label,
//       reference: r.reference,
//       confidence: r.confidence
//     });
//   });
//   return arr;
// }
//
// function exportRecords() {
//   if (reviewState.order.length === 0) {
//     lastLabel.setValue('还没有任何判读记录，先判读再导出');
//     return;
//   }
//   var feats = reviewState.order.map(function (id) {
//     var r = reviewState.records[id];
//     var props = {};
//     for (var k in r.props) {
//       if (k === 'system:index' || k === 'system:asset_size') { continue; }
//       props[k] = r.props[k];
//     }
//     props.reference = r.reference;
//     props.confidence = r.confidence;
//     return ee.Feature(ee.Geometry.Point([r.longitude, r.latitude]), props);
//   });
//   Export.table.toDrive({
//     collection: ee.FeatureCollection(feats),
//     description: 'Wuhan_validation_reference',
//     fileFormat: 'CSV',
//     selectors: REVIEW_SELECTORS.concat(['reference', 'confidence'])
//   });
//   print('已提交判读结果导出：Wuhan_validation_reference（共 ' + feats.length
//     + ' 点）。请到 Tasks 面板点 RUN 真正执行导出。');
// }
//
// var btnPrev = ui.Button({label: '◀ 上一点', onClick: function () {
//   goto(reviewState.ptIdx - 1, true);
// }});
// var btnNext = ui.Button({label: '下一点 ▶', onClick: function () {
//   goto(reviewState.ptIdx + 1, true);
// }});
// var btnJump = ui.Button({label: '跳转', onClick: function () {
//   var v = Number(jumpBox.getValue());
//   if (!isNaN(v) && v >= 1) { goto(Math.round(v) - 1, true); }
// }});
// var btnFlood = ui.Button({label: 'Flood (1)', style: {color: 'blue'}, onClick: function () {
//   record(1);
// }});
// var btnNonFlood = ui.Button({label: 'Non-Flood (0)', style: {color: 'green'}, onClick: function () {
//   record(0);
// }});
// var btnUncertain = ui.Button({label: 'Uncertain (-1)', style: {color: 'orange'}, onClick: function () {
//   record(-1);
// }});
// var btnUndo = ui.Button({label: '撤销上一条', onClick: undoLast});
// var btnPrint = ui.Button({label: '打印已判 JSON', onClick: function () {
//   print('判读结果（精简 JSON，判读备份用）：',
//     JSON.stringify(leanRecords()));
// }});
// var btnExport = ui.Button({label: '导出判读结果 CSV', onClick: exportRecords});
//
// var panel = ui.Panel({style: {width: '360px', padding: '10px', position:'middle-left'}});
// panel.add(titleLabel);
// panel.add(ui.Label('事件', {fontSize: '12px'}));
// panel.add(evSelect);
// panel.add(posLabel);
// panel.add(ui.Panel([btnPrev, btnNext, jumpBox, btnJump],
//   ui.Panel.Layout.flow('horizontal')));
// panel.add(idLabel);
// panel.add(evidLabel);
// panel.add(ui.Label('判读 Reference（伪标签已隐藏，只看遥感证据）',
//   {fontSize: '12px', margin: '8px 0 2px 0'}));
// panel.add(ui.Panel([btnFlood, btnNonFlood, btnUncertain],
//   ui.Panel.Layout.flow('horizontal')));
// panel.add(ui.Label('判读可信度 confidence', {fontSize: '12px', margin: '6px 0 0 0'}));
// panel.add(confSelect);
// panel.add(ui.Panel([btnUndo, btnPrint, btnExport], ui.Panel.Layout.flow('horizontal')));
// panel.add(statLabel);
// panel.add(lastLabel);
// panel.add(ui.Label(
//   '用法：选事件 → 逐点看 S1 / S2 / DEM / JRC 证据 → 点 Flood / Non-Flood / Uncertain '
//   + '记录并自动跳下一点。\n'
//   + '【改动34】每场点按分层抽样（【改动44】起六层）：非洪涝 / High Flood / Medium Flood / '
//   + '版本差异·事件前已是水（被删）/ 版本差异·后不够暗（被删）/ 漏检候选·SAR说水但光学说干；'
//   + '点名顺序即按此层序，后三层是判断新阈值松紧的关键。面板里的 VV_pre / VH_pre 就是'
//   + '"事件前是否已是水"的依据。\n'
//   + '事件按 tune（调参集）/ valid（独立验证集）留出，导出的 split 列会带上。\n'
//   + '结果存在内存里，判读完务必点"导出判读结果 CSV"（再到 Tasks 面板点 RUN）。'
//   + '重跑脚本会清空全部记录，请一次会话内判完（判不完就按事件分批跑）。',
//   {fontSize: '11px', color: 'gray', margin: '8px 0 0 0', whiteSpace: 'pre'}));
// Map.add(panel);
//
// // 启动：渲染首个事件并定位到第一个点
// renderEventLayers();
// updateCurrent(true);

// ---------------------------------------------------------------------------
// 7.【改动48】固定点重采：用已有 700 个判读点在新口径下重取 NDVI / MNDWI
//   为什么不用 seed 重现：S2_CLOUD_MASK 由 QA60 换成 SCL_AND_QA60 后，
//     mndwi -> opticalFlood -> highFlood01 -> stratum 的像元集合整体改变
//     （主脚本 Summary12->13 实测 high_flood_share 18/18 场全变、面积 14/18 场变，
//      2023_0719 -29%、2021_0510 +35%），同一 seed 抽出的必然是另一批点。
//     故只能把旧点坐标原样送回去取像元值。
//   按事件分组：每个点只在该点自己所属事件的 reviewImage 上采样，
//     不会把 2023_0719 的点拿到 2016_0630 的影像上取值。
//   Image.sampleRegions 没有 dropNulls 参数（传了会报 Unrecognized arguments）；
//     它恒为每个输入区域返回一个 Feature，缺失波段记 null，不会丢点，
//     所以层 3/4/5 的 label / new_label 为 -1 或被掩膜的点也能正常导出。
//   验收：11 个纯 S1 列（VV_pre / VH_pre / VV_post_c / VH_post_c / VV / VH /
//     VV_diff / VH_diff / VV_ratio / DEM / slope）逐点与旧 CSV 全等，
//     否则说明 sampleRegions 与 stratifiedSample 网格原点不同，
//     此时 NDVI / MNDWI 也不可信。
// ---------------------------------------------------------------------------
var RECOLLECT_MODE = true;

// [point_id, longitude, latitude, event_id]  —— 700 条，取自
// csvdata/validation_points/Wuhan_validation_reference1606_2307.csv
var RECOLLECT_POINTS = [
  ['Wuhan_2016_0630_0', 114.67520116226903, 30.675625406349216, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_1', 114.56686433900421, 30.678050857616338, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_2', 114.02221578224255, 30.40047143482341, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_3', 114.06290946461316, 30.414215658670436, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_4', 114.51727733532081, 30.569714034351524, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_5', 114.33024809316713, 30.19727251755557, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_6', 113.8564766123225, 30.247937499579912, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_7', 114.4404713785286, 30.548154467532658, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_8', 114.47119376124549, 30.595855009119404, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_9', 114.5975867217211, 30.777763854153605, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_10', 114.50353311147379, 30.20400988218647, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_11', 114.54180134257727, 30.934340208175637, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_12', 114.63316000697223, 30.598819449557, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_13', 114.85603202896229, 30.917631543891016, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_14', 114.47523618002403, 30.510694720184873, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_15', 114.86923726363885, 30.7769553703979, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_16', 114.75901397827738, 30.654335334115583, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_17', 113.97505422982627, 30.48670970209888, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_18', 114.32970910399666, 30.82303894447323, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_19', 114.76386488081162, 30.783692735028794, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_20', 113.8459663234983, 30.206704828038827, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_21', 113.75676361578523, 30.369210062936048, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_22', 114.19684827347538, 30.457065297722938, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_23', 113.91684339941533, 30.358699774111848, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_24', 113.78802498767259, 30.320701037593594, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_25', 113.81416596244047, 30.289170171120997, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_26', 113.8039251682015, 30.37082703044746, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_27', 113.79018094435447, 30.322587499690243, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_28', 113.86779538490241, 30.287283709024347, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_29', 114.04188888696477, 30.586153204050913, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_30', 113.83895946428217, 30.337948691048688, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_31', 114.17825314709411, 30.439548149682608, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_32', 114.0022731829351, 30.28135482814916, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_33', 113.75164321866575, 30.340913131486282, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_34', 113.81147101658811, 30.323934972616424, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_35', 113.81362697326999, 30.33336728309968, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_36', 113.82467625126466, 30.30021944911567, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_37', 113.90121271347165, 30.282432806490103, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_38', 113.83518654008887, 30.189726669168966, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_39', 114.17636668499746, 30.449519449336332, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_40', 114.19630928430492, 30.839747608757854, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_41', 114.17232426621892, 30.74569399851054, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_42', 114.47388870709784, 30.33767919646345, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_43', 114.4644563966146, 30.28000735522298, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_44', 114.24805224467019, 30.052553925283917, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_45', 114.47685314753544, 30.381876308442134, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_46', 114.4892498984563, 30.67346944966733, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_47', 114.63585495282459, 30.61633659759733, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_48', 114.17340224455987, 30.86669706728144, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_49', 114.57144574695322, 30.33525374519633, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_50', 114.25074719052256, 30.059830279085286, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_51', 114.28146957323945, 30.464072156939068, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_52', 114.1631614503209, 30.752431363141437, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_53', 114.2119399702486, 30.862924143088136, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_54', 114.41675585502784, 30.207782806379768, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_55', 114.63693293116553, 30.86588858352573, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_56', 114.54153184799205, 30.361664214549442, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_57', 114.60109015132917, 30.577529377323366, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_58', 114.65768401422869, 30.60906024379596, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_59', 114.25209466344873, 30.047703022749673, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_60', 114.00254267752032, 30.411520712818078, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_61', 114.2984477321093, 30.28512775234246, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_62', 114.21328744317476, 30.080581362148447, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_63', 114.23107408580033, 30.16870609152057, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_64', 114.37121127012298, 30.188648690828025, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_65', 113.93786397706373, 30.364628654987037, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_66', 113.7858690309907, 30.308034792087508, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_67', 114.19954321932774, 30.73841764470917, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_68', 114.23430802082316, 30.235271254073826, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_69', 114.46418690202935, 30.1042968856492, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_70', 114.21786885112378, 30.01832811295896, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_71', 114.18633798465119, 30.260064755915526, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_72', 114.20924502439624, 30.212094719743543, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_73', 114.18741596299213, 30.91736204930578, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_74', 114.22676217243657, 30.096751037262596, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_75', 114.20762805688481, 30.861846164747192, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_76', 114.26098798476151, 30.336331723537274, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_77', 114.24185386920978, 30.166280640253447, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_78', 114.15992751529807, 30.09863749935925, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_79', 114.64879069291591, 30.820882987791343, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_80', 114.23727246126076, 30.099984972285426, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_81', 114.3766011618277, 30.17921638034477, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_82', 114.23026560204462, 30.1110342502801, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_83', 114.19792625181633, 30.855108800116298, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_84', 114.63881939326218, 30.72413443169167, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_85', 114.33456000653091, 30.703652843213746, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_86', 113.96346596266113, 30.368940568350812, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_87', 114.49356181182006, 30.36759309542463, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_88', 114.518624808247, 30.362203203719915, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_89', 114.23511650457887, 30.075191470443727, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_90', 114.21544339985665, 30.221796524812035, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_91', 114.18202607128741, 30.26707161513166, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_92', 114.80671451986413, 30.757821254846153, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_93', 114.84147932135956, 30.765097608647523, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_94', 114.37794863475388, 30.185953744975667, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_95', 113.94514033086509, 30.78207576751738, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_96', 114.8298910541944, 30.7769553703979, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_97', 114.45987498866558, 30.757012771090444, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_98', 113.82359827292372, 30.29536854658142, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_99', 114.22406722658421, 30.3034533841385, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_100', 114.6644213788596, 30.612833167989262, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_101', 113.89609231635217, 30.271653023080667, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_102', 114.62130224522186, 30.61445013550068, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_103', 114.31488690180869, 30.01832811295896, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_104', 114.37740964558341, 30.144451578849342, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_105', 114.2202943023909, 30.173018004884344, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_106', 114.14079339974633, 30.309651759598925, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_107', 114.47388870709784, 30.26195121801218, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_108', 114.20142968142439, 30.208591290135477, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_109', 114.41325242541977, 30.224491470664393, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_110', 113.75891957246712, 30.34576403402053, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_111', 114.17501921207128, 30.816301579842335, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_112', 113.82467625126466, 30.294829557410953, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_113', 113.89690080010787, 30.355465839089018, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_114', 114.8034805848413, 30.69179508146337, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_115', 114.83474195672865, 30.741921074317236, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_116', 114.46095296700652, 30.343338582753407, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_117', 114.10252516864283, 30.30992125418416, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_118', 114.21328744317476, 30.126125947053307, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_119', 114.1841820279693, 30.812259161063796, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_120', 113.81793888663377, 30.31450266213317, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_121', 114.17394123373033, 30.092978113069297, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_122', 114.56201343646997, 30.401279918579114, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_123', 114.35423311125312, 30.402088402334822, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_124', 114.17906163084982, 30.796628475120116, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_125', 114.24347083672119, 30.044469087726842, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_126', 114.45798852656893, 30.284319268586753, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_127', 113.83141361589556, 30.29213461155859, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_128', 114.4870939417744, 30.100793456041135, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_129', 114.718589790492, 30.695298511071435, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_130', 113.96562191934302, 30.36840157918034, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_131', 114.18660747923641, 30.09459508058071, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_132', 114.56875080110086, 30.363820171231332, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_133', 114.19819574640157, 30.08866619970552, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_134', 114.20574159478817, 30.080850856733683, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_135', 114.55877950144713, 30.414485153255672, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_136', 113.88692950045414, 30.37244399795888, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_137', 114.72963906848668, 30.708234251162754, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_138', 113.87399376036282, 30.332289304758735, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_139', 113.91792137775627, 30.369210062936048, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_140', 113.84111542096406, 30.295907535751894, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_141', 113.98394755113905, 30.38403226512402, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_142', 114.23619448291981, 30.168436596935337, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_143', 113.79907426566726, 30.319353564667413, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_144', 114.54826921262294, 30.304800857064677, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_145', 114.47388870709784, 30.260603745085998, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_146', 113.80096072776391, 30.286205730683402, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_147', 114.76790729959016, 30.94404201324413, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_148', 114.39735224489085, 30.202392914675052, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_149', 114.80024664981846, 30.78288425127309, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_150', 114.44936469984138, 30.085971253853163, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_151', 114.19927372474251, 30.753239846897145, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_152', 114.23915892335741, 30.434966741733597, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_153', 114.56794231734516, 30.380528835515953, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_154', 114.8253096462454, 30.74111259056153, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_155', 113.80284718986056, 30.476738402445154, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_156', 114.19038040342973, 30.835166200808843, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_157', 114.44666975398903, 30.327168907639255, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_158', 114.19927372474251, 30.133941290025145, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_159', 114.17879213626458, 30.866158078110967, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_160', 114.24427932047689, 30.767523059914645, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_161', 114.29898672127977, 30.51743208481577, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_162', 113.7783231826041, 30.40235789692006, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_163', 114.59596975420969, 30.6807458034687, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_164', 114.9748791410513, 31.009529197456445, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_165', 113.86833437407287, 30.37810338424883, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_166', 114.49302282264959, 30.5597427346978, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_167', 114.01143599883311, 30.6063652979436, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_168', 114.40058617991369, 30.892838042049316, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_169', 113.96669989768397, 30.71389363745271, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_170', 114.56363040398138, 30.97018298801201, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_171', 114.53371650502021, 30.37352197629982, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_172', 114.22945711828892, 30.513120171451995, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_173', 113.75379917534764, 30.352501398651423, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_174', 114.26476090895481, 30.777763854153605, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_175', 114.55392859891289, 30.37352197629982, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_176', 114.40220314742511, 30.264915658449773, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_177', 114.39600477196468, 30.508538763502987, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_178', 114.21059249732241, 30.888526128685545, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_179', 114.70161163162214, 30.726020893788323, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_180', 114.27500170319378, 30.84271204919545, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_181', 114.53533347253162, 30.420683528716097, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_182', 114.23107408580033, 30.66026421499077, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_183', 114.28955441079651, 30.427959882517463, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_184', 114.25883202807962, 31.048875406900876, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_185', 114.64447877955214, 30.57456493688577, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_186', 114.67816560270663, 30.812259161063796, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_187', 114.22918762370368, 30.154153383917834, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_188', 114.21409592693048, 30.88017179654323, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_189', 114.28389502450656, 30.902000857947336, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_190', 114.44020188394336, 30.062525224937644, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_191', 114.41918130629496, 30.538722157049403, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_192', 114.49329231723482, 30.325551940127838, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_193', 114.24077589086883, 30.535488222026572, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_194', 114.59596975420969, 30.58696168780662, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_195', 114.56389989856662, 30.567019088499165, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_196', 114.48466849050727, 30.381876308442134, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_197', 114.2631439414434, 30.711468186185584, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_198', 114.94739069335725, 30.90415681462922, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_199', 114.33644646862756, 30.037192733925473, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_200', 114.32054628809864, 30.279198871467273, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_201', 114.25640657681251, 30.12370049578618, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_202', 114.22622318326609, 30.402088402334822, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_203', 114.6261531477561, 30.733027753004453, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_204', 114.36716885134445, 31.149396887193852, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_205', 114.91720729981083, 30.96290663421064, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_206', 114.26422191978435, 30.676433890104924, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_207', 113.9820610890424, 30.743538041828653, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_208', 114.06263997002793, 30.667810063377377, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_209', 114.63450747989842, 30.865619088940495, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_210', 114.02491072809491, 30.750544901044783, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_211', 114.2879374432851, 30.034497788073114, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_212', 114.78353798553384, 30.78126728376167, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_213', 114.4984127143543, 30.291326127802886, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_214', 114.38091307519147, 31.202487320485314, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_215', 114.38118256977671, 30.69422053273049, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_216', 113.97101181104773, 30.724403926276906, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_217', 114.01871235263448, 30.77291295161936, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_218', 114.799707660648, 30.642477572365205, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_219', 114.61348690225002, 30.515545622719117, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_220', 114.3879199344076, 30.376486416737418, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_221', 114.24050639628359, 30.615797608426856, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_222', 114.3833385264586, 30.378642373419304, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_223', 113.78425206347929, 30.389422156828736, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_224', 113.87318527660712, 30.319892553837885, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_225', 114.74284430316322, 30.67993731971299, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_226', 114.4148693929312, 30.621726489302045, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_227', 114.21625188361236, 30.388613673073028, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_228', 114.30976650468921, 30.604748330432187, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_229', 114.37094177553774, 30.888526128685545, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_230', 114.22218076448755, 30.801479377654363, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_231', 114.37498419431628, 30.093786596825, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_232', 113.97478473524103, 30.613911146330206, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_233', 114.22298924824327, 30.294021073655244, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_234', 114.57926108992507, 30.57321746395959, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_235', 113.90875856185825, 30.505304828480156, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_236', 114.37471469973104, 30.460029738160532, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_237', 114.28739845411464, 30.498836958434495, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_238', 114.28066108948373, 30.385649232635433, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_239', 114.53883690213968, 30.444668546802088, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_240', 114.29413581874553, 30.670505009229736, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_241', 114.21975531322043, 30.25144092918798, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_242', 114.61213942932383, 30.4778163807861, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_243', 114.14160188350203, 30.76240266279516, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_244', 114.80617553069365, 30.74057360139106, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_245', 114.2383504396017, 30.469462048643788, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_246', 114.5967782379654, 30.769409522011294, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_247', 113.74086343525632, 30.345225044850057, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_248', 113.97316776772962, 30.716319088719832, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_249', 114.580339068266, 30.60717378169931, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_250', 114.42942210053393, 30.634662229393367, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_251', 114.38253004270288, 30.467036597376662, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_252', 113.88423455460179, 30.26302919635312, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_253', 114.32782264190001, 30.921673962669555, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_254', 114.07234177509642, 30.66565410669549, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_255', 114.3976217394761, 30.689369630196246, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_256', 114.78380748011908, 30.868044540207617, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_257', 114.33994989823562, 30.755665298164267, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_258', 114.27688816529043, 30.20913027930595, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_259', 114.17394123373033, 30.851874865093468, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_260', 113.86617841739098, 30.27946836605251, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_261', 113.89690080010787, 30.333097788514443, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_262', 113.75972805622283, 30.418258077448975, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_263', 113.78533004182023, 30.46083822191624, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_264', 113.89447534884076, 30.344686055679585, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_265', 113.84758329100971, 30.27542594727397, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_266', 113.85459015022585, 30.28054634439345, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_267', 114.20008220849822, 30.40235789692006, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_268', 113.78667751474642, 30.364628654987037, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_269', 113.85593762315203, 30.30021944911567, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_270', 114.11034051161467, 30.400201940238173, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_271', 113.8955533271817, 30.326360423883546, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_272', 113.76511794792754, 30.365437138742745, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_273', 113.88369556543132, 30.327977391394963, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_274', 113.81578292995188, 30.279198871467273, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_275', 113.87426325494806, 30.301566922041847, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_276', 113.83356957257745, 30.283241290245808, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_277', 114.09632679318241, 30.380259340930717, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_278', 113.89824827303406, 30.341182626071518, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_279', 114.07584520470448, 30.587500676977093, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_280', 114.15911903154236, 30.379181362589776, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_281', 113.81605242453712, 30.27030555015449, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_282', 114.14968672105911, 30.203740387601233, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_283', 113.84542733432782, 30.27219201225114, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_284', 114.09821325527906, 30.39184760809586, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_285', 113.84488834515736, 30.289439665706233, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_286', 113.85863256900439, 30.28970916029147, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_287', 114.15884953695712, 30.246051037483262, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_288', 113.79395386854777, 30.265454647620242, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_289', 113.86348347153863, 30.305878835405622, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_290', 113.88854646796557, 30.462185694842418, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_291', 113.87776668455614, 30.31585013505935, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_292', 113.85782408524868, 30.283241290245808, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_293', 113.86779538490241, 30.303183889553264, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_294', 114.17178527704844, 30.143912589678873, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_295', 113.88073112499373, 30.323395983445952, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_296', 113.80176921151961, 30.27353948517732, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_297', 113.79152841728066, 30.26222071259741, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_298', 113.8295271537989, 30.281624322734395, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_299', 114.06587390505075, 30.36570663332798, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_300', 114.1669343745142, 30.117771614910993, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_301', 113.77886217177456, 30.383762770538784, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_302', 113.88153960874943, 30.30992125418416, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_303', 113.84946975310636, 30.34684201236147, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_304', 113.88746848962462, 30.32878587515067, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_305', 113.87803617914136, 30.310999232525102, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_306', 113.7489482728134, 30.37163551420317, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_307', 113.80823708156528, 30.33336728309968, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_308', 113.82305928375325, 30.3320198101735, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_309', 113.79718780357061, 30.355196344503785, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_310', 113.88423455460179, 30.323934972616424, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_311', 113.80823708156528, 30.264646163864537, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_312', 114.11222697371133, 30.41529363701138, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_313', 113.88450404918703, 30.30668731916133, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_314', 113.86213599861244, 30.28135482814916, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_315', 114.09956072820523, 30.41071222906237, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_316', 113.88962444630651, 30.3282468859802, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_317', 113.78910296601353, 30.27785139854109, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_318', 113.89151090840316, 30.316119629644586, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_319', 113.8076980923948, 30.266802120546423, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_320', 113.86617841739098, 30.28458876317199, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_321', 113.80149971693439, 30.269227571813545, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_322', 114.16909033119609, 30.381337319271662, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_323', 113.79718780357061, 30.273808979762556, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_324', 113.84542733432782, 30.282432806490103, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_325', 113.93301307452948, 30.580224323175724, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_326', 113.84030693720834, 30.28512775234246, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_327', 114.02086830931637, 30.364359160401804, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_328', 114.07072480758501, 30.362742192890387, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_329', 113.89797877844882, 30.329863853491613, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_330', 113.82440675667942, 30.349267463628596, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_331', 113.75972805622283, 30.369210062936048, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_332', 114.09605729859717, 30.391578113510622, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_333', 113.86536993363528, 30.28135482814916, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_334', 114.15615459110477, 30.4462855143135, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_335', 113.80877607073575, 30.27030555015449, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_336', 114.09956072820523, 30.23230681363623, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_337', 113.875341233289, 30.31827558632647, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_338', 113.81632191912236, 30.43361926880742, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_339', 113.87588022245947, 30.304261867894205, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_340', 113.83383906716269, 30.288631181950528, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_341', 113.83033563755461, 30.340104647730577, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_342', 113.89770928386358, 30.337409701878215, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_343', 113.79071993352494, 30.271922517665903, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_344', 114.17286325538939, 30.166550134838683, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_345', 113.75029574573956, 30.369210062936048, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_346', 113.84542733432782, 30.27785139854109, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_347', 113.87507173870377, 30.313424683792224, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_348', 113.8543206556406, 30.2929430953143, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_349', 113.8489307639359, 30.288900676535764, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_350', 114.14429682935439, 30.230150856954346, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_351', 113.79853527649679, 30.26761060430213, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_352', 113.92897065575094, 30.396159521459634, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_353', 113.89582282176693, 30.33013334807685, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_354', 113.8068896086391, 30.35492684991855, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_355', 113.8527036881292, 30.34765049611718, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_356', 113.8287186700432, 30.284858257757225, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_357', 114.16477841783231, 30.23392378114765, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_358', 113.7791316663598, 30.365437138742745, 'Wuhan_2016_0630'],
  ['Wuhan_2016_0630_359', 113.87237679285141, 30.31585013505935, 'Wuhan_2016_0630'],
  ['Wuhan_2023_0719_0', 114.51727733532081, 30.569714034351524, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_1', 114.47847011504685, 30.986622157711395, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_2', 113.84785278559495, 30.22341349232345, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_3', 114.16585639617325, 30.116424141984815, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_4', 114.5975867217211, 30.777763854153605, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_5', 114.61806831019902, 30.715241110378887, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_6', 114.57252372529416, 30.666732085036433, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_7', 113.80123022234915, 30.420683528716097, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_8', 114.65741451964347, 30.751892373970964, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_9', 114.56686433900421, 30.92194345725479, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_10', 114.85603202896229, 30.917631543891016, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_11', 114.93634141536258, 30.94323352948842, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_12', 114.63100405029034, 30.720361507498367, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_13', 114.78299899636337, 30.7769553703979, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_14', 114.46068347242128, 31.141581544222014, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_15', 114.62103275063662, 30.70338334862851, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_16', 114.40921000664123, 30.568366561425346, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_17', 114.23107408580033, 30.16870609152057, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_18', 114.11087950078515, 30.27785139854109, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_19', 114.51080946527516, 30.46865356488808, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_20', 114.2984477321093, 30.28512775234246, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_21', 114.21140098107811, 30.142565116752692, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_22', 114.44020188394336, 30.062525224937644, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_23', 113.89124141381792, 30.3568133120152, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_24', 113.9076805835173, 30.46865356488808, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_25', 114.63100405029034, 30.817379558183276, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_26', 114.37121127012298, 30.755934792749503, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_27', 114.72101524175912, 30.806330280188607, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_28', 114.76305639705592, 30.904695803799694, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_29', 113.87426325494806, 30.331211326417794, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_30', 114.56389989856662, 30.290517644047178, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_31', 114.37013329178204, 30.1681671023501, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_32', 114.19496181137873, 30.636818186075253, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_33', 113.98691199157665, 30.309112770428452, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_34', 114.16909033119609, 30.381337319271662, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_35', 114.78353798553384, 30.84702396255922, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_36', 114.1774446633384, 30.731680280078276, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_37', 114.4728107287569, 30.33929616397487, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_38', 114.44855621608568, 30.037731723095945, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_39', 113.92897065575094, 30.396159521459634, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_40', 114.4488257106709, 30.064950676204766, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_41', 114.31084448303015, 31.307320714142065, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_42', 114.05590260539702, 30.737609160953465, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_43', 114.13648148638255, 30.18325879912331, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_44', 114.15399863442288, 30.43361926880742, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_45', 114.08689448269915, 30.764019630306578, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_46', 114.62642264234134, 30.734375225930634, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_47', 114.43454249765341, 30.17786890741859, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_48', 113.8001522440082, 30.213172698084488, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_49', 114.03057011438486, 30.690447608537188, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_50', 113.90633311059113, 30.4282293771027, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_51', 113.75460765910334, 30.344147066509112, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_52', 114.3984302232318, 30.20185392550458, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_53', 113.89312787591457, 30.416910604522794, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_54', 114.47847011504685, 30.2929430953143, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_55', 114.30653256966637, 30.436314214659777, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_56', 114.00469863420221, 30.725751399203087, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_57', 113.92600621531335, 30.333097788514443, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_58', 114.24454881506213, 30.78396222961403, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_59', 114.57090675778275, 30.399123961897228, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_60', 114.58249502494789, 30.833818727882665, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_61', 114.45960549408035, 30.2786598822968, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_62', 114.23215206414127, 30.035306271828823, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_63', 114.02814466311774, 30.381067824686426, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_64', 113.8543206556406, 30.352501398651423, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_65', 113.7543381645181, 30.373791470885056, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_66', 114.53506397794638, 30.299680459945197, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_67', 114.48493798509251, 30.21883208437444, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_68', 114.21813834570902, 30.05497937655104, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_69', 114.22649267785133, 31.27444237474329, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_70', 114.30761054800732, 31.24641493787876, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_71', 114.24993870676684, 30.4567958031377, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_72', 114.03380404940769, 30.382415297612607, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_73', 113.75245170242145, 30.388883167658264, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_74', 114.42457119799968, 30.563246164305866, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_75', 114.3698637971968, 30.12962937666137, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_76', 114.547191234282, 30.338757174804396, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_77', 114.50056867103619, 30.32097053217883, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_78', 113.78236560138264, 30.407208799454303, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_79', 114.1337865405302, 30.277581903955856, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_80', 114.45286812944944, 30.264915658449773, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_81', 114.22218076448755, 30.00997378081665, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_82', 114.22487571033992, 30.00566186745288, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_83', 114.5488082017934, 30.339026669389632, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_84', 114.09201487981863, 30.369210062936048, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_85', 114.29790874293883, 31.23024526276461, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_86', 113.87588022245947, 30.313424683792224, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_87', 114.39250134235661, 30.13421078461038, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_88', 114.22164177531708, 30.007278834964293, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_89', 113.86375296612387, 30.35277089323666, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_90', 114.12758816506977, 30.41313768032949, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_91', 114.22083329156138, 30.016172156277076, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_92', 114.19334484386732, 31.00925970287121, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_93', 113.85593762315203, 30.480780821223693, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_94', 113.82090332707136, 30.356543817429962, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_95', 114.31973780434294, 30.398584972726756, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_96', 113.79287589020683, 30.387535694732087, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_97', 114.57387119822035, 30.292673600729064, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_98', 113.98286957279811, 30.49991493677544, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_99', 114.68894538611606, 30.683440749321058, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_100', 114.18903293050354, 30.8340882224679, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_101', 114.47173275041595, 30.26949706639878, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_102', 114.55446758808337, 30.328516380565432, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_103', 114.02464123350967, 30.751083890215256, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_104', 113.8820785979199, 30.34360807733864, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_105', 113.85755459066344, 30.353579376992368, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_106', 114.02518022268015, 30.72871583964068, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_107', 113.86752589031717, 30.351692914895718, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_108', 114.45125116193803, 30.33848768021916, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_109', 114.23781145043124, 30.032611325976465, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_110', 114.76763780500492, 30.967757536744884, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_111', 114.09066740689245, 30.740304106805823, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_112', 114.08635549352869, 30.381067824686426, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_113', 114.9778435814889, 30.9588642154321, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_114', 114.95817047676668, 30.889873601611722, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_115', 114.35719755169072, 30.4530228789444, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_116', 113.92546722614287, 30.398584972726756, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_117', 114.28093058406897, 30.744616020169595, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_118', 114.5021856385476, 30.21425067642543, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_119', 114.04431433823189, 30.54087811373129, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_120', 114.49976018728049, 30.747849955192425, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_121', 114.62103275063662, 30.51338966603723, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_122', 114.44586127023331, 30.091091650972643, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_123', 114.15777155861619, 30.246590026653735, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_124', 114.02248527682778, 30.528211868225203, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_125', 113.89743978927835, 30.56297666972063, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_126', 114.55662354476524, 30.389691651413973, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_127', 113.7963793198149, 30.387805189317323, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_128', 114.08662498811391, 30.38079833010119, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_129', 114.19657877889014, 30.955899774994506, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_130', 114.46849881539313, 30.198889485066985, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_131', 114.42564917634063, 30.197811506726044, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_132', 114.19711776806062, 30.865080099770022, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_133', 114.47793112587638, 30.220988041056327, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_134', 114.25371163096015, 30.1185800986667, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_135', 113.89797877844882, 30.332289304758735, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_136', 114.44451379730714, 30.223682986908685, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_137', 114.58195603577742, 30.664576128354547, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_138', 114.44855621608568, 30.120197066178118, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_139', 114.17340224455987, 30.800131904728183, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_140', 113.96750838143967, 30.50826926891775, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_141', 114.12435423004693, 30.657569269138413, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_142', 114.10441163073948, 30.306417824576094, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_143', 113.81928635955995, 30.36651511708369, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_144', 114.33887191989469, 31.04025158017333, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_145', 113.9354385257966, 30.429846344614116, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_146', 113.903907659324, 30.44116511719402, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_147', 114.02167679307207, 30.488326669610295, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_148', 114.0098190313217, 30.4958725179969, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_149', 114.38387751562907, 30.117232625740524, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_150', 114.29656127001265, 30.52578641695808, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_151', 114.02032932014589, 30.673738944252566, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_152', 114.21463491610095, 30.405322337357653, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_153', 114.23323004248222, 31.009798692041677, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_154', 114.21382643234524, 30.647867464069922, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_155', 113.99337986162232, 30.29887197618949, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_156', 114.09228437440387, 30.751353384800492, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_157', 113.96777787602491, 30.375138943811237, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_158', 114.3051850967402, 30.07626944878467, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_159', 113.91899935609722, 30.455717824796757, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_160', 114.2555980930568, 30.659455731235067, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_161', 114.30060368879118, 30.52713388988426, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_162', 114.33051758775237, 30.48940464795124, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_163', 114.36501289466256, 30.86534959435526, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_164', 114.25478960930108, 30.66834905254785, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_165', 113.85890206358962, 30.31638912422982, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_166', 114.0354210169191, 30.691525586878132, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_167', 113.87803617914136, 30.39184760809586, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_168', 114.37714015099817, 30.41205970198855, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_169', 113.9249282369724, 30.50907775267346, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_170', 114.99104881616545, 30.888526128685545, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_171', 114.03784646818623, 30.510425225599636, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_172', 114.01601740678213, 30.466497608206193, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_173', 114.24050639628359, 30.38403226512402, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_174', 113.90040422971595, 30.44116511719402, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_175', 113.87318527660712, 30.330941831832558, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_176', 114.04673978949901, 30.450866922262513, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_177', 114.21382643234524, 31.007912229945028, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_178', 113.98987643201424, 30.302914394968028, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_179', 114.47954809338779, 30.05363190362486, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_180', 114.42753563843728, 30.080850856733683, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_181', 114.07611469928972, 30.623073962228226, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_182', 114.07692318304542, 30.443590568461143, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_183', 114.04404484364665, 30.618223059693978, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_184', 114.35746704627596, 30.723864937106434, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_185', 114.03649899526005, 30.73653118261252, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_186', 113.78425206347929, 30.43469724714836, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_187', 114.36662986217397, 30.600436417068412, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_188', 114.11761686541604, 30.476738402445154, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_189', 114.37121127012298, 30.2358102432443, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_190', 114.35450260583836, 30.859959702650542, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_191', 114.18606849006595, 30.54465103792459, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_192', 114.41136596332312, 31.19898389087725, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_193', 114.25505910388632, 30.380259340930717, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_194', 114.04647029491377, 30.631697788955773, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_195', 114.4051675878627, 30.46272468401289, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_196', 114.44235784062525, 30.008626307890474, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_197', 114.56336090939615, 30.290517644047178, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_198', 114.04188888696477, 30.649214936996103, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_199', 114.40678455537412, 30.05632684947722, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_200', 114.43076957346011, 30.55893425094209, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_201', 114.30761054800732, 30.890412590782194, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_202', 114.3916928586009, 30.061986235767172, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_203', 114.13728997013826, 30.6454420128028, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_204', 114.26799484397765, 30.453831362700107, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_205', 114.4450527864776, 30.05039796860203, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_206', 114.18552950089547, 30.700418908190915, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_207', 114.36501289466256, 30.130168365831842, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_208', 114.01251397717405, 30.637896164416198, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_209', 114.40301163118082, 30.098906993944485, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_210', 113.93328256911471, 30.654335334115583, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_211', 114.44666975398903, 31.028932807593424, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_212', 114.01763437429354, 30.45221439518869, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_213', 113.99122390494043, 30.42634291500605, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_214', 114.18849394133306, 30.67346944966733, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_215', 113.97990513236051, 30.688830641025774, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_216', 114.09093690147769, 30.62388244598393, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_217', 114.30141217254689, 30.08031186756321, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_218', 114.17286325538939, 30.202931903845524, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_219', 113.89905675678976, 30.473234972837087, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_220', 114.1833735442136, 30.370018546691757, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_221', 114.70322859913355, 30.79528100219394, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_222', 114.1909193926002, 30.607982265455018, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_223', 114.37390621597534, 30.431193817540294, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_224', 114.76116993495927, 30.955899774994506, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_225', 114.13486451887114, 30.392925586436803, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_226', 114.2308045912151, 30.351153925725246, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_227', 114.44586127023331, 31.028932807593424, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_228', 114.17906163084982, 30.547076489191713, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_229', 114.25452011471586, 30.361664214549442, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_230', 113.89959574596023, 30.394273059362984, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_231', 114.30734105342208, 31.11058966691989, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_232', 114.32943960941142, 30.80040139931342, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_233', 114.37444520514582, 30.13609724670703, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_234', 114.25317264178967, 31.016536056672575, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_235', 114.37983509685053, 31.300044360340696, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_236', 114.14645278603628, 30.392925586436803, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_237', 114.1698988149518, 30.880441291128466, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_238', 114.38226054811766, 30.987430641467103, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_239', 114.05401614330037, 30.613911146330206, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_240', 113.87480224411854, 30.46541962986525, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_241', 114.10252516864283, 30.448171976410155, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_242', 114.76494285915257, 30.92248244642526, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_243', 113.95079971715505, 30.64436403446186, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_244', 114.94253979082299, 30.875590388594222, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_245', 113.79907426566726, 30.453831362700107, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_246', 114.48547697426298, 30.260873239671234, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_247', 114.08662498811391, 30.73572269885681, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_248', 114.80913997113124, 30.892029558293608, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_249', 114.27904412197232, 30.94404201324413, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_250', 114.10845404951802, 30.27030555015449, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_251', 114.54692173969676, 30.791508078000636, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_252', 114.27958311114278, 30.412868185744255, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_253', 114.37201975387869, 30.14930248138359, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_254', 113.82548473502037, 30.2786598822968, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_255', 114.38522498855525, 30.8235779336437, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_256', 114.52428419453695, 30.78611818629592, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_257', 113.82090332707136, 30.48105031580893, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_258', 113.9136094643925, 30.712815659111765, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_259', 114.17340224455987, 30.130707355002315, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_260', 114.14348834559868, 30.206704828038827, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_261', 114.52644015121884, 30.785579197125447, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_262', 114.26044899559105, 30.015633167106603, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_263', 113.72900567350594, 30.427151398761758, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_264', 114.1173473708308, 30.24739851040944, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_265', 114.09336235274482, 30.398045983556283, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_266', 114.19630928430492, 30.123431001200945, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_267', 114.76467336456733, 30.754317825238086, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_268', 114.74284430316322, 30.64948443158134, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_269', 114.72775260639003, 30.761055189868983, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_270', 114.09956072820523, 30.671852482155916, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_271', 114.07180278592594, 30.3605862362085, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_272', 114.96113491720428, 30.89256854746408, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_273', 114.76224791330021, 30.93218425149375, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_274', 114.83123852712059, 30.927333348959507, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_275', 113.87022083616952, 30.47269598366662, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_276', 114.242123363795, 30.025334972175095, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_277', 113.81308798409952, 30.238774683681893, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_278', 114.55527607183907, 30.033150315146933, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_279', 113.76835188295037, 30.412868185744255, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_280', 114.53587246170208, 30.36840157918034, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_281', 114.76898527793111, 30.892029558293608, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_282', 114.4450527864776, 30.75620428733474, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_283', 114.51323491654227, 30.977998330983848, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_284', 114.93472444785115, 31.025429377985358, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_285', 114.66630784095625, 30.891221074537903, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_286', 114.45286812944944, 30.070879557079955, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_287', 114.87840007953686, 30.980693276836206, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_288', 114.94361776916394, 30.9836577172738, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_289', 114.24293184755071, 30.290787138632414, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_290', 114.13351704594496, 30.196464033799863, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_291', 114.03946343569764, 30.55570031591926, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_292', 114.9072360001571, 30.883944720736533, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_293', 114.21086199190765, 30.763480641136105, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_294', 114.53129105375308, 30.78989111048922, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_295', 114.20169917600963, 30.115615658229107, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_296', 113.86456144987957, 30.350614936554773, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_297', 114.50568906815568, 30.002158437844813, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_298', 114.44855621608568, 30.03746222851071, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_299', 114.1698988149518, 30.74111259056153, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_300', 114.38441650479953, 30.824116922814174, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_301', 114.7719497183687, 30.97934580391003, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_302', 113.79098942811018, 30.450058438506804, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_303', 114.45906650490987, 30.81387612857521, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_304', 114.1871464684069, 30.191882625850855, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_305', 114.6442092849669, 30.699071435264734, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_306', 114.6291175881937, 30.830045803689362, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_307', 113.71876487926697, 30.410442734477133, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_308', 114.14321885101344, 30.20832179555024, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_309', 114.47200224500119, 30.10187143438208, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_310', 114.14187137808727, 30.206165838868355, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_311', 114.17852264167935, 30.200236957993166, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_312', 114.1354035080416, 30.23230681363623, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_313', 113.78506054723499, 30.45814327606388, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_314', 113.95807607095641, 30.59154309575563, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_315', 114.13486451887114, 30.205626849697882, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_316', 114.68571145109323, 30.739495623050114, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_317', 114.25182516886349, 30.098098510188777, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_318', 114.27823563821661, 30.09863749935925, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_319', 113.76377047500137, 30.298332987019016, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_320', 114.45987498866558, 30.31962305925265, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_321', 114.38549448314048, 30.67939833054252, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_322', 114.52482318370743, 30.04905049567585, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_323', 113.86563942822052, 30.351423420310482, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_324', 113.8295271537989, 30.368671073765576, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_325', 114.6832859998261, 30.75027540645955, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_326', 114.14106289433155, 30.161429737719203, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_327', 114.14699177520674, 30.14660753553123, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_328', 114.24643527715878, 30.02883840178316, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_329', 114.12408473546171, 30.30453136247944, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_330', 113.78694700933164, 30.392925586436803, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_331', 114.22056379697614, 30.11292071237675, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_332', 114.180409103776, 30.117502120325756, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_333', 114.78165152343719, 30.833818727882665, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_334', 113.76053653997853, 30.23904417826713, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_335', 114.63046506111988, 30.73464472051587, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_336', 114.9530500796472, 30.882866742395592, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_337', 114.37714015099817, 30.794742013023466, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_338', 114.10009971737571, 30.28189381731963, 'Wuhan_2023_0719'],
  ['Wuhan_2023_0719_339', 114.45259863486422, 30.757012771090444, 'Wuhan_2023_0719'],
];

// 【改动50】第 4 轮：三场 385 点（[point_id, longitude, latitude, event_id]），取自
// csvdata/validation_points/Wuhan_validation_reference202123.csv
//   2020_0705 = 140 / 2021_0823 = 125 / 2023_0618 = 120。
//   上面 700 条（2016_0630 + 2023_0719）**保留不删**，改由 RECOLLECT_SET 选批次。
//   注意：385 点里有 16 组跨事件重复坐标（三场 ROI 重叠 + 30 m 网格对齐所致），
//     分析时必须按 event_id 分组，不能按坐标去重，否则会误删 17 个点。
var RECOLLECT_POINTS_202123 = [
  ['Wuhan_2020_0705_0', 114.80833148737554, 30.74569399851054, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_1', 114.56686433900421, 30.678050857616338, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_2', 114.67412318392809, 30.87828533444658, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_3', 113.86617841739098, 30.27946836605251, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_4', 114.94146181248206, 30.976111868887198, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_5', 114.51727733532081, 30.569714034351524, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_6', 114.38657246148142, 30.078425405466557, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_7', 114.33024809316713, 30.19727251755557, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_8', 114.47847011504685, 30.986622157711395, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_9', 113.84785278559495, 30.22341349232345, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_10', 114.16585639617325, 30.116424141984815, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_11', 114.05024321910707, 30.205626849697882, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_12', 114.05455513247085, 30.355465839089018, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_13', 114.6652298626153, 30.882866742395592, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_14', 114.57845260616935, 30.470270532399493, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_15', 114.54180134257727, 30.934340208175637, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_16', 114.34911271413364, 30.98042378225097, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_17', 114.56686433900421, 30.92194345725479, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_18', 114.29602228084218, 30.557317283430677, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_19', 114.26017950100581, 30.16412468357156, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_20', 114.17232426621892, 30.74569399851054, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_21', 114.80563654152319, 30.776685875812664, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_22', 114.47388870709784, 30.33767919646345, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_23', 113.8459663234983, 30.206704828038827, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_24', 113.99876975332703, 30.358969268697084, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_25', 114.4892498984563, 30.67346944966733, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_26', 114.34102787657656, 30.70338334862851, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_27', 114.17771415792363, 30.797975948046297, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_28', 113.93786397706373, 30.364628654987037, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_29', 114.7681767941754, 30.900922879606394, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_30', 114.1631614503209, 30.752431363141437, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_31', 113.81416596244047, 30.289170171120997, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_32', 114.05832805666415, 30.78477071336974, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_33', 114.63693293116553, 30.86588858352573, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_34', 114.11815585458652, 30.417449593693267, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_35', 114.27149827358572, 30.50934724725869, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_36', 114.03973293028288, 30.550849413385016, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_37', 114.54153184799205, 30.361664214549442, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_38', 114.32189376102482, 30.395890026874397, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_39', 113.86779538490241, 30.287283709024347, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_40', 114.21328744317476, 30.080581362148447, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_41', 114.13243906760401, 30.264646163864537, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_42', 114.25074719052256, 30.059830279085286, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_43', 114.60109015132917, 30.577529377323366, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_44', 114.37767914016864, 30.1290903874909, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_45', 114.242123363795, 30.067106632886652, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_46', 113.83518654008887, 30.189726669168966, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_47', 114.34614827369604, 30.14849399762788, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_48', 114.3879199344076, 30.134480279195618, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_49', 114.50838401400803, 30.202123420089816, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_50', 114.26098798476151, 30.336331723537274, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_51', 114.39816072864657, 30.245242553727554, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_52', 114.32054628809864, 30.279198871467273, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_53', 113.84569682891306, 30.192421615021328, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_54', 113.8324915942365, 30.19161313126562, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_55', 113.84677480725401, 30.189457174583733, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_56', 114.27015080065954, 30.021562047981792, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_57', 114.11519141414892, 30.31504165130364, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_58', 114.21140098107811, 30.085701759267927, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_59', 114.12435423004693, 30.32177901593454, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_60', 113.73601253272207, 30.400201940238173, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_61', 114.23107408580033, 30.16870609152057, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_62', 114.38279953728812, 30.65783876372365, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_63', 113.8039251682015, 30.395351037703925, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_64', 113.8039251682015, 30.364089665816568, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_65', 114.39573527737944, 30.129898871246606, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_66', 114.37848762392434, 30.699071435264734, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_67', 114.55150314764578, 30.357891290356143, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_68', 113.89258888674411, 30.36516764415751, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_69', 114.82773509751252, 30.664576128354547, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_70', 114.33186506067855, 30.43604472007454, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_71', 114.70942697459398, 30.846215478803515, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_72', 114.37255874304915, 30.780997789176435, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_73', 113.89124141381792, 30.3568133120152, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_74', 114.79836018772181, 30.78342324044356, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_75', 113.80527264112769, 30.367862590009867, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_76', 114.06910784007358, 30.248476488750384, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_77', 114.17798365250887, 30.762941651965633, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_78', 114.52805711873025, 30.297793997848547, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_79', 113.875341233289, 30.34684201236147, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_80', 113.78613852557594, 30.385649232635433, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_81', 114.56740332817469, 30.40154941316435, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_82', 113.73574303813683, 30.35223190406619, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_83', 113.73197011394353, 30.419336055789916, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_84', 113.8354560346741, 30.208591290135477, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_85', 114.48817192011535, 30.25710031547793, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_86', 114.78299899636337, 30.801748872239596, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_87', 114.76494285915257, 30.92248244642526, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_88', 113.81335747868476, 30.298602481604252, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_89', 114.4728107287569, 30.120736055348587, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_90', 114.43723744350577, 30.698532446094266, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_91', 114.39250134235661, 30.133941290025145, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_92', 113.83976794803787, 30.3072263083318, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_93', 113.83060513213985, 30.355465839089018, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_94', 114.38387751562907, 30.117232625740524, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_95', 114.03110910355534, 30.551388402555485, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_96', 114.37498419431628, 30.212094719743543, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_97', 114.09848274986429, 30.398045983556283, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_98', 113.84785278559495, 30.301836416627083, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_99', 114.10252516864283, 30.410442734477133, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_100', 114.22595368868086, 30.117232625740524, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_101', 114.41675585502784, 30.207782806379768, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_102', 114.49140585513817, 30.697723962338557, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_103', 114.3879199344076, 30.66834905254785, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_104', 114.1068370820066, 30.317467102570763, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_105', 114.59596975420969, 30.58696168780662, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_106', 114.22784015077751, 30.62469092973964, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_107', 114.19118888718543, 30.76051620069851, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_108', 114.08743347186963, 30.50934724725869, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_109', 114.25667607139775, 30.213981181840193, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_110', 113.77778419343363, 30.353579376992368, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_111', 114.19630928430492, 30.4387396659269, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_112', 114.2202943023909, 30.45437035187058, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_113', 114.37606217265723, 31.012224143308803, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_114', 114.30976650468921, 30.604748330432187, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_115', 113.95888455471213, 30.439009160512136, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_116', 114.80617553069365, 30.74057360139106, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_117', 114.3976217394761, 30.689369630196246, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_118', 114.14833924813293, 30.2681495934726, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_119', 114.4644563966146, 30.52524742778761, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_120', 114.24481830964737, 30.368132084595103, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_121', 114.40705404995936, 30.67751186844587, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_122', 114.18229556587265, 30.444399052216852, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_123', 114.39411830986803, 30.253057896699392, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_124', 114.56659484441897, 30.32689941305402, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_125', 114.40112516908417, 30.68263226556535, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_126', 113.94864376047316, 30.436314214659777, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_127', 114.40651506078888, 30.692873059804313, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_128', 114.64205332828502, 30.770756994937475, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_129', 114.4644563966146, 30.342260604412463, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_130', 114.62669213692658, 30.707695261992285, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_131', 114.80967896030172, 30.633314756467186, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_132', 114.26098798476151, 30.074113492102786, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_133', 114.5900408733345, 30.593429557852282, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_134', 114.46688184788171, 30.68586620058818, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_135', 114.53721993462827, 30.420953023301333, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_136', 114.83312498921724, 30.635470713149076, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_137', 114.60162914049964, 30.584536236539495, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_138', 113.88180910333466, 30.303722878723736, 'Wuhan_2020_0705'],
  ['Wuhan_2020_0705_139', 114.43696794892053, 30.700957897361388, 'Wuhan_2020_0705'],
  ['Wuhan_2021_0823_0', 114.54180134257727, 30.509616741843928, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_1', 114.80833148737554, 30.74569399851054, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_2', 114.06290946461316, 30.414215658670436, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_3', 114.38657246148142, 30.078425405466557, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_4', 114.33024809316713, 30.19727251755557, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_5', 113.8564766123225, 30.247937499579912, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_6', 114.04458383281712, 30.728985334225918, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_7', 114.64771271457496, 30.916014576379602, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_8', 114.43508148682388, 30.9979409302913, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_9', 114.47119376124549, 30.595855009119404, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_10', 114.36258744339544, 30.850796886752523, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_11', 114.32970910399666, 31.023812410473944, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_12', 114.18175657670217, 30.133941290025145, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_13', 114.29683076459789, 30.198350495896516, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_14', 114.50353311147379, 30.20400988218647, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_15', 114.51000098151945, 30.20913027930595, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_16', 114.54180134257727, 30.934340208175637, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_17', 113.86995134158428, 30.25871728298935, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_18', 114.65741451964347, 30.751892373970964, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_19', 114.12758816506977, 30.335523239781566, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_20', 114.80563654152319, 30.776685875812664, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_21', 114.37309773221963, 30.444938041387324, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_22', 114.63720242575077, 30.828159341592713, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_23', 113.81659141370758, 30.199697968822694, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_24', 113.98529502406524, 30.503418366383503, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_25', 114.35099917623029, 30.65460482870082, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_26', 114.61321740766478, 30.573756453130063, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_27', 113.93382155828519, 30.367054106254162, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_28', 114.64771271457496, 30.75728226567568, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_29', 114.80536704693795, 30.76563659781799, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_30', 114.85252859935422, 30.773990929960306, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_31', 114.78811939348286, 30.668079557962614, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_32', 114.25398112554538, 30.764828114062286, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_33', 113.9774796810934, 30.612024684233553, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_34', 113.94999123339934, 30.368940568350812, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_35', 114.8034805848413, 30.69179508146337, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_36', 114.08662498811391, 30.73572269885681, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_37', 113.93705549330802, 30.36570663332798, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_38', 114.7013421370369, 30.7198225183279, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_39', 114.10360314698377, 30.699610424435207, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_40', 114.35585007876453, 31.205451760922912, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_41', 114.50245513313284, 30.762133168209928, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_42', 114.39681325572039, 31.229436779008903, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_43', 114.51107895986038, 30.75539580357903, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_44', 114.50299412230332, 30.76051620069851, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_45', 114.26341343602864, 30.740304106805823, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_46', 113.93786397706373, 30.364628654987037, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_47', 114.03218708189627, 30.781536778346908, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_48', 114.14267986184298, 30.75728226567568, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_49', 113.90121271347165, 30.282432806490103, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_50', 113.94109791208656, 30.35600482825949, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_51', 114.21625188361236, 30.388613673073028, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_52', 114.39411830986803, 30.28000735522298, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_53', 114.45340711861992, 30.692603565219077, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_54', 114.2127484540043, 31.091186056782906, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_55', 114.44478329189236, 30.754587319823322, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_56', 114.13648148638255, 30.18325879912331, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_57', 113.80554213571293, 30.365437138742745, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_58', 113.96346596266113, 30.43739219300072, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_59', 113.9820610890424, 30.38079833010119, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_60', 114.17259376080416, 30.17786890741859, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_61', 113.89097191923268, 30.356274322844726, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_62', 114.51673834615035, 30.587770171562326, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_63', 113.92950964492141, 30.77291295161936, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_64', 113.80419466278674, 30.346572517776234, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_65', 114.64501776872261, 30.75620428733474, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_66', 114.81803329244403, 30.736800677197756, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_67', 114.17016830953703, 30.74758046060719, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_68', 114.80644502527889, 30.769948511181767, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_69', 114.06883834548834, 30.537374684123222, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_70', 114.8253096462454, 30.631697788955773, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_71', 114.6186072993695, 30.56674959391393, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_72', 114.7824600071929, 30.730332807152095, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_73', 113.98367805655381, 30.630350316029592, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_74', 114.84147932135956, 30.74569399851054, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_75', 114.46122246159176, 30.04824201192014, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_76', 114.07719267763066, 30.648406453240394, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_77', 114.19442282220827, 30.098906993944485, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_78', 114.20196867059487, 30.95239634538644, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_79', 113.8106625328324, 30.22341349232345, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_80', 113.82737119711702, 30.415024142426144, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_81', 114.12165928419458, 30.655413312456528, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_82', 114.60701903220436, 30.58480573112473, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_83', 114.16343094490614, 30.758360244016625, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_84', 113.89393635967028, 30.341991109827227, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_85', 114.20681957312911, 30.710390207844643, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_86', 114.6080970105453, 30.58480573112473, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_87', 114.40705404995936, 30.665384612110255, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_88', 114.25748455515345, 30.689369630196246, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_89', 114.60001217298823, 30.59396854702275, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_90', 113.81632191912236, 30.18433677746425, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_91', 114.37336722680487, 30.757012771090444, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_92', 114.60755802137483, 30.585344720295204, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_93', 113.91549592648914, 30.29509905199619, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_94', 113.83437805633315, 30.205357355112646, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_95', 114.21867733487949, 30.723864937106434, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_96', 114.184990511725, 30.636548691490017, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_97', 114.00254267752032, 30.355465839089018, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_98', 114.08608599894345, 30.652179377433697, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_99', 114.33213455526378, 30.697723962338557, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_100', 114.30868852634826, 30.678320352201574, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_101', 114.78677192055667, 30.726020893788323, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_102', 114.63774141492124, 30.78288425127309, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_103', 114.8546845560361, 30.782614756687853, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_104', 114.78838888806808, 30.629002843103414, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_105', 113.92546722614287, 30.299141470774725, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_106', 113.90282968098306, 30.284858257757225, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_107', 113.78020964470075, 30.353848871577604, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_108', 113.92654520448382, 30.451944900603454, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_109', 114.42807462760774, 30.68990861936672, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_110', 114.78542444763049, 30.73060230173733, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_111', 113.92358076404622, 30.347919990702415, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_112', 114.60890549430101, 30.585075225709968, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_113', 113.85081722603255, 30.209399773891185, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_114', 113.87938365206755, 30.327977391394963, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_115', 114.09821325527906, 30.685596706002944, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_116', 114.1593885261276, 30.383762770538784, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_117', 114.10441163073948, 30.28189381731963, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_118', 114.32970910399666, 30.738148150123937, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_119', 113.83356957257745, 30.205357355112646, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_120', 114.22406722658421, 30.572947969374354, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_121', 113.82467625126466, 30.193769087947505, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_122', 113.90552462683542, 30.444129557631616, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_123', 113.82898816462844, 30.299141470774725, 'Wuhan_2021_0823'],
  ['Wuhan_2021_0823_124', 114.6404363607736, 30.778302843324077, 'Wuhan_2021_0823'],
  ['Wuhan_2023_0618_0', 114.94146181248206, 30.976111868887198, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_1', 114.33024809316713, 30.19727251755557, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_2', 114.64771271457496, 30.916014576379602, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_3', 114.43508148682388, 30.9979409302913, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_4', 114.92690910487931, 30.9836577172738, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_5', 114.47119376124549, 30.595855009119404, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_6', 114.36258744339544, 30.850796886752523, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_7', 114.50353311147379, 30.20400988218647, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_8', 114.22595368868086, 30.117232625740524, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_9', 114.63316000697223, 30.598819449557, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_10', 114.77329719129487, 30.74892793353337, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_11', 114.47523618002403, 30.510694720184873, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_12', 114.53506397794638, 30.588039666147562, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_13', 114.29386632416029, 30.448171976410155, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_14', 114.32970910399666, 30.82303894447323, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_15', 114.76386488081162, 30.783692735028794, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_16', 114.52778762414502, 30.05363190362486, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_17', 114.51350441112751, 30.624421435154403, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_18', 114.41433040376072, 30.577798871908602, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_19', 114.49625675767241, 30.195386055458922, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_20', 114.61025296722718, 30.513120171451995, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_21', 114.15426812900812, 30.247129015824203, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_22', 114.49571776850195, 30.213981181840193, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_23', 114.17798365250887, 30.46137721108671, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_24', 114.45340711861992, 30.692603565219077, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_25', 114.45205964569374, 30.25979526133029, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_26', 113.97020332729203, 30.357891290356143, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_27', 114.22379773199897, 31.051570352753238, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_28', 114.20655007854387, 30.956169269579743, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_29', 114.12597119755836, 30.278120893126328, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_30', 114.02248527682778, 30.59477703077846, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_31', 114.07907913972731, 30.67212197674115, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_32', 114.04108040320905, 30.785848691710683, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_33', 114.28632047577369, 31.31998695964815, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_34', 114.13782895930873, 30.593699052437515, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_35', 113.92789267741, 30.535488222026572, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_36', 114.05509412164132, 30.679128835957282, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_37', 113.87075982534, 30.48428425083176, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_38', 114.24697426632925, 30.757821254846153, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_39', 114.14564430228057, 30.246590026653735, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_40', 114.44747823774473, 30.698801940679502, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_41', 114.06910784007358, 30.248476488750384, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_42', 113.77562823675174, 30.40666981028383, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_43', 113.89124141381792, 30.728985334225918, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_44', 114.38306903187336, 30.676972879275397, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_45', 114.5547370826686, 30.41987504496039, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_46', 114.12597119755836, 30.53414074910039, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_47', 113.8241372620942, 30.37244399795888, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_48', 114.3119224613711, 31.188204107467815, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_49', 113.86590892280574, 30.381337319271662, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_50', 114.16046650446854, 30.246590026653735, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_51', 114.79809069313657, 30.741382085146764, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_52', 113.95026072798457, 30.640052121098083, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_53', 114.32755314731477, 30.031802842220756, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_54', 114.01682589053783, 30.70419183238422, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_55', 114.05051271369231, 30.36759309542463, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_56', 114.30680206425161, 31.223777392718947, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_57', 114.22298924824327, 30.03988767977783, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_58', 113.89151090840316, 30.316119629644586, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_59', 113.82252029458277, 30.41852757203421, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_60', 113.86456144987957, 30.38079833010119, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_61', 114.05455513247085, 30.230150856954346, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_62', 114.85118112642805, 30.892029558293608, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_63', 114.0391939411124, 30.745424503925303, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_64', 114.01116650424788, 30.33660121812251, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_65', 114.12731867048453, 30.38807468390256, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_66', 114.1526511614967, 30.450058438506804, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_67', 113.81955585414518, 30.184606272049486, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_68', 113.80985404907669, 30.421761507057038, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_69', 113.99472733454849, 30.337409701878215, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_70', 114.67762661353615, 30.647867464069922, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_71', 113.79799628732631, 30.377833889663595, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_72', 113.87075982534, 30.421761507057038, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_73', 114.10548960908042, 30.401818907749586, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_74', 114.21786885112378, 30.044199593141606, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_75', 114.45098166735279, 30.69826295150903, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_76', 114.01466993385594, 30.59666349287511, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_77', 113.8850430383575, 30.469462048643788, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_78', 114.46742083705219, 30.75027540645955, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_79', 114.20951451898146, 30.866966561866676, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_80', 114.00874105298075, 30.65460482870082, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_81', 114.09956072820523, 30.248206994165148, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_82', 114.08554700977298, 30.5101557310144, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_83', 113.71876487926697, 30.403705369846236, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_84', 114.07153329134071, 30.56998352893676, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_85', 114.12866614341071, 30.289170171120997, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_86', 114.04862625159566, 30.20643533345359, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_87', 114.0241022443392, 30.668618547133086, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_88', 114.16154448280949, 30.52255248193525, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_89', 114.23269105331175, 30.67858984678681, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_90', 114.02625820102108, 30.665384612110255, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_91', 114.43723744350577, 30.698532446094266, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_92', 114.20062119766868, 31.015188583746397, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_93', 114.04970422993661, 30.63385374563766, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_94', 113.85593762315203, 30.412598691159022, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_95', 114.30329863464354, 30.657569269138413, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_96', 114.05590260539702, 30.458951759819588, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_97', 114.18849394133306, 30.67481692259351, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_98', 114.15831054778666, 30.24874598333562, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_99', 114.07018581841453, 30.62981132685912, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_100', 114.17879213626458, 30.457873781478646, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_101', 114.18957191967401, 31.016536056672575, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_102', 114.17474971748604, 30.291595622388122, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_103', 114.14187137808727, 30.24955446709133, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_104', 114.20142968142439, 30.61121620047785, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_105', 114.30707155883685, 30.12450897954189, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_106', 114.2081670460553, 30.338218185633924, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_107', 113.92169430194957, 30.406939304869066, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_108', 114.30653256966637, 30.092978113069297, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_109', 114.23053509662986, 31.02327342130347, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_110', 114.01682589053783, 30.569175045181055, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_111', 114.04647029491377, 30.463802662353835, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_112', 113.80176921151961, 30.42769038793223, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_113', 114.14699177520674, 30.56486313181728, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_114', 114.01278347175929, 30.498297969264023, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_115', 114.53695044004303, 30.69422053273049, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_116', 113.95484213593359, 30.339565658560105, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_117', 113.8031166844458, 30.422839485397983, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_118', 114.00766307463981, 30.65783876372365, 'Wuhan_2023_0618'],
  ['Wuhan_2023_0618_119', 113.89447534884076, 30.275695441859206, 'Wuhan_2023_0618'],
];

// 批次开关：'202123' = 三场 385 点（第 4 轮）；'2307' = 两场 700 点（第 3 轮，留档可切回）。
//   【改动59】切换时必须与上面的 RUN_EVENT_NAMES 成对改，否则 7.4 批次自检会打 ⚠。
var RECOLLECT_SET = '2307';
var recoPoints = (RECOLLECT_SET === '202123') ? RECOLLECT_POINTS_202123 : RECOLLECT_POINTS;

if (RECOLLECT_MODE) {
  var byEvent = {};
  recoPoints.forEach(function (p) {
    if (!byEvent[p[3]]) { byEvent[p[3]] = []; }
    byEvent[p[3]].push(p);
  });

  var pieces = [];
  var matched = 0;
  results.forEach(function (r) {
    if (!r || r.skipped || !r.reviewImage) { return; }
    var pts = byEvent[r.name] || [];
    // 分层诊断保留：核对各层像元数（30 m 口径）
    print('【改动50】[' + RECOLLECT_SET + '] ' + r.name + ' 待重采点 '
      + pts.length + ' / 分层格数', r.stratumHist);
    if (pts.length === 0) { return; }
    matched += pts.length;

    var fcIn = ee.FeatureCollection(pts.map(function (p) {
      return ee.Feature(ee.Geometry.Point([p[1], p[2]]), {
        point_id: p[0],
        event_id: p[3]
      });
    }));

    // 【改动49】采样前必须先把 label 带与 stratum 带的掩膜填掉，否则 3/4/5 层整层丢点：
    //   reviewImage 里 label 带的掩膜 = knownArea（4.11 updateMask(knownArea)），
    //   stratum 带的掩膜 = samplable。Image.sampleRegions 在点位上只要影像整体被掩膜
    //   就不返回该点（与 dropNulls 无关，实测 700 点只回来 98 点，丢的正是 3/4/5 层）。
    //   unmask(-1) 的语义恰好对齐："不在 knownArea" = new_label 的 -1、
    //   "不在任何一层" = stratum 的 -1，信息不丢、点数不丢。
    //   其余波段本来就是 unmask(0) / 无掩膜，填 -1 不改变它们的取值。
    pieces.push(r.reviewImage.unmask(-1).sampleRegions({
      collection: fcIn,
      // 与旧抽点同尺度（30 m）；不要显式传 projection，否则 scale 的米单位失真
      scale: REVIEW_SAMPLE_SCALE,
      geometries: true,
      tileScale: 4
      // 注意：Image.sampleRegions 没有 dropNulls 参数（传了会报 Unrecognized arguments）；
      //   它只在"影像在该点无值"时不返回该点 —— 上面的 unmask(-1) 已把这一个丢点原因消除。
    }).map(function (f) {
      var c = f.geometry().coordinates();
      return f.set({
        event_id: r.name,
        split: eventSplit(r.name),
        pseudo_label: f.get('new_label'),
        longitude: c.get(0),
        latitude: c.get(1)
      });
    }));
  });

  // 【改动50】批次自检：双向比对「点表里的事件集合」与「RUN_EVENT_NAMES」。
  //   为什么要这一步：RUN_EVENT_NAMES 在文件头（:501）、点表在文件尾（:2732），
  //   两者相距 2200 行，只改一处就会出现"配置三场、实际只跑两场"（或反之），
  //   而且**不会报错**——点表按 byEvent[r.name] 取，名字对不上时只是 pts.length = 0
  //   被下面的 return 静默跳过。所以这里显式把两个集合都打出来并求差集。
  // 【改动50】注意 results.length 不等于"实际跑了几个事件"：
  //   buildEvent 对无 S1 的时段返回 {name, skipped:true} 而不是抛错，
  //   EVENTS_TO_RUN.map 的数组长度照样是 3。必须再筛一遍 skipped / reviewImage，
  //   否则"配了三场、实际只跑了两场"会被 results.length === 3 骗过去。
  var ranOk = results.filter(function (r) {
    return r && !r.skipped && r.reviewImage;
  });
  var droppedEvents = results.filter(function (r) {
    return !r || r.skipped || !r.reviewImage;
  }).map(function (r) { return (r && r.name) ? r.name : '(未知)'; });

  var runIsList = (RUN_EVENT_NAMES !== null);
  var wantEvents = runIsList ? RUN_EVENT_NAMES : [];
  var haveEvents = [];
  recoPoints.forEach(function (p) {
    if (haveEvents.indexOf(p[3]) === -1) { haveEvents.push(p[3]); }
  });
  var missingInResult = wantEvents.filter(function (n) {
    return haveEvents.indexOf(n) === -1;
  });
  // 全量模式（RUN_EVENT_NAMES = null）下 wantEvents 为空，反向检查无意义，置空
  var extraInResult = runIsList ? haveEvents.filter(function (n) {
    return wantEvents.indexOf(n) === -1;
  }) : [];

  print('【改动50】批次自检 · RECOLLECT_SET = ' + RECOLLECT_SET
    + '，点表 ' + recoPoints.length + ' 点，事件集合 =', haveEvents);
  print('【改动50】批次自检 · RUN_EVENT_NAMES =', runIsList ? wantEvents : 'null（全量）');
  print('【改动50】批次自检 · EVENTS_TO_RUN 命中 ' + results.length + ' 场'
    + '，其中真正跑到（未 skipped、有 reviewImage）' + ranOk.length + ' 场'
    + (droppedEvents.length > 0 ? ('，被丢弃 ' + droppedEvents.join(', ')) : ''));
  var selfCheckOk = (missingInResult.length === 0 && extraInResult.length === 0
    && (!runIsList || ranOk.length === wantEvents.length)
    && matched === recoPoints.length);
  if (selfCheckOk) {
    print('【改动50】批次自检通过：事件集合一致、逐场点数与总数一致（'
      + matched + ' / ' + recoPoints.length + '）。');
  } else {
    print('⚠ 【改动50】批次自检不通过 —— 按下列各项定位：');
    if (runIsList && ranOk.length !== wantEvents.length) {
      print('   · 真正跑到的事件 ' + ranOk.length + ' 场 ≠ RUN_EVENT_NAMES '
        + wantEvents.length + ' 场：要么某事件名在 EVENTS 里找不到（拼写/年份），'
        + '要么该场无 S1 被 skipped（看上面有没有「⚠ …跳过该时段」）。');
    }
    if (droppedEvents.length > 0) {
      print('   · 被丢弃（skipped 或无 reviewImage）的事件：' + droppedEvents.join(', '));
    }
    if (missingInResult.length > 0) {
      print('   · 点表里缺这些事件的点（这些场会静默少采）：' + missingInResult.join(', '));
    }
    if (extraInResult.length > 0) {
      print('   · 点表里有、RUN_EVENT_NAMES 里没有的事件（这些点不会被采）：'
        + extraInResult.join(', '));
    }
    if (matched !== recoPoints.length) {
      print('   · 命中点数 ' + matched + ' ≠ 点表 ' + recoPoints.length
        + '，差 ' + (recoPoints.length - matched) + ' 点。');
    }
  }

  print('【改动50】输入点数 vs 命中事件点数（不等即有事件名对不上，'
    + '也说明有事件没跑到）', recoPoints.length, matched);

  var recollected = ee.FeatureCollection([]);
  pieces.forEach(function (fc) { recollected = recollected.merge(fc); });

  Export.table.toDrive({
    collection: recollected,
    // 【改动50】按批次区分文件名，避免覆盖上一轮 700 点的导出
    description: (RECOLLECT_SET === '202123')
      ? 'Wuhan_validation_recollect_202123'
      : 'Wuhan_validation_recollect',
    fileFormat: 'CSV',
    // 27 列，不追加 reference / confidence：本地按 point_id 与旧 CSV join 回来
    selectors: REVIEW_SELECTORS
  });
  print('【改动50】已提交固定点重采导出（批次 ' + RECOLLECT_SET + '，'
    + recoPoints.length + ' 点），请到 Tasks 面板点 RUN。'
    + 'stratum_name 列为空属正常，本地按 stratum 值映射即可。');
}
