import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { HTTP_TIMEOUT } from '@/utils/http-core';
import BackupSettings from '../BackupSettings.vue';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  addToast: vi.fn(),
  isOwner: null,
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key, fallback) => fallback || key }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetch: mocks.authFetch, isOwner: mocks.isOwner }),
}));

describe('BackupSettings behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isOwner = ref(true);
    mocks.authFetch.mockResolvedValue({
      json: async () => ({
        success: true,
        data: [
          {
            name: 'backup-2026-04-18.zip',
            size: 4096,
            uploadedAt: '2026-04-18T12:00:00.000Z',
          },
        ],
      }),
    });
  });

  function createWrapper() {
    return mount(BackupSettings, {
      global: {
        stubs: {
          SettingsSection: {
            props: ['title', 'description'],
            template: `
              <section>
                <header>
                  <h2>{{ title }}</h2>
                  <p>{{ description }}</p>
                  <slot name="action" />
                </header>
                <slot />
              </section>
            `,
          },
          AppButton: {
            props: ['disabled', 'loading', 'variant', 'size'],
            emits: ['click'],
            template:
              '<button :disabled="disabled" @click="$emit(\'click\')"><slot name="icon-left" /><slot /></button>',
          },
          AppIcon: {
            props: ['name'],
            template: '<i :data-icon="name" />',
          },
          BackupRestoreDialog: {
            props: ['modelValue', 'backup', 'result', 'loading', 'canRestore'],
            emits: ['update:modelValue', 'validate', 'dry-run', 'restore'],
            template: `
              <div v-if="modelValue" data-testid="restore-dialog" :data-can-restore="String(canRestore)">
                <div data-testid="restore-dialog-backup">{{ backup?.name }}</div>
                <div data-testid="restore-dialog-mode">{{ result?.mode || 'none' }}</div>
                <button data-testid="dialog-validate" @click="$emit('validate')">Dialog Validate</button>
                <button data-testid="dialog-dry-run" @click="$emit('dry-run')">Dialog Dry Run</button>
                <button data-testid="dialog-restore" @click="$emit('restore')">Dialog Restore</button>
                <button data-testid="dialog-close" @click="$emit('update:modelValue', false)">Close</button>
              </div>
            `,
          },
          AppTable: {
            props: ['columns', 'data', 'loading', 'emptyText'],
            template: `
              <div>
                <div data-testid="column-keys">{{ columns.map((column) => column.key).join(',') }}</div>
                <div v-if="loading" data-testid="loading">loading</div>
                <div v-else-if="!data.length" data-testid="empty">{{ emptyText }}</div>
                <div v-for="row in data" :key="row.name" data-testid="backup-row">
                  <slot name="cell-name" :row="row" />
                  <slot name="cell-size" :row="row" />
                  <slot name="cell-date" :row="row" />
                  <slot name="cell-actions" :row="row" />
                </div>
              </div>
            `,
          },
        },
      },
    });
  }

  it('loads backup rows on mount', async () => {
    const wrapper = createWrapper();

    await flushPromises();

    expect(mocks.authFetch).toHaveBeenCalledWith(
      '/api/manage/backups',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(wrapper.get('[data-testid="column-keys"]').text()).toContain('name');
    expect(wrapper.text()).toContain('backup-2026-04-18.zip');
    expect(wrapper.text()).toContain('Download');
  });

  it('creates a backup and refreshes the list on success', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({ success: true, data: [] }),
      })
      .mockResolvedValueOnce({
        json: async () => ({ success: true }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: [{ name: 'fresh-backup.zip', size: 1024, uploadedAt: '2026-04-18T13:00:00.000Z' }],
        }),
      });

    const wrapper = createWrapper();
    await flushPromises();

    await wrapper.find('button').trigger('click');
    await flushPromises();

    expect(mocks.authFetch).toHaveBeenNthCalledWith(
      2,
      '/api/manage/backups',
      expect.objectContaining({
        method: 'POST',
        timeout: HTTP_TIMEOUT.LONG_OPERATION,
        signal: expect.any(AbortSignal),
      })
    );
    expect(mocks.authFetch).toHaveBeenNthCalledWith(
      3,
      '/api/manage/backups',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(mocks.addToast).toHaveBeenCalledWith({
      type: 'success',
      message: 'settings.backup.createSuccess',
    });
  });

  it('shows an error toast when backup creation fails', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({ success: true, data: [] }),
      })
      .mockResolvedValueOnce({
        json: async () => ({ success: false, error: 'create failed' }),
      });

    const wrapper = createWrapper();
    await flushPromises();

    await wrapper.find('button').trigger('click');
    await flushPromises();

    expect(mocks.addToast).toHaveBeenCalledWith({ type: 'error', message: 'create failed' });
  });

  it('downloads a backup file via URL-encoded path and defers blob URL revocation', async () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:backup-url');
    const revokeObjectURL = vi.fn();
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: [{ name: 'download me#1.zip', size: 1024, uploadedAt: '2026-04-18T14:00:00.000Z' }],
        }),
      })
      .mockResolvedValueOnce({
        blob: async () => new Blob(['zip']),
      });

    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      const wrapper = createWrapper();
      await flushPromises();

      const downloadButton = wrapper
        .findAll('button')
        .find((button) => button.text().includes('Download'));
      await downloadButton.trigger('click');
      await flushPromises();

      expect(mocks.authFetch).toHaveBeenNthCalledWith(
        2,
        '/api/manage/backups/download%20me%231.zip',
        expect.objectContaining({
          timeout: HTTP_TIMEOUT.STREAM,
          signal: expect.any(AbortSignal),
        })
      );
      expect(createObjectURL).toHaveBeenCalled();
      expect(clickSpy).toHaveBeenCalled();
      expect(revokeObjectURL).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1000);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:backup-url');
    } finally {
      clickSpy.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('opens the restore dialog and loads validation details for one backup', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: [{ name: 'restore-me.zip', size: 1024, uploadedAt: '2026-04-18T14:00:00.000Z' }],
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            name: 'restore-me.zip',
            mode: 'validate',
            allowed: true,
          },
        }),
      });

    const wrapper = createWrapper();
    await flushPromises();

    const buttons = wrapper.findAll('button');
    await buttons[1].trigger('click');
    await flushPromises();

    expect(mocks.authFetch).toHaveBeenNthCalledWith(
      2,
      '/api/manage/backups/restore-me.zip/validate',
      expect.objectContaining({
        method: 'POST',
        timeout: HTTP_TIMEOUT.LONG_OPERATION,
        signal: expect.any(AbortSignal),
      })
    );
    expect(wrapper.get('[data-testid="restore-dialog-backup"]').text()).toBe('restore-me.zip');
    expect(wrapper.get('[data-testid="restore-dialog-mode"]').text()).toBe('validate');
  });

  it('submits restore from the dialog and refreshes the list on success', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: [{ name: 'restore-me.zip', size: 1024, uploadedAt: '2026-04-18T14:00:00.000Z' }],
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            name: 'restore-me.zip',
            mode: 'validate',
            allowed: true,
          },
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            name: 'restore-me.zip',
            mode: 'restore',
            allowed: true,
            executed: false,
          },
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: [{ name: 'restore-me.zip', size: 1024, uploadedAt: '2026-04-18T14:00:00.000Z' }],
        }),
      });

    const wrapper = createWrapper();
    await flushPromises();

    await wrapper.findAll('button')[1].trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="dialog-restore"]').trigger('click');
    await flushPromises();

    expect(mocks.authFetch).toHaveBeenNthCalledWith(
      3,
      '/api/manage/backups/restore-me.zip/restore',
      expect.objectContaining({
        method: 'POST',
        timeout: HTTP_TIMEOUT.LONG_OPERATION,
        signal: expect.any(AbortSignal),
      })
    );
    expect(mocks.authFetch).toHaveBeenNthCalledWith(
      4,
      '/api/manage/backups',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(mocks.addToast).toHaveBeenCalledWith({
      type: 'success',
      message: 'settings.backup.restoreSuccess',
    });
  });

  it('shows an error toast when restore execution is blocked', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: [{ name: 'restore-me.zip', size: 1024, uploadedAt: '2026-04-18T14:00:00.000Z' }],
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            name: 'restore-me.zip',
            mode: 'validate',
            allowed: false,
          },
        }),
      })
      .mockRejectedValueOnce(new Error('Restore execution is disabled in production'));

    const wrapper = createWrapper();
    await flushPromises();

    await wrapper.findAll('button')[1].trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="dialog-restore"]').trigger('click');
    await flushPromises();

    expect(mocks.addToast).toHaveBeenCalledWith({
      type: 'error',
      message: 'Restore execution is disabled in production',
    });
  });

  it('hides row restore button and blocks restore submission for non-owner ordinary admin', async () => {
    mocks.isOwner = ref(false);
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: [{ name: 'restore-me.zip', size: 1024, uploadedAt: '2026-04-18T14:00:00.000Z' }],
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: { name: 'restore-me.zip', mode: 'validate', allowed: true },
        }),
      });

    const wrapper = createWrapper();
    await flushPromises();

    // 非主理人展示页面级只读提示横幅，不展示行级恢复按钮，但可正常点击校验
    expect(wrapper.find('[data-testid="backup-settings-owner-only-banner"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="backup-row-restore-btn"]').exists()).toBe(false);
    const validateBtn = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Validate'));
    await validateBtn.trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-testid="restore-dialog"]').attributes('data-can-restore')).toBe('false');
    await wrapper.get('[data-testid="dialog-restore"]').trigger('click');
    await flushPromises();
    // 即使事件触发也不会发起 /restore 请求
    expect(mocks.authFetch).toHaveBeenCalledTimes(2);
  });

  it('aborts in-flight long backup operations on unmount without surfacing false error toasts', async () => {
    let capturedSignal;
    let rejectCreate;
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({ success: true, data: [] }),
      })
      .mockImplementationOnce((_url, options) => {
        capturedSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          rejectCreate = reject;
        });
      });

    const wrapper = createWrapper();
    await flushPromises();

    await wrapper.find('button').trigger('click');
    expect(capturedSignal?.aborted).toBe(false);

    wrapper.unmount();
    expect(capturedSignal?.aborted).toBe(true);

    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    rejectCreate(abortErr);
    await flushPromises();

    expect(mocks.addToast).not.toHaveBeenCalled();
  });
});
