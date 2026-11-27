export type IsoDate = string; // "YYYY-MM-DD"
export type Code = string; // "sh600000" | "sz000001"
export type Board = "MAIN" | "CHINEXT" | "STAR" | "BSE" | "INDEX" | "OTHER";
export type BarStatus = "TRADED" | "SUSPENDED";
export type AvailabilityBasis = "BACKFILL" | "LIVE_RECEIPT" | "SYNTHETIC";

export interface DailyBar {
  code: Code;
  date: IsoDate;
  open: number;
  high: number;
  low: number;
  close: number;
  preclose: number; // 分
  volume: number; // 股
  amount: number; // 分
  status: BarStatus;
  riskWarning: boolean | null; // null = 未知
}

export interface Security {
  code: Code;
  kind: "STOCK" | "INDEX";
  listDate: IsoDate;
  delistDate: IsoDate | null;
}
