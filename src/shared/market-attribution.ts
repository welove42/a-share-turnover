export type AttributionIndex = 'sh000001' | 'sh000300' | `sz${'399001' | '399006'}`;
export type AttributionPeriod = 'day' | '5m' | '30m';

export interface AttributionStock {
  symbol: string;
  name: string;
  /** 行情提供方的实际时间戳（毫秒）。 */
  quoteTime?: number;
  weightPercent: number;
  changePercent: number;
  points: number;
}

export interface AttributionGroup {
  name: string;
  points: number;
  weightPercent: number;
  count: number;
  stocks: AttributionStock[];
}

export interface AttributionSnapshot {
  index: AttributionIndex;
  indexName: string;
  period: AttributionPeriod;
  tradeDate: string;
  asOf: number;
  fromTime: number | null;
  indexPrice: number;
  indexPoints: number;
  indexPercent: number;
  weightDate: string | null;
  weightSource: string;
  quoteSource: string;
  estimated: boolean;
  coverageWeightPercent: number | null;
  coverageCount: number;
  missingConceptSymbols?: string[];
  missingConceptCount?: number;
  totalCount: number;
  calculatedPoints: number;
  residualPoints: number;
  groups: AttributionGroup[];
  concepts: AttributionGroup[];
  availablePeriods: Record<AttributionPeriod, boolean>;
  freshnessWarning?: string;
  referenceWarning?: string;
  note: string;
}
