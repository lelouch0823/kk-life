<template>
  <div>
    <!-- Create Folder Modal -->
    <Modal
      v-model="showCreateFolder"
      :title="t('fileManager.newFolder')"
      size="sm"
      :close-on-backdrop="!creatingFolder"
    >
      <form @submit.prevent="handleCreateFolder">
        <AppInput
          v-model="newFolderName"
          v-focus
          :placeholder="t('fileManager.folderNamePlaceholder')"
          :disabled="creatingFolder"
          class="mb-6"
          required
        />
        <div class="flex justify-end gap-3">
          <AppButton
            variant="secondary"
            :text="t('common.cancel')"
            :disabled="creatingFolder"
            @click="showCreateFolder = false"
          />
          <AppButton
            type="submit"
            variant="primary"
            :text="t('common.create')"
            :loading="creatingFolder"
            :disabled="!newFolderName.trim() || creatingFolder"
          />
        </div>
      </form>
    </Modal>

    <!-- Rename Modal -->
    <Modal
      v-model="showRename"
      :title="t('fileManager.contextMenu.rename')"
      size="sm"
      :close-on-backdrop="!renaming"
    >
      <form @submit.prevent="handleRename">
        <AppInput v-model="renameName" v-focus :disabled="renaming" class="mb-6" required />
        <div class="flex justify-end gap-3">
          <AppButton
            variant="secondary"
            :text="t('common.cancel')"
            :disabled="renaming"
            @click="showRename = false"
          />
          <AppButton
            type="submit"
            variant="primary"
            :text="t('common.save')"
            :loading="renaming"
            :disabled="!renameName.trim() || renaming"
          />
        </div>
      </form>
    </Modal>

    <!-- Move Item Modal -->
    <MoveItemModal v-model="showMove" :items-to-move="itemsToMove" @moved="$emit('moved')" />

    <!-- Share Folder Modal -->
    <ShareFolderModal
      v-model="showShareFolder"
      :folder="shareFolderTarget || currentFolder"
      @updated="$emit('share-updated')"
    />

    <!-- Share File Modal -->
    <ShareFileModal v-model="showShareFile" :file="shareFile" />

    <!-- Tag Modal -->
    <TagModal v-model="showTag" :items="itemsToTag" @tagged="$emit('tagged')" />
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppInput from '@/components/ui/AppInput.vue';
import MoveItemModal from '@/components/MoveItemModal.vue';
import ShareFolderModal from '@/components/ShareFolderModal.vue';
import ShareFileModal from '@/components/ShareFileModal.vue';
import TagModal from '@/components/TagModal.vue';

const props = defineProps({
  currentFolder: { type: Object, default: null },
  itemsToMove: { type: Array, default: () => [] },
  itemsToTag: { type: Array, default: () => [] },
  shareFile: { type: Object, default: null },
  creatingFolder: { type: Boolean, default: false },
  renaming: { type: Boolean, default: false },
});

const emit = defineEmits(['create-folder', 'rename', 'moved', 'tagged', 'share-updated']);

const { t } = useI18n();

const showCreateFolder = ref(false);
const newFolderName = ref('');

const showRename = ref(false);
const renameName = ref('');
const renameTarget = ref(null);

const showMove = ref(false);
const showShareFolder = ref(false);
const showShareFile = ref(false);
const showTag = ref(false);

const openCreateFolder = () => {
  newFolderName.value = '';
  showCreateFolder.value = true;
};

const closeCreateFolder = () => {
  showCreateFolder.value = false;
  newFolderName.value = '';
};

const openRename = (target) => {
  renameTarget.value = target;
  renameName.value = target.name;
  showRename.value = true;
};

const closeRename = () => {
  showRename.value = false;
  renameTarget.value = null;
};

const openMove = () => {
  showMove.value = true;
};

const openTag = () => {
  showTag.value = true;
};

const shareFolderTarget = ref(null);

const openShareFolder = (folder = null) => {
  shareFolderTarget.value = folder;
  showShareFolder.value = true;
};

const openShareFile = () => {
  showShareFile.value = true;
};

const handleCreateFolder = () => {
  const trimmed = newFolderName.value.trim();
  if (!trimmed || props.creatingFolder) return;
  emit('create-folder', trimmed);
};

const handleRename = () => {
  const trimmed = renameName.value.trim();
  if (!renameTarget.value || !trimmed || props.renaming) return;
  emit('rename', { ...renameTarget.value, newName: trimmed });
};

defineExpose({
  openCreateFolder,
  closeCreateFolder,
  openRename,
  closeRename,
  openMove,
  openShareFolder,
  openShareFile,
  openTag,
});
</script>
