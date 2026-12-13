import { ref, type Ref } from 'vue';
import { useAuth } from '@/composables/useAuth';
import { extractErrorMessage } from '@/utils/api-helpers';
import { registerSessionCleanup } from '@/utils/session-cleanup';

export interface WatermarkRawSettings {
  WATERMARK_ENABLED: string;
  WATERMARK_TEXT: string;
  WATERMARK_POSITION: string;
  WATERMARK_OPACITY: string;
  WATERMARK_COLOR: string;
  WATERMARK_SIZE_RATIO: string;
}

export interface WatermarkParsedSettings {
  enabled: boolean;
  text: string;
  position: string;
  opacity: number;
  color: string;
  sizeRatio: number;
}

const DEFAULT_WATERMARK_SETTINGS: WatermarkRawSettings = {
  WATERMARK_ENABLED: 'false',
  WATERMARK_TEXT: '',
  WATERMARK_POSITION: 'bottom-right',
  WATERMARK_OPACITY: '0.4',
  WATERMARK_COLOR: '#ffffff',
  WATERMARK_SIZE_RATIO: '0.05', // 字体大小占图片短边的比例
};

// 全局缓存状态，避免每次组件挂载都重新请求
const watermarkSettings: Ref<WatermarkRawSettings> = ref({ ...DEFAULT_WATERMARK_SETTINGS });

const isLoaded: Ref<boolean> = ref(false);
const isLoading: Ref<boolean> = ref(false);
const loadError: Ref<string> = ref('');
let inflightLoad: Promise<WatermarkRawSettings> | null = null;

function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function resetWatermarkSettingsState(): void {
  watermarkSettings.value = { ...DEFAULT_WATERMARK_SETTINGS };
  isLoaded.value = false;
  isLoading.value = false;
  loadError.value = '';
  inflightLoad = null;
}

registerSessionCleanup(resetWatermarkSettingsState);

export function useWatermarkSettings() {
  const { authFetch } = useAuth();

  /**
   * 加载水印配置。
   * 并发调用共享同一个在途 Promise，确保批量上传首图不会跳过水印或提前返回默认值。
   */
  const loadSettings = async (force = false): Promise<WatermarkRawSettings> => {
    if (isLoaded.value && !force) return watermarkSettings.value;
    if (inflightLoad && !force) return inflightLoad;

    const currentPromise = (async (): Promise<WatermarkRawSettings> => {
      try {
        isLoading.value = true;
        loadError.value = '';
        const res = await authFetch('/api/manage/settings');
        const json = await res.json();

        if (!json?.success) {
          throw new Error(json?.error || 'Failed to load watermark settings');
        }

        const wm = json?.data?.watermark || {};
        watermarkSettings.value = {
          WATERMARK_ENABLED: wm.WATERMARK_ENABLED === 'true' ? 'true' : 'false',
          WATERMARK_TEXT: typeof wm.WATERMARK_TEXT === 'string' ? wm.WATERMARK_TEXT : '',
          WATERMARK_POSITION: wm.WATERMARK_POSITION || 'bottom-right',
          WATERMARK_OPACITY: wm.WATERMARK_OPACITY ?? '0.4',
          WATERMARK_COLOR: wm.WATERMARK_COLOR || '#ffffff',
          WATERMARK_SIZE_RATIO: wm.WATERMARK_SIZE_RATIO ?? '0.05',
        };
        isLoaded.value = true;
      } catch (err) {
        loadError.value = extractErrorMessage(err, 'Failed to load watermark settings');
        console.warn('Failed to load watermark settings:', err);
      } finally {
        isLoading.value = false;
        if (inflightLoad === currentPromise) {
          inflightLoad = null;
        }
      }

      return watermarkSettings.value;
    })();

    inflightLoad = currentPromise;
    return currentPromise;
  };

  const getSettingsParsed = (): WatermarkParsedSettings => {
    return {
      enabled: watermarkSettings.value.WATERMARK_ENABLED === 'true',
      text: watermarkSettings.value.WATERMARK_TEXT,
      position: watermarkSettings.value.WATERMARK_POSITION || 'bottom-right',
      opacity: clampFinite(watermarkSettings.value.WATERMARK_OPACITY, 0.4, 0.05, 1),
      color: watermarkSettings.value.WATERMARK_COLOR || '#ffffff',
      sizeRatio: clampFinite(watermarkSettings.value.WATERMARK_SIZE_RATIO, 0.05, 0.01, 0.25),
    };
  };

  return {
    watermarkSettings,
    isLoaded,
    isLoading,
    loadError,
    loadSettings,
    getSettingsParsed,
  };
}
