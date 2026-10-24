# `validation_review_v1.js` 说明文档

> 对应版本：2026-10-24（【改动53】`ndvi` 与 `mndwi` 解耦，NDVI 由「逐景 max」改为「逐景 median」，与 `validation_review_temp.js` 的【改动48】对齐；其前置版本为 2026-10-24【改动52】判读面板的「抽样层」行由无条件显示改为受 `REVIEW_HIDE_PSEUDO` 控制，修复盲判泄露；再前为 2026-10-23【改动51】NDVI 植被淹没分支并入 High Flood + 删掉第 3/4 版本差异层 + 删掉 `new_label` / `old_label` / `old_sar_flood` 新旧对照，分层由六层收敛为四层）
> 基线：从 `validation_review.js`（1973 行）复制而来，只在本文件上改动；`validation_review.js` 保持原样未动。
> 代码规模：**1957 行**，LF 行尾、无 BOM。**本文件不再登记 MD5**：脚本仍在迭代，逐次登记指纹只会制造过期信息；需要校验时以 `md5sum code_accuraccy/validation_review_v1.js` 现场计算为准。
> 同目录相关文件：`validation_review_说明.md`（原始版说明，六层口径）、`validation_review.js`（原始版代码）、`validation_points.js`（第一阶段）
> 判读数据：`csvdata/validation_points/Wuhan_validation_recollect_ref_fix.csv`（700 点批）、`csvdata/validation_points/Wuhan_validation_recollect_202123_ref_fix.csv`（385 点批）

---

## 1. 这个文件做什么

`validation_review_v1.js` 是**伪标签精度评价第二阶段的试验分支**——"目视判读工作台"，在 Google Earth Engine Code Editor 里运行。它与 `validation_review.js` 做同样四件事：

1. 复用主脚本的标签生成代码，为每场事件算出证据图层；
2. 生成一批**待判读点**（本分支按**四层**分层抽样）；
3. 提供面板，逐点看遥感证据、盲判 Flood / Non-Flood / Uncertain，并记录 `confidence`；
4. 把判读结果导出成 CSV（`reference` + `confidence`），供本地现算精度。

**本分支与原始版的唯一实质差别，是判洪规则本身宽了一点**：

- 原规则的 High Flood 光学背书是 `mndwi > 0.2`（`opticalFlood`）。植被覆盖的淹没区水面被冠层遮挡，MNDWI 常常低于 0.2 甚至为负，这类像元在原始版里进不了 High Flood，只能掉到 `label = −1`（掩膜未定）——这就是判读中发现"目视是 flood、MNDWI 很低但 NDVI 很高"的那批点。
- 本分支增加 `opticalFloodVeg = (MNDWI ≤ 0.2) ∧ (NDVI ≥ 0.3)`，与 `opticalFlood` 取并集得到 `opticalFloodUsed`，作为 High Flood 的光学条件。
- 规则宽了，原第 3/4 层（`cut_prewater` / `cut_postweak`，即"旧规则判洪、新规则不判洪"的版本差异层）就失去了参照意义——它们回答的是"四条绝对阈值砍掉了什么"，而这个问题在 `VH_PRE_NONWATER_TH` 标定、NDVI 分支落地之后已经有答案。本分支把这两层**整层删除**，连带删掉 `new_label` / `old_label` / `old_sar_flood` 三列整套新旧对照。

**作用范围严格限定在 High Flood**：`mediumConfidenceFlood` 走 `s2Valid.not()`（窗口内无 S2），按构造没有光学数据，不受影响。

**本文件不是 Node 脚本**：依赖 `ee.*` / `Map.*` / `ui.*` / `Export.*`，本地只能 `node --check`，必须到 Code Editor 里 Run。

---

## 2. 本分支改了什么（一表看完）

| 位置 | 原始版 | 本分支（`validation_review_v1.js`） |
| --- | --- | --- |
| `:71` | 无 | **新增** `var NDVI_VEG_FLOOD_TH = 0.3;` |
| `:980-984` | 只有 `opticalFlood` | **新增** `opticalFloodVeg` 与 `opticalFloodUsed = opticalFlood.or(opticalFloodVeg)`；`opticalFlood` 原样保留 |
| `:1010` | `highConfidenceFlood.and(opticalFlood)` | `.and(opticalFloodUsed)` |
| `:1138` | `missedByOptical` 用 `opticalFlood.not()` | 用 `opticalFloodUsed.not()`（被植被分支救回的像元不再算漏检） |
| 原 `validation_review.js:1113-1127` | 有 `oldSarFlood01` / `oldHighFlood01` / `oldMediumFlood01` / `oldFloodUsed` / `droppedByNewThr` / `preLooksWater` / `cutPreWater` / `cutPostWeak`、`newLabelBand` / `oldLabelBand` / `oldSarFloodBand` | **整块删除**（15 行 + 3 个 band）；v1 中该处 `:1112-1137` 仅剩 4.10b 注释块 |
| `:1143` | `samplable = knownArea.or(droppedByNewThr).or(missedByOptical)` | `samplable = knownArea.or(missedByOptical)` |
| `:1144-1150` | `stratum` 链 5 个 `.where()`（3/4/1/2/5） | 3 个 `.where()`：`highFlood01→1`、`mediumFlood01→2`、`missedByOptical→3` |
| `:1457-1462` | `REVIEW_STRATA` 六项 | **四项**：`0 nonflood` / `1 high_flood` / `2 medium_flood` / `3 missed_optical` |
| `:1468-1473` | `20/20/20/100/100/100` | `{nonflood:20, high_flood:20, medium_flood:20, missed_optical:100}`，每场最多 **160** 点 |
| `:1491-1499` | `REVIEW_SELECTORS` 27 列 | **24 列**（删 `new_label` / `old_label` / `old_sar_flood`） |
| `:1577` | `pseudo_label: f.get('new_label')` | `pseudo_label: sv.eq(1).add(sv.eq(2)).subtract(sv.eq(3))`，由 `stratum` 换算 |
| `:1706-1709` | `{min:0, max:5}` + 6 色 | `{min:0, max:3}` + 4 色 `['d9d9d9','2166ac','92c5de','f2b134']` |
| `:1793-1795` | 面板显示 `new_label` / `old_label` / `old_sar_flood` | 只显示 `stratum` 与 `pseudo_label`（【改动52】起整行都只在自查模式下出现） |
| `:1786-1796` | 「抽样层」行写在 `lines` 数组首行，不受 `REVIEW_HIDE_PSEUDO` 控制 | **【改动52】移到 `if (!REVIEW_HIDE_PSEUDO)` 块内用 `unshift` 插入**，与分层图层同一开关 |
| `:961-962` | `var ndvi = s2Idx.select('NDVI')`（随 `S2_INDEX_STAT='max'`） | **【改动53】`ndvi` 改取 `s2IdxCol.select('NDVI').median()`**，`mndwi` 不变，仍走 `s2Idx`（max） |

**未改动**：四条绝对阈值（−15 / −23 / −16 / −22）、两条相对阈值（−4.0 / −3.5）、`MNDWI_THRESHOLD = 0.2`、`SLOPE_LIMIT`、`STABLE_TOLERANCE`、`PERMANENT_WATER_TH`、`S2_MAX_CLOUD`、`S2_INDEX_STAT = 'max'`（**MNDWI 仍用它；NDVI 自【改动53】起不再跟随，见 6.2**）、`DEBIAS_MODE`、`S2_CLOUD_MASK = 'SCL_AND_QA60'`（`:181`）、`SAMPLE_SCALE = 100`、`REVIEW_SAMPLE_SCALE = 30`、`SAMPLE_SEED = 20260927`、`dropNulls: false`、`RUN_EVENT_NAMES`（`:500-503`，仍是 `2016_0630` + `2023_0719`）、`VALIDATION_EVENT_NAMES`（`:518-524`）、`eventSplit()`、`buildEvent` 其余全部逻辑、判读面板交互、导出文件名（`Wuhan_validation_reference` / `Wuhan_validation_review_sheet`）。

---

## 3. 新增规则：NDVI 植被淹没分支

### 3.1 为什么加

`MNDWI = (B3 − B11) / (B3 + B11)` 依赖水面在短波红外的强吸收。植被覆盖的淹没区，水面被冠层挡住，B11 不降反升，MNDWI 掉到 0 以下甚至更负——但目视影像上确实是淹水。这类像元在原始版里过不了 `mndwi > 0.2`，掉到 `label = −1`，于是判读结果里出现"我判 flood，但规则没判"的情况。

**这不是抽样误差，是规则缺漏**：实测两批已判读点里，目视判 flood 的点 `new_label = 0`（明确判非洪）的数量是 **0**，全部落在 `label = −1`（掩膜未定）——即规则没有把它们判成负类，而是没有判定。补规则就是把这些点从"未定"里捞出来。

### 3.2 判据为什么是 `MNDWI ≤ 0.2 ∧ NDVI ≥ 0.3`

```js
var NDVI_VEG_FLOOD_TH = 0.3;                                          // :71
var opticalFloodVeg = mndwi.lte(MNDWI_THRESHOLD)                      // :980-983
  .and(ndvi.gte(NDVI_VEG_FLOOD_TH))
  .unmask(0).and(s2Valid)
  .rename('Optical_Flood_Veg');
var opticalFloodUsed = opticalFlood.or(opticalFloodVeg);              // :984
```

- **`NDVI ≥ 0.3` 是开关**，不是连续权重。S2 有效子集内按 NDVI 分箱的真洪率在 0.3 处有明显跳变（`[0.2,0.3)` 17.4% → `[0.3,0.4)` 44.4%），0.4 / 0.5 之后增益饱和，所以门槛取 0.3 已够，往后调只减样本不加精度。
- **`MNDWI ≤ 0.2` 承接原规则的上界**，两者互补：`MNDWI > 0.2` 走原 `opticalFlood`，`≤ 0.2` 走植被分支，没有缝隙也没有重叠。
- **`MNDWI ≤ −0.3` 是强度而不是开关**：二维网格显示 `MNDWI` 门槛从 0.2 压到 −0.3 时精确率由 82% 平滑升到 95%，但没有拐点，所以没有把它做成第二道门槛（会白丢样本）。

### 3.3 为什么拆成 `opticalFloodUsed` 而不直接改 `opticalFlood`

`opticalFlood` 在原文件里被 4 处引用（`highConfidenceFlood` / `oldHighFlood01` / `missedByOptical` / `sensCommon`），直接改定义会牵连三处非目标逻辑：

| 位置 | 用途 | 是否该跟着变 |
| --- | --- | --- |
| `:1010` `highConfidenceFlood` | 目标 | **要变** |
| `:1138` `missedByOptical`（第 3 层定义） | 不跟着变会让新判洪的植被点同时满足层 1 与层 3，`stratum` 被写成 3（`where` 链里 `missedByOptical` 在后、优先级高），出现 `pseudo_label = 1` 但 `stratum = 3` 的矛盾行 | **要变** |
| `oldHighFlood01`（旧规则标签） | 本分支已整块删除 | 不适用 |
| `:1234` `sensCommon`（`DIAG` 分支诊断，`opticalFlood.or(s2Valid.not())`） | 历史 `DIAG` 表可比性 | **不该变**，保持 `opticalFlood` |

所以本分支保留 `opticalFlood` 原义、新增 `opticalFloodUsed` 只给前两处用。

### 3.4 实测效果（两批已判读点，用旧 `reference` 作真值）

| 事件 | 原始版 high_flood | 加植被分支后 | 新增点的真洪率 |
| --- | --- | --- | --- |
| `Wuhan_2016_0630` | 20 点 **100.0%** | 102 点 **98.0%** | 82 点里 79 真洪（96.3%） |
| `Wuhan_2023_0719` | 12 点 90.9% | 79 点 **65.2%** | 67 点里仅 35 真洪（**52.2%**） |
| `Wuhan_2023_0618` | 10 点 77.8% | 12 点 72.7% | 2 点 1 真洪 |
| `Wuhan_2020_0705` | 33 点 88.5% | 33 点 88.5% | 0 |
| `Wuhan_2021_0823` | 28 点 66.7% | 28 点 66.7% | 0 |

**两个事件的结论完全相反，机制是 S2 有效覆盖**：

- `2016_0630` 的 `s2_cover_valid_frac` 只有 **0.229**，MNDWI 低代表"观测不足、无法否定水体"，NDVI 高代表植被下的可能淹没 → 植被分支几乎全对（96.3%）。
- `2023_0719` 的覆盖是 **0.946**，MNDWI 低是可靠的"不是水"，NDVI 高只是作物长势好 → 植被分支一半是误报（52.2%）。

这条差异意味着**单靠光学无法把两个事件分开**。若要把 `2023_0719` 的误报压下去，必须在分支上加 SAR 侧加固条件（实测 `∧ SARmin ≥ 1` 可把新增点精确率提到 96.7% 且正类精确率不降；`∧ SARmin ≥ 2` 到 100%），但那属于下一轮改动，**本分支未加**。

> **【改动53】起本节数字已过期**：上表是 `ndvi` 跟随 `S2_INDEX_STAT='max'`（`:137`）时算的。改成逐景 median（`:961`）后 `NDVI` 取值整体下移（窗口内 18 景取中位而非取最大），`opticalFloodVeg` 的触发像元会减少，`2016_0630` / `2023_0719` 的 high_flood 点数与新增点真洪率都要重跑才能再引用。表内数字仅作为"植被分支加与不加"的历史对照保留。

---

## 4. 删除第 3/4 层：那些像元去哪了

**不是归入 0/1/2，而是退出判读样本。** 理由逐层核过：

- **进不了层 1/2**：它们恰恰是 `sarFlood01` 六条里 pre/post 四条绝对阈值没过的那批（实测未过组合：700 批层 3 的 190 点里 `VH_pre + VV_pre` 98 点、`VV_pre` 56、`VH_pre` 36；层 4 的 116 点里 `VH_post + VV_post` 70、`VV_post` 35、`VH_post` 11）。
- **进不了层 0**：`nonFloodUsed` 要求 `sarStable01`，即 `|VV_diff − 全 ROI 中位| < 1.5 dB`；这批点的 `VV_diff` 中位 −5.74、p95 −4.27，远超容差。
- **进不了层 3**：第 3 层要求 `sarFlood01` 成立，它们连六条都没过。

所以在新规则下它们就是 Unknown，这正是"新规则把它们挡在外面"的直接体现。**实测退出量**：700 批 606 → **300**（退出 306），385 批 337 → **189**（退出 148）。

**连带影响**：删层后 `stratum = 0` 的池子里会混进这批点（它们 `label` 仍是 −1，`label` 的 `knownArea` 掩膜定义没变），所以 **`stratum = 0` 不再严格等价于"干净的非洪涝"**。按 `pseudo_label = 0` 统计时要注意这一点。

---

## 5. 四层定义

| 值 | key | 定义 | `label` | `pseudo_label` |
| --- | --- | --- | --- | --- |
| 0 | `nonflood` | `nonFloodUsed`：`sarStable01 ∧ 非永久水 ∧ ¬sarFlood01 ∧ ¬highFlood01 ∧ ¬mediumFlood01 ∧ lowSlope`，有 S2 时还要 `opticalNonWater`（`MNDWI < 0`） | 0 | 0 |
| 1 | `high_flood` | `sarFlood01 ∧ opticalFloodUsed ∧ 非永久水 ∧ lowSlope` | 1 | 1 |
| 2 | `medium_flood` | `sarFlood01 ∧ ¬s2Valid ∧ 非永久水 ∧ lowSlope` | 1 | 1 |
| 3 | `missed_optical` | `sarFlood01 ∧ s2Valid ∧ ¬opticalFloodUsed ∧ 非永久水 ∧ lowSlope` | **−1（掩膜未定）** | −1 |

`stratum` 是 `ee.Image(0)` 起底 + `.where()` 链 + `.updateMask(samplable)`，默认值 0 就是第一层；`samplable = knownArea.or(missedByOptical)`。

**第 3 层的口径限定**：它问的是"S2 判非水是否否掉了真淹没"，不是"SAR 变化本身不成立"。如果该层真洪占比高，矛盾在光学项（`MNDWI_THRESHOLD`、S2 时相），**不要用它去推四条 S1 阈值的松紧**。另外它是固定配额的非随机分层抽样，且像元 `label = −1`、不在 `knownArea` 的混淆矩阵内，**加权口径未定前不能直接并入 Recall**。

**`pseudo_label` 由 `stratum` 换算**（`:1577`）：`sv.eq(1).add(sv.eq(2)).subtract(sv.eq(3))`——三个 `eq` 互斥，加法等价于查表：0→0、1/2→1、3→−1。这样就不再依赖任何 `new_label` 波段。

---

## 6. 参数总表

### 6.1 判识阈值（本分支未改）

| 参数 | 值 | 说明 |
| --- | --- | --- |
| `VV_THRESHOLD` | −4.0 dB | `:47` VV 后−前下降超过此值 |
| `VH_THRESHOLD` | −3.5 dB | `:48` VH 后−前下降超过此值 |
| `VV_PRE_NONWATER_TH` | −15 dB | `:58` 事件前非水 |
| `VH_PRE_NONWATER_TH` | **−23 dB** | `:59` 事件前非水（【改动42】由 −20 标定而来） |
| `VV_POST_WATER_TH` | −16 dB | `:60` 事件后为水 |
| `VH_POST_WATER_TH` | −22 dB | `:61` 事件后为水 |
| `MNDWI_THRESHOLD` | 0.2 | `:62` 光学水体阈值，也是植被分支的上界 |
| **`NDVI_VEG_FLOOD_TH`** | **0.3** | **`:71` 本分支新增**，植被淹没分支的 NDVI 下界 |
| `SLOPE_LIMIT` | 5° | `:72` |
| `STABLE_TOLERANCE` | 1.5 dB | `:73` SAR 稳定区容差 |
| `PERMANENT_WATER_TH` | 90% | `:74` JRC occurrence 永久水体阈值 |
| `S2_MAX_CLOUD` | 90% | `:75` S2 整景云量上限 |

### 6.2 窗口、去偏、云掩膜（本分支未改）

| 参数 | 值 | 说明 |
| --- | --- | --- |
| `PRE_WINDOW_DAYS` / `PRE_GAP_DAYS` | 24 / 5 天 | 事件前基线窗口、与事件开始的间隔 |
| `S1_POST_PAD_DAYS` / `S2_POST_PAD_DAYS` | 18 / 18 天 | S1 搜索窗口（合成恒为"最早一景 + 8 天"）、S2 后窗 |
| `S2_INDEX_STAT` | `'max'` | `:137` 逐景算 NDVI / MNDWI 后取时间维 max。**【改动53】起 NDVI 不再跟随此参数**：`ndvi` 恒取逐景 median（`:961`），此参数只作用于 MNDWI |
| `DEBIAS_MODE` | `'perImage'` | `:155` 逐景扣各自相对前窗基线的中位偏移 |
| `S2_CLOUD_MASK` | `'SCL_AND_QA60'` | `:181` 与主脚本【改动46】对齐；L1C 事件自动退回 QA60 |
| `S1_FILL_DB` | −50 | GRD 切片填充值，必须掩掉 |
| `DIAG` | `false` | `:161` 诊断开关；`sensCommon` 仍用 `opticalFlood`（非 `opticalFloodUsed`），保证历史 `DIAG` 表可比 |

### 6.3 抽样与事件范围

| 参数 | 值 | 说明 |
| --- | --- | --- |
| `SAMPLE_SCALE` | 100 m | `:78` 统计尺度（去偏中值、稳定区）；不用于判读点 |
| `REVIEW_SAMPLE_SCALE` | 30 m | `:92` 判读点抽样与分层直方图尺度 |
| `SAMPLE_SEED` | 20260927 | `:80` 分层抽样随机种子 |
| `dropNulls` | `false` | `:1562` **必须显式传**：`reviewImage` 的 `label` 带掩膜为 `knownArea`，层 3 按构造在外，默认 `true` 会整层剔掉 |
| `RUN_EVENT_NAMES` | 两场 | `:500-503` `Wuhan_2016_0630` / `Wuhan_2023_0719` |
| `VALIDATION_EVENT_NAMES` | 五场 | `:518-524` 决定 `split`（`valid` / `tune`），两场都在内故 `split` 全为 `valid` |

### 6.4 判读台配置

| 参数 | 值 | 说明 |
| --- | --- | --- |
| `REVIEW_HIDE_PSEUDO` | `true` | `:1437` 盲判模式，不显示伪标签、分层、置信度 |
| `REVIEW_JUMP_ZOOM` | 15 | `:1440` 跳到某点的缩放级别 |
| `REVIEW_AUTO_NEXT` | `true` | `:1441` 记录后自动跳下一点 |
| `EXPORT_BLANK_SHEET` | `false` | `:1442` |
| **`REVIEW_POINTS_PER_STRATUM`** | **20 / 20 / 20 / 100** | **`:1468-1473` 每场最多 160 点** |
| `REVIEW_STRATA` | 四项 | `:1457-1462` 顺序必须与 `stratum` 值 0..3 对齐，`STRATUM_NAMES`（`:1474`）由它 map 生成 |

---

## 7. 导出列（`REVIEW_SELECTORS`，24 列）

`:1491-1499` 实测：

| 组 | 列 |
| --- | --- |
| 标识 | `point_id`（`事件名_system:index`）、`event_id`、`split` |
| 分层 | `stratum`（0–3）、`stratum_name`、`pseudo_label`（由 stratum 换算） |
| 坐标 | `longitude`、`latitude` |
| 置信 | `conf_flood`、`conf_nonflood`（2 = High / 1 = Medium / 0 = 无） |
| 阈值输入 | `VV_pre`、`VH_pre`、`VV_post_c`、`VH_post_c` |
| SAR | `VV`、`VH`、`VV_diff`、`VH_diff`、`VV_ratio` |
| 光学与地形 | `NDVI`、`MNDWI`、`DEM`、`slope`、`S2_Valid` |

导出时追加 `reference` / `confidence` 两列，共 **26 列**。文件名（`description`）：`Wuhan_validation_reference`（`:1889`）；线下底表 `Wuhan_validation_review_sheet`（`:1624`）。

**相对原始版删掉的三列**：`new_label`（新规则标签，已由 `pseudo_label` 承接）、`old_label`（旧规则标签）、`old_sar_flood`（旧 SAR 候选）。旧版本对照已随第 3/4 层一并删除，这三列在新口径下没有可对照的对象。

---

## 8. 怎么用（GEE Code Editor）

1. 打开 `code_accuraccy/validation_review_v1.js`，**Run**。Console 会打印：
   - 每场的「判读分层像元数」（键应为 `0/1/2/3`，若某场没有 Medium 像元则键 `2` 缺失）；
   - 「判读事件与候选点数」与「【改动40】请求点数 vs 实际返回点数」两组字典——**两数应逐场相等**，不等说明有波段掩膜在筛点。
2. 面板左上角选事件，用「上一页 / 下一页 / 跳转」移动点位，当前点红圈高亮到 15 级。
3. 对着证据判读：
   - `S1 Pre VV` / `S1 Post VV`、`VV_diff`、`VH_diff`：事件前后是否成水；
   - `S2 RGB` / `MNDWI` / `NDVI`：光学是否有淹没证据（注意残云与植被遮挡）；
   - `JRC 永久水体`、`DEM`、`Slope`：排除常年水面与陡坡。
4. 点 **Flood (1) / Non-Flood (0) / Uncertain (-1)** 并选 `confidence`（2 / 1 / 0），自动跳下一点；点错用「撤销上一点」。
5. 判完点 **导出判读结果 CSV**，再到 **Tasks 面板点 RUN** 才真正导出到 Drive。
6. 若要自查（开卷看分层），把 `REVIEW_HIDE_PSEUDO` 改成 `false`，会多出「判读分层」图层（4 色）与面板首行的「抽样层 · stratum」以及末行的 `pseudo_label` 自查摘要。

**注意**：Code Editor 每次 Run 都重置脚本状态，判读结果只存在内存里，必须在一次会话内判完并导出；判不完就按事件分批（改 `RUN_EVENT_NAMES` 点名几场）。

---

## 9. 判读口径与注意事项

1. **盲判**：默认不显示伪标签、分层与置信度。分层层名也只在自查模式下出现（【改动52】修复——此前它在面板首行无条件显示，而层号本身就是伪标签）。
2. **`reference` 含义**：1 = Flood，0 = Non-Flood，−1 = Uncertain。这是阈值调整与精度评价的唯一真值来源。
3. **`confidence` 含义**：2 = 高可信、1 = 一般可信、0 = 无法判断。"无法判断"不等于"判断错了"，统计时单列一档。
4. **`label = −1` 与 `reference = −1` 不是一回事**：前者是伪标签掩膜未定（第 3 层全部如此），后者是没判读或判不了。核算时分别报数。
5. **`pseudo_label` 不再是独立波段**：它由 `stratum` 换算（0→0 / 1,2→1 / 3→−1），所以 `stratum` 与 `pseudo_label` 恒一致，不会出现原始版里 `new_label = 1` 但 `stratum = 5` 那种矛盾行。
6. **判读顺序即层序**：非洪涝 → High → Medium → 漏检候选。第 4 层是唯一带漏检信号的层，建议优先判完。
7. **不要拿旧口径的点当本分支的答案**：两批已判读点（700 点、385 点）是在六层口径下抽的，层归属已变（700 批漂移 106/700、385 批漂移 114/385），只能借 `reference` 值做迁移分析，不能直接当本分支的分层统计。

---

## 10. 实测数据（两批已判读点，按本分支四层重算）

| 层 | 700 批 n / 有效 / 真洪率 | 385 批 n / 有效 / 真洪率 |
| --- | --- | --- |
| 0 `nonflood` | 40 / 40 / **0.0%** | 60 / 60 / **0.0%** |
| 1 `high_flood` | 181 / 169 / **84.6%** | 73 / 61 / **77.0%** |
| 2 `medium_flood` | 26 / 24 / **87.5%** | 39 / 36 / **77.8%** |
| 3 `missed_optical` | 53 / 48 / **29.2%** | 17 / 11 / **72.7%** |
| 可抽样合计 | **300** / 700 | **189** / 385 |

层 1 里分别有 149 点（700 批）/ 2 点（385 批）是被植被分支从原第 5 层救回的。两批第 3 层真洪率差得很大（29.2% vs 72.7%），同样是 S2 覆盖差异所致，外推要谨慎。

> **【改动53】起本节数字已过期**：这两批已判读点是在 `NDVI = 逐景 max` 口径下归层的，`ndvi` 改成 median 后层归属会重新漂移，上表须用新口径重算，不能与前表直接比较。

---

## 11. 已知限制与待办

| 级别 | 事项 | 说明 |
| --- | --- | --- |
| 必须 | **本分支未在 GEE 实跑** | 只做了静态检查（`node --check` 通过、已删变量在非注释代码里引用数全 0、`REVIEW_SELECTORS` 24 项、`REVIEW_STRATA` 值 0..3）。Run 后须核对分层直方图的键恰为 `0/1/2/3`，以及两组请求/返回点数逐场相等 |
| 必须 | **`NDVI` 口径已改，全部实测数字待重跑** | 【改动53】把 `ndvi` 由逐景 max 改为逐景 median（`:961`），`opticalFloodVeg` 的触发量随之变化，3.4 节与 10 节的实测表均不再代表当前代码 |
| 必须 | **植被分支在光学充足事件上误报率高** | `2023_0719`（S2 覆盖 0.946）新增点真洪率仅 52.2%，把该场 high_flood 精确率从 90.9% 压到 65.2%（NDVI=max 口径下的数字，median 后须重测）。要压住须加 SAR 侧加固条件（`SARmin ≥ 1` 实测可到 96.7% 且正类精确率不降），本分支**尚未加** |
| 必须 | **主脚本未同步** | `code/pseudo_labels1.js` 仍是 `mndwi > 0.2` 单条件，本分支的植被分支只在判读台生效。两处口径不一致，判读结论不能直接回填主脚本重跑 |
| 注意 | **删层后 `stratum = 0` 不再纯净** | 原 3/4 层退出样本后，其像元的 `label` 仍为 −1，但会出现在 0 层池里。按 `pseudo_label = 0` 统计时须剔除 `label = −1` |
| 注意 | **第 3 层不能直接并入 Recall** | 固定配额的非随机分层抽样，且像元 `label = −1`、不在 `knownArea` 混淆矩阵内，加权口径未定 |
| 注意 | **30 m 聚合同像元级阈值的差距** | 导出的 `VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` 是 30 m 聚合值，而四条阈值是像元级的；用于标定不能直接回填 |
| 注意 | **配额变更后同 seed 不复现旧点** | `REVIEW_POINTS_PER_STRATUM` 由 `20/20/20/100/100/100` 改为 `20/20/20/100`（层数变了），`stratifiedSample` 不保证包含旧点，旧批判读点须整批作废 |
| 参考 | 两批已判读点的层漂移 | 700 批 106/700（15.1%）、385 批 114/385（29.6%），明细见 `csvdata/validation_points/` 下的对照分析 |

---

## 12. 变更记录

| 日期 | 内容 |
| --- | --- |
| 2026-10-23 | 【改动51】从 `validation_review.js`（1973 行）复制出 `validation_review_v1.js` 并改造为**四层 + NDVI 植被分支**版本：①`:71` 新增 `NDVI_VEG_FLOOD_TH = 0.3`；②`:980-984` 新增 `opticalFloodVeg`（`MNDWI ≤ 0.2 ∧ NDVI ≥ 0.3`）与 `opticalFloodUsed = opticalFlood ∨ opticalFloodVeg`，`opticalFlood` 原义保留；③`:1010` High Flood 光学条件改用 `opticalFloodUsed`；④`:1138` `missedByOptical` 同步改用 `opticalFloodUsed.not()`，避免同一像元既算判洪又算漏检；⑤**删除**原第 3/4 层及其整套新旧对照（`oldSarFlood01` / `oldHighFlood01` / `oldMediumFlood01` / `oldFloodUsed` / `droppedByNewThr` / `preLooksWater` / `cutPreWater` / `cutPostWeak`、`newLabelBand` / `oldLabelBand` / `oldSarFloodBand` 共 15 行 + 3 个 band）；⑥`samplable = knownArea.or(missedByOptical)`；⑦`stratum` 链收敛为四层；⑧`REVIEW_STRATA` 六项 → 四项（`missed_optical` 值 5 → 3）；⑨配额 `20/20/20/100/100/100` → `20/20/20/100`，每场 360 → 160；⑩`REVIEW_SELECTORS` 27 → **24 列**（删 `new_label` / `old_label` / `old_sar_flood`）；⑪`pseudo_label` 改由 `stratum` 换算（0→0 / 1,2→1 / 3→−1）；⑫分层图层 `max:5`+6 色 → `max:3`+4 色；⑬面板自查行去掉三列；⑭文案全面由「六层」改「四层」。**原 3/4 层像元不归入 0/1/2 而是退出样本**（实测 700 批退出 306、385 批退出 148），理由是该批像元过不了六条阈值、也进不了 `sarStable01` 的非洪条件。文件 1973 → 1945 行，`node --check` 通过。**未在 GEE 实跑**。本文档为新建。 |
| 2026-10-24 | 【改动52】**修复盲判泄露**：`updateCurrent()` 里「抽样层: xxx（stratum=N）」一行原写在 `lines` 数组首行（旧 `:1766-1767`），不受任何开关控制；而 `stratum` 值 1/2/3 分别就是 high_flood / medium_flood / missed_optical，等于把伪标签答案写在面板第一行，与已受 `REVIEW_HIDE_PSEUDO` 控制的分层图层口径分叉。①`:1765` 从 `lines` 数组删掉该行及其注释；②`:1786-1796` 在 `if (!REVIEW_HIDE_PSEUDO)` 块内用 `lines.unshift(...)` 插回，`unshift` 置于 `push` 之前以保持「抽样层 → 6 行证据 → 自查摘要」的渲染顺序。**只改 UI 字符串，不碰任何计算**：`REVIEW_SELECTORS`、`r.props` 取数路径、判读记录、点位与导出 26 列全部不变；`stratumName()`（`:1474-1480`）保住唯一调用点，无死代码；不新增常量。盲判下面板少首行，自查模式下逐行与改动前一致。文件 1945 → 1949 行，`node --check` 通过。**未在 GEE 实跑**。 |
| 2026-10-24 | 【改动53】**NDVI 与 MNDWI 解耦**：`var ndvi = s2Idx.select('NDVI')` 改为 `var ndvi = s2IdxCol.select('NDVI').median().clip(roi)`（`:961`）。原写法让 NDVI 跟着 `S2_INDEX_STAT='max'`（`:137`）走，18 天窗口内逐景取最大会把长势最好的那一景的 NDVI 当成全窗代表，在植被分支里系统性抬高 `opticalFloodVeg`；且与 `code_accuraccy/validation_review_temp.js:961`（【改动48】）不同口径，判读台 NDVI 与两批固定点重采 CSV 的 `NDVI` 列不可比。①只改 `ndvi` 一行，`mndwi` 仍走 `s2Idx`（max），`S2_INDEX_STAT` 常量不动；②`opticalFlood`（`mndwi > 0.2`）不受影响，只有 `opticalFloodVeg`（`mndwi ≤ 0.2 ∧ ndvi ≥ NDVI_VEG_FLOOD_TH`）随之变化，因而 High Flood → `label` / `stratum` / 直方图会变，**该变化是预期内的，须重跑比对**；③`ndvi` 的其余消费者全部自动跟随、无需逐处改：`opticalFloodVeg`（`:981`）、`stratumHist` 的 `ndvi.unmask(0)` 参与 30 m 直方图（`:1175`）、导出列 `NDVI`（`:1498`，取自 `REVIEW_SELECTORS`）、证据图层（`:1692`）。文件 1949 → 1957 行（+8 行注释），LF 行尾、无 BOM，`node --check` 通过。**未在 GEE 实跑**。3.4 节与 10 节的实测数字仍是 NDVI=max 口径下得出的，改动后须重测。 |
