import fs from 'node:fs';
import { test, expect, type Browser } from '@playwright/test';
import type { Page } from '@playwright/test';
import { USERS, IDS, cnDateOffset } from './fixtures.mjs';
import { BASE_URL, authStatePath, runSeed } from './api-helpers';

/**
 * 新功能真实浏览器 E2E 测试（子任务 1 预订单双阶段预审 + 子任务 2 海外动态采购意见卡）
 * 运行前置：本地 wrangler pages dev 运行中（同 API 测试），auth storageState 已由 bootstrap-auth.mjs 生成。
 */

test.describe.configure({ timeout: 120_000 });
/** 仅持久化轮换后的 cookies，剥离 origins/localStorage（避免 mock/英文 locale 污染后续测试） */
async function saveAuthCookies(context: any, user: { username: string }): Promise<void> {
  const state = await context.storageState();
  fs.writeFileSync(
    authStatePath(user),
    JSON.stringify({ cookies: state.cookies || [], origins: [] }, null, 2),
    'utf8'
  );
}

test.beforeAll(async () => {
  runSeed();
});

const collectErrors = (page: Page): string[] => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err?.message || err)));
  return errors;
};

async function newRoleContext(browser: Browser, user: { username: string }) {
  return browser.newContext({
    baseURL: BASE_URL,
    storageState: authStatePath(user),
    viewport: { width: 1440, height: 960 },
    locale: 'zh-CN',
  });
}

test.describe('真实浏览器 E2E：登录与预订单智能预审', () => {
  test('登录页：错误凭据展示错误提示，正确凭据真实登录并进入管理后台', async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: BASE_URL,
      viewport: { width: 1280, height: 860 },
      locale: 'zh-CN',
    });
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.goto('/login');
    const usernameInput = page.locator('input[type="text"], input[name="username"]').first();
    const passwordInput = page.locator('input[type="password"]').first();
    await expect(usernameInput).toBeVisible();
    await expect(passwordInput).toBeVisible();

    // 错误凭据（随机不存在账号，避免触发种子账号锁定）
    await usernameInput.fill(`no-such-user-${Date.now()}`);
    await passwordInput.fill('WrongPass@123');
    await page.locator('button[type="submit"]').first().click();
    await expect(page.getByTestId('login-error')).toBeVisible({ timeout: 10000 });

    // 正确凭据真实登录
    await usernameInput.fill(USERS.admin.username);
    await passwordInput.fill(USERS.admin.password);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForURL(/\/admin\//, { timeout: 15000 });
    expect(errors).toEqual([]);
    await context.close();
  });

  test('销售端单品预检：跨店现货/MOQ/交期红线实时联动，采纳建议数量不重置备注与交期', async ({
    browser,
  }) => {
    const context = await newRoleContext(browser, USERS.salesSz);
    const page = await context.newPage();
    const errors = collectErrors(page);

    await page.goto('/sales/create?productId=seed-prod-basic&variantId=seed-var-basic-m&qty=9');
    // PreorderRulePrecheckSummary 为单根组件，父组件传入的 data-testid 会覆盖子根 preorder-rule-precheck
    const precheck = page.getByTestId('single-preorder-precheck');
    await expect(precheck).toBeVisible({ timeout: 20000 });
    const line = page.getByTestId('precheck-line-single');
    await expect(line).toBeVisible({ timeout: 15000 });

    // 跨店现货：仅共享门店北京朝阳店 8 件；MOQ 建议 24 件
    await expect(line).toContainText('北京朝阳店');
    await expect(line).toContainText('8 件');
    await expect(line).toContainText('建议数量 24');
    await expect(page.getByTestId('precheck-adopt-single')).toBeVisible();

    // 填写备注与交期（交期剩余 2 天 → 红线）
    const remarkBox = page.locator('textarea').first();
    await remarkBox.fill('E2E 采纳不丢失备注');
    const deadlineInput = page.locator('input[type="date"]').first();
    const d2 = cnDateOffset(2);
    await deadlineInput.fill(d2);
    await expect(line).toContainText('剩余 2 天', { timeout: 15000 });

    // 采纳建议数量 → 数量变 24，备注与交期必须保留（防 OrderForm prefill 重置）
    await page.getByTestId('precheck-adopt-single').click();
    const qtyInput = page.locator('input[type="number"]').first();
    await expect(qtyInput).toHaveValue('24', { timeout: 5000 });
    await expect(remarkBox).toHaveValue('E2E 采纳不丢失备注');
    await expect(deadlineInput).toHaveValue(d2);

    // 数量合规后采纳按钮消失，预检行不再提示「建议数量」
    await expect(page.getByTestId('precheck-adopt-single')).toHaveCount(0, { timeout: 15000 });
    await expect(line).not.toContainText('建议数量');

    expect(errors).toEqual([]);
    await saveAuthCookies(context, USERS.salesSz).catch(() => {});
    await context.close();
  });

  test('销售端 Bag 预检：多行商品行名可辨认、跨店现货与 MOQ 预警、采纳后数量同步更新', async ({
    browser,
  }) => {
    const context = await newRoleContext(browser, USERS.salesSz);
    const page = await context.newPage();
    const errors = collectErrors(page);

    await page.goto('/sales');
    await page.evaluate(
      ({ scope, items }) => {
        localStorage.setItem(`kk_sales_preorder_bag_v1:${scope}`, JSON.stringify(items));
      },
      {
        scope: USERS.salesSz.salespersonId,
        items: [
          {
            key: `${IDS.prodBasic}:${IDS.varBasicM}`,
            productId: IDS.prodBasic,
            variantId: IDS.varBasicM,
            productName: '黑色双面羊毛大衣',
            brand: 'MaisonTest',
            series: 'Winter24',
            category: '羊毛大衣',
            sku: 'MT-COAT-M',
            specLabel: '颜色: 黑 / 尺码: M',
            color: '黑',
            size: 'M',
            material: '',
            unitPrice: 1399,
            currency: 'CNY',
            availableStock: 10,
            replenishmentQuantity: 0,
            preorderQty: 9,
            remark: '',
            stockSyncedAt: Date.now(),
            unavailable: false,
          },
          {
            key: `${IDS.prodBasic}:${IDS.varBasicS}`,
            productId: IDS.prodBasic,
            variantId: IDS.varBasicS,
            productName: '黑色双面羊毛大衣',
            brand: 'MaisonTest',
            series: 'Winter24',
            category: '羊毛大衣',
            sku: 'MT-COAT-S',
            specLabel: '颜色: 黑 / 尺码: S',
            color: '黑',
            size: 'S',
            material: '',
            unitPrice: 1299,
            currency: 'CNY',
            availableStock: 10,
            replenishmentQuantity: 0,
            preorderQty: 1,
            remark: '',
            stockSyncedAt: Date.now(),
            unavailable: false,
          },
        ],
      }
    );

    await page.goto('/sales/create?source=bag');
    await expect(page.getByTestId('bag-preorder-form')).toBeVisible({ timeout: 20000 });
    const precheck = page.getByTestId('bag-preorder-precheck');
    await expect(precheck).toBeVisible({ timeout: 20000 });

    const lineM = page.locator(`[data-testid="precheck-line-${IDS.prodBasic}:${IDS.varBasicM}"]`);
    const lineS = page.locator(`[data-testid="precheck-line-${IDS.prodBasic}:${IDS.varBasicS}"]`);
    await expect(lineM).toBeVisible({ timeout: 15000 });
    await expect(lineS).toBeVisible();
    // 行名称可辨认（不再是「未命名商品」，SKU 不与名称重复堆叠）
    await expect(
      page.locator(`[data-testid="precheck-line-name-${IDS.prodBasic}:${IDS.varBasicM}"]`)
    ).toContainText('黑色双面羊毛大衣');
    await expect(
      page.locator(`[data-testid="precheck-line-name-${IDS.prodBasic}:${IDS.varBasicM}"]`)
    ).not.toContainText('未命名');
    await expect(lineM).toContainText('北京朝阳店');
    await expect(lineM).toContainText('建议数量 24');
    await expect(lineS).toContainText('建议数量 12');

    // 填写整单交期（剩余 3 天：7 天前置期下为红线）
    const d3 = cnDateOffset(3);
    await page.locator('input[type="date"]').first().fill(d3);
    await expect(lineM).toContainText('剩余 3 天', { timeout: 15000 });

    // 采纳 M 行建议数量 → 对应 Bag 项数量变为 24（第 1 个数量输入对应 M）
    const adoptM = page.locator(`[data-testid="precheck-adopt-${IDS.prodBasic}:${IDS.varBasicM}"]`);
    await expect(adoptM).toBeVisible();
    await adoptM.click();
    // Bag 数量控件为 SalesQuantityStepper：数值展示在 aria-label="<label>: <value>" 的按钮上
    const firstStepper = page.locator('[data-testid="qty-stepper-value"]').first();
    await expect(firstStepper).toHaveAttribute('aria-label', /: 24$/, { timeout: 6000 });
    await expect(
      page.locator(`[data-testid="precheck-adopt-${IDS.prodBasic}:${IDS.varBasicM}"]`)
    ).toHaveCount(0, { timeout: 15000 });

    expect(errors).toEqual([]);
    await saveAuthCookies(context, USERS.salesSz).catch(() => {});
    await context.close();
  });
});

test.describe('真实浏览器 E2E：管理端订单详情预审与采购单页队列', () => {
  test('管理端订单详情：阶段一复核 + 阶段二候选（规格切换线索联动/同图线索/确认关联）+ 封顶提示 + 店长权限隔离', async ({
    browser,
  }) => {
    // ── admin 视角：完整阶段一 + 阶段二，切换规格并确认关联 ──
    const adminCtx = await newRoleContext(browser, USERS.admin);
    const adminPage = await adminCtx.newPage();
    const adminErrors = collectErrors(adminPage);
    await adminPage.goto('/admin/orders');
    const vhRow = adminPage.locator('tr', { hasText: 'SEED-ORD-VH' }).first();
    await expect(vhRow).toBeVisible({ timeout: 20000 });
    await vhRow.getByRole('button', { name: /查看|View/ }).click();

    await expect(adminPage.getByTestId('order-preorder-triage-panel')).toBeVisible({
      timeout: 20000,
    });
    await expect(adminPage.getByTestId('preorder-rule-precheck')).toBeVisible();
    await expect(adminPage.getByTestId('visual-triage-section')).toBeVisible();
    const highItem = adminPage.getByTestId(`triage-item-${IDS.triageHigh}`);
    await expect(highItem).toBeVisible();
    const cand = adminPage.getByTestId(`triage-candidate-${IDS.triageHigh}-${IDS.prodCandA}`);
    await expect(cand).toBeVisible();
    // 默认规格 S：最近采购价 EUR 300、SKU CAND-A-S
    await expect(cand).toContainText('CAND-A-S');
    await expect(cand).toContainText('EUR 300');
    // 同图预订单线索
    await expect(adminPage.getByTestId(`triage-same-image-${IDS.triageHigh}`)).toContainText(
      'SEED-MERGE-BJ'
    );

    // 切换规格下拉到 M：价格与 SKU 随规格切换（EUR 350 / CAND-A-M）
    const variantSelector = adminPage.locator(
      `[data-testid="triage-variant-select-${IDS.triageHigh}-${IDS.prodCandA}"] button[role="combobox"]`
    );
    await variantSelector.click();
    await adminPage.getByRole('option', { name: /CAND-A-M/ }).click();
    await expect(cand).toContainText('CAND-A-M', { timeout: 5000 });
    await expect(cand).toContainText('EUR 350');
    await expect(cand).not.toContainText('EUR 300');

    // 确认关联 → 卡片切换为已关联状态
    await adminPage.getByTestId(`triage-link-${IDS.triageHigh}-${IDS.prodCandA}`).click();
    await expect(adminPage.getByTestId(`triage-linked-${IDS.triageHigh}`)).toBeVisible({
      timeout: 15000,
    });

    // 关闭详情弹窗（Escape）
    await adminPage.keyboard.press('Escape');
    await expect(adminPage.getByTestId('order-preorder-triage-panel')).toHaveCount(0, {
      timeout: 10000,
    });

    // 打开封顶测试订单：显示「另有 5 行」未生成预审提示
    const cappedRow = adminPage.locator('tr', { hasText: 'SEED-ORD-VC' }).first();
    await expect(cappedRow).toBeVisible({ timeout: 10000 });
    await cappedRow.getByRole('button', { name: /查看|View/ }).click();
    await expect(adminPage.getByTestId(`triage-item-${IDS.triageCapped}`)).toBeVisible({
      timeout: 15000,
    });
    const cappedNotice = adminPage.getByTestId('triage-capped-notice');
    await expect(cappedNotice).toBeVisible();
    await expect(cappedNotice).toContainText('5');
    expect(adminErrors).toEqual([]);
    await saveAuthCookies(adminCtx, USERS.admin).catch(() => {});
    await adminCtx.close();

    // ── store_manager 视角：阶段一可见、阶段二不可见且无成本/供应商字样 ──
    const mgrCtx = await newRoleContext(browser, USERS.managerSz);
    const mgrPage = await mgrCtx.newPage();
    const mgrErrors = collectErrors(mgrPage);
    await mgrPage.goto('/admin/orders');
    const mgrRow = mgrPage.locator('tr', { hasText: 'SEED-ORD-VH' }).first();
    await expect(mgrRow).toBeVisible({ timeout: 20000 });
    await mgrRow.getByRole('button', { name: /查看|View/ }).click();
    await expect(mgrPage.getByTestId('preorder-rule-precheck')).toBeVisible({
      timeout: 20000,
    });
    await expect(mgrPage.getByTestId('visual-triage-section')).toHaveCount(0);
    const mgrBodyText = await mgrPage.locator('body').innerText();
    expect(mgrBodyText).not.toContain('最近采购价');
    expect(mgrBodyText).not.toContain('意大利工坊');
    expect(mgrBodyText).not.toContain('EUR 300');
    expect(mgrBodyText).not.toContain('EUR 350');
    expect(mgrErrors).toEqual([]);
    await saveAuthCookies(mgrCtx, USERS.managerSz).catch(() => {});
    await mgrCtx.close();
  });

  test('buyer 采购单页：队列默认折叠不发请求、展开/筛选/5s轮询/medium转寻源/错误码中文化 + 意见卡默认折叠/展开基线/静默降级', async ({
    browser,
  }) => {
    const context = await newRoleContext(browser, USERS.buyer);
    const page = await context.newPage();
    const errors = collectErrors(page);
    const apiRequests: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (url.includes('/api/')) apiRequests.push(url);
    });

    await page.goto('/admin/purchase-orders');
    await expect(page.getByTestId('po-preorder-triage-queue-card')).toBeVisible({
      timeout: 20000,
    });
    // 等待采购单列表加载出种子采购单
    await expect(
      page.getByTestId('purchase-order-po-chip').filter({ hasText: 'SEED-PO-004' }).first()
    ).toBeVisible({ timeout: 20000 });

    const countUrl = (part: string) => apiRequests.filter((u) => u.includes(part)).length;
    // 初始队列折叠：未渲染队列面板、未请求队列接口
    await expect(page.getByTestId('order-preorder-triage-panel')).toHaveCount(0);
    expect(countUrl('/api/manage/preorder-triage')).toBe(0);
    await expect(page.getByTestId('po-preorder-triage-toggle')).toHaveAttribute(
      'aria-expanded',
      'false'
    );

    // 展开队列 → 发出请求并展示 10 条种子记录
    await page.getByTestId('po-preorder-triage-toggle').click();
    await expect(page.getByTestId('order-preorder-triage-panel')).toBeVisible({
      timeout: 20000,
    });
    await expect(page.getByTestId(`triage-item-${IDS.triageHigh}`)).toBeVisible({
      timeout: 15000,
    });
    await expect(page.getByTestId('triage-queue-total')).toContainText('共 10 条');
    expect(countUrl('/api/manage/preorder-triage')).toBeGreaterThanOrEqual(1);
    // 错误码中文化：低置信降级原因展示中文说明而非裸英文码
    const errReason = page.getByTestId(`triage-error-reason-${IDS.triageRerun}`);
    await expect(errReason).toBeVisible();
    await expect(errReason).not.toContainText('VISUAL_PROVIDER_UPSTREAM_ERROR');
    await expect(errReason).toContainText(/上游|异常/);

    // 状态筛选：ready → 仅待确认；pending → 仅检索中
    const openFilterAndPick = async (label: RegExp) => {
      await page
        .locator('[data-testid="triage-queue-status-filter"] button[role="combobox"]')
        .click();
      await page.getByRole('option', { name: label }).click();
    };
    await openFilterAndPick(/待确认/);
    await expect(page.getByTestId(`triage-item-${IDS.triageAltVariant}`)).toBeVisible({
      timeout: 15000,
    });
    await expect(page.getByTestId(`triage-item-${IDS.triagePending}`)).toHaveCount(0);

    await openFilterAndPick(/检索中/);
    await expect(page.getByTestId(`triage-item-${IDS.triagePending}`)).toBeVisible({
      timeout: 15000,
    });
    await expect(page.getByTestId(`triage-item-${IDS.triageCapped}`)).toBeVisible();
    await expect(page.getByTestId(`triage-item-${IDS.triageAltVariant}`)).toHaveCount(0);

    // pending 存在时 5 秒静默自动轮询
    const beforePoll = countUrl('/api/manage/preorder-triage');
    await page.waitForTimeout(6200);
    expect(countUrl('/api/manage/preorder-triage')).toBeGreaterThan(beforePoll);

    // 切回全部状态，对 medium 档执行「确认转新供应商寻源」
    await openFilterAndPick(/全部状态/);
    await expect(page.getByTestId(`triage-item-${IDS.triageSourcing}`)).toBeVisible({
      timeout: 15000,
    });
    await page.getByTestId(`triage-sourcing-${IDS.triageSourcing}`).click();
    await expect(page.getByTestId(`triage-sourcing-confirmed-${IDS.triageSourcing}`)).toBeVisible({
      timeout: 15000,
    });

    // 打开种子采购单 SEED-PO-004 详情抽屉：意见卡默认折叠且不请求意见卡接口
    const adviceBeforeOpen = countUrl('/api/manage/procurement-advice');
    await page
      .getByTestId('purchase-order-po-chip')
      .filter({ hasText: 'SEED-PO-004' })
      .first()
      .click();
    await expect(page.getByTestId('purchase-order-detail-shell')).toBeVisible({
      timeout: 20000,
    });
    const adviceCard = page.getByTestId('procurement-advice-card');
    await expect(adviceCard).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId('procurement-advice-body')).toHaveCount(0);
    expect(countUrl('/api/manage/procurement-advice')).toBe(adviceBeforeOpen);

    // 展开意见卡 → 请求意见卡接口，展示确定性基线与静默降级状态
    await page.getByTestId('procurement-advice-toggle').click();
    await expect(page.getByTestId('procurement-advice-body')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('procurement-advice-baseline')).toBeVisible({
      timeout: 25000,
    });
    expect(countUrl('/api/manage/procurement-advice')).toBeGreaterThan(adviceBeforeOpen);
    await expect(page.getByTestId('procurement-advice-baseline-qty')).not.toBeEmpty();
    await expect(page.getByTestId('procurement-advice-safety-stock')).not.toBeEmpty();
    await expect(page.getByTestId('procurement-advice-coverage')).not.toBeEmpty();
    await expect(page.getByTestId('procurement-advice-shortage')).not.toBeEmpty();
    // 采购单含 2 个明细 → 显示规格选择器
    await expect(page.getByTestId('procurement-advice-item-selector')).toBeVisible();

    // 情报静默降级：中文提示「暂不可用/已静默降级」，不出现报错红条
    const intelStatus = page.getByTestId('procurement-advice-intel-status');
    await expect(intelStatus).toBeVisible({ timeout: 25000 });
    await expect(intelStatus).toContainText(/暂不可用|降级/);
    await expect(page.getByTestId('procurement-advice-error')).toHaveCount(0);

    // 展开算账明细：本地化算账说明 5 条齐全且无 undefined
    await page.getByTestId('procurement-advice-breakdown-toggle').click();
    await expect(page.getByTestId('procurement-advice-breakdown')).toBeVisible();
    const notes = page.locator('[data-testid="procurement-advice-formula-notes"] li');
    await expect(notes.first()).toBeVisible();
    expect(await notes.count()).toBe(5);
    const noteTexts = await notes.allTextContents();
    for (const line of noteTexts) {
      expect(line.trim().length).toBeGreaterThan(4);
      expect(line).not.toContain('undefined');
      expect(line).not.toContain('NaN');
    }

    expect(errors).toEqual([]);
    await saveAuthCookies(context, USERS.buyer).catch(() => {});
    await context.close();
  });

  test('采购意见卡：mock 海外 ok 情报展示原文溯源 <a> 安全属性与点击行为；英文界面本地化不混入中文说明', async ({
    browser,
  }) => {
    const context = await newRoleContext(browser, USERS.buyer);
    const page = await context.newPage();
    const errors = collectErrors(page);

    const SOURCE_URL = 'https://example.org/maison/new-collection';
    await page.route(
      (url) => url.pathname === '/api/manage/procurement-advice',
      async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        if (json?.data?.intel) {
          json.data.intel = {
            ...json.data.intel,
            intelStatus: 'ok',
            reasonCode: null,
            items: [
              {
                title: 'E2E 海外新品到货',
                summary: '法国买手店上新双面羊毛大衣',
                signalType: 'new_arrival',
                priceText: '€890',
                discountText: null,
                originalQuote: 'Nouvelle collection manteau',
                sourceUrl: SOURCE_URL,
                sourceName: 'Maison Test 官方页',
                language: 'fr',
              },
            ],
            provenanceDroppedCount: 0,
            sourceUrls: [SOURCE_URL],
            sourcesChecked: 1,
            sourcesSucceeded: 1,
            sourcesFailed: 0,
            cacheHit: false,
          };
        }
        await route.fulfill({ response, json });
      }
    );

    await page.goto('/admin/purchase-orders');
    await expect(
      page.getByTestId('purchase-order-po-chip').filter({ hasText: 'SEED-PO-004' }).first()
    ).toBeVisible({ timeout: 20000 });
    await page
      .getByTestId('purchase-order-po-chip')
      .filter({ hasText: 'SEED-PO-004' })
      .first()
      .click();
    await expect(page.getByTestId('procurement-advice-card')).toBeVisible({ timeout: 20000 });
    await page.getByTestId('procurement-advice-toggle').click();
    const intelItem = page.getByTestId('procurement-advice-intel-item');
    await expect(intelItem.first()).toBeVisible({ timeout: 20000 });
    await expect(intelItem.first()).toContainText('E2E 海外新品到货');
    await expect(intelItem.first()).toContainText('€890');

    // 溯源链接为原生 <a>，带 noopener noreferrer 与 target=_blank
    const link = page.getByTestId('procurement-advice-source-link').first();
    await expect(link).toBeVisible();
    expect(await link.evaluate((el) => el.tagName)).toBe('A');
    await expect(link).toHaveAttribute('href', SOURCE_URL);
    await expect(link).toHaveAttribute('target', '_blank');
    const rel = (await link.getAttribute('rel')) || '';
    expect(rel).toContain('noopener');
    expect(rel).toContain('noreferrer');

    // 点击走受控 openInNewTab（不整页跳转，URL 正确传入 window.open）
    await page.evaluate(() => {
      window.__openedUrls = [];
      window.open = (...args) => {
        window.__openedUrls.push(args[0]);
        return null;
      };
    });
    await link.click();
    await expect
      .poll(async () => page.evaluate(() => window.__openedUrls?.[0] || null))
      .toBe(SOURCE_URL);
    expect(page.url()).toContain('/admin/purchase-orders');

    // 切换英文：算账说明与季节标签必须本地化为英文（不直接渲染后端中文 formulaNotes/label）
    await page.evaluate(() => localStorage.setItem('app-locale', 'en-US'));
    await page.reload();
    await expect(
      page.getByTestId('purchase-order-po-chip').filter({ hasText: 'SEED-PO-004' }).first()
    ).toBeVisible({ timeout: 20000 });
    await page
      .getByTestId('purchase-order-po-chip')
      .filter({ hasText: 'SEED-PO-004' })
      .first()
      .click();
    await expect(page.getByTestId('procurement-advice-card')).toBeVisible({ timeout: 20000 });
    await page.getByTestId('procurement-advice-toggle').click();
    await expect(page.getByTestId('procurement-advice-baseline')).toBeVisible({
      timeout: 25000,
    });
    await page.getByTestId('procurement-advice-breakdown-toggle').click();
    const enNotes = page.locator('[data-testid="procurement-advice-formula-notes"] li');
    await expect(enNotes.first()).toBeVisible();
    // 异步词典加载完成后重新渲染：轮询等待算账说明切换为英文（无中文字符）
    await expect
      .poll(async () => (await enNotes.allTextContents()).join('\n'), { timeout: 15000 })
      .not.toMatch(/[\u4e00-\u9fa5]/);
    const enTexts = await enNotes.allTextContents();
    expect(enTexts.length).toBe(5);
    for (const line of enTexts) {
      expect(line).not.toMatch(/[\u4e00-\u9fa5]/);
      expect(line).toMatch(/[A-Za-z]{4,}/);
    }
    const baselineText = await page.getByTestId('procurement-advice-baseline').innerText();
    expect(baselineText).toContain('Warm winter');
    expect(baselineText).not.toContain('保暖冬季品类');
    // 情报条目在英文模式下也正常渲染 mock 数据
    await expect(page.getByTestId('procurement-advice-intel-item').first()).toBeVisible({
      timeout: 20000,
    });

    expect(errors).toEqual([]);
    await saveAuthCookies(context, USERS.buyer).catch(() => {});
    await context.close();
  });
});
