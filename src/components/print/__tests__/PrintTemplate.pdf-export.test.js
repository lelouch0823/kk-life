import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import PrintTemplate from '@/components/print/PrintTemplate.vue';
import {
  usePrintTemplate,
  resetPrintTemplateState,
  sanitizePrintLogoUrl,
  sanitizePrintAccentColor,
} from '@/composables/usePrintTemplate';
import { preparePdfExportClone, usePdfExport } from '@/composables/usePdfExport';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetch: mocks.authFetch }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => fallback || '' }),
}));

describe('PrintTemplate, usePrintTemplate and usePdfExport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPrintTemplateState();
  });

  it('sanitizes logo URLs and accent colors safely', () => {
    expect(sanitizePrintLogoUrl('javascript:alert(1)')).toBe('');
    expect(sanitizePrintLogoUrl('data:text/html;base64,abc')).toBe('');
    expect(sanitizePrintLogoUrl('/file/logo.png')).toBe('/file/logo.png');
    expect(sanitizePrintLogoUrl('https://cdn.example.com/logo.png')).toBe(
      'https://cdn.example.com/logo.png'
    );
    expect(sanitizePrintAccentColor('#c2410c')).toBe('#c2410c');
    expect(sanitizePrintAccentColor('red; background: url(x)')).toBe('#111827');
  });

  it('shares inflight loadSettings promise across concurrent callers instead of returning stale defaults', async () => {
    let resolveResponse;
    mocks.authFetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveResponse = resolve;
        })
    );

    const { loadSettings } = usePrintTemplate();
    const p1 = loadSettings();
    const p2 = loadSettings();

    expect(mocks.authFetch).toHaveBeenCalledTimes(1);

    resolveResponse({
      json: async () => ({
        success: true,
        data: {
          printTemplate: {
            PRINT_COMPANY_NAME: 'Acme Trading',
            PRINT_COMPANY_LOGO: '/file/acme.png',
            PRINT_TEMPLATE_ACCENT_COLOR: '#2563eb',
          },
        },
      }),
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.PRINT_COMPANY_NAME).toBe('Acme Trading');
    expect(r2.PRINT_COMPANY_NAME).toBe('Acme Trading');
    expect(r2.PRINT_COMPANY_LOGO).toBe('/file/acme.png');
  });

  it('activates .is-pdf-export light-mode layout on both wrapper and nested PrintTemplate clones', () => {
    const wrapper = mount(PrintTemplate, {
      props: {
        title: '出库单',
        overrideSettings: {
          companyLogo: 'javascript:alert(1)',
          companyName: 'kk-life',
        },
      },
      slots: {
        default: '<p>Body Content</p>',
      },
    });

    // 危险协议 Logo 被拦截不渲染
    expect(wrapper.find('img.print-logo').exists()).toBe(false);
    expect(wrapper.text()).toContain('kk-life');
    expect(wrapper.text()).not.toContain('B1OCK Index');

    const outer = document.createElement('div');
    outer.classList.add('hidden', 'dark');
    outer.appendChild(wrapper.element.cloneNode(true));

    const clone = preparePdfExportClone(outer);
    expect(clone.classList.contains('is-pdf-export')).toBe(true);
    expect(clone.classList.contains('hidden')).toBe(false);
    expect(clone.classList.contains('dark')).toBe(false);
    expect(clone.style.background).toMatch(/rgb\(255,\s*255,\s*255\)|#ffffff/i);
    expect(clone.querySelector('.print-template')?.classList.contains('is-pdf-export')).toBe(true);

    const { sanitizeFilename } = usePdfExport();
    expect(sanitizeFilename('!!!')).toBe('document');
    expect(sanitizeFilename('SO-2026/01')).toBe('SO-2026_01');
  });
});
