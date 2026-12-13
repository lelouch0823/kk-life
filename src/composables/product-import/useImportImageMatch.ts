import { ref, computed } from 'vue';
import { useAuth } from '@/composables/useAuth';
import { API } from '@/utils/constants';
import { getItemMatchKey } from '@/utils/import-match-keys';
import { extractErrorMessage } from '@/utils/api-helpers';

export function useImportImageMatch({ t, addToast, parsedItems, workflow }) {
  const { authFetch } = useAuth();

  const imageUploadFiles = ref([]);
  const imageMatches = ref(new Map());
  const failedImageUploads = ref([]);

  const handleImageFiles = (files) => {
    const fileArray = Array.from(files || []);
    imageUploadFiles.value = [...imageUploadFiles.value, ...fileArray];
    performImageMatch();
  };

  const performImageMatch = () => {
    const newMatches = new Map();

    parsedItems.value.forEach((item) => {
      if (!item.image_url || item.image_url.match(/^https?:\/\//i)) return;

      const target = String(item.image_url).trim();
      const match = imageUploadFiles.value.find(
        (f) => f.name === target || f.name.includes(target)
      );

      if (match) {
        const key = getItemMatchKey(item);
        if (key) {
          newMatches.set(key, match);
        }
      }
    });
    imageMatches.value = newMatches;
  };

  const processedImagesCount = computed(() => imageMatches.value.size);
  const totalImagesCount = computed(
    () => parsedItems.value.filter((i) => i.image_url && !i.image_url.match(/^https?:\/\//i)).length
  );

  const handleUploadImagesAndNext = async ({ confirmData }) => {
    if (imageMatches.value.size === 0) {
      confirmData.value = {
        show: true,
        title: t('common.confirmTitle'),
        message: t('product.import.match_hint'),
        type: 'warning',
        loading: false,
        onConfirm: () => {
          confirmData.value.show = false;
          workflow.currentStep.value = 4;
        },
      };
      return;
    }

    const requestId = workflow.getImageUploadRequestId();
    failedImageUploads.value = [];
    // loading is managed by the caller
    try {
      const matches = Array.from(imageMatches.value.entries());
      let uploadedCount = 0;
      let failedCount = 0;
      const failures = [];

      for (const [key, file] of matches) {
        try {
          const formData = new FormData();
          formData.append('file', file);

          const res = await authFetch(`${API.MANAGE_UPLOAD}?context=product`, {
            method: 'POST',
            body: formData,
          });
          if (!workflow.isImageUploadActive(requestId)) return { cancelled: true };
          const data = await res.json();
          if (!workflow.isImageUploadActive(requestId)) return { cancelled: true };

          const uploadedId = data?.result?.id;
          if (data?.success && uploadedId) {
            const matchedItems = parsedItems.value.filter((i) => getItemMatchKey(i) === key);
            matchedItems.forEach((item) => {
              item.image_id = uploadedId;
              item.images = [uploadedId];
              delete item.image_url;
            });
            uploadedCount++;
          } else {
            failedCount++;
            failures.push({
              key,
              fileName: file?.name || key,
              reason: data?.error || data?.message || t('common.operationFailed'),
            });
          }
        } catch (err) {
          if (!workflow.isImageUploadActive(requestId)) return { cancelled: true };
          failedCount++;
          failures.push({
            key,
            fileName: file?.name || key,
            reason: extractErrorMessage(err, t('common.operationFailed')),
          });
        }
      }

      if (!workflow.isImageUploadActive(requestId)) return { cancelled: true };
      failedImageUploads.value = failures;

      if (uploadedCount === 0) {
        const firstReason = failures[0]?.reason || t('common.operationFailed');
        addToast({
          message: t('product.import.upload_failed', { message: firstReason }),
          type: 'error',
        });
        return { cancelled: true };
      }
      if (failedCount > 0) {
        addToast({
          message: t(
            'product.import.upload_partial',
            '已上传 {success} 张图片，{failed} 张失败',
            { success: uploadedCount, failed: failedCount }
          ),
          type: 'warning',
        });
      } else {
        addToast({
          message: t('product.import.upload_success', { count: uploadedCount }),
          type: 'success',
        });
      }
      workflow.currentStep.value = 4;
      return { cancelled: false };
    } catch (e) {
      if (!workflow.isImageUploadActive(requestId)) return { cancelled: true };
      addToast({
        message: t('product.import.upload_failed', {
          message: extractErrorMessage(e, t('common.operationFailed')),
        }),
        type: 'error',
      });
      return { cancelled: true };
    }
  };

  const resetImageMatch = () => {
    imageUploadFiles.value = [];
    imageMatches.value = new Map();
    failedImageUploads.value = [];
  };

  return {
    imageUploadFiles,
    imageMatches,
    failedImageUploads,
    handleImageFiles,
    performImageMatch,
    processedImagesCount,
    totalImagesCount,
    handleUploadImagesAndNext,
    resetImageMatch,
  };
}
