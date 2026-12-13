import { ref } from 'vue';
import { registerSessionCleanup } from '@/utils/session-cleanup';

interface AIContext {
    path: string;
    pageTitle: string;
    selectedId: string | null;
    selectedType: string | null;
}

const createInitialContext = (): AIContext => ({
    path: '',
    pageTitle: '',
    selectedId: null,
    selectedType: null,
});

const isOpen = ref<boolean>(false);

const context = ref<AIContext>(createInitialContext());

export function resetAIState(): void {
    isOpen.value = false;
    context.value = createInitialContext();
}

registerSessionCleanup(resetAIState);

export function useAI() {
    const toggle = (): void => {
        isOpen.value = !isOpen.value;
    };

    const open = (): void => {
        isOpen.value = true;
    };

    const close = (): void => {
        isOpen.value = false;
    };

    const setContext = (newContext: Partial<AIContext>): void => {
        context.value = { ...context.value, ...newContext };
    };

    return {
        isOpen,
        toggle,
        open,
        close,
        context,
        setContext
    };
}
