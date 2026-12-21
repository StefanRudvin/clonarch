import React from 'react';
import SpendingBreakdown from './SpendingBreakdown';
import TrendsOverview from './TrendsOverview';
import './trends.css';

export type InsightsSubTab = 'breakdown' | 'trends';

type Category = { id: string; name: string };

export default function InsightsView({
  month,
  basis,
  revision,
  load,
  categories,
  onUpdateItem,
  subTab,
  onSubTabChange,
}: {
  month: string;
  basis: 'actual' | 'normalized';
  revision: number;
  load: (path: string, options?: RequestInit) => Promise<any>;
  categories?: Category[];
  onUpdateItem?: (
    itemId: string,
    patch: { category_id?: string | null; spend_type?: 'regular' | 'exceptional' },
  ) => Promise<void>;
  subTab: InsightsSubTab;
  onSubTabChange: (tab: InsightsSubTab) => void;
}) {
  return (
    <div className="insights-workspace">
      <div className="insights-subnav-row">
        <div className="insights-subnav" role="group" aria-label="Insights view">
          <button
            type="button"
            className={subTab === 'breakdown' ? 'is-active' : undefined}
            aria-pressed={subTab === 'breakdown'}
            onClick={() => onSubTabChange('breakdown')}
          >
            Breakdown
          </button>
          <button
            type="button"
            className={subTab === 'trends' ? 'is-active' : undefined}
            aria-pressed={subTab === 'trends'}
            onClick={() => onSubTabChange('trends')}
          >
            Trends
          </button>
        </div>
      </div>

      {subTab === 'breakdown' ? (
        <SpendingBreakdown
          month={month}
          basis={basis}
          revision={revision}
          load={load}
          categories={categories}
          onUpdateItem={onUpdateItem}
        />
      ) : (
        <TrendsOverview
          month={month}
          basis={basis}
          revision={revision}
          load={load}
          categories={categories}
          onUpdateItem={onUpdateItem}
        />
      )}
    </div>
  );
}
