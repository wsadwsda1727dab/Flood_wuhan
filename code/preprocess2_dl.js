// -*- coding: utf-8 -*-
// ============================================================================
// 从已建好的 GEE 资产下载事件特征影像到 Drive（本地训练 / 推理用）
//
// 为什么单独一个脚本：
//   资产已经建好了（projects/studied-glow-475306-v5/assets/wuhan_features/*_p24_s5s7），
//   下载不需要重算预处理。本脚本只做「资产 -> Drive」这一步，
//   不跑 buildEvent、不重做去偏/中位合成/重采样，Run 几秒就结束。
//
// 与 code/preprocess2.js 的对应关系：
//   资产 id = EXPORT_ASSET_FOLDER + '/' + <事件名> + '_' + WIN_TAG
//     EXPORT_ASSET_FOLDER = 'projects/studied-glow-475306-v5/assets/wuhan_features'
//     WIN_TAG = 'p24_s5s7'  (PRE_WINDOW_DAYS=24, S1_POST_PAD_DAYS=5, S2_POST_PAD_DAYS=7)
//   波段 = PREPROCESS_BANDS 全 15 个，一个不删，本地再按需 select。
//
// 体积（30 m, 9.52e6 像元）：15 波段 float32 约 571 MB/场，10 场约 5.7 GB。
//   GeoTIFF 是否默认压缩未核实，实际可能更小。
//
// 执行：Run -> Tasks 面板逐个点 RUN（导出不会自动跑）。默认并发 2，10 场约 5 轮。
// ============================================================================

// ---- 鉴权 ----
// Code Editor 会自动完成 ee 初始化（preprocess2.js 也没有 ee.Initialize），
// 所以这里不重复调用。若在其它环境跑，自行先 ee.Authenticate() + ee.Initialize()。

// ---- 要与 preprocess2.js 保持一致的常量（改那边就改这里）----
var EXPORT_ASSET_FOLDER = 'projects/studied-glow-475306-v5/assets/wuhan_features';
var WIN_TAG = 'p24_s5s7';
var PRE_CRS = 'EPSG:32650';
var PRE_SCALE = 30;

// ---- 要下载的事件（与 preprocess2.js 的 10 场暴雨一致，不含 isControl 对照）----
var EVENT_NAMES = [
  'Wuhan_2019_0620',
  'Wuhan_2020_0628',
  'Wuhan_2020_0705',
  'Wuhan_2021_0823',
  'Wuhan_2023_0618',
  'Wuhan_2023_0719',
  'Wuhan_2024_0621',
  'Wuhan_2024_0628',
  'Wuhan_2025_0522',
  'Wuhan_2025_0607'
];

// ---- 开关 ----
var DL_EVENTS = true;       // 下载 10 场事件特征影像
var DL_JRC = true;          // 下载 JRC 永久水体（静态，只需一次）
var DRIVE_FOLDER = 'wuhan_features';

// 研究区：与 preprocess2.js 的 DEFAULT_ROI 同一资产，用于 JRC 裁剪与 region 兜底
var ROI = ee.FeatureCollection('projects/studied-glow-475306-v5/assets/wuhan')
  .geometry();

if (DL_EVENTS) {
  EVENT_NAMES.forEach(function (name) {
    var assetId = EXPORT_ASSET_FOLDER + '/' + name + '_' + WIN_TAG;
    var img = ee.Image(assetId);
    // 波段名先打印出来核对：资产若不存在，这里会抛 Asset not found
    print(name, '波段:', img.bandNames());

    // region 用资产自身 footprint，不依赖 ROI —— 少一个可能对不上的变量
    Export.image.toDrive({
      image: img.toFloat(),
      description: name + '_feat_' + WIN_TAG,
      folder: DRIVE_FOLDER,
      fileNamePrefix: name + '_' + WIN_TAG,
      region: img.geometry().bounds(1, PRE_CRS),
      scale: PRE_SCALE,
      crs: PRE_CRS,
      maxPixels: 1e13,
      fileFormat: 'GeoTIFF'
      // 不写 pyramidingPolicy：toDrive 不支持该参数（只有 toAsset 有），
      // 且 GeoTIFF 是单分辨率栅格，本身不携带金字塔。
    });
    print('已提交: ' + assetId);
  });
}

if (DL_JRC) {
  // DEM / slope 已在每场资产里（PREPROCESS_BANDS），这里只补 JRC：
  // 本地扣永久水体要用与标签完全同一份，避免口径分叉。
  // 阈值 PERMANENT_WATER_TH 在 preprocess2.js 里，本地判读时照抄。
  var jrcOccurrence = ee.Image('JRC/GSW1_4/GlobalSurfaceWater')
    .select('occurrence')
    .clip(ROI)
    .rename('JRC_occurrence');
  Export.image.toDrive({
    image: jrcOccurrence.toFloat(),
    description: 'Wuhan_JRC_occurrence',
    folder: DRIVE_FOLDER,
    fileNamePrefix: 'Wuhan_JRC_occurrence',
    region: ROI.bounds(1, PRE_CRS),
    scale: PRE_SCALE,
    crs: PRE_CRS,
    maxPixels: 1e13,
    fileFormat: 'GeoTIFF'
  });
  print('已提交: Wuhan_JRC_occurrence');
}
