import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const EVENT_DISPLAY_LABELS = {
  'eventDisplay.backupEnvironments.production': '生产环境',
  'eventDisplay.backupEnvironments.development': '开发环境',
  'eventDisplay.backupEnvironments.preview': '预览环境',
  'eventDisplay.backupRestoreModes.dry_run': '试运行恢复',
  'eventDisplay.backupRestoreModes.restore': '正式恢复',
  'eventDisplay.backupRestoreModes.validate': '恢复校验',
  'eventDisplay.backupRestoreStatuses.completed': '已完成',
  'eventDisplay.misc.eventSuffix': '事件',
  'eventDisplay.misc.envSuffix': '环境',
  'eventDisplay.misc.modeSuffix': '模式',
};

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => EVENT_DISPLAY_LABELS[key] ?? fallback ?? key,
  }),
}));

describe('BackupRestoreDialog', () => {
  it('renders friendly restore environment, mode, and summary instead of raw JSON', async () => {
    const module = await import('../BackupRestoreDialog.vue');
    const BackupRestoreDialog = module.default;

    const wrapper = mount(BackupRestoreDialog, {
      props: {
        modelValue: true,
        backup: { name: 'backup-2026-04-18.zip' },
        result: {
          environment: 'production',
          mode: 'dry_run',
          allowed: true,
          executed: false,
          checkedTables: 8,
          restoredRows: 0,
          message: 'Dry run completed',
        },
      },
      global: {
        stubs: {
          Modal: {
            props: ['modelValue', 'title'],
            template: `
              <section v-if="modelValue">
                <h2>{{ title }}</h2>
                <slot />
                <footer><slot name="footer" /></footer>
              </section>
            `,
          },
          ConfirmDialog: { template: '<div />' },
          AppButton: { template: '<button><slot /></button>' },
          AppIcon: { template: '<i />' },
        },
      },
    });

    const text = wrapper.text();

    expect(text).toContain('生产环境');
    expect(text).toContain('试运行恢复');
    expect(text).toContain('检查数据表');
    expect(text).toContain('8');
    expect(text).not.toContain('dry_run');
    expect(text).not.toContain('"environment"');
    expect(text).not.toContain('"checkedTables"');
  });

  it('hides restore button and shows owner-only notice when canRestore is false', async () => {
    const module = await import('../BackupRestoreDialog.vue');
    const BackupRestoreDialog = module.default;

    const wrapper = mount(BackupRestoreDialog, {
      props: {
        modelValue: true,
        canRestore: false,
        backup: { name: 'backup-2026-04-18.zip' },
        result: {
          environment: 'preview',
          mode: 'validate',
          allowed: true,
        },
      },
      global: {
        stubs: {
          Modal: {
            props: ['modelValue', 'title'],
            template: `
              <section v-if="modelValue">
                <h2>{{ title }}</h2>
                <slot />
                <footer><slot name="footer" /></footer>
              </section>
            `,
          },
          ConfirmDialog: { template: '<div />' },
          AppButton: { template: '<button><slot /></button>' },
          AppIcon: { template: '<i />' },
        },
      },
    });

    expect(wrapper.find('[data-testid="backup-restore-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="backup-restore-owner-only-hint"]').exists()).toBe(true);
  });
});
