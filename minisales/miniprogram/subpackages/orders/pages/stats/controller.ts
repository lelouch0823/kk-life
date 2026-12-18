import type { SalesStatsData } from '../../../../services/sales/profile';

export type StatsRangeDays = 7 | 14 | 30;

export interface TrendBarItem {
  date: string;
  shortDate: string;
  count: number;
  heightPct: number;
  isPeak: boolean;
  showLabel: boolean;
}

export interface StatsChartView {
  rangeDays: StatsRangeDays;
  periodTotal: number;
  dailyAverage: string;
  peakCount: number;
  peakDate: string;
  bars: TrendBarItem[];
}

export function buildStatsChartView(
  stats: SalesStatsData,
  rangeDays: StatsRangeDays
): StatsChartView {
  const sliced = stats.monthlyTrend.slice(-rangeDays);
  const periodTotal = sliced.reduce((sum, item) => sum + item.count, 0);
  const dailyAverage = sliced.length > 0 ? (periodTotal / sliced.length).toFixed(1) : '0.0';

  let peakCount = 0;
  let peakDate = '';
  for (const item of sliced) {
    if (item.count > peakCount) {
      peakCount = item.count;
      peakDate = item.shortDate;
    }
  }

  const labelInterval = rangeDays === 7 ? 1 : rangeDays === 14 ? 3 : 6;
  const bars: TrendBarItem[] = sliced.map((item, idx) => ({
    date: item.date,
    shortDate: item.shortDate,
    count: item.count,
    heightPct: peakCount > 0 ? Math.max(item.count > 0 ? 12 : 4, Math.round((item.count / peakCount) * 100)) : 4,
    isPeak: peakCount > 0 && item.count === peakCount,
    showLabel: idx === 0 || idx === sliced.length - 1 || idx % labelInterval === 0,
  }));

  return {
    rangeDays,
    periodTotal,
    dailyAverage,
    peakCount,
    peakDate,
    bars,
  };
}
