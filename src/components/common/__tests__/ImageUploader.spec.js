import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ImageUploader from '../ImageUploader.vue';

const mockAuthFetch = vi.fn();
const mockRequestAuth = vi.fn();
const mockRequestSales = vi.fn();
const mockAddToast = vi.fn();
const mockCompressImage = vi.fn();
const mockGetFileHash = vi.fn();

// Mock dependencies
vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key) => key,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    addToast: mockAddToast,
  }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    authFetch: mockAuthFetch,
  }),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestAuth: mockRequestAuth,
    requestSales: mockRequestSales,
  }),
}));

vi.mock('@/composables/useDragSort', () => ({
  useDragSort: () => ({
    getDragClass: () => '',
    handleDragStart: vi.fn(),
    handleDragEnd: vi.fn(),
    handleDragOver: vi.fn(),
    handleDragLeave: vi.fn(),
    handleDrop: vi.fn(),
    handleTouchStart: vi.fn(),
    handleTouchMove: vi.fn(),
    handleTouchEnd: vi.fn(),
  }),
}));

vi.mock('@/composables/useImageCompression', () => ({
  useImageCompression: () => ({
    compressImage: mockCompressImage,
    getFileHash: mockGetFileHash,
  }),
}));

vi.mock('@/utils/common', () => ({
  generateRandomId: () => 'local-generated-id',
}));

describe('ImageUploader.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function createWrapper(props = {}) {
    return mount(ImageUploader, {
      props: {
        modelValue: [],
        uploadEndpoint: '/api/manage/upload',
        // F8 后预检查由端点 prop 驱动：默认模拟管理端上下文（有 check-hash）
        checkHashEndpoint: '/api/manage/files/check-hash',
        ...props,
      },
      global: {
        stubs: {
          UploadPreviewItem: {
            name: 'UploadPreviewItem',
            props: ['file', 'index'],
            template: `
                            <div>
                                <button
                                    :data-testid="'remove-' + index"
                                    @click="$emit('remove')"
                                >
                                    remove
                                </button>
                                <button
                                    :data-testid="'replace-' + index"
                                    @click="$emit('replace', { target: { files: [new File(['next'], 'next.jpg', { type: 'image/jpeg' })], value: 'x' } })"
                                >
                                    replace
                                </button>
                            </div>
                        `,
          },
          UploadButton: {
            name: 'UploadButton',
            template:
              '<button data-testid="upload-button" @click="$emit(\'select\', $attrs.selectEvent)">upload</button>',
          },
          UploadProcessingIndicator: {
            template: '<div data-testid="processing-indicator">processing</div>',
          },
        },
      },
      attrs: {
        selectEvent: null,
      },
    });
  }

  it('renders correctly', () => {
    const wrapper = createWrapper({ label: 'Test Label' });
    expect(wrapper.text()).toContain('Test Label');
  });

  it('renders readonly state', () => {
    const wrapper = createWrapper({ readonly: true });
    // Upload button should validly not exist in readonly mode
    expect(wrapper.find('input[type="file"]').exists()).toBe(false);
  });

  it('uses auth adapter for protected upload path instead of direct authFetch fallback', async () => {
    mockAuthFetch.mockReset().mockRejectedValue(new Error('direct fetch forbidden'));
    mockRequestAuth.mockReset().mockResolvedValue({
      json: async () => ({
        success: true,
        data: { id: 'file-1', storage_key: 'key-1' },
      }),
    });

    const wrapper = createWrapper({
      modelValue: [
        {
          id: 'local-1',
          isLocal: true,
          file: new File(['binary'], 'demo.jpg', { type: 'image/jpeg' }),
          hash: 'hash-1',
          url: 'local://demo.jpg',
        },
      ],
    });

    await expect(wrapper.vm.uploadPendingFiles()).resolves.toBe(true);
    expect(mockRequestAuth).toHaveBeenCalled();
    expect(mockAuthFetch).not.toHaveBeenCalled();
  });

  it('adds instant-uploaded files when original hash precheck hits', async () => {
    const file = new File(['binary'], 'demo.jpg', { type: 'image/jpeg' });
    mockGetFileHash.mockResolvedValue('original-hash-1');
    mockRequestAuth.mockResolvedValueOnce({
      json: async () => ({
        success: true,
        data: {
          exists: true,
          file: {
            id: 'file-1',
            url: '/file/existing-key',
          },
        },
      }),
    });

    const wrapper = createWrapper();
    wrapper.findComponent({ name: 'UploadButton' }).vm.$emit('select', {
      target: { files: [file], value: 'picked' },
    });
    await flushPromises();

    expect(mockRequestAuth).toHaveBeenCalledWith(
      '/api/manage/files/check-hash',
      expect.objectContaining({
        method: 'POST',
      })
    );
    expect(mockCompressImage).not.toHaveBeenCalled();
    expect(wrapper.emitted('update:modelValue')[0][0]).toEqual([
      expect.objectContaining({
        id: 'file-1',
        url: '/file/existing-key',
        originalHash: 'original-hash-1',
        instantUpload: true,
      }),
    ]);
    expect(mockAddToast).toHaveBeenCalledWith({
      message: 'upload.instantUploadSuccess',
      type: 'success',
    });
  });

  it('stores deferred uploads locally after compression when dedupe misses', async () => {
    const file = new File(['binary'], 'demo.jpg', { type: 'image/jpeg' });
    const compressed = new File(['compressed'], 'demo-compressed.jpg', { type: 'image/jpeg' });
    mockGetFileHash.mockResolvedValue('original-hash-2');
    mockRequestAuth.mockResolvedValueOnce({
      json: async () => ({
        success: true,
        data: { exists: false },
      }),
    });
    mockCompressImage.mockResolvedValue({
      file: compressed,
      hash: 'content-hash-2',
      originalHash: 'original-hash-2',
    });

    const createObjectURL = vi.fn(() => 'blob:local-image');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });

    const wrapper = createWrapper({ deferred: true, context: 'product' });
    wrapper.findComponent({ name: 'UploadButton' }).vm.$emit('select', {
      target: { files: [file], value: 'picked' },
    });
    await flushPromises();

    expect(createObjectURL).toHaveBeenCalledWith(compressed);
    expect(mockRequestAuth).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted('update:modelValue')[0][0]).toEqual([
      expect.objectContaining({
        id: 'local-generated-id',
        url: 'blob:local-image',
        file: compressed,
        hash: 'content-hash-2',
        originalHash: 'original-hash-2',
        isLocal: true,
      }),
    ]);
  });

  it('deletes remote files and revokes local blob urls on remove', async () => {
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: vi.fn(), revokeObjectURL });
    mockRequestAuth.mockResolvedValue({ json: async () => ({ success: true }) });

    const wrapper = createWrapper({
      modelValue: [
        { id: 'file-1', url: '/file/1', isLocal: false },
        { id: 'local-1', url: 'blob:demo', isLocal: true },
      ],
    });

    // 已上传文件（非 deferred）删除 = 物理删除服务端文件，需经确认弹窗
    wrapper.findComponent({ name: 'UploadPreviewItem' }).vm.$emit('remove');
    await flushPromises();

    const confirmDialog = wrapper.findComponent({ name: 'ConfirmDialog' });
    expect(confirmDialog.exists()).toBe(true);
    await confirmDialog.vm.$emit('confirm');
    await flushPromises();

    // 本地文件（blob）直接移除，无需确认
    wrapper.findAllComponents({ name: 'UploadPreviewItem' })[1].vm.$emit('remove');
    await flushPromises();

    expect(mockRequestAuth).toHaveBeenCalledWith('/api/manage/files/file-1', { method: 'DELETE' });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:demo');
    expect(wrapper.emitted('update:modelValue')).toHaveLength(2);
  });

  it('returns false and shows a toast when pending upload fails', async () => {
    mockRequestAuth.mockRejectedValue(new Error('server down'));

    const wrapper = createWrapper({
      modelValue: [
        {
          id: 'local-1',
          isLocal: true,
          file: new File(['binary'], 'demo.jpg', { type: 'image/jpeg' }),
          hash: 'hash-1',
          url: 'blob:demo.jpg',
        },
      ],
    });

    await expect(wrapper.vm.uploadPendingFiles()).resolves.toBe(false);
    expect(mockAddToast).toHaveBeenCalledWith({
      message: 'demo.jpg uploadQueue.uploadFailed',
      type: 'error',
    });
  });

  it('auto-selects requestSales adapter for /api/sales/* endpoints', async () => {
    mockRequestSales.mockResolvedValueOnce({
      json: async () => ({
        success: true,
        data: { id: 'sales-file-1', url: '/file/sales-1' },
      }),
    });

    const wrapper = createWrapper({
      uploadEndpoint: '/api/sales/upload',
      checkHashEndpoint: '',
      modelValue: [
        {
          id: 'local-s1',
          isLocal: true,
          file: new File(['bin'], 'sales.jpg', { type: 'image/jpeg' }),
          hash: 'h-s1',
          url: 'blob:sales-1',
        },
      ],
    });

    await expect(wrapper.vm.uploadPendingFiles()).resolves.toBe(true);
    expect(mockRequestSales).toHaveBeenCalledTimes(1);
    expect(mockRequestAuth).not.toHaveBeenCalled();
  });

  it('revokes tracked local blob URLs on unmount and preserves already uploaded items on partial batch failure', async () => {
    const createObjectURL = vi.fn(() => 'blob:tracked-unmount');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });

    // 1. 选择本地文件后卸载，自动回收所有 blob URL
    const file = new File(['bin'], 'track.jpg', { type: 'image/jpeg' });
    mockGetFileHash.mockResolvedValueOnce('orig-hash-track');
    mockRequestAuth.mockResolvedValueOnce({ json: async () => ({ success: true, data: { exists: false } }) });
    mockCompressImage.mockResolvedValueOnce({
      file,
      hash: 'c-hash-track',
      originalHash: 'orig-hash-track',
    });

    const trackWrapper = createWrapper({ deferred: true });
    trackWrapper.findComponent({ name: 'UploadButton' }).vm.$emit('select', {
      target: { files: [file], value: 'picked' },
    });
    await flushPromises();
    trackWrapper.unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:tracked-unmount');

    // 2. 批量上传第 1 张成功、第 2 张失败时，必须 emit 保留第 1 张的远程结果，防止裂图或重复上传
    mockRequestAuth
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: { id: 'remote-ok-1', storage_key: 'remote-ok-1' },
        }),
      })
      .mockRejectedValueOnce(new Error('second failed'));

    const batchWrapper = createWrapper({
      modelValue: [
        {
          id: 'local-1',
          isLocal: true,
          file: new File(['1'], 'ok.jpg', { type: 'image/jpeg' }),
          hash: 'h1',
          url: 'blob:local-1',
        },
        {
          id: 'local-2',
          isLocal: true,
          file: new File(['2'], 'fail.jpg', { type: 'image/jpeg' }),
          hash: 'h2',
          url: 'blob:local-2',
        },
      ],
    });

    await expect(batchWrapper.vm.uploadPendingFiles()).resolves.toBe(false);
    const emitted = batchWrapper.emitted('update:modelValue');
    expect(emitted).toBeTruthy();
    const latestList = emitted[emitted.length - 1][0];
    expect(latestList[0]).toMatchObject({ id: 'remote-ok-1', url: '/file/remote-ok-1' });
    expect(latestList[0].isLocal).toBeFalsy();
    expect(latestList[1]).toMatchObject({ id: 'local-2', isLocal: true });
  });
});
