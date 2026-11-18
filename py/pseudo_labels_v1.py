import ee
print(ee.__version__)
ee.Authenticate()
ee.Initialize(project='scenic-reason-512207-g6')

# 测试云端计算
print(ee.Number(1).add(1).getInfo())   # 应输出 2

# 测试能否访问数据集
img = ee.Image('COPERNICUS/S2_SR_HARMONIZED/20240101T000000_20240101T000000_T00XXX')
# 或者更简单地列出某个集合的大小
print(ee.ImageCollection('LANDSAT/LC09/C02/T1_L2').size().getInfo())