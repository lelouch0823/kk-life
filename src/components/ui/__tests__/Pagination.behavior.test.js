import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import Pagination from '../Pagination.vue';

/**
 * 提取渲染后的页码结构（数字与省略号），用于断言滑动窗口行为。
 */
const renderedPages = (wrapper) => {
  return wrapper
    .findAll('button, span')
    .map((node) => {
      const text = node.text().trim();
      if (text === '...') return '...';
      const ariaLabel = node.attributes('aria-label');
      if (ariaLabel) return null; // 上一页/下一页按钮
      const num = Number(text);
      return Number.isFinite(num) ? num : null;
    })
    .filter((v) => v !== null);
};

const numbersOf = (wrapper) => renderedPages(wrapper).filter((p) => p !== '...');

describe('Pagination Component', () => {
  it('renders all pages when total fits maxVisible', () => {
    const wrapper = mount(Pagination, { props: { currentPage: 2, totalPages: 5 } });
    expect(numbersOf(wrapper)).toEqual([1, 2, 3, 4, 5]);
  });

  it('renders nothing when there is only one page', () => {
    const wrapper = mount(Pagination, { props: { currentPage: 1, totalPages: 1 } });
    expect(wrapper.find('nav').exists()).toBe(false);
  });

  it('keeps page 1 and the current page visible on the first pages', () => {
    for (const current of [1, 2, 3]) {
      const wrapper = mount(Pagination, {
        props: { currentPage: current, totalPages: 10, maxVisible: 5 },
      });
      const pages = numbersOf(wrapper);
      expect(pages).toContain(1);
      expect(pages).toContain(current);
      expect(pages[0]).toBe(1);
      expect(pages[pages.length - 1]).toBe(10);
      // 页码数量受 maxVisible 约束（1 + 窗口 + 末页）
      expect(pages.length).toBeLessThanOrEqual(5);
    }
  });

  it('centers the current page in the middle range', () => {
    const wrapper = mount(Pagination, {
      props: { currentPage: 5, totalPages: 10, maxVisible: 5 },
    });
    const pages = renderedPages(wrapper);
    expect(pages).toEqual([1, '...', 4, 5, 6, '...', 10]);
  });

  it('keeps the last page and the current page visible near the end', () => {
    for (const current of [8, 9, 10]) {
      const wrapper = mount(Pagination, {
        props: { currentPage: current, totalPages: 10, maxVisible: 5 },
      });
      const pages = numbersOf(wrapper);
      expect(pages).toContain(10);
      expect(pages).toContain(current);
      expect(pages[0]).toBe(1);
      expect(pages.length).toBeLessThanOrEqual(5);
    }
  });

  it('marks the current page with aria-current', () => {
    const wrapper = mount(Pagination, {
      props: { currentPage: 5, totalPages: 10, maxVisible: 5 },
    });
    const currentButton = wrapper.findAll('button').find((b) => b.text().trim() === '5');
    expect(currentButton.attributes('aria-current')).toBe('page');
  });

  it('emits change and update events when navigating', async () => {
    const wrapper = mount(Pagination, {
      props: { currentPage: 5, totalPages: 10, maxVisible: 5 },
    });
    const next = wrapper.findAll('button').find((b) => b.attributes('aria-label')?.includes('2'));
    // 通过页码按钮点击验证
    const page6 = wrapper.findAll('button').find((b) => b.text().trim() === '6');
    await page6.trigger('click');
    expect(wrapper.emitted('update:currentPage')?.[0]).toEqual([6]);
    expect(wrapper.emitted('change')?.[0]).toEqual([6]);
  });
});
