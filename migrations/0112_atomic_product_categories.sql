-- 0112_atomic_product_categories.sql
-- 将原有「A与B / A、B与C」30 个在售复合二级分类正式拆分为单一原子品类（6 大类 -> 65 个原子细类），
-- 统一数据库 categories、products.category 与 product_categories 多对多关联（含金缮双挂副分类重映射）。
-- 严格幂等且兼容空库冷启（PRAGMA foreign_keys = ON）与存量生产数据迁移；专柜非卖品与演示隔离类保持不变。

-- 1. 精简 6 个在售一级大类名称（去除冗余「与」字），空库时同步补齐一级大类种子
INSERT OR IGNORE INTO categories (id, name, parent_id, sort_order) VALUES
  ('cat_tableware', '餐桌器皿', NULL, 10),
  ('cat_homedecor', '家居陈设', NULL, 20),
  ('cat_fragrance', '家居香氛', NULL, 30),
  ('cat_perfume_care', '香水洗护', NULL, 40),
  ('cat_stationery', '文具出版', NULL, 50),
  ('cat_accessories', '配饰织物', NULL, 60),
  ('cat_boutique_vm', '专柜物料与试用装', NULL, 70),
  ('cat_dev_seed', '测试与待清理商品', NULL, 90);

UPDATE categories SET name = '餐桌器皿', sort_order = 10 WHERE id = 'cat_tableware';
UPDATE categories SET name = '家居陈设', sort_order = 20 WHERE id = 'cat_homedecor';
UPDATE categories SET name = '家居香氛', sort_order = 30 WHERE id = 'cat_fragrance';
UPDATE categories SET name = '香水洗护', sort_order = 40 WHERE id = 'cat_perfume_care';
UPDATE categories SET name = '文具出版', sort_order = 50 WHERE id = 'cat_stationery';
UPDATE categories SET name = '配饰织物', sort_order = 60 WHERE id = 'cat_accessories';

-- 2. 先更新复用的 5 个单一语义细类名称（保持其既有 ID 稳定）
UPDATE categories SET name = '马克杯', sort_order = 180 WHERE id = 'cat_tw_mugs';
UPDATE categories SET name = '刀叉勺', sort_order = 290 WHERE id = 'cat_tw_cutlery';
UPDATE categories SET name = '金缮孤品', sort_order = 310 WHERE id = 'cat_hd_kintsugi';
UPDATE categories SET name = '家居清洁', sort_order = 450 WHERE id = 'cat_pc_home_clean';
UPDATE categories SET name = '书写笔', sort_order = 530 WHERE id = 'cat_st_writing';

-- 3. 写入全部 65 个在售原子二级分类（含 4 个专柜非卖品与 1 个演示类兜底确保空库完整）
INSERT OR IGNORE INTO categories (id, name, parent_id, sort_order) VALUES
  -- ① 餐桌器皿 (32 个原子品类)
  ('cat_tw_dinner_plate', '餐盘', 'cat_tableware', 105),
  ('cat_tw_flat_plate', '平盘', 'cat_tableware', 110),
  ('cat_tw_dessert_plate', '甜品盘', 'cat_tableware', 115),
  ('cat_tw_soup_plate', '汤盘', 'cat_tableware', 120),
  ('cat_tw_deep_plate', '深盘', 'cat_tableware', 125),
  ('cat_tw_tray', '托盘', 'cat_tableware', 130),
  ('cat_tw_serving_platter', '服务盘', 'cat_tableware', 135),
  ('cat_tw_cutting_board', '砧板', 'cat_tableware', 138),
  ('cat_tw_footed_plate', '高足盘', 'cat_tableware', 140),
  ('cat_tw_cake_stand', '蛋糕架', 'cat_tableware', 145),
  ('cat_tw_bowl', '餐碗', 'cat_tableware', 150),
  ('cat_tw_salad_bowl', '沙拉碗', 'cat_tableware', 155),
  ('cat_tw_small_dish', '小碟', 'cat_tableware', 160),
  ('cat_tw_saucer', '杯碟', 'cat_tableware', 165),
  ('cat_tw_tea_cup', '茶杯', 'cat_tableware', 170),
  ('cat_tw_coffee_cup', '咖啡杯', 'cat_tableware', 172),
  ('cat_tw_espresso_cup', '意式浓缩杯', 'cat_tableware', 174),
  ('cat_tw_chocolate_cup', '巧克力杯', 'cat_tableware', 176),
  ('cat_tw_mugs', '马克杯', 'cat_tableware', 180),
  ('cat_tw_ring_cup', '指环杯', 'cat_tableware', 185),
  ('cat_tw_water_glass', '水杯', 'cat_tableware', 190),
  ('cat_tw_wine_glass', '高脚酒杯', 'cat_tableware', 195),
  ('cat_tw_pitcher', '水壶', 'cat_tableware', 200),
  ('cat_tw_teapot', '茶壶', 'cat_tableware', 205),
  ('cat_tw_coffee_pot', '咖啡壶', 'cat_tableware', 208),
  ('cat_tw_tureen', '汤盅', 'cat_tableware', 210),
  ('cat_tw_sauce_boat', '酱汁船', 'cat_tableware', 215),
  ('cat_tw_sugar_bowl', '糖罐', 'cat_tableware', 220),
  ('cat_tw_egg_cup', '蛋杯', 'cat_tableware', 225),
  ('cat_tw_chopstick_rest', '筷架', 'cat_tableware', 230),
  ('cat_tw_table_acc', '餐桌配件', 'cat_tableware', 235),
  ('cat_tw_cutlery', '刀叉勺', 'cat_tableware', 290),

  -- ② 家居陈设 (12 个原子品类)
  ('cat_hd_vase', '花瓶', 'cat_homedecor', 210),
  ('cat_hd_planter', '花盆', 'cat_homedecor', 215),
  ('cat_hd_lamp', '灯具', 'cat_homedecor', 220),
  ('cat_hd_candleholder', '烛台', 'cat_homedecor', 225),
  ('cat_hd_lampshade', '灯罩', 'cat_homedecor', 230),
  ('cat_hd_storage_box', '储物盒', 'cat_homedecor', 235),
  ('cat_hd_jar', '盖罐', 'cat_homedecor', 240),
  ('cat_hd_ashtray', '烟灰缸', 'cat_homedecor', 245),
  ('cat_hd_sculpture', '雕塑摆件', 'cat_homedecor', 250),
  ('cat_hd_wall_decor', '壁饰浮雕', 'cat_homedecor', 255),
  ('cat_hd_furniture', '家居家具', 'cat_homedecor', 260),
  ('cat_hd_kintsugi', '金缮孤品', 'cat_homedecor', 310),

  -- ③ 家居香氛 (7 个原子品类)
  ('cat_fr_candle', '香氛蜡烛', 'cat_fragrance', 310),
  ('cat_fr_candle_refill', '蜡烛补充装', 'cat_fragrance', 315),
  ('cat_fr_world_incense', '世界线香', 'cat_fragrance', 320),
  ('cat_fr_gift_set', '香氛礼盒', 'cat_fragrance', 325),
  ('cat_fr_incense_holder', '线香插', 'cat_fragrance', 330),
  ('cat_fr_censer', '香炉', 'cat_fragrance', 335),
  ('cat_fr_candle_acc', '蜡烛配件', 'cat_fragrance', 340),

  -- ④ 香水洗护 (5 个原子品类)
  ('cat_pc_eau_de_parfum', '香水', 'cat_perfume_care', 410),
  ('cat_pc_cologne', '古龙水', 'cat_perfume_care', 415),
  ('cat_pc_body_care', '身体洗护', 'cat_perfume_care', 420),
  ('cat_pc_soap_dish', '皂碟', 'cat_perfume_care', 425),
  ('cat_pc_home_clean', '家居清洁', 'cat_perfume_care', 450),

  -- ⑤ 文具出版 (5 个原子品类)
  ('cat_st_notebook', '笔记本', 'cat_stationery', 510),
  ('cat_st_card', '艺术贺卡', 'cat_stationery', 520),
  ('cat_st_writing', '书写笔', 'cat_stationery', 530),
  ('cat_st_eraser', '香氛橡皮', 'cat_stationery', 535),
  ('cat_st_book', '艺术画册', 'cat_stationery', 540),

  -- ⑥ 配饰织物 (4 个原子品类)
  ('cat_ac_necklace', '项链', 'cat_accessories', 610),
  ('cat_ac_bag', '包袋', 'cat_accessories', 620),
  ('cat_ac_apron', '围裙', 'cat_accessories', 630),
  ('cat_ac_tea_towel', '茶巾', 'cat_accessories', 635),

  -- 非卖隔离分类兜底
  ('cat_vm_testers', '香水与香氛试用装', 'cat_boutique_vm', 710),
  ('cat_vm_scenting', '闻香瓶与试香耗材', 'cat_boutique_vm', 720),
  ('cat_vm_props', '陈列道具与展示底座', 'cat_boutique_vm', 730),
  ('cat_vm_packaging', '礼品包装与客用物料', 'cat_boutique_vm', 740),
  ('cat_dev_local_seed', '本地开发演示商品', 'cat_dev_seed', 910);

-- 4. 逐桶将存量商品的 products.category 从旧复合分类精确拆分为单一原子品类

-- 4.1 餐桌器皿
UPDATE products SET category = CASE
  WHEN name LIKE '%深盘%' THEN '深盘'
  WHEN spu IN ('CPBMRG00', 'CPBDSY12') THEN '小碟'
  WHEN spu = 'PLTSCA2D-DL' THEN '服务盘'
  WHEN name LIKE '%甜品盘%' OR name LIKE '%甜点盘%' OR name LIKE '%点心盘%' THEN '甜品盘'
  WHEN name LIKE '%餐盘%' OR name LIKE '%主盘%' OR name LIKE '%晚宴盘%' THEN '餐盘'
  ELSE '平盘'
END WHERE category = '平盘与甜品盘';

UPDATE products SET category = CASE
  WHEN name LIKE '%托盘%' THEN '托盘'
  WHEN name LIKE '%深盘%' OR name LIKE '%意面盘%' THEN '深盘'
  ELSE '汤盘'
END WHERE category = '深盘与汤盘';

UPDATE products SET category = CASE
  WHEN spu IN ('PLTCBC0', 'PLTBNS1') THEN '小碟'
  WHEN name LIKE '%砧板%' OR name LIKE '%奶酪板%' THEN '砧板'
  WHEN name LIKE '%托盘%' THEN '托盘'
  ELSE '服务盘'
END WHERE category = '托盘与大号服务盘';

UPDATE products SET category = CASE
  WHEN name LIKE '%蛋糕架%' OR name LIKE '%点心架%' OR name LIKE '%水果架%' OR name LIKE '%双层%' OR name LIKE '%三层%'
    OR name LIKE '%蛋糕高脚盘%' OR name LIKE '%水果高足盘%' OR name LIKE '%水果高脚盘%' THEN '蛋糕架'
  ELSE '高足盘'
END WHERE category = '高足盘与蛋糕架';

UPDATE products SET category = CASE
  WHEN spu LIKE 'SPR%' THEN '汤盅'
  WHEN name LIKE '%高足%' OR name LIKE '%高脚%' THEN '高足盘'
  WHEN name LIKE '%沙拉碗%' THEN '沙拉碗'
  ELSE '餐碗'
END WHERE category = '碗与沙拉碗';

UPDATE products SET category = CASE
  WHEN spu = 'CPBJHN7' THEN '托盘'
  WHEN spu = 'CPBCOR2' THEN '餐碗'
  WHEN name LIKE '%高足碟%' OR name LIKE '%底座碟%' THEN '高足盘'
  WHEN name LIKE '%杯碟%' OR name LIKE '%杯托%' OR name LIKE '%茶托%' OR name LIKE '%茶碟%' OR name LIKE '%托碟%' OR name LIKE '%马克杯托盘%' THEN '杯碟'
  ELSE '小碟'
END WHERE category = '杯碟与小碟';

UPDATE products SET category = CASE
  WHEN name LIKE '%指环%' OR name LIKE '%戒指杯%' OR spu IN ('TSSSRN100', 'TSSSRN190', 'TSSSRN240') THEN '指环杯'
  WHEN name LIKE '%浓缩%' THEN '意式浓缩杯'
  WHEN name LIKE '%巧克力杯%' OR name LIKE '%热巧杯%' THEN '巧克力杯'
  WHEN name LIKE '%咖啡%' THEN '咖啡杯'
  WHEN name LIKE '%水杯%' OR name LIKE '%手握杯%' THEN '水杯'
  ELSE '茶杯'
END WHERE category = '咖啡杯与茶杯';

UPDATE products SET category = CASE
  WHEN name LIKE '%指环%' OR name LIKE '%戒指杯%' OR spu IN ('TSSSRN100', 'TSSSRN190', 'TSSSRN240') THEN '指环杯'
  ELSE '马克杯'
END WHERE category = '马克杯';

UPDATE products SET category = CASE
  WHEN name LIKE '%手握杯%' THEN '水杯'
  WHEN name LIKE '%酒杯%' OR name LIKE '%香槟杯%' OR name LIKE '%笛杯%' OR name LIKE '%马天尼%' OR name LIKE '%高脚%' THEN '高脚酒杯'
  ELSE '水杯'
END WHERE category = '水杯与高脚酒杯';

UPDATE products SET category = CASE
  WHEN name LIKE '%咖啡壶%' THEN '咖啡壶'
  WHEN name LIKE '%茶壶%' THEN '茶壶'
  ELSE '水壶'
END WHERE category = '茶壶、咖啡壶与水壶';

UPDATE products SET category = CASE
  WHEN name LIKE '%沙拉碗%' THEN '沙拉碗'
  WHEN name LIKE '%汤碗%' THEN '餐碗'
  WHEN name LIKE '%蔬菜%' THEN '服务盘'
  WHEN name LIKE '%汤盅%' THEN '汤盅'
  WHEN name LIKE '%酱汁%' OR name LIKE '%调味汁%' THEN '酱汁船'
  WHEN name LIKE '%糖罐%' OR name LIKE '%盐罐%' OR name LIKE '%椒盐%' OR name LIKE '%糖果%' THEN '糖罐'
  WHEN name LIKE '%蛋杯%' THEN '蛋杯'
  WHEN name LIKE '%筷架%' OR name LIKE '%刀架%' THEN '筷架'
  ELSE '餐桌配件'
END WHERE category = '汤盅、酱汁船与餐桌配件';

UPDATE products SET category = CASE
  WHEN spu = 'CLLGNT1' OR name LIKE '%金缮款%' THEN '金缮孤品'
  WHEN spu = 'BTENPL1' OR name LIKE '%餐具收纳架%' THEN '餐桌配件'
  ELSE '刀叉勺'
END WHERE category = '刀叉勺与金属餐具';

-- 4.2 家居陈设
UPDATE products SET category = CASE
  WHEN name LIKE '%花盆%' OR name LIKE '%花盒%' OR name LIKE '%亚历山大盆%' OR name LIKE '%亚历山大罐%' OR spu LIKE 'POTALX%' THEN '花盆'
  ELSE '花瓶'
END WHERE category = '花瓶与花器';

UPDATE products SET category = CASE
  WHEN name LIKE '%灯罩%' THEN '灯罩'
  WHEN name LIKE '%烛台%' THEN '烛台'
  ELSE '灯具'
END WHERE category = '烛台与灯具照明';

UPDATE products SET category = CASE
  WHEN spu LIKE 'POTALX%' OR name LIKE '%亚历山大罐%' THEN '花盆'
  WHEN name LIKE '%烟灰缸%' THEN '烟灰缸'
  WHEN name LIKE '%龙纹罐%' OR name LIKE '%储物罐%' OR name LIKE '%华莱士罐%' OR name LIKE '%盖罐%' THEN '盖罐'
  ELSE '储物盒'
END WHERE category = '储物盒、盖罐与烟灰缸';

UPDATE products SET category = CASE
  WHEN name LIKE '%玄关桌%' THEN '家居家具'
  WHEN name LIKE '%浮雕圆盘%' OR name LIKE '%装饰碟%' OR name LIKE '%装饰盘%' OR name LIKE '%剑桥架%' THEN '壁饰浮雕'
  ELSE '雕塑摆件'
END WHERE category = '雕塑摆件、壁饰与家具';

UPDATE products SET category = '金缮孤品' WHERE category = '金缮艺术孤品';

-- 4.3 家居香氛
UPDATE products SET category = CASE
  WHEN name LIKE '%补充装%' THEN '蜡烛补充装'
  ELSE '香氛蜡烛'
END WHERE category = '香氛蜡烛与补充装';

UPDATE products SET category = CASE
  WHEN name LIKE '%礼盒%' OR name LIKE '%套组%' THEN '香氛礼盒'
  ELSE '世界线香'
END WHERE category = '世界线香与香氛礼盒';

UPDATE products SET category = CASE
  WHEN name LIKE '%香插%' OR name LIKE '%线香座%' OR name LIKE '%香薰座%' THEN '线香插'
  WHEN name LIKE '%香炉%' OR name LIKE '%香薰罐%' OR name LIKE '%线香罐%' THEN '香炉'
  ELSE '蜡烛配件'
END WHERE category = '香插、香炉与蜡烛配件';

-- 4.4 香水洗护
UPDATE products SET category = CASE
  WHEN name LIKE '%古龙水%' THEN '古龙水'
  ELSE '香水'
END WHERE category = '香水与古龙水';

UPDATE products SET category = CASE
  WHEN name LIKE '%皂碟%' THEN '皂碟'
  ELSE '身体洗护'
END WHERE category = '手部身体洗护与皂碟';

UPDATE products SET category = '家居清洁' WHERE category = '家居香氛清洁';

-- 4.5 文具出版
UPDATE products SET category = '笔记本' WHERE category = '笔记本与便签纸品';
UPDATE products SET category = CASE
  WHEN spu = 'CRTBTQB1O1' THEN '礼品包装与客用物料'
  ELSE '艺术贺卡'
END WHERE category = '艺术贺卡与明信片';
UPDATE products SET category = CASE
  WHEN name LIKE '%橡皮%' THEN '香氛橡皮'
  ELSE '书写笔'
END WHERE category = '书写工具与桌面文具';
UPDATE products SET category = '艺术画册' WHERE category = '艺术画册与品牌书刊';

-- 4.6 配饰织物
UPDATE products SET category = '项链' WHERE category = '项链与首饰配饰';
UPDATE products SET category = '包袋' WHERE category = '托特包与收纳包袋';
UPDATE products SET category = CASE
  WHEN name LIKE '%茶巾%' THEN '茶巾'
  ELSE '围裙'
END WHERE category = '围裙与餐厨织物';

-- 4.7 顺手归正遗留「餐具/周边」与旧大类名直接挂载
UPDATE products SET category = CASE
  WHEN name LIKE '%指环杯%' OR name LIKE '%戒指杯%' THEN '指环杯'
  WHEN name LIKE '%浅盘%' OR name LIKE '%平盘%' THEN '平盘'
  ELSE '餐桌配件'
END WHERE category = '餐具/周边';

UPDATE products SET category = '餐桌器皿' WHERE category = '餐瓷与餐桌器皿';
UPDATE products SET category = '家居陈设' WHERE category = '花器与家居陈设';
UPDATE products SET category = '家居香氛' WHERE category = '家居香氛与香器';
UPDATE products SET category = '香水洗护' WHERE category = '香水与个人洗护';
UPDATE products SET category = '文具出版' WHERE category = '文具与艺术出版';
UPDATE products SET category = '配饰织物' WHERE category = '配饰与织物包袋';

-- 5. 重建并保留全部多对多副分类关联（先映射旧复合副类到对应原子细类，再补齐所有商品的主分类关联）
INSERT OR IGNORE INTO product_categories (product_id, category_id)
SELECT pc.product_id,
  CASE pc.category_id
    WHEN 'cat_tw_flat_plates' THEN
      CASE
        WHEN p.name LIKE '%深盘%' THEN 'cat_tw_deep_plate'
        WHEN p.spu IN ('CPBMRG00', 'CPBDSY12') THEN 'cat_tw_small_dish'
        WHEN p.spu = 'PLTSCA2D-DL' THEN 'cat_tw_serving_platter'
        WHEN p.name LIKE '%甜品盘%' OR p.name LIKE '%甜点盘%' OR p.name LIKE '%点心盘%' THEN 'cat_tw_dessert_plate'
        WHEN p.name LIKE '%餐盘%' OR p.name LIKE '%主盘%' OR p.name LIKE '%晚宴盘%' THEN 'cat_tw_dinner_plate'
        ELSE 'cat_tw_flat_plate'
      END
    WHEN 'cat_tw_deep_plates' THEN
      CASE
        WHEN p.name LIKE '%托盘%' THEN 'cat_tw_tray'
        WHEN p.name LIKE '%深盘%' OR p.name LIKE '%意面盘%' THEN 'cat_tw_deep_plate'
        ELSE 'cat_tw_soup_plate'
      END
    WHEN 'cat_tw_platters' THEN
      CASE
        WHEN p.spu IN ('PLTCBC0', 'PLTBNS1') THEN 'cat_tw_small_dish'
        WHEN p.name LIKE '%砧板%' OR p.name LIKE '%奶酪板%' THEN 'cat_tw_cutting_board'
        WHEN p.name LIKE '%托盘%' THEN 'cat_tw_tray'
        ELSE 'cat_tw_serving_platter'
      END
    WHEN 'cat_tw_stands' THEN
      CASE
        WHEN p.name LIKE '%蛋糕架%' OR p.name LIKE '%点心架%' OR p.name LIKE '%水果架%' OR p.name LIKE '%双层%' OR p.name LIKE '%三层%'
          OR p.name LIKE '%蛋糕高脚盘%' OR p.name LIKE '%水果高足盘%' OR p.name LIKE '%水果高脚盘%' THEN 'cat_tw_cake_stand'
        ELSE 'cat_tw_footed_plate'
      END
    WHEN 'cat_tw_bowls' THEN
      CASE
        WHEN p.spu LIKE 'SPR%' THEN 'cat_tw_tureen'
        WHEN p.name LIKE '%高足%' OR p.name LIKE '%高脚%' THEN 'cat_tw_footed_plate'
        WHEN p.name LIKE '%沙拉碗%' THEN 'cat_tw_salad_bowl'
        ELSE 'cat_tw_bowl'
      END
    WHEN 'cat_tw_saucers' THEN
      CASE
        WHEN p.spu = 'CPBJHN7' THEN 'cat_tw_tray'
        WHEN p.spu = 'CPBCOR2' THEN 'cat_tw_bowl'
        WHEN p.name LIKE '%高足碟%' OR p.name LIKE '%底座碟%' THEN 'cat_tw_footed_plate'
        WHEN p.name LIKE '%杯碟%' OR p.name LIKE '%杯托%' OR p.name LIKE '%茶托%' OR p.name LIKE '%茶碟%' OR p.name LIKE '%托碟%' OR p.name LIKE '%马克杯托盘%' THEN 'cat_tw_saucer'
        ELSE 'cat_tw_small_dish'
      END
    WHEN 'cat_tw_cups' THEN
      CASE
        WHEN p.name LIKE '%指环%' OR p.name LIKE '%戒指杯%' OR p.spu IN ('TSSSRN100', 'TSSSRN190', 'TSSSRN240') THEN 'cat_tw_ring_cup'
        WHEN p.name LIKE '%浓缩%' THEN 'cat_tw_espresso_cup'
        WHEN p.name LIKE '%巧克力%' OR p.name LIKE '%热巧%' THEN 'cat_tw_chocolate_cup'
        WHEN p.name LIKE '%咖啡%' THEN 'cat_tw_coffee_cup'
        WHEN p.name LIKE '%水杯%' OR p.name LIKE '%手握杯%' THEN 'cat_tw_water_glass'
        ELSE 'cat_tw_tea_cup'
      END
    WHEN 'cat_tw_tumblers_stemware' THEN
      CASE
        WHEN p.name LIKE '%手握杯%' THEN 'cat_tw_water_glass'
        WHEN p.name LIKE '%酒杯%' OR p.name LIKE '%香槟%' OR p.name LIKE '%笛杯%' OR p.name LIKE '%马天尼%' OR p.name LIKE '%高脚%' THEN 'cat_tw_wine_glass'
        ELSE 'cat_tw_water_glass'
      END
    WHEN 'cat_tw_pots_pitchers' THEN
      CASE
        WHEN p.name LIKE '%咖啡壶%' THEN 'cat_tw_coffee_pot'
        WHEN p.name LIKE '%茶壶%' THEN 'cat_tw_teapot'
        ELSE 'cat_tw_pitcher'
      END
    WHEN 'cat_tw_tureens_acc' THEN
      CASE
        WHEN p.name LIKE '%沙拉碗%' THEN 'cat_tw_salad_bowl'
        WHEN p.name LIKE '%汤碗%' THEN 'cat_tw_bowl'
        WHEN p.name LIKE '%蔬菜%' THEN 'cat_tw_serving_platter'
        WHEN p.name LIKE '%汤盅%' THEN 'cat_tw_tureen'
        WHEN p.name LIKE '%酱汁%' OR p.name LIKE '%调味汁%' THEN 'cat_tw_sauce_boat'
        WHEN p.name LIKE '%糖罐%' OR p.name LIKE '%盐罐%' OR p.name LIKE '%椒盐%' OR p.name LIKE '%糖果%' THEN 'cat_tw_sugar_bowl'
        WHEN p.name LIKE '%蛋杯%' THEN 'cat_tw_egg_cup'
        WHEN p.name LIKE '%筷架%' OR p.name LIKE '%刀架%' THEN 'cat_tw_chopstick_rest'
        ELSE 'cat_tw_table_acc'
      END
    WHEN 'cat_hd_vases' THEN
      CASE WHEN p.name LIKE '%花盆%' OR p.name LIKE '%花盒%' OR p.name LIKE '%亚历山大盆%' OR p.name LIKE '%亚历山大罐%' OR p.spu LIKE 'POTALX%' THEN 'cat_hd_planter' ELSE 'cat_hd_vase' END
    WHEN 'cat_hd_lighting' THEN
      CASE
        WHEN p.name LIKE '%灯罩%' THEN 'cat_hd_lampshade'
        WHEN p.name LIKE '%烛台%' THEN 'cat_hd_candleholder'
        ELSE 'cat_hd_lamp'
      END
    WHEN 'cat_hd_boxes' THEN
      CASE
        WHEN p.spu LIKE 'POTALX%' OR p.name LIKE '%亚历山大罐%' THEN 'cat_hd_planter'
        WHEN p.name LIKE '%烟灰缸%' THEN 'cat_hd_ashtray'
        WHEN p.name LIKE '%龙纹罐%' OR p.name LIKE '%储物罐%' OR p.name LIKE '%华莱士罐%' OR p.name LIKE '%盖罐%' THEN 'cat_hd_jar'
        ELSE 'cat_hd_storage_box'
      END
    WHEN 'cat_hd_sculptures' THEN
      CASE
        WHEN p.name LIKE '%玄关桌%' THEN 'cat_hd_furniture'
        WHEN p.name LIKE '%浮雕圆盘%' OR p.name LIKE '%装饰碟%' OR p.name LIKE '%装饰盘%' OR p.name LIKE '%剑桥架%' THEN 'cat_hd_wall_decor'
        ELSE 'cat_hd_sculpture'
      END
    WHEN 'cat_fr_candles' THEN
      CASE WHEN p.name LIKE '%补充装%' THEN 'cat_fr_candle_refill' ELSE 'cat_fr_candle' END
    WHEN 'cat_fr_incense' THEN
      CASE WHEN p.name LIKE '%礼盒%' OR p.name LIKE '%套组%' THEN 'cat_fr_gift_set' ELSE 'cat_fr_world_incense' END
    WHEN 'cat_fr_holders_acc' THEN
      CASE
        WHEN p.name LIKE '%香插%' OR p.name LIKE '%线香座%' OR p.name LIKE '%香薰座%' THEN 'cat_fr_incense_holder'
        WHEN p.name LIKE '%香炉%' OR p.name LIKE '%香薰罐%' OR p.name LIKE '%线香罐%' THEN 'cat_fr_censer'
        ELSE 'cat_fr_candle_acc'
      END
    WHEN 'cat_pc_perfume' THEN
      CASE WHEN p.name LIKE '%古龙水%' THEN 'cat_pc_cologne' ELSE 'cat_pc_eau_de_parfum' END
    WHEN 'cat_pc_body_bath' THEN
      CASE WHEN p.name LIKE '%皂碟%' THEN 'cat_pc_soap_dish' ELSE 'cat_pc_body_care' END
    WHEN 'cat_st_notebooks' THEN 'cat_st_notebook'
    WHEN 'cat_st_cards' THEN
      CASE WHEN p.spu = 'CRTBTQB1O1' THEN 'cat_vm_packaging' ELSE 'cat_st_card' END
    WHEN 'cat_st_books' THEN 'cat_st_book'
    WHEN 'cat_ac_jewelry' THEN 'cat_ac_necklace'
    WHEN 'cat_ac_bags' THEN 'cat_ac_bag'
    WHEN 'cat_ac_textiles' THEN
      CASE WHEN p.name LIKE '%茶巾%' THEN 'cat_ac_tea_towel' ELSE 'cat_ac_apron' END
    ELSE pc.category_id
  END AS new_category_id
FROM product_categories pc
JOIN products p ON p.id = pc.product_id
WHERE pc.category_id IN (
  'cat_tw_flat_plates', 'cat_tw_deep_plates', 'cat_tw_platters', 'cat_tw_stands',
  'cat_tw_bowls', 'cat_tw_saucers', 'cat_tw_cups', 'cat_tw_tumblers_stemware',
  'cat_tw_pots_pitchers', 'cat_tw_tureens_acc',
  'cat_hd_vases', 'cat_hd_lighting', 'cat_hd_boxes', 'cat_hd_sculptures',
  'cat_fr_candles', 'cat_fr_incense', 'cat_fr_holders_acc',
  'cat_pc_perfume', 'cat_pc_body_bath',
  'cat_st_notebooks', 'cat_st_cards', 'cat_st_books',
  'cat_ac_jewelry', 'cat_ac_bags', 'cat_ac_textiles'
);

-- 同步每件商品的当前主分类到 product_categories（并清理已改桶/误挂的旧关联，同时保留金缮双挂刀叉勺）
DELETE FROM product_categories
WHERE category_id = 'cat_tw_mugs'
  AND product_id IN (SELECT id FROM products WHERE category = '指环杯');

DELETE FROM product_categories
WHERE category_id = 'cat_tw_cutlery'
  AND product_id IN (SELECT id FROM products WHERE category = '餐桌配件');

DELETE FROM product_categories
WHERE category_id = 'cat_st_writing'
  AND product_id IN (SELECT id FROM products WHERE category IN ('香氛橡皮', '托盘'));

INSERT OR IGNORE INTO product_categories (product_id, category_id)
SELECT p.id, c.id
FROM products p
JOIN categories c ON c.name = p.category;

-- 6. 清理已全部迁移完毕的 25 个旧复合二级分类行（同时级联清理其残留 product_categories 旧关联）
DELETE FROM categories WHERE id IN (
  'cat_tw_flat_plates', 'cat_tw_deep_plates', 'cat_tw_platters', 'cat_tw_stands',
  'cat_tw_bowls', 'cat_tw_saucers', 'cat_tw_cups', 'cat_tw_tumblers_stemware',
  'cat_tw_pots_pitchers', 'cat_tw_tureens_acc',
  'cat_hd_vases', 'cat_hd_lighting', 'cat_hd_boxes', 'cat_hd_sculptures',
  'cat_fr_candles', 'cat_fr_incense', 'cat_fr_holders_acc',
  'cat_pc_perfume', 'cat_pc_body_bath',
  'cat_st_notebooks', 'cat_st_cards', 'cat_st_books',
  'cat_ac_jewelry', 'cat_ac_bags', 'cat_ac_textiles'
);
