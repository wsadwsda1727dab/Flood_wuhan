# 武汉洪涝伪标签脚本 `pseudo_labels2.js` 结构说明

> 本文档只描述 `code/pseudo_labels2.js` **当前**的结构与行为，不记录版本演进历史（历史改动见 `code/temp_version_notes.md`）。
> 代码位置一律用「章节号 + 函数/变量名」指代，不写行号。
> 该脚本是 Google Earth Engine Code Editor 脚本（依赖 `ee.*` / `Map.*` / `Export.*`），**本地 Node 不能运行**，只能在 Code Editor 里 Run。

---

## 1. 脚本用途

在 GEE 中用 **Sentinel-1 变化检测 + Sentinel-2 光学证据**，为武汉市 2016–2025 年的暴雨洪涝事件生成**伪标签**，并按事件分层抽样导出随机森林（RF）训练样本 CSV。

| 项目 | 内容 |
|---|---|
| 研究区 | `projects/studied-glow-475306-v5/assets/wuhan`（`DEFAULT_ROI`） |
| SAR | `COPERNICUS/S1_GRD`（IW 模式，VV + VH 双极化） |
| 光学 | `COPERNICUS/S2_SR_HARMONIZED`（L2A 优先）→ `COPERNICUS/S2_HARMONIZED`（L1C 回退） |
| 辅助 | `USGS/SRTMGL1_003`（DEM / 坡度）、`JRC/GSW1_4/GlobalSurfaceWater`（永久水体） |
| 事件 | 本版 **8 场暴雨事件** + 2 场零暴雨对照事件（默认不跑），见第 5 节 |
| 输出 | 1 份合并样本 CSV + 每事件 1 份样本 CSV + 1 份每事件汇总 CSV（写入 Google Drive） |

脚本做四件事，按顺序：

1. **事件循环**：对 `EVENTS` 中每个事件调用 `buildEvent(ev)`。
2. **逐事件生成标签**：每场事件一个 `label` 影像（1 = 洪涝，0 = 非洪涝，其余为无标签/Unknown）。
3. **逐事件分层抽样**：按标签分层抽点，得到带特征与置信度字段的 `FeatureCollection`。
4. **汇总与导出**：合并样本、汇总一行一事件的统计表，并建 3 类 Export 任务（需在 Tasks 面板点 RUN 才真正执行）。

---

## 2. 执行顺序总览

脚本是**顺序执行**（无 `main` 函数），加载即跑完全部逻辑：

| 顺序 | 位置 | 动作 |
|---|---|---|
| 1 | 0 研究区 | 定义 `wuhan` / `DEFAULT_ROI`，`Map.centerObject` + 加底图 |
| 2 | 1 全局参数 | 所有常量赋值（第 4 节） |
| 3 | 2 事件表 | 定义 `EVENTS`（第 5 节）、`RUN_EVENT_NAMES`、`VIEW_EVENT_NAME` |
| 4 | 3 工具函数 | 定义 `bjToUTC` / `addDays` / `isoDate` / `fmtBjDateTime` / `dropFill` / `eventWindows` |
| 5 | 4 `buildEvent` | 定义（此时不执行） |
| 6 | 5 自检 | **立即执行** `reportS2WindowOverlaps()`（纯 JS，不连 GEE） |
| 7 | 6 执行 | 按 `RUN_EVENT_NAMES` 过滤出 `EVENTS_TO_RUN`，逐个 `buildEvent` 求值；GEE 侧同步调用（`getInfo`）在此集中阻塞 |
| 8 | 7 显示 | 只把 `VIEW_EVENT_NAME` 对应的那一场加到 Map |
| 9 | 8 导出 | 建 3 类 Export 任务（不自动执行） |

关键点：`buildEvent` 内部多处调用 `.getInfo()`，这些都是**同步阻塞**请求。8 场全量开跑时，几乎全部耗时都花在这一步。

---

## 3. 研究区（代码第 0 节）

| 名称 | 含义 |
|---|---|
| `wuhan` | 研究区边界 `FeatureCollection`，硬编码 GEE 资产路径，需要该资产访问权 |
| `DEFAULT_ROI` | 默认研究区；事件表里某个事件若写了 `roi`，则那场改用事件的 `roi` |

`roi` 在 `buildEvent` 里被解成几何 `geom`：所有 `reduceRegion`、`clip`、抽样都以它为准。

---

## 4. 全局参数（代码第 1 节）

### 4.1 判识阈值

| 变量 | 现值 | 含义 |
|---|---|---|
| `VV_THRESHOLD` | −4.0 | VV「后 − 前」下降超过 4 dB 视为后向散射明显下降 |
| `VH_THRESHOLD` | −3.5 | VH「后 − 前」下降超过 3.5 dB |
| `MNDWI_THRESHOLD` | 0.2 | 光学水体判定阈值（MNDWI > 0.2） |
| `SLOPE_LIMIT` | 5 | 低坡度阈值（度）；正负样本都限定在坡度 < 5° |
| `STABLE_TOLERANCE` | 1.5 | SAR 稳定区容差（dB）：差值减去全域中位差值后取绝对值，小于 1.5 |
| `PERMANENT_WATER_TH` | 90 | JRC occurrence 超过 90% 视为永久水体，两类标签都排除 |
| `S2_MAX_CLOUD` | 90 | S2 整景云量上限（%），超过的景直接丢弃 |

### 4.2 抽样与统计尺度（两个尺度必须分开）

| 变量 | 现值 | 作用范围 |
|---|---|---|
| `SAMPLE_SCALE` | 100 | **统计尺度**（m）：所有 `reduceRegion` 的计数、面积、去偏中值、稳定区中值。汇总表的数值全部由它算出，**不能动** |
| `SAMPLE_POINT_SCALE` | 30 | **抽样点位尺度**（m）：只作用于 4.13 的 `stratifiedSample` |
| `POINTS_PER_CLASS` | 2000 | 每类最多抽点数，实际取 `min(该值, 该类像元数)` |
| `SAMPLE_SEED` | 42 | 抽样随机种子 |

为什么分开：统计量要的是「这块地有多少水」，100 m 网格能把混合像元按比例算清楚；样本点要回答的是「这个点是不是新增水体」，取值尺度必须与目视判读尺度一致（判读台 `REVIEW_SAMPLE_SCALE` 为 30 m），用 100 m 会把水/非水混合像元平均掉。

### 4.3 正负样本口径

| 变量 | 现值 | 含义 |
|---|---|---|
| `USE_MEDIUM_AS_FLOOD` | `true` | Medium Flood（无 S2 光学背书的 SAR 洪水）是否算正样本 |
| `USE_MEDIUM_NONFLOOD` | `true` | Medium Non-Flood 是否算负样本 |
| `NONFLOOD_REQUIRE_LOWSLOPE` | `true` | 负样本是否同样要求低坡度（保证正负物理条件对称） |

### 4.4 时间窗口参数（天）

| 变量                 | 现值  | 含义                                  |
| ------------------ | --- | ----------------------------------- |
| `PRE_WINDOW_DAYS`  | 24  | 事件前基线窗口长度                           |
| `PRE_GAP_DAYS`     | 5   | 基线窗口结束 → 事件开始 之间的间隔                 |
| `S1_POST_PAD_DAYS` | 18  | S1 后窗**搜索**跨度                       |
| `S2_POST_PAD_DAYS` | 18  | S2 后窗跨度（常规值，个别事件用 `s2PostEnd` 手工收窄） |

两个后窗参数都已拆开，原因不同：

- **S1**：受 12 天重访限制，18 天只是「搜索范围」，保证能搜到足够景数。真正参与后时相合成的是 `post8`（最早一景之后 8 天），不是 18 天全用。
- **S2**：受云量和退水速度双重影响。实测 5 天窗常被云盖（覆盖掉到 0~81%），10 天仍不足，18 天才能回到 86.5%~100%；「退水稀释」的问题改由 `S2_INDEX_STAT = 'max'` 解决，不再靠缩短窗口。

口径提醒：标签语义因此是「**事件后 18 天内水体的峰值并集**」，不是某一景的水面。窗口一旦变动，全部面积数字都会跟着变，不能跨窗口直接比较。

### 4.5 S2 光学合成口径

`S2_INDEX_STAT`（现值 `'max'`）控制 NDVI / MNDWI 在时间维怎么合成：

| 取值 | 做法 | 特点 |
|---|---|---|
| `'max'` | 逐景先算指数，再逐像元取时间维最大值 | 数学上必然 ≥ 中值口径，只会让水体判定更宽松；MNDWI 阈值含义清晰。**当前采用** |
| `'median'` | 逐景算指数后取中值 | 更保守，留作敏感性对照 |

被否掉的两种写法（了解即可，代码里已不再使用）：先合成波段再算指数（`median`）、先取波段最大值再算指数（`max`）。前者得到的是「各波段中值拼出来的虚拟景」，不对应任何一天的真实观测；后者不单调，实测反而让水体判定变少。

副作用：换成逐景 max 后 MNDWI 整体上移，「非水体」（MNDWI < 0）更难满足，High Non-Flood 样本会明显减少——这是口径带来的预期结果，不是 bug。

### 4.6 S2 光学覆盖质控阈值

三个阈值配合 4.15 的自动标记使用：

| 变量 | 现值 | 含义 |
|---|---|---|
| `LOW_S2_COVER_MIN` | 0.5 | S2 覆盖率低于 50% → `LOW_S2_COVER` |
| `MIN_HIGH_FLOOD_SHARE` | 0.3 | 正样本里 High 占比低于 30% → `LOW_S2_COVER` |
| `NO_OPTICAL_COVER` | 0.05 | S2 覆盖率低于 5% → `NO_OPTICAL`（标签退化成纯 SAR 推断） |

两个派生量的定义见 4.15。

### 4.7 GRD 填充值 与 S1 初值约束

| 变量 | 现值 | 含义 |
|---|---|---|
| `S1_FILL_DB` | −50 | Sentinel-1 GRD 按 25 秒切片存储，切片外填的是很负的 dB（不是 0），`mask()` 看不见，必须显式掩掉 |
| `VV_PRE_NONWATER_TH` | −15 | 事件前 VV > −15 dB 才视为「事件前非水」 |
| `VH_PRE_NONWATER_TH` | −23 | 事件前 VH > −23 dB 才视为「事件前非水」 |
| `VV_POST_WATER_TH` | −16 | 事件后 VV < −16 dB 才视为「事件后为水」 |
| `VH_POST_WATER_TH` | −22 | 事件后 VH < −22 dB 才视为「事件后为水」 |

后四个是**四阈值约束**：只有「事件前非水 + 事件后为水 + 相对下降超阈值」三条同时成立，才判为 SAR 洪水候选。目的是排除「事件前本来就是水体、仅因风场/粗糙度变化使差值继续变负」的像元（江面、湖泊）。

这四个是参考初值，换研究区/季节/入射角时应重新用人工样本标定。

### 4.8 去偏模式

`DEBIAS_MODE`（现值 `'perImage'`）：Sentinel-1 前后时相之间存在与洪水无关的系统性后向散射偏移（土壤湿度、物候、轨道几何）。

| 取值 | 做法 |
|---|---|
| `'none'` | 不校正，直接用绝对阈值 |
| `'global'` | 整幅扣一个中位数（两条轨道扣同一个数，会残留沿轨道条纹） |
| `'perImage'` | 每一景各自扣掉自己相对前窗基线的中位偏移。**当前采用** |

实测同一事件内 orbit 40 与 orbit 113 的背景偏移可差约 0.9 dB，全局一个数不够用。`'perImage'` 之后再补一次**场景级残差校正**（见 4.4 节末），把 `VV_diff` / `VH_diff` 的中位数拉回 0。

### 4.9 诊断开关

| 变量 | 现值 | 作用 |
|---|---|---|
| `DIAG` | `false` | 打开后每场多跑十余次 `reduceRegion` 并往 Map 叠图层，只用于复核单个事件；**全量跑务必保持 false** |
| `S2_TAIL_DIAG` | `true` | 「S2 后窗越界尾段」诊断，只对与后一场暴雨重叠的事件生效；当前 1 场命中（`Wuhan_2024_0621`），命中才打印 |

`DIAG = true` 时 4.16 会多做四件事：逐景偏移一览、5 档 VV 阈值敏感性、参考期基线的「无洪水时 VV 中位差」、三张目视图层（不去偏 / 去偏 / 去偏新增）。

### 4.10 云掩膜口径

`S2_CLOUD_MASK`（现值 `'SCL_AND_QA60'`）：

| 取值 | 规则 | 适用 |
|---|---|---|
| `'QA60'` | QA60 bit10（厚云）+ bit11（卷云）都为 0 | 原口径；**L1C 只能用这一档**（L1C 无 SCL 波段） |
| `'SCL_AND_QA60'` | 在 QA60 基础上，再用 SCL 排除 1 饱和 / 3 云影 / 8 中概率云 / 9 高概率云 / 10 卷云 / 11 雪，两者取交集 | 更严；仅 L2A 可用。**当前采用** |

走 L1C 的事件会自动退回 QA60，Console 会写明。当前口径下存在一个已知限制：同一批结果里可能并存两套去云严格度（L2A 场更严、L1C 场更松），跨场比较 `s2_cover_valid_frac` 时要注意。

### 4.11 时区 与 导出列

- `TZ_OFFSET_HOURS = 8`：事件表里的时间是北京时间，GEE 的 `filterDate` 按 UTC 处理，统一在这里换算。
- `SAMPLE_SELECTORS` / `SUMMARY_SELECTORS`：样本表与汇总表的导出列及顺序，逐列含义见第 13 节。

---

## 5. 事件表 `EVENTS`（代码第 2 节）

### 5.1 字段字典

| 字段 | 必填 | 含义 |
|---|---|---|
| `name` | 是 | 事件编号；写进样本属性，也做导出文件名后缀 |
| `year` | 是 | 年份 |
| `start` / `end` | 是 | 暴雨时段起止，北京时间 `'YYYY-MM-DD HH:mm'` |
| `area` | 是 | 主要影响区域（来自源表） |
| `rain` | 是 | 降雨量关键数据（文本，进 `rainfall` 列） |
| `rainRefMM` | 是 | 代表性降雨量（mm，极值或累计值，进 `rain_ref_mm` 列，仅作参考） |
| `roi` | 否 | 该事件单独使用的研究区，默认用 `DEFAULT_ROI` |
| `preStart` / `preEnd` | 否 | 显式指定事件前基线窗口（北京时）；不写则按 4.4 规则推导 |
| `postStart` / `postEnd` | 否 | 显式指定 **S1** 后窗（北京时） |
| `s2PostStart` / `s2PostEnd` | 否 | 显式指定 **S2** 后窗（北京时）；`s2PostEnd` 是最常用的手工截断入口 |
| `s2Source` | 否 | 强制 S2 数据源，`'L2A'` 或 `'L1C'`；不写则按「L2A 优先」自动选 |
| `isControl` | 否 | `true` 表示零暴雨对照事件，默认不跑、不参与越界自检 |

未显式指定的窗口按以下规则推导（见 `eventWindows`）：

```
preEnd   = 事件开始 − PRE_GAP_DAYS(5)
preStart = preEnd − PRE_WINDOW_DAYS(24)
S1 后窗  = 事件结束 ~ 事件结束 + S1_POST_PAD_DAYS(18)     ← 搜索窗口
S2 后窗  = 事件结束 ~ 事件结束 + S2_POST_PAD_DAYS(18)     ← 覆盖优先
```

### 5.2 本版 8 场暴雨事件

按时间升序（顺序有硬约束，见 5.5）：

| # | `name` | 时段（北京时） | 影响区 | `rainRefMM` | 窗口特例 |
|---|---|---|---|---|---|
| 1 | `Wuhan_2020_0628` | 2020-06-28 08:00 ~ 06-29 13:00 | 全市（洪山第二师范站最大） | 231.6 | `s2PostEnd` = 2020-07-05 00:00（约 5.5 天）；`preStart`/`preEnd` 手工前移 |
| 2 | `Wuhan_2020_0705` | 2020-07-05 06:00 ~ 07-06 06:00 | 江夏（乌龙泉）最重，武昌、汉阳 | 435.4 | `preStart`/`preEnd` 手工前移（躲开 0628 那场） |
| 3 | `Wuhan_2021_0823` | 2021-08-23 08:00 ~ 08-24 08:00 | 蔡甸、东西湖、黄陂南部、新洲、中心城区 | 143.6 | 无 |
| 4 | `Wuhan_2023_0719` | 2023-07-19 12:00 ~ 07-20 07:00 | 武汉经开区（江汉大学站） | 162.3 | 无 |
| 5 | `Wuhan_2024_0621` | 2024-06-21 07:00 ~ 06-22 07:00 | 黄陂、东西湖、蔡甸、江夏、经开区 | 100 | 无 `s2PostEnd`，S2 后窗 18 天；与第 6 行重叠，见 5.3 |
| 6 | `Wuhan_2024_0628` | 2024-06-28 03:00 ~ 06-28 12:00 | 东西湖（长青街站） | 147.8 | `preStart`/`preEnd` 手工前移到 2024-05-20 ~ 06-10 |
| 7 | `Wuhan_2025_0522` | 2025-05-22 00:00 ~ 05-22 16:00 | 洪山区（理工大学站） | 189 | `s2PostEnd` = 2025-06-07 00:00（截到下一场起点） |
| 8 | `Wuhan_2025_0607` | 2025-06-07 00:00 ~ 06-09 00:00 | 北部（新洲等） | 185.1 | `preStart`/`preEnd` 手工前移 |

一处需要特别注意的取值：**`Wuhan_2025_0607` 的 185.1 mm 只影响文本与 `rain_ref_mm` 两列。** 窗口、影像、标签都由 `start`/`end` 决定，不受雨量文本影响。

### 5.3 2024 年两场相邻暴雨的窗口重叠

`Wuhan_2024_0621`（06-21 07:00 ~ 06-22 07:00）与 `Wuhan_2024_0628`（06-28 03:00 ~ 06-28 12:00）相隔 7 天，本版按两场独立事件处理，各自使用默认 18 天 S2 后窗：

| 事件 | S2 后窗（北京时） | 天数 |
|---|---|---|
| `Wuhan_2024_0621` | 2024-06-21 ~ 2024-07-09 | 18 |
| `Wuhan_2024_0628` | 2024-06-28 ~ 2024-07-16 | 18 |

两窗重叠 **12.2 天**，启动时的越界自检会固定命中这一处：

```
⚠ S2 后窗越界自检：发现 1 处与下一场暴雨重叠
   · Wuhan_2024_0621 的 S2 后窗（止于 2024-07-09）与 Wuhan_2024_0628（起于 2024-06-28 03:00）重叠 12.2 天
```

这是**已知且刻意保留**的状态，没有给 `Wuhan_2024_0621` 加 `s2PostEnd` 截断，原因是该场 06-22~06-27 的晴空景本就极少（S2 在 L2A 为 0 景、L1C 仅 06-25 11:19 两景），截到 06-28 前会退化到几乎没有光学观测。

由此带来的口径约束：

- 06-28 之后同一批像元可能同时进入两场的 S2 逐景 max，**两场不得分处训练集与验证集两侧**（否则构成训练集泄漏）。
- **两场的 `flood_area_km2` 不得相加**，重合段会被重复计入。
- 自检输出会一直是「1 处命中」，属预期，不是新问题。

两场的影像条件差异明显：`Wuhan_2024_0628` 双源齐备（5 天窗 S1 2 景、S2 L2A 5 景）；`Wuhan_2024_0621` 为 SAR 单源（5 天窗 S1 2 景、S2 L2A 0 景、L1C 2 景），只能做 SAR 伪标签、难以做光学交叉验证。

### 5.4 两个零暴雨对照事件

`Wuhan_2022_0601_CTRL`、`Wuhan_2023_0525_CTRL`，`isControl: true`。它们只回答一个问题：标签里的水是洪水，还是季节性明水（泡田/灌溉/常年水面）+ 残云？

做法是把完全同一套流程跑在「没有任何暴雨」的同期窗口上：若对照窗口也能产出量级相当的 High Flood，说明那些水不是洪水撑起来的；若几乎为 0，说明标签确实由暴雨驱动（这才是想看到的）。

使用约束：

- 默认全量**不跑**（`EVENTS_TO_RUN` 会过滤 `isControl`），必须在 `RUN_EVENT_NAMES` 里点名。
- 越界自检与尾段诊断都跳过对照事件。
- 不进任何训练/验证划分，只作「标签是不是季节性明水」的证据。

### 5.5 事件表的硬约束

**顺序必须按时间升序。** 4.5b 的尾段诊断用 `s2WindowOverlapHits(ev)` 返回的第一个命中项 `tailHits[0]` 作为「最近的一场」，它依赖 `EVENTS` 的排列顺序。

---

## 6. 运行开关

| 变量 | 现值 | 含义 |
|---|---|---|
| `RUN_EVENT_NAMES` | `null` | `null` = 跑全部暴雨事件（本版 8 场，自动排除 `isControl`）；给数组 = 只跑点名的那些（数组里写对照事件才会跑对照） |
| `VIEW_EVENT_NAME` | `'Wuhan_2020_0705'` | 只在 Map 上显示这一场的图层。**必须是字符串**，写成数组会让 `name ===` 判断永远为假、只能靠 fallback 落到第一场 |
| `EXPORT_ALL` | `true` | 是否导出合并样本 CSV |
| `EXPORT_PER_EVENT` | `true` | 是否导出每事件样本 CSV |
| `EXPORT_SUMMARY` | `true` | 是否导出每事件汇总 CSV |

---

## 7. 时间窗口工具函数（代码第 3 节）

| 函数 | 作用 |
|---|---|
| `bjToUTC(dateTimeStr)` | 北京时间字符串 → JS `Date`（UTC）。用正则解析 `YYYY-MM-DD[ HH:mm]`，小时数减 `TZ_OFFSET_HOURS`；解析失败直接 `throw`。**所有窗口推导都从这里出发**，事件表改时间格式不当会在此报错 |
| `addDays(jsDate, n)` | JS 日期加减天数（按毫秒，不看时区） |
| `isoDate(jsDate)` | JS 日期 → `'YYYY-MM-DD'` 字符串，只用于打印和汇总列 |
| `fmtBjDateTime(ms)` | 影像时间戳 → 北京时 `'YYYY-MM-dd HH:mm'`。诊断打印用；带时刻是为了区分同一天的影像属于事件前还是事件后 |
| `dropFill(im)` | 掩掉 Sentinel-1 GRD 的切片填充值：`im.updateMask(im.gt(S1_FILL_DB))`。不做这一步，切片边界会出现 −30000 dB 级别的假变化 |
| `eventWindows(ev)` | 推导某事件的前窗、S1 后窗、S2 后窗，返回 `ee.Date` 对象 + 字符串 + 天数 |

`eventWindows` 的返回字段：

| 字段 | 含义 |
|---|---|
| `preStart` / `preEnd` | 前窗（`ee.Date`） |
| `s1PostStart` / `s1PostEnd` | S1 后窗（`ee.Date`） |
| `s2PostStart` / `s2PostEnd` | S2 后窗（`ee.Date`） |
| `preStartStr` / `preEndStr` / `s1PostStartStr` / `s1PostEndStr` / `s2PostStartStr` / `s2PostEndStr` | 对应窗口的 `'YYYY-MM-DD'` 字符串，进汇总列与打印 |
| `preDays` / `s1PostDays` / `s2PostDays` | 各窗口的天数（四舍五入） |

优先级：事件表里的 `preStart`/`preEnd` 覆盖前窗，`postStart`/`postEnd` 只覆盖 S1 后窗，`s2PostStart`/`s2PostEnd` 只覆盖 S2 后窗。四组互不影响。

---

## 8. 单事件主流程 `buildEvent(ev)`（代码第 4 节）

`buildEvent` 是脚本的主体，内部按 4.1–4.16 分节。它大量使用闭包变量，`roi` / `geom` / `w` 是整节的公共上下文；`getS1Collection`、`maskS2`、`s2ValidBand`、`getS2Collection`、`debiasOne`、`nFloodAt` 都是定义在它内部的局部函数。

### 8.1 Sentinel-1 集合

`getS1Collection(start, end)`：按研究区、时间、`instrumentMode = 'IW'`、同时含 VV 与 VH 双极化过滤，只保留 `['VV', 'VH']` 两波段。

- `s1preCol`：前窗 S1 集合（事件前基线）。
- `s1postCol`：S1 后窗集合；窗口仍是 18 天，不受 S2 缩窗影响。

### 8.2 Sentinel-2 集合与选源

| 函数 | 作用 |
|---|---|
| `maskS2(image, useScl)` | 按 `S2_CLOUD_MASK` 口径做云掩膜：QA60 的 bit10/bit11 为 0；`useScl` 为真时再叠加 SCL 排除项（见 4.10） |
| `s2ValidBand(im)` | 逐景生成 0/1 的 `S2_Valid` 指示带 = 云掩膜后 `B3` 是否仍有观测。主流程与尾段诊断共用，避免两处口径漂移 |
| `getS2Collection(id, useScl)` | 按研究区、**S2 后窗**、`CLOUDY_PIXEL_PERCENTAGE ≤ S2_MAX_CLOUD` 过滤，再逐景做云掩膜 |

两个集合：`s2srCol`（L2A，`useScl` 由 `S2_CLOUD_MASK` 决定）、`s2l1cCol`（L1C，永远只用 QA60）。

选源逻辑（字段 `s2Source` 记录最终选择）：

1. 事件写了 `s2Source = 'L1C'` → 强制用 L1C。
2. 事件写了 `s2Source = 'L2A'` → 强制用 L2A。
3. 否则 L2A 景数 > 0 → 用 L2A；L2A 为 0 且 L1C > 0 → 回退 L1C；都为 0 → `s2Source = 'NONE'`。

强制指定的源若在本窗口 0 景，会打一条警告——否则后面只会得到空集合、静默失败（这种问题极难从结果反推）。

`S2_SR_HARMONIZED(L2A)` 与 `S2_HARMONIZED(L1C/TOA)` 是两套辐射口径，切换会改变 MNDWI 的绝对水平。

### 8.3 数据可用性检查

一次 `ee.Dictionary(...).getInfo()` 取回 `avail`，字段：

| 字段 | 含义 |
|---|---|
| `s1_pre_count` / `s1_post_count` | 前窗 / 后窗 S1 景数 |
| `s1_pre_dates` / `s1_post_dates` | 两个窗口的影像时间（北京时，带时刻） |
| `s1_post_after_count` / `s1_post_after_dates` | 后窗里真正**晚于事件结束**的景数及其时间 |
| `s2_sr_count` / `s2_l1c_count` | L2A / L1C 景数 |
| `s2_sr_dates` / `s2_l1c_dates` | 两种源的影像时间 |

随后打三组警告与一条跳过逻辑：

1. **S2 全空**（两种源都是 0 景）：警告「没有光学证据 → High Flood 必为 0，SAR 候选全落进 Medium Flood」，并建议手工指定 `s2PostStart`/`s2PostEnd`。
2. **后时相审计**（`s1_post_after_count === 0` 但 `s1_post_count > 0`）：警告「后窗口的景全部早于/等于事件结束 → 后时相不代表洪水状态，伪标签不可靠」。
3. **跳过**（`s1_pre_count === 0 || s1_post_count === 0`）：直接返回 `{name, skipped: true, summary: summaryBase(...), samples: 空 FeatureCollection}`，不再往下跑。

### 8.4 SAR 时相合成与变化特征

```js
s1_pre   = s1preCol.map(dropFill).median().clip(roi)      // 前时相中值合成
t0       = s1postCol 最早一景的时间
post8    = s1postCol.filterDate(t0, t0 + 8 天).map(dropFill)
s1_post  = post8.median().clip(roi)                        // 后时相原始中值合成
```

为什么后时相是「最早一景后 8 天」而不是整个 18 天：S1 受两条轨道（orbit 40 / 113）的重访限制，8 天跨度能跨过两条轨道，掩膜取并集才盖满研究区；同时避免把「已经退水」的后期影像平均进来。

前时相也过滤填充值——前窗两条轨道各若干景，某些像元可能只有一条轨道有数据，不过滤会让 `median` 被填充值污染。

**去偏**：`debiasOne(im)` 对后时相每一景单独求「它相对前窗基线的中位偏移」，逐波段扣除，并把三样东西写进影像属性：`vv_off_db`、`vh_off_db`（该景自己的偏移）、`t_bj`（北京时）、`orbit`（相对轨道号）。

注意一个坑：影像的算术运算（`subtract`）会**丢掉原有全部属性**，连 `system:time_start` 也丢，所以诊断表要用的时间和轨道必须在这一步显式 `set` 成自定义属性。

合成与校正的产物：

| 变量 | 含义 |
|---|---|
| `vv_post` / `vh_post` | 后时相**原始**中值（未去偏），特征表里的 `VV` / `VH` 用它，保持物理可解释 |
| `postCorrCol` | `post8.map(debiasOne)`，逐景去偏后的集合 |
| `postCorr` | 逐景去偏后再取中值 |
| `vv_post_c` / `vh_post_c` | `DEBIAS_MODE === 'perImage'` 时取 `postCorr`，否则退回原始 `vv_post`/`vh_post` |
| `s1Valid` | 前后时相**同时**有效的像元掩膜（`vv_pre`、`vh_pre`、`vv_post`、`vh_post` 全部有值）。避免把「无 SAR 数据」当成稳定区或非洪涝 |
| `vv_diff` / `vh_diff` | 后（去偏）− 前；`DEBIAS_MODE !== 'none'` 时再扣一次场景级残差 |

`vv_diff`/`vh_diff` 的三步取值：

1. 用 `vv_post_c − vv_pre` 得到初始差值；
2. 在 `s1Valid` 内取中位数 `vvOff`/`vhOff`（场景级残差，`'perImage'` 下实测约 +0.25 dB 量级）；
3. 扣掉残差，使全域中位差回到 0。

汇总列 `vv_offset_db`/`vh_offset_db` 记录的是**被扣掉的残差量**，便于跨事件比较。

`vv_ratio`：dB 先转线性功率再相除（`pow(10, b/10)` 相除），用**未去偏**的 `vv_post`/`vv_pre`。

**SAR 洪水判定** `sarFlood`，六个条件同时成立：

```js
vv_diff < VV_THRESHOLD (−4.0)
vh_diff < VH_THRESHOLD (−3.5)
vv_pre  > VV_PRE_NONWATER_TH (−15)     // 事件前非水
vh_pre  > VH_PRE_NONWATER_TH (−23)     // 事件前非水
vv_post_c < VV_POST_WATER_TH (−16)     // 事件后为水
vh_post_c < VH_POST_WATER_TH (−22)     // 事件后为水
```

`sarFlood01 = sarFlood.unmask(0).and(s1Valid)`——只有前后都有观测的像元才可能被判为洪水。

### 8.5 光学证据

`s2IdxCol`：对 S2 集合逐景算指数，每景输出 `[NDVI, MNDWI, S2_Valid]`（NDVI = B8/B4，MNDWI = B3/B11）。

`s2Idx`：按 `S2_INDEX_STAT` 在时间维取 `max`（或 `median`），再 `clip(roi)`。

`s2Valid`：**始终取 max**，即「窗口内至少一次有效观测」，与指数用哪个统计量无关。这一条是刻意的：早期写法让 0/1 指示带跟着 `median` 一起折叠，「至少 1 景有效」被悄悄变成「超过一半的景有效」，同一批影像的 S2 有效覆盖会凭空下降（实测某事件从 86.5% 掉到 34.5%），覆盖率一掉 SAR 洪水候选就大批落入 Medium Flood、面积虚涨，导致口径与覆盖两个变量同时变化、无法归因。

两个光学掩膜：

| 变量 | 定义 |
|---|---|
| `opticalFlood` | `MNDWI > MNDWI_THRESHOLD` 且 `s2Valid` |
| `opticalNonWater` | `MNDWI < 0` 且 `s2Valid` |

### 8.6 S2 后窗「越界尾段」诊断

只对「本场 S2 后窗伸进后面某场暴雨」的事件生效（`S2_TAIL_DIAG` 打开且 `s2WindowOverlapHits(ev)` 非空）。当前 8 场里 **1 场命中**（`Wuhan_2024_0621`，重叠 12.2 天，见 5.3）。

问题：如果本场 S2 后窗伸进下一场暴雨，逐景 `max` 会把下一场的水并进本场标签（同一批像元被两个事件重复打标）。但若尾段恰好是窗口里唯一的晴空观测，截掉就会重演「截完就 NO_OPTICAL」。

判据不用 `s2_count`（那只是集合大小），而用「整窗有效像元里有多少只在尾段有效」：

| 派生量 | 含义 |
|---|---|
| `n_window` | 整窗 S2 有效像元并集 |
| `n_head` | 截到后一场起点之前的有效像元并集 |
| `n_tail` | 尾段的有效像元并集 |
| `n_tail_excl` | **只在尾段有效**（截掉就丢） |
| `n_head_excl` | 只在截断段有效 |

`tailExclShare = n_tail_excl / n_window`，参考阈值 5%：

- 很小（≤ 5%）→ 尾段没带来新的晴空观测，可以安全截到后一场起点之前。
- 明显偏大 → 不要截；要么保持现状，要么把两场合并为一场。

`tailHits[0]` 取第一个命中项，依赖 `EVENTS` 按时间升序排列。

### 8.7 DEM / 坡度 / 永久水体

| 变量 | 含义 |
|---|---|
| `dem` | SRTM 30 m DEM，`clip(roi)` |
| `slope` | `ee.Terrain.slope(dem)` |
| `lowSlope` | `slope < SLOPE_LIMIT(5°)` |
| `jrc` | JRC GlobalSurfaceWater 的 `occurrence` 波段（历史水体出现频率，%） |
| `permanentWater` | `occurrence > PERMANENT_WATER_TH(90)` |
| `nonPermanentWater` | `permanentWater` 取反，即「非永久水体」 |

### 8.8 High / Medium Flood

| 变量 | 构成条件 |
|---|---|
| `highConfidenceFlood` | SAR 洪水候选 ∧ `opticalFlood` ∧ `nonPermanentWater` ∧ `lowSlope` —— **SAR + 光学双确认** |
| `mediumConfidenceFlood` | SAR 洪水候选 ∧ **`s2Valid` 为假** ∧ `nonPermanentWater` ∧ `lowSlope` —— 有 SAR 信号但该像元无光学观测，只能单源推断 |

`highFlood01` / `mediumFlood01` 是两者的 0/1 版本。

### 8.9 SAR 稳定区

在 `s1Valid` 内分别求 `vv_diff`、`vh_diff` 的中位数 `vvMedian` / `vhMedian`，然后：

```js
vvStable = |vv_diff − vvMedian| < STABLE_TOLERANCE(1.5 dB)
vhStable = |vh_diff − vhMedian| < STABLE_TOLERANCE
sarStable01 = vvStable ∧ vhStable ∧ s1Valid
```

含义：相对全域中位差「几乎没有变化」的像元，用作负样本的 SAR 证据。

### 8.10 High / Medium Non-Flood

| 变量 | 构成条件 |
|---|---|
| `highConfidenceNonFlood` | `sarStable01` ∧ `s2Valid` ∧ `opticalNonWater` ∧ `nonPermanentWater` ∧ 非 SAR 洪水 ∧ 非 High Flood ∧ 非 Medium Flood |
| `mediumConfidenceNonFlood` | `sarStable01` ∧ **`s2Valid` 为假** ∧ `nonPermanentWater` ∧ 三类洪水全部取反 |

`NONFLOOD_REQUIRE_LOWSLOPE` 为真时，两者再各自 `∧ lowSlope`（保证正负样本物理条件对称）。

**冲突保护**（三级）：先算 `anyFlood01 = highFlood01 ∨ mediumFlood01`，再

```js
highNonFlood01   = highConfidenceNonFlood   ∧ ¬anyFlood01
mediumNonFlood01 = mediumConfidenceNonFlood ∧ ¬anyFlood01 ∧ ¬highNonFlood01
```

即一个像元若同时进入正负类，**优先保留洪水证据**，且 High 优先于 Medium。

### 8.11 最终 `label` 与置信度

```js
floodUsed    = USE_MEDIUM_AS_FLOOD    ? anyFlood01 : highFlood01
nonFloodUsed = (USE_MEDIUM_NONFLOOD ? (highNonFlood01 ∨ mediumNonFlood01) : highNonFlood01)
               ∧ ¬floodUsed
knownArea    = floodUsed ∨ nonFloodUsed
label        = 0，在 floodUsed 处置 1，并用 knownArea 做掩膜
```

`label` 保留掩膜是关键：Unknown 区域被掩掉，不会进入抽样。

置信度两列（都是 0/1/2 分带，0 = 不属于该类）：

| 变量 | `conf_flood` | `conf_nonflood` |
|---|---|---|
| 2 | High Flood | High Non-Flood |
| 1 | Medium Flood | Medium Non-Flood |
| 0 | 非洪涝 | 非非洪涝 |

### 8.12 特征栈

`featureStack` 按固定顺序拼 10 个波段，波段名与顺序与早期版本完全一致（下游脚本无需改）：

```js
FEATURE_NAMES = ['VV', 'VH', 'VV_diff', 'VH_diff', 'VV_ratio',
                 'NDVI', 'MNDWI', 'DEM', 'slope', 'S2_Valid']
```

两个容易误解的点：

- `VV` / `VH` 是**后时相原始**后向散射（未去偏），`VV_diff` / `VH_diff` 是**去偏后**的差值。同一行样本里这两组不是同一次算术的直接结果。
- 所有波段都 `.unmask(0)`，缺测会被写成 0，用 `S2_Valid = 0` 区分「无观测」与「观测为 0」。

`sampleImage = featureStack + label + conf_flood + conf_nonflood`，供分层抽样使用。

### 8.13 每事件像元统计

`countImage` 把 8 个计数波段拼在一起，**一次** `reduceRegion(sum)` 全部取回（早期版本对 High/Medium/Non-Flood 各做一次，共 3 次请求）：

| 波段 | 对应汇总列 |
|---|---|
| `n_flood` | `n_flood_px` |
| `n_nonflood` | `n_nonflood_px` |
| `n_high_flood` | `n_high_flood_px` |
| `n_medium_flood` | `n_medium_flood_px` |
| `n_high_nonflood` | `n_high_nonflood_px` |
| `n_medium_nonflood` | `n_medium_nonflood_px` |
| `n_s2valid` | `s2_valid_px` |
| `n_valid` | `n_valid_px`（SAR 有效像元，作 S2 覆盖率的分母） |

口径：这里的 `sum` 是「**面积加权像元数**」——部分覆盖的 100 m 像元按覆盖比例计入。它**不等于** `count`：后者数的是「至少含一个目标像元的网格数」，会明显偏大（一个只覆盖 20% 的网格也算 1）。所以阈值敏感性 `nFloodAt` 里也必须用 `sum`。

### 8.14 分层抽样

```js
nFloodC    = min(POINTS_PER_CLASS, counts.n_flood)
nNonFloodC = min(POINTS_PER_CLASS, counts.n_nonflood)
sampleImage.stratifiedSample({
  numPoints: nFloodC + nNonFloodC, classBand: 'label', region: roi,
  scale: SAMPLE_POINT_SCALE(30), classValues: [0, 1],
  classPoints: [nNonFloodC, nFloodC], geometries: true,
  seed: SAMPLE_SEED, tileScale: 4
})
```

- 按各事件实际像元数动态取 `min`，某类像元不足时不会「硬抽」出超过实际的点数。
- 任一类为 0 → 不打抽样，打警告，`sample_count` 为 0、`status` 变 `NO_SAMPLE`。
- `geometries: true`，样本点带坐标，便于回到判读台核对。

抽完给每条样本 `set` 事件标识：`event_id`、`year`、`storm_start_bj`、`storm_end_bj`、`area`。没有这些字段，多事件混在一张表里就分不清来源。

### 8.15 汇总行

以 `summaryBase(ev, w, avail, s2Source)` 打底，再逐项填数值。`summaryBase` 负责「事件级」字段（事件号、年份、时段、六个窗口字符串与天数、`s2_index_stat`、影响区、雨量、景数、`s2_source`、`s2_count = L2A + L1C`），其余统计字段先置 `null`，`status` 默认 `'SKIPPED_NO_S1'`（只有真正跳过的事件会保留这个值）。

`buildEvent` 里补充的派生量：

| 变量/列 | 计算方式 | 用途 |
|---|---|---|
| `s1_valid_cover` | `s1Valid` 的**均值**（scale = 200 m） | 有效区占比，跨事件可比 |
| `debias_mode` | 记录 `DEBIAS_MODE` | 追溯 |
| `vv_offset_db` / `vh_offset_db` | 被扣掉的场景级残差 | 追溯 |
| `offset_spread_db` | 各景 `vv_off_db` 的 `max − min` | > 0.5 dB 说明两条轨道/日期背景差得多，该事件必须用 `perImage` |
| `n_flood_at_m35` / `n_flood_at_m45` | `nFloodAt(-3.5)` / `nFloodAt(-4.5)` | VV 阈值敏感性两档 |
| `flood_sens_ratio` | `n_flood_at_m35 / n_flood_at_m45` | > 1，越接近 1 越稳；论文稳健性表直接引用 |
| `flood_area_km2` | `floodUsed × pixelArea / 1e6` 求和 | 物理面积，可与 `n_flood_px × 0.01` 互为校验 |
| `valid_area_km2` | `s1Valid × pixelArea / 1e6` 求和 | 占比的分母 |
| `sample_count` | `samples.size()` | 实际抽到的样本数 |
| `status` | 有样本 `'OK'`，否则 `'NO_SAMPLE'` | 与旧表口径一致 |

`nFloodAt(thr)`：把 VV 阈值换成 `thr`、其余标签条件保持一致，求洪涝像元数。它内部先构造 `sensCommon` = `s1Valid ∧ lowSlope ∧ nonPermanentWater ∧ (opticalFlood ∨ ¬s2Valid)`，即「除 SAR 阈值以外的其余标签条件（不区分 High/Medium）」，再统计 `vv_diff < thr ∧ vh_diff < VH_THRESHOLD` 的像元。

### 8.16 S2 光学覆盖质控

两个量都在 JS 侧算（`counts` 已取回，不额外增加阻塞请求）：

```js
s2_cover_valid_frac = n_s2valid / n_valid        // S2 有效像元 / SAR 有效像元（>1 表示 S2 覆盖超出 SAR 有效区）
high_flood_share    = n_high_flood / n_flood     // 正样本的「光学背书纯度」
```

标记规则（写进 `s2_qc_flag`）：

| 标记 | 条件 |
|---|---|
| `NO_OPTICAL` | `n_flood > 0` 且（覆盖率 < 5% 或 High 占比 = 0）——标签退化成纯 SAR 推断 |
| `LOW_S2_COVER` | 覆盖率 < 50%，或 High 占比 < 30%——光学证据明显不足 |
| `OK` | 其余 |

`status` 列**保持旧语义不变**（`OK` / `NO_SAMPLE` / `SKIPPED_NO_S1`），质控结果单独放 `s2_qc_flag`，这样新旧汇总表在 `status` 上仍可直接对照。命中时打一条警告，提示核实 S2 源/窗口后重跑，或单独剔除该事件。

### 8.17 诊断输出（`DIAG = true` 时）

四块输出，全部只为复核单个事件：

1. **逐景偏移一览**：`t_bj` / `orbit` / `off_db` 三列，看有无偏移离群的景、两条轨道差多少。
2. **5 档 VV 阈值敏感性**：`-3.0 / -3.5 / -4.0 / -4.5 / -5.0` 下的洪涝像元数。
3. **参考期基线检验**：按轨道取前窗最早一景与最晚一景的 VV 中位差，论证「背景漂移真实存在」。
4. **三张目视图层**：`洪涝-不去偏`（黄）、`洪涝-去偏`（红）、`去偏新增`（品红）。三层是包含关系，一次只开一层看；新增像元只有几百个 100 m 像元，需 zoom 到 12 级以上才看得清。

### 8.18 `buildEvent` 返回值

正常返回：

| 字段 | 内容 |
|---|---|
| `name` | 事件名 |
| `skipped` | `false` |
| `summary` | 汇总行对象 |
| `samples` | 该事件的样本 `FeatureCollection` |
| `featureStack` | 特征栈影像 |
| `label` | 最终标签影像 |
| `highConfidenceFlood` / `mediumConfidenceFlood` / `highConfidenceNonFlood` / `mediumConfidenceNonFlood` | 四个二值类影像 |
| `sarFlood` / `sarStable` | SAR 洪水候选 / SAR 稳定区 |
| `mndwi` / `s2Valid` | 光学指数 / 有效覆盖 |
| `s1_pre` / `s1_post` | 前后时相合成影像（目视用） |

跳过时只返回 `{name, skipped: true, summary, samples: 空集合}`——后续代码必须先判 `skipped`，不能直接取 `featureStack`。

---

## 9. 越界自检（代码第 5 节）

两个函数，脚本**加载即执行**一次，不连 GEE：

| 函数 | 作用 |
|---|---|
| `s2WindowOverlapHits(ev)` | 返回本场 S2 后窗与其它暴雨事件的重叠清单：`[]` 或 `[{name, startMs, startStr, overlapDays, s2StartMs, s2EndMs}]` |
| `reportS2WindowOverlaps()` | 对全部暴雨事件两两比一遍，打印报警；0 命中时打印「未发现相邻暴雨窗口重叠」 |

判定条件：另一场暴雨的**起点**落在本场「事件结束 ~ S2 后窗终点」这个**开区间**内（`bStart > aEnd && bStart < aS2End`）。对照事件不参与。

为什么必须有这一步：相邻暴雨的 S2 后窗重叠时，逐景 `max` 会把后一场的水并进前一场的标签——同一批像元被两个事件重复打标，既有标签混淆，若两场分处训练/验证两侧还有训练集泄漏。这类约束靠人记必然漏，所以做成启动自检。

处置方式只有两条：给前一场指定 `s2PostEnd`（截到后一场起点之前），或把两场合并为一场。

---

## 10. 逐事件执行与合并（代码第 6 节）

| 变量 | 作用 |
|---|---|
| `EVENTS_TO_RUN` | 实际要跑的事件列表。`RUN_EVENT_NAMES === null` 时 = `EVENTS` 中全部非 `isControl` 事件；否则 = `EVENTS` 中名字命中的那些（此时对照事件也能跑） |
| `results` | `EVENTS_TO_RUN.map(buildEvent)` 的返回值数组 |
| `allSamples` | 把 `results` 中未跳过事件的 `samples` 逐个 `merge` 成的一份集合 |
| `summaryFC` | 每个 result 的 `summary` 转成一个 `Feature`，组成汇总表；**跳过的事件也在内**（带 `SKIPPED_NO_S1`） |

`buildEvent` 内部所有 `.getInfo()` 在 `map` 时同步执行，因此 Console 的打印顺序就是事件在 `EVENTS` 中的顺序。

最后打印四项收尾信息：完成事件数、其中有样本的事件数、合并样本总数、按 `event_id` 与 `label` 的样本直方图，以及整张汇总表。

---

## 11. 显示（代码第 7 节）

只显示一场，避免 7×9 个图层堆满 Map：

1. 找 `r.name === VIEW_EVENT_NAME` 且未跳过的那一场；
2. 找不到则退化为「第一个未跳过的事件」；
3. 都没有则打印警告。

加 9 个图层：High Flood（蓝）、Medium Flood（橙）、High Non-Flood（绿）、Medium Non-Flood（深绿）、Final Label（白→蓝）、S1 Pre VV、S1 Post VV、MNDWI、Samples。

---

## 12. 导出（代码第 8 节）

三类 Export，全部 `Export.table.toDrive`，`fileFormat: 'CSV'`，**建任务后要在 Tasks 面板点 RUN 才真正执行**：

| 开关 | `description` | 内容 | `selectors` |
|---|---|---|---|
| `EXPORT_ALL` | `Wuhan_2016_2025_Flood_PseudoLabel_All_A7` | 全部事件的合并样本 | `SAMPLE_SELECTORS` |
| `EXPORT_SUMMARY` | `Wuhan_2016_2025_Flood_Event_Summary_A7` | 每事件一行汇总 | `SUMMARY_SELECTORS` |
| `EXPORT_PER_EVENT` | `Flood_<name>` | 单事件样本；跳过事件或 `sample_count === 0` 的事件不导出 | `SAMPLE_SELECTORS` |

`_A7` 后缀用于区分「本版 8 场」与更早 18 场时代的同名导出，避免旧结果被覆盖（后缀文字本身沿用先前的命名，未随事件数变化）。

**注意一处不一致**：合并样本与汇总表加了 `_A7`，但每事件样本仍沿用 `Flood_<name>`、没有后缀，而 `Wuhan_2024_0621`、`Wuhan_2024_0628`、`Wuhan_2020_0628` 等 `name` 与旧版完全相同——同名事件再导一次会覆盖 Google Drive 里的旧单场 CSV。需要保留旧单场结果时，应在跑之前先重命名或另建目录。

---

## 13. 输出表字段

### 13.1 样本表 `SAMPLE_SELECTORS`

| 列 | 含义 |
|---|---|
| `event_id` / `year` | 事件编号 / 年份 |
| `storm_start_bj` / `storm_end_bj` | 暴雨时段起止（北京时） |
| `area` | 主要影响区域 |
| `label` | 1 = 洪涝正样本，0 = 非洪涝负样本（Unknown 已被掩掉，不会出现） |
| `conf_flood` | 2 = High Flood，1 = Medium Flood，0 = 非洪涝 |
| `conf_nonflood` | 2 = High Non-Flood，1 = Medium Non-Flood，0 = 非非洪涝 |
| `VV` / `VH` | 后时相原始后向散射（dB，未去偏） |
| `VV_diff` / `VH_diff` | 后（去偏）− 前 的差值（dB） |
| `VV_ratio` | 线性功率比（未去偏） |
| `NDVI` / `MNDWI` | 窗口内的逐景统计量（当前为 max） |
| `DEM` / `slope` | 高程（m）/ 坡度（度） |
| `S2_Valid` | 1 = 该像元在窗口内至少有一次有效光学观测，0 = 无 |

### 13.2 汇总表 `SUMMARY_SELECTORS`

| 列 | 含义 |
|---|---|
| `event_id` / `year` | 事件编号 / 年份 |
| `storm_start_bj` / `storm_end_bj` | 暴雨时段起止（北京时） |
| `pre_window_utc` | 前窗 `'起 ~ 止'`（UTC） |
| `post_window_utc` | **S1** 后窗（沿用旧列名，含义已收敛为 S1） |
| `pre_days` / `post_days` | 前窗天数 / **S1** 后窗天数 |
| `s2_post_window_utc` | S2 后窗 |
| `s2_post_days` | S2 后窗天数 |
| `s2_index_stat` | 本次的光学合成口径（`max` / `median`），跨版本追溯用 |
| `area` / `rain_ref_mm` / `rainfall` | 影响区 / 代表性雨量 / 雨量原文 |
| `s1_pre_count` / `s1_post_count` | 前窗 / S1 后窗的 S1 景数 |
| `s2_source` | S2 数据源（`S2_SR_HARMONIZED(L2A)` / `S2_HARMONIZED(L1C/TOA)` / `NONE`） |
| `s2_count` | `s2_sr_count + s2_l1c_count` |
| `n_flood_px` / `n_nonflood_px` | 洪涝 / 非洪涝像元数（面积加权 sum） |
| `n_high_flood_px` / `n_medium_flood_px` | 两类正样本像元数 |
| `n_high_nonflood_px` / `n_medium_nonflood_px` | 两类负样本像元数 |
| `s2_valid_px` | S2 有效像元数 |
| `s1_valid_cover` | SAR 有效区占比（`s1Valid` 均值，scale 200 m） |
| `vv_offset_db` / `vh_offset_db` | 被扣掉的场景级残差（dB） |
| `debias_mode` | `DEBIAS_MODE` 的取值 |
| `offset_spread_db` | 各景偏移的 `max − min`（dB） |
| `n_flood_at_m35` / `n_flood_at_m45` | VV 阈值 −3.5 / −4.5 dB 下的洪涝像元数 |
| `flood_sens_ratio` | `n_flood_at_m35 / n_flood_at_m45` |
| `flood_area_km2` / `valid_area_km2` | 洪涝物理面积 / SAR 有效区面积（km²） |
| `n_valid_px` | SAR 有效像元数（S2 覆盖率的分母） |
| `s2_cover_valid_frac` | `s2_valid_px / n_valid_px` |
| `high_flood_share` | `n_high_flood_px / n_flood_px` |
| `s2_qc_flag` | `OK` / `LOW_S2_COVER` / `NO_OPTICAL` |
| `sample_count` | 实际抽样数 |
| `status` | `OK` / `NO_SAMPLE` / `SKIPPED_NO_S1` |

---

## 14. 与 `pseudo_labels1.js` 的当前差异

| 项 | `pseudo_labels1.js` | `pseudo_labels2.js`（本版） |
|---|---|---|
| 事件数 | 18 场暴雨 + 2 对照 | **8 场暴雨** + 2 对照 |
| 事件选取 | 源表 19 个暴雨时段（2024 两场合并后 18） | 只保留 A 档 5 场 + A′ 档 2 场 + B 档 1 场（`2024_0621`，SAR 单源） |
| 2024 年两场 | 合并为一场 `Wuhan_2024_0621_0628` | 拆为 `Wuhan_2024_0621` 与 `Wuhan_2024_0628` 两场独立事件 |
| 导出名 | `..._All` / `..._Event_Summary` | `..._All_A7` / `..._Event_Summary_A7` |

算法、参数、阈值、窗口口径、输出列、诊断逻辑两者完全一致，**只有事件表与导出名不同**。因此本版结果不能与 18 场时代的 `Summary9`–`Summary13` 直接拼接或比较事件级总量。

---

## 15. 使用与注意事项

**运行前**

1. 确认 GEE 里有 `projects/studied-glow-475306-v5/assets/wuhan` 的访问权。
2. `RUN_EVENT_NAMES` 保持 `null`（跑 8 场全量）；只想复核某场时临时换成数组，**改完记得改回来**。
3. 确认 `DIAG = false`（打开会显著变慢，且往 Map 叠图层）。
4. 若需要保留旧的单场样本 CSV，注意 `Flood_<name>` 同名覆盖问题（第 12 节）。

**运行中**

- 脚本加载即执行，Console 会先打印越界自检结果，再逐事件打印窗口、可用性、S2 源与云掩膜口径。
- 出现以下打印时该事件结果需要复核，不建议直接进训练集：
  - `⚠ ... S2 后窗口 ... 内没有可用影像`
  - `⚠ ... 后窗口内有 N 景 S1，但全部早于/等于事件结束`
  - `⚠ ... S2 光学证据不足（s2_qc_flag = NO_OPTICAL / LOW_S2_COVER）`
  - `⚠ ... 事件表强制指定的 S2 源 ... 在本窗口内 0 景`

**运行后**

1. Tasks 面板逐个点 RUN（导出不会自动执行）。
2. 先看汇总表的 `status` / `s2_qc_flag` / `s1_post_count` / `s2_count` 四列，筛掉不可用的事件。
3. 用 `n_flood_px × 0.01` 与 `flood_area_km2` 交叉核对面积口径（两者应接近）。
4. `offset_spread_db > 0.5` 的事件，说明该场景必须用 `perImage` 去偏，不能退回 `global`。

**改参数时的连带影响**

| 改动 | 影响 |
|---|---|
| `S2_POST_PAD_DAYS` | 标签语义从「N 天峰值并集」改变，全部面积数字随之变化，不能跨窗口比较 |
| `S2_INDEX_STAT` | 特征里 `NDVI` / `MNDWI` 的含义从「最大值」变「中值」，样本不能跨口径混用 |
| `S2_CLOUD_MASK` | 改变 S2 有效覆盖与 High/Medium 的比例，需整批重跑再比较 |
| 四个 S1 阈值 | 改变正样本的物理定义，必须重新标定并重跑全部事件 |
| `SAMPLE_POINT_SCALE` | 只影响抽样取值尺度，统计量与面积不变；但判读结果必须与它同尺度才能回填 |
| 事件表增删或改时间 | 必须重跑 5 越界自检，确认无新增重叠；顺序须保持时间升序 |

---

## 16. 已知局限

1. **8 场事件是按影像可用性筛出来的，不是按灾情严重程度筛的**。被剔除的 11 场里包含多场实际致灾事件，只是 5 天窗内 S1/S2 影像不足以支撑验证。结论不能表述为「武汉 2016–2025 只有 8 场洪涝」。
2. **`2024_0621` 与 `2024_0628` 的 S2 后窗重叠 12.2 天**（见 5.3），两场不得分处训练集/验证集两侧，`flood_area_km2` 也不得相加。
3. **S2 去云严格度在同批结果内可能不统一**：L2A 场用 `QA60 ∧ SCL`，L1C 场只能用 `QA60`。跨场比较 `s2_cover_valid_frac` / `high_flood_share` 时须查明该场走的是哪种源；`Wuhan_2024_0621` 窗内 L2A 为 0 景、只有 L1C，实际走的是 `QA60`。
4. **`rain_ref_mm` 只作参考**；雨量文本与 `rain_ref_mm` 都不参与标签计算。
5. **本脚本未在 GEE 实跑验证**（本轮只做了静态检查与语法检查），8 场全量的实际景数、覆盖、面积均未产出。
6. **GEE 侧同步请求较多**：每个事件至少十余次 `getInfo`，8 场全量可能触发平台超时或限流；遇到时改用 `RUN_EVENT_NAMES` 分批跑。
