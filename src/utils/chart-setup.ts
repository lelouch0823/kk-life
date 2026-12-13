/**
 * Chart.js tree-shakeable 导入配置
 * 统一注册 Dashboard.vue、Stats.vue、StatusChartModal.vue 及 AppChart 使用的组件，避免全量导入 (~200KB)
 */
import {
  Chart,
  type ChartComponentLike,
  LineController,
  DoughnutController,
  PieController,
  BarController,
  LineElement,
  PointElement,
  ArcElement,
  BarElement,
  LinearScale,
  CategoryScale,
  Filler,
  Tooltip,
  Legend,
} from 'chart.js';

const components: ChartComponentLike[] = [
  LineController,
  DoughnutController,
  PieController,
  BarController,
  LineElement,
  PointElement,
  ArcElement,
  BarElement,
  LinearScale,
  CategoryScale,
  Filler,
  Tooltip,
  Legend,
];

Chart.register(...components);

export { Chart };
