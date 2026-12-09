import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import AutocompleteInput from '../AutocompleteInput.vue';

describe('AutocompleteInput highlightMatch HTML entity safety', () => {
  it('does not split HTML entities like &amp; when query matches entity characters', async () => {
    const wrapper = mount(AutocompleteInput, {
      props: {
        modelValue: 'a',
        suggestions: ['Tom & Jerry', 'Alpha & Beta'],
      },
      global: {
        stubs: {
          Teleport: true,
        },
      },
    });

    await wrapper.find('input').trigger('focus');
    const options = wrapper.findAll('[role="option"]');
    expect(options).toHaveLength(1);

    const html = options[0].html();
    expect(html).toContain('&amp;');
    expect(html).not.toContain('&<mark');
    expect(html).toContain('<mark');
    expect(options[0].text()).toBe('Alpha & Beta');
  });

  it('escapes XSS payloads in suggestions while highlighting matching raw characters', async () => {
    const wrapper = mount(AutocompleteInput, {
      props: {
        modelValue: 'amp',
        suggestions: ['Camp & <img src=x onerror=alert(1)>'],
      },
      global: {
        stubs: {
          Teleport: true,
        },
      },
    });

    await wrapper.find('input').trigger('focus');
    const option = wrapper.find('[role="option"]');
    const html = option.html();

    expect(html).not.toContain('<img');
    expect(html).toContain('&amp;');
    expect(html).toContain('&lt;img');
    expect(option.text()).toBe('Camp & <img src=x onerror=alert(1)>');
  });
});
