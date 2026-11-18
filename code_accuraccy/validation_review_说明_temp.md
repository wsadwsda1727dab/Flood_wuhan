# `validation_review.js` 说明文档

> 对应版本：2026-10-22（含【改动34】Sentinel-1 预/后向散射约束 + 分层抽样、【改动35】判读点抽样尺度与统计尺度分离、【改动37】移除训练样本点链、【改动38】移除汇总表链、【改动39】移除 S2 后窗越界尾段诊断、【改动40】判读点抽样 `dropNulls: false` 修复第 3/4 层被整层剔除、【改动41】判读点抽样尺度由 10 m 改为 30 m、【改动42】`VH_PRE_NONWATER_TH` 由 −20 dB 标定为 −23 dB、【改动44】新增第 5 层「漏检候选」并把判读事件换成 `2016_0630` + `2023_0719`、【改动45】配额定稿为 20/20/20/100/100/100、【改动46】`S2_CLOUD_MASK` 切到 `SCL_AND_QA60`、【改动48】判读台整块停用、改为用已有 700 点固定坐标重采 NDVI / MNDWI，且 NDVI 统计量由 max 改为 median、【改动57】标签内核与 `validation_review_v1.js` 同步（NDVI 植被分支 + 负类绝对量级路径 + 两处负类阈值））
> **本版为临时分支**：`code_accuraccy/validation_review.js` 当前处于「重采模式」，判读台（7.1 建点 / 7.2 图层 / 7.3 面板）整块被注释停用，文件末尾改为固定点重采导出。恢复判读台只需删掉注释块行首的 `// `，见 3.13 节。
> 同目录相关文件：`validation_points.js`（第一阶段，导出样本点 CSV）、`阈值合理性与精度评价流程.md`（整体链路与原则）
> 精度核算：原本地脚本 `validation_accuracy_report.py` 已于 2026-10-20 删除，改为读判读 CSV 现算，口径见 `csvdata/validation_points/判读结果分析与阈值评价_20261019.md`。

---

## 1. 这个文件做什么

`validation_review.js` 是**伪标签精度评价的第二阶段**——「目视判读工作台」，在 Google Earth Engine Code Editor 里运行。它做四件事：

1. 复用第一部分的标签生成代码，为每个事件算出证据图层；
2. 生成一批**待判读点**（本版本按六层分层抽样）；
3. 提供面板，让你逐点看遥感证据、盲判 Flood / Non-Flood / Uncertain，并记录 `confidence`；
4. 把判读结果导出成 CSV（`reference`），供本地精度核算使用（口径见 `csvdata/validation_points/判读结果分析与阈值评价_20261019.md`；原 `validation_accuracy_report.py` 已删除）。

> **【改动48】2026-10-22：本文件当前处于「重采模式」，上面第 2、3 两件事被整块注释停用。**
> 起因是 NDVI 与 MNDWI 共用 `S2_INDEX_STAT = 'max'`，MNDWI 取自窗口内最湿的一景、NDVI 取自最绿的一景，可能不是同一天——实测 `MNDWI ≥ 0.2 ∧ NDVI ≥ 0.5` 共 50 点（层 4 占 43 点）、仅 1 点真洪，`VV_diff` 中位 −4.97、`VV_post_c` −14.11（湿土）。为把 NDVI 换到 median 而不改判洪规则，本轮**不再抽样、不再判读**，改用已有 700 个判读点的坐标，在新口径下按事件逐场重采 `NDVI` / `MNDWI`，导出后与旧 CSV 按 `point_id` 对齐做差值分析。细节见 3.13 节。

它**只服务目视判读精度评价**，两轮收敛都朝这个方向：

- 【改动37】`buildEvent` 里原本那条「按 `label` 抽正负两类训练样本点、导出样本 CSV」的链路整块移除——判读台不消费它，留着只会白跑一次 100 m × 每类 200 点的 `stratifiedSample` 和一次 `samples.size()` 阻塞请求，还会与主脚本【改动36】的 10 m 口径冲突。
- 【改动38】逐场汇总表链（`countImage`/`counts`、4.14 汇总行、4.15 S2 质控、`summaryFC` 与 `EXPORT_SUMMARY`）也整块移除——本文件不再产出任何汇总 CSV，需要汇总口径时看主脚本 `code/pseudo_labels1.js` 的 Summary 表。
- 【改动39】4.5b 的「S2 后窗越界尾段诊断」（开关 `S2_TAIL_DIAG`）同样整块移除——它只在"本场后窗伸进下一场暴雨"时才有输出，而三场命中事件（`2020_0628` / `2024_0621_0628` / `2025_0522`）的 `s2PostEnd` 都已定案写进事件表，按当前窗口实测命中为 0，分支根本不执行。**越界报警的护栏保留**：文件末尾【改动29】的 `reportS2WindowOverlaps()` 每次加载跑一遍（纯 JS、不连 GEE、零算力），新增事件或改窗时照样报警。

于是本文件**没有任何 `Export`**，唯一出口是第二部分面板上的「导出判读结果 CSV」按钮（`exportRecords()`）。

它**不是 Node 脚本**：依赖 `ee.*` / `Map.*` / `ui.*` / `Export.*`，本地只能做语法检查（`node --check`），必须到 Code Editor 里 Run。

---

## 2. 当前版本的整体结构

| 位置 | 内容 | 来源 |
| --- | --- | --- |
| 开头注释 | 与 `validation_points.js` 的 8 处差异 | 【第二阶段】【改动34】【改动37】【改动38】【改动39】【改动40】【改动41】【改动44】【改动48】 |
| 0 节 | 研究区（`wuhan` 资产） | 复用 |
| 1 节 | 全局参数：判识阈值、抽样参数、窗口参数、去偏/云掩膜/诊断开关 | 复用 + 【改动34】4 个新阈值；【改动38】删质控三阈值与 `SUMMARY_SELECTORS`；【改动39】删 `S2_TAIL_DIAG`；【改动46】云掩膜切 `SCL_AND_QA60` |
| 2 节 | 事件表 `EVENTS`（20 条 = 18 场暴雨 + 2 场对照）、`RUN_EVENT_NAMES`、`VALIDATION_EVENT_NAMES` | 复用 + 【改动34】tune/valid 留出；【改动44】`RUN_EVENT_NAMES` 换成 `2016_0630` + `2023_0719`；【改动50】改为 `2020_0705` + `2021_0823` + `2023_0618` |
| 3 节 | 时间窗口工具函数（北京时 → UTC、事件前/后窗口推导） | 复用 |
| 4 节 | `buildEvent(ev)`：单场事件的 SAR + 光学标签与证据（4.1–4.16） | 复用 + 【改动34】4.10b；**【改动37】4.13 训练样本链已移除**；**【改动38】4.12、4.14、4.15 汇总链已移除**；**【改动39】4.5b 尾段诊断已移除**；【改动48】4.9 `ndvi` 改 median；**【改动57】4.5 增植被光学分支、4.7 High Flood 光学项放宽、4.9 负类改绝对量级路径** |
| 5 节 | 逐时段执行 `RUN_EVENT_NAMES` 过滤 + `EVENTS_TO_RUN.map(buildEvent)` | 复用 + 【改动37】去掉 `allSamples` 合并与 3 条样本 print；【改动38】去掉 `summaryFC` 与汇总 print |
| 6 节 | 旧的「显示」块（伪标签图层）——**已移除**，避免暴露答案 | 【第二阶段】 |
| 7 节 | 导出开关——【改动37】删 `EXPORT_ALL` / `EXPORT_PER_EVENT`；【改动38】删 `EXPORT_SUMMARY`；**【改动48】整块停用（连判读台一起）**，改为 7.4 固定点重采导出（【改动50】按批次区分导出名） | 【第二阶段】+【改动37】+【改动38】+【改动48】+【改动50】 |
| 第二部分 7.1 | 判读点表：按六层分层抽样（【改动35】抽样尺度与统计尺度分离；【改动40】`dropNulls: false`；【改动41】尺度由 10 m 改 30 m；【改动44】新增第 5 层 `missed_optical`）——**【改动48】整块注释停用** | 【改动34】重写 +【改动35】+【改动40】+【改动41】+【改动44】+【改动48】 |
| 第二部分 7.2 | 判读状态与图层管理（证据图层、点图层、高亮）——**【改动48】整块注释停用** | 【第二阶段】+【改动48】 |
| 第二部分 7.3 | 判读面板与按钮——**【改动48】整块注释停用** | 【第二阶段】+【改动34】增补显示+【改动48】 |
| 第二部分 7.4 | **【改动48】新增、【改动50】扩为双批次**：固定点重采（两批内嵌坐标——`RECOLLECT_POINTS` 700 点 / `RECOLLECT_POINTS_202123` 385 点，由 `RECOLLECT_SET` 切换；按事件分组 `sampleRegions`，导出 `Wuhan_validation_recollect` / `Wuhan_validation_recollect_202123`），并带批次自检 | 【改动48】+【改动50】 |
| 第二部分 7.3 之后 | 记录 `record()`、撤销、`leanRecords()`、导出 CSV/底表（源码里没有独立小节标题）——**随 7.3 一并停用** | 【第二阶段】+【改动34】导出列+【改动48】 |

### `buildEvent` 内部（4 节）分步

| 小节 | 内容 |
| --- | --- |
| 4.1 / 4.2 / 4.3 | S1 前/后时相收集、S2 光学（L2A 优先、可被事件表强制 `s2Source`）、数据可用性检查 |
| 4.4 | SAR 时相合成与变化量：`VV_pre` / `VH_pre` / `vv_post_c` / `vh_post_c`、`vv_diff`、`vh_diff`、`VV_ratio`、`s1Valid`、逐景去偏 |
| 4.5 / 4.5b | 光学证据（逐景算指数后取 `max`）；**4.5b【改动39】已移除**（原为 S2 后窗越界尾段诊断）；**【改动57】4.5 新增 `opticalFloodVeg` 植被光学分支，High Flood 的光学项由 `opticalFlood` 放宽为 `opticalFloodUsed = opticalFlood ∨ opticalFloodVeg`** |
| 4.6 | DEM / 坡度 / JRC 永久水体 |
| 4.7 / 4.9 | 洪涝类（High / Medium Flood）与非洪涝类（High / Medium Non-Flood）；**4.9 的非洪涝类【改动57】由 `sarStable01 + opticalNonWater` 整体换为「`pathPreWater ∨ pathPostNotWater` 两条绝对量级路径 + 与路径配对的光学项」，见 3.16 节** |
| 4.8 | SAR 稳定区（相对全 ROI 差值中位数 ± 容差） |
| 4.10 | 最终 `label` 与 `conf_flood` / `conf_nonflood`（含正负冲突保护） |
| **4.10b** | **【改动34】判读分层带 `stratum` + 新旧标签 `new_label` / `old_label` / `old_sar_flood`**；**【改动35】分层像元直方图的计数尺度改用 `REVIEW_SAMPLE_SCALE`**（【改动41】该常量为 30 m） |
| 4.11 | 特征栈（波段名与顺序与原 `temp.js` 一致，下游脚本不用改） |
| 4.12 | **【改动38】已移除**（原为逐场像元统计 `countImage` / `counts`，8 波段 sum，100 m） |
| 4.13 | **【改动37】已移除**（原为按 `label` 抽训练/验证样本点并导出样本 CSV） |
| 4.14 / 4.15 | **【改动38】已移除**（原为汇总行 41 列、S2 光学覆盖质控 `s2_cover_valid_frac` / `high_flood_share` / `s2_qc_flag`） |
| 4.16 | 诊断输出（`DIAG = true` 时才跑） |

---

## 3. 本版本新增内容（重点）

> 3.1–3.5 为【改动34】引入、3.3 含【改动35】；3.6 为【改动37】的移除，3.7 为【改动38】的移除，3.8 为【改动39】的移除，3.9 为【改动40】的修复，3.10 为【改动41】的尺度调整。

### 3.1 同步 Sentinel-1 预/后向散射约束

新增 4 个阈值（与 `code/pseudo_labels1.js` 逐条一致；`VH_PRE_NONWATER_TH` 已按【改动42】改为 −23）：

| 参数 | 值 | 含义 |
| --- | --- | --- |
| `VV_PRE_NONWATER_TH` | −15 dB | 事件前 VV **高于**此值才视为非水 |
| `VH_PRE_NONWATER_TH` | **−23 dB** | 事件前 VH **高于**此值才视为非水。**【改动42】由 −20 dB 标定为 −23 dB**（判读结果标定，与 `code/pseudo_labels1.js` 同步） |
| `VV_POST_WATER_TH` | −16 dB | 事件后 VV **低于**此值才视为水体 |
| `VH_POST_WATER_TH` | −22 dB | 事件后 VH **低于**此值才视为水体 |

`sarFlood` 由 2 项相对变化扩展为 6 项（4.4 节）：

```
vv_diff < -4.0  ∧  vh_diff < -3.5          ← 原规则（相对下降）
∧ vv_pre  > -15 ∧  vh_pre  > -23           ← 新增：事件前必须是陆面（vh 阈值【改动42】由 −20 改为 −23）
∧ vv_post_c < -16 ∧ vh_post_c < -22        ← 新增：事件后必须到水体量级
再叠加 s1Valid
```

**为什么加**：只要求"相对下降"会把事件前就已经是水的像元（河湖、沟渠、坑塘、泡田、季节性明水、临时积水）算成新增洪水——水面后向散射不是常数，风场（水面粗糙度）、轨道/入射角变化、基线土壤湿度漂移都能让同一个水面再掉几个 dB，差值条件照样成立。脚本里唯一管"已有水"的条件是 JRC 永久水体（`occurrence > 90%`），季节性水体和小水面它挡不住。

**注意**：这 4 个值原本是 IW GRD 的**参考初值**；标定它们正是这个判读台这一轮的任务。**【改动42】已标定其中一条**（`VH_PRE_NONWATER_TH` −20 → −23 dB，依据 351 个判读有效点、留一事件三折全正），其余三条仍未标定，见 `csvdata/validation_points/判读结果分析与阈值评价_20261019.md` 第 7.5 节。

> **【改动57】起这 4 个常量的角色变了**：常量值一个没动，但**非洪涝类（4.9）不再用 `STABLE_TOLERANCE` 的「相对稳定」，改为引用其中两条常量做绝对量级判定**——
> `pathPreWater` = `vv_pre < VV_PRE_NONWATER_TH(-15) ∧ vh_pre < VH_POST_WATER_TH(-22)`，
> `pathPostNotWater` = `vv_post_c > VV_POST_WATER_TH(-16) ∧ vh_post_c > VH_PRE_NONWATER_TH(-23)`。
> 每条路径各修一条轴、交叉组不动，所以同一个常量在正类与负类里扮演"相反方向"的角色（正类要高于/低于它才算陆地/水体，负类反之）。取「或」，任一条成立即判非洪涝。逐条依据与两处阈值的取向见 3.16 节。

### 3.2 新增 4.10b：分层带与新旧两套标签

`stratum`（判读抽样与分组统计的依据）：

| 值   | 键名               | 含义                                                                                                                                                                                               |
| --- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0   | `nonflood`       | 非洪涝（新规则未判洪）                                                                                                                                                                                      |
| 1   | `high_flood`     | High Flood（判洪 + 光学背书，`conf_flood = 2`）                                                                                                                                                           |
| 2   | `medium_flood`   | Medium Flood（判洪 + 窗口内无 S2，`conf_flood = 1`）                                                                                                                                                      |
| 3   | `cut_prewater`   | **版本差异层**：约束前判洪、约束后不判洪，原因是事件前已是水（未过 `pre` 条件）                                                                                                                                                    |
| 4   | `cut_postweak`   | **版本差异层**：同上，原因是事件前非水、事件后不够暗（未过 `post` 条件）                                                                                                                                                       |
| 5   | `missed_optical` | **【改动44】漏检候选层**：SAR 六条全过、非永久水、坡度合格，但窗口内有 S2 且光学判为非水（`MNDWI ≤ MNDWI_THRESHOLD`）；最终 `label = −1`（掩膜未定）。**【改动57】起判据里的「光学判非水」改为 `¬opticalFloodUsed`（既非 `MNDWI > 0.2`、也未触发植被分支），与 High Flood 的光学项同源** |

差异层按**最终标签**定义（旧规则 `label = 1` 且新规则 `label ≠ 1`），也就是 Summary10 比 Summary11 多出、随后被删掉的那些像元；候选层面被删但本来就不进标签的像元（永久水体、坡度不合格）不在其中，不需要判读。

**第 5 层（【改动44】）为什么必须有**：第 0–4 层全都在 `knownArea` 或 `droppedByNewThr` 里，而「SAR 六条全过 + 有 S2 + 光学判非水」这类像元两者都不属于——`floodUsed` 要为真需光学背书（High）或无 S2（Medium），`nonFloodUsed` 要 `sarFlood01.not()`，此处的 `sarFlood01` 恒为真，于是 `knownArea = false`、`label = −1`。它在改动前的五层里**一个点都抽不到**，这正是「前三层 135 点在四阈值放宽到极限时预测零变化」以及「`Recall` 恒为 1.000」的构造性原因。定义见 `validation_review.js` 的 `missedByOptical`。

> **统计口径限定**：第 5 层是**固定配额的非随机分层抽样**，且该层像元 `label = −1`、不在 `knownArea` 的混淆矩阵内，所以它给的是「漏检候选里真洪占多大比例」，**不能直接并入 `Recall` 的分子分母**；须先定加权口径（见 `code_accuraccy/阈值合理性与精度评价流程.md` 第「非随机分层的加权口径」条）。

> **语义限定**：第 5 层问的是「S2 判非水是否否掉了真淹没」，**不是**「SAR 变化本身不成立」。后者属旧规则漏检，与【改动34】四条绝对阈值无关。若该层判读真洪占比高，矛盾在光学项（`MNDWI_THRESHOLD` / S2 时相），不在四条 S1 阈值——不要用它去推 `VV_POST_WATER_TH` 的松紧。

配套导出三条标签：

| 带名 | 含义 | 取值 |
| --- | --- | --- |
| `new_label` | 新规则标签 | 1 = 洪涝 / 0 = 非洪涝 / −1 = 掩膜未定 |
| `old_label` | 旧规则标签（同口径） | 同上 |
| `old_sar_flood` | 旧 SAR 候选（只看 `vv_diff` / `vh_diff` 两项） | 1 / 0 |

`old_label` 的推导依据：改动34 没有改动非洪涝那套条件（`sarStable` / `s2Valid` / `opticalNonWater` / `nonPermanentWater` / 坡度），所以**非旧洪涝像元在新旧两版的判定完全相同**，于是 `old_label = new_label`，仅在"旧规则判洪"处强制为 1。这样导出的 CSV 直接就能做「前后 2×2」对比，不需要跑第二遍脚本。

> **【改动57】后的补充**：上面那句「改动34 没动非洪涝那套条件」已过时——本轮把负类整体换成了绝对量级路径，`sarStable01` / `opticalNonWater` 都不再参与标签。但**推导结论仍成立**：`new_label` 与 `old_label` 共用同一套新负类（`negSarCore ∧ highNonFloodOptical`），差别只在 `oldFloodUsed` 处 `where(oldFloodUsed, 1)`，所以 `old_label = new_label` 的等式没有被破坏。**另有刻意保留**：`oldHighFlood01` / `oldSarFlood01` 及其派生的 `droppedByNewThr`（层 3/4）**仍用严格 `opticalFlood`，不含植被分支**——它们是"改动34 口径"的对照基线，并入植被分支会让层 3/4 不再是纯阈值效应（见代码 `:1192-1196` 注释）。

### 3.3 判读点改成分层抽样（7.1 节重写；【改动44】起六层）

| | 旧写法 | 新写法 |
| --- | --- | --- |
| 点位来源 | `r.samples`（训练样本，按 `label` 抽 0 / 1 两类） | `r.reviewImage`（特征栈 + 分层带 + 新旧标签 + 阈值输入） |
| 分层依据 | 伪标签正负两类 | 六层（见 3.2） |
| 每层点数 | `REVIEW_POINTS_PER_CLASS = 200` | `REVIEW_POINTS_PER_STRATUM`：20 / 20 / 20 / 100 / 100 / 100（【改动45】定稿） |
| 抽样尺度 `scale` | `SAMPLE_SCALE = 100 m` | **`REVIEW_SAMPLE_SCALE`**（【改动35】，原 10 m；【改动41】改为 30 m） |
| 能否抽到"被删像元" | **不能**（这类点在新标签下已不是洪涝） | 能，第 3、4 层就是（但**必须**配【改动40】的 `dropNulls: false`，否则被整层剔除，见 3.9） |
| 能否抽到"漏检候选" | **不能**（六层之外，`label = −1`） | 能，第 5 层就是（【改动44】新增，同样必须配 `dropNulls: false`） |

每层点数取 `min(该层上限, 该层实际像元数)`，像元不足自动少抽；某层像元数为 0 时该层不出点。各层像元数在 Console 里以频率直方图打印。

> **【改动45】配额已定稿**：改为 20 / 20 / 20 / 100 / 100 / 100，每场 360 点。依据是 30 m 分层诊断的实测格数（`2016_0630` 六层 1,794,269 / 92,940 / 156,065 / 51,615 / 86,301 / 38,397；`2023_0719` 层 2 为 0，其余 1,098,431 / 9,151 / - / 5,352 / 11,631 / 5,982），上限远低于格数，`min()` 不会压点；`2023_0719` 层 2 按构造为空（该场 S2 覆盖 1.000，`mediumFlood01` 要求 `s2Valid.not()`），故两场实际返回点数应为 360 / 340。
>
> **为什么 3/4/5 给到 100、0/1/2 只留 20**：层 3/4/5 是唯一带阈值信号的层（层 3/4 是「取消四条绝对阈值后会新进来的像元」，层 5 是「取消光学项后会新进来的像元」），判读它们的真洪比例**直接等于**对应那组阈值放宽到端点时的收益精确率；单场 100 点把误删率 CI 从 40 点时的 ±12.6pp 压到 ±8.0pp，两场合并 200 点约 ±5.7pp。层 0/1/2 对四阈值完全不敏感（放宽到 −99/−99/+1/+1 时 135 点预测零变化），保留 20 点只做标签抽查——**精度评价留到新阈值重跑主脚本后另抽 0/1/2 层，不在这批点上勉强兼顾**。

**【改动35】抽样尺度与统计尺度分离**：判读点的 `scale` 从 `SAMPLE_SCALE`(100 m) 换成 `REVIEW_SAMPLE_SCALE`（`validation_review.js:1504`；【改动38】前的行号是 1723，【改动40】前的行号是 1486）。动机是不用统计尺度的百来米聚合值——用 100 m 会把点位落到格中心、取值是格内聚合值，双方测的不是同一块地（100 m 格在武汉纬度东西向仅约 86 m，一个格子里装的是上百个像元的均值或多数类）。

> **【改动41】该常量已由 10 m 改为 30 m**（`validation_review.js:78`）：【改动35】原取 10 m 以求"判定尺度 = 判读尺度"，但 10 m 下点位过多、单场判读台跑不出来，故放宽到 30 m 折中（仍是像元级，非格内大幅聚合）。**原"= 判读尺度"的表述随之作废**：30 m 不等于判读员所看的尺度。**已知代价**：`VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` / `MNDWI` 都变成 30 m 聚合值，而它们是【改动34】四个阈值的直接输入，用聚合值标定像元级阈值不能直接回填主脚本的 10 m 逻辑。详见第 9 节变更记录与 8 节待办。

同一改动还包含一处**连带的必要修复**：4.10b 的分层像元直方图也从 100 m 改到 `REVIEW_SAMPLE_SCALE`（`validation_review.js:1121`；【改动38】前的行号是 1219，【改动40】前的行号是 1112）。直方图计数单位必须与抽样单位相同，否则 `min(该层上限, 该层像元数)` 拿到的是"100 m 格数"，会把像元少的层压到上限以下（例：某层 10 m 有 1800 个像元、落到 100 m 只剩 18 格，就只会抽 18 点而不是 20 点）。该式中的"像元数"随【改动41】也变成 30 m 格数，**只会更小**，实际点数可能进一步低于配额上限。

该常量只用于第二部分的判读点抽样与分层计数，**不动任何统计量、不动特征栈、不动四个阈值**，因此 Summary 表与阈值标定都不受影响。

### 3.4 判读面板与导出增补

- 面板证据区新增：**抽样层**、`VV_pre` / `VH_pre`（含非水要求阈值）、`VV_post_c` / `VH_post_c`（含水体要求阈值）——判断"事件前是不是已经是水"必须看这四个数。
- 导出列新增：`split`、`stratum`、`stratum_name`、`new_label`、`old_label`、`old_sar_flood`、`VV_pre`、`VH_pre`、`VV_post_c`、`VH_post_c`。
- 自查模式（`REVIEW_HIDE_PSEUDO = false`）下额外显示分层图层，以及 `split` / 新旧标签 / `conf_*`；盲判模式（默认）一概不显示。

### 3.5 事件按 `tune` / `valid` 留出

`VALIDATION_EVENT_NAMES`（独立验证集，不参与调阈值）：

```
Wuhan_2016_0630  历史极值、大面积
Wuhan_2017_0824  强制 L1C（唯一的非 L2A 源）
Wuhan_2021_0823  多云、低面积
Wuhan_2023_0719  A→B 降级
Wuhan_2025_0607  最新年度
```

其余事件 `split = 'tune'`，用于标定 4 个阈值。**`Wuhan_2020_0705` 故意留在调参集**——第一轮已判读的 401 点（`csvdata/validation_points/Wuhan_validation_reference_20200705.csv`）会用于调参，同一场不能再当独立验证。

**当前默认只跑两场**（`RUN_EVENT_NAMES`，【改动44】2026-10-20 定）：`2016_0630`、`2023_0719`。两场都在上面的 `VALIDATION_EVENT_NAMES` 里，因此本轮的 `split` 全是 `valid`：

| 事件 | `split` | 说明 |
| --- | --- | --- |
| `Wuhan_2016_0630` | `valid` | 面积最大（77.02 km²）、S2 有效覆盖仅 0.231（光学最弱）、本次新增面积占总新增 26.6% → SAR 信号可与光学隔离，最利于检验第 5 层与四条 S1 阈值 |
| `Wuhan_2023_0719` | `valid` | 面积最小（2.80 km²）、per100 最低（1.72）、S2 覆盖 1.00（光学最好）→ 用于判「低面积是真漏检还是正确剔除」 |

> **2026-10-23 更新（【改动50】）**：`RUN_EVENT_NAMES` 已改为**第 2 轮那三场**（`Wuhan_2020_0705` / `Wuhan_2021_0823` / `Wuhan_2023_0618`），用于把旧口径下已判读的 **385 点**在现值口径（SCL_AND_QA60 + `VH_pre = −23` + `NDVI` 取 median）下重取像元值。上表两场的 700 点批次**保留未删**，由 `RECOLLECT_SET` 切回 `'2307'` 仍可重跑。上一段「第 2 轮那三场不再引用」的结论仅对**重新抽点**成立，对**固定点重采**不成立——重采不引入新样本，只是换口径取数。详见 3.14 节。

扩跑时把 `RUN_EVENT_NAMES` 改回 `null`（全量 18 场），或写成 `var RUN_EVENT_NAMES = tuneEventNames();`（只跑调参集）；`VALIDATION_EVENT_NAMES` 名单不用改，未参与判读的事件不会出现在判读台里。

**2026-10-23（【改动50】）**：`RUN_EVENT_NAMES` 现为三场（`2020_0705` / `2021_0823` / `2023_0618`），按现行 `VALIDATION_EVENT_NAMES` 重算 `split` 的结果与第 2 轮旧表**完全一致**（`2021_0823` → `valid`，另两场 → `tune`），故 385 点的 `split` 列不需要写死、由 `eventSplit(r.name)` 自动得出且与旧 CSV 逐行相同。修改后本节上表的「只跑两场」描述已过期，仅作【改动44】的历史记录保留。

### 3.6 【改动37】移除训练样本点链（本文件只留判读）

**为什么删**：本文件已定为「只用于目视判读精度评价」，而 `buildEvent` 4.13 那条按 `label` 抽正负两类的样本点链，产物只有样本 CSV，判读台完全不消费；它的三个导出开关也都关着。留着有三项成本：

1. 每场白跑一次 `scale = SAMPLE_SCALE`(100 m) × 每类 `POINTS_PER_CLASS`(200) 点的 `stratifiedSample`；
2. 一次 `samples.size()` 阻塞往返，与 `code/pseudo_labels1.js` 全量跑报错（`Failed to send on XMLHttpRequest`）同型；
3. 口径冲突——主脚本【改动36】已把样本点改到 10 m，这里仍是 100 m，`EXPORT_PER_EVENT` 一翻 `true` 就会静默导出错误尺度的样本。

**删掉的内容**（`validation_review.js`）：

| 位置         | 内容                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 节        | `POINTS_PER_CLASS`（原 200）、`SAMPLE_SELECTORS`（原 18 列）                                                                                       |
| 4.13       | 配额 `nFloodC` / `nNonFloodC`、`stratifiedSample({classBand:'label' … seed: SAMPLE_SEED})`、`.map` 打事件属性、`nSamples = samples.size().getInfo()` |
| 4.13 print | 「样本 N 条」一段                                                                                                                                 |
| 4.14       | `summary.sample_count` / `summary.status` 不再由样本数决定（当时固定为 `null` / `'OK'`；这两个字段连同整个 4.14 已在【改动38】删除）                                        |
| 4.16       | return 对象的 `samples` 键                                                                                                                     |
| 5 节        | `allSamples` 合并、`allSamples.size()`、两条 `aggregate_histogram`、print 里的「有样本的时段」（改为「跳过（无 S1）的时段」）                                             |
| 7 节        | `EXPORT_ALL`、`EXPORT_PER_EVENT` 两个开关及其两块导出                                                                                                 |

**保留的内容**：`SAMPLE_SCALE`(100 m，统计尺度)、`SAMPLE_SEED`（判读点抽样仍在用）、4.10b 分层带与 `stratumHist`、4.11 特征栈、`reviewImage`、`counts` 与 4.12/4.14/4.15 统计（这三段在【改动38】又被整体删除，见 3.7）、第二部分整段。

**对判读零影响**：判读点走的是 `buildReviewPoints()`（`classBand:'stratum'` 分层、`scale = REVIEW_SAMPLE_SCALE`、`seed = SAMPLE_SEED`），与 4.13 的样本链互不引用——`samples` 在删除前除导出与 print 外无任何消费者。判读点的数量、位置、顺序与随机性都不变。

**注意**：当时 `summary.sample_count` 列恒为 `null`（【改动38】后该列已不存在）。若与 `csvdata/pseudo_labels/Wuhan_2016_2025_Flood_Event_Summary11.csv` 对比，该列是真值缺失，不要当成 0 参与统计。

### 3.7 【改动38】移除汇总表链（本文件不再产出任何汇总 CSV）

**为什么删**：【改动37】之后，本文件剩下的产物只有两样——判读结果 CSV，和 `buildEvent` 里那条逐场汇总表链。后者是第一阶段 `validation_points.js` 的遗留：`SUMMARY_SELECTORS` 41 列 + `summaryBase()` + 4.12 `counts` + 4.14 汇总行 + 4.15 S2 质控 + `summaryFC` + `EXPORT_SUMMARY`。判读台一个字段都不读，却每场都要付代价：

1. 4.12 `countImage`(8 波段) 的 `reduceRegion` + `getInfo()`：一次全幅像元计数往返；
2. 4.14 `nFloodAt(-3.5)` / `nFloodAt(-4.5)` 两次全幅 `sum`、`s1_valid_cover` 一次全幅 `mean`、两次 `pixelArea` 全幅 `sum`；
3. 4.16 之前的 `print('每时段汇总表:', summaryFC)` 一句就会把整条链拉起来求值——Console 里看不到汇总表，代价却照付。

**删掉的内容**（`validation_review.js`）：

| 位置 | 内容 |
| --- | --- |
| 1 节 | `LOW_S2_COVER_MIN` / `MIN_HIGH_FLOOD_SHARE` / `NO_OPTICAL_COVER` 三个质控阈值、`SUMMARY_SELECTORS` 41 列 |
| 4.12 | `countImage`(8 波段) + `counts` 的 `reduceRegion().getInfo()` + 两条像元数 print |
| 4.14 | `sensCommon`（原定义处）、`nFloodAt(thr)`、`summary` 全字段赋值（7 列 counts、`s1_valid_cover`、`debias_mode`、`vv_offset_db` / `vh_offset_db`、`offset_spread_db`、`n_flood_at_m35` / `m45` / `flood_sens_ratio`、`flood_area_km2` / `valid_area_km2`、`sample_count` / `status`） |
| 4.15 | S2 光学覆盖质控（`n_valid_px` / `s2_cover_valid_frac` / `high_flood_share` / `s2_qc_flag`）与 `NO_OPTICAL` 警告 print |
| 4.16 前的 `summaryBase()` | 41 列基础字段构造器及它的两个调用点（跳过分支、4.14） |
| 4.16 | return 对象的 `summary` 键；跳过分支简化为 `{name, skipped:true}` |
| 5 节 | `summaryFC` 构造与 `print('每时段汇总表:', summaryFC)` |
| 7 节 | `EXPORT_SUMMARY` 开关与其导出 |

**保留的内容与理由**：

- `sensCommon` 本身保留，但定义迁到 4.16 `if (DIAG)` 分支内（`s1Valid.and(lowSlope).and(nonPermanentWater).and(opticalFlood.or(s2Valid.not()))`）——它是 DIAG 五档阈值敏感性分析唯一剩下的消费者；
- `lowSlope` / `nonPermanentWater` / `opticalFlood` / `s2Valid` / `floodUsed` / `nonFloodUsed` / `highFlood01` / `mediumFlood01` / `highNonFlood01` / `mediumNonFlood01` 全部保留——它们是 `label`、`conf_*`、`stratum` 的上游，判读链依赖；
- `s1preCol` / `s2srCol` / `s2l1cCol`、`avail`、`s2Source` 全部保留——既喂真影像合成，也喂数据可用性检查与跳过判定。

**对判读零影响**：判读点走 `r.reviewImage`（4.11 特征栈 + `stratum` + 新旧标签 + 4 个阈值输入），`stratumHist` 走 4.10b，都与 4.12/4.14/4.15 无引用关系。判读点的数量、位置、顺序与随机性不变；`REVIEW_SELECTORS` 27 列一个不少。

**副作用**：Console 不再打印每场「洪涝 N 像元 / 非洪涝 N 像元」，也不再打印逐景偏移与 S2 质控摘要——这些量要么看主脚本 `code/pseudo_labels1.js` 的 Summary 表，要么把 `DIAG` 打开看诊断输出。另：4.4 的 `vv_offset_db` / `vh_offset_db` 记录说明、`S2_INDEX_STAT` 的 `s2_index_stat` 口径记录说明，都已在注释里标注「随汇总表移除」。（4.5b 的 `s2_valid_px` 同口径说明随该段在【改动39】一起消失。）

**边界**：本文件不再有任何 `Export`。以后要汇总表就在主脚本里跑，不要在判读台里恢复这条链——它每场多付 5～6 次全幅 reduce 往返，而判读本身不需要这些数。

### 3.8 【改动39】移除 S2 后窗越界尾段诊断（4.5b / `S2_TAIL_DIAG`）

**为什么删**：4.5b 是【改动31】为解决「逐景 `max` 把下一场暴雨的水并进本场标签」而加的诊断——它比较「整窗有效像元」与「只在重叠尾段有效的像元」(`n_tail_excl`)，输出一个 5% 阈值结论（>5% 就别截、≤5% 可以截）。它的历史使命已经完成：

- 三场曾命中的事件（`Wuhan_2020_0628`、`Wuhan_2024_0621_0628`、`Wuhan_2025_0522`）的 `s2PostEnd` 都已按诊断结果写进事件表；
- 按当前事件表实测**越界命中 = 0**（`s2WindowOverlapHits` 对 18 场暴雨两两比对，`s2PostEnd` 已定案后无任何一场后窗伸进下一场）；
- 该诊断的 `reduceRegion` 本来就包在 `if (tailHits.length > 0)` 之内，命中为 0 时**不产生任何 GEE 请求**——所以这一档省的不是算力，是代码量与一处开关。

**删掉的内容**（`validation_review.js`）：

| 位置 | 内容 |
| --- | --- |
| 1 节 | `var S2_TAIL_DIAG = true;` 与其注释块 |
| 4.5b | 整段诊断：`tailHits` / `tailCutJs` / `tailHeadCol` / `tailCol` / `tailHeadValid` / `tailValid` / `tailDiag`(5 波段 `ee.Image.cat`) / `reduceRegion` / `nWindowValid` / `nHeadValid` / `nTailExcl` / `tailExclShare` / 三条 `print` |
| 注释 | 4.5b 标题块、`s2WindowOverlapHits` 里"两处共用一条判定"、`s2ValidBand` 里"与尾段诊断共用同一写法"、事件表 `Wuhan_2025_0522` 里"【改动31】诊断也不再触发"、对照事件说明里"与尾段诊断都会跳过" |

**保留的内容与理由**：

- **`s2WindowOverlapHits(ev)` 保留**——它是纯 JS 判定函数，末尾的【改动29】启动自检 `reportS2WindowOverlaps()` 仍靠它打全表；删掉它等于拆掉护栏。
- **`reportS2WindowOverlaps()` 与它的调用保留**——脚本加载时跑一次，不连 GEE、零算力，是"以后新增事件或改窗时自动发现越界"的唯一机制。
- `s2ValidBand` / `isoDate` / `bjToUTC` / `S2_POST_PAD_DAYS` / 事件表的三个 `s2PostEnd` 全部保留（各有主流程用途）。

**对判读零影响**：4.5b 只做诊断打印，不写任何被 `label` / `stratum` / `reviewImage` / `stratumHist` 引用的量。判读点数量、位置、顺序与随机性不变。

**副作用**：Console 不再出现 `【改动31】… S2 后窗越界尾段诊断` 这一组打印。**注意**：当前窗口下它本来就不会打印（命中为 0），所以正常全量跑的 Console 输出**看不出差别**——不要用"Console 没变"反推改动没生效。

**若要重新量化**：按 `doc/labelConsole2.md` 的口径单独跑（`Wuhan_2025_0522` 那组数：整窗 755,178 px、只在尾段有效 4,444 px = 0.6%）。不要在判读台里恢复这条链。

### 3.9 【改动40】判读点抽样显式 `dropNulls: false`（修复第 3/4 层被整层剔除）

**现象（2026-10-14 实测）**：`RUN_EVENT_NAMES` 三场里 `Wuhan_2020_0705` 的 Console 直方图给出五层像元数 `0: 2002402.6 / 1: 160303.0 / 2: 33962.7 / 3: 75502.4 / 4: 24535.7`，层表与配额表逐项对齐（诊断输出 `["0:nonflood=20","1:high_flood=20","2:medium_flood=20","3:cut_prewater=40","4:cut_postweak=40"]`），按 `min(上限, 像元数)` 本场应出 **20/20/20/40/40 = 140** 点；实际 Console 打印 `{"Wuhan_2020_0705": 60}`——恰好是 0/1/2 三层之和，第 3、4 层一个点都没有。

**根因**：`reviewImage` 里带着 `label` 波段（4.10 的 `sampleImage = featureStack.addBands(label)…`，`reviewImage` 由它派生），而 `label` 的掩膜是 `knownArea = floodUsed.or(nonFloodUsed)`（4.10）。第 3/4 层的定义 `droppedByNewThr = oldFloodUsed.and(floodUsed.not())` 按构造就落在 `knownArea` **之外**，所以这两层的候选点在 `label` 波段上恒为 no-data；第 0/1/2 层全部在 `knownArea` 之内，`label` 有值。`stratifiedSample` 默认 `dropNulls: true`，会丢弃**任一**波段为 null 的样本，于是第 3/4 层被整层剔除，返回的正好是 60。

> 注意这不是"第 3/4 层没有像元"，也不是"直方图数成 0"——两者都被本次实测推翻。原始注释「label 保留掩膜 → Unknown 区域不会进入抽样」（4.10b 之前）描述的是作者本意，但它同时把差异层也筛掉了，属副作用。

**改动（`code_accuraccy/validation_review.js`）**：

| 位置（改后行号，已含【改动41】的位移） | 改动 |
| --- | --- |
| 文件头 `:24-26` | 差异清单新增第 6 条：【改动40】抽样显式 `dropNulls:false` + "请求数 vs 实际返回数"诊断 print |
| `:1143-1145` | `label` 保留掩膜处的注释扩写，点明"抽样时必须配 `dropNulls:false`（见 7.1 `buildReviewPoints`）" |
| `:1509-1516` | `stratifiedSample` 参数块新增 `dropNulls: false`（位于 `seed` 之后、`tileScale` 之前） |
| `:1491` | `total === 0` 的早退返回由 `FeatureCollection` 改为 `{fc: ee.FeatureCollection([]), requested: 0}` |
| `:1519-1532` | `buildReviewPoints(r)` 返回值改为 `{fc, requested}`（`requested = total`），函数头补注释说明两数不等即代表有波段掩膜在筛点 |
| `:1539` / `:1541-1551` | 新增 `REVIEW_REQUESTED`；`results.forEach` 改读 `built.fc` / `built.requested` |
| `:1555-1558` | 新增诊断 print：`【改动40】请求点数 vs 实际返回点数（不等即有波段掩膜在筛点）`（`:1555` 注释、`:1556-1558` print 本体） |

未改动：原有那条 `print('判读事件与候选点数…')`（`:1553-1554`）保留原样，`REVIEW_COUNTS` 语义不变（仍是实际返回点数）；导出 29 列不受影响（`label` 本就不在 `REVIEW_SELECTORS` 里）。

**改后预期**：`Wuhan_2020_0705` 打印 `140 → 140`（20/20/20/40/40），三场上限 420。若仍出现两数不等，新 print 会直接指出还有别的波段在筛点。

> 【改动41】追上来的影响（2026-10-14 补注）：上面「140 → 140」是 **10 m 口径**下的预期。该常量随后被【改动41】改为 30 m，分层直方图的计数单位随之变成 30 m 格，`min(40, 该层格数)` 里的格数变小，因此**请求数不一定还是 140**（可能低于 140，极端情况层 3/4 的格数被压到很小）。判据不变：**箭头两侧相等**即说明没有波段把候选点筛掉；「等于 140」不再是判据。

**验证情况**：**未在 GEE 实跑**（本次会话 `ops_bash` / `pwsh` 两个后端均不可用，`node --check` 未能执行），语法为人工逐行核对。`dropNulls` 默认值为 `true` 是从"恰好多丢第 3/4 两层"的行为反推的，**未核对 GEE 官方文档**——若要严格确认，需在 GEE 文档或实跑中验证。

### 3.10 【改动41】判读点抽样尺度由 10 m 改为 30 m

**触发（2026-10-14）**：【改动35】把判读点抽样尺度设成 10 m（= 判读尺度），但 10 m 下点位过多，单场事件在 Code Editor 里跑不出来，一次判读都完不成。故把 `REVIEW_SAMPLE_SCALE` 放宽到 30 m 取折中：仍是像元级（不是 100 m 的格内大幅聚合），但点数比 10 m 少一个量级。

**改动**：只改了一处常量赋值，其余全是同步注释。

| 位置（改后行号） | 改动 |
| --- | --- |
| `:68-78` | 常量块头部注释改写：删掉"判定尺度就是判读尺度，两者必须一致"的断言（30 m 下不再成立），改为【改动41】的折中理由与已知代价 |
| `:78` | `var REVIEW_SAMPLE_SCALE = 10;` → `= 30;`；同行注释由"判读点抽样尺度（m）：= 判读尺度"改为"判读点抽样尺度（m）" |
| `:27-29` | 文件头差异清单新增第 7 条：【改动41】 |
| `:1112-1118` | 4.10b 直方图注释：把"从 100 m 改为 10 m"的定点写法改回变量名，加一行【改动41】说明 |
| `:1380-1381` | 7.1 导语注释：同步尺度表述（原写"10 m = 判读尺度"） |
| `:1497-1504` | `stratifiedSample` 的 `scale` 注释：同步，并写明 30 m 聚合值不能直接用于标定像元级阈值 |

**未改动**：`SAMPLE_SCALE = 100 m`（统计尺度）、特征栈、四个 S1 阈值（`VV_PRE_NONWATER_TH` / `VH_PRE_NONWATER_TH` / `VV_POST_WATER_TH` / `VH_POST_WATER_TH` 的值一个没动）、两个相对阈值、配额表 `REVIEW_POINTS_PER_STRATUM`（当时仍 20/20/20/40/40；【改动44】后为六层 20/20/20/40/40/40）、当时的五层定义、`REVIEW_SELECTORS` 27 列（导出加 `reference` / `confidence` 为 29 列）、判读面板与导出逻辑。该常量的两个使用点（`:1121` 分层像元直方图、`:1504` 判读点抽样）都是引用变量，随常量联动，无硬编码 10。

**连带影响**：

- 分层像元直方图的计数单位变成 30 m 格 → `min(该层上限, 该层像元数)` 里的像元数变小，实际点数可能进一步低于 140/场；
- 点位（经纬度）与 10 m 那批完全不同，两次导出不可合算（已实测：30 m 单场 60 点与 10 m 三场 141 点里的同场点，坐标逐点无一相同）；
- 导出的 `VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` / `MNDWI` 变成 30 m 聚合值。

**已知代价（标定前必须考虑）**：这四个后向散射列正是【改动34】四个阈值的直接输入。用 30 m 聚合值去标定像元级阈值，**标定结果不能直接回填主脚本 `code/pseudo_labels1.js` 的 10 m 逻辑**。若最终目的是给主脚本定阈值，应在标定阶段回到 10 m 抽样；若确定长期用 30 m，则需在文档中明确"阈值按 30 m 口径标定"并同步调整主脚本尺度。

> **【改动43】（2026-10-20）已按后者处置**：主脚本 `SAMPLE_POINT_SCALE` 由 10 m 改为 30 m，与本节 `REVIEW_SAMPLE_SCALE = 30` 对齐，口径冲突消解——判读结果可回填主脚本，【改动42】的 `VH_pre = −23` 也是在 30 m 口径下标定的。**新增的未决项**：该常量只作用于主脚本 4.13 的 `stratifiedSample`，若后续有人把它改回 10 m，本节代价原样复活。

**验证情况**：**未在 GEE 实跑**；本次会话两个执行后端均不可用，`node --check` 未能执行。改动是一处数值赋值，语法风险为零，行号已逐条 `ops_grep` 复核。

### 3.11 【改动44】新增第 5 层「漏检候选」+ 判读事件换成 `2016_0630` + `2023_0719`

**触发**：`csvdata/validation_points/判读结果分析与阈值评价_20261019.md` 第 10 节把「缺漏检点抽样」列为四个缺口之一——385 个判读点里 `new_label = 0 且 reference = 1` 的点为 **0**，所以 `Recall` 恒为 1.000 是抽样设计的产物，不是标签质量。原文档设想的补法是「新规则判非洪、但相对阈值成立」的一层，但该定义在本脚本里是**空集**（见下）。

**关键订正（原先设想的漏检层定义不成立）**：`oldSarFlood01` 末尾已 `.and(s1Valid)`（`validation_review.js` 4.10b），所以 `oldSarFlood01 ∧ ¬s1Valid`（"SAR 相对下降成立但缺 S1 有效观测"）恒为空集。这个错误定义原也写在 `code_accuraccy/阈值合理性与精度评价流程.md` 的同名小节里，已同轮订正。

**实际采用的第 5 层定义**（`validation_review.js` 的 `missedByOptical`）：

```js
var missedByOptical = sarFlood01.and(s2Valid).and(opticalFlood.not())
  .and(nonPermanentWater).and(lowSlope).unmask(0);
```

即「SAR 六条全过（含 `s1Valid`）∧ 窗口内有 S2 ∧ 光学判非水 ∧ 非永久水 ∧ 坡度合格」。这类像元 `floodUsed` 与 `nonFloodUsed` 都不成立 → `knownArea = false` → 最终 `label = −1`（掩膜未定）。

**改动**：

| 位置                          | 改动                                                                       |
| --------------------------- | ------------------------------------------------------------------------ |
| 文件头差异清单                     | 新增第 8 条【改动44】（含空集勘误）                                                     |
| 4.10b 注释块                   | 补第 5 层含义、`label = −1` 推导、构造性漏检说明、空集勘误                                    |
| `samplable`                 | `knownArea.or(droppedByNewThr)` → 再 `.or(missedByOptical)`               |
| `stratum` 链                 | 新增 `.where(missedByOptical, 5)`（放在最后，避免被 0 覆盖）                           |
| `stratumHist` print         | 文案补 `/ 5=【改动44】漏检·SAR说水光学说干`                                             |
| `REVIEW_STRATA`             | 新增 `{value: 5, key: 'missed_optical', …}`                                |
| `REVIEW_POINTS_PER_STRATUM` | 新增 `missed_optical: 40`（六层合计 200 点/场；40 是临时值，【改动45】已按分层诊断定稿为 100，见 3.12） |
| 分层图层配色                      | `max: 4` → `5`，palette 追加 `'000000'`                                     |
| `RUN_EVENT_NAMES`           | 三场 → 两场（`2016_0630` / `2023_0719`）                                       |
| 面板用法文案                      | 五层 → 六层，点明「后三层是判断新阈值松紧的关键」                                               |

**未改动**：`SAMPLE_SCALE = 100`、`REVIEW_SAMPLE_SCALE = 30`、四条阈值、`REVIEW_SELECTORS` 27 列、`buildReviewPoints` 逻辑（配额表多一项后自动生效）。

**静态校验**：`node --check code_accuraccy/validation_review.js` 通过；`node --check code/pseudo_labels1.js` 同样通过（该文件本轮未改）。

**验收步骤**：GEE Run → Console 看「判读分层像元数」是否出现键 `5`；再看「请求点数 vs 实际返回点数」两数是否相等（判据是相等，不是等于某个具体数）。若第 5 层格数为 0，属该场没有此类像元，不是 bug。

**未在 GEE 实跑**（AI 无法执行 GEE 脚本）。

### 3.12 【改动45】配额定稿：20 / 20 / 20 / 100 / 100 / 100（2026-10-20）

**【改动44】落地后先跑了一次 30 m 分层诊断**（只 Run `validation_review.js`，不开始判读），实测格数：

| 层 | `2016_0630` | `2023_0719` | 配额 |
| --- | --- | --- | --- |
| 0 `nonflood` | 1,794,269 | 1,098,431 | 20 |
| 1 `high_flood` | 92,940 | 9,151 | 20 |
| 2 `medium_flood` | 156,065 | **0** | 20 |
| 3 `cut_prewater` | 51,615 | 5,352 | **100** |
| 4 `cut_postweak` | 86,301 | 11,631 | **100** |
| 5 `missed_optical` | 38,397 | 5,982 | **100** |
| 合计 | 2,219,587 | 1,130,546 | **360**（`2023_0719` 实得 340） |

`2023_0719` 层 2 为 0 是**构造性**的：该场 `s2_cover_valid_frac = 1.000`，而 `mediumFlood01` 要求 `s2Valid.not()`，故整场没有 Medium 像元。不是 bug，也不影响其他层。

**配额为什么这样分**：

- **层 3/4/5 → 100**。这三层是唯一带阈值信号的层：层 3+4 合并恰为 `droppedByNewThr`（"取消四条绝对阈值后会新进来的像元"），层 5 是"取消光学项后会新进来的像元"。判读它们的真洪比例，**直接等于**对应那组阈值放宽到端点时的收益精确率。Wilson 区间：单场 40 点 ±12.6pp、60 点 ±10.2pp、**100 点 ±8.0pp**，两场合并 200 点约 ±5.7pp；40 点连"误删率是 10% 还是 30%"都分不开。
- **层 0/1/2 → 20（不扩）**。这三层对四阈值完全不敏感（实测放宽到 −99/−99/+1/+1 时 135 点预测零变化），保留 20 点只做标签抽查。**精度评价留到新阈值重跑主脚本后另抽 0/1/2 层**——一层抽样无法同时服务"调阈值"与"算精度"，因为层 3/4/5 的像元 `label` 为 −1 或已被剔除，根本不在 `knownArea` 的混淆矩阵内。

**改动**：仅 `REVIEW_POINTS_PER_STRATUM` 的 3/4/5 三个数（40 → 100），并同步 1463 行的总量注释（每场 200 → 360，全量 18 场 3600 → 6480）。`REVIEW_STRATA`、`stratum` 链、`samplable`、`missedByOptical`、`RUN_EVENT_NAMES`、四阈值、两个尺度常量、`REVIEW_SELECTORS` 均未动。

**静态校验**：`node --check code_accuraccy/validation_review.js` 通过。

**验收步骤**：GEE Run →「请求点数 vs 实际返回点数」应为 **360 / 340**（差值 20 = `2023_0719` 层 2）。**配额变更后同 seed 的 `stratifiedSample` 不再保证包含旧点**，先前那批 180 / 160 点须整批作废，不得与新配额的点混用。

**未在 GEE 实跑**（AI 无法执行 GEE 脚本）。

---

### 3.13 【改动48】判读台整块停用 + NDVI 改 median + 固定点重采（2026-10-22）

**触发**：NDVI 与 MNDWI 共用 `S2_INDEX_STAT`（`:128` 仍为 `'max'`，合并点在 `:934` 的 `s2Idx`），于是 NDVI 也取"窗口内最绿那一景"、MNDWI 取"最湿那一景"，两者可能不是同一天。实测后果：`MNDWI ≥ 0.2 ∧ NDVI ≥ 0.5` 共 **50 点**（层 1:2 / 层 3:5 / 层 4:**43**），其中仅 1 点真洪，`VV_diff` 中位 −4.97、`VV_post_c` −14.11 —— 一个月内既最湿又最绿的组合在物理上就是湿土。改用 median 后 `NDVI(max) − NDVI(median)` 即"被淹压低幅度"，本地可直接算，不需要新增列。

**为什么必须解耦而不是整体切 median**：`mndwi` 是 `opticalFlood = mndwi.gt(MNDWI_THRESHOLD)` 的唯一输入，把它也换成 median 就等于改判洪规则本身（要重跑主脚本出 `Summary14`），不属于"重采判读点"。故 `S2_INDEX_STAT` 保持 `'max'`、`mndwi` 仍走 `s2Idx`，只让 `ndvi` 独立走 `s2IdxCol`。NDVI 全程不参与 `label` / `stratum` / `conf_*`（全文件只有 `:952` 取值、`:1191` 进 `featureStack` 两处），所以这一改动对标签零影响。

**为什么不用 seed 重现旧点**：`S2_CLOUD_MASK` 已由 `'QA60'` 换成 `'SCL_AND_QA60'`（【改动46】），`mndwi → opticalFlood → highFlood01 → stratum` 的像元集合整体改变。主脚本 Summary12→13 只改这一个变量，实测 `high_flood_share` **18/18 场全变**、面积 **14/18 场变**（`2023_0719` −29%、`2021_0510` +35%）。层里的像元换了，同一 seed 抽出的必然是另一批点，**只能把旧点坐标原样送回去取像元值**。

**改动清单**（`code_accuraccy/validation_review.js`，1975 → 2776 行）

| # | 位置 | 动作 |
| --- | --- | --- |
| 1 | `:952` | `var ndvi = s2Idx.select('NDVI').rename('NDVI');` → `var ndvi = s2IdxCol.select('NDVI').median().clip(roi).rename('NDVI');`（含 6 行动机注释） |
| 2 | 原 `:1538`–`:1974` | **整块逐行加 `// ` 注释**：7.1 建点（`histCount` / `buildReviewPoints` / `REVIEW_EVENTS`…`REVIEW_REQUESTED` / `results.forEach` / 三条 print / `allReviewPoints` / `EXPORT_BLANK_SHEET`）、7.2 判读状态与图层管理、7.3 判读面板、末尾启动调用 `renderEventLayers(); updateCurrent(true);` |
| 3 | 文件末尾 | **新增 7.4 固定点重采块**（约 770 行，其中 700 行是内嵌坐标数组）：`RECOLLECT_MODE` / `RECOLLECT_POINTS` / 按事件分组 `sampleRegions` / `Export.table.toDrive` |

**未改动**：`S2_CLOUD_MASK`（保持 `'SCL_AND_QA60'`）、`S2_INDEX_STAT`（`'max'`）、`mndwi` 口径、四阈值、`REVIEW_SAMPLE_SCALE = 30`、`REVIEW_STRATA` / `REVIEW_POINTS_PER_STRATUM` / `STRATUM_NAMES` / `REVIEW_SELECTORS`（重采仍用到）、`RUN_EVENT_NAMES`、`buildEvent` 全部逻辑、`reportS2WindowOverlaps()` 启动自检。

**重采块要点**（`code_accuraccy/validation_review.js` 末尾）

- **坐标内嵌**：700 条 `[point_id, longitude, latitude, event_id]` 四元组取自 `csvdata/validation_points/Wuhan_validation_reference1606_2307.csv`，约 32 KB。内嵌比上传 asset 少一个失败点。
- **按事件分组**：`byEvent[p[3]]` 分组后，每场只用自己的 `r.reviewImage` 采样，`2016_0630` 的点不会拿到 `2023_0719` 的影像上取值。`event_id` 直接内嵌而非从 `point_id` 正则切，因为 `system:index` 可能是非数字串。
- **不传 `dropNulls`（也传不了）**：`Image.sampleRegions` 的签名是 `(collection, properties, scale, projection, tileScale, geometries)`，**没有 `dropNulls`**，传了直接报 `Unrecognized arguments (dropNulls)`。它与 `stratifiedSample` 的丢点机制不同：`stratifiedSample` 按"任一波段为 null"筛样本，`sampleRegions` 只在**影像在该点位整体无值（被掩膜）**时不返回该点。所以真正要处理的是掩膜，见下面的 `unmask(-1)`。
- **采样前必须 `unmask(-1)`（【改动49】，实测必需）**：首次重采只回来 **98/700** 点，丢掉的 602 点里 596 个旧 `new_label = −1`、6 个在新口径下也变成 −1 —— **保留 ⟺ 新 `knownArea` 为真**。根因是 `reviewImage` 携带的 `label` 带掩膜 = `knownArea`、`stratum` 带掩膜 = `samplable`，落在掩膜外的点位 `sampleRegions` 直接不返回。改为 `r.reviewImage.unmask(-1).sampleRegions({...})` 后掩膜消失；`unmask(-1)` 的语义恰好对齐（"不在 `knownArea`" = `new_label` 的 −1，"不在任何一层" = `stratum` 的 −1），其余波段本来就是 `unmask(0)` / 无掩膜，填 −1 不改变取值。
- **不显式传 `projection`**：只给 `scale: REVIEW_SAMPLE_SCALE`（30），显式传 `'EPSG:4326'` 会让 `scale` 的米单位失真。
- **导出 27 列**（`REVIEW_SELECTORS`，不追加 `reference` / `confidence`）：本地按 `point_id` 与旧 CSV join，diff 只落在该变的列上。`stratum_name` 列为空属正常，按 `stratum` 值映射即可。
- **保留 `stratumHist` 诊断**：`buildEvent` 内的计算与 print（`:1177-1180`）不在注释区，新块又补了一条 `print('【改动48】' + r.name + ' 待重采点 ' + pts.length + ' / 分层格数', r.stratumHist)`。

**验收（必须逐条核对，第 3 条是本轮唯一强不变量）**

| 检查 | 期望 | 不符含义 |
| --- | --- | --- |
| 导出行数 | **700** | 少于 700 → 影像在该点位仍被掩膜（检查是否漏了 `unmask(-1)`），或事件分组错 |
| `point_id` 集合 | 与旧 CSV 全等 | 有缺 → 事件分组错 |
| **11 个纯 S1 列逐点全同** | 全等 | 有差 → `sampleRegions` 与 `stratifiedSample` 网格原点不同，`NDVI` / `MNDWI` 均不可信，须补 `projection: r.reviewImage.projection()` 重试 |
| `NDVI`(median) ≤ 旧 `NDVI`(max) | 恒成立 | 违反 → 取错像元 |
| 层漂移矩阵（旧 `stratum` → 新 `stratum`） | 统计输出 | 漂移 > 20% → 旧分层结论（层 3 误删 27.1% vs 5.1%、层 5 真洪率 87.8% vs 47.7%）的分母失效 |

11 个纯 S1 列：`VV_pre`、`VH_pre`、`VV_post_c`、`VH_post_c`、`VV`、`VH`、`VV_diff`、`VH_diff`、`VV_ratio`、`DEM`、`slope`。它们不读任何 S2 波段，与掩膜、指数统计量无关，是判定"是否取到同一像元"的唯一依据。`conf_flood` / `conf_nonflood` 依赖 `opticalFlood`，会随 SCL 变，不纳入比对。

**从「不设回 QA60」额外得到的信息**：因为掩膜变了，同一坐标在新口径下的层归属会变，一次导出顺带得到**层漂移矩阵**。这比 NDVI 本身更关键——漂移小则旧 700 点的分层结论仍可用，只需补 NDVI；漂移大则层 3/4/5 的真洪率分母全部要按新分层重算。

**恢复判读台**：删掉注释块每行行首的 `// `，并把末尾重采块的 `RECOLLECT_MODE` 设为 `false`（或删掉该块）。注释块内没有残留调用（`renderEventLayers` / `updateCurrent` / `buildReviewPoints` / `histCount` / `exportRecords` 在注释区外均无调用点），`node --check` 通过。

**静态校验**：`node --check code_accuraccy/validation_review.js` 通过；文件 LF、无 BOM。

**未在 GEE 实跑**（AI 无法执行 GEE 脚本）。

### 3.14 【改动50】接进第 2 轮三场 385 点：批次开关 + 双向自检（2026-10-23）

**触发**：上一轮 700 点（`2016_0630` + `2023_0719`）跑完，分层结论已出（层 3/4 误删率 16.8% / 18.6%、层 5 真洪率 68.4%）。现在要把第 2 轮那三场（`2020_0705` / `2021_0823` / `2023_0618`）的 **385 个已判读点**也在现值口径下重取一遍，让两批点在**同一口径**下可比。用户明确要求：**不删 700 点**，两批并存、用开关切换。

**为什么必须重新取数而不是直接用旧 CSV**：385 点是在 `S2_CLOUD_MASK = 'QA60'` + `VH_PRE_NONWATER_TH = −20` 下抽的，两处都已变（【改动46】切 SCL、【改动42】标定 −23），且 `ndvi` 已由 max 改 median（【改动48】）。旧 CSV 里的 `NDVI` / `MNDWI` / `stratum` / `new_label` / `conf_*` 全是另一套口径，不能与 700 点那批并列。

**改动清单**（`code_accuraccy/validation_review_temp.js`，2784 → 3261 行）

| # | 位置 | 动作 |
| --- | --- | --- |
| 1 | `:501-505` | `RUN_EVENT_NAMES` 由两场改成三场：`Wuhan_2020_0705` / `Wuhan_2021_0823` / `Wuhan_2023_0618`，并加 8 行【改动50】注释 |
| 2 | `:2023` | 原 `RECOLLECT_POINTS`（700 条，`2016_0630` + `2023_0719`）**原样保留不改名** |
| 3 | `:2732-3118` | 新增 `RECOLLECT_POINTS_202123`（385 条，`2020_0705` 140 / `2021_0823` 125 / `2023_0618` 120），由脚本从 `csvdata/validation_points/Wuhan_validation_reference202123.csv` 生成 |
| 4 | `:3120-3123` | 新增批次开关 `var RECOLLECT_SET = '202123';` 与 `var recoPoints = (RECOLLECT_SET === '202123') ? RECOLLECT_POINTS_202123 : RECOLLECT_POINTS;` |
| 5 | `:3127`、`:3243`、`:3259` | 7.4 块内三处 `RECOLLECT_POINTS` → `recoPoints`（分组遍历、"输入点数 vs 命中点数" print、"已提交导出" print） |
| 6 | `:3177-3237` | 新增**批次自检**（双向断言，见下） |
| 7 | `:3251` | `description` 按批次区分：`'202123'` → `Wuhan_validation_recollect_202123`；`'2307'` → `Wuhan_validation_recollect`（不覆盖上一轮导出） |
| 8 | `:3138`、`:3258` | 两处 print 标注批次号与点数 |

**批次自检（本轮重点，防"配三场实际只跑两场"）**

机制上有六种会静默少场，其中三种不报错（详见 3.15 表）。自检块把它们一次压平：

1. `results.length` **不等于**实际跑到的场数 —— `buildEvent` 对无 S1 的时段返回 `{name, skipped:true}` 而非抛错，`EVENTS_TO_RUN.map` 的数组长度照样是 3。故自检先筛 `r && !r.skipped && r.reviewImage` 得 `ranOk`，再筛出被丢弃的 `droppedEvents` 逐个打名。
2. 双向求差集：`wantEvents`（`RUN_EVENT_NAMES`）\ `haveEvents`（点表 `event_id` 集合）= `missingInResult`（点表里缺，这些场会静默少采）；反向 = `extraInResult`（点表里有、`RUN_EVENT_NAMES` 里没有，这些点不会被采）。`RUN_EVENT_NAMES = null`（全量模式）时反向检查无意义，置空。
3. 逐场点数与总数：`matched`（真正送进 `sampleRegions` 的点数）必须等于 `recoPoints.length`。
4. 四条全过才打印「批次自检通过」，否则打印 `⚠` 并逐条列出「该查什么」。

**为什么需要它**：`RUN_EVENT_NAMES` 在 `:501`、点表在 `:2732`，相距 2200 行，只改一处就会出现"配置三场、实际只跑两场"（或反之），而 `:3136` 的 `byEvent[r.name] || []` 与 `:3140` 的 `if (pts.length === 0) { return; }` 都会把它变成**静默跳过**。自检块本身在 `:3177-3244`。

**未改动**：`unmask(-1)`（`:3157`，【改动49】，本轮仍必需——385 点里 240 点旧 `new_label = −1`，去掉会整层丢光）、`sampleRegions` 参数（仍不传 `dropNulls`）、`REVIEW_SELECTORS`（仍 27 列）、`REVIEW_SAMPLE_SCALE`（30）、`S2_CLOUD_MASK`（`'SCL_AND_QA60'`）、`ndvi` 的 median 口径、`REVIEW_STRATA` / `REVIEW_POINTS_PER_STRATUM` / `STRATUM_NAMES`、`buildEvent` 全部逻辑、判读台注释状态（7.1 / 7.2 / 7.3 仍整块停用）。

**验收**（本轮）

| 检查 | 期望 | 不符含义 |
| --- | --- | --- |
| 批次自检 | 打印「通过」，`385 / 385`，`ranOk = 3` | 不通过 → 按 `⚠` 后面逐条排查 |
| 逐场待重采点 | `2020_0705` 140 / `2021_0823` 125 / `2023_0618` 120 | 有 0 → 事件名对不上；有缺 → `EVENTS` 里找不到 |
| 导出行数 | **385** | 少于 385 → 漏了 `unmask(-1)`，或某场没跑到 |
| `point_id` 集合 | 与 `Wuhan_validation_reference202123.csv` 全等 | 有缺 → 事件分组错 |
| **11 个纯 S1 列逐点全同** | 全等 | 有差 → 网格原点偏移，`NDVI` / `MNDWI` 不可信 |
| 层漂移矩阵 | 统计输出 | 旧层 3 的 120 点预计 51% 会改判（`preLooksWater` 按 −23 重算） |

**跨事件重复坐标（分析时必须注意）**：385 点里有 **16 组**跨事件重复坐标（同事件内 0 组），如 `Wuhan_2020_0705_7` = `Wuhan_2021_0823_4` = `Wuhan_2023_0618_1` —— 三场 ROI 重叠且 30 m 网格对齐所致。唯一坐标 368/385。分析时**按 `event_id` 分组，不能按坐标去重**，否则会误删 17 个点。

**切回第 3 轮 700 点**：把 `RECOLLECT_SET` 改成 `'2307'`，同时把 `RUN_EVENT_NAMES` 改回 `['Wuhan_2016_0630','Wuhan_2023_0719']`——两处必须同步，否则批次自检会报 `⚠` 并指出差集。

**静态校验**：`node --check code_accuraccy/validation_review_temp.js` 通过；文件 LF、无 BOM；两个点表实测 700 / 385 条，`RECOLLECT_POINTS_202123` 的 `point_id` 顺序、坐标、`event_id` 与源 CSV 逐行全等（不一致 0）。

**未在 GEE 实跑**（AI 无法执行 GEE 脚本）。

### 3.15 六种「配三场实际只跑两场」的机制（排查清单）

| # | 机制 | 代码位置 | 是否报错 | 现象 |
| --- | --- | --- | --- | --- |
| 1 | `RUN_EVENT_NAMES` 名与 `EVENTS` 不匹配 | `:501` / 过滤逻辑 | 不报错，静默少场 | console 少一组 `── 事件名 ──` |
| 2 | 某场无 S1 被跳过 | `buildEvent` 返回 `{name, skipped:true}` | 只打 ⚠ | 「⚠ …跳过该时段」 |
| 3 | 点表 `event_id` 与 `r.name` 不匹配 | `:3136` `byEvent[r.name] \|\| []`、`:3140` `if (pts.length === 0) return;` | 不报错 | 该场「待重采点 0」静默跳过 |
| 4 | `buildEvent` 某场抛错 | `EVENTS_TO_RUN.map(buildEvent)` | 会（非业务错） | 后面场次全不跑 |
| 5 | `r.reviewImage` 缺失 | `:3135` `!r.reviewImage` 直接 return | 不报错 | 静默少一场 |
| 6 | 导出只一次、不逐场 | 单次 `Export.table.toDrive` | — | 空集合也会成功导出空 CSV |

`Summary13` 实测三场数据面均正常（`s1_pre_count = 8` / `s1_post_count = 6` / `s1_valid_cover = 1.0`；`2020_0705` s2_count 32 / s2_cover 0.840 / 77.193 km²；`2021_0823` 46 / 0.984 / 3.470 km²；`2023_0618` 34 / 0.664 / 4.766 km²；三场 `s2_qc_flag = OK`、`s2_source = S2_SR_HARMONIZED(L2A)`）→ 机制 2 / 5 本轮不会触发，自检用于兜住 1 / 3。

### 3.16 【改动57】标签内核与 `validation_review_v1.js` 同步（2026-10-24）

**触发**：`validation_review_v1.js` 经【改动51】–【改动56】改造后，标签内核已与 `validation_review_temp.js` 不同源——v1 有 NDVI 植被分支、负类走绝对量级路径，temp 还停在改动34 的「`sarStable01` + `opticalNonWater`」。两份文件同跑同一批点会给出两套 `label` / `stratum`，385 点重采结果无法与 v1 并列。本轮**只同步标签内核**，不动其余部分（判读台、重采块、导出列、事件名单、抽样尺度一律未改）。

**改动清单**（`code_accuraccy/validation_review_temp.js`，3261 → 3330 行；与 v1 同值同义）

| # | 位置（改后行号） | 动作 |
| --- | --- | --- |
| 1 | `:63-71` | 新增常量 `NDVI_VEG_FLOOD_TH = 0.3` 及 9 行动机注释（与 v1 `:71` 同值同义）。依据：两批 700 + 385 判读点里，层 5 的 NDVI 分箱真洪率在 0.3 处跳变（`[0.2,0.3)` 17.4% → `[0.3,0.4)` 44.4%），门槛提到 0.4 / 0.5 后增益饱和 |
| 2 | `:984-996` | **删 `opticalNonWater`**（原 `mndwi.lt(0).unmask(0).and(s2Valid)`）；新增 `opticalFloodVeg = mndwi.lte(MNDWI_THRESHOLD).and(ndvi.gte(NDVI_VEG_FLOOD_TH)).unmask(0).and(s2Valid)` 与 `opticalFloodUsed = opticalFlood.or(opticalFloodVeg)` |
| 3 | `:1019-1020` | `highConfidenceFlood` 的光学项由 `.and(opticalFlood)` 改为 `.and(opticalFloodUsed)` |
| 4 | `:1085-1120` | 负类整段重写：`pathPreWater` / `pathPostNotWater` / `negSarCore` / `mndwiW` / `highNonFloodOptical` / `highConfidenceNonFlood` / `mediumConfidenceNonFlood`；删掉三条冗余的 `.not()`（`sarFlood01.not()` / `highFlood01.not()` / `mediumFlood01.not()`） |
| 5 | `:1227` | `missedByOptical` 的判据由 `opticalFlood.not()` 改为 `opticalFloodUsed.not()` |
| 6 | `:1192-1196` | 新增「旧规则基线仍用严格 `opticalFlood`」的保留说明注释 |
| 7 | `:1243-1247` | `old_label` 推导注释同步（`sarStable` / `opticalNonWater` 已不参与负类） |

**新的负类判据**（4.9，与 v1 `:1080-1117` 逐条对应）

```
pathPreWater     = vv_pre     < VV_PRE_NONWATER_TH(-15) ∧ vh_pre     < VH_POST_WATER_TH(-22)
pathPostNotWater = vv_post_c  > VV_POST_WATER_TH(-16)   ∧ vh_post_c  > VH_PRE_NONWATER_TH(-23)
negSarCore       = (pathPreWater ∨ pathPostNotWater) ∧ s1Valid

highNonFloodOptical = pathPreWater.and(mndwi > 0.2) ∨ pathPostNotWater.and(mndwi < 0.2)   ← 与路径配对（【改动58】post 侧 0 → 0.2）
HighConfidenceNonFlood   = negSarCore ∧ highNonFloodOptical ∧ nonPermanentWater
MediumConfidenceNonFlood = negSarCore ∧ s2Valid.not()      ∧ nonPermanentWater          ← 不看光学
```

三条设计取舍：

- **为什么把 `sarStable01` 换掉**：`|vv_diff − 全场中位| < 1.5 dB` 筛的是"这一景没采到洪峰"，不是"没被淹"——S1 重访 12 天、洪水持续 2–5 天，两者只是相关不是因果。改后负类问的是"是否属于洪涝定义的反面"（事件前已是水 ∨ 事件后未到水体量级），与"变化"维度彻底解耦。
- **为什么光学项要与路径配对**：`opticalNonWater = mndwi < 0` 并列取「且」会让"事件前是水"这条路径永远无法生效（真水面 MNDWI 通常 > 0），High 列只剩 Medium 一条路径能走。
- **为什么删三条 `.not()`**：`pathPreWater` 要 `vv_pre < −15`、`sarFlood` 要 `vv_pre > −15`，`pathPostNotWater` 要 `vv_post_c > −16`、`sarFlood` 要 `vv_post_c < −16`，两侧以同一常量严格互补；且 `highFlood01` / `mediumFlood01` 都是 `sarFlood01` 的子集。最终兜底仍在 `anyFlood01.not()`（`:1129`、`:1131`）与 `floodUsed.not()`（`:1139`）。**注意：若日后单独调 `VV_PRE_NONWATER_TH` 或 `VV_POST_WATER_TH`，这层互斥构造会被破坏，届时必须依赖 `:1129` 的兜底。**

**两处负类阈值的取向**（【改动56】在 v1 落地、本轮在 temp 同步）

| 路径 | 轴 | 值 | 性质 |
| --- | --- | --- | --- |
| `pathPreWater` | VV | −16 → **−15** | **补死区**：正类"事件前非水"要 `vv_pre > −15`，原负类要 `< −16`，`[−16, −15]` 宽 1 dB 两类都不认领。对齐后严格互补。离线复算（两批 CSV 代入）新增 34 点、零真洪零丢失 |
| `pathPostNotWater` | VH | −22 → **−23** | **放宽覆盖面**：post 侧 VV 本已以 −16 精确互补、无死区；VH 侧改成 −23 后 `vh_post_c ∈ (−23, −22]` 也满足"事件后非水"，负类在 VH 轴扩大 1 dB。离线复算 +16 点，含 3 个真洪 |
| 交叉组 | pre 的 VH、post 的 VV | 不动 | 两处调整各修一条轴；交叉改会同时动到另一条路径的语义 |

> 上述"新增 34 点 / +16 点含 3 真洪"是**CSV 离线复算**（把两批判读点的 S1 列直接代入阈值），不是 GEE 实跑结果；且只统计旧层 3/4 子集。合计进层 0 由 192 点升至 242 点（42.3% → 53.3%），真值构成 洪 3 / 非洪 235 / 不定 4。详见 `code_accuraccy/validation_review_v1_说明.md:173`（第 5 节）与 `:308`（第 11 节已知限制）。

**未改动**：`S2_CLOUD_MASK`（`'SCL_AND_QA60'`，`:183`）、`S2_INDEX_STAT`（`'max'`，`:137`）、`mndwi` 口径（`:971`，仍走 `s2Idx`）、`ndvi` 口径（`:970`，`s2IdxCol...median()`，【改动48】）、四个阈值常量值（`:58-61`）、`STABLE_TOLERANCE`（仍声明，改后只服务 `sarStable01` 诊断）、`REVIEW_STRATA` / `REVIEW_POINTS_PER_STRATUM` / `STRATUM_NAMES` / `REVIEW_SELECTORS`、`RUN_EVENT_NAMES`（`:510-514`，三场）、`RECOLLECT_SET` / `RECOLLECT_POINTS` / `RECOLLECT_POINTS_202123`、7.1–7.4 全部代码、导出列 27 列。

**静态校验**：`node --check code_accuraccy/validation_review_temp.js` 通过（SYNTAX_OK）；文件 LF、无 BOM；`grep` 确认 `opticalNonWater` 只在 `:994-996` 的删除说明注释里出现（另 `:1093` 注释里提到旧写法），`sarStable01` 只在 `:1058`（定义）与 `:1400`（`return` 字典的 `sarStable:` 键，悬空但无害）出现。

**未在 GEE 实跑**（AI 无法执行 GEE 脚本）。**后果**：层 0/3/4/5 的像元集合整体改变，3.12 / 3.14 节的实测分层数字（六层像元数、真洪率、层漂移矩阵）全部是改动57 之前的口径，须重跑 385 点后才能引用。

---

## 4. 参数总表

### 4.1 判识阈值

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `VV_THRESHOLD` | −4.0 dB | VV 后−前 下降超过此值 |
| `VH_THRESHOLD` | −3.5 dB | VH 后−前 下降超过此值 |
| `VV_PRE_NONWATER_TH` / `VH_PRE_NONWATER_TH` | −15 / **−23** dB | 【改动34】事件前非水；`VH` 由 −20 改 −23 见【改动42】 |
| `VV_POST_WATER_TH` / `VH_POST_WATER_TH` | −16 / −22 dB | 【改动34】事件后为水 |
| `MNDWI_THRESHOLD` | 0.2 | 光学水体阈值 |
| `NDVI_VEG_FLOOD_TH` | 0.3 | **【改动57】新增**。植被覆盖区淹没的光学辅助阈值：`MNDWI ≤ 0.2 ∧ NDVI ≥ 0.3` 判为「光学像水」（`opticalFloodVeg`），与 `opticalFlood`（`MNDWI > 0.2`）取或成 `opticalFloodUsed`，配合 `sarFlood01` 才判 High Flood。与 `code_accuraccy/validation_review_v1.js:71` 同值同义，见 3.16 节 |
| `SLOPE_LIMIT` | 5° | 低坡度阈值 |
| `STABLE_TOLERANCE` | 1.5 dB | SAR 稳定区容差 |
| `PERMANENT_WATER_TH` | 90 % | JRC occurrence 永久水体阈值 |
| `S2_MAX_CLOUD` | 90 % | S2 整景云量上限 |

### 4.2 窗口、去偏、云掩膜、诊断

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `PRE_WINDOW_DAYS` / `PRE_GAP_DAYS` | 24 / 5 天 | 事件前基线窗口长度、与事件开始的间隔 |
| `S1_POST_PAD_DAYS` / `S2_POST_PAD_DAYS` | 18 / 18 天 | S1「搜索窗口」（合成用最早一景 + 8 天）、S2 后窗 |
| `S2_INDEX_STAT` | `'max'` | 逐景算指数后在时间维取 max。**【改动48】只对 `MNDWI` 生效**：`NDVI` 改为独立取逐景 median（见 `:952` 附近与 3.13 节），不再受本开关控制 |
| `DEBIAS_MODE` | `'perImage'` | 逐景扣各自相对前窗基线的偏移 |
| `S2_CLOUD_MASK` | `'SCL_AND_QA60'` | 云掩膜口径（L1C 自动退回 QA60）。**【改动46】由 `'QA60'` 切换**，与主脚本 `code/pseudo_labels1.js:135` 对齐；`'QA60'` 仍是可选档 |
| `S1_FILL_DB` | −50 | GRD 切片填充值阈值，必须显式掩掉 |
| `LOW_S2_COVER_MIN` / `MIN_HIGH_FLOOD_SHARE` / `NO_OPTICAL_COVER` | — | **【改动38】已删除**（原为 S2 覆盖质控三档，唯一用途是写 `s2_qc_flag`） |
| `DIAG` | `false` | 诊断开关（逐景偏移、阈值敏感性、目视图层） |
| `S2_TAIL_DIAG` | — | **【改动39】已删除**（原为相邻暴雨 S2 后窗越界尾段诊断；越界报警改由文件末尾【改动29】`reportS2WindowOverlaps()` 每次加载跑一次承担，纯 JS、零算力） |

### 4.3 抽样与事件范围

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `SAMPLE_SCALE` | 100 m | **统计尺度**（去偏/稳定区中值、DIAG 诊断的像元量）；【改动35】起不再用于抽样点位，【改动38】后不再产出计数列与面积 |
| `REVIEW_SAMPLE_SCALE` | **30 m** | **【改动35】判读点抽样尺度**：只作用于 7.1 的判读点抽样与 4.10b 的分层像元直方图；不动任何统计量。**【改动41】由 10 m 改为 30 m**——10 m 下点位过多、单场判读台跑不出来。注意 30 m 已不等于判读尺度，且导出的 `VV_pre` 等四列为 30 m 聚合值，不能直接用于标定像元级阈值 |
| `SAMPLE_SEED` | 20260927 | 抽样随机种子；【改动37】起只用于判读点抽样（7.1） |
| `dropNulls`（`stratifiedSample` 调用参数） | `false` | **【改动40】必须显式传 `false`**：`reviewImage` 的 `label` 波段在 `knownArea` 外无值，而第 3/4 层按构造就在 `knownArea` 外；用默认的 `dropNulls: true` 会把这两层整层丢掉（实测 140 → 60） |
| `POINTS_PER_CLASS` | — | **【改动37】已删除**（原为训练样本每类上限 200） |
| `RUN_EVENT_NAMES` | 三场（`2020_0705` / `2021_0823` / `2023_0618`，【改动50】） | 本轮是**固定点重采**，不是重新抽点，判读点由 `RECOLLECT_SET` 决定（当前 `'202123'` → 385 点），配额表本轮不生效。上一轮两场（`2016_0630` / `2023_0719`，700 点）保留，切 `RECOLLECT_SET = '2307'` 可重跑；`null` = 全量 18 场 |
| `RECOLLECT_SET` | `'202123'` | 【改动50】批次开关：`'202123'` = 三场 385 点（`RECOLLECT_POINTS_202123`）；`'2307'` = 两场 700 点（`RECOLLECT_POINTS`）。切换时必须与 `RUN_EVENT_NAMES` 同步改，否则 7.4 的批次自检报 `⚠` |
| `RECOLLECT_MODE` | `true` | 【改动48】重采模式总开关；设为 `false` 且恢复注释块即为完整判读台 |
| `VIEW_EVENT_NAME` | `Wuhan_2020_0705` | 第一阶段遗留参数，本脚本只声明、未使用（判读台按 `REVIEW_EVENTS` 渲染事件） |

### 4.4 判读台配置

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `REVIEW_SHOW_EVIDENCE` | `true` | 证据图层总开关 |
| `REVIEW_HIDE_PSEUDO` | `true` | **盲判模式**：不显示伪标签、分层与置信度（文档第十六节要求） |
| `REVIEW_POINT_COLOR` / `REVIEW_CURRENT_COLOR` | yellow / red | 待判点统一色、当前点高亮色 |
| `REVIEW_JUMP_ZOOM` | 15 | 跳到某点时的缩放级别 |
| `REVIEW_AUTO_NEXT` | `true` | 记录后自动跳下一点 |
| `EXPORT_BLANK_SHEET` | `false` | `true` = 另导一份线下判读底表（`reference` / `confidence` 留空） |
| `REVIEW_POINTS_PER_STRATUM` | 20 / 20 / 20 / 100 / 100 / 100 | 【改动34】每场每层判读点上限；【改动44】新增第 5 层，【改动45】按 30 m 分层诊断定稿（合计最多 360 点/场） |

### 4.5 导出列（`REVIEW_SELECTORS` + `reference` / `confidence`）

| 列 | 说明 |
| --- | --- |
| `point_id` / `event_id` | `事件名_system:index` / 事件名 |
| `split` | `tune`（调参集）/ `valid`（独立验证集） |
| `stratum` / `stratum_name` | 分层值（0–5）/ 分层键名 |
| `pseudo_label` / `new_label` | 新规则标签（`pseudo_label` 为兼容旧脚本的别名） |
| `old_label` / `old_sar_flood` | 旧规则标签 / 旧 SAR 候选 |
| `longitude` / `latitude` | 点位坐标 |
| `conf_flood` / `conf_nonflood` | 伪标签置信档（2 = High，1 = Medium，0 = 无） |
| `VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` | 4 个新阈值的直接输入 |
| `VV` / `VH` / `VV_diff` / `VH_diff` / `VV_ratio` | 事件后合成、变化量与比值 |
| `NDVI` / `MNDWI` / `DEM` / `slope` / `S2_Valid` | 光学与地形特征 |
| `reference` / `confidence` | 人工判读真值（1 / 0 / −1）与判读可信度（2 / 1 / 0） |

导出文件名（`description`）：判读结果 `Wuhan_validation_reference`；线下底表 `Wuhan_validation_review_sheet`。

---

## 5. 怎么用（GEE Code Editor）

> **【改动48】2026-10-22 起，本节描述的操作流程暂不可用**：判读面板已整块注释停用（见 3.13）。当前 Run 的用途是**固定点重采**——Console 会打印 `【改动48】<事件名> 待重采点 N / 分层格数` 与 `【改动48】输入点数 vs 命中事件点数 700 700`，然后在 Tasks 面板点 RUN 导出 `Wuhan_validation_recollect`。本地拿到后按 3.13 节的验收表核对。恢复本流程见 3.13 节「恢复判读台」。

1. **Run**。Console 会打印：每场的判读分层像元数、「判读事件与候选点数」、「按事件留出：valid = … tune = …」。
2. 面板左上角选事件；用「上一页 / 下一页 / 跳转」移动点位，当前点会以红圈高亮到 15 级。
3. 对着证据判读：
   - `S1 Pre VV` / `S1 Post VV`、`VV_diff`、`VH_diff`：看事件前后是否是水；
   - `S2 RGB` / `MNDWI` / `NDVI`：看光学是否有淹没证据（注意残云）；
   - `JRC 永久水体`、`DEM`、`Slope`：排除常年水面与陡坡。
4. 点 **Flood (1) / Non-Flood (0) / Uncertain (-1)** 记录，选 `confidence`（2 高可信 / 1 一般可信 / 0 无法判断），自动跳下一点；点错用「撤销上一点」。
5. 判读完点 **导出判读结果 CSV**，再到 **Tasks 面板点 RUN** 才会真正导出到 Drive；同时点「打印已判 JSON」留一份备份。

**注意**：Code Editor 每次 Run 都会重置脚本状态，判读结果只存在内存里——请在一次会话内判完并导出；判不完就按事件分批（用 `RUN_EVENT_NAMES` 点名几场）。

---

## 6. 判读口径与注意事项

1. **盲判**：默认不显示伪标签、分层与置信度，避免开卷偏差；只有自查（`REVIEW_HIDE_PSEUDO = false`）才显示。面板始终显示抽样层名，仅用于导航。
2. **`reference` 含义**：1 = Flood，0 = Non-Flood，−1 = Uncertain。它是阈值合理性与精度评价的**唯一真值来源**。
3. **`confidence`**：2 = 高可信、1 = 一般可信、0 = 无法判断（0 是"无法判断"而不是"不可信"，统计时应单独一档看）。
4. **Unknown 要单列**：改动34 之后不少像元变成掩膜（`new_label = -1`），这些点既不能算对也不能算错，必须单独统计。`reference = -1`（未判读）与 `new_label = -1`（掩膜未定）不是一回事，核算时分别报数。
5. **判读顺序**：点名顺序即层序（非洪涝 → High → Medium → 差异·前已是水 → 差异·后不够暗）。后两层是判断阈值松紧的关键，建议优先判完；用「跳转」框可直接定位。
6. **不要用 Summary10 当答案**：它只是旧规则基线；面积/像元数的对比只用于归因和敏感性分析。

---

## 7. 与 `validation_points.js` 的 8 处差异

1. 顶部加本说明（第一阶段脚本没有）；
2. 【改动37】样本 CSV 的导出与整条训练样本点链已移除；【改动38】汇总表链（`counts` / 4.14 / 4.15 / `summaryFC` / `EXPORT_SUMMARY`）也移除，本文件**已无任何 `Export`**，唯一出口是判读结果 CSV 按钮；改前是三个开关全 `false`；
3. 去掉旧的「显示」块（它会把伪标签图层叠到 Map 上，违反文档第十六节）；
4. `buildEvent` 返回值多带一张 S2 RGB 真彩色合成（只用于判读显示，不影响抽样）；【改动34】又增加了 `reviewImage` / `stratum` / `stratumHist` / `roi`；
5. 【改动34】同步 4 个新阈值与 6 项 `sarFlood`；新增分层带与新/旧标签；判读点改从 `reviewImage` 上按层抽样；按事件留出 `tune` / `valid`；
6. 【改动40】7.1 的 `stratifiedSample` 显式传 `dropNulls: false`，否则第 3/4 层被整层剔除（原因见 3.9）；`buildReviewPoints` 返回值随之带出请求点数；
7. 【改动41】`REVIEW_SAMPLE_SCALE` 由 10 m 改为 30 m（只动判读点抽样与 4.10b 直方图，统计尺度与特征栈不动；原因见 3.10）；
8. 【改动44】新增第 5 层 `missed_optical`（漏检候选，`label = −1`），把「SAR 说水、光学说干」这类此前抽不到的点纳入抽样；同时 `RUN_EVENT_NAMES` 换成 `2016_0630` + `2023_0719`（原因见 3.11）。
> 因此**判读点不再与 `validation_points.js` 导出的样本表一一对应**——"被新约束删掉"的像元在训练样本里根本不存在，必须单独抽。

---

## 8. 已知限制与待办

| 级别 | 事项 | 说明 |
| --- | --- | --- |
| 必须 | 本版本**未在 GEE 实跑** | 只做了静态检查（`node --check`）；改动涉及阈值口径与新增分层，必须在 Code Editor Run 并核对 Console 的分层像元数与「请求点数 vs 实际返回点数」 |
| 必须 | `new_label = -1`（掩膜未定）必须单列 | 原 `validation_accuracy_report.py` 会静默丢点，脚本已于 2026-10-20 删除；改由现算，仍须把该层单独报数 |
| 必须 | ~~`flood_sens_ratio` / `n_flood_at_m35` / `n_flood_at_m45`~~ | **【改动38】这三个字段已随汇总表链删除**（它们原本就还是旧候选规则，未随【改动34】更新）；新阈值的稳定性请用判读结果按层统计，不要再用这三个数 |
| 注意 | 判读点的开销 | 当前跑两场，判读点上限 2 × 360 = 720 个（【改动45】；`2023_0719` 层 2 按构造为空，实际 360 / 340）；每场多一次频率直方图请求。若扩到全量 18 场则最多 6480 点，判不完就按事件分批 |
| 注意 | 某层点数不足的报错 | 若 `stratifiedSample` 报该层点数不够，把 `REVIEW_POINTS_PER_STRATUM` 对应层上限调低 |
| 必须 | **【改动40】未在 GEE 实跑** | `dropNulls: false` 的修复只有逻辑推演与 Console 现象吻合，未实跑验证；Run 后必须核对新增的「请求点数 vs 实际返回点数」print 两数相等（10 m 口径下 `2020_0705` 预期 `140 → 140`；30 m 下数字可能更低，判据是相等而非等于 140）。另 `dropNulls` 默认 `true` 未核对 GEE 官方文档 |
| ~~必须~~ → **已解决** | **【改动41】30 m 抽样与阈值标定口径冲突** | **【改动43】已决（2026-10-20）**：接受"按 30 m 口径标定"，主脚本 `SAMPLE_POINT_SCALE` 由 10 m 改为 30 m 与之对齐。原冲突：【改动34】四个阈值是像元级阈值，而 30 m 下导出的 `VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` 是格内聚合值。**剩余风险**：主脚本若被改回 10 m，冲突复活 |
| 注意 | **【改动41】未在 GEE 实跑** | 只改了一处常量（`:78`），未 Run 验证；Run 后应确认分层像元直方图计数随 30 m 明显下降、`【改动40】` 的两数仍相等 |
| 注意 | 4 个阈值是否仍是未标定初值 | 【改动42】已标定 `VH_PRE_NONWATER_TH`（−20 → −23）并同步回 `code/pseudo_labels1.js`；其余三条（−15 / −16 / −22）仍是参考初值。主脚本已按 −23 全量重跑，`Summary12` 已产出（18 场面积相对 `Summary11` 全部上升，总面积 202.54 → 291.77 km²），`Summary11` 已不是最新结果 |
| 注意 | 判读抽样缺漏检点 | 差异层每层点数不足以支撑四参数标定；**【改动44】已补上一类**：新增第 5 层 `missed_optical`（"SAR 说水、光学说干"），该类此前一个点都抽不到，是 `Recall` 恒为 1.000 的构造性原因；**【改动45】把层 3/4/5 提到每场 100 点**（误删率 CI ±8.0pp，两场合并约 ±5.7pp）。**仍缺**："SAR 相对下降本身不成立"那一类漏检（旧规则漏检，与四条绝对阈值无关），补强方案见 `csvdata/validation_points/判读结果分析与阈值评价_20261019.md` 第 10 节 |
| ~~必须~~ → **已解决** | **【改动44】未在 GEE 实跑** | **2026-10-20 已实跑分层诊断**：`2016_0630` 六层 1,794,269 / 92,940 / 156,065 / 51,615 / 86,301 / 38,397，`2023_0719` 1,098,431 / 9,151 / **0** / 5,352 / 11,631 / 5,982，全部远超配额上限（层 2 为 0 是该场 S2 覆盖 1.000 的构造性结果，非 bug）；「请求点数 vs 实际返回点数」两数相等（180/180、160/160），证明 `dropNulls: false` 生效。详见 3.12 |
| 注意 | **【改动45】未在 GEE 实跑** | 只改了配额常量，`node --check` 通过。Run 后须核对「请求点数 vs 实际返回点数」应为 **360 / 340**（差值 20 = `2023_0719` 层 2），且**配额变更后同 seed 的分层抽样不再保证包含旧点**——先前那批 180/160 点须整批作废重判 |
| 必须 | **【改动48】判读台已整块停用，当前不是判读可跑状态** | 7.1 建点 / 7.2 图层 / 7.3 面板与末尾启动调用全部注释（原因与恢复方法见 3.13）。现在 Run 只会走 `buildEvent` + 7.4 固定点重采导出，**不会生成任何新判读点、也不会弹出判读面板**。要恢复判读须先删掉注释块，并确认 `RECOLLECT_MODE` 已置 `false` |
| 必须 | **【改动48】重采结果必须核对 11 个纯 S1 列** | 导出的 700 行须与 `Wuhan_validation_reference1606_2307.csv` 按 `point_id` 对齐后，`VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` / `VV` / `VH` / `VV_diff` / `VH_diff` / `VV_ratio` / `DEM` / `slope` 逐点全等。若有差，说明 `sampleRegions` 与 `stratifiedSample` 的 30 m 网格原点不同，此时 `NDVI` / `MNDWI` 也不可信，须补 `projection: r.reviewImage.projection()` 重试。这一条不通过就不要用新 NDVI 做任何分析 |
| 注意 | **【改动48】NDVI 换 median 后的已知口径变化** | `ndvi` 不再随 `S2_INDEX_STAT` 走 max，`NDVI` 列与旧 CSV 的 `NDVI` 列**不可直接比大小**（新列是窗口内中位、旧列是最绿那景）。导出列仍是原来 27 列、`NDVI` 只保留 median 一类口径，不新增 max 对照列；新旧差值由本地按 `point_id` join 旧 CSV 后相减得到 |
| 注意 | **【改动48】旧 700 点的分层可能已错位** | 那 700 点是在 `S2_CLOUD_MASK = 'QA60'` 下抽的，对应主脚本 `Summary12` 口径；`Summary13`（`SCL_AND_QA60`）下 `stratum` 边界已移动。`reference` / `confidence` 仍有效，但层归属与 `pseudo_label` 不要直接沿用——用重采导出里的新 `stratum` 做层漂移矩阵后再决定 |
| ~~必须~~ → **【改动49】已修** | **重采必须 `unmask(-1)`，否则 3/4/5 层整层丢失** | 首次重采只回来 **98/700**（`2016_0630` 60、`2023_0719` 38），新 `stratum` 只有 0/1/2。保留 ⟺ 新 `knownArea` 为真；`label` / `stratum` 的掩膜让 `sampleRegions` 直接不返回掩膜外的点。修法 `r.reviewImage.unmask(-1).sampleRegions({...})`（见 3.13 与【改动49】）。**重跑后应返回 700 点**，若仍不足 700，先查事件分组与 `RECOLLECT_POINTS` 条数 |
| 注意 | **【改动49】已通过的不变量** | 98 个可比点上，11 个纯 S1 列（`VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` / `VV` / `VH` / `VV_diff` / `VH_diff` / `VV_ratio` / `DEM` / `slope`）逐点全等 → 30 m 网格原点与原 CSV 一致，`sampleRegions` 取到的确实是同一像元。这一条是 NDVI / MNDWI 可信的前提，补 700 点后须重做一遍 |
| 必须 | **【改动50】本轮导出 385 行，须逐条核对** | 期望返回 **385** 行（`2020_0705` 140 / `2021_0823` 125 / `2023_0618` 120），`point_id` 集合与 `Wuhan_validation_reference202123.csv` 全等，11 个纯 S1 列逐点全等。少于 385 先看批次自检的 `⚠`，再看是否漏了 `unmask(-1)`（385 点里 240 点旧 `new_label = −1`，去掉会整层丢光） |
| 必须 | **【改动50】切批次时必须两处同步** | `RECOLLECT_SET`（`:3122`）与 `RUN_EVENT_NAMES`（`:501`）必须指向同一批事件，否则批次自检报 `⚠`。两处相距 2200 行，只改一处不会报错、只会静默少场——这是本轮加自检的直接原因（六种成因见 3.15） |
| 注意 | **【改动50】385 点含 16 组跨事件重复坐标** | 三场 ROI 重叠且 30 m 网格对齐所致（同事件内 0 组），如 `Wuhan_2020_0705_7` = `Wuhan_2021_0823_4` = `Wuhan_2023_0618_1`；唯一坐标 368/385。分析时必须按 `event_id` 分组，**不能按坐标去重**，否则会误删 17 个点 |
| 注意 | **【改动50】两批点不可跨口径混算** | 700 点批与 385 点批都是各自口径下的重采结果，`NDVI` 均为 median、掩膜均为 SCL，口径一致；但 `reference` / `confidence` 来自不同轮判读，且 `2021_0823` 的 125 点已被【改动42】留一事件三折消耗，不再构成独立验证 |
| 必须 | **【改动57】层 0/3/4/5 的像元集合整体改变，3.12 / 3.14 实测数字全部作废** | 负类由 `sarStable01 + opticalNonWater` 换成 `negSarCore ∧ highNonFloodOptical`，High Flood 的光学项放宽到 `opticalFloodUsed`，`missedByOptical` 改判 `¬opticalFloodUsed`。3.12 / 3.14 节的六层像元数、真洪率、层漂移矩阵都是改动57 之前的口径，须重跑 385 点后才能引用。重采拿到的新 `stratum` / `pseudo_label` 与旧 CSV 同名列**不可混算** |
| 注意 | **【改动57】灰带含不可判别样本，`conf_nonflood = 2` 的纯度被稀释** | `vv_pre = −5 → 事件中峰值 −17 → 事件后合成 −10` 这类退水形态会被新负类固化为"非洪涝"且无法回捞：S1 重访 12 天、洪水持续 2–5 天，后窗合成只取「事件结束后最早一景 S1 + 8 天」（`:600`），洪峰能否被采到基本靠运气，`|变化|` 筛出的其实是"这一景没采到峰值"而非"没被淹"。当前 `postNotWater` 路径仍给 `conf_nonflood = 2`，与「SAR 稳定 + MNDWI 非水」双证据同档，统计时会稀释后者纯度。是否把灰带降为 1、只保留双证据在 `conf = 2`，待定 |
| 注意 | **【改动57】删掉三条冗余 `.not()` 后，互斥靠常量互补** | 正负类在 `VV_PRE_NONWATER_TH`（pre 侧一 `< −15` 一 `> −15`）与 `VV_POST_WATER_TH`（post 侧一 `> −16` 一 `< −16`）上严格互补，且 `highFlood01` / `mediumFlood01` 都是 `sarFlood01` 的子集。**日后单独调这两个常量会破坏互斥构造**，届时靠 `anyFlood01.not()`（`:1129`、`:1131`）与 `floodUsed.not()`（`:1139`）兜底，标签仍不会出现 1/0 冲突 |

---

## 9. 变更记录

| 日期 | 内容 |
| --- | --- |
| 2026-09-27 | 第一阶段：`validation_points.js`（样本点表导出） |
| 2026-09-29 早 | 第二阶段：判读面板 + Reference 录入 + 判读结果导出（`validation_review.js` 成形） |
| 2026-09-29 晚 | 【改动34】同步 Sentinel-1 预/后向散射约束；新增分层带与新旧标签；判读点改五层分层抽样；面板与导出增补；事件按 `tune` / `valid` 留出 |
| 2026-10-14 | 【改动35】判读点抽样尺度与统计尺度分离：新增 `REVIEW_SAMPLE_SCALE = 10 m`，判读点抽样（7.1）与分层像元计数（4.10b）从 `SAMPLE_SCALE`(100 m) 改到它；统计尺度仍为 100 m。本文档 2 节结构表、3.3 节与 4.3 节同步更新 |
| 2026-10-14 | 【改动37】本文件定位收敛为「只做目视判读精度评价」：移除 4.13 训练样本点链（样本抽样 + `samples.size()` + `allSamples` 合并 + 样本 print）、`POINTS_PER_CLASS` 与 `SAMPLE_SELECTORS`、`EXPORT_ALL` / `EXPORT_PER_EVENT` 两个导出；`summary.sample_count` 固定为 `null`、`status` 固定为 `'OK'`。判读点链（5 层 / 10 m）不受影响。本文档 2 节结构表、4.3 节与新增 3.6 节同步更新 |
| 2026-10-14 | 【改动38】进一步移除汇总表链：4.12 `countImage` / `counts`、4.14 汇总行（`sensCommon` / `nFloodAt` / `summary` 全字段）、4.15 S2 质控、`summaryBase()` 与 `SUMMARY_SELECTORS`、`summaryFC` 与 `EXPORT_SUMMARY`、三个 S2 质控阈值。`sensCommon` 迁入 4.16 `DIAG` 分支；本文件此后无任何 `Export`，唯一出口是判读结果 CSV。判读点链（5 层 / 10 m）不受影响。本文档 2 节结构表、3.7 节（新增）与 4.2 / 4.3 / 7 / 8 节同步更新 |
| 2026-10-14 | 【改动39】移除 4.5b 的 S2 后窗越界尾段诊断（【改动31】）与开关 `S2_TAIL_DIAG`：三场命中事件的 `s2PostEnd` 已定案，按当前事件表越界命中为 0，该 `reduceRegion` 本就不执行。`s2WindowOverlapHits()` 与末尾【改动29】的启动自检保留（纯 JS、零算力，作为新增事件/改窗时的护栏）。判读点链不受影响。本文档 2 节结构表、3.8 节（新增）与 4.2 节同步更新 |
| 2026-10-14 | 【改动40】修复判读点抽样把第 3/4 层整层剔除：`stratifiedSample` 显式传 `dropNulls: false`，并新增"请求点数 vs 实际返回点数"诊断 print（`REVIEW_REQUESTED`）。根因是 `reviewImage` 携带的 `label` 波段在 `knownArea` 外无值，而差异层按构造就在 `knownArea` 外，默认 `dropNulls: true` 把它们全丢掉（`2020_0705` 实测 140 → 60）。`buildReviewPoints(r)` 返回值随之改为 `{fc, requested}`。本文档 3.9 节（新增）、4.3 节与 8 节同步更新 |
| 2026-10-14 | 【改动41】判读点抽样尺度由 10 m 改为 30 m：`REVIEW_SAMPLE_SCALE`（`validation_review.js:78`）由 `10` 改为 `30`，用于 7.1 判读点抽样与 4.10b 分层像元计数；统计尺度 `SAMPLE_SCALE`(100 m)、特征栈与四个 S1 阈值均未动。触发原因是 10 m 下点位过多、单场判读台跑不出来。代价：30 m 下 `VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` 等列为聚合值，不能直接用于标定像元级阈值。本文档 3.3 节、3.10 节（新增）、2 节结构表、4.3 节与 8 节同步更新 |
| 2026-10-20 | 【改动42】`VH_PRE_NONWATER_TH` 由 −20 dB 标定为 −23 dB（与 `code/pseudo_labels1.js` 逐条同步）。依据 351 个判读有效点：`VH_pre` 在差异层上 AUC 0.504（13 个候选变量里最低）、单参数扫描 F1 .677 → .758、留一事件三折全正、−20 → −23 翻转的 33 点全部落在 `cut_prewater` 层而前三层 145 点 0 变化。其余三条绝对阈值（−15 / −16 / −22）按证据不足保持原值。本文档 3.1 节（阈值表、`sarFlood` 规则式、标定说明）与 4.1 节同步更新；判读点链、五层定义、配额、导出列均未动 |
| 2026-10-20 | 【改动43】主脚本 `code/pseudo_labels1.js` 的 `SAMPLE_POINT_SCALE` 由 10 m 改为 30 m，与本文件 `REVIEW_SAMPLE_SCALE = 30` 对齐，【改动41】的"30 m 标定不能回填主脚本"冲突消解。本文件代码无改动，仅 3.10 节与 8 节的相关条目由"未决"改为"已决"并记录剩余风险 |
| 2026-10-20 | 【改动44】新增第 5 层 `missed_optical`（漏检候选：SAR 六条全过、有 S2、光学判非水、非永久水、坡度合格，最终 `label = −1`），把 `Recall` 恒为 1.000 的结构性缺口补上一类（第 5 层是固定配额的非随机分层抽样，`label = −1`，加权口径未定前不能直接并入 `Recall`）；`samplable` 加 `.or(missedByOptical)`，`stratum` 链加 `.where(missedByOptical, 5)`，`REVIEW_STRATA` 加第 5 项，配额 `REVIEW_POINTS_PER_STRATUM` 改 20/20/20/40/40/40（合计 200 点/场，待分层诊断定稿），分层图层配色 `max` 改 5 并追加黑色。同时 `RUN_EVENT_NAMES` 由第 2 轮三场（`2020_0705` / `2021_0823` / `2023_0618`）换成 `Wuhan_2016_0630` + `Wuhan_2023_0719`。勘误：原先设想的漏检层 `oldSarFlood01 ∧ ¬s1Valid` 因 `oldSarFlood01` 已带 `.and(s1Valid)` 而恒为空集，`code_accuraccy/阈值合理性与精度评价流程.md` 的「漏检点层」一条同此误（已同轮订正）。四阈值、`SAMPLE_SCALE`、`REVIEW_SAMPLE_SCALE`、`REVIEW_SELECTORS` 均未动。本文档 3.2 / 3.3 / 3.5 / 2 节结构表 / 4.3 / 4.4 / 4.5 / 8 节与 3.11 节（新增）同步更新。**未在 GEE 实跑**，仅 `node --check` 通过 |
| 2026-10-20 | 【改动45】配额定稿：`REVIEW_POINTS_PER_STRATUM` 的层 3/4/5 由 40 提到 **100**，每场 200 → 360 点（全量 18 场 3600 → 6480）。依据是已实跑的 30 m 分层诊断（`2016_0630` 六层 1,794,269 / 92,940 / 156,065 / 51,615 / 86,301 / 38,397；`2023_0719` 层 2 按构造为 0，其余 1,098,431 / 9,151 / - / 5,352 / 11,631 / 5,982），上限远低于格数。层 3/4/5 是唯一带阈值信号的层（3+4 = `droppedByNewThr`，5 = 取消光学项新增），单场 100 点把误删率 Wilson CI 从 ±12.6pp 压到 ±8.0pp；层 0/1/2 保持 20 只做标签抽查，**精度评价留到新阈值重跑主脚本后另抽**。仅改配额常量与总量注释，`REVIEW_STRATA` / `stratum` 链 / `samplable` / `RUN_EVENT_NAMES` / 四阈值 / 两个尺度 / `REVIEW_SELECTORS` 均未动。**配额变更后同 seed 不再保证包含旧点，先前 180 / 160 点须整批作废**。本文档 3.3 / 3.12（新增）/ 3.11 / 4.3 / 4.4 / 8 节同步更新。**未在 GEE 实跑**，仅 `node --check` 通过 |
| 2026-10-21 | 【改动46】`S2_CLOUD_MASK` 由 `'QA60'` 切到 `'SCL_AND_QA60'`（`validation_review.js:174`），与主脚本 `code/pseudo_labels1.js:135` 对齐。此前主脚本已改、本文件仍停在 QA60，判读台的标签与分层口径落后主脚本一个版本。该变量经 `mndwi → opticalFlood → highFlood01 → stratum` 影响分层，故切换后**旧 700 点的 `stratum` / `stratum_name` / `pseudo_label` / `new_label` / `old_sar_flood` 可能错位**，`reference` / `confidence` 仍有效。本文档 2 节结构表、4.2 节同步更新。**未在 GEE 实跑**，仅 `node --check` 通过 |
| 2026-10-22 | 【改动48】本文件进入「重采模式」：①`ndvi` 由 `s2Idx`（共用 `S2_INDEX_STAT = 'max'`）改为 `s2IdxCol.select('NDVI').median()`，`mndwi` 口径与四阈值不动——NDVI 全程不参与 `label` / `stratum` / `conf_*`，故对标签零影响；②7.1 建点、7.2 图层管理、7.3 判读面板与末尾启动调用**整块逐行加 `// ` 注释停用**；③文件末尾新增 7.4 固定点重采块：内嵌 700 条 `[point_id, longitude, latitude, event_id]`（取自 `Wuhan_validation_reference1606_2307.csv`），按事件分组各用自己的 `reviewImage` 跑 `sampleRegions`（`scale: 30`、`geometries: true`、`tileScale: 4`、不显式传 `projection`；`sampleRegions` 无 `dropNulls` 参数，见【改动49】），导出 `Wuhan_validation_recollect`（27 列，不追加 `reference` / `confidence`）。**为什么不用 seed 重现**：`S2_CLOUD_MASK` 切换后 `stratum` 的像元集合整体改变（主脚本 Summary12→13 实测 `high_flood_share` 18/18 场全变、面积 14/18 场变），同 seed 必然抽出另一批点。**验收强不变量**：11 个纯 S1 列（`VV_pre` / `VH_pre` / `VV_post_c` / `VH_post_c` / `VV` / `VH` / `VV_diff` / `VH_diff` / `VV_ratio` / `DEM` / `slope`）逐点与旧 CSV 全等，否则网格原点偏移、`NDVI` / `MNDWI` 均不可信。文件 1975 → 2776 行。本文档标题行、1 节、2 节结构表、3.13 节（新增）、4.2 节与 8 节同步更新。**未在 GEE 实跑**，仅 `node --check` 通过 |
| 2026-10-22 | 【改动49】修复固定点重采把第 3/4/5 层整层丢掉：首次重采只回来 **98/700** 点（`2016_0630` 360→60、`2023_0719` 340→38），新 `stratum` 只有 0/1/2。实测保留的 98 点 `new_label` 全为 0 或 1、无一为 −1；丢掉的 602 点中 596 个旧 `new_label = −1`、6 个在新口径下也变成 −1 —— **保留 ⟺ 新 `knownArea` 为真**。根因：`reviewImage` 的 `label` 带掩膜 = `knownArea`、`stratum` 带掩膜 = `samplable`，而 `Image.sampleRegions` 在影像于该点位整体被掩膜时**不返回该点**（与 `dropNulls` 无关，该函数根本没有这个参数，4.13 节第 1 条已记）。修法：`r.reviewImage.unmask(-1).sampleRegions({...})`，`unmask(-1)` 的语义恰好对齐（"不在 `knownArea`" = `new_label` 的 −1，"不在任何一层" = `stratum` 的 −1），其余波段本来就 `unmask(0)` / 无掩膜，填 −1 不改取值。同时订正 3.13 节把 `dropNulls: false` 当作重采必要条件的写法（此前误从 `stratifiedSample` 照搬）。**11 个纯 S1 列的验收已通过**：98 个可比点逐点全等，网格与原 CSV 一致。本文档 3.13 节与本节同步更新。**未在 GEE 实跑**，仅 `node --check` 通过 |
| 2026-10-23 | 【改动50】接进第 2 轮三场 385 点：①`RUN_EVENT_NAMES` 由两场（`2016_0630` + `2023_0719`）改为三场（`2020_0705` / `2021_0823` / `2023_0618`）；②新增 `RECOLLECT_POINTS_202123`（385 条，由脚本从 `Wuhan_validation_reference202123.csv` 生成，`point_id` / 坐标 / `event_id` 与源 CSV 逐行全等），原 `RECOLLECT_POINTS`（700 条）**原样保留不删**；③新增批次开关 `RECOLLECT_SET`（`'202123'` / `'2307'`）与 `recoPoints`，7.4 块内三处引用改走它；④导出名按批次区分，`'202123'` → `Wuhan_validation_recollect_202123`，不覆盖上一轮；⑤新增**批次自检**（双向差集 + `ranOk` 过滤 + `matched` 总数），专治「配三场实际只跑两场」——该故障有三种成因（事件名不匹配、点表 `event_id` 对不上、`reviewImage` 缺失）都**不报错**，只会静默跳过，`results.length` 也识别不出（`skipped` 场次仍占数组位）。文件 2784 → 3261 行。本文档 3.5 节、3.14 / 3.15 节（新增）、4.3 节与本节同步更新。**未在 GEE 实跑**，仅 `node --check` 通过 |
| 2026-10-24 | 【改动57】标签内核与 `validation_review_v1.js` 同步（3261 → 3330 行，`node --check` 通过，**未在 GEE 实跑**）：①`:63-71` 新增 `NDVI_VEG_FLOOD_TH = 0.3`；②`:984-996` 删 `opticalNonWater`、新增 `opticalFloodVeg` 与 `opticalFloodUsed = opticalFlood ∨ opticalFloodVeg`；③`:1019-1020` High Flood 的光学项改 `.and(opticalFloodUsed)`；④`:1085-1120` 负类整段重写为 `negSarCore = pathPreWater ∨ pathPostNotWater`（两条绝对量级路径）+ 与路径配对的光学项 `highNonFloodOptical`，删掉三条冗余 `.not()`；⑤`:1227` `missedByOptical` 改判 `opticalFloodUsed.not()`；⑥`:1192-1196` 新增「旧规则基线仍用严格 `opticalFlood`」的保留说明。两处负类阈值按 5.1 表落地：`pathPreWater` 的 VV 由 −16 引 `VV_PRE_NONWATER_TH`(−15) 补死区、`pathPostNotWater` 的 VH 由 −22 引 `VH_PRE_NONWATER_TH`(−23) 放宽覆盖面，交叉组不动。**常量值一个未改**。同时 3.16 节（新增）、2 节结构表、3.1 / 3.2 节、4.1 节与第 8 节同步更新。**后果**：层 0/3/4/5 的像元集合整体改变，3.12 / 3.14 的分层实测数字须重跑 |
