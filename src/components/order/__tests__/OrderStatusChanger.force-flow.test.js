import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import OrderStatusChanger from '@/components/OrderStatusChanger.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

const mountChanger = (props = {}) =>
  mount(OrderStatusChanger, {
    props: {
      status: 'pending',
      loading: false,
      onStatusChange: vi.fn(async () => true),
      ...props,
    },
    global: {
      stubs: {
        Teleport: true,
        AppIcon: true,
      },
    },
  });

describe('OrderStatusChanger force flow UX', () => {
  it('renders exactly one close button in the custom modal header', async () => {
    const wrapper = mountChanger();

    await wrapper.get('button').trigger('click');
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.findAll('button').filter((b) => b.attributes('aria-label') === 'common.close')).toHaveLength(1);
  });

  it('shows friendly guidance tips for default and in-flow selection and hides legacy delivered alias', async () => {
    const wrapper = mountChanger({ permissions: ['admin:full'] });

    await wrapper.get('button').trigger('click');
    expect(wrapper.text()).toContain('order.manage.friendlyPickTip');
    expect(wrapper.find('[aria-label^="Delivered - "]').exists()).toBe(false);

    const confirmedBtn = wrapper.find('[aria-label="Confirmed - order.manage.flowTag"]');
    await confirmedBtn.trigger('click');
    expect(wrapper.text()).toContain('order.manage.friendlyFlowTip');
  });

  it('renders status option labels with a wrapping-safe flex layout and pressed state', async () => {
    const wrapper = mountChanger({ permissions: ['admin:full'] });

    await wrapper.get('button').trigger('click');
    const fulfilledBtn = wrapper.find('[aria-label="Fulfilled - order.manage.forceTag"]');
    expect(fulfilledBtn.attributes('aria-pressed')).toBe('false');
    expect(fulfilledBtn.classes()).toContain('min-w-0');
    expect(fulfilledBtn.html()).toContain('min-w-0 flex-1');
    expect(fulfilledBtn.html()).toContain('break-words');
  });

  it('shows no-permission helper when user cannot force override', async () => {
    const wrapper = mountChanger({ permissions: [] });

    await wrapper.get('button').trigger('click');
    expect(wrapper.text()).toContain('order.manage.friendlyNoPermissionTip');
  });

  it('submits in-flow status change without force and closes only on truthy result', async () => {
    const onStatusChange = vi.fn(async () => true);
    const wrapper = mountChanger({ onStatusChange, permissions: [] });

    await wrapper.get('button').trigger('click');
    const confirmedBtn = wrapper.find('[aria-label="Confirmed - order.manage.flowTag"]');
    expect(confirmedBtn.exists()).toBe(true);
    await confirmedBtn.trigger('click');
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('common.confirm'))
      .trigger('click');

    expect(onStatusChange).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'confirmed',
        force: false,
      })
    );
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  });

  it('keeps modal open and preserves user note when onStatusChange returns falsy', async () => {
    const onStatusChange = vi.fn(async () => false);
    const wrapper = mountChanger({ onStatusChange, permissions: [] });

    await wrapper.get('button').trigger('click');
    await wrapper.find('[aria-label="Confirmed - order.manage.flowTag"]').trigger('click');
    const noteInput = wrapper.find('input[type="text"]');
    await noteInput.setValue('keep this note on failure');

    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('common.confirm'))
      .trigger('click');

    expect(onStatusChange).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(wrapper.find('input[type="text"]').element.value).toBe('keep this note on failure');
  });

  it('blocks selecting out-of-flow status when user has no force permission', async () => {
    const wrapper = mountChanger({ permissions: [] });

    await wrapper.get('button').trigger('click');
    const fulfilledBtn = wrapper.find('[aria-label="Fulfilled - order.manage.forceTag"]');
    expect(fulfilledBtn.exists()).toBe(true);
    expect(fulfilledBtn.attributes('disabled')).toBeDefined();
  });

  it('requires checkbox and note for permitted force transition using canonical fulfilled status', async () => {
    const onStatusChange = vi.fn(async () => true);
    const wrapper = mountChanger({ permissions: ['admin:full'], onStatusChange });

    await wrapper.get('button').trigger('click');
    const fulfilledBtn = wrapper.find('[aria-label="Fulfilled - order.manage.forceTag"]');
    await fulfilledBtn.trigger('click');
    expect(wrapper.text()).toContain('order.manage.friendlyForceConfirmTip');

    const confirmBtn = wrapper.findAll('button').find((b) => b.text().includes('common.confirm'));
    expect(confirmBtn.attributes('disabled')).toBeDefined();

    const noteInput = wrapper.find('input[type="text"]');
    await noteInput.setValue('manual override note');
    expect(confirmBtn.attributes('disabled')).toBeDefined();

    const forceCheckbox = wrapper.find('input[type="checkbox"]');
    await forceCheckbox.setValue(true);
    expect(confirmBtn.attributes('disabled')).toBeUndefined();

    await confirmBtn.trigger('click');
    expect(onStatusChange).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'fulfilled',
        note: 'manual override note',
        force: true,
      })
    );
  });

  it('treats confirmed to fulfilled as an in-flow transition under the new fulfillment semantics', async () => {
    const onStatusChange = vi.fn(async () => true);
    const wrapper = mountChanger({
      status: 'confirmed',
      canDeliver: true,
      permissions: [],
      onStatusChange,
    });

    await wrapper.get('button').trigger('click');
    const fulfilledBtn = wrapper.find('[aria-label="Fulfilled - order.manage.flowTag"]');
    expect(fulfilledBtn.exists()).toBe(true);
    expect(fulfilledBtn.attributes('disabled')).toBeUndefined();

    await fulfilledBtn.trigger('click');
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('common.confirm'))
      .trigger('click');

    expect(onStatusChange).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'fulfilled',
        force: false,
      })
    );
  });

  it('disables fulfilled when the order has not shipped all non-cancelled quantity yet', async () => {
    const wrapper = mountChanger({
      status: 'confirmed',
      canDeliver: false,
      permissions: ['admin:full'],
    });

    await wrapper.get('button').trigger('click');
    const fulfilledBtn = wrapper.find('[aria-label="Fulfilled - order.manage.blockedTag"]');
    expect(fulfilledBtn.exists()).toBe(true);
    expect(fulfilledBtn.attributes('disabled')).toBeDefined();
    expect(fulfilledBtn.get('.ml-auto').classes()).toContain('text-warning');
    expect(wrapper.text()).toContain('order.manage.deliveryBlockedTip');
  });
});
