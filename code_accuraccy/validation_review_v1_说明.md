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
| `:1190` | `missedByOptical` 用 `opticalFlood.not()` | 用 `opticalFloodUsed.not()`（被植被分支救回的像元不再算漏检） |
| 原 `validation_review.js:1113-1127` | 有 `oldSarFlood01` / `oldHighFlood01` / `oldMediumFlood01` / `oldFloodUsed` / `droppedByNewThr` / `preLooksWater` / `cutPreWater` / `cutPostWeak`、`newLabelBand` / `oldLabelBand` / `oldSarFloodBand` | **整块删除**（15 行 + 3 个 band）；v1 中该处 `:1158-1189` 仅剩 4.10b 注释块 |
| `:1195` | `samplable = knownArea.or(droppedByNewThr).or(missedByOptical)` | `samplable = knownArea.or(missedByOptical)` |
| `:1196-1200` | `stratum` 链 5 个 `.where()`（3/4/1/2/5） | 3 个 `.where()`：`highFlood01→1`、`mediumFlood01→2`、`missedByOptical→3` |
| `:1524-1529` | `REVIEW_STRATA` 六项 | **四项**：`0 nonflood` / `1 high_flood` / `2 medium_flood` / `3 missed_optical` |
| `:1533-1538` | `20/20/20/100/100/100` | `{nonflood:50, high_flood:50, medium_flood:50, missed_optical:50}`，每场最多 **200** 点 |
| `:1543-1551` | `REVIEW_SELECTORS` 27 列 | **24 列**（删 `new_label` / `old_label` / `old_sar_flood`） |
| `:1629` | `pseudo_label: f.get('new_label')` | `pseudo_label: sv.eq(1).add(sv.eq(2)).subtract(sv.eq(3))`，由 `stratum` 换算 |
| `:1757-1760` | `{min:0, max:5}` + 6 色 | `{min:0, max:3}` + 4 色 `['d9d9d9','2166ac','92c5de','f2b134']` |
| `:1845-1847` | 面板显示 `new_label` / `old_label` / `old_sar_flood` | 只显示 `stratum` 与 `pseudo_label`（【改动52】起整行都只在自查模式下出现） |
| `:1838-1848` | 「抽样层」行写在 `lines` 数组首行，不受 `REVIEW_HIDE_PSEUDO` 控制 | **【改动52】移到 `if (!REVIEW_HIDE_PSEUDO)` 块内用 `unshift` 插入**，与分层图层同一开关 |
| `:961-962` | `var ndvi = s2Idx.select('NDVI')`（随 `S2_INDEX_STAT='max'`） | **【改动53】`ndvi` 改取 `s2IdxCol.select('NDVI').median()`**，`mndwi` 不变，仍走 `s2Idx`（max） |
| `:985` | `opticalNonWater = mndwi.lt(0).and(s2Valid)` | **【改动54】整条删除**，负类光学改为与 SAR 路径配对 |
| `:1055-1070` | 两类负类以 `sarStable01` 打头，High 列另 `and(opticalNonWater)` | **【改动54】改为 `negSarCore`（`pathPreWater ∨ pathPostNotWater`）+ High 列光学的路径配对** |

**未改动**：四条绝对阈值的**取值口径**（−15 / −23 / −15 / −23）——注意【改动56】只改负类两条路径**引用哪个常量**，【改动60】才动常量值本身（`VH_POST_WATER_TH` 由 −22 收紧到 −23），【改动61】把 `VV_POST_WATER_TH` 由 −16 放宽到 −15（同样动常量值，见 5.1 与 6.1）；两条相对阈值（−4.0 / −3.5）、`MNDWI_THRESHOLD = 0.2`、`SLOPE_LIMIT`、`STABLE_TOLERANCE`、`PERMANENT_WATER_TH`、`S2_MAX_CLOUD`、`S2_INDEX_STAT = 'max'`（**MNDWI 仍用它；NDVI 自【改动53】起不再跟随，见 6.2**）、`DEBIAS_MODE`、`S2_CLOUD_MASK = 'SCL_AND_QA60'`（`:181`）、`SAMPLE_SCALE = 100`、`REVIEW_SAMPLE_SCALE = 30`、`SAMPLE_SEED = 20260927`、`dropNulls: false`、`RUN_EVENT_NAMES`（`:500-503`，仍是 `2016_0630` + `2023_0719`）、`VALIDATION_EVENT_NAMES`（`:518-524`）、`eventSplit()`、`buildEvent` 其余全部逻辑、判读面板交互、导出文件名（`Wuhan_validation_reference` / `Wuhan_validation_review_sheet`）。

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
| `:1190` `missedByOptical`（第 3 层定义） | 不跟着变会让新判洪的植被点同时满足层 1 与层 3，`stratum` 被写成 3（`where` 链里 `missedByOptical` 在后、优先级高），出现 `pseudo_label = 1` 但 `stratum = 3` 的矛盾行 | **要变** |
| `oldHighFlood01`（旧规则标签） | 本分支已整块删除 | 不适用 |
| `:1286-1287` `sensCommon`（`DIAG` 分支诊断，`opticalFlood.or(s2Valid.not())`） | 历史 `DIAG` 表可比性 | **不该变**，保持 `opticalFlood` |

所以本分支保留 `opticalFlood` 原义、新增 `opticalFloodUsed` 只给前两处用。

### 3.4 实测效果（两批已判读点，用旧 `reference` 作真值）

| 事件                | 原始版 high_flood  | 加植被分支后          | 新增点的真洪率                 |
| ----------------- | --------------- | --------------- | ----------------------- |
| `Wuhan_2016_0630` | 20 点 **100.0%** | 102 点 **98.0%** | 82 点里 79 真洪（96.3%）      |
| `Wuhan_2023_0719` | 12 点 90.9%      | 79 点 **65.2%**  | 67 点里仅 35 真洪（**52.2%**） |
| `Wuhan_2023_0618` | 10 点 77.8%      | 12 点 72.7%      | 2 点 1 真洪                |
| `Wuhan_2020_0705` | 33 点 88.5%      | 33 点 88.5%      | 0                       |
| `Wuhan_2021_0823` | 28 点 66.7%      | 28 点 66.7%      | 0                       |

**两个事件的结论完全相反，机制是 S2 有效覆盖**：

- `2016_0630` 的 `s2_cover_valid_frac` 只有 **0.229**，MNDWI 低代表"观测不足、无法否定水体"，NDVI 高代表植被下的可能淹没 → 植被分支几乎全对（96.3%）。
- `2023_0719` 的覆盖是 **0.946**，MNDWI 低是可靠的"不是水"，NDVI 高只是作物长势好 → 植被分支一半是误报（52.2%）。

这条差异意味着**单靠光学无法把两个事件分开**。若要把 `2023_0719` 的误报压下去，必须在分支上加 SAR 侧加固条件（实测 `∧ SARmin ≥ 1` 可把新增点精确率提到 96.7% 且正类精确率不降；`∧ SARmin ≥ 2` 到 100%），但那属于下一轮改动，**本分支未加**。

> **【改动53】起本节数字已过期**：上表是 `ndvi` 跟随 `S2_INDEX_STAT='max'`（`:137`）时算的。改成逐景 median（`:961`）后 `NDVI` 取值整体下移（窗口内 18 景取中位而非取最大），`opticalFloodVeg` 的触发像元会减少，`2016_0630` / `2023_0719` 的 high_flood 点数与新增点真洪率都要重跑才能再引用。表内数字仅作为"植被分支加与不加"的历史对照保留。

---

## 4. 删除第 3/4 层：那些像元去哪了

**不是归入 0/1/2，而是退出判读样本。** 理由逐层核过：

- **进不了层 1/2**：它们恰恰是 `sarFlood01` 六条里 pre/post 四条绝对阈值没过的那批（实测未过组合：700 批层 3 的 190 点里 `VH_pre + VV_pre` 98 点、`VV_pre` 56、`VH_pre` 36；层 4 的 116 点里 `VH_post + VV_post` 70、`VV_post` 35、`VH_post` 11）。
- **进不了层 0**：`nonFloodUsed` 要求 `sarStable01`，即 `|VV_diff − 全 ROI 中位| < 1.5 dB`；这批点的 `VV_diff` 中位 −5.74、p95 −4.27，远超容差。（**改动54 后此条失效**：负类不再要求 `sarStable01`，改由两条绝对量级路径判定，这批像元会重新进入层 0，退出量须重跑。）
- **进不了层 3**：第 3 层要求 `sarFlood01` 成立，它们连六条都没过。

所以在新规则下它们就是 Unknown，这正是"新规则把它们挡在外面"的直接体现。**实测退出量**：700 批 606 → **300**（退出 306），385 批 337 → **189**（退出 148）。

> **【改动54】后本节只保留为历史对照**：负类已不再要求 `sarStable01`，改由「事件前是水 ∨ 事件后非水」两条绝对量级路径判定（`validation_review_v1.js:1080-1117`），原先"进不了层 0"的那批像元会有一部分重新进入层 0，退出量须重跑后才能再引用。上文 306 / 148 两个数字只代表**改动54 落地之前**的四层口径。

**连带影响**：删层后 `stratum = 0` 的池子里会混进这批点（它们 `label` 仍是 −1，`label` 的 `knownArea` 掩膜定义没变），所以 **`stratum = 0` 不再严格等价于"干净的非洪涝"**。按 `pseudo_label = 0` 统计时要注意这一点。

---

## 5. 四层定义

| 值   | key              | 定义                                                                                                                                   | `label`      | `pseudo_label` |
| --- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------ | -------------- |
| 0   | `nonflood`       | `nonFloodUsed`：`negSarCore ∧ 非永久水 ∧ ¬sarFlood01 ∧ ¬highFlood01 ∧ ¬mediumFlood01 ∧ lowSlope`；High 列另需与 SAR 路径配对的光学项（见 5.1）。`negSarCore = (事件前是水 ∨ 事件后非水) ∧ s1Valid`（【改动54】取代原 `sarStable01`） | 0            | 0              |
| 1   | `high_flood`     | `sarFlood01 ∧ opticalFloodUsed ∧ 非永久水 ∧ lowSlope`                                                                                    | 1            | 1              |
| 2   | `medium_flood`   | `sarFlood01 ∧ ¬s2Valid ∧ 非永久水 ∧ lowSlope`                                                                                            | 1            | 1              |
| 3   | `missed_optical` | `sarFlood01 ∧ s2Valid ∧ ¬opticalFloodUsed ∧ 非永久水 ∧ lowSlope`                                                                         | **−1（掩膜未定）** | −1             |

`stratum` 是 `ee.Image(0)` 起底 + `.where()` 链 + `.updateMask(samplable)`，默认值 0 就是第一层；`samplable = knownArea.or(missedByOptical)`。

**第 3 层的口径限定**：它问的是"S2 判非水是否否掉了真淹没"，不是"SAR 变化本身不成立"。如果该层真洪占比高，矛盾在光学项（`MNDWI_THRESHOLD`、S2 时相），**不要用它去推四条 S1 阈值的松紧**。另外它是固定配额的非随机分层抽样，且像元 `label = −1`、不在 `knownArea` 的混淆矩阵内，**加权口径未定前不能直接并入 Recall**。

**`pseudo_label` 由 `stratum` 换算**（`:1629`）：`sv.eq(1).add(sv.eq(2)).subtract(sv.eq(3))`——三个 `eq` 互斥，加法等价于查表：0→0、1/2→1、3→−1。这样就不再依赖任何 `new_label` 波段。

### 5.1 正类与两类负类的逐条对照

`stratum = 1/2`（洪涝两类）与 `stratum = 0`（非洪涝，含 High / Medium Non-Flood 两支）共用同一批 SAR 特征，差别集中在"水／非水的绝对量级"与光学两项。下表的"现状"列即当前 `validation_review_v1.js` 的实际代码。【改动54】已把负类由「SAR 相对稳定」改为两条互不约束的绝对量级路径（「事件前是水 / 事件后非水」，取或），下表已按落地后的代码更新。

**（【改动64】注：下表 VV 三处数值已按用户 2026-10-28 指定改为 −4.15 / −14.75 / −15.2，但 `validation_review_v1.js` 的对应常量仍是 −4.0 / −15 / −15，代码尚未同步——本节现在是"文档口径"，不是"代码现状"。同步前不得按本表数字复算或引用，见 6.1 与变更记录【改动64】。）**

| 条件        | High / Medium Flood（`:1010-1020`）                                                                                                    | High Non-Flood（`:1106-1109`）                                                                                                 | Medium Non-Flood（`:1114-1117`）                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| SAR 有观测   | `sarFlood01`（内含 `s1Valid`）                                                                                                           | `negSarCore` 内含 `s1Valid`                                                                                                    | 同左                                                |
| 相对变化      | `VV_diff < −4.15 ∧ VH_diff < −3.5`（**【改动64】** VV 由 −4.0 收紧至 −4.15；VH 仍 −3.5）                                                         | —（【改动54】删除，负类不再看相对量）                                                                                                         | —（同左）                                             |
| **事件前非水** | `VV_pre > −14.75 ∧ VH_pre > −23`（**【改动64】** VV 由 −15 收紧至 −14.75；VH 仍 −23）                                                            | —                                                                                                                            | —                                                 |
| **事件后为水** | `VV_post_c < −15.2 ∧ VH_post_c < −23`（**【改动64】** VV 由 −15 收紧至 −15.2；代码用去偏值，常量语义为 raw，见交接文档 `05判读台NDVI植被分支与阈值标定-2026-10-23.md` 4.5 节） | —                                                                                                                            | —                                                 |
| **事件前是水** | —                                                                                                                                    | `VV_pre < −14.75 ∧ VH_pre < −23`（raw；**【改动64】** VV 由 −15 收紧至 −14.75，与正类"事件前非水"同轴互补）                                          | 同左                                                |
| **事件后非水** | —                                                                                                                                    | `VV_post_c > −15.2 ∧ VH_post_c > −23`（去偏；**【改动64】** VV 由 −15 收紧至 −15.2，与正类"事件后为水"同轴互补；VH 仍 −23）                              | 同左                                                |
| 上述两行的组合   | **且**（两条都成立，陆面 → 水面）                                                                                                                 | **或**（任一成立）                                                                                                                  | **或**                                             |
| 光学        | `MNDWI > 0.2 ∨ (MNDWI ≤ 0.2 ∧ NDVI ≥ 0.3)`，隐含**窗口内有 S2**                                                                             | 与 SAR 路径配对：`pathPreWater ∧ MNDWI > 0.2` **或** `pathPostNotWater ∧ MNDWI < 0.2`（【改动58】post 侧由 `< 0` 改为 `< 0.2`），隐含**窗口内有 S2** | 不判 MNDWI / NDVI，但硬性要求**窗口内无 S2**（`s2Valid.not()`） |
| 非永久水      | `JRC occurrence ≤ 90%`                                                                                                               | 同左                                                                                                                           | 同左                                                |
| 低坡度       | `slope < 5°`                                                                                                                         | 同左（`NONFLOOD_REQUIRE_LOWSLOPE`，`:1119-1122`）                                                                                 | 同左                                                |

**两列逻辑不同，不要互相套用**：

- 洪涝类问的是"**从陆面变成水面**"：事件前够亮（非水）**且**事件后够暗（水），两个条件必须同时成立。
- 非洪涝类问的是"**没有新增洪涝**"，因此有两条互不约束的路径，取**或**：①事件前已经是水——本来就不是"新增"，事件后如何变化都不改变定性；②事件后没到水体量级——不论事件前是什么都不是洪涝。
- 非洪涝类两行的阈值历经四次调整，性质各不相同，不能当成同一种操作理解：**【改动56】起 pre/post 两侧不再同值，【改动60】把两侧 VH 统一到 −23，【改动61】把两侧 VV 统一到 −15，【改动64】又把 VV 拆回 pre −14.75 / post −15.2**。
  - `pathPreWater` 的 VV 门槛由 −16 对齐到 `VV_PRE_NONWATER_TH = −15`（**【改动64】后该常量改为 −14.75，下文的 −15 均指改动56 当时的值**）：这是**补死区**。正类"事件前非水"是 `VV_pre > −15`，旧负类"事件前是水"是 `VV_pre < −16`，`[−16, −15]` 这段宽 1 dB 两类都不认领；对齐后两类在同一轴严格互补。实测多进 34 点，真值全部为非洪，零代价。
  - 【改动56】`pathPostNotWater` 的 VH 门槛由 −22 放宽到 `VH_PRE_NONWATER_TH = −23`：这是**扩大覆盖面**。**（注：此条的"post 侧 VV 以 −16 精确互补、本无死区"已被【改动61】取代——【改动61】把 `VV_POST_WATER_TH` 也改成 −15，post 侧 VV 也一样是 −15 互补、无死区。）** VH 侧原以 −22 分界，改到 −23 之后 `VH_post_c ∈ (−23, −22]` 的像元也满足"事件后非水"，负类在 VH 轴扩大 1 dB。副作用是这批像元夹带真淹没——实测多进 16 点里含 3 点真值判洪。
  - 【改动60】`pathPreWater` 的 VH 门槛由 −22 收紧到 `VH_POST_WATER_TH = −23`（**常量值本身改了**，不再是"只换引用"）：pre 侧与正类"事件前非水 `VH_pre > −23`"在同一轴严格互补。此改动消除 VH 轴残留的 1 dB **重叠带**（原先 `VH ∈ (−23, −22)` 时正负两类同时成立），使正负互斥完全由 VV/VH 四条门槛共同保证，不再只靠 VV 轴兜住。代价是 385 批 10 点掉出可归类（正类层 6 点：`2021_0823_40/43`、`2023_0618_22/24/32/33`，其 `VH_post_c` 落在 (−23, −22]；负类层 4 点：`2020_0705_96`、`2021_0823_50/55`、`2023_0618_66`，其 `VH_pre` 落在 [−23, −22)），unknown 115 → 125。
  - 【改动61】`VV_POST_WATER_TH` 由 −16 放宽到 −15（**常量值本身改了**）：post 侧两支由此也统一到 −15，与 pre 侧对称，`VV_POST_WATER_TH` 与 `VV_PRE_NONWATER_TH` 同值。此后 VV / VH 两条轴、四条门槛全部以 −15 / −23 严格分界，正负两侧在两条轴上都互补。代价（离线复算，未在 GEE 实跑）：tune 385 unknown 125 → 110、可归类 260 → 275，正类变松同时负类变紧，18 点从 Unknown 进正类；口径 A F1 0.8780 → 0.8466（误报 20 → 29），valid 700 F1 0.9258 → 0.9153（召回 0.9811 → 0.9939、误报 22 → 29）。**（本条的"pre/post 同值 −15"已被【改动64】取代，见下条。）**
  - **【改动64】三条 VV 门槛改值（2026-10-28，用户指定；仅改本节表数值，代码未动）**：`VV_THRESHOLD` −4.0 → **−4.15**、`VV_PRE_NONWATER_TH` −15 → **−14.75**、`VV_POST_WATER_TH` −15 → **−15.2**；VH 两条（−3.5 / −23）与光学两项（`MNDWI_THRESHOLD` 0.2、`NDVI_VEG_FLOOD_TH` 0.3）不动。三处方向不同：①相对阈值收紧 0.15 dB，正类 `VV_diff < −4.15` 更难满足；②pre 侧负类从 −15 收紧到 −14.75，`pathPreWater` 更难成立、但正类"事件前非水 `VV_pre > −14.75`"同步更难，两侧仍严格互补；③post 侧从 −15 收紧到 −15.2，正类"事件后为水 `VV_post_c < −15.2`"更难、`pathPostNotWater` 更易，两侧也仍严格互补。**与【改动61】的差别只在"pre 与 post 不再共用同一个数"**，两条轴的互补性没有被破坏。任何一点恰好等于新门槛值的边界情况尚未核对（旧值 −15 曾核对过 0 个点）。**代码现状仍是 −4.0 / −15 / −15（`validation_review_v1.js:47/58/60`），本节现为"文档目标口径"；同步前不得按新值复算、重出 CSV 或引用任何基于新值的精度数字。**
  - 两组交叉不动：`pathPreWater` 的 VH 仍为 −23（【改动60】后与 `VH_PRE_NONWATER_TH` 同值）、`pathPostNotWater` 的 VH 仍为 −23。各处调整各修一条轴，交叉改动会同时动到另一类的语义。
- **【改动54】之前的风险（已消除）**：旧代码两条负类只有"相对变化 + 光学 + 非永久水 + 低坡度"，没有任何绝对量级约束，因此"事件前已是水、事件后仍是水、只是差值小"的像元（常年河面、沟渠、坑塘、季节性明水）会落进 `conf_nonflood = 2`。改动54 后负类改为两条绝对量级路径取或，这批像元由 `pathPreWater` 承担。
- **【改动54】High 列光学随路径配对**：旧写法 `opticalNonWater`（`MNDWI < 0`）与 SAR 条件并列取"且"，而真水面 MNDWI 通常 > 0 → "事件前是水"这条路径在 High 列几乎不生效，实际全由 Medium 列承载。改动54 改为 `pathPreWater ∧ MNDWI > 0.2` 或 `pathPostNotWater ∧ MNDWI < 0`，【改动58】把后一支改为 `∧ MNDWI < 0.2`，两条路径各自与光学交叉印证。
- **两处对齐的实测影响（两批固定点 454 点，旧层 3/4）**：负类 VV −16→−15 使旧层 3 多进 34 点（700 批 91→116、385 批 34→43），新增点真值全部为非洪；VH −22→−23 使旧层 4 多进 16 点（700 批 60→72、385 批 7→11），新增点含 3 个真洪。两处各修一条轴、互不重叠，合计进层 0 由 192 点升至 242 点（42.3% → 53.3%），真值构成 洪 3 / 非洪 235 / 不定 4。**数字来自 CSV 代入阈值的离线复算**（非 GEE 实跑）。
- **`MNDWI < 0` 配对门槛的已知短板（【改动58】已改到 0.2）**：385 批旧层 4 曾有 33 点卡在 `pathPostNotWater ∧ MNDWI < 0`——这批点 MNDWI 全为正（区间 0.201~0.805、中位 0.410），SAR 判"事件后已到干地"而光学仍判水。把该门槛放宽到 `MNDWI < 0.2` 只多救回 10 点（700 批 9 / 385 批 1），且全部是 `stratum = 3/4` 之外的其它层像元，对这两层零改善——原因是这批点 MNDWI 集中在 0.32~0.65，0.2 的门槛根本够不到。要救回须改到 ≥0.5 或干脆不与光学配对，属定性取舍，暂不改。

---

## 6. 参数总表

### 6.1 判识阈值（本分支未改）

| 参数                      | 值          | 说明                                      |
| ----------------------- | ---------- | --------------------------------------- |
| `VV_THRESHOLD`          | −4.0 dB    | `:47` VV 后−前下降超过此值                      |
| `VH_THRESHOLD`          | −3.5 dB    | `:48` VH 后−前下降超过此值                      |
| `VV_PRE_NONWATER_TH`    | −15 dB     | `:58` 事件前非水                             |
| `VH_PRE_NONWATER_TH`    | **−23 dB** | `:59` 事件前非水（【改动42】由 −20 标定而来）           |
| `VV_POST_WATER_TH`      | **−15 dB** | `:60` 事件后为水（【改动61】由 −16 放宽，与 `VV_PRE_NONWATER_TH` 同值、VV 轴正负严格互补） |
| `VH_POST_WATER_TH`      | **−23 dB** | `:61` 事件后为水（【改动60】由 −22 收紧，VH 轴正负严格互补） |
| `MNDWI_THRESHOLD`       | 0.2        | `:62` 光学水体阈值，也是植被分支的上界                  |
| **`NDVI_VEG_FLOOD_TH`** | **0.3**    | **`:71` 本分支新增**，植被淹没分支的 NDVI 下界         |
| `SLOPE_LIMIT`           | 5°         | `:72`                                   |
| `STABLE_TOLERANCE`      | 1.5 dB     | `:73` SAR 稳定区容差（**改动54 后只服务诊断，负类不再依赖**） |
| `PERMANENT_WATER_TH`    | 90%        | `:74` JRC occurrence 永久水体阈值             |
| `S2_MAX_CLOUD`          | 90%        | `:75` S2 整景云量上限                         |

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
| `dropNulls` | `false` | `:1614` **必须显式传**：`reviewImage` 的 `label` 带掩膜为 `knownArea`，层 3 按构造在外，默认 `true` 会整层剔掉 |
| `RUN_EVENT_NAMES` | 两场 | `:500-503` `Wuhan_2016_0630` / `Wuhan_2023_0719` |
| `VALIDATION_EVENT_NAMES` | 五场 | `:518-524` 决定 `split`（`valid` / `tune`），两场都在内故 `split` 全为 `valid` |

### 6.4 判读台配置

| 参数 | 值 | 说明 |
| --- | --- | --- |
| `REVIEW_HIDE_PSEUDO` | `true` | `:1489` 盲判模式，不显示伪标签、分层、置信度 |
| `REVIEW_JUMP_ZOOM` | 15 | `:1492` 跳到某点的缩放级别 |
| `REVIEW_AUTO_NEXT` | `true` | `:1493` 记录后自动跳下一点 |
| `EXPORT_BLANK_SHEET` | `false` | `:1494` |
| **`REVIEW_POINTS_PER_STRATUM`** | **50 / 50 / 50 / 50** | **`:1533-1538` 每场最多 200 点** |
| `REVIEW_STRATA` | 四项 | `:1524-1529` 顺序必须与 `stratum` 值 0..3 对齐，`STRATUM_NAMES`（`:1547`）由它 map 生成 |

---

## 7. 导出列（`REVIEW_SELECTORS`，24 列）

`:1543-1551` 实测：

| 组 | 列 |
| --- | --- |
| 标识 | `point_id`（`事件名_system:index`）、`event_id`、`split` |
| 分层 | `stratum`（0–3）、`stratum_name`、`pseudo_label`（由 stratum 换算） |
| 坐标 | `longitude`、`latitude` |
| 置信 | `conf_flood`、`conf_nonflood`（2 = High / 1 = Medium / 0 = 无） |
| 阈值输入 | `VV_pre`、`VH_pre`、`VV_post_c`、`VH_post_c` |
| SAR | `VV`、`VH`、`VV_diff`、`VH_diff`、`VV_ratio` |
| 光学与地形 | `NDVI`、`MNDWI`、`DEM`、`slope`、`S2_Valid` |

导出时追加 `reference` / `confidence` 两列，共 **26 列**。文件名（`description`）：`Wuhan_validation_reference`（`:1941`）；线下底表 `Wuhan_validation_review_sheet`（`:1676`）。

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

| 级别  | 事项                           | 说明                                                                                                                                                                                         |
| --- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 必须  | **本分支未在 GEE 实跑**             | 只做了静态检查（`node --check` 通过、已删变量在非注释代码里引用数全 0、`REVIEW_SELECTORS` 24 项、`REVIEW_STRATA` 值 0..3）。Run 后须核对分层直方图的键恰为 `0/1/2/3`，以及两组请求/返回点数逐场相等                                                    |
| 必须  | **`NDVI` 口径已改，全部实测数字待重跑**    | 【改动53】把 `ndvi` 由逐景 max 改为逐景 median（`:961`），`opticalFloodVeg` 的触发量随之变化，3.4 节与 10 节的实测表均不再代表当前代码                                                                                             |
| 必须  | **植被分支在光学充足事件上误报率高**         | `2023_0719`（S2 覆盖 0.946）新增点真洪率仅 52.2%，把该场 high_flood 精确率从 90.9% 压到 65.2%（NDVI=max 口径下的数字，median 后须重测）。要压住须加 SAR 侧加固条件（`SARmin ≥ 1` 实测可到 96.7% 且正类精确率不降），本分支**尚未加**                         |
| 必须  | **主脚本未同步**                   | `code/pseudo_labels1.js` 仍是 `mndwi > 0.2` 单条件，本分支的植被分支只在判读台生效。两处口径不一致，判读结论不能直接回填主脚本重跑                                                                                                      |
| 必须  | **【改动54/56】已落代码，全部层面积与实测数字待重跑** | 负类由「SAR 相对稳定」改为「事件前是水 ∨ 事件后非水」两条绝对量级路径，High 列光学改为与路径配对；【改动56】把 `pathPreWater` 的 VV 门槛对齐到 −15、`pathPostNotWater` 的 VH 门槛放宽到 −23（5.1 表，`validation_review_v1.js:1080-1117`）。层 0 面积扩张、第 4 节退出样本量、配额 20/20/20/100 与第 10 节实测表全部失效，须在 GEE 重跑后才能再引用                       |
| 注意  | **负类阈值的离线复算量**             | 按【改动56】新口径复算旧层 3/4：进层 0 由 192 点升至 242 点（42.3% → 53.3%）。其中 VV 那处 +34 点（真值全为非洪、零代价）、VH 那处 +16 点（含 3 点真洪）。数字来自 CSV 代入阈值的离线复算，GEE 实跑后须复核                                        |
| 待定  | **灰带负类的 `conf_nonflood` 分档** | 当前两档定义未变（High=2 双证据 / Medium=1 纯 SAR）。`vv_pre=−5 → 峰值−17 → 合成−10` 这类"退水后才采到"的像元现进 High 列拿 `conf_nonflood=2`；若认为不可判别应降为 1（`conf=2` 只留「稳定 + MNDWI 非水」双证据），需另行落地                              |
| 注意  | **S1 重访导致洪峰漏采，灰带含不可判别样本**    | S1 重访 12 天、洪水持续 2–5 天，后窗合成取「事件结束后最早一景 S1 + 8 天」（`:589`），若首景落在退水后，合成值无法反映洪峰。`vv_pre=−5 → 峰值−17 → 合成−10` 这类像元在改动54 后会被判为负类并固化，无法回捞；灰带建议 `conf_nonflood = 1`，`conf = 2` 只留原「稳定 + MNDWI 非水」双证据 |
| 注意  | **删层后 `stratum = 0` 不再纯净**   | 原 3/4 层退出样本后，其像元的 `label` 仍为 −1，但会出现在 0 层池里。按 `pseudo_label = 0` 统计时须剔除 `label = −1`                                                                                                       |
| 注意  | **第 3 层不能直接并入 Recall**       | 固定配额的非随机分层抽样，且像元 `label = −1`、不在 `knownArea` 混淆矩阵内，加权口径未定                                                                                                                                  |
| 注意  | **30 m 聚合同像元级阈值的差距**         | 导出的 `VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` 是 30 m 聚合值，而四条阈值是像元级的；用于标定不能直接回填                                                                                                       |
| 注意  | **配额变更后同 seed 不复现旧点**        | `REVIEW_POINTS_PER_STRATUM` 已两次变更：`20/20/20/100/100/100`（六层）→ `20/20/20/100`（【改动51】四层，每场 160）→ **`50/50/50/50`（【改动62】，每场 200）**。`stratifiedSample` 不保证包含旧点，旧批判读点须整批作废                                                                         |
| 参考  | 两批已判读点的层漂移                   | 700 批 106/700（15.1%）、385 批 114/385（29.6%），明细见 `csvdata/validation_points/` 下的对照分析                                                                                                          |

---

## 12. 变更记录

| 日期 | 内容 |
| --- | --- |
| 2026-10-23 | 【改动51】从 `validation_review.js`（1973 行）复制出 `validation_review_v1.js` 并改造为**四层 + NDVI 植被分支**版本：①`:71` 新增 `NDVI_VEG_FLOOD_TH = 0.3`；②`:980-984` 新增 `opticalFloodVeg`（`MNDWI ≤ 0.2 ∧ NDVI ≥ 0.3`）与 `opticalFloodUsed = opticalFlood ∨ opticalFloodVeg`，`opticalFlood` 原义保留；③`:1010` High Flood 光学条件改用 `opticalFloodUsed`；④`:1138` `missedByOptical` 同步改用 `opticalFloodUsed.not()`，避免同一像元既算判洪又算漏检；⑤**删除**原第 3/4 层及其整套新旧对照（`oldSarFlood01` / `oldHighFlood01` / `oldMediumFlood01` / `oldFloodUsed` / `droppedByNewThr` / `preLooksWater` / `cutPreWater` / `cutPostWeak`、`newLabelBand` / `oldLabelBand` / `oldSarFloodBand` 共 15 行 + 3 个 band）；⑥`samplable = knownArea.or(missedByOptical)`；⑦`stratum` 链收敛为四层；⑧`REVIEW_STRATA` 六项 → 四项（`missed_optical` 值 5 → 3）；⑨配额 `20/20/20/100/100/100` → `20/20/20/100`，每场 360 → 160；⑩`REVIEW_SELECTORS` 27 → **24 列**（删 `new_label` / `old_label` / `old_sar_flood`）；⑪`pseudo_label` 改由 `stratum` 换算（0→0 / 1,2→1 / 3→−1）；⑫分层图层 `max:5`+6 色 → `max:3`+4 色；⑬面板自查行去掉三列；⑭文案全面由「六层」改「四层」。**原 3/4 层像元不归入 0/1/2 而是退出样本**（实测 700 批退出 306、385 批退出 148），理由是该批像元过不了六条阈值、也进不了 `sarStable01` 的非洪条件。文件 1973 → 1945 行，`node --check` 通过。**未在 GEE 实跑**。本文档为新建。 |
| 2026-10-24 | 【改动52】**修复盲判泄露**：`updateCurrent()` 里「抽样层: xxx（stratum=N）」一行原写在 `lines` 数组首行（旧 `:1766-1767`），不受任何开关控制；而 `stratum` 值 1/2/3 分别就是 high_flood / medium_flood / missed_optical，等于把伪标签答案写在面板第一行，与已受 `REVIEW_HIDE_PSEUDO` 控制的分层图层口径分叉。①`:1765` 从 `lines` 数组删掉该行及其注释；②`:1786-1796` 在 `if (!REVIEW_HIDE_PSEUDO)` 块内用 `lines.unshift(...)` 插回，`unshift` 置于 `push` 之前以保持「抽样层 → 6 行证据 → 自查摘要」的渲染顺序。**只改 UI 字符串，不碰任何计算**：`REVIEW_SELECTORS`、`r.props` 取数路径、判读记录、点位与导出 26 列全部不变；`stratumName()`（`:1474-1480`）保住唯一调用点，无死代码；不新增常量。盲判下面板少首行，自查模式下逐行与改动前一致。文件 1945 → 1949 行，`node --check` 通过。**未在 GEE 实跑**。 |
| 2026-10-24 | 【改动53】**NDVI 与 MNDWI 解耦**：`var ndvi = s2Idx.select('NDVI')` 改为 `var ndvi = s2IdxCol.select('NDVI').median().clip(roi)`（`:961`）。原写法让 NDVI 跟着 `S2_INDEX_STAT='max'`（`:137`）走，18 天窗口内逐景取最大会把长势最好的那一景的 NDVI 当成全窗代表，在植被分支里系统性抬高 `opticalFloodVeg`；且与 `code_accuraccy/validation_review_temp.js:961`（【改动48】）不同口径，判读台 NDVI 与两批固定点重采 CSV 的 `NDVI` 列不可比。①只改 `ndvi` 一行，`mndwi` 仍走 `s2Idx`（max），`S2_INDEX_STAT` 常量不动；②`opticalFlood`（`mndwi > 0.2`）不受影响，只有 `opticalFloodVeg`（`mndwi ≤ 0.2 ∧ ndvi ≥ NDVI_VEG_FLOOD_TH`）随之变化，因而 High Flood → `label` / `stratum` / 直方图会变，**该变化是预期内的，须重跑比对**；③`ndvi` 的其余消费者全部自动跟随、无需逐处改：`opticalFloodVeg`（`:981`）、`stratumHist` 的 `ndvi.unmask(0)` 参与 30 m 直方图（`:1175`）、导出列 `NDVI`（`:1498`，取自 `REVIEW_SELECTORS`）、证据图层（`:1692`）。文件 1949 → 1957 行（+8 行注释），LF 行尾、无 BOM，`node --check` 通过。**未在 GEE 实跑**。3.4 节与 10 节的实测数字仍是 NDVI=max 口径下得出的，改动后须重测。 |
| 2026-10-24 | 【改动54】**负类改绝对量级双路径**：High / Medium Non-Flood 的 SAR 判据由「相对稳定 `sarStable01`（`\|VV_diff − 全 ROI 中位\| < 1.5 ∧ 同 VH`）」改为两条互不约束的绝对量级路径取或：`pathPreWater = VV_pre < −16 ∧ VH_pre < −22`（事件前已在水体量级）、`pathPostNotWater = VV_post_c > −16 ∧ VH_post_c > −22`（事件后未到水体量级）；`negSarCore = (pathPreWater ∨ pathPostNotWater) ∧ s1Valid`（`:1073-1079`）。①阈值统一用 `VV_POST_WATER_TH` / `VH_POST_WATER_TH`（−16 / −22），不用 −15 / −23（后者是"非水"下界、语义相反，且 VH 侧 −23 比 −22 更宽松）；②口径 pre 侧 raw（`vv_pre` 无去偏版本，`:870-871` 只去偏 post 侧）、post 侧 `vv_post_c` / `vh_post_c`，与正类 `sarFlood01` 同源；③删除 `opticalNonWater`（旧 `:985`）；④High 列光学改为与 SAR 路径配对：`pathPreWater ∧ MNDWI > 0.2` 或 `pathPostNotWater ∧ MNDWI < 0`（`:1086-1089`，先 `mndwi.updateMask(s2Valid)` 再判、末尾统一 `unmask(0).and(s2Valid)`，避免把"无 S2"与"MNDWI 恰为 0"混同）；⑤Medium 列仍不含光学项；⑥`vvMedian` / `vhMedian` / `sarStable01` 保留但只作诊断（`return` 的 `sarStable` 键仍有效）；⑦第 4.10b 注释标明 306/148 与 300/189 仅代表改动54 前的口径。**动机**：`\|vv_diff − 中位\| < 1.5` 筛的是"这一景没采到洪峰"（S1 重访 12 天、洪水持续 2–5 天），与"没被淹"只是相关不是因果；按它判负类会把变化大但都不成水的像元（`vv_pre=−5 → vv_post=−10`、`vv_pre=−18 → vv_post=−22`）排除在负类外，覆盖面过窄。文件 1957 → 1999 行，`node --check` 通过。**未在 GEE 实跑**；层 0 面积、第 4 节退出量、配额、第 10 节实测表全部须重跑后更新。 |
| 2026-10-24 | 【改动55】**负类冗余条件清理（等价改写，标签零变化）**：把 High / Medium Non-Flood 里与 5.1 表格无关的防御性重复条件删掉，使代码逐条对应表格。①High 列 `:1092` 的 `.and(s2Valid)` 删除——该约束已由 `highNonFloodOptical` 末尾 `.and(s2Valid)`（`:1089`）承载，即表格「光学」行的"窗口内有 S2"；②High 列删 `.and(sarFlood01.not())` / `.and(highFlood01.not())` / `.and(mediumFlood01.not())` 三条（`:1095-1097`）；③Medium 列同样删这三条（`:1104-1106`）。**等价性依据**：`pathPreWater` 要 `vv_pre < VV_POST_WATER_TH = −16`、`sarFlood01` 要 `vv_pre > VV_PRE_NONWATER_TH = −15`；`pathPostNotWater` 要 `vv_post_c > −16`、`sarFlood01` 要 `vv_post_c < −16`——两路径与正类在 VV/VH 侧构造性互斥；`highFlood01` / `mediumFlood01` 由 `sarFlood01` 再加条件得到（⊂ `sarFlood01`）；且 `:1116-1120` 的 `anyFlood01.not()` 仍是最终兜底，改阈值后仍安全。**影响面**：`label`、`conf_flood`、`conf_nonflood`、`stratum`、分层直方图、导出 26 列全部不变，无需重跑比对，只须在 GEE Run 一次确认无报错。文档同步：5.1 表「光学」行补注 High 列隐含"窗口内有 S2"、Medium 列改为"不判 MNDWI / NDVI，但硬性要求窗口内无 S2"。文件 1999 → 2001 行（−7 行条件 +9 行注释），`node --check` 通过。**未在 GEE 实跑**。 |
| 2026-10-24 | 【改动56】**负类两处阈值调整（已落代码）**：5.1 表两行改口径——①`pathPreWater` 的 VV 门槛 −16 → **−15**（`VV_PRE_NONWATER_TH`）；②`pathPostNotWater` 的 VH 门槛 −22 → **−23**（`VH_PRE_NONWATER_TH`）。**两处性质不同**：①是补死区，正类"事件前非水"为 `VV_pre > −15`、原负类为 `VV_pre < −16`，`[−16, −15]` 宽 1 dB 两类都不认领，对齐后严格互补；②是放宽覆盖面，post 侧 VV 以 −16 精确互补本无死区、VH 侧原也以 −22 精确互补，改后 `VH_post_c ∈ (−23, −22]` 的像元新增满足"事件后非水"，负类在 VH 轴扩 1 dB。两组交叉不动（`pathPreWater` 的 VH 仍 −22、`pathPostNotWater` 的 VV 仍 −16），常量值本身不改、只改两条路径引用哪个常量。**代码落地**：`validation_review_v1.js:1080-1083` 改为 `pathPreWater = vv_pre.lt(VV_PRE_NONWATER_TH).and(vh_pre.lt(VH_POST_WATER_TH))`、`pathPostNotWater = vv_post_c.gt(VV_POST_WATER_TH).and(vh_post_c.gt(VH_PRE_NONWATER_TH))`，并同步第 4.9 节注释（两条路径各修一条轴的说明）与 `:1100-1103` 的互斥性注释；`code_accuraccy/validation_review_temp.js:1085-1088`（【改动57】）同值同义落地，两份代码与 5.1 表重新同源。**实测（两批固定点 454 点，旧层 3/4，CSV 代入阈值离线复算）**：进层 0 由 192 点升至 242 点（42.3% → 53.3%）；VV 那处 +34 点（700 批 91→116、385 批 34→43）真值全为非洪、零代价；VH 那处 +16 点（700 批 60→72、385 批 7→11）含 3 点真值判洪。层 1/2 恒为 0，因旧层 3 缺 pre 侧、旧层 4 缺 post 侧，与负类阈值无关。文件 2001 → 2009 行（注释替换），`node --check` 通过。**未在 GEE 实跑**。 |
| 2026-10-24 | 【改动58】**High Non-Flood 的 post 侧光学门槛由 `MNDWI < 0` 改为 `MNDWI < 0.2`**：`highNonFloodOptical` 的第二支由 `pathPostNotWater.and(mndwiW.lt(0))` 改为 `pathPostNotWater.and(mndwiW.lt(MNDWI_THRESHOLD))`（`validation_review_v1.js:1097`、`validation_review_temp.js:1102`，两份同时改）。改后 pre 侧 `MNDWI > 0.2` 与 post 侧 `MNDWI < 0.2` 在光学轴上严格互补，与 5.1 表「光学」行一致；此前 post 侧用 `< 0` 使 `MNDWI ∈ [0, 0.2]` 的像元两条负类路径都不认领。**实测影响（CSV 离线复算，非 GEE 实跑）**：只多救回 10 点（700 批 9 / 385 批 1），且都不在旧层 3/4，对这两层的进层量零改善——被挡的 33 点 MNDWI 集中在 0.32~0.65，0.2 够不到。文件 2009 → 2011 行（注释替换 + 一行条件），`node --check` 通过。**未在 GEE 实跑**；层 0 面积、第 10 节实测表须重跑后更新。 |
| 2026-10-24 | 【改动58】补记：本改动只动 High Non-Flood 的光学门槛，`MNDWI_THRESHOLD`（0.2）常量值、正类 `opticalFlood` / `opticalFloodVeg`、Medium 列（不含光学项）、SAR 两条路径与 5.1 表其它行均未动。`pathPreWater ∧ MNDWI > 0.2` 一支保持原值，故"事件前是水"路径行为不变。 |
| 2026-10-26 | 【改动60】**`VH_POST_WATER_TH` 由 −22 收紧到 −23**（`var VH_POST_WATER_TH = -23`，`validation_review_v1.js:61`）。**动机**：VH 轴此前存在 1 dB **重叠带**——正类"事件后为水"要 `VH_post_c < −22`、"事件前非水"要 `VH_pre > −23`，而负类两支分别是 `VH_pre < −22`（`pathPreWater`）与 `VH_post_c > −23`（`pathPostNotWater`），于是 `VH ∈ (−23, −22)` 时正负两类**同时成立**。正负互斥此前只由 VV 轴兜住（正类要 `VV_pre > −15 ∧ VV_post_c < −16`、负类要 `VV_pre < −15 ∨ VV_post_c > −16`，VV 轴严格互补），VH 重叠带靠 VV 分派，语义上不干净。把常量收紧到 −23 后，pre/post 两侧 VH 都以 −23 为界：正类要 `VH_pre > −23 ∧ VH_post_c < −23`、负类要 `VH_pre < −23` 或 `VH_post_c > −23`，VH 轴也严格互补，重叠带消失，正负互斥由 VV/VH 四条门槛共同保证。**落地**：只改常量一处，`:915`（正类 `vh_post_c.lt(VH_POST_WATER_TH)`）与 `:1081`（负类 `vh_pre.lt(VH_POST_WATER_TH)`）按引用自动跟随；同步第 4.8 节「事件前要够亮（> −15 / > −23）…事件后要够暗（< −16 / < −23）」注释与第 4.9 节三处性质说明（②由"放宽"改为"与正类对齐"、③新增 pre 侧收紧条目）。**实测（385 批 CSV 离线复算，非 GEE 实跑）**：`nonflood` 141→137、`high_flood` 73→71、`medium_flood` 39→36、`missed_optical` 17→16、**`unknown` 115→125**，可归类 270→260；掉出可归类 10 点，全部卡在 VH 轴——正类侧 6 点 `VH_post_c ∈ (−23,−22]`（`2021_0823_40` −22.88 / `2021_0823_43` −22.03 / `2023_0618_22` −22.37 / `2023_0618_24` −22.75 / `2023_0618_32` −22.24 / `2023_0618_33` −22.35，后者是原 `missed_optical` 层），负类侧 4 点 `VH_pre ∈ [−23,−22)`（`2020_0705_96` −22.24 / `2021_0823_50` −22.64 / `2021_0823_55` −22.20 / `2023_0618_66` −22.90）。真值构成：ref=0 六点、ref=1 四点。删掉 `missed_optical` 层后表内 244 行（原 253），口径 A 评价 N=227（原 236）、TP72/FP20/FN0/TN135、P 0.7826 / R 1.0000 / F1 0.8780 / OA 0.9119 / Kappa 0.8107（原 0.7732 / 1.0000 / 0.8721 / 0.9068 / 0.8006）；**指标上升完全来自分母收缩**，评价覆盖率 236/351=67.2% → 227/351=64.7%，这是本轮必须一并报出的代价。`VH_pre`/`VH_post_c` 恰等于 −23 的点 0 个，故严格互补不在边界漏点。文件行数不变（只改常量值与注释），`node --check` 通过。**未在 GEE 实跑**；层 0 面积、第 4 节退出量、第 10 节实测表均须重跑更新。 |
| 2026-10-26 | 【改动61】**`VV_POST_WATER_TH` 由 −16 放宽到 −15**（`var VV_POST_WATER_TH = -15`，`validation_review_v1.js:60`）。**动机**：与【改动60】同一套「文档为准」流程——5.1 表「事件后为水」与「事件后非水」两行此前已由用户改为 `VV_post_c < −15` / `> −15`，而代码常量仍为 −16，形成文档-代码分叉（连带 6.1 参数表、`:168` 的"`[−16,−15]` 死区"论证也一并失效）。改动后 pre/post 两侧 VV 都以 −15 为界，`VV_POST_WATER_TH` 与 `VV_PRE_NONWATER_TH` 同值；至此 VV/VH 两条轴、四条门槛全部以 −15 / −23 严格分界，正负互斥在两条轴上都由互补保证，不再"只靠 VV 轴兜住 VH 的重叠带"。**落地**：只改常量一处，`:914`（正类 `vv_post_c.lt(VV_POST_WATER_TH)`）与 `:1094`（负类 `pathPostNotWater` 的 `vv_post_c.gt(VV_POST_WATER_TH)`）按引用自动跟随；同步第 4.8 节「事件后要够暗（< −16 / < −23）」→「（< −15 / < −23）」、第 4.9 节注释新增第 ④ 条（含代价）并把原「两组交叉不动」的 VV 表述改为只剩 VH、`:1117` 互斥性注释由 −16 改 −15、`:1845` 面板文案按常量自动跟随。**实测（离线复算，非 GEE 实跑）**：tune 385 `unknown` 125→110、可归类 260→275，层 0 137→133 / 层 1 71→83 / 层 2 36→42 / 层 3 16→17；口径 A N 227→241、TP72→80、FP20→29、FN0、TN135→132、P 0.7826→0.7339、R 1.0000、**F1 0.8780→0.8466**、OA 0.9119→0.8797、Kappa 0.8107→0.7514、覆盖率 64.7%→68.7%。valid 700 `unknown` 179 不变、可归类 521 不变，层 0 281→268 / 层 1 164→168 / 层 2 25→34 / 层 3 51→51；口径 A N 456 不变、TP156→162、FP22→29、**FN3→1**、TN275→264、P 0.8764→0.8482、R 0.9811→0.9939、**F1 0.9258→0.9153**、OA 0.9452→0.9342、Kappa 0.8826→0.8620。**机制**：post 侧 VV 放宽 1 dB 使正类变松、负类同步变紧，tune 18 点 / valid 26 点从 Unknown 进正类；tune 侧误报 +9 抵不过召回收益（R 已为 1），valid 侧召回略升（少漏 2 个真洪）但误报 +7。**两批 F1 都降**，属明确的"召回换精度"取向，其中 tune 的 −0.0314 需在后续评价中一并说明。`VV_post_c` 恰等于 −15 的点 0 个，无边界漏点。文件 2024 行，`node --check` 通过。**未在 GEE 实跑**；层 0 面积、第 4 节退出量、第 10 节实测表均须重跑更新。 |
| 2026-10-27 | 【改动62】**四层配额统一改为 50/50/50/50**（`validation_review_v1.js:1533-1538`，每场上限 160 → **200** 点）。**动机**：只改数值、不改结构——原配额 20/20/20/100 把 62.5% 的点压在 `missed_optical` 一层，另外三层各 20 点不足以支撑分层精度评价；改为四层等额后各层独立估计、互不挤占。**落地**：只改 `REVIEW_POINTS_PER_STRATUM` 四个数值与 `:1522` 的「每场最多 200 点」、`:1530-1532` 的配额注释；`REVIEW_STRATA`、`stratifiedSample` 调用（`:1596` `min(配额, 该层格数)` 不硬抽）、`REVIEW_SELECTORS` 24 列、`pseudo_label` 换算、分层配色、面板自查行全部不变。**影响**：`SAMPLE_SEED` 未动但配额变了，`stratifiedSample` 不保证包含旧点，旧批判读点须整批作废重抽；四层直方图格数、每场能否抽满 200 点均未在 GEE 实跑验证。`node --check` 通过。**未在 GEE 实跑**。 |
| 2026-10-28 | 【改动64】**5.1 表三条 VV 门槛改值（仅改文档，代码未动）**：用户 2026-10-28 指定按下表三处修改 5.1 节表格数值——`VV_diff` −4.0 → **−4.15**（`VV_THRESHOLD`）、`VV_pre` −15.0 → **−14.75**（`VV_PRE_NONWATER_TH`）、`VV_post_c` −15.0 → **−15.2**（`VV_POST_WATER_TH`）；其余五条（`VH_THRESHOLD` −3.5、`VH_PRE_NONWATER_TH` −23、`VH_POST_WATER_TH` −23、`MNDWI_THRESHOLD` 0.2、`NDVI_VEG_FLOOD_TH` 0.3）不动。**落地范围**：①5.1 表「相对变化」行改 `VV_diff < −4.15 ∧ VH_diff < −3.5`；②5.1 表「事件前非水」行改 `VV_pre > −14.75 ∧ VH_pre > −23`；③5.1 表「事件后为水」行改 `VV_post_c < −15.2 ∧ VH_post_c < −23`；④5.1 表「事件前是水」行（High/Medium Non-Flood）改 `VV_pre < −14.75 ∧ VH_pre < −23`——与正类同行严格互补；⑤5.1 表「事件后非水」行改 `VV_post_c > −15.2 ∧ VH_post_c > −23`——与正类同行严格互补；⑥5.1 节导语补一段醒目提示「本节现为文档目标口径、非代码现状」；⑦5.1 节末条列新增【改动64】专条，说明三处方向与互补性；⑧【改动61】原「pre/post 两侧 VV 同值 −15」的表述加注「已被【改动64】取代」。**未改**：`validation_review_v1.js` 全部常量与逻辑（`:47` 仍 −4.0、`:58` 仍 −15、`:60` 仍 −15）、6.1 参数总表（186/188/190 行仍写旧值）、第 10 节实测表、其它章节。**与【改动61】的语义差别**：改动61 使 pre/post 两侧 VV 同值 −15，改动64 把两侧拆成 −14.75 / −15.2，各自仍与本侧正类严格互补，但不再共用同一个数；三次改动方向不同（相对阈值收紧 0.15 dB、pre 侧负类收紧 0.25 dB、post 侧负类收紧 0.2 dB 且对正类是放宽变紧）。**未验证项**：新门槛的边界点（恰好等于 −4.15 / −14.75 / −15.2 的像元）未核对；按新值的分层重算、F1/OA/Kappa 变化量全部未算——须先把这三个常量落进 `validation_review_v1.js` 再离线复算，本次不动代码故无任何实测数字可报。文件 335 → 338 行，LF 行尾、无 BOM。**未在 GEE 实跑**。 |
