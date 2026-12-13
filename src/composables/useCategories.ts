import { ref, computed } from 'vue';
import { useResource } from './useResource';
import { useI18n } from '@/composables/useI18n';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { extractErrorMessage } from '@/utils/api-helpers';
import { registerSessionCleanup } from '@/utils/session-cleanup';
import { API } from '@/utils/constants';

/** 分类节点 */
export interface CategoryNode {
  [key: string]: unknown;
  id: string;
  name: string;
  parent_id: string | null;
  sort_order: number;
  created_at: number;
  product_count?: number;
  children?: CategoryNode[];
}

/** 创建/更新分类载荷 */
export interface CategoryPayload {
  name: string;
  parent_id?: string | null;
  sort_order?: number;
}

// 共享模块级分类态：商品管理树、新建商品表单与筛选器共用单一真源，登出时自动清理
const sharedCategories = ref<CategoryNode[]>([]);
const sharedTree = ref<CategoryNode[]>([]);
let categoriesReqId = 0;
let treeReqId = 0;

export function resetCategoriesState(): void {
  categoriesReqId += 1;
  treeReqId += 1;
  sharedCategories.value = [];
  sharedTree.value = [];
}

registerSessionCleanup(resetCategoriesState);

export function useCategories() {
  const { t } = useI18n();
  const { publishDomainRefresh } = useAppRefreshBus();
  const resource = useResource<CategoryNode>(API.MANAGE_CATEGORIES);
  const categories = sharedCategories;
  const tree = sharedTree;
  const loading = ref(false);
  const error = ref<string | null>(null);

  /**
   * 获取所有分类（扁平列表，含商品数量）
   */
  const loadCategories = async () => {
    const reqId = ++categoriesReqId;
    loading.value = true;
    error.value = null;
    try {
      const res = await resource.rawRequest('', { cache: 'no-store' });
      if (reqId !== categoriesReqId) return;
      if (res.success) {
        categories.value = (res.data as CategoryNode[]) || [];
      } else {
        error.value = res.error || t('category.loadFailed', '加载分类失败');
      }
    } catch (e: unknown) {
      if (reqId !== categoriesReqId) return;
      error.value = extractErrorMessage(e, t('category.loadFailed', '加载分类失败'));
    } finally {
      if (reqId === categoriesReqId) {
        loading.value = false;
      }
    }
  };

  /**
   * 获取分类树结构
   */
  const loadTree = async () => {
    const reqId = ++treeReqId;
    loading.value = true;
    error.value = null;
    try {
      const res = await resource.rawRequest('?mode=tree', { cache: 'no-store' });
      if (reqId !== treeReqId) return;
      if (res.success) {
        tree.value = (res.data as CategoryNode[]) || [];
      } else {
        error.value = res.error || t('category.loadTreeFailed', '加载分类树失败');
      }
    } catch (e: unknown) {
      if (reqId !== treeReqId) return;
      error.value = extractErrorMessage(e, t('category.loadTreeFailed', '加载分类树失败'));
    } finally {
      if (reqId === treeReqId) {
        loading.value = false;
      }
    }
  };

  const syncAllViewsAfterMutation = async () => {
    await Promise.all([loadCategories(), loadTree()]);
    publishDomainRefresh('categories');
  };

  /**
   * 创建分类
   */
  const createCategory = async (payload: CategoryPayload): Promise<CategoryNode | null> => {
    error.value = null;
    try {
      const res = await resource.rawRequest('', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (res.success) {
        await syncAllViewsAfterMutation();
        return res.data as CategoryNode;
      }
      error.value = res.error || t('category.createFailed', '创建分类失败');
      return null;
    } catch (e: unknown) {
      error.value = extractErrorMessage(e, t('category.createFailed', '创建分类失败'));
      return null;
    }
  };

  /**
   * 更新分类
   */
  const updateCategory = async (id: string, payload: Partial<CategoryPayload>): Promise<boolean> => {
    error.value = null;
    try {
      const res = await resource.rawRequest(`/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      if (res.success) {
        await syncAllViewsAfterMutation();
        return true;
      }
      error.value = res.error || t('category.updateFailed', '更新分类失败');
      return false;
    } catch (e: unknown) {
      error.value = extractErrorMessage(e, t('category.updateFailed', '更新分类失败'));
      return false;
    }
  };

  /**
   * 删除分类
   */
  const deleteCategory = async (id: string): Promise<boolean> => {
    error.value = null;
    try {
      const res = await resource.rawRequest(`/${id}`, {
        method: 'DELETE',
      });
      if (res.success) {
        await syncAllViewsAfterMutation();
        return true;
      }
      error.value = res.error || t('category.deleteFailed', '删除分类失败');
      return false;
    } catch (e: unknown) {
      error.value = extractErrorMessage(e, t('category.deleteFailed', '删除分类失败'));
      return false;
    }
  };

  /**
   * 构建分类选项列表（用于下拉选择器，带缩进）
   */
  const categoryOptions = computed(() => {
    const options: { value: string; name: string; label: string; level: number }[] = [];
    const walk = (nodes: CategoryNode[], level: number) => {
      for (const node of nodes) {
        options.push({
          value: node.id,
          name: node.name,
          label: `${'  '.repeat(level)}${node.name}`,
          level,
        });
        if (node.children && node.children.length > 0) {
          walk(node.children, level + 1);
        }
      }
    };
    walk(tree.value, 0);
    return options;
  });

  return {
    categories,
    tree,
    loading,
    error,
    categoryOptions,
    loadCategories,
    loadTree,
    createCategory,
    updateCategory,
    deleteCategory,
  };
}
