import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import FileTable from '../FileManager/FileTable.vue';
import FileCards from '../FileManager/FileCards.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => fallback || key,
  }),
}));

describe('FileManager selection views (FileTable & FileCards)', () => {
  const sampleFile = {
    id: 'f-1',
    name: 'catalog.jpg',
    type: 'file',
    size: 2048,
    mime_type: 'image/jpeg',
    url: '/file/catalog.jpg',
  };

  it('FileTable emits toggle-select on row checkbox click and reads snake_case mime_type', async () => {
    const wrapper = mount(FileTable, {
      props: {
        files: [sampleFile],
        selectedIds: new Set(),
        canDelete: true,
        canWrite: true,
      },
      global: {
        stubs: {
          AppTable: {
            props: ['columns', 'data'],
            template: `
              <table>
                <tbody>
                  <tr v-for="row in data" :key="row.id">
                    <td><slot name="cell-name" :row="row" /></td>
                    <td><slot name="cell-type" :row="row" :value="row.mimeType" /></td>
                    <td><slot name="cell-actions" :row="row" /></td>
                  </tr>
                </tbody>
              </table>
            `,
          },
          AppImage: { template: '<img />' },
          AppButton: {
            props: ['ariaLabel'],
            emits: ['click'],
            template: '<button :aria-label="ariaLabel" @click="$emit(\'click\')"><slot /></button>',
          },
          AppIcon: { template: '<i />' },
        },
      },
    });

    await wrapper.get('[role="checkbox"]').trigger('click');
    expect(wrapper.emitted('toggle-select')).toEqual([[sampleFile]]);
    expect(wrapper.text()).toContain('JPEG');
  });

  it('FileCards stops click propagation on card selection so outer container does not immediately clear selection', async () => {
    const parentClick = vi.fn();
    const onSelect = vi.fn();
    const wrapper = mount(
      {
        components: { FileCards },
        template:
          '<div data-testid="outer" @click="parentClick"><FileCards :files="files" :selected-ids="selectedIds" @select="onSelect" /></div>',
        setup() {
          return {
            parentClick,
            onSelect,
            files: [sampleFile],
            selectedIds: new Set(),
          };
        },
      },
      {
        global: {
          stubs: {
            TransitionGroup: { template: '<div><slot /></div>' },
            AppCard: {
              emits: ['click'],
              template: '<div data-testid="file-card" @click="$emit(\'click\', $event)"><slot /></div>',
            },
            AppImage: { template: '<img />' },
            AppButton: { template: '<button><slot /></button>' },
            AppIcon: { template: '<i />' },
          },
        },
      }
    );

    await wrapper.get('[data-testid="file-card"]').trigger('click');
    expect(onSelect).toHaveBeenCalledWith(sampleFile);
    expect(parentClick).not.toHaveBeenCalled();
  });
});
