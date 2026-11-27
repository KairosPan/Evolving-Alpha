# baostock spike (Task 15, Step 1)

Run on 2026-11-27 with `uv run --with baostock python ...`, `baostock==0.9.4`, `login()` succeeded, all queries
used `adjustflag="3"` (unadjusted) and fields
`date,code,open,high,low,close,preclose,volume,amount,tradestatus,isST`.

Gate result: PASS. baostock is reachable and returns `tradestatus`, `isST` and `preclose`.

## Samples (raw, public market data)

Ordinary main-board stock `sh.600000`, 2025-03-03 .. 2025-03-07:

```
['2025-03-03','sh.600000','10.1900','10.2200','10.0800','10.1500','10.1700','43010899','436849849.8500','1','0']
['2025-03-04','sh.600000','10.1000','10.1900','10.1000','10.1000','10.1500','29769782','301634439.3500','1','0']
['2025-03-05','sh.600000','10.1400','10.2600','10.0500','10.2500','10.1000','41686357','424730035.9800','1','0']
['2025-03-06','sh.600000','10.2500','10.2600','10.0800','10.1300','10.2500','43499424','441681583.7600','1','0']
['2025-03-07','sh.600000','10.1500','10.1900','10.0600','10.1400','10.1300','37005882','374991809.2300','1','0']
```

Suspended in 2025, `sh.600058` (last traded day, then two suspended days):

```
['2025-12-29','sh.600058','10.4700','11.5200','10.3800','11.5200','10.4700','64083638','725384901.1400','1','0']
['2025-12-30','sh.600058','11.5200','11.5200','11.5200','11.5200','11.5200','','','0','0']
['2025-12-31','sh.600058','11.5200','11.5200','11.5200','11.5200','11.5200','','','0','0']
```

Risk warning in 2025, `sh.600079` (flag turns on 2025-12-16; 12 flagged rows; across 243 rows the values are `0` and `1`):

```
['2025-12-15','sh.600079','18.1500','18.1500','18.1500','18.1500','18.1500','','','0','0']
['2025-12-16','sh.600079','17.2400','17.2400','17.2400','17.2400','18.1500','22831900','393621956.0000','1','1']
['2025-12-17','sh.600079','16.7300','18.1000','16.7300','18.1000','17.2400','124663015','2172706467.3000','1','1']
```

Ex-dividend, `sh.600000` (10派4.1元, `dividOperateDate` 2025-07-16, record date 2025-07-15):

```
['2025-07-14','sh.600000','13.7500','14.1500','13.7500','14.1100','13.8000','114977276','1614456120.9400','1','0']
['2025-07-15','sh.600000','14.1500','14.2000','13.8300','13.9300','14.1100','76673245','1073790980.7800','1','0']
['2025-07-16','sh.600000','13.5400','13.6000','13.2600','13.4800','13.5200','81426935','1092141761.0300','1','0']
['2025-07-17','sh.600000','13.4800','13.5800','13.4000','13.4400','13.4800','47080750','633619314.8800','1','0']
['2025-07-18','sh.600000','13.4700','13.6500','13.3900','13.4600','13.4400','56174733','758987555.4600','1','0']
```

Indices (price fields carry 4 decimals; volume and amount are filled), 2025-03-03, `sh.000001`:
`['2025-03-03','sh.000001','3328.3955','3349.0169','3304.5931','3316.9253','3320.8973','50241786200','643980682981.8000','1','0']`.
`sz.399001`, `sz.399006` and `sh.000300` have the same shape.

Calendar: `query_trade_dates` returns fields `calendar_date,is_trading_day`, one row per calendar day
(`['2025-01-01','0']`, `['2025-01-02','1']`, ...).

`query_stock_basic()` fields `code,code_name,ipoDate,outDate,type,status`; e.g.
`['sh.600000','浦发银行','1999-11-10','','1','1']`. It returns 9062 rows. There are no `bj.` codes in it.

## Findings

1. Suspended days DO return a row. `tradestatus` is `0`; in the samples open/high/low/close/preclose are all
   filled with the last close (not empty), while `volume` and `amount` are empty strings. The ingestion still handles
   empty price fields (spec rule: fall back to the last close, volume 0) in case the source blanks them.
2. `isST` varies by date: `sh.600079` is `0` through 2025-12-15 and `1` from 2025-12-16.
   A delisting-day row of `sh.600070` flips back to `0` on its `outDate`.
3. `preclose` on an ex-dividend day is the exchange reference price: `sh.600000` closed 13.93 on 2025-07-15 and the
   2025-07-16 row has `preclose` 13.52 (13.93 minus 0.41 cash dividend), not the previous close.
4. Delisted stocks ARE in `query_stock_basic()` with `outDate` (1212 rows have an `outDate`; 54 stocks, type `1`,
   with `outDate` >= 2025-01-01, e.g. `sh.600070` out 2025-04-30, `sh.600083` out 2025-03-05). Their history stays
   queryable up to `outDate`, with the final days suspended.

Other observations used by the ingestion: `type` `1` is stock, `2` is index; the four required indices
(`sh.000001`, `sz.399001`, `sz.399006`, `sh.000300`) are present with `status` `1`. Rows exist only for days a code
exists; no rows for a not-yet-listed code.
