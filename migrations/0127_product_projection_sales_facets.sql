-- ===========================================================================
-- 0127: product_projection 销售端派生列（is_boutique_vm + recommended_weight）
-- ===========================================================================
-- 目标：
-- 1. 将销售端高频过滤（非卖品/专柜物料排除）与「综合推荐」大类权重下沉至 product_projection；
-- 2. 消灭查询期递归 CTE 相关子查询与 ORDER BY 逐行 json_each 扫描，降低 D1 行读取量 > 90%；
-- 3. 严禁重建父表，仅使用安全 ADD COLUMN + 幂等全量回填 + 复合索引。
-- ===========================================================================

ALTER TABLE product_projection ADD COLUMN is_boutique_vm INTEGER NOT NULL DEFAULT 0;
ALTER TABLE product_projection ADD COLUMN recommended_weight INTEGER NOT NULL DEFAULT 30;

-- 1. 幂等回填 is_boutique_vm（覆盖 products.category 与 product_categories 及其全部后代子类）
WITH RECURSIVE vm_tree(id, name) AS (
    SELECT id, name
    FROM categories
    WHERE id IN (
        'cat_boutique_vm', 'cat_vm_testers', 'cat_vm_scenting', 'cat_vm_props', 'cat_vm_packaging',
        'cat_dev_seed', 'cat_dev_local_seed', 'cat_dev_cleanup'
    )
       OR name IN (
        '专柜物料与试用装', '香水与香氛试用装', '闻香瓶与试香耗材', '陈列道具与展示底座',
        '礼品包装与客用物料', '测试与待清理商品', '本地开发演示商品'
    )
    UNION
    SELECT c.id, c.name
    FROM categories c
    JOIN vm_tree vt ON c.parent_id = vt.id
),
non_sellable_products AS (
    SELECT p.id AS product_id
    FROM products p
    WHERE TRIM(COALESCE(p.category, '')) IN (
        'cat_boutique_vm', 'cat_vm_testers', 'cat_vm_scenting', 'cat_vm_props', 'cat_vm_packaging',
        'cat_dev_seed', 'cat_dev_local_seed', 'cat_dev_cleanup',
        '专柜物料与试用装', '香水与香氛试用装', '闻香瓶与试香耗材', '陈列道具与展示底座',
        '礼品包装与客用物料', '测试与待清理商品', '本地开发演示商品'
    )
       OR TRIM(COALESCE(p.category, '')) IN (SELECT id FROM vm_tree)
       OR TRIM(COALESCE(p.category, '')) IN (SELECT name FROM vm_tree)
    UNION
    SELECT pc.product_id
    FROM product_categories pc
    WHERE pc.category_id IN (
        'cat_boutique_vm', 'cat_vm_testers', 'cat_vm_scenting', 'cat_vm_props', 'cat_vm_packaging',
        'cat_dev_seed', 'cat_dev_local_seed', 'cat_dev_cleanup'
    )
       OR pc.category_id IN (SELECT id FROM vm_tree)
)
UPDATE product_projection
SET is_boutique_vm = CASE
    WHEN product_id IN (SELECT product_id FROM non_sellable_products) THEN 1
    ELSE 0
END;

-- 2. 幂等回填 recommended_weight（优先主类目层级权重，主类目为空取关联类目 MAX，再兜底静态别名与关键词）
WITH RECURSIVE cat_ancestors(id, name, root_id) AS (
    SELECT id, name, id AS root_id
    FROM categories
    WHERE parent_id IS NULL
    UNION ALL
    SELECT c.id, c.name, ca.root_id
    FROM categories c
    JOIN cat_ancestors ca ON c.parent_id = ca.id
),
cat_weights(id, name, weight) AS (
    SELECT
        id,
        name,
        CASE root_id
            WHEN 'cat_tableware' THEN 100
            WHEN 'cat_homedecor' THEN 80
            WHEN 'cat_fragrance' THEN 60
            WHEN 'cat_perfume_care' THEN 50
            WHEN 'cat_accessories' THEN 40
            WHEN 'cat_stationery' THEN 10
            ELSE NULL
        END AS weight
    FROM cat_ancestors
),
product_weights AS (
    SELECT
        p.id AS product_id,
        COALESCE(
            (
                SELECT cw.weight
                FROM cat_weights cw
                WHERE cw.weight IS NOT NULL
                  AND (cw.name = TRIM(COALESCE(p.category, '')) OR cw.id = TRIM(COALESCE(p.category, '')))
                LIMIT 1
            ),
            CASE
                WHEN p.category IS NULL OR TRIM(p.category) = '' THEN (
                    SELECT MAX(cw_pc.weight)
                    FROM product_categories pc
                    JOIN cat_weights cw_pc ON cw_pc.id = pc.category_id
                    WHERE pc.product_id = p.id
                      AND cw_pc.weight IS NOT NULL
                )
                ELSE NULL
            END,
            CASE
                WHEN TRIM(COALESCE(p.category, '')) IN (
                    'cat_tableware', '餐桌器皿', '餐瓷与餐桌器皿',
                    'cat_tw_dinner_plate', '餐盘', 'cat_tw_flat_plate', '平盘', 'cat_tw_dessert_plate', '甜品盘', '平盘与甜品盘',
                    'cat_tw_soup_plate', '汤盘', 'cat_tw_deep_plate', '深盘', '深盘与汤盘',
                    'cat_tw_tray', '托盘', 'cat_tw_serving_platter', '服务盘', 'cat_tw_cutting_board', '砧板', '托盘与大号服务盘',
                    'cat_tw_footed_plate', '高足盘', 'cat_tw_cake_stand', '蛋糕架', '高足盘与蛋糕架',
                    'cat_tw_bowl', '餐碗', 'cat_tw_salad_bowl', '沙拉碗', '碗与沙拉碗',
                    'cat_tw_small_dish', '小碟', 'cat_tw_saucer', '杯碟', '杯碟与小碟',
                    'cat_tw_tea_cup', '茶杯', 'cat_tw_coffee_cup', '咖啡杯', 'cat_tw_espresso_cup', '意式浓缩杯', 'cat_tw_chocolate_cup', '巧克力杯', '咖啡杯与茶杯',
                    'cat_tw_mugs', '马克杯', 'cat_tw_ring_cup', '指环杯',
                    'cat_tw_water_glass', '水杯', 'cat_tw_wine_glass', '高脚酒杯', '水杯与高脚酒杯',
                    'cat_tw_pitcher', '水壶', 'cat_tw_teapot', '茶壶', 'cat_tw_coffee_pot', '咖啡壶', '茶壶、咖啡壶与水壶',
                    'cat_tw_tureen', '汤盅', 'cat_tw_sauce_boat', '酱汁船', 'cat_tw_sugar_bowl', '糖罐', 'cat_tw_egg_cup', '蛋杯', 'cat_tw_chopstick_rest', '筷架', 'cat_tw_table_acc', '餐桌配件', '汤盅、酱汁船与餐桌配件',
                    'cat_tw_cutlery', '刀叉勺', '刀叉勺与金属餐具'
                ) OR COALESCE(p.category, '') LIKE '%瓷%' THEN 100
                WHEN TRIM(COALESCE(p.category, '')) IN (
                    'cat_homedecor', '家居陈设', '花器与家居陈设',
                    'cat_hd_vase', '花瓶', 'cat_hd_planter', '花盆', '花瓶与花器',
                    'cat_hd_lamp', '灯具', 'cat_hd_candleholder', '烛台', 'cat_hd_lampshade', '灯罩', '烛台与灯具照明',
                    'cat_hd_storage_box', '储物盒', 'cat_hd_jar', '盖罐', 'cat_hd_ashtray', '烟灰缸', '储物盒、盖罐与烟灰缸',
                    'cat_hd_sculpture', '雕塑摆件', 'cat_hd_wall_decor', '壁饰浮雕', 'cat_hd_furniture', '家居家具', '雕塑摆件、壁饰与家具',
                    'cat_hd_kintsugi', '金缮孤品', '金缮艺术孤品'
                ) THEN 80
                WHEN TRIM(COALESCE(p.category, '')) IN (
                    'cat_fragrance', '家居香氛', '家居香氛与香器',
                    'cat_fr_candle', '香氛蜡烛', 'cat_fr_candle_refill', '蜡烛补充装', '香氛蜡烛与补充装',
                    'cat_fr_world_incense', '世界线香', 'cat_fr_gift_set', '香氛礼盒', '世界线香与香氛礼盒',
                    'cat_fr_incense_holder', '线香插', 'cat_fr_censer', '香炉', 'cat_fr_candle_acc', '蜡烛配件', '香插、香炉与蜡烛配件'
                ) THEN 60
                WHEN TRIM(COALESCE(p.category, '')) IN (
                    'cat_perfume_care', '香水洗护', '香水与个人洗护',
                    'cat_pc_eau_de_parfum', '香水', 'cat_pc_cologne', '古龙水', '香水与古龙水',
                    'cat_pc_body_care', '身体洗护', 'cat_pc_soap_dish', '皂碟', '手部身体洗护与皂碟',
                    'cat_pc_home_clean', '家居清洁', '家居香氛清洁'
                ) THEN 50
                WHEN TRIM(COALESCE(p.category, '')) IN (
                    'cat_accessories', '配饰织物', '配饰与织物包袋',
                    'cat_ac_necklace', '项链', '项链与首饰配饰',
                    'cat_ac_bag', '包袋', '托特包与收纳包袋',
                    'cat_ac_apron', '围裙', 'cat_ac_tea_towel', '茶巾', '围裙与餐厨织物'
                ) THEN 40
                WHEN TRIM(COALESCE(p.category, '')) IN (
                    'cat_stationery', '文具出版', '文具与艺术出版',
                    'cat_st_notebook', '笔记本', '笔记本与便签纸品',
                    'cat_st_card', '艺术贺卡', '艺术贺卡与明信片',
                    'cat_st_writing', '书写笔', 'cat_st_eraser', '香氛橡皮', '书写工具与桌面文具',
                    'cat_st_book', '艺术画册', '艺术画册与品牌书刊'
                )
                  OR COALESCE(p.category, '') LIKE '%杂志%'
                  OR COALESCE(p.category, '') LIKE '%文具%'
                  OR COALESCE(p.category, '') LIKE '%书刊%'
                  OR COALESCE(p.category, '') LIKE '%画册%' THEN 10
                ELSE 30
            END
        ) AS recommended_weight
    FROM products p
)
UPDATE product_projection
SET recommended_weight = COALESCE(
    (SELECT pw.recommended_weight FROM product_weights pw WHERE pw.product_id = product_projection.product_id),
    30
);

-- 3. 销售端高频过滤与综合推荐排序复合索引
CREATE INDEX IF NOT EXISTS idx_product_projection_sales_sellable
    ON product_projection(is_boutique_vm, active_variant_count, total_available);

CREATE INDEX IF NOT EXISTS idx_product_projection_sales_rank
    ON product_projection(is_boutique_vm, active_variant_count, recommended_weight DESC, total_available DESC);
