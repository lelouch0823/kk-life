import { ref, watch, type Ref } from 'vue';

function hasFilesInTransfer(e: DragEvent): boolean {
  const types = e.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}

export function useFileDrag(
  currentFolder: Ref<Record<string, unknown> | null>,
  onFilesDropped: (files: File[]) => void
) {
  const isDragging = ref<boolean>(false);
  const dragCounter = ref<number>(0);

  watch(currentFolder, (folder) => {
    if (!folder) {
      isDragging.value = false;
      dragCounter.value = 0;
    }
  });

  const onDragEnter = (e: DragEvent): void => {
    if (!hasFilesInTransfer(e)) return;
    e.preventDefault();
    dragCounter.value += 1;
    if (currentFolder.value) {
      isDragging.value = true;
    }
  };

  const onDragLeave = (e: DragEvent): void => {
    if (!isDragging.value && dragCounter.value === 0) return;
    e.preventDefault();
    dragCounter.value = Math.max(0, dragCounter.value - 1);
    if (dragCounter.value === 0) {
      isDragging.value = false;
    }
  };

  const onDragOver = (e: DragEvent): void => {
    if (!hasFilesInTransfer(e)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = currentFolder.value ? 'copy' : 'none';
    }
  };

  const onDrop = (e: DragEvent): void => {
    e.preventDefault();
    isDragging.value = false;
    dragCounter.value = 0;

    if (!currentFolder.value) return;

    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      onFilesDropped(Array.from(e.dataTransfer.files));
    }
  };

  return {
    isDragging,
    onDragEnter,
    onDragLeave,
    onDragOver,
    onDrop,
  };
}
