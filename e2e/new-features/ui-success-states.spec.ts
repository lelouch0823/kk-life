import fs from 'node:fs';
import { test, expect, type Browser } from '@playwright/test';
import type { Page } from '@playwright/test';
import { IDS, USERS } from './fixtures.mjs';
import { BASE_URL, authStatePath, d1All, runSeed } from './api-helpers';

/**
 * 新功能「成功态」真实浏览器 E2E：
 * 1) 采购单页视觉预审队列（buyer 视角）：候选卡图片/线索/多变体切换/medium 多候选/队列内确认关联 → 已关联态 + DB 校验
 * 2) 队列 pending 项「手动重跑」→ Outbox 消费降级为 ready low + 本地化原因
 * 3) 采购意见卡：首次 500 错误态 → 重试恢复 → ok 情报（缓存徽标/溯源丢弃提示/降价标签/双条目）→ 刷新触发 refresh=1
 */

test.describe.configure({ timeout: 120_000 });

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

async function openBuyerQueue(browser: Browser) {
  const context = await newRoleContext(browser, USERS.buyer);
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto('/admin/purchase-orders');
  await expect(page.getByTestId('po-preorder-triage-queue-card')).toBeVisible({ timeout: 20000 });
  await page.getByTestId('po-preorder-triage-toggle').click();
  await expect(page.getByTestId('order-preorder-triage-panel')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId(`triage-item-${IDS.triageAltVariant}`)).toBeVisible({
    timeout: 15000,
  });
  return { context, page, errors };
}

test.describe('真实浏览器成功态：队列候选成功态与手动重跑', () => {
  test('队列成功态：候选图片与线索完整渲染、规格切换联动、medium 三候选布局、队列内确认关联落库', async ({
    browser,
  }) => {
    const { context, page, errors } = await openBuyerQueue(browser);
    const itemId = IDS.triageAltVariant;
    const item = page.getByTestId(`triage-item-${itemId}`);

    // 队列行元信息：订单号 + 门店 + 商品名 + 数量 + 状态
    await expect(page.getByTestId(`triage-order-ref-${itemId}`)).toContainText('SEED-ORD-VALT');
    await expect(page.getByTestId(`triage-order-ref-${itemId}`)).toContainText('深圳万象城店');
    await expect(item).toContainText('客户实拍待选规格大衣');
    await expect(item).toContainText('数量 3');
    await expect(page.getByTestId(`triage-status-${itemId}`)).toContainText('待确认');

    const candidate = page.getByTestId(`triage-candidate-${itemId}-${IDS.prodCandA}`);
    await expect(candidate).toBeVisible();
    // 高置信横幅与 Top 相似度
    await expect(page.getByTestId(`triage-banner-${itemId}`)).toContainText('高置信匹配历史款');
    await expect(page.getByTestId(`triage-banner-${itemId}`)).toContainText('90.0%');

    // 候选图片真实加载成功（R2 本地对象 206/200，naturalWidth > 0）
    const img = candidate.locator('img').first();
    await expect(img).toBeVisible({ timeout: 10000 });
    await expect
      .poll(
        async () => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
        {
          timeout: 10000,
        }
      )
      .toBe(true);
    expect(await img.getAttribute('alt')).toBe('历史款双排扣羊毛大衣');

    // 默认 S 规格：SKU/相似度/采购价/供应商/库存/合单线索
    await expect(candidate).toContainText('CAND-A-S');
    await expect(candidate).toContainText('相似度 92.0%');
    await expect(candidate).toContainText('最近采购价 EUR 300');
    await expect(candidate).toContainText('历史最低 EUR 260');
    await expect(candidate).toContainText('意大利工坊');
    await expect(candidate).toContainText('IT-ATELIER-01');
    await expect(candidate).toContainText('全局可用 35 · 他店共享现货 9');
    await expect(candidate).toContainText('当前规格现货 35');
    await expect(candidate).toContainText('2 笔待采订单 · 共 10 件待采');
    await expect(candidate).toContainText('SEED-MERGE-BJ');
    await expect(candidate).toContainText('SEED-MERGE-SZ');

    // medium 档三候选网格同时渲染 A/B/C
    const mediumItem = page.getByTestId(`triage-item-${IDS.triageSourcing}`);
    await expect(mediumItem).toBeVisible();
    await expect(
      page.getByTestId(`triage-candidate-${IDS.triageSourcing}-${IDS.prodCandA}`)
    ).toBeVisible();
    await expect(
      page.getByTestId(`triage-candidate-${IDS.triageSourcing}-${IDS.prodCandB}`)
    ).toBeVisible();
    const candC = page.getByTestId(`triage-candidate-${IDS.triageSourcing}-${IDS.prodCandC}`);
    await expect(candC).toBeVisible();
    await expect(candC).toContainText('历史款短款毛呢外套');
    await expect(candC).toContainText('CAND-C-S');
    await expect(candC).toContainText('最近采购价 EUR 230');
    await expect(candC).toContainText('巴黎代理');
    // 非首个候选按钮文案为「确认关联此款」
    await expect(
      page.getByTestId(`triage-link-${IDS.triageSourcing}-${IDS.prodCandC}`)
    ).toContainText('确认关联此款');

    // 切换 alt-variant 候选规格到 M：卡片内线索与价格全部随规格联动
    await page
      .locator(
        `[data-testid="triage-variant-select-${itemId}-${IDS.prodCandA}"] button[role="combobox"]`
      )
      .click();
    await page.getByRole('option', { name: /CAND-A-M/ }).click();
    await expect(candidate).toContainText('CAND-A-M', { timeout: 5000 });
    await expect(candidate).toContainText('EUR 350');
    await expect(candidate).not.toContainText('EUR 300');
    await expect(candidate).toContainText('历史最低 EUR 320');
    await expect(candidate).toContainText('IT-ATELIER-02');
    await expect(candidate).toContainText('全局可用 16 · 他店共享现货 4');
    await expect(candidate).toContainText('当前规格现货 16');
    await expect(candidate).toContainText('1 笔待采订单 · 共 3 件待采');
    await expect(candidate).toContainText('SEED-MERGE-BJ');
    await expect(candidate).not.toContainText('SEED-MERGE-SZ');

    // 队列内填备注并确认关联
    const note = `队列确认M-${Date.now()}`;
    await page.getByTestId(`triage-note-${itemId}`).fill(note);
    await page.getByTestId(`triage-link-${itemId}-${IDS.prodCandA}`).click();

    const linked = page.getByTestId(`triage-linked-${itemId}`);
    await expect(linked).toBeVisible({ timeout: 15000 });
    await expect(linked).toContainText('已关联历史款');
    await expect(linked).toContainText('绑定变体：seed-var-cand-a-m');
    await expect(linked).toContainText(`处理人：${USERS.buyer.name}`);
    await expect(linked).toContainText(note);
    await expect(page.getByTestId(`triage-status-${itemId}`)).toContainText('已关联');

    // DB 落库校验：预审行、订单行、订单头表（单行订单同步绑定）
    const [triageRow] = d1All<any>(
      `SELECT status, resolved_product_id, resolved_variant_id, reviewed_by, review_note
       FROM preorder_visual_triage_results WHERE id='${itemId}'`
    );
    expect(triageRow).toMatchObject({
      status: 'linked',
      resolved_product_id: IDS.prodCandA,
      resolved_variant_id: IDS.varCandAM,
      reviewed_by: USERS.buyer.name,
      review_note: note,
    });
    const [line] = d1All<any>(
      `SELECT product_id, variant_id, unit_price, snapshot_sku FROM order_lines WHERE id='seed-line-vision-alt'`
    );
    expect(line).toMatchObject({
      product_id: IDS.prodCandA,
      variant_id: IDS.varCandAM,
    });
    expect(Number(line.unit_price)).toBe(999);
    expect(line.snapshot_sku).toBe('CAND-A-M');
    const [header] = d1All<any>(
      `SELECT product_id, variant_id FROM orders WHERE id='seed-order-vision-alt'`
    );
    expect(header).toMatchObject({ product_id: IDS.prodCandA, variant_id: IDS.varCandAM });

    expect(errors).toEqual([]);
    await saveAuthCookies(context, USERS.buyer).catch(() => {});
    await context.close();
  });

  test('队列 pending 手动重跑：Outbox 消费后转 ready low，错误原因本地化且 run_seq 递增', async ({
    browser,
  }) => {
    const { context, page, errors } = await openBuyerQueue(browser);
    const itemId = IDS.triagePending;
    const item = page.getByTestId(`triage-item-${itemId}`);
    await expect(item).toBeVisible();
    await expect(item).toContainText('系统正在异步检索相似历史款');
    await expect(page.getByTestId(`triage-status-${itemId}`)).toContainText('检索中');

    const note = `队列手动重跑-${Date.now()}`;
    await page.getByTestId(`triage-note-${itemId}`).fill(note);
    await page.getByTestId(`triage-rerun-${itemId}`).click();

    // 重跑先回到 pending，再由 Outbox 消费降级为 ready（面板 5s 轮询刷新）
    const banner = page.getByTestId(`triage-banner-${itemId}`);
    await expect(banner).toBeVisible({ timeout: 30000 });
    await expect(banner).toContainText('低置信匹配，建议转新供应商寻源', { timeout: 15000 });
    await expect(page.getByTestId(`triage-status-${itemId}`)).toContainText('待确认');

    const reason = page.getByTestId(`triage-error-reason-${itemId}`);
    await expect(reason).toBeVisible({ timeout: 15000 });
    const reasonText = await reason.innerText();
    expect(reasonText).toMatch(/视觉检索|检索/);
    expect(reasonText).not.toMatch(/VISUAL_[A-Z_]+/);
    // ready 低置信：可继续转寻源或再次重跑
    await expect(page.getByTestId(`triage-sourcing-${itemId}`)).toBeVisible();
    await expect(page.getByTestId(`triage-rerun-${itemId}`)).toBeVisible();

    // DB 校验：run_seq=2、状态 ready、降级原因码在服务端白名单内、备注与触发事件保留
    const [row] = d1All<any>(
      `SELECT status, run_seq, confidence_tier, recommended_action, error_message, review_note, trigger_event_id
       FROM preorder_visual_triage_results WHERE id='${itemId}'`
    );
    expect(row.status).toBe('ready');
    expect(Number(row.run_seq)).toBe(2);
    expect(row.confidence_tier).toBe('low');
    expect(row.recommended_action).toBe('new_sourcing');
    expect(row.review_note).toBe(note);
    expect(row.trigger_event_id).toBeTruthy();
    expect(
      [
        'VISUAL_SEARCH_DISABLED',
        'VISUAL_SEARCH_UNAVAILABLE',
        'VISUAL_PROVIDER_NOT_CONFIGURED',
        'R2_OBJECT_MISSING',
        'R2_NOT_CONFIGURED',
      ].includes(row.error_message)
    ).toBe(true);

    expect(errors).toEqual([]);
    await saveAuthCookies(context, USERS.buyer).catch(() => {});
    await context.close();
  });

  test('采购意见卡：500 错误态重试恢复、ok 情报缓存徽标/丢弃提示/多信号标签、刷新按钮带 refresh=1', async ({
    browser,
  }) => {
    const context = await newRoleContext(browser, USERS.buyer);
    const page = await context.newPage();
    const errors = collectErrors(page);

    const sourceA = 'https://example.org/maison/price-drop';
    const sourceB = 'https://example.org/maison/new-arrival';
    const calls: Array<{ refresh: boolean }> = [];
    let completed = 0;
    let failNext = true;

    await page.route(
      (url) => url.pathname === '/api/manage/procurement-advice',
      async (route) => {
        const url = new URL(route.request().url());
        const refresh = url.searchParams.get('refresh') === '1';
        calls.push({ refresh });
        if (failNext) {
          failNext = false;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({
              success: false,
              error: '模拟海外情报网关异常',
              code: 'UPSTREAM_ERROR',
            }),
          });
          completed += 1;
          return;
        }
        const response = await route.fetch();
        const json = await response.json();
        if (json?.data?.intel) {
          json.data.intel = {
            ...json.data.intel,
            intelStatus: 'ok',
            reasonCode: null,
            cacheHit: true,
            provenanceDroppedCount: 2,
            sourcesChecked: 3,
            sourcesSucceeded: 2,
            sourcesFailed: 1,
            sourceUrls: [sourceA, sourceB],
            items: [
              {
                title: 'E2E 海外限时降价',
                summary: '巴黎买手店季末折扣，羊毛大衣直降',
                signalType: 'promotion',
                priceText: '€790',
                discountText: '-15%',
                originalQuote: 'Vente privée manteau -15%',
                sourceUrl: sourceA,
                sourceName: 'Maison Test 折扣页',
                language: 'fr',
              },
              {
                title: 'E2E 海外新品到货',
                summary: '新款系带羊绒大衣上架',
                signalType: 'new_arrival',
                priceText: '€920',
                discountText: null,
                originalQuote: 'Nouvelle collection ceinture',
                sourceUrl: sourceB,
                sourceName: 'Maison Test 新品页',
                language: 'en',
              },
            ],
          };
        }
        await route.fulfill({ response, json });
        completed += 1;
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

    // 首次请求 500 → 展示错误面板与重试按钮
    const errorPanel = page.getByTestId('procurement-advice-error');
    await expect(errorPanel).toBeVisible({ timeout: 15000 });
    await expect(errorPanel).toContainText('模拟海外情报网关异常');
    await expect(page.getByTestId('procurement-advice-retry')).toBeVisible();
    expect(calls).toHaveLength(1);
    expect(calls[0].refresh).toBe(false);

    // 点击重试 → 成功恢复，展示基线 + ok 情报
    await page.getByTestId('procurement-advice-retry').click();
    await expect(page.getByTestId('procurement-advice-baseline')).toBeVisible({ timeout: 25000 });
    expect(calls).toHaveLength(2);
    expect(calls[1].refresh).toBe(false);
    await expect(page.getByTestId('procurement-advice-error')).toHaveCount(0);

    // 缓存徽标与溯源丢弃提示
    await expect(page.getByTestId('procurement-advice-cache-badge')).toBeVisible();
    const dropped = page.getByTestId('procurement-advice-dropped-notice');
    await expect(dropped).toBeVisible();
    await expect(dropped).toContainText('2');
    await expect(page.getByTestId('procurement-advice-intel-status')).toHaveAttribute(
      'data-status',
      'ok'
    );

    // 两条情报：信号标签本地化（不出现原始枚举）、折扣文本、原文引用、语言徽标
    const items = page.getByTestId('procurement-advice-intel-item');
    await expect(items).toHaveCount(2);
    const firstText = await items.nth(0).innerText();
    const secondText = await items.nth(1).innerText();
    expect(firstText).toContain('E2E 海外限时降价');
    expect(firstText).toContain('€790');
    expect(firstText).toContain('-15%');
    expect(firstText).toContain('Vente privée manteau -15%');
    expect(firstText).toContain('FR');
    // 直接断言本地化信号徽标文案（promotion→折扣促销、new_arrival→主推上新），不靠标题词误匹配
    expect(firstText).toContain('折扣促销');
    expect(firstText).not.toContain('price_drop');
    expect(firstText).not.toContain('其他');
    expect(secondText).toContain('E2E 海外新品到货');
    expect(secondText).toContain('EN');
    expect(secondText).toContain('主推上新');
    expect(secondText).not.toContain('new_arrival');
    expect(secondText).not.toContain('其他');
    expect(secondText).toContain('Nouvelle collection ceinture');
    // 两条溯源链接均为安全 <a>
    const links = page.getByTestId('procurement-advice-source-link');
    await expect(links).toHaveCount(2);
    expect(await links.nth(0).getAttribute('href')).toBe(sourceA);
    expect(await links.nth(1).getAttribute('href')).toBe(sourceB);
    for (let i = 0; i < 2; i += 1) {
      const rel = (await links.nth(i).getAttribute('rel')) || '';
      expect(rel).toContain('noopener');
      expect(rel).toContain('noreferrer');
      expect(await links.nth(i).getAttribute('target')).toBe('_blank');
    }
    const stats = page.getByTestId('procurement-advice-source-stats');
    await expect(stats).toContainText('2');

    // 点击刷新按钮：请求携带 refresh=1，刷新后保持成功态且不闪回错误
    const beforeRefresh = calls.length;
    const completedBefore = completed;
    await page.getByTestId('procurement-advice-refresh').click();
    await expect.poll(() => calls.length, { timeout: 15000 }).toBeGreaterThan(beforeRefresh);
    expect(calls.slice(beforeRefresh).some((c) => c.refresh)).toBe(true);
    // 等待刷新请求真正完成并回填，再断言成功态保持（避免请求在途即关闭上下文）
    await expect.poll(() => completed, { timeout: 15000 }).toBeGreaterThan(completedBefore);
    await expect(page.getByTestId('procurement-advice-baseline')).toBeVisible();
    await expect(page.getByTestId('procurement-advice-intel-item')).toHaveCount(2);
    await expect(page.getByTestId('procurement-advice-error')).toHaveCount(0);
    await expect(page.getByTestId('procurement-advice-inline-error')).toHaveCount(0);

    expect(errors).toEqual([]);
    await saveAuthCookies(context, USERS.buyer).catch(() => {});
    await context.close();
  });
});
