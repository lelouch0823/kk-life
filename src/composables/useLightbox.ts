import { ref, computed, isRef, watch, type Ref } from 'vue';
import { sanitizeDownloadFilename } from '@/utils/download';

/** 灯箱文件项接口 */
export interface LightboxFile {
  id?: string;
  url: string;
  name?: string;
  [key: string]: unknown;
}

interface LightboxOptions {
  onOpen?: (file: LightboxFile, index: number) => void;
  onClose?: () => void;
  onNext?: (file: LightboxFile, index: number) => void;
  onPrev?: (file: LightboxFile, index: number) => void;
}

/**
 * 灯箱预览 Composable
 * 用于图片画廊的全屏预览：
 * - 响应式列表变更时自动校准 currentIndex 与 currentFile（删除当前项不越界、列表清空自动关闭）
 * - 键盘交互（Esc/←/→）与 body 滚动锁由 Lightbox 组件统一负责
 */
export function useLightbox(
  files: Ref<LightboxFile[]> | LightboxFile[],
  options: LightboxOptions = {}
) {
  const { onOpen, onClose, onNext, onPrev } = options;

  const visible = ref<boolean>(false);
  const currentFile = ref<LightboxFile | null>(null);
  const currentIndex = ref<number>(0);

  const getFilesArray = (): LightboxFile[] => {
    return Array.isArray(files) ? files : files.value || [];
  };

  if (isRef(files)) {
    watch(
      files,
      (nextList) => {
        if (!visible.value) return;
        const list = Array.isArray(nextList) ? nextList : [];
        if (list.length === 0) {
          visible.value = false;
          currentFile.value = null;
          currentIndex.value = 0;
          if (onClose) onClose();
          return;
        }
        const activeId = currentFile.value?.id;
        if (activeId) {
          const matchedIndex = list.findIndex((item) => item?.id === activeId);
          if (matchedIndex !== -1) {
            currentIndex.value = matchedIndex;
            currentFile.value = list[matchedIndex];
            return;
          }
        }
        const clamped = Math.min(Math.max(currentIndex.value, 0), list.length - 1);
        currentIndex.value = clamped;
        currentFile.value = list[clamped];
      },
      { deep: false }
    );
  }

  const open = (file: LightboxFile, index: number = 0): void => {
    const filesArray = getFilesArray();
    const safeIndex =
      filesArray.length > 0 ? Math.min(Math.max(index, 0), filesArray.length - 1) : 0;
    currentFile.value = file;
    currentIndex.value = safeIndex;
    visible.value = true;

    if (onOpen) onOpen(file, safeIndex);
  };

  const close = (): void => {
    visible.value = false;

    if (onClose) onClose();
  };

  const prev = (): void => {
    const filesArray = getFilesArray();
    if (currentIndex.value > 0) {
      currentIndex.value -= 1;
      currentFile.value = filesArray[currentIndex.value] ?? null;

      if (onPrev && currentFile.value) onPrev(currentFile.value, currentIndex.value);
    }
  };

  const next = (): void => {
    const filesArray = getFilesArray();
    if (currentIndex.value < filesArray.length - 1) {
      currentIndex.value += 1;
      currentFile.value = filesArray[currentIndex.value] ?? null;

      if (onNext && currentFile.value) onNext(currentFile.value, currentIndex.value);
    }
  };

  const goTo = (index: number): void => {
    const filesArray = getFilesArray();
    if (index >= 0 && index < filesArray.length) {
      currentIndex.value = index;
      currentFile.value = filesArray[index];
    }
  };

  const hasPrev = computed(() => currentIndex.value > 0);
  const hasNext = computed(() => {
    const filesArray = getFilesArray();
    return currentIndex.value < filesArray.length - 1;
  });
  const total = computed(() => getFilesArray().length);

  const download = (file: LightboxFile): void => {
    if (!file?.url) return;
    const safeName = sanitizeDownloadFilename(file.name, 'download');
    const a = document.createElement('a');
    a.href = file.url;
    a.download = safeName;
    a.rel = 'noopener';
    try {
      document.body.appendChild(a);
      a.click();
    } finally {
      if (a.parentNode) {
        a.parentNode.removeChild(a);
      } else if (typeof document.body.removeChild === 'function') {
        try {
          document.body.removeChild(a);
        } catch {
          /* ignore */
        }
      }
    }
  };

  return {
    visible,
    currentFile,
    currentIndex,
    open,
    close,
    prev,
    next,
    goTo,
    hasPrev,
    hasNext,
    total,
    download,
  };
}
