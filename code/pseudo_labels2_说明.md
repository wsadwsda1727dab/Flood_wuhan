# 武汉洪涝伪标签脚本 `pseudo_labels2.js` 结构说明

> 本文档描述 `code/pseudo_labels2.js` **当前**的结构与行为；本脚本自身的改动记录集中在第 17 节（编号接续 `code/temp_version_notes.md`），`pseudo_labels1.js` 的版本演进见 `code/temp_version_notes.md`。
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
| 事件 | 本版 **10 场暴雨事件**（A 档 9 + A′ 档 1）+ 2 场零暴雨对照事件（默认不跑），见第 5 节 |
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
| 6 | 4 与 5 之间 | **立即执行** `reportS2WindowOverlaps()`（纯 JS，不连 GEE） |
| 7 | 5 逐时段执行 | 按 `RUN_EVENT_NAMES` 过滤出 `EVENTS_TO_RUN`，逐个 `buildEvent` 求值；GEE 侧同步调用（`getInfo`）在此集中阻塞 |
| 8 | 6 显示 | 在 Map 面板上挂事件选择框，默认显示 `VIEW_EVENT_NAME`，可切换到其它时段 |
| 9 | 7 导出 | 建 3 类 Export 任务（不自动执行） |

关键点：`buildEvent` 内部多处调用 `.getInfo()`，这些都是**同步阻塞**请求。10 场全量开跑时，几乎全部耗时都花在这一步。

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
| `NDVI_VEG_FLOOD_TH` | 0.3 | 植被覆盖区淹没的 NDVI 阈值（MNDWI ≤ 0.2 且 NDVI ≥ 0.3）；只在 High Flood 的植被分支里用 |
| `SLOPE_LIMIT` | 5 | 低坡度阈值（度）；正负样本都限定在坡度 < 5° |
| `STABLE_TOLERANCE` | 1.5 | SAR 稳定区容差（dB）：差值减去全域中位差值后取绝对值，小于 1.5；仅用于诊断带 `sarStable01`，不参与标签判定 |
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
| `S1_POST_PAD_DAYS` | 5   | S1 后窗**搜索**跨度                       |
| `S2_POST_PAD_DAYS` | 7   | S2 后窗跨度（常规值，个别事件可用 `s2PostEnd` 改写） |

两个后窗参数取不同跨度（S1 5 天、S2 7 天），含义各自如下：

- **S1**：5 天只是「搜索范围」。重访周期 12 天，某个 5 天窗内能否有景由轨道相位决定；真正参与后时相合成的是 `post8`（后窗内最早一景之后 8 天），而这个 8 天跨度的数据源就是 5 天集合，所以实际跨度被窗口封顶。
- **S2**：7 天是实际参与合成的时间跨度。光学重访 5 天，只给 5 天常常一景都落不进来；7 天是「至少含两个过境相位」的下限。更长的窗口会让退水期的干燥地表进入峰值并集。窗口内观测仍少时由质控标记（`LOW_S2_COVER` / `NO_OPTICAL`）识别；「退水稀释」由 `S2_INDEX_STAT = 'max'` 解决。

口径提醒：标签语义因此是「**事件后 N 天内水体的峰值并集**」（S1 5 天、S2 7 天），不是某一景的水面。窗口一旦变动，全部面积数字都会跟着变，不能跨窗口直接比较；本脚本结果与 18 天窗口（`pseudo_labels1.js` 及本脚本的先前版本）也不可直接比较。S1 与 S2 的跨度不同，两者的覆盖数字也不能相互折算。

### 4.5 S2 光学合成口径

两个指数现在**分开合成**，`S2_INDEX_STAT`（现值 `'max'`）只控制 MNDWI：

| 指数 | 合成方式 | 为什么 |
|---|---|---|
| MNDWI | 逐景算指数 → 时间维取 `S2_INDEX_STAT`（`'max'`） | 水体指数取最大值等价于「窗口内最深的那次水面」，`MNDWI_THRESHOLD` 的物理含义清晰 |
| NDVI | 逐景算指数 → 时间维取 **中位**（恒为 `median`，不受 `S2_INDEX_STAT` 影响） | 植被淹没分支靠 `NDVI` 判「绿」，若同取 max，窗口内最绿的一景会把整窗 NDVI 抬高，`opticalFloodVeg` 更容易成立、High Flood 虚涨 |

| `S2_INDEX_STAT` 取值 | 做法（MNDWI）          | 特点                                            |
| ------------------ | ------------------ | --------------------------------------------- |
| `'max'`            | 逐景先算指数，再逐像元取时间维最大值 | 数学上必然 ≥ 中值口径，只会让水体判定更宽松；MNDWI 阈值含义清晰。**当前采用** |
| `'median'`         | 逐景算指数后取中值          | 更保守，留作敏感性对照                                   |

被否掉的两种写法（了解即可，代码里已不再使用）：先合成波段再算指数（`median`）、先取波段最大值再算指数（`max`）。前者得到的是「各波段中值拼出来的虚拟景」，不对应任何一天的真实观测；后者不单调，实测反而让水体判定变少。

副作用：换成逐景 max 后 MNDWI 整体上移，水体正类更容易成立、且 `MNDWI < 0.2` 一侧（植被分支与非洪涝非水项）随之收紧——这是口径带来的预期结果，不是 bug。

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
| `VV_POST_WATER_TH` | −15 | 事件后 VV < −15 dB 才视为「事件后为水」 |
| `VH_POST_WATER_TH` | −23 | 事件后 VH < −23 dB 才视为「事件后为水」 |

后四个是**四阈值约束**：只有「事件前非水 + 事件后为水 + 相对下降超阈值」三条同时成立，才判为 SAR 洪水候选。目的是排除「事件前本来就是水体、仅因风场/粗糙度变化使差值继续变负」的像元（江面、湖泊）。

这四个是参考初值，换研究区/季节/入射角时应重新用人工样本标定。

post 侧两条与 pre 侧同名常量同值（−15 / −23），且负类也按这两条绝对门槛判（两条路径交叉引用对侧常量，见 8.10）。因此正负两侧在 VV、VH 两条轴上**严格互补**：`pathPreWater` 要 `vv_pre < −15`，`sarFlood01` 要 `vv_pre > −15`；`pathPostNotWater` 要 `vv_post_c > −15`，`sarFlood01` 要 `vv_post_c < −15`。两侧一改一，互补关系就断，所以改门槛时必须成对改。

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
| `S2_TAIL_DIAG` | `true` | 「S2 后窗越界尾段」诊断，只对与后一场暴雨重叠的事件生效；S2 7 天窗下当前 **2 场**命中（`2020_0628`、`2024_0621`），命中才打印 |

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
| `preStart` / `preEnd` | 否 | 显式指定事件前基线窗口（北京时）；不写则按 4.4 规则推导。本版 10 场均未使用，全部走默认窗口 |
| `postStart` / `postEnd` | 否 | 显式指定 **S1** 后窗（北京时） |
| `s2PostStart` / `s2PostEnd` | 否 | 显式指定 **S2** 后窗（北京时），比默认 7 天更宽或更窄均可；本版 10 场均未使用 |
| `s2Source` | 否 | 强制 S2 数据源，`'L2A'` 或 `'L1C'`；不写则按「L2A 优先」自动选 |
| `isControl` | 否 | `true` 表示零暴雨对照事件，默认不跑、不参与越界自检 |

未显式指定的窗口按以下规则推导（见 `eventWindows`）：

```
preEnd   = 事件开始 − PRE_GAP_DAYS(5)
preStart = preEnd − PRE_WINDOW_DAYS(24)
S1 后窗  = 事件结束 ~ 事件结束 + S1_POST_PAD_DAYS(5)      ← 搜索窗口
S2 后窗  = 事件结束 ~ 事件结束 + S2_POST_PAD_DAYS(7)      ← 指数取逐景 max
```

### 5.2 本版 10 场暴雨事件

按时间升序（顺序有硬约束，见 5.5）：

| # | `name` | 时段（北京时） | 影响区 | `rainRefMM` | 窗口特例 |
|---|---|---|---|---|---|
| 1 | `Wuhan_2019_0620` | 2019-06-20 19:00 ~ 06-21 07:00 | 全市，蔡甸最大 | 208 | 无 |
| 2 | `Wuhan_2020_0628` | 2020-06-28 08:00 ~ 06-29 13:00 | 全市（洪山第二师范站最大） | 231.6 | S2 后窗（止于 07-06 13:00）伸进下一场约 1.3 天，见 5.3 |
| 3 | `Wuhan_2020_0705` | 2020-07-05 06:00 ~ 07-06 06:00 | 江夏（乌龙泉）最重，武昌、汉阳 | 435.4 | 无；前窗用默认 24 天 |
| 4 | `Wuhan_2021_0823` | 2021-08-23 08:00 ~ 08-24 08:00 | 蔡甸、东西湖、黄陂南部、新洲、中心城区 | 143.6 | 无 |
| 5 | `Wuhan_2023_0618` | 2023-06-18 18:00 ~ 06-19 06:00 | 江夏区 | 224 | 无；S2 仅 2 景，压 A 档下限 |
| 6 | `Wuhan_2023_0719` | 2023-07-19 12:00 ~ 07-20 07:00 | 武汉经开区（江汉大学站） | 162.3 | 无 |
| 7 | `Wuhan_2024_0621` | 2024-06-21 07:00 ~ 06-22 07:00 | 黄陂、东西湖、蔡甸、江夏、经开区 | 137.9 | A′ 档（S2 仅 1 景 L2A）；S2 后窗伸进下一场约 1.2 天，见 5.3 |
| 8 | `Wuhan_2024_0628` | 2024-06-28 03:00 ~ 06-28 12:00 | 东西湖（长青街站） | 147.8 | 无；前窗用默认 24 天 |
| 9 | `Wuhan_2025_0522` | 2025-05-22 00:00 ~ 05-22 16:00 | 洪山区（理工大学站） | 189 | 无 |
| 10 | `Wuhan_2025_0607` | 2025-06-07 00:00 ~ 06-09 00:00 | 北部（新洲等） | 185.1 | 无；前窗用默认 24 天 |

一处需要特别注意的取值：**`Wuhan_2025_0607` 的 185.1 mm 只影响文本与 `rain_ref_mm` 两列。** 窗口、影像、标签都由 `start`/`end` 决定，不受雨量文本影响。`Wuhan_2024_0621` 的 137.9 mm 同理（气象局另有 143.5 mm 口径）。

### 5.3 2024 年 6 月两场暴雨的取舍与窗口重叠

2024 年 6 月有两场相邻暴雨：06-21 07:00 ~ 06-22 07:00（汇编 #16）与 06-28 03:00 ~ 06-28 12:00（汇编 #17）。本版**两场都收**。

| 事件 | 5 天窗 S1 | 7 天窗 S2（L2A / L1C） | 档位 | 本版 |
|---|---|---|---|---|
| 2024-06-21（#16） | 2 景（06-22 18:27、18:28） | **1** 景（06-27 11:09）/ 2 景（06-25 11:19） | A′ 双源但 S2=1 | `Wuhan_2024_0621` |
| 2024-06-28（#17） | 2 景（06-29 18:19） | 5 景 / 6 景 | A 双源齐备 | `Wuhan_2024_0628` |

口径锚点从「事件后窗口起始日」改为「事件结束时刻」后，这两场的影像条件发生了变化：#16 在 7 天窗内出现了 1 景 L2A，从 B 档升为 A′ 档；#17 保持 A 档。

**窗口重叠（刻意的，不截断）**：

| 前一场 | S2 后窗 | 与后一场重叠 |
|---|---|---|
| `Wuhan_2020_0628` | 2020-06-29 13:00 ~ 07-06 13:00 | 伸进 `2020_0705`（起 07-05 06:00）**1.3 天** |
| `Wuhan_2024_0621` | 2024-06-22 07:00 ~ 06-29 07:00 | 伸进 `2024_0628`（起 06-28 03:00）**1.2 天** |

这两处不加 `s2PostEnd` 截断，理由是让每场都拿满 7 天窗口；`reportS2WindowOverlaps()` 会持续报出 2 处命中，属预期。由此产生的三条口径约束：

1. 这两对事件**不得分处训练集与验证集两侧**，否则同批像元会在两侧重复出现；
2. `flood_area_km2` 不得按场次相加，两场各自都含对方的退水/涨水像元；
3. 自检输出 2 处命中不是错误，不要为了让自检「干净」而临时改窗口。

另：`Wuhan_2024_0628` 的默认前窗是 2024-05-30 03:00 ~ 06-23 03:00，**末段包含 06-21~22 那场暴雨的退水期**（那场本身也在本表内，但前窗只覆盖其尾段）。这是本版统一使用默认前窗后接受的已知瑕疵：`s1_pre` 的整窗中值会被那场洪水拉偏，该场的淹水面积可能系统性偏低。若该场结果异常，优先怀疑此处，而不是再改前窗。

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
| `RUN_EVENT_NAMES` | `null` | `null` = 跑全部暴雨事件（本版 10 场，自动排除 `isControl`）；给数组 = 只跑点名的那些（数组里写对照事件才会跑对照） |
| `VIEW_EVENT_NAME` | `'Wuhan_2020_0705'` | 选择框的默认选中项：Map 一开始显示这一场，之后可用面板上的下拉框切换。**必须是字符串**；若不等于任何可用时段的 `name`，则退回第一个可用时段 |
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
- `s1postCol`：S1 后窗集合；窗口 5 天（S2 后窗 7 天），两者可各自显式覆盖。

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

为什么后时相是「最早一景后 8 天」而不是整个后窗：S1 受两条轨道（orbit 40 / 113）的重访限制，8 天跨度能跨过两条轨道，掩膜取并集才盖满研究区；同时避免把「已经退水」的后期影像平均进来。5 天搜索窗下，这个 8 天跨度被窗口封顶，实际取法是窗口内剩下的全部景。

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
vv_post_c < VV_POST_WATER_TH (−15)     // 事件后为水
vh_post_c < VH_POST_WATER_TH (−23)     // 事件后为水
```

`sarFlood01 = sarFlood.unmask(0).and(s1Valid)`——只有前后都有观测的像元才可能被判为洪水。

### 8.5 光学证据

`s2IdxCol`：对 S2 集合逐景算指数，每景输出 `[NDVI, MNDWI, S2_Valid]`（NDVI = B8/B4，MNDWI = B3/B11）。

两个指数**分开合成**：

| 变量 | 合成方式 |
|---|---|
| `s2Idx` → `mndwi` | 逐景算指数后按 `S2_INDEX_STAT`（`'max'`）取时间维统计量，`clip(roi)` |
| `ndvi` | 逐景算指数后取时间维 **`median`**，与 `S2_INDEX_STAT` 无关，`clip(roi)` |

两者解耦的原因：植被淹没分支靠 NDVI 判「绿」，若同取 max，窗口内最绿的一景会把整窗 NDVI 抬高，`opticalFloodVeg` 更容易成立、High Flood 虚涨。取中位相当于「这个窗口里典型的绿度」，与 MNDWI 取「最深的一次水面」各自服务不同判据。

`s2Valid`：**始终取 max**，即「窗口内至少一次有效观测」，与指数用哪个统计量无关。这一条是刻意的：早期写法让 0/1 指示带跟着 `median` 一起折叠，「至少 1 景有效」被悄悄变成「超过一半的景有效」，同一批影像的 S2 有效覆盖会凭空下降（实测某事件从 86.5% 掉到 34.5%），覆盖率一掉 SAR 洪水候选就大批落入 Medium Flood、面积虚涨，导致口径与覆盖两个变量同时变化、无法归因。

**空集合守卫（必须保留）**：整段光学合成由 `s2Any` 保护，判据跟着已经选定的 `s2Col` 走——被 `ev.s2Source` 强制指定 `L1C` 时只看 `avail.s2_l1c_count`，强制指定 `L2A` 时只看 `avail.s2_sr_count`，自动选择时两者取或。窗内一景 S2 都没有时 `s2IdxCol` 是空集合，`max()` / `median()` **不抛错而是返回一张零波段影像**，随后任何 `select` / `rename` / `unmask` / 归约都会因波段数不符报错（与 8.6 尾段诊断同一类 `Got 0 and 1`）。因此 `s2Idx`、`s2Valid`、`ndvi`、`mndwi` 四个变量在 `s2Any` 为假时统一退化成 `ee.Image(0)` 占位：`s2Valid` 全 0，下游所有光学判定都经它掩膜，等价于「整幅无光学证据」——与 4.3 节那条「S2 后窗内没有可用影像」的警告语义一致（该情形只警告、不跳过事件）。

光学掩膜（`opticalFlood` 与 `opticalFloodVeg` 在 MNDWI 轴上互补，合起来是「光学上像水」的全部情形）：

| 变量 | 定义 | 用途 |
|---|---|---|
| `opticalFlood` | `MNDWI > MNDWI_THRESHOLD(0.2)` 且 `s2Valid` | 开阔水面 |
| `opticalFloodVeg` | `MNDWI ≤ MNDWI_THRESHOLD(0.2)` 且 `NDVI ≥ NDVI_VEG_FLOOD_TH(0.3)` 且 `s2Valid` | 植被覆盖下的淹没：水被冠层挡住，MNDWI 升不上去，只能靠「绿且湿度异常」间接判 |
| `opticalFloodUsed` | `opticalFlood ∨ opticalFloodVeg` | High Flood 的光学项 |

`s2TrueColor`：后时相真彩色，`s2Col.select(['B4','B3','B2']).median().clip(roi)`，重命名为 `R/G/B`，只用于 Map 目视。数据源 `s2Col` 与上面两个指数完全相同（同一批已过 `maskS2` 的影像），但合成为**逐波段中位**，与 `MNDWI` 的 `S2_INDEX_STAT = 'max'` 不是同一统计量。窗内 S2 一景都没有时（`avail.s2_sr_count === 0 且 avail.s2_l1c_count === 0`）给一张全透明三波段空图兜底，避免 `addLayer` 因缺波段报错。

### 8.6 S2 后窗「越界尾段」诊断

只对「本场 S2 后窗伸进后面某场暴雨」的事件生效（`S2_TAIL_DIAG` 打开且 `s2WindowOverlapHits(ev)` 非空）。S2 7 天窗下当前 10 场里 **2 场命中**：`Wuhan_2020_0628`（伸进 2020_0705 约 1.3 天）与 `Wuhan_2024_0621`（伸进 2024_0628 约 1.2 天）。这两处重叠是刻意保留的，见 5.3。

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

- 很小（≤ 5%）→ 尾段没带来新的晴空观测，可以把后窗改到后一场起点之前。
- 明显偏大 → 不要改；要么保持现状，要么把两场合并为一场。

`tailHits[0]` 取第一个命中项，依赖 `EVENTS` 按时间升序排列。

**空集合守卫（必须保留）**：两段的有效性掩膜在取 `max()` 之前先判 `size()`，集合为空时直接用 `ee.Image(0)` 顶替。原因是 `ImageCollection.max()` 在空集合上不抛错、返回一张**零波段**影像，紧跟的 `.unmask(0)` 会因两侧波段数不等而报 `Image.unmask: If one image has no bands, the other must also have no bands. Got 0 and 1`。尾段为空恰恰是「截断无损」的最理想情形（`n_tail_excl = 0`、`tailExclShare = 0`，结论应为「可以截」），若不判空，反而在最理想的情况崩掉。

当前 `Wuhan_2024_0621` 就是这种情形：7 天窗内 L2A 只有 `06-27 11:09` 一景，落在头段（`[06-22 07:00, 06-28 03:00)` 北京时），尾段 `[06-28 03:00, 06-29 07:00)` 一景都没有。`Wuhan_2020_0628` 的尾段则有 `07-06 11:19`（L2A×4）落在 `[07-05 06:00, 07-06 13:00)` 内，不会触发。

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
| `highConfidenceFlood` | SAR 洪水候选 ∧ `opticalFloodUsed` ∧ `nonPermanentWater` ∧ `lowSlope` —— **SAR + 光学双确认**（光学项含植被淹没分支） |
| `mediumConfidenceFlood` | SAR 洪水候选 ∧ **`s2Valid` 为假** ∧ `nonPermanentWater` ∧ `lowSlope` —— 有 SAR 信号但该像元无光学观测，只能单源推断 |

`highFlood01` / `mediumFlood01` 是两者的 0/1 版本。

`opticalFloodVeg` 只作用在这里：`sensCommon`（8.17 诊断与 `n_flood_at_mXX` 灵敏度）仍用 `opticalFlood`，不跟着放宽，否则诊断表与历史数字不可比。

### 8.9 SAR 稳定区（仅诊断）

在 `s1Valid` 内分别求 `vv_diff`、`vh_diff` 的中位数 `vvMedian` / `vhMedian`，然后：

```js
vvStable = |vv_diff − vvMedian| < STABLE_TOLERANCE(1.5 dB)
vhStable = |vh_diff − vhMedian| < STABLE_TOLERANCE
sarStable01 = vvStable ∧ vhStable ∧ s1Valid
```

`vvMedian` / `vhMedian` / `sarStable01` 现在**只作为输出带与诊断量**（`sarStable` 在 `buildEvent` 返回值里），不再参与负类判定。原因：`|差值 − 中位| < 1.5` 筛的是「这一景没采到洪峰」，不是「没被淹」；两者只是相关不是因果，按它判负类会把「变化很大但都没到水体量级」的像元（如 `vv_pre=−5 → vv_post=−10`、`vv_pre=−18 → vv_post=−22`）排除在负类之外。

负类现在走 8.10 的两条绝对量级路径。

### 8.10 High / Medium Non-Flood

负类 SAR 核是两条**互不约束的绝对量级路径**取「或」，各修一条轴：

| 变量 | 定义 |
|---|---|
| `pathPreWater` | `vv_pre < VV_PRE_NONWATER_TH(−15)` ∧ `vh_pre < VH_POST_WATER_TH(−23)` —— 事件前已经在 VV/VH 水体量级，本来就不是「新增洪涝」 |
| `pathPostNotWater` | `vv_post_c > VV_POST_WATER_TH(−15)` ∧ `vh_post_c > VH_PRE_NONWATER_TH(−23)` —— 事件后仍在非水体量级，没到水体量级就不算洪涝 |
| `negSarCore` | `pathPreWater ∨ pathPostNotWater`，再 `∧ s1Valid` |

注意两处交叉引用对侧常量：`pathPreWater` 的 VH 用 `VH_POST_WATER_TH`、`pathPostNotWater` 的 VH 用 `VH_PRE_NONWATER_TH`。两侧现同为 −15 / −23，交叉与同侧等价，因此正负在两条轴上严格互补（见 4.7）。若只改一侧常量，两条路径的配对会重新分叉。

口径：pre 侧用原始 `vv_pre`（去偏只作用于后时相），post 侧用去偏后的 `vv_post_c`，与正类 `sarFlood` 同源。

光学项与 SAR 路径**配对**，不并列取「且」：

```js
highNonFloodOptical = (pathPreWater    ∧ mndwiW > MNDWI_THRESHOLD)
                    ∨ (pathPostNotWater ∧ mndwiW < MNDWI_THRESHOLD)
mndwiW = mndwi.updateMask(s2Valid)
```

即「前就是水面 → 光学也判水」「后仍未成水 → 光学也判干」，两套传感器在各自路径上结论一致才算 High。

| 变量 | 构成条件 |
|---|---|
| `highConfidenceNonFlood` | `negSarCore` ∧ `highNonFloodOptical` ∧ `nonPermanentWater` |
| `mediumConfidenceNonFlood` | `negSarCore` ∧ **`s2Valid` 为假** ∧ `nonPermanentWater` |

`NONFLOOD_REQUIRE_LOWSLOPE` 为真时，两者再各自 `∧ lowSlope`（保证正负样本物理条件对称）。

与正类互斥由构造保证，**不再写显式的 `.and(...not())`**：`highFlood01` / `mediumFlood01` 都 ⊂ `sarFlood01`，而 `sarFlood01` 与 `negSarCore` 在 VV/VH 两条轴上以同一常量严格互补。调阈值后的最终兜底仍在下面的冲突保护里。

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

注意这三层是在 `buildEvent` 内部直接 `Map.addLayer` 的，而第 6 节的显示阶段末尾会调用 `drawEvent`，其中的 `Map.layers().reset()` 会把它们一并清掉。因此 `DIAG = true` 跑完后，Map 上留下的是当前所选时段的 12 个图层，诊断的三层**不会保留**，要看只能在跑的过程中观察，或临时把 `drawEvent(defaultName)` 注释掉。

`DIAG` 只产出上述四块输出，不参与任何判据：`sarFlood`（判识条件）、`label`、样本、汇总与导出全部与它无关，`floodRawOnly` / `vhRaw` 仅在 `DIAG = true` 时求值。去偏不依赖它——逐景去偏在 `postCorrCol = post8.map(debiasOne)` 处无条件执行，场景级残差在 `DEBIAS_MODE !== 'none'` 时同样恒执行。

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
| `permanentWater` | JRC `occurrence > PERMANENT_WATER_TH` 的永久水体二值图（目视用，标签已据此排除） |
| `s1_pre` / `s1_post` | 前后时相合成影像（目视用，`s1_post` 未去偏） |
| `s1_post_c` | 逐景去偏后的后时相合成（目视用，与 `sarFlood` 的输入同源） |
| `s2TrueColor` | 后时相真彩色（`R/G/B`，逐波段中位合成，目视用；无 S2 时为全透明空图） |

跳过时只返回 `{name, skipped: true, summary, samples: 空集合}`——后续代码必须先判 `skipped`，不能直接取 `featureStack`。

---

## 9. 越界自检（代码第 4 与 5 节之间）

两个函数，脚本**加载即执行**一次，不连 GEE：

| 函数 | 作用 |
|---|---|
| `s2WindowOverlapHits(ev)` | 返回本场 S2 后窗与其它暴雨事件的重叠清单：`[]` 或 `[{name, startMs, startStr, overlapDays, s2StartMs, s2EndMs}]` |
| `reportS2WindowOverlaps()` | 对全部暴雨事件两两比一遍，打印报警；0 命中时打印「未发现相邻暴雨窗口重叠」 |

判定条件：另一场暴雨的**起点**落在本场「事件结束 ~ S2 后窗终点」这个**开区间**内（`bStart > aEnd && bStart < aS2End`）。对照事件不参与。

为什么必须有这一步：相邻暴雨的 S2 后窗重叠时，逐景 `max` 会把后一场的水并进前一场的标签——同一批像元被两个事件重复打标，既有标签混淆，若两场分处训练/验证两侧还有训练集泄漏。这类约束靠人记必然漏，所以做成启动自检。

处置方式只有两条：给前一场指定 `s2PostEnd`（改到后一场起点之前），或把两场合并为一场。当前 2 处命中都是**刻意不处置**的（见 5.3），两条处置作为日后新增相邻事件时的备用手段。

---

## 10. 逐事件执行与合并（代码第 5 节）

| 变量 | 作用 |
|---|---|
| `EVENTS_TO_RUN` | 实际要跑的事件列表。`RUN_EVENT_NAMES === null` 时 = `EVENTS` 中全部非 `isControl` 事件；否则 = `EVENTS` 中名字命中的那些（此时对照事件也能跑） |
| `results` | `EVENTS_TO_RUN.map(buildEvent)` 的返回值数组 |
| `allSamples` | 把 `results` 中未跳过事件的 `samples` 逐个 `merge` 成的一份集合 |
| `summaryFC` | 每个 result 的 `summary` 转成一个 `Feature`，组成汇总表；**跳过的事件也在内**（带 `SKIPPED_NO_S1`） |

`buildEvent` 内部所有 `.getInfo()` 在 `map` 时同步执行，因此 Console 的打印顺序就是事件在 `EVENTS` 中的顺序。

最后打印四项收尾信息：完成事件数、其中有样本的事件数、合并样本总数、按 `event_id` 与 `label` 的样本直方图，以及整张汇总表。

---

## 11. 显示（代码第 6 节）

Map 面板左上角挂一个「显示事件」下拉框，切换时按所选时段重绘图层。

### 11.1 组成

| 部件 | 作用 |
|---|---|
| `viewable` | `results.filter(r => !r.skipped)`，只保留有可用影像的时段；被跳过的时段不进下拉框 |
| `addEventLayers(out)` | 把一个时段的 12 个图层挂到 Map，图层名以 `out.name` 开头 |
| `drawEvent(name)` | `Map.layers().reset()` → 补回 Wuhan 边界 → 从 `viewable` 里找出该时段 → 调 `addEventLayers` |
| `picker` | `ui.Select`，`items` 取 `viewable` 的 `name`，`value` 为 `defaultName`，`onChange` 为 `drawEvent` |
| 面板 | `ui.Panel`，含「显示事件」标签与 `picker`，`position: 'top-left'`，用 `Map.add(...)` 挂到地图面板左上角 |

`defaultName` 优先取 `VIEW_EVENT_NAME`；该场不可用时退回 `viewable[0].name`。

### 11.2 12 个图层

| 图层名后缀 | 内容 | 显示参数 |
|---|---|---|
| ` High Flood` | 高置信洪涝 | 蓝色掩膜，**默认关闭** |
| ` Medium Flood` | 中置信洪涝 | 橙色掩膜，**默认关闭** |
| ` High Non-Flood` | 高置信非洪涝 | 绿色掩膜，**默认关闭** |
| ` Medium Non-Flood` | 中置信非洪涝 | 深绿掩膜，**默认关闭** |
| ` Final Label` | 最终标签（0/1） | 白→蓝，**默认关闭** |
| ` S1 Pre VV（原始）` | 前时相 VV 合成 | `min: -20, max: 0` |
| ` S1 Post VV（原始）` | 后时相 VV 合成，**未去偏** | `min: -20, max: 0` |
| ` S1 Post VV（去偏）` | 后时相 VV 合成，逐景去偏后 | `min: -20, max: 0` |
| ` S2 真彩色（中位合成）` | 后时相 `B4/B3/B2` 逐波段中位合成，数据源 `s2Col`（已去云） | `bands: ['R','G','B'], min: 0, max: 3000` |
| ` MNDWI` | 光学水体指数 | `min: -0.5, max: 0.8` |
| ` 永久水体(JRC)` | JRC `occurrence > PERMANENT_WATER_TH(90)`，即标签里被排除的永久水体 | 紫色掩膜 |
| ` Samples` | 分层抽样点 | 默认调色 |

真彩色层与 `MNDWI` 共用 `s2Col`（同一批已掩膜影像），但合成方式不同：真彩色固定逐波段 `median`，`MNDWI` 走 `S2_INDEX_STAT`（当前 `max`）。两者不是同一统计量，彩色图看起来"没水"不代表 MNDWI 判不出水。

### 11.3 「原始」与「去偏」两个后时相层不要混看

- `s1_post` 是 `post8` 的逐景合成（只做 `dropFill`）**绝对后向散射**；`VV_POST_WATER_TH = -15` 这类阈值量级就是按绝对后向散射定的，但代码里 `sarFlood` 实际作用在去偏后的 `vv_post_c` 上（见 8.4）。
- `s1_post_c` 是 `postCorr = post8.map(debiasOne).median()`，每景先扣掉相对前窗中位值的偏移，**跨轨道的背景差异已被拉平**，与 `sarFlood` 用的 `vv_post_c` 同源（`DEBIAS_MODE = 'perImage'` 时二值直接相等）。
- 两层用同一 `min: -20, max: 0` 只是统一显示拉伸，**亮度深浅不可直接横向比较**：去偏层的基线本来就被人为拉到与前窗一致，看起来往往更均匀、更暗。
- 若把 `DEBIAS_MODE` 改成 `'global'` 或 `'none'`，`s1_post_c` 仍是逐景去偏的结果（`postCorrCol` 无条件 `map(debiasOne)`），而 `vv_post_c` 那时改取 `vv_post` 未去偏合成，两者不再同源——此时「去偏」层只能当参考，不能当作 `sarFlood` 的输入。

### 11.4 切换成本与副作用

- 切换**不重新计算**：`results` 里每个时段的影像对象在跑的时候已全部构造好，切换只是 `Map.layers().reset()` 后重新 `addLayer`，毫秒级。
- `Map.layers().reset()` 会连带清掉手绘的几何与导入的资产，因此 `drawEvent` 每次都把 `DEFAULT_ROI` 以 `'Wuhan'` 为名补回去；但它**不会**清掉自己在面板上加的下拉框（那是 `ui` 部件，不在图层列表里）。
- `DIAG = true` 时 `buildEvent` 内部加的三张诊断图层（`洪涝-不去偏` / `洪涝-去偏` / `去偏新增`）同样会被这里的 `reset()` 清掉，跑完不会留在 Map 上，详见 8.17。
- 面板用 `Map.add(...)` 挂载。早先的写法是 `ui.root.widgets().get(1).add(...)`，在 Code Editor 里实测报 `Cannot read property 'add' of undefined`——`ui.root` 只有地图一个子项，取第 2 个得到 `undefined`。现已改为 `Map.add`，与判读台 `validation_review_v1.js` 的 `Map.add(panel)` 一致。若选择框仍不出现，把 `picker` 换成 `print(picker)` 打到 Console 即可，切换逻辑本身不依赖面板。

---

## 12. 导出（代码第 7 节）

三类 Export，全部 `Export.table.toDrive`，`fileFormat: 'CSV'`，**建任务后要在 Tasks 面板点 RUN 才真正执行**：

| 开关 | `description` | 内容 | `selectors` |
|---|---|---|---|
| `EXPORT_ALL` | `Wuhan_2016_2025_Flood_PseudoLabel_All_A7` | 全部事件的合并样本 | `SAMPLE_SELECTORS` |
| `EXPORT_SUMMARY` | `Wuhan_2016_2025_Flood_Event_Summary_A7` | 每事件一行汇总 | `SUMMARY_SELECTORS` |
| `EXPORT_PER_EVENT` | `Flood_<name>` | 单事件样本；跳过事件或 `sample_count === 0` 的事件不导出 | `SAMPLE_SELECTORS` |

`_A7` 后缀用于区分「本版 10 场」与更早 18 场时代的同名导出，避免旧结果被覆盖（后缀文字本身沿用先前的命名，未随事件数变化）。

**注意一处不一致**：合并样本与汇总表加了 `_A7`，但每事件样本仍沿用 `Flood_<name>`、没有后缀，而 `Wuhan_2024_0628`、`Wuhan_2020_0628` 等 `name` 与旧版完全相同——同名事件再导一次会覆盖 Google Drive 里的旧单场 CSV。需要保留旧单场结果时，应在跑之前先重命名或另建目录。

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
| `s2_index_stat` | MNDWI 的光学合成口径（`max` / `median`），跨版本追溯用；NDVI 恒为逐景中位，不受该列影响 |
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
| 事件数 | 18 场暴雨 + 2 对照 | **10 场暴雨**（A 档 9 + A′ 档 1）+ 2 对照 |
| 事件选取 | 源表 19 个暴雨时段（2024 两场合并后 18） | 只保留 A 档 9 场 + A′ 档 1 场 |
| 2024 年 6 月 | 合并为一场 `Wuhan_2024_0621_0628` | 拆为两场独立事件 `Wuhan_2024_0621`（A′ 档）与 `Wuhan_2024_0628`（A 档） |
| 后窗长度 | `S1_POST_PAD_DAYS` / `S2_POST_PAD_DAYS` 均为 18 天 | **S1 5 天 / S2 7 天**；`s2PostEnd` 本版未使用 |
| post 侧两条 S1 门槛 | `VV_POST_WATER_TH` −16、`VH_POST_WATER_TH` −22 | **−15 / −23**，与 pre 侧同值 |
| NDVI 合成 | 与 MNDWI 同取 `S2_INDEX_STAT`（`max`） | **逐景中位**，与 `S2_INDEX_STAT` 解耦 |
| High Flood 光学项 | `opticalFlood`（`MNDWI > 0.2`） | `opticalFlood ∨ opticalFloodVeg`（含植被淹没分支，`NDVI_VEG_FLOOD_TH = 0.3`） |
| 负类 SAR 核 | `sarStable01`（差值相对全域中位 ±1.5 dB） | `pathPreWater ∨ pathPostNotWater`（两条绝对量级路径，交叉引用对侧常量） |
| 负类光学项 | `opticalNonWater`（`MNDWI < 0`）与 SAR 项并列取「且」 | 与 SAR 路径配对：pre → `MNDWI > 0.2`、post → `MNDWI < 0.2` |
| 负类显式互斥 | 有三条 `.and(...not())` | 由构造保证，**已删**，只留冲突保护兜底 |
| `sarStable01` | 参与负类判定 | 仅作诊断带输出 |
| 导出名 | `..._All` / `..._Event_Summary` | `..._All_A7` / `..._Event_Summary_A7` |
| Map 显示 | 固定显示 `VIEW_EVENT_NAME` 一场 | 面板下拉框切换，可用时段任意查看 |
| Map 图层 | 9 层 | **12 层**，新增「S1 Post VV（去偏）」「S2 真彩色（中位合成）」「永久水体(JRC)」；四类标签与 Final Label 默认关闭 |

与判读台 `code_accuraccy/validation_review_v1.js` 相比，标签定义（8.5、8.8、8.10）已对齐；本版没有 `missedByOptical` / `samplable` / `stratum` / `reviewImage` 与判读面板——那些是判读链专用，本脚本按 `label` 抽样、直接出 CSV。

算法骨架（`buildEvent` 的 4.1–4.16、S1 去偏、六条件 SAR 判据、S2 掩膜、分层抽样、质控、越界自检）与 `pseudo_labels1.js` 一致，差异只有事件表、后窗长度、post 两侧门槛、两条标签口径（NDVI 合成与负类机制）、导出名与 Map 显示方式。因此本版结果既不能与 18 场、18 天、旧标签口径时代的 `Summary9`–`Summary13` 拼接，也不能按事件级总量与它们比较——即使同一场事件，后窗从 18 天缩到 5/7 天、标签口径也变了，面积与覆盖数字都不可直接对照。

---

## 15. 使用与注意事项

**运行前**

1. 确认 GEE 里有 `projects/studied-glow-475306-v5/assets/wuhan` 的访问权。
2. `RUN_EVENT_NAMES` 保持 `null`（跑 10 场全量）；只想复核某场时临时换成数组，**改完记得改回来**。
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
5. 用 Map 左上角的「显示事件」下拉框逐场目视：先看 `Final Label` 与 `High Flood` 是否吻合，再用「S1 Post VV（去偏）」核对 `sarFlood` 判出的水体是否落在合理的暗区上（第 11 节）。

**改参数时的连带影响**

| 改动 | 影响 |
|---|---|
| `S2_POST_PAD_DAYS` | 标签语义从「N 天峰值并集」改变，全部面积数字随之变化，不能跨窗口比较 |
| `S2_INDEX_STAT` | 只改变特征里 `MNDWI` 的含义（「最大值」↔「中值」）；`NDVI` 恒为逐景中位，不受影响。样本不能跨 MNDWI 口径混用 |
| `NDVI_VEG_FLOOD_TH` | 植被淹没分支的松紧，直接改变 High Flood（进而 High Non-Flood 的互斥）比例；变动后必须重跑全部事件 |
| `STABLE_TOLERANCE` | 当前只影响诊断带 `sarStable`，不影响标签；若日后把负类接回稳定区才会改变负类 |
| `S2_CLOUD_MASK` | 改变 S2 有效覆盖与 High/Medium 的比例，需整批重跑再比较 |
| 四个 S1 阈值 | 改变正负两侧的物理定义（正类与 `pathPreWater`/`pathPostNotWater` 互补），必须重新标定并重跑全部事件；**只能成对改**，单改一侧会让交叉配对分叉 |
| `SAMPLE_POINT_SCALE` | 只影响抽样取值尺度，统计量与面积不变；但判读结果必须与它同尺度才能回填 |
| 事件表增删或改时间 | 必须重跑 5 越界自检，确认无新增重叠；顺序须保持时间升序 |

---

## 16. 已知局限

1. **10 场事件是按影像可用性筛出来的，不是按灾情严重程度筛的**。被剔除的 9 场里包含多场实际致灾事件（如 #5、#11），只是 7 天窗内 S1/S2 影像不足以支撑验证。结论不能表述为「武汉 2016–2025 只有 10 场洪涝」。
2. **后窗缩短对光学观测量的影响尚未实测**：S2 窗口从 18 天缩到 7 天后，单场的晴空观测数会明显减少，`s2_cover_valid_frac` 可能大幅下降、部分场落入 `LOW_S2_COVER` 或 `NO_OPTICAL`（`Wuhan_2024_0621` 窗内 L2A 只有 1 景，风险最高）。这是窗口口径决定的预期代价，需跑完 10 场后按 `s2_qc_flag` 逐场核对，不能沿用 18 天时代的覆盖数字。
3. **S2 去云严格度在同批结果内可能不统一**：L2A 场用 `QA60 ∧ SCL`，L1C 场只能用 `QA60`。跨场比较 `s2_cover_valid_frac` / `high_flood_share` 时须查明该场走的是哪种源。
4. **`rain_ref_mm` 只作参考**；雨量文本与 `rain_ref_mm` 都不参与标签计算。
5. **本脚本未在 GEE 实跑验证**（本轮只做了静态检查与语法检查），10 场全量的实际景数、覆盖、面积均未产出。
6. **GEE 侧同步请求较多**：每个事件至少十余次 `getInfo`，10 场全量可能触发平台超时或限流；遇到时改用 `RUN_EVENT_NAMES` 分批跑。

---

## 17. 本脚本的改动记录

编号接续 `code/temp_version_notes.md` 的最后一号（改动64），本节只记录 `pseudo_labels2.js` 自身的改动。

### 【改动65】S1 / S2 后窗统一改为 5 天

| 项 | 改动前 | 改动后 |
|---|---|---|
| `S1_POST_PAD_DAYS` | 18 | **5** |
| `S2_POST_PAD_DAYS` | 18 | **5** |
| 标签语义 | 事件后 18 天内水体的峰值并集 | **事件后 5 天内水体的峰值并集** |

**为什么改**：让「事件后」只有一个时间定义。此前 S1 用 18 天搜索窗、S2 用 18 天合成窗，两条链路的时间范围虽然数值相同但用途不同（S1 只搜索、S2 真合成），说明与比较时容易把「18 天」当成一个口径而实际含义分叉。统一到 5 天后，同一场暴雨的 SAR 与光学证据都落在事件结束后同一段 5 天内，标签描述的时间范围可以直接说清。

**连带删除两处 `s2PostEnd`**：`Wuhan_2020_0628`（原 `2020-07-05 00:00`）与 `Wuhan_2025_0522`（原 `2025-06-07 00:00`）。这两处是 18 天时代为「截到下一场暴雨之前」而写的；换成 5 天后默认窗本身就只有 5 天，前者显式值变成 5.46 天（放宽）、后者变成 15.3 天（大幅放宽），与「截短」的原意相反。删除后全表（当时 8 场）统一使用默认 5 天窗，`s2PostEnd` 一个不留。

**静态核对结果**（用假 `ee` 桩抽出 `eventWindows` / `s2WindowOverlapHits` 跑真实事件表）：

| 事件 | S1 后窗 | S2 后窗 |
|---|---|---|
| `Wuhan_2020_0628` | 2020-06-29 ~ 07-04 | 2020-06-29 ~ 07-04 |
| `Wuhan_2020_0705` | 2020-07-05 ~ 07-10 | 2020-07-05 ~ 07-10 |
| `Wuhan_2021_0823` | 2021-08-24 ~ 08-29 | 2021-08-24 ~ 08-29 |
| `Wuhan_2023_0719` | 2023-07-19 ~ 07-24 | 2023-07-19 ~ 07-24 |
| `Wuhan_2024_0628` | 2024-06-28 ~ 07-03 | 2024-06-28 ~ 07-03 |
| `Wuhan_2025_0522` | 2025-05-22 ~ 05-27 | 2025-05-22 ~ 05-27 |
| `Wuhan_2025_0607` | 2025-06-08 ~ 06-13 | 2025-06-08 ~ 06-13 |

当时另含 `Wuhan_2024_0621`（2024-06-21 ~ 06-26），后于【改动66】移出。

越界自检输出由「1 处命中」变为 `S2 后窗越界自检：未发现相邻暴雨窗口重叠。`（`Wuhan_2024_0621` 的 5 天窗止于 06-26，不再伸进 06-28 的下一场）。`S2_TAIL_DIAG` 因此在本版 0 场命中，诊断代码保留备用。

**未实测的风险**：5 天窗内 S2 晴空观测会明显减少，可能有多场落入 `LOW_S2_COVER` 甚至 `NO_OPTICAL`；S1 受 12 天重访周期限制，也可能出现某场后窗无景而整场跳过。两者都要等 GEE 实跑后才能确认，不能沿用 18 天时代的覆盖与面积数字。

**同步改动的注释位置**（代码内，均只改注释与 `print` 字面量，不改逻辑）：`S1_POST_PAD_DAYS`/`S2_POST_PAD_DAYS` 定义段、`S2_TAIL_DIAG` 开关说明、事件表头窗口推导说明、`Wuhan_2020_0628` 与 `Wuhan_2025_0522` 的 `s2PostEnd` 及其注释、`Wuhan_2024_0621` 的窗口说明、`Wuhan_2023_0525_CTRL` 的窗口说明、`eventWindows` 上方函数说明、`s1postCol` 注释、`getS2Collection` 窗口注释、`post8` 注释、`SUMMARY_SELECTORS` 中 `s2_post_window_utc` 注释、以及两处 `print`（S1/S2 后窗打印、`post8` 无景时的建议文案）。

**验证**：`node --check` 通过；全文件仍为 CRLF；静态模拟确认各场窗口全部为 5 天、事件名时间升序、自检 0 命中。**未在 GEE 实跑**。

### 【改动66】事件表收回到 7 场，移出 `Wuhan_2024_0621`

| 项 | 改动前 | 改动后 |
|---|---|---|
| 暴雨事件数 | 8 场 | **7 场** |
| 事件选取 | A 档 5 + A′ 档 2 + B 档 1 | **A 档 5 + A′ 档 2** |
| `Wuhan_2024_0621` | 在表内 | **移出** |

**为什么改**：`doc/2016_2025_事件报道汇编.md` 第 2.3 节把 A 类定义为「A 档 5 场 + A′ 档 2 场 = 7 场」；`Wuhan_2024_0621`（汇编 #16）属 **B 档 SAR 单源**——5 天窗内 S2 的 L2A 为 0 景、L1C 仅 06-25 11:19 两景，只能做 SAR 伪标签、无法做光学交叉验证。把它留在表内会让「事件表 = A 类事件」这个说法与 2.3 节对不上。

**多出来的那一场为什么不是 #13**：2.3 节另有一个「双源齐备 8 场」的说法，指 A 档 5 + A′ 档 2 + **#13 2022_0627**（影像条件与 A 档等同，因致灾程度存疑归 E 档）。本版自始至终没有收 #13，8 场时代多出来的是 #16 而非 #13，两者不可混为一谈。

**连带改动**：
- 删除事件对象 `Wuhan_2024_0621` 及其 4 行注释。
- `Wuhan_2024_0628` 的注释去掉「双峰暴雨的第二场」「距首场 7 天」「上一场 `Wuhan_2024_0621`」等指代（该场已不在表内），改为「本地 06-21~22 刚有一场暴雨（不在本表内）」。
- 事件表头注释：8 场 → 7 场；被剔除清单由 11 场改为 12 场，把 `2024_0621(B)` 补入。
- `S2_TAIL_DIAG` 注释、`RUN_EVENT_NAMES` 注释、全量运行入口注释：8 场 → 7 场。
- 文档侧：第 1 节事件数、第 2 节耗时说明、4.4 `s2PostStart/s2PostEnd` 行、5.2 表（删第 5 行，共 7 行）、5.3 整节改写为「2024 年 6 月两场暴雨的取舍」、第 6 节 `RUN_EVENT_NAMES` 行、8.6 尾段诊断、第 12 节 `_A7` 说明与同名覆盖举例、第 14 节差异表、第 15 节全量运行、第 16 节已知局限第 1/2/3/5/6 条。

**静态核对结果**（假 `ee` 桩跑真实事件表）：

| 事件 | S1 后窗 | S2 后窗 |
|---|---|---|
| `Wuhan_2020_0628` | 2020-06-29 ~ 07-04 | 2020-06-29 ~ 07-04 |
| `Wuhan_2020_0705` | 2020-07-05 ~ 07-10 | 2020-07-05 ~ 07-10 |
| `Wuhan_2021_0823` | 2021-08-24 ~ 08-29 | 2021-08-24 ~ 08-29 |
| `Wuhan_2023_0719` | 2023-07-19 ~ 07-24 | 2023-07-19 ~ 07-24 |
| `Wuhan_2024_0628` | 2024-06-28 ~ 07-03 | 2024-06-28 ~ 07-03 |
| `Wuhan_2025_0522` | 2025-05-22 ~ 05-27 | 2025-05-22 ~ 05-27 |
| `Wuhan_2025_0607` | 2025-06-08 ~ 06-13 | 2025-06-08 ~ 06-13 |

暴雨 7 场 + 对照 2 场，事件名时间升序成立；越界自检 0 场命中。

**验证**：`node --check` 通过（1368 行 / 全 CRLF）。**未在 GEE 实跑**。

### 【改动67】Map 上加事件选择框，并新增「S1 Post VV（去偏）」图层

| 项 | 改动前 | 改动后 |
|---|---|---|
| Map 显示 | 固定显示 `VIEW_EVENT_NAME` 一场，其余无法在地图上查看 | 面板左上角下拉框，可在全部可用时段间切换 |
| `VIEW_EVENT_NAME` | 唯一显示目标 | 选择框的**默认选中项** |
| 图层数 | 9 层 | **10 层**（新增「S1 Post VV（去偏）」） |
| `buildEvent` 返回值 | 含 `s1_pre` / `s1_post` | 追加 `s1_post_c` |

**为什么加选择框**：全量跑完后只有一场能在 Map 上看到，其余时段的影像虽然在 `results` 里已经构造好，但没有任何入口查看。要在不同事件之间目视比对标签质量，只能反复改 `VIEW_EVENT_NAME` 再重跑整脚本，而重跑意味着所有 `getInfo` 重新阻塞一次。

**为什么切事件不贵**：`results` 里每个时段的影像对象在跑循环时已全部构造完毕（`buildEvent` 的返回值包含 label、四类置信度、`s1_pre`/`s1_post`/`s1_post_c`、`mndwi`、`samples`）。切换只做 `Map.layers().reset()` 加重挂 `addLayer`，不触发任何 `reduceRegion` 或 `getInfo`。真正昂贵的部分（SAR 合成、光学掩膜、像元统计、分层抽样）在跑循环时就已完成。

**为什么加 `s1_post_c` 图层**：原有的 `S1 Post VV` 是 `post8` 的合成（只做 `dropFill`），是绝对后向散射；而 `sarFlood` 判定用的是逐景去偏后、并扣了场景级残差的 `vv_diff`。两者之间少了一个中间态，看影像时无法判断「颜色对不上」是去偏造成的还是阈值造成的。新增的 `s1_post_c = postCorr.clip(roi)`（`postCorr = post8.map(debiasOne).median()`）正好补上这个中间态——它就是去偏后的后时相合成，`DEBIAS_MODE = 'perImage'` 时其 `VV` 波段即 `vv_post_c` 的来源。

**两个后时相层的灰度不可直接横向比较**：`s1_post` 是绝对后向散射；`s1_post_c` 每景都扣掉了相对前窗中位值的偏移，基线被拉到与前窗一致，跨轨道背景差异已消失。两层用同一 `min: -20, max: 0` 只是统一显示拉伸，看起来「去偏层更暗」是基线被拉平的结果，不代表更多像元被判成水。

**去偏模式变化时的注意事项**：`postCorrCol` 在三种 `DEBIAS_MODE` 下都会 `map(debiasOne)`，所以 `s1_post_c` 永远是逐景去偏结果；但 `vv_post_c` 只在 `'perImage'` 时取 `postCorr`，`'global'`/`'none'` 时取未去偏的 `vv_post`。当前 `DEBIAS_MODE = 'perImage'`，两者一致；若以后改模式，这个图层的显示与 `sarFlood` 的输入不再同源，只能当参考。

**连带改动清单**：
- 代码：`buildEvent` 返回值追加 `s1_post_c`；第 6 节整段重写为 `viewable` / `addEventLayers(out)` / `drawEvent(name)` / `ui.Select` 面板；`Map.layers().reset()` 后补回 `DEFAULT_ROI`；`viewable.length === 0` 时打印警告。
- 文档：第 2 节执行顺序表两行（6 显示的位置说明、7 起为 5/6/7 节号）、第 6 节 `VIEW_EVENT_NAME` 行、8.18 返回值表新增 `s1_post_c` 行、第 11 节整节重写（11.1 组成 / 11.2 十个图层 / 11.3 两个后时相层 / 11.4 切换成本与副作用）、第 9/10/12 节标题上的代码节号（顺延修正为「4 与 5 之间」/「第 5 节」/「第 7 节」）。

**已知的脆弱点**：面板最初用 `ui.root.widgets().get(1).add(...)` 挂载，在 Code Editor 实跑报 `Cannot read property 'add' of undefined`——`ui.root` 只有地图一个子项，取第 2 个是 `undefined`。已改为 `Map.add(...)`，与判读台一致。若选择框仍不出现，把 `picker` 换成 `print(picker)` 打到 Console 即可，切换逻辑本身不依赖面板。

**一处连带的行为变化（补记）**：`buildEvent` 内部在 `DIAG = true` 时会 `Map.addLayer` 三张诊断图层，而新的 `drawEvent` 会 `Map.layers().reset()`，这些图层跑完不再留在 Map 上（旧版会保留）。默认 `DIAG = false`，实际无影响；8.17 与 11.4 已分别注明。

**验证**：`node --check` 通过（1415 行 / 全 CRLF）。**未在 GEE 实跑**，10 个图层的显示参数是否合适要在 Code Editor 里跑一次才能确认。面板挂载方式已在实跑中暴露过一次错误，见上一条。

### 【改动68】post 侧两条 S1 门槛收紧到与 pre 侧同值（−16→−15、−22→−23）

| 项 | 改动前 | 改动后 |
|---|---|---|
| `VV_POST_WATER_TH` | −16 | **−15** |
| `VH_POST_WATER_TH` | −22 | **−23** |

**为什么改**：与判读台 `validation_review_v1.js` 的代码现状对齐——那边【改动61】把 `VV_POST_WATER_TH` 由 −16 放宽到 −15、【改动60】把 `VH_POST_WATER_TH` 由 −22 收到 −23，目的是消除两条轴上的缺口（`[−16, −15]` 是正负两类都不认领的死区，`(−23, −22)` 是两类同时成立的重叠带）。

**随之而来的变化**：负类改走 `pathPreWater ∨ pathPostNotWater` 之后，这两条 post 门槛同时作用于正类 `sarFlood` 与负类 `negSarCore`——它们决定「事件后是否够暗」（正类）和「事件后是否仍未成水」（负类），两侧以同一常量严格互补，见 4.7 / 8.10。

**方向是一松一紧，净效应未知**：
- `VV_POST_WATER_TH` −16 → −15：`vv_post_c < −15` 比 `< −16` **更容易满足**，`vv_post_c ∈ [−16, −15)` 的像元新进入正类，正类变宽。
- `VH_POST_WATER_TH` −22 → −23：`vh_post_c < −23` 比 `< −22` **更难满足**，`vh_post_c ∈ [−23, −22)` 的像元退出正类，正类变窄。
- 两条同时成立才判正类，故净变化取决于两批像元的交集大小，**须跑完才知道**。判读台在同样两处改动上的离线复算结果是正类增加（385 批 unknown 125→110、18 点从 Unknown 进正类），但那是判读台的 700/385 固定点批次，与本脚本事件表的像元分布不同，不能直接搬。

**连带影响（未实测，须跑完全部事件核对）**：
- `sarFlood01` 是 High/Medium Flood 的唯一来源，正类面积随上述净效应变化；负类 `negSarCore` 与正类在这两条轴上严格互补（见 8.10），正类一宽负类就窄，`Unknown` 的边界随之移动。
- `knownArea = floodUsed ∨ nonFloodUsed`（8.11）总量不一定守恒，`Unknown` 的比例会变。
- `n_flood_at_m35` / `n_flood_at_m45` 只改 `VV_THRESHOLD`、沿用新的 post 门槛，随之变化。
- 与判读台 `validation_review_v1.js` 的代码现状（【改动61】+【改动60】后同为 −15 / −23）对齐；但判读台文档 5.1 表另有【改动64】的 −14.75 / −15.2 目标值尚未落代码，两边仍不完全同口径。

**这次的边界值**：`VV_post_c` / `VH_post_c` 恰等于新门槛的像元数量未统计，判读台在旧值 −15 上曾核对过 0 个点。

**连带改动清单**：
- 代码：`code/pseudo_labels2.js:81-82` 两个常量值与行内注释。
- 文档：4.7 参数表两行 + 新增一段 post/pre 同值的说明、8.4 `sarFlood` 六条件代码块里的括号注释、11.3 与【改动67】里两处「`VV_POST_WATER_TH = -16`」的举例改为 −15 并补明 `sarFlood` 实际作用在去偏后的 `vv_post_c`、第 14 节差异表新增「post 侧两条 S1 门槛」行、本节。

**验证**：`node --check` 通过（1412 行 / 全 CRLF）。**未在 GEE 实跑**；正/负样本面积、`Unknown` 比例、`n_flood_at_m35/m45`、以及各场的 `s2_qc_flag` 分布都要跑完才知道。

### 【改动69】NDVI 改为逐景中位，High Flood 增加植被淹没分支

| 项 | 改动前 | 改动后 |
|---|---|---|
| `NDVI` 合成 | 与 `MNDWI` 同走 `s2Idx`，按 `S2_INDEX_STAT = 'max'` 取时间维最大 | `s2IdxCol.select('NDVI').median()`，恒为**逐景中位**，不受 `S2_INDEX_STAT` 控制 |
| 新增常量 | — | `NDVI_VEG_FLOOD_TH = 0.3` |
| 新增掩膜 | — | `opticalFloodVeg = MNDWI ≤ 0.2 ∧ NDVI ≥ 0.3 ∧ s2Valid`；`opticalFloodUsed = opticalFlood ∨ opticalFloodVeg` |
| `highConfidenceFlood` 光学项 | `opticalFlood` | `opticalFloodUsed` |
| `S2_INDEX_STAT` 作用域 | `NDVI` 与 `MNDWI` 都由它控制 | 只控制 `MNDWI` |

**为什么改**：`MNDWI > 0.2` 对开阔水面很硬，但被植被冠层遮挡的淹没区 MNDWI 升不上去，会被整片漏掉。判读台 `validation_review_v1.js` 用 `opticalFlood ∨ opticalFloodVeg`（【改动51】）处理这一情形，本脚本按同一口径补齐。

**为什么必须同时改 NDVI 的合成方式**：`0.3` 这个阈值是在**逐景中位**的 NDVI 上标定的。若只加分支、NDVI 仍取 max，窗口内最绿的一景会把整窗 NDVI 抬高，`NDVI ≥ 0.3` 大面积成立，`opticalFloodVeg` 几乎覆盖所有 `MNDWI ≤ 0.2` 的地方，High Flood 虚涨。两者是配套改动，不能拆。

**`s2Valid` 与 `sensCommon` 不动**：`s2Valid` 仍恒取 `max`（与统计量解耦的理由见 8.5）；`sensCommon`（8.17 诊断与 `n_flood_at_mXX` 灵敏度）仍用 `opticalFlood`，不跟着放宽，否则诊断表与历史数字不可比。

**风险（未实测）**：`NDVI_VEG_FLOOD_TH = 0.3` 原是在 18 场 × 18 天后窗、NDVI 取 max 的样本上标定的（判读台层 5 的 NDVI 分箱真洪率 `[0.2,0.3) 17.4% → [0.3,0.4) 44.4%`）。现在改成少量事件 × 5 天后窗、NDVI 取 median，更接近单景观测，阈值是否仍合适未经检验。判读台记录显示这套改动让 F1 从 0.8780 降到 0.8466（误报 20 → 29），说明放宽是有代价的；同步的目的是口径统一，不等于精度变好。

**连带改动清单**：
- 代码：常量区新增 `NDVI_VEG_FLOOD_TH`；`S2_INDEX_STAT` 上方注释；`s2Idx` 注释；`ndvi` / `mndwi` 两行分离；`opticalFlood` 段新增 `opticalFloodVeg` / `opticalFloodUsed`；`highConfidenceFlood` 的 `.and(...)`；`SUMMARY_SELECTORS` 里 `s2_index_stat` 的注释。
- 文档：4.1 参数表新增 `NDVI_VEG_FLOOD_TH` 行、4.5 整节重写（两个指数分开合成）、8.5 光学证据表、8.8 光学项、13 节 `s2_index_stat` 列说明、第 14 节差异表两行、第 15 节连带影响表。

### 【改动70】负类改为两条绝对量级路径，光学项与 SAR 路径配对

| 项 | 改动前 | 改动后 |
|---|---|---|
| 负类 SAR 核 | `sarStable01 = \|vv_diff−vvMedian\| < 1.5 ∧ \|vh_diff−vhMedian\| < 1.5 ∧ s1Valid` | `negSarCore = pathPreWater ∨ pathPostNotWater`，再 `∧ s1Valid` |
| `pathPreWater` | — | `vv_pre < VV_PRE_NONWATER_TH(−15) ∧ vh_pre < VH_POST_WATER_TH(−23)` |
| `pathPostNotWater` | — | `vv_post_c > VV_POST_WATER_TH(−15) ∧ vh_post_c > VH_PRE_NONWATER_TH(−23)` |
| 负类光学项 | `opticalNonWater = MNDWI < 0`，与 SAR 项并列取「且」 | `highNonFloodOptical = (pathPreWater ∧ MNDWI > 0.2) ∨ (pathPostNotWater ∧ MNDWI < 0.2)` |
| 负类显式互斥 | 三条 `.and(sarFlood01.not())` / `.and(highFlood01.not())` 等 | 删除，只留冲突保护兜底 |
| `sarStable01` | 负类判据 | 仅作诊断带输出 |

**为什么改**：`|vv_diff − 中位| < 1.5` 筛的是「这一景没采到洪峰」，不是「没被淹」，两者只是相关不是因果。按它判负类会把变化很大但都没到水体量级的像元（如 `vv_pre=−5 → vv_post=−10`、`vv_pre=−18 → vv_post=−22`）排除在负类之外，而这类像元恰恰是最好的负样本。判读台【改动54】已改成两条绝对量级路径，本脚本按同一口径补齐。

**为什么光学项要配对而不是并列**：旧写法「SAR 稳定 ∧ MNDWI < 0」要求两套传感器同时给否，但两条 SAR 路径指向的物理情形不同——`pathPreWater` 说的是「事件前就是水面」，此时光学也应该判水（`MNDWI > 0.2`）；`pathPostNotWater` 说的是「事件后仍未成水」，此时光学也应该判干（`MNDWI < 0.2`）。配对后每类各自内部一致，判读台【改动58】即此写法。

**交叉引用对侧常量**：`pathPreWater` 的 VH 用 `VH_POST_WATER_TH`、`pathPostNotWater` 的 VH 用 `VH_PRE_NONWATER_TH`。两侧现同为 −15 / −23，交叉与同侧等价，正负在两条轴上严格互补，因此显式互斥可以省掉；但**若只改一侧常量，配对会重新分叉**。这是判读台早期踩过的坑（按同侧常量写，导致 11/385 点误判 unknown）。

**口径**：pre 侧用原始 `vv_pre`（去偏只作用于后时相），post 侧用去偏后的 `vv_post_c`，与正类 `sarFlood` 同源。

**连带改动清单**：
- 代码：4.8 节标题注释（说明本区不再参与负类）、4.9 节整块重写（两条路径 + `negSarCore` + 光学配对 + 删互斥，含交叉引用的注释）、4.7 上方 `STABLE_TOLERANCE` 行的定位。
- 文档：4.1 `STABLE_TOLERANCE` 行加「仅诊断」、4.7 末段重写（改为正负互补说明）、8.9 整节改为「仅诊断」、8.10 整节重写、13 节 `sarStable` 说明、第 14 节差异表三行、第 15 节连带影响表。

**验证**：`node --check` 通过（代码 1469 行 / 全 CRLF）。**未在 GEE 实跑**；四类标签的面积、`Unknown` 比例、`s2_qc_flag` 分布都要跑完才知道。判读台在同类改动上的离线复算结果不能直接搬（那是 700/385 固定判读点，与本脚本事件表的像元分布不同）。

### 【改动71】新增后时相真彩色中位合成图层

| 项 | 改动前 | 改动后 |
|---|---|---|
| 光学合成 | `s2Idx` / `ndvi` / `s2Valid` 三者 | 增加 `s2TrueColor = s2Col.select(['B4','B3','B2']).median().clip(roi)`，重命名 `R/G/B` |
| `buildEvent` 返回值 | 无 | 新增 `s2TrueColor` 键 |
| Map 图层 | 10 层 | 11 层，新增 ` S2 真彩色（中位合成）`，位置在 ` MNDWI` 之下、` Samples` 之前 |
| 显示参数 | — | `{bands: ['R','G','B'], min: 0, max: 3000}` |

**为什么加**：`MNDWI` 是单波段灰度，只能看出「哪里像水」，看不出地物是什么。真彩色合成在同一批已去云影像上给出可见光影像，用来核对 MNDWI 的高值区到底是水面、湿土、建筑还是残云——这正是此前单看 MNDWI 灰度无法判断云斑性质的问题。

**为什么必须在 `buildEvent` 内新算**：`s2Col` 是 `buildEvent` 的局部变量（第 4.2 节），函数返回即销毁；返回值里只带合成结果。所以真彩色要和 `s1_post` / `mndwi` 一样在函数内算好、通过返回值带出去，不能等显示阶段再算。

**为什么用 `median` 而不是 `S2_INDEX_STAT` 的 `max`**：彩色图的用途是看地物，逐景最大值会把云边与水面提亮成一片高反射，反而看不清洪泛范围；中位给出的是窗口内的典型地表。`S2_INDEX_STAT` 继续只控制 `MNDWI`，真彩色固定 median，与 `ndvi` 的处理方式一致——两者都与该开关解耦。

**与 `MNDWI` 的空间掩膜一致**：数据源同为 `s2Col`，已经过整景 `CLOUDY_PIXEL_PERCENTAGE` 筛与 `maskS2` 掩膜。某像元在某一景被云掩掉时该景无值，`median` 自动只用有值的景；全部景都被掩掉则该像元无值、显示为透明，与 `mndwi` 取 max 时的掩膜行为一致。

**拉伸必须按原始像素值写**：`S2_SR_HARMONIZED`（L2A）与 `S2_HARMONIZED`（L1C）都是**反射率 ×10000 的整型量纲**，不是 0~1 浮点。GEE 的 `min` / `max` 直接作用在像素值上，**不做单位折算**——成年地表反射率约 0.1~0.3 对应原始值 1000~3000，所以拉伸应写 `min: 0, max: 3000`（与判读台 `validation_review_v1.js:1754` 的真彩色层一致）。写成 `max: 0.3` 会让几乎所有像元都超过上限、整幅饱和成白色；写成 `max: 1` 同理。

**空集合兜底**：若某场窗内 S2 一景都没有（`avail.s2_sr_count === 0` 且 `avail.s2_l1c_count === 0`），`s2Col` 是空集合，`median()` 得不到波段，`addLayer` 会报错。因此先给一张 `ee.Image.constant([0,0,0]).rename(['R','G','B']).mask(ee.Image(0))` 的全透明三波段空图兜底（三波段才能对上 `addLayer` 的 `bands` 参数）。当前 10 场全部命中 L2A，不会触发这条。

**代价**：`median()` 只是构造一个影像节点，在 `buildEvent` 里调用**不触发服务端计算**、也不产生 `reduceRegion` 请求，只在 `addLayer` 渲染时才取像素。对 `print` 与导出链条零影响，全量运行的可感知开销可以忽略。S1 侧仍只有原有的两次 median（`s1_post`、`s1_post_c`），本次未触碰。

**不做的事**：不改 `S2_INDEX_STAT`（仍只控 MNDWI）、不加进 `SAMPLE_SELECTORS` / `SUMMARY_SELECTORS`、不改 `maskS2`。真彩色只用于目视。

**连带改动清单**：
- 代码：4.5 节 `var mndwi = ...` 之后新增 `s2TrueColor` 段（含空集合兜底）、`buildEvent` 返回值加 `s2TrueColor`、`addEventLayers` 加一层并把注释里的「10 层」改为「11 层」（后一轮再加永久水体层后为 12 层）。
- 文档：8.5 增加 `s2TrueColor` 段、8.18 返回值表增加一行、8.17 与 11.1 的「10 个图层」改「11 个」、11.2 表格增加一行并补「两者不是同一统计量」的说明。

**验证**：`node --check` 通过（代码 1483 行 / 全 CRLF）。**未在 GEE 实跑**；拉伸区间 `0~3000` 是否合适（是否会整体偏暗或过曝）要在 Code Editor 里看一次实际出图，必要时改 `max`。空集合兜底分支当前 10 场都走不到，未实跑验证。

### 【改动72】删除 3 场事件的手工前窗，前窗统一走默认推导

| 项 | 改动前 | 改动后 |
|---|---|---|
| `Wuhan_2020_0705` 前窗 | 手工 `2020-05-25 ~ 2020-06-15`（21 天） | 默认 `2020-06-06 ~ 2020-06-30`（24 天） |
| `Wuhan_2024_0628` 前窗 | 手工 `2024-05-20 ~ 2024-06-10`（21 天） | 默认 `2024-05-30 ~ 2024-06-23`（24 天） |
| `Wuhan_2025_0607` 前窗 | 手工 `2025-04-25 ~ 2025-05-15`（20 天） | 默认 `2025-05-09 ~ 2025-06-02`（24 天） |
| 全表 `preStart`/`preEnd` | 3 场显式指定 | **0 场**，全部默认 |

**为什么改**：手工挪窗是为了避开上一场暴雨的退水期，但挪多远没有约束——三场分别把基线终点推到事件前 18 / 20 / 23 天，其中 0607 的间隔是默认 `PRE_GAP_DAYS=5` 的 4.6 倍。基线期与事件期的间隔越大，物候差（植被生长、土壤含水量、5 月江汉平原中稻泡田）带来的背景不一致越显著，而这部分误差会直接进入 `vv_diff` / `vh_diff`。去掉后全表前窗长度统一为 24 天、终点统一卡在事件前 5 天，长度与相对位置都可跨场比较。

**接受的代价（重要，需在结果解读时核对）**：默认前窗变长后，三场的基线窗口都**完整覆盖了前一场暴雨**，"参考期无洪涝"这个前提对这三场不再成立：

| 事件 | 默认前窗（北京时） | 窗内包含的暴雨 | 位置 |
|---|---|---|---|
| `Wuhan_2020_0705` | 2020-06-06 06:00 ~ 06-30 06:00 | 2020-06-28 08:00 ~ 06-29 13:00（`Wuhan_2020_0628`） | 完全落在窗内，距窗末约 17 小时 |
| `Wuhan_2024_0628` | 2024-05-30 03:00 ~ 06-23 03:00 | 2024-06-21 07:00 ~ 06-22 07:00（不在本表内） | 完全落在窗内，距窗末约 20 小时 |
| `Wuhan_2025_0607` | 2025-05-09 00:00 ~ 06-02 00:00 | 2025-05-22 00:00 ~ 05-22 16:00（`Wuhan_2025_0522`） | 完全落在窗内，距窗末约 10 天 |

后果：`s1_pre` 取整窗 `median()`，窗内若有洪水，中位值会被拉向水体量级，`vv_diff = vv_post_c − vv_pre` 的绝对幅度被压缩，`sarFlood` 的六条阈值（尤其 `vv_pre > −15` / `vh_pre > −23`）会**系统性偏严**，这三场的淹水面积可能低于真实值。另四场（0628、0823、0719、0522）的默认前窗不含暴雨，不受影响——这恰好是三场手工窗原先要解决、现在被统一口径换掉的问题。

**连带改动清单**：
- 代码：删除 3 个事件对象里的 `preStart`/`preEnd` 两行及其上方注释（共 9 行）；`eventWindows` 的 `ev.preStart ? ... : ...` 分支保留（字段仍是合法入口，只是本版不用）。
- 文档：5.2 事件表「窗口特例」列改为「无；前窗用默认 24 天」、5.3 末段改写为「默认窗含 0621 退水期」的已知瑕疵说明、5.1 字段表的 `preStart`/`preEnd` 行补「本版均未使用」。

**验证**：`node --check` 通过；全文件 1480 CRLF / 0 LF-only / 无 BOM，76592 字节。静态核对：`code/pseudo_labels2.js` 内 `preStart:` / `preEnd:` 已只剩 `eventWindows` 返回值里的两处（第 369–370 行），事件表内 0 处。**未在 GEE 实跑**；各场的 `pre_window_utc` / `pre_days` 与由此引起的 `vv_offset_db`、`flood_area_km2` 变化都要重跑才知道，旧 A7 汇总表（3 场前窗为 21/21/20 天）与本版不同口径，**不能直接比较**。

### 【改动73】四类标签与 Final Label 默认关闭，新增「永久水体(JRC)」图层

| 项 | 改动前 | 改动后 |
|---|---|---|
| 四类标签层 | 默认打开 | **默认关闭**（`Map.addLayer` 第 4 个参数 `false`） |
| ` Final Label` 层 | 默认打开 | **默认关闭** |
| 永久水体层 | 无 | 新增 ` 永久水体(JRC)`，紫色掩膜，位于 ` MNDWI` 与 ` Samples` 之间 |
| Map 图层总数 | 11 层 | **12 层** |
| `buildEvent` 返回值 | 无 `permanentWater` | 新增 `permanentWater` 键 |

**为什么关掉分类层**：四类标签与 `Final Label` 都是不透明的分类色块（`selfMask()` 后只有命中像元有值），在图层列表里位于影像层之上，一打开就把整幅底图盖住。这与此前"真彩色看起来是黑白"是同一类问题——不是图层算错，而是上层不透明图层把它挡住了。默认关闭后，选定事件先看到 S1/S2 影像本身；需要核对分类时在图层面板逐个勾开。

**为什么加永久水体层**：`permanentWater = jrc.gt(PERMANENT_WATER_TH)`（`code/pseudo_labels2.js:839`，JRC `occurrence > 90`）是标签的排除项——`highConfidenceFlood` / `highConfidenceNonFlood` / `mediumConfidenceNonFlood` 都带 `.and(nonPermanentWater)`，即江、湖、水库等常水体既不算洪涝也不算非洪涝，`label` 里是无效值。此前这个排除项是隐式的，出图时看不到"哪片水是被排除掉的"，容易被误认为漏检。单独叠一层就能直接对照。

**为什么放在 ` MNDWI` 之后**：永久水体层要压在最上层才有对照意义（它是掩膜，稀疏、透明区域大，不会挡视野）；放在 ` S1 Pre VV` 与 ` S2 真彩色` 之间则会被后挂的影像层盖住。

**为什么用 `selfMask()`**：`permanentWater` 是 `jrc.gt(...).unmask(0)` 得到的 0/1 二值图，直接 `addLayer` 会把 0 值也画成有值像元（整幅染色）。`selfMask()` 把 0 值掩掉，只留命中像元。

**连带改动清单**：
- 代码：`buildEvent` 返回值在 `mndwi` 之后新增 `permanentWater: permanentWater`；`addEventLayers` 五个分类层各加第 4 个参数 `false`、新增一个 `Map.addLayer(out.permanentWater.selfMask(), ...)`，函数头注释「11 层」改「12 层」并加两行说明。
- 文档：8.18 返回值表加 `permanentWater` 行、8.17 与 11.1 的「11 个图层」改「12 个」、11.2 标题改「12 个图层」并在四类标签与 `Final Label` 行标注「默认关闭」、新增 ` 永久水体(JRC)` 行、第 14 节差异表「Map 图层」行改 12 层并写明默认关闭。

**验证**：`node --check` 通过；`code/pseudo_labels2.js` 1490 行 / 全 CRLF（`grep -c $'\r'` = 1490 = `wc -l`）。**未在 GEE 实跑**；五个分类层默认关闭后地图首屏能否正常显示影像、永久水体层的位置与配色是否合适，要在 Code Editor 里看一次确认。

### 【改动74】事件表按新分档扩展到 10 场（A 档 9 + A′ 档 1），S2 后窗改为 7 天

| 项 | 改动前 | 改动后 |
|---|---|---|
| 暴雨事件数 | 7 场 | **10 场**（A 档 9 + A′ 档 1） |
| 事件清单 | 2020_0628 / 2020_0705 / 2021_0823 / 2023_0719 / 2024_0628 / 2025_0522 / 2025_0607 | 新增 `Wuhan_2019_0620`、`Wuhan_2023_0618`、`Wuhan_2024_0621`，其余 7 场不动 |
| `S2_POST_PAD_DAYS` | 5 | **7** |
| `S1_POST_PAD_DAYS` | 5 | 5（不变） |
| 越界自检命中 | 0 处 | **2 处**（刻意保留） |
| `S2_TAIL_DIAG` 命中 | 0 场 | 2 场 |

**为什么改**：`doc/2016_2025_事件报道汇编.md` 第 2.3 节在改用「事件结束时刻」为锚点、并把 S2 后窗放宽到 7 天后重新分档，A 档从 5 场变为 9 场、A′ 档从 2 场变为 1 场（`Wuhan_2024_0621` 在本窗内出现了 1 景 L2A，从 B 档升入 A′）。事件表停留在旧的 7 场版本会与 2.3 节的档位对不上。

**为什么 S2 用 7 天而 S1 仍 5 天**：光学重访 5 天，只给 5 天常常一景都落不进来；7 天是「至少含两个过境相位」的下限，更长的窗口则会把退水期的干燥地表卷进峰值并集。SAR 的重访是 12 天，5 天窗里有无景完全由轨道相位决定，拉长到 7 天并不能可靠多拿到一景，所以 S1 不动。两个跨度不同，`s1_valid_cover` 与 `s2_cover_valid_frac` 因此不可相互折算。

**新增三场的取值**：

| 事件 | 时段（北京时） | `rainRefMM` | 档位 | 影像条件（汇编 2.3 节） |
|---|---|---|---|---|
| `Wuhan_2019_0620` | 06-20 19:00 ~ 06-21 07:00 | 208 | A | S1 2 景；S2 L2A 11 景（06-22/24/27） |
| `Wuhan_2023_0618` | 06-18 18:00 ~ 06-19 06:00 | 224 | A | S1 2 景；S2 L2A 2 景（06-21），压 A 档下限 |
| `Wuhan_2024_0621` | 06-21 07:00 ~ 06-22 07:00 | 137.9 | A′ | S1 2 景；S2 L2A 仅 1 景（06-27），L1C 2 景 |

`Wuhan_2024_0621` 的 `rain` 取汇编 2.1 判定表的最新口径（11 站大暴雨、119 站暴雨；长青街 137.9 mm，气象局另一口径 143.5 mm），`rainRefMM` 取 137.9。该字段只进 `rainfall` / `rain_ref_mm` 两列，不参与窗口与标签计算。

**两处窗口重叠（刻意不截断）**：

| 前一场 | S2 后窗 | 后继场起点 | 重叠 |
|---|---|---|---|
| `Wuhan_2020_0628` | 2020-06-29 13:00 ~ 07-06 13:00 | `2020_0705` 07-05 06:00 | **1.3 天** |
| `Wuhan_2024_0621` | 2024-06-22 07:00 ~ 06-29 07:00 | `2024_0628` 06-28 03:00 | **1.2 天** |

选择「接受重叠、不加 `s2PostEnd`」的理由是让每场都拿满 7 天窗口；代价是同批像元会被两场各标一次，因此这两对事件不得分处训练集与验证集两侧，各自 `flood_area_km2` 也不得相加。`reportS2WindowOverlaps()` 会持续打印这 2 处命中，属预期输出，不是错误。

**连带改动清单**：
- 代码：新增 3 个事件对象（`Wuhan_2019_0620` 置于表首、`Wuhan_2023_0618` 置于 2023_0719 之前、`Wuhan_2024_0621` 置于 2024_0628 之前，保持时间升序）；`S2_POST_PAD_DAYS` 5 → 7 及其上方窗口注释重写；事件表头注释按新分档重写（7 场 → 10 场、9 场剔除清单与档位重标）；`S2_TAIL_DIAG` 说明改「2 场命中」；`eventWindows` 上方窗口规则、`s1postCol`/`getS2Collection` 的窗口注释、`SUMMARY_SELECTORS` 的 `s2_post_window_utc` 注释、`RUN_EVENT_NAMES` 与运行入口注释，场数与天数一并同步。
- 文档：第 1 节事件数、第 2 节耗时说明、4.4 参数表与两条论证、5.1 字段表两处「本版 10 场」、5.2 表改为 10 行、5.3 整节改写为「两场都收 + 窗口重叠说明」、第 6 节 `RUN_EVENT_NAMES` 行、8.6 尾段诊断、第 12 节 `_A7` 说明、第 14 节差异表四行、第 16 节已知局限第 1/2/5/6 条。

**验证**：`node --check` 通过；`code/pseudo_labels2.js` 1536 行 / 全 CRLF（`grep -c $'\r'` = 1536 = `wc -l`）。用假 `ee` 桩（`ee.Date` 返回带 `advance` 的对象）加载真实事件表跑 `eventWindows` 与 `reportS2WindowOverlaps()`：

- 暴雨 10 场 + 对照 2 场，事件名时间升序成立；
- 十场后窗（北京时，均自事件结束时刻起算；S1 5 天、S2 7 天）：2019_0620 S1 06-21 07:00~06-26 07:00 / S2 ~06-28 07:00；2020_0628 S1 06-29 13:00~07-04 13:00 / S2 ~07-06 13:00；2020_0705 S1 07-06 06:00~07-11 06:00 / S2 ~07-13 06:00；2021_0823 S1 08-24 08:00~08-29 08:00 / S2 ~08-31 08:00；2023_0618 S1 06-19 06:00~06-24 06:00 / S2 ~06-26 06:00；2023_0719 S1 07-20 07:00~07-25 07:00 / S2 ~07-27 07:00；2024_0621 S1 06-22 07:00~06-27 07:00 / S2 ~06-29 07:00；2024_0628 S1 06-28 12:00~07-03 12:00 / S2 ~07-05 12:00；2025_0522 S1 05-22 16:00~05-27 16:00 / S2 ~05-29 16:00；2025_0607 S1 06-09 00:00~06-14 00:00 / S2 ~06-16 00:00；
- 越界自检固定输出 2 处（即上表），与预期一致。
- **未在 GEE 实跑**；10 场的实际景数、`s2_cover_valid_frac`、`s2_qc_flag` 分布、面积均未产出，新增三场能否跑出可用标签需上线后核对。

### 【改动75】尾段诊断加空集合守卫，修复 `Got 0 and 1` 报错

**改动前后**：

| 位置 | 改动前 | 改动后 |
|---|---|---|
| `buildEvent` 4.5b 的 `tailHeadValid` / `tailValid` | 直接 `map(s2ValidBand).select('S2_Valid').max().unmask(0).gt(0)` | 先判 `size().getInfo() > 0`，为空时用 `ee.Image(0).rename('S2_Valid').gt(0)` 顶替 |

**报错现象**：运行到 4.5b 时抛

```
Line 826: Image.unmask: If one image has no bands, the other must also have no bands. Got 0 and 1.
```

**根因**：`ImageCollection.max()`（以及 `median()` / `mean()`）在空集合上不报错，静默返回一张**零波段**影像；随后的 `.unmask(0)` 要求两侧波段数一致，左侧 0 波段、右侧常量 `0` 是 1 波段，于是断言失败。错误因此被推迟到 `unmask` 才暴露，指向的行号也是 `ee.Image.cat` 那一行，而不是真正产生空集合的两行。

**触发条件**：本场 S2 后窗伸进后一场暴雨（`s2WindowOverlapHits(ev)` 非空）**且**被切出来的尾段区间 `[后一场起点, 本窗终点)` 内一景都没有。当前 10 场里唯一满足的是 `Wuhan_2024_0621`——7 天窗内 L2A 仅 `06-27 11:09` 一景，全部落在头段；尾段只有 1.2 天，而 S2 重访约 5 天，必然为空。`Wuhan_2020_0628` 虽然也命中越界自检，但尾段有 `07-06 11:19`（L2A×4），不会报错。

**为什么不是数据缺失**：窗口内确实有影像（汇编 2.3 节 `#16` 也记着 L2A `06-27 11:09×1`），缺的是「被后一场占用的最后一小段」。空尾段本身是决策诊断希望看到的结论（截断不会损失光学证据），属于正常输入，不是异常。

**为什么用 `ee.Image(0)` 而不是跳过整段诊断**：置零后 `n_tail = 0`、`n_tail_excl = 0`、`tailExclShare = 0`，打印自然落到「结论：可以截」，语义正好正确；跳过则连「本场尾段无景」这个信息也一并丢掉。

**代价**：每场多两次 `size().getInfo()` 同步请求，且只在命中越界自检的 2 场里执行，影响可忽略。

**同类缺口的处置**：`buildEvent` 4.5 的 `s2Valid = s2IdxCol.select('S2_Valid').max().unmask(0).gt(0)` 也有同样风险——S2 整窗全空时 4.3 节只 `print` 警告、不 `return`，仍会走到该行撞同一个断言。已在【改动76】中一并加上守卫，见 8.5 节「空集合守卫」。

**连带改动清单**：
- 代码：`code/pseudo_labels2.js` 4.5b 两处 `max()` 加 `size()` 守卫并各补 4 行注释说明成因；文件 1536 → 1542 行，仍全 CRLF。
- 文档：本节（8.6）新增「空集合守卫」段；本改动记录。

**验证**：`node --check` 通过；`grep -c $'\r'` = `wc -l` = 1542（全 CRLF）。**未在 GEE 实跑**，`Wuhan_2024_0621` 是否顺利走完并打印「结论：可以截」待回归确认。

### 【改动76】4.5 光学合成的空集合守卫

【改动75】修的是 4.5b 尾段诊断里的两处 `max().unmask(0)`；同一类缺口在 4.5 节的光学合成里还有一处，本轮一并补上。

| 位置 | 改动前 | 改动后 |
|---|---|---|
| `s2Idx` | `((S2_INDEX_STAT === 'median') ? s2IdxCol.median() : s2IdxCol.max()).clip(roi)` | 先判 `s2Any`，为假时用 `ee.Image(0)` 占位 |
| `s2Valid` | `s2IdxCol.select('S2_Valid').max().unmask(0).gt(0).rename('S2_Valid')` | 同上，为假时 `ee.Image(0).rename('S2_Valid').gt(0)` |
| `ndvi` | `s2IdxCol.select('NDVI').median().clip(roi).rename('NDVI')` | 同上，为假时 `ee.Image(0).rename('NDVI')` |
| `mndwi` | `s2Idx.select('MNDWI').rename('MNDWI')` | 同上，为假时 `ee.Image(0).rename('MNDWI')` |

**`s2Any`** 的取值跟着选定的数据源走：`ev.s2Source` 强制 `L1C` → `avail.s2_l1c_count > 0`；强制 `L2A` → `avail.s2_sr_count > 0`；自动选择 → 两者取或。这一条很关键——若强制指定了 `L1C` 而本窗只有 L2A 景，`s2Col` 就是空集合，但「有 L2A」会让宽松判据误以为有数据、照样去取 `max()`。`s2TrueColor` 用的是同一个 `s2Any`。

**为什么整段都要守，而不是只守 `s2Valid`**：`s2Idx` 由 `s2IdxCol.max()`（或 `median()`）得到，空集合时是零波段影像，`mndwi = s2Idx.select('MNDWI')` 会先在 `select` 上失败；`ndvi` 走的是另一条 `median()`，同样为零波段。三者一荣俱荣，只守一处没有意义。

**为什么占位值全 0 是安全的**：`s2Valid` 全 0 时，`opticalFlood` / `opticalFloodVeg` 都被 `.and(s2Valid)` 压成假，`mndwiW = mndwi.updateMask(s2Valid)` 整幅无值 → `highNonFloodOptical` 为假，`mediumConfidenceFlood` / `mediumConfidenceNonFlood` 走 `s2Valid` 为假的分支。占位值本身不参与任何判定，只用于让影像对象具备正确的波段结构。

**触发条件**：`avail.s2_sr_count === 0 && avail.s2_l1c_count === 0`，即整窗一景 S2 都没有。当前 10 场窗内都有 S2 景，属潜伏路径；4.3 节对这种情况只 `print` 警告、不跳过事件，所以守卫必须留在 4.5 内。

**连带改动清单**：
- 代码：`code/pseudo_labels2.js` 4.5 节新增一个 `s2Any` 布尔量与四段条件表达式（`s2Idx` / `s2Valid` / `ndvi` / `mndwi`），并把 `s2TrueColor` 原来那条独立判据也并到 `s2Any`；各配 2~4 行注释；文件 1542 → 1560 行，仍全 CRLF。
- 文档：8.5 节新增「空集合守卫（必须保留）」段；【改动75】的「已知未修」改为指向本节。

**验证**：`node --check` 通过；`grep -c $'\r'` = `wc -l` = 1560（全 CRLF）。**未在 GEE 实跑**，正常 10 场结果应与改动前逐像元一致（`s2Any` 恒为真时不进入占位分支）。

### 【改动77】新建 `code/preprocess2.js`：SAR + 光学特征统一重采样到 30 m 并导出为 GEE 资产

本版不再做标签/抽样，只把每场的特征层落成可复用的影像资产，供后续建图与训练直接 `ee.Image('projects/...')` 引用。

| 项 | 内容 |
|---|---|
| 新文件 | `code/preprocess2.js`（由 `code/pseudo_labels2.js` 整份复制改造，1560 → 1566 行，全 CRLF） |
| 统一格网 | `PRE_CRS = 'EPSG:32650'`（UTM 50N）、`PRE_SCALE = 30` |
| 输出波段 | 15 个：`VV, VH, VV_pre, VH_pre, VV_diff, VH_diff, VV_post_c, VH_post_c, VV_ratio, NDVI, MNDWI, DEM, slope, S2_Valid, s1Valid` |
| 资产路径 | `projects/studied-glow-475306-v5/assets/wuhan_features/<事件名>_p24_s5s7` |
| 导出方式 | `Export.image.toAsset`（全文件唯一一处影像导出），`scale: PRE_SCALE`、`crs: PRE_CRS`、`maxPixels: 1e13` |

**为什么按「一个事件一份多波段影像」而不是「一个特征一份影像」**：`ee.Classifier.train()` 的输入是 `(features, class)`，features 必须是一张多波段影像；按特征拆成 14 张资产每次训练都要手工 `cat` 回去，且波段对齐/投影对齐全靠调用方保证。合成层（`s1_pre`/`s1_post`/`s2TrueColor` 等）是显示用的，不进资产。

**为什么必须显式 `reproject` 而不是只在 `Export` 里写 `scale`**：资产落盘时的重采样与 `Export` 参数的交互不在本地可控范围内，而下游抽样、出图若各自重采样会产生亚像元错位，同一个「样本点」在两张图上对应不同地物。统一在服务端先 `reproject` 一次，后续所有引用都继承同一格网。

**重采样算子分两类**（4.11b）：

| 类 | 波段 | 算子 | 理由 |
|---|---|---|---|
| 连续量 | `VV, VH, VV_pre, VH_pre, VV_diff, VH_diff, VV_post_c, VH_post_c, VV_ratio, NDVI, MNDWI, DEM, slope`（13 个） | `resample('bilinear')` | 后向散射与指数是连续物理量，最近邻会在 10 → 30 m 时引入块状伪影 |
| 离散量 | `S2_Valid`、`s1Valid`（2 个） | `resample('nearest')` | 0/1 有效性带用双线性会在边界插出 0.37 这类无意义值，`>0` 判据随之中毒 |

**本栈保留原始掩膜，不加 `unmask(0)`**——这是与 `featureStack`（4.11，每波段 `.unmask(0)`）的关键区别。原 `featureStack` 把无观测抹成 0，导致 `NDVI = 0` 分不清「真的观测到 0」与「根本没有光学观测」；A10 样本表里 69.4% 的样本 `NDVI`/`MNDWI` 恒为 0 就是这条口径的直接后果（`S2_Valid = 0` 的 23,019 条全部为 0）。资产里改用原始掩膜，下游可以自行决定填充策略，而非被迫继承一个假的 0。

**为什么把 `VV_pre / VH_pre / VV_post_c / VH_post_c` 一并存进去**：阈值判定（4.7 的 `sarFlood`）用的是这四层，而 `featureStack` 只有 `VV/VH/VV_diff/VH_diff`，靠差值反推。若只存 `featureStack`，改阈值后无法在这份资产上复算标签，等于把「预处理产物」和「阈值口径」绑死。四层一并落盘后，资产与阈值解耦。

**资产 ID 带窗口参数 `p24_s5s7`**：改 `PRE_WINDOW_DAYS` / `S1_POST_PAD_DAYS` / `S2_POST_PAD_DAYS` 后产生的是新资产、不覆盖旧的，跨口径不会互相污染。影像属性同时写入 `event_id / storm_start_bj / storm_end_bj / pre_window_days / s1_post_days / s2_post_days / debias_mode / pre_crs / pre_scale`，从资产本身即可追溯到口径。

**未存的两个量**：`vv_offset_db` / `vh_offset_db`（逐场去偏偏移）不写进属性——服务端数值不便落成静态元数据；`VV_post_c` / `VH_post_c` 已是扣完偏移的成品，可直接对齐标签。

**体量估算**：30 m 下研究区约 953 万像元/场，15 波段约 570 MB/场（float32），10 场约 5.7 GB 未压缩。若配额吃紧，优先砍 `DEM`/`slope`（可从 `USGS/SRTMGL1_003` 随时重取）。

**代码位置**：`code/preprocess2.js:132-145`（`PRE_CRS`/`PRE_SCALE`/`PREPROCESS_BANDS`）、`:1101-1148`（4.11b `preCont`/`preDisc`/`preprocessStack`）、`:1524-1556`（第 7 节导出）。

---

### 【改动78】`code/preprocess2.js` 移除训练样本抽样与样本表导出

【改动77】只预处理的定位要求把抽样链整段拿掉。选择**删除**而非注释，理由是本文件是独立副本（`pseudo_labels2.js` 原样保留、随时可回切），注释掉的死代码只会让「这文件到底导不导出样本」这件事重新变得含糊；且被删的 34 行里含 3 处 `getInfo()` 阻塞调用，留着即使不执行也会让读者误判成本。

| 删除项 | 原位置（`pseudo_labels2.js`） | 处理 |
|---|---|---|
| `sampleImage`（`featureStack` + `label` + `conf`） | `:1069-1073` | 删除，位置换成 4.11b 预处理栈 |
| 4.13 抽样段（`nFloodC` / `nNonFloodC` / `stratifiedSample` / else 提示） | `:1099-1120` | 删除，保留 5 行「已停用」注释说明历史 |
| 样本属性 map + `samples.size().getInfo()` | `:1122-1134` | 删除 |
| 样本数 print | `:1139-1141` | 三行 print 去掉样本数 |
| `allSamples` 合并 | `:1411-1421` | 改为纯注释，不再合并 |
| `EXPORT_ALL` / `EXPORT_PER_EVENT` 两个 `Export.table.toDrive` | `:1529-1544` | 删除 |
| `summary.sample_count` / `status` 的抽样判定 | `:1198-1199` | `sample_count = null`、`status = 'OK'`（未跳过即已产出资产） |

**保留的部分**（有意为之）：

- `label` / `confFlood` / `confNonFlood`（4.10）整段保留。它们没有 `getInfo()`，GEE 的惰性求值下不导出就不产生算力成本；而 4.12 的 `counts`、4.14 的汇总行、4.15 的 S2 质控都依赖它们。
- `counts` 那一次 `reduceRegion`（4.12）保留，汇总 CSV 的 41 列由它撑起来。
- `SAMPLE_SCALE = 100` 保留且**仍在用**（计数、面积、去偏中值、稳定区中值的统计尺度）。
- `SAMPLE_POINT_SCALE` / `POINTS_PER_CLASS` / `SAMPLE_SEED` 保留定义并标注「本版未使用」，只为让运行参数块与 `pseudo_labels2.js` 逐行可比。

**汇总表仍导出**（`Wuhan_2016_2025_Flood_Preprocess_Summary`，`SUMMARY_SELECTORS` 41 列不变）：每场一行，记录窗口、S1/S2 景数、像元计数、面积、QC 标记、`n_flood_at_m35/m45` 与 `flood_sens_ratio`。它的作用是资产产出来后的**核对凭证**——资产里的 `VV_diff` 分布是否正常、面积是否与既有 A10 表同量级，靠这张表对。

**`Map` 面板同步调整**：去掉 `out.samples` 那层，新增两个默认关闭的校验图层 `VV_diff（30m 重采样）` 与 `S2_Valid（30m 重采样）`（`:1476-1480`），用于肉眼确认重采样后取值正常（无块状伪影、0/1 带不带小数）。

**验证**：`node --check code/preprocess2.js` 通过；`wc -l` = `grep -c $'\r'` = 1566（全 CRLF）；残留检查 `allSamples` / `nSamples` / `.samples` / `EXPORT_ALL` / `EXPORT_PER_EVENT` 计数均为 0，`sampleImage` / `stratifiedSample` 仅出现在注释里。用 `difflib` 逐行比对 `code/pseudo_labels2.js`：**原样保留 1401/1561 行 = 89.75%**，改动集中在 17 个差异块。**未在 GEE 实跑**——`Export.image.toAsset` 的配额、单场导出耗时、`wuhan_features` 目录的写权限均待首次运行确认。

### 【改动79】`code/preprocess2.js` 固化 30 m 尺度的依据说明

【改动77】把输出尺度定为 `PRE_SCALE = 30`。本改动只补注释与依据，**逻辑零改动**（`PRE_SCALE` 仍为 30，`PREPROCESS_BANDS` 内容不变）。

**为什么不是文献更常见的 10 m**：

1. **与已交付样本同尺度**。`code/pseudo_labels2.js:32` 的 `SAMPLE_POINT_SCALE = 30`，A10 的 33,149 个样本点即在 30 m 网格上抽取。资产取 30 m 时样本坐标与资产像元一一对应；取 10 m 则每个样本点只覆盖 1/9 个像元，样本表里的 `VV_diff` 与资产上的取值不再同源，等于作废已交付的样本表。
2. **10 m 的计算量不可行（已实测）**。单场 8,581 万像元 × 15 波段 ≈ 5.1 GB，10 场约 51 GB；`stratifiedSample` 在 10 m 上超时或 OOM。30 m 下单场 953 万像元、约 570 MB，已验证跑通（A10 即由此产出）。
3. **地物尺度匹配**。武汉内涝淹没斑块以 10² m 至 km 量级为主，30 m（900 m²/像元）不构成系统性漏检。**明确的局限**：10–20 m 宽的道路积水、城中村窄巷积水在 30 m 下被平滑，会低报，需在论文中列为局限而非回避。

**近五年文献口径对照**（SAR + 光学联合 flood mapping）：

| 做法 | 典型来源 | 分辨率 |
|---|---|---|
| S1+S2 联合，主流 | Miyun 2025 北京暴雨（*Front. Earth Sci.* 14:1805240） | 10 m（S2 的 20 m 波段上采样到 10 m；SRTM 30 m 仅作地形变量） |
| 基准数据集 | Sen1Floods11、Kuro Siwo、UrbanSARFloods | 10 m |
| 降采样控体量 | MMFlood、ETCI2021 | 20 m |
| DEM / 洪涝敏感性制图 | 各类敏感性研究 | 30 m |

即：30 m 在**淹没范围提取**里属少数派，正文不宜写成「按惯例取 30 m」，而应按「观测层用原始分辨率（S1 10 m、S2 10/20 m）计算后向散射差与水指数；建模与分析尺度取 30 m，与抽样尺度一致；面积统计取 100 m 网格」来表述，并把 10–20 m 地物的低估明确列为局限。

**可引用的先例**：MMFlood 与 ETCI2021 即把 10 m 的 Sentinel-1 降采样到 20 m，说明「为控计算成本而降采样」本身是被接受的做法；30 m 与之同族，只需在正文交代降采样的代价。

**代码改动**：`code/preprocess2.js:120-133`（`// ---- 预处理影像` 注释块）补入尺度依据与文献对照，并修正【改动76】遗留的措辞——离散量不再显式传 `nearest`，改由 `reproject` 按默认最近邻取值。

**验证**：`node --check code/preprocess2.js` 通过；行数 1434 → 1446（76185 → 77353 字节），行尾仍全 CRLF；`PRE_SCALE` 取值与 `PREPROCESS_BANDS` 15 波段列表均未改动。
