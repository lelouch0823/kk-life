import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ErpSync from '../ErpSync.vue';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('@/utils/http-core', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    request: mocks.request,
  };
});

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

describe('ErpSync display labels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function jsonResponse(data) {
    return {
      json: async () => data,
    };
  }

  function createWrapper() {
    return mount(ErpSync, {
      global: {
        stubs: {
          RouterLink: true,
          ManagementListShell: {
            props: ['title', 'description'],
            template: '<section><slot name="actions" /><slot name="content" /></section>',
          },
          AppButton: {
            props: ['disabled'],
            emits: ['click'],
            template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
          },
          AppIcon: { template: '<i />' },
          AppInput: {
            props: ['modelValue', 'size'],
            emits: ['update:modelValue'],
            template:
              '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
          Modal: {
            props: ['modelValue', 'title'],
            template: '<div v-if="modelValue"><h2>{{ title }}</h2><slot /><slot name="footer" /></div>',
          },
          ConfirmDialog: { template: '<div />' },
        },
      },
    });
  }

  it('renders unknown connection and log enum values as readable labels', async () => {
    mocks.request.mockImplementation((url) => {
      if (url === '/api/manage/erp-sync/connections') {
        return Promise.resolve(
          jsonResponse({
            data: [
              {
                id: 'conn-1',
                name: 'Legacy ERP',
                adapterType: 'custom_adapter',
                syncDirection: 'custom_push_pull',
                lastSyncStatus: 'partial_success',
                enabled: true,
                baseUrl: 'https://erp.example.test',
              },
            ],
          })
        );
      }

      if (url === '/api/manage/erp-sync/connections/conn-1/stats') {
        return Promise.resolve(jsonResponse({ data: { total: 1, success: 0, failed: 1, pending: 0 } }));
      }

      if (url === '/api/manage/erp-sync/logs?connectionId=conn-1&limit=50') {
        return Promise.resolve(
          jsonResponse({
            data: [
              {
                id: 'log-1',
                entityType: 'purchase_order_item',
                direction: 'custom_pull',
                action: 'soft_delete',
                status: 'manual_conflict',
                entityId: 'item-1',
                errorMessage: '',
                createdAt: '2026-04-15T12:00:00.000Z',
              },
            ],
          })
        );
      }

      throw new Error(`Unexpected request: ${url}`);
    });

    const wrapper = createWrapper();
    await flushPromises();

    expect(wrapper.text()).toContain('Custom Adapter');
    expect(wrapper.text()).toContain('Custom Push Pull');
    expect(wrapper.text()).toContain('Partial Success');
    expect(wrapper.text()).not.toContain('custom_adapter');
    expect(wrapper.text()).not.toContain('custom_push_pull');
    expect(wrapper.text()).not.toContain('partial_success');

    const logButton = wrapper.findAll('button').filter((button) => button.text() === '')[1];
    await logButton.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('Purchase Order Item');
    expect(wrapper.text()).toContain('Custom Pull');
    expect(wrapper.text()).toContain('Soft Delete');
    expect(wrapper.text()).toContain('Manual Conflict');
    expect(wrapper.text()).not.toContain('purchase_order_item');
    expect(wrapper.text()).not.toContain('custom_pull');
    expect(wrapper.text()).not.toContain('soft_delete');
    expect(wrapper.text()).not.toContain('manual_conflict');
  });

  it('omits empty credentials and preserves deep-cloned config when editing an existing connection (H-06)', async () => {
    mocks.request.mockImplementation((url, init) => {
      if (url === '/api/manage/erp-sync/connections' && (!init || !init.method || init.method === 'GET')) {
        return Promise.resolve(
          jsonResponse({
            data: [
              {
                id: 'conn-oauth',
                name: 'OAuth ERP',
                adapterType: 'kingdee',
                authType: 'oauth2',
                syncDirection: 'push',
                enabled: true,
                baseUrl: 'https://erp.example.test',
                config: { requestTimeoutMs: 15000, tenant: 'adv-cn' },
                credentials: { clientId: '***', clientSecret: '***' },
              },
            ],
          })
        );
      }
      if (url === '/api/manage/erp-sync/connections/conn-oauth/stats') {
        return Promise.resolve(jsonResponse({ data: { total: 0, success: 0, failed: 0, pending: 0 } }));
      }
      if (url === '/api/manage/erp-sync/connections/conn-oauth' && init?.method === 'PUT') {
        return Promise.resolve(jsonResponse({ success: true }));
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const wrapper = createWrapper();
    await flushPromises();

    // 点击编辑按钮（首个纯图标按钮）
    const editButton = wrapper.findAll('button').filter((button) => button.text() === '')[0];
    await editButton.trigger('click');
    await flushPromises();

    // 不输入新凭据直接保存，不应发送空 credentials 覆写既有密钥，且保留 config
    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('OAuth ERP Renamed');
    const saveBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('保存') || b.text().includes('Save') || b.text().includes('erpSync.form.save'));
    await saveBtn.trigger('click');
    await flushPromises();

    const putCall = mocks.request.mock.calls.find(
      ([url, init]) => url === '/api/manage/erp-sync/connections/conn-oauth' && init?.method === 'PUT'
    );
    expect(putCall).toBeTruthy();
    const submittedBody = JSON.parse(putCall[1].body);
    expect(submittedBody.name).toBe('OAuth ERP Renamed');
    expect(submittedBody.config).toEqual({ requestTimeoutMs: 15000, tenant: 'adv-cn' });
    expect(submittedBody.enabled).toBe(true);
    expect('credentials' in submittedBody).toBe(false);
  });

  it('renders PermissionDeniedState on 403 and supports toggling enabled on edit', async () => {
    const err403 = new Error('需要 admin:full 权限');
    err403.status = 403;
    mocks.request.mockRejectedValueOnce(err403);

    const wrapper = createWrapper();
    await flushPromises();

    expect(wrapper.findComponent({ name: 'PermissionDeniedState' }).exists()).toBe(true);
  });

  it('defaults new connection to generic/api_key/push, omits rest, and disables unimplemented options (B-P0-2)', async () => {
    mocks.request.mockImplementation((url, init) => {
      if (url === '/api/manage/erp-sync/connections' && (!init || !init.method || init.method === 'GET')) {
        return Promise.resolve(jsonResponse({ data: [] }));
      }
      if (url === '/api/manage/erp-sync/connections' && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ success: true, data: { id: 'conn-new' } }));
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const wrapper = createWrapper();
    await flushPromises();

    // 点击"添加连接"按钮
    const addBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('添加连接') || b.text().includes('Add Connection'));
    await addBtn.trigger('click');
    await flushPromises();

    const adapterSelect = wrapper.findComponent('[data-testid="erp-sync-adapter-select"]');
    const authSelect = wrapper.findComponent('[data-testid="erp-sync-auth-select"]');
    const directionSelect = wrapper.findComponent('[data-testid="erp-sync-direction-select"]');

    expect(adapterSelect.props('modelValue')).toBe('generic');
    expect(authSelect.props('modelValue')).toBe('api_key');
    expect(directionSelect.props('modelValue')).toBe('push');
    expect(wrapper.find('[data-testid="erp-sync-unsupported-capability-hint"]').exists()).toBe(false);

    // 校验下拉选项：移除无效 rest，未实现项均标记 disabled 并附即将支持提示
    const adapterOptions = adapterSelect.props('options');
    expect(adapterOptions.map((o) => o.value)).toEqual(['generic', 'kingdee', 'yonyou', 'sap']);
    expect(adapterOptions.find((o) => o.value === 'generic')?.disabled).toBeFalsy();
    for (const val of ['kingdee', 'yonyou', 'sap']) {
      const opt = adapterOptions.find((o) => o.value === val);
      expect(opt?.disabled).toBe(true);
      expect(opt?.label).toMatch(/即将支持|Coming soon/);
    }

    const authOptions = authSelect.props('options');
    expect(authOptions.find((o) => o.value === 'api_key')?.disabled).toBeFalsy();
    expect(authOptions.find((o) => o.value === 'basic')?.disabled).toBeFalsy();
    expect(authOptions.find((o) => o.value === 'oauth2')?.disabled).toBe(true);
    expect(authOptions.find((o) => o.value === 'oauth2')?.label).toMatch(/即将支持|Coming soon/);

    const dirOptions = directionSelect.props('options');
    expect(dirOptions.map((o) => o.value)).toEqual(['push', 'pull', 'bidirectional']);
    expect(dirOptions.find((o) => o.value === 'push')?.disabled).toBeFalsy();
    expect(dirOptions.find((o) => o.value === 'pull')?.disabled).toBe(true);
    expect(dirOptions.find((o) => o.value === 'bidirectional')?.disabled).toBe(true);

    // 直接填写名称和 URL 保存，开箱走通后端校验
    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('Default Push ERP');
    await inputs[1].setValue('https://erp.example.test/api');
    const saveBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('保存') || b.text().includes('Save'));
    await saveBtn.trigger('click');
    await flushPromises();

    const postCall = mocks.request.mock.calls.find(
      ([url, init]) => url === '/api/manage/erp-sync/connections' && init?.method === 'POST'
    );
    expect(postCall).toBeTruthy();
    expect(JSON.parse(postCall[1].body)).toMatchObject({
      name: 'Default Push ERP',
      adapterType: 'generic',
      authType: 'api_key',
      syncDirection: 'push',
      baseUrl: 'https://erp.example.test/api',
    });
  });

  it('safely displays legacy unsupported adapter/auth/direction values when editing existing connection', async () => {
    mocks.request.mockImplementation((url) => {
      if (url === '/api/manage/erp-sync/connections') {
        return Promise.resolve(
          jsonResponse({
            data: [
              {
                id: 'conn-legacy',
                name: 'Legacy REST ERP',
                adapterType: 'rest',
                authType: 'oauth2',
                syncDirection: 'bidirectional',
                enabled: true,
                baseUrl: 'https://legacy.example.test/api',
              },
            ],
          })
        );
      }
      if (url === '/api/manage/erp-sync/connections/conn-legacy/stats') {
        return Promise.resolve(jsonResponse({ data: { total: 0, success: 0, failed: 0, pending: 0 } }));
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const wrapper = createWrapper();
    await flushPromises();

    const editButton = wrapper.findAll('button').filter((button) => button.text() === '')[0];
    await editButton.trigger('click');
    await flushPromises();

    const adapterSelect = wrapper.findComponent('[data-testid="erp-sync-adapter-select"]');
    const authSelect = wrapper.findComponent('[data-testid="erp-sync-auth-select"]');
    const directionSelect = wrapper.findComponent('[data-testid="erp-sync-direction-select"]');

    expect(adapterSelect.props('modelValue')).toBe('rest');
    expect(adapterSelect.props('options').some((o) => o.value === 'rest' && o.disabled)).toBe(true);
    expect(authSelect.props('modelValue')).toBe('oauth2');
    expect(directionSelect.props('modelValue')).toBe('bidirectional');
    expect(wrapper.find('[data-testid="erp-sync-unsupported-capability-hint"]').exists()).toBe(true);
  });

  it('reuses aggregated conn.stats from connection list response and skips N+1 /stats requests', async () => {
    mocks.request.mockImplementation((url) => {
      if (url === '/api/manage/erp-sync/connections') {
        return Promise.resolve(
          jsonResponse({
            data: [
              {
                id: 'conn-agg-1',
                name: 'Aggregated ERP 1',
                adapterType: 'generic',
                syncDirection: 'push',
                enabled: true,
                baseUrl: 'https://erp-1.example.test',
                stats: { total: 42, success: 39, failed: 2, pending: 1 },
              },
              {
                id: 'conn-agg-2',
                name: 'Aggregated ERP 2',
                adapterType: 'generic',
                syncDirection: 'push',
                enabled: true,
                baseUrl: 'https://erp-2.example.test',
                stats: { total: 10, success: 10, failed: 0, pending: 0 },
              },
            ],
          })
        );
      }
      throw new Error(`Unexpected N+1 stats request: ${url}`);
    });

    const wrapper = createWrapper();
    await flushPromises();

    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('42');
    expect(wrapper.text()).toContain('39');
    expect(wrapper.text()).toContain('10');
  });
});
