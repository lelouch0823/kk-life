import { ref, type Ref } from 'vue';
import { useAuth } from '@/composables/useAuth';
import { registerSessionCleanup } from '@/utils/session-cleanup';

interface WatermarkRawSettings {
  WATERMARK_ENABLED: string;
  WATERMARK_TEXT: string;
  WATERMARK_POSITION: string;
  WATERMARK_OPACITY: string;
  WATERMARK_COLOR: string;
  WATERMARK_SIZE_RATIO: string;
}

interface WatermarkParsedSettings {
  enabled: boolean;
  text: string;
  position: string;
  opacity: number;
  color: string;
  sizeRatio: number;
}

const DEFAULT_WATERMARK_SETTINGS: WatermarkRawSettings = {
    WATERMARK_ENABLED: 'false',
    WATERMARK_TEXT: 'B1OCK Index',
    WATERMARK_POSITION: 'bottom-right',
    WATERMARK_OPACITY: '0.4',
    WATERMARK_COLOR: '#ffffff',
    WATERMARK_SIZE_RATIO: '0.05' // 字体大小占图片宽度/高度的比例
};

// 全局缓存状态，避免每次组件挂载都重新请求
const watermarkSettings: Ref<WatermarkRawSettings> = ref({ ...DEFAULT_WATERMARK_SETTINGS });

const isLoaded: Ref<boolean> = ref(false);
const isLoading: Ref<boolean> = ref(false);

export function resetWatermarkSettingsState(): void {
    watermarkSettings.value = { ...DEFAULT_WATERMARK_SETTINGS };
    isLoaded.value = false;
    isLoading.value = false;
}

registerSessionCleanup(resetWatermarkSettingsState);

export function useWatermarkSettings() {
    const { authFetch } = useAuth();

    const loadSettings = async (force = false): Promise<WatermarkRawSettings> => {
        if (isLoaded.value && !force) return watermarkSettings.value;

        if (isLoading.value) {
            // 如果正在请求中，简单地返回现有值（实际中更严谨可以返回 promise 并在 resolve 时返回）
            return watermarkSettings.value;
        }

        try {
            isLoading.value = true;
            const res = await authFetch('/api/manage/settings');
            const json = await res.json();

            if (json.success && json.data && json.data.watermark) {
                // 合并取到的设置并赋予默认值的备选
                const wm = json.data.watermark;
                watermarkSettings.value = {
                    WATERMARK_ENABLED: wm.WATERMARK_ENABLED || 'false',
                    WATERMARK_TEXT: wm.WATERMARK_TEXT || 'B1OCK Index',
                    WATERMARK_POSITION: wm.WATERMARK_POSITION || 'bottom-right',
                    WATERMARK_OPACITY: wm.WATERMARK_OPACITY || '0.4',
                    WATERMARK_COLOR: wm.WATERMARK_COLOR || '#ffffff',
                    WATERMARK_SIZE_RATIO: wm.WATERMARK_SIZE_RATIO || '0.05'
                };
            }
            isLoaded.value = true;
        } catch (e) {
            console.warn('Failed to load watermark settings:', e);
        } finally {
            isLoading.value = false;
        }

        return watermarkSettings.value;
    };

    const getSettingsParsed = (): WatermarkParsedSettings => {
        return {
            enabled: watermarkSettings.value.WATERMARK_ENABLED === 'true',
            text: watermarkSettings.value.WATERMARK_TEXT,
            position: watermarkSettings.value.WATERMARK_POSITION,
            opacity: parseFloat(watermarkSettings.value.WATERMARK_OPACITY),
            color: watermarkSettings.value.WATERMARK_COLOR,
            sizeRatio: parseFloat(watermarkSettings.value.WATERMARK_SIZE_RATIO),
        };
    };

    return {
        watermarkSettings,
        isLoaded,
        isLoading,
        loadSettings,
        getSettingsParsed
    };
}
