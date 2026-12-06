import type { IsoDate } from "#data/types.ts";

export interface CostRow {
  from: IsoDate;
  to: IsoDate | null;
  commissionRate: number;
  commissionMinCny: number;
  stampDutySellRate: number;
  transferFeeRate: number;
  source: string;
}

export class MissingCostModelError extends Error {}

const COMMISSION_SOURCE = "paper assumption";
// Official announcements are cited by name; the URLs were not fetched or verified by the implementer.
const STAMP_FULL = "stamp duty 0.1% sell side (long-standing rate; unchanged until 财政部 税务总局公告2023年第39号)";
const STAMP_HALF = "stamp duty halved to 0.05% from 2023-08-28 (财政部 税务总局公告2023年第39号)";
const TRANSFER_OLD = "transfer fee 0.002% (pre-2022-04-29 rate)";
const TRANSFER_NEW = "transfer fee cut to 0.001% from 2022-04-29 (中国结算 announcement)";

// id "cn-a-2015-08"
export const COST_TABLE_CN_A: readonly CostRow[] = [
  { from: "2015-08-01", to: "2022-04-28", commissionRate: 0.00025, commissionMinCny: 5, stampDutySellRate: 0.001, transferFeeRate: 0.00002, source: `${COMMISSION_SOURCE}; ${STAMP_FULL}; ${TRANSFER_OLD}` },
  { from: "2022-04-29", to: "2023-08-27", commissionRate: 0.00025, commissionMinCny: 5, stampDutySellRate: 0.001, transferFeeRate: 0.00001, source: `${COMMISSION_SOURCE}; ${STAMP_FULL}; ${TRANSFER_NEW}` },
  { from: "2023-08-28", to: null, commissionRate: 0.00025, commissionMinCny: 5, stampDutySellRate: 0.0005, transferFeeRate: 0.00001, source: `${COMMISSION_SOURCE}; ${STAMP_HALF}; ${TRANSFER_NEW}` },
];

export function costRowFor(date: IsoDate): CostRow {
  for (const row of COST_TABLE_CN_A) {
    if (date >= row.from && (row.to === null || date <= row.to)) return row;
  }
  throw new MissingCostModelError(`no cost model covers ${date}`);
}

function commissionRate(row: CostRow, notionalCny: number): number {
  return Math.max(row.commissionRate * notionalCny, row.commissionMinCny) / notionalCny;
}

export function buyCostRate(date: IsoDate, notionalCny: number): number {
  const row = costRowFor(date);
  return commissionRate(row, notionalCny) + row.transferFeeRate;
}

export function sellCostRate(date: IsoDate, notionalCny: number): number {
  const row = costRowFor(date);
  return commissionRate(row, notionalCny) + row.transferFeeRate + row.stampDutySellRate;
}
