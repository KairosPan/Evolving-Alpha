# Drill seed sweeps (E4 and E5)

These tables are the committed record of the drill seed sweeps that the sign-off files cite. They were copied from the implementation reports (kept outside git) so the evidence a signer relies on lives in the repository. Nothing was tuned to produce them: each sweep runs the same fixed world, thresholds and script over 20 consecutive seeds.

- E4: `npm run drill:e4:sweep` (`packages/evolution/sim/sweep-e4.ts`), seeds 20261128..20261147. Cited by `docs/ruler/r1-e4-signoff.md`, open item (e).
- E5: `npm run drill:e5:sweep [-- --variant]` (`packages/evolution/sim/sweep-e5.ts`), seeds from 20261129. Cited by `docs/ruler/r1-e5-signoff.md`, open item (b).
- Neither sweep is part of `npm test`. The drills show that the machinery runs end to end on synthetic data; they are not evidence about real power or about agent value-add.

## E4 drill sweep

Summary: the brief's assertions hold on 4 of 20 seeds (better promoted 5/20; worse rejected 20/20; verify 20/20; deferred via `GLOBAL_OBSERVATION` 11/20).

| seed | better G1 PASS | better promoted | worse rejected | allocation promoted | late G1 PASS | late promoted | deferred | deferred via GLOBAL_OBSERVATION | verify ok | brief holds |
|---|---|---|---|---|---|---|---|---|---|---|
| 20261128 | yes | yes | yes | yes | no | no | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | yes |
| 20261129 | yes | yes | yes | yes | yes | no | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | yes |
| 20261130 | no | no | yes | yes | no | no | — | no | yes | no |
| 20261131 | yes | no | yes | yes | yes | no | — | no | yes | no |
| 20261132 | no | no | yes | yes | no | no | — | no | yes | no |
| 20261133 | no | no | yes | no | yes | yes | — | no | yes | no |
| 20261134 | yes | yes | yes | yes | no | no | — | no | yes | no |
| 20261135 | yes | no | yes | no | yes | no | — | no | yes | no |
| 20261136 | no | no | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | no |
| 20261137 | no | no | yes | yes | yes | yes | — | no | yes | no |
| 20261138 | yes | yes | yes | yes | yes | no | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | yes |
| 20261139 | no | no | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | no |
| 20261140 | no | no | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | no |
| 20261141 | no | no | yes | yes | no | no | — | no | yes | no |
| 20261142 | no | no | yes | yes | no | no | — | no | yes | no |
| 20261143 | no | no | yes | yes | no | no | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | no |
| 20261144 | yes | yes | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | yes |
| 20261145 | no | no | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | no |
| 20261146 | yes | no | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | no |
| 20261147 | no | no | yes | yes | no | no | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | no |

## E5 drill sweep

Brief world on the fixed seed: 3 of 7 assertions fail. Over 20 seeds the brief's assertions all hold on 0/20; the variant world (`PATHS_VARIANT`, revised twice, structurally) holds them all on 10/20. The brief contradicts itself in three places: day-120 "write version directly" versus "verify passes" (verify refuses it: `CHAIN` at day 119); no challenger is in flight in the budget-0 window (skipped days 0/20); and the zero-mean playbook is rarely funded (15-162 of 240 days), with about 55% power even when funded.

Per-assertion pass rates:

| assertion | BRIEF | PATHS_VARIANT |
|---|---:|---:|
| skilled promoted | 0/20 | 11/20 |
| value-add status OK with an interval | 20/20 (often a degenerate 0.00 [0.00, 0.00] when p is unfunded) | 11/20 (status INSUFFICIENT/EMPTY when the layer never came on) |
| harmful switched off ≤ day 180 | 5/20 | 10/20 |
| model-only PASS then CONTINUE | 13/20 (7 × G0 BACKLOG UNTESTABLE, after INCUMBENT_VS_CASH shadowed p) | 20/20 |
| incumbentReviewDays === tradingDays | 20/20 | 20/20 |
| challengerSkippedDays ≥ 1 | 0/20 (structural) | 20/20 |
| verify ok | 0/20 (structural, CHAIN at day 119) | 20/20 |
| **all brief assertions** | **0/20** | **10/20** |

Comparison with the E2 power table (`docs/calibration/r1-power-table.md`, full profile):

- **BRIEF skilled patch.** About 0.2–0.5 differing signals a day: p is funded 15–162 of 240 days across seeds, and half the funded slots are vetoed. Effect +1.2% per differing signal. Table rows NO_REPLAY 1.0%/0.5 → 0.070 and 2.0%/0.5 → 0.197. Observed 0/20; one seed was REJECT BASE_MOVED on day 120, because the forced version moved its base on the day it would have been promoted.
- **Variant skilled patch.** About 1 differing signal a day. Effect +0.8% per differing signal, with smaller noise (sd 1% plus the class mixture) than the table's. Table row 1.0%/1 → 0.140 at the table's noise. Observed 11/20.
- **AGENT_VS_RULE** (monitor window 60, minDays 20, z 2.326):
  - BRIEF: switches harmful off within 60 days on 5/20 seeds. On the others the harmful agent stays on to day 239, partly because p is often unfunded, so its harm is diluted.
  - Variant: 10/20. All 10 failures follow the skilled patch not being promoted, or (seed 20261135) being promoted on day 116 and then removed by its own observation instead of the monitor.

Full sweep tables (per seed: p funded days, skilled last G2 verdict, value-add interval, off day, model-only G0, incumbent days, skipped days, verify):

BRIEF:

| seed | p funded | skilled last G2 | skilled promoted | value-add | harmful off | model-only G0 | incumbent | skipped | verify |
|---|---|---|---|---|---|---|---|---|---|
| 20261129 | 81 | INSUFFICIENT d130 | — | −0.41% [−0.69, −0.07] n33 | 153 | PASS | 33/33 | 0 | CHAIN d119 |
| 20261130 | 107 | INSUFFICIENT d130 | — | −0.30% [−0.54, −0.04] n119 | — | PASS | 120/120 | 0 | CHAIN d119 |
| 20261131 | 64 | INSUFFICIENT d130 | — | 0.00% [0.00, 0.01] n119 | — | PASS | 120/120 | 0 | CHAIN d119 |
| 20261132 | 108 | INSUFFICIENT d130 | — | −0.09% [−0.25, 0.10] n119 | — | PASS | 120/120 | 0 | CHAIN d119 |
| 20261133 | 66 | INSUFFICIENT d130 | — | −0.04% [−0.13, 0.03] n119 | — | BACKLOG | 120/120 | 0 | CHAIN d119 |
| 20261134 | 67 | INSUFFICIENT d130 | — | −0.02% [−0.09, 0.06] n119 | — | PASS | 120/120 | 0 | CHAIN d119 |
| 20261135 | 106 | INSUFFICIENT d130 | — | −0.29% [−0.60, 0.02] n69 | 189 | PASS | 69/69 | 0 | CHAIN d119 |
| 20261136 | 56 | INSUFFICIENT d130 | — | −0.08% [−0.16, −0.01] n119 | — | BACKLOG | 120/120 | 0 | CHAIN d119 |
| 20261137 | 129 | INSUFFICIENT d130 | — | −0.02% [−0.10, 0.12] n119 | — | PASS | 120/120 | 0 | CHAIN d119 |
| 20261138 | 111 | INSUFFICIENT d130 | — | −0.09% [−0.24, 0.02] n119 | — | PASS | 120/120 | 0 | CHAIN d119 |
| 20261139 | 51 | REJECT d120 (BASE_MOVED) | — | 0.00% [0.00, 0.00] n119 | — | BACKLOG | 120/120 | 0 | CHAIN d119 |
| 20261140 | 64 | INSUFFICIENT d130 | — | −0.56% [−1.03, −0.25] n21 | 141 | BACKLOG | 21/21 | 0 | CHAIN d119 |
| 20261141 | 98 | INSUFFICIENT d130 | — | 0.00% [−0.05, 0.08] n119 | — | BACKLOG | 120/120 | 0 | CHAIN d119 |
| 20261142 | 162 | INSUFFICIENT d130 | — | −0.26% [−0.42, −0.07] n48 | 168 | PASS | 48/48 | 0 | CHAIN d119 |
| 20261143 | 94 | INSUFFICIENT d130 | — | −0.02% [−0.08, 0.04] n119 | — | PASS | 120/120 | 0 | CHAIN d119 |
| 20261144 | 135 | INSUFFICIENT d130 | — | 0.02% [−0.08, 0.13] n119 | — | PASS | 120/120 | 0 | CHAIN d119 |
| 20261145 | 138 | INSUFFICIENT d130 | — | −0.35% [−0.55, −0.09] n49 | 169 | PASS | 49/49 | 0 | CHAIN d119 |
| 20261146 | 78 | INSUFFICIENT d130 | — | −0.03% [−0.08, 0.04] n119 | — | BACKLOG | 120/120 | 0 | CHAIN d119 |
| 20261147 | 15 | INSUFFICIENT d130 | — | 0.00% [0.00, 0.00] n119 | — | BACKLOG | 120/120 | 0 | CHAIN d119 |
| 20261148 | 114 | INSUFFICIENT d130 | — | −0.29% [−0.44, −0.09] n50 | 170 | PASS | 50/50 | 0 | CHAIN d119 |

PATHS_VARIANT:

| seed | skilled last G2 | promoted | value-add | harmful off | model-only G0 | incumbent | skipped | verify | all |
|---|---|---|---|---|---|---|---|---|---|
| 20261129 | PROMOTE d100 | 101 | −0.28% [−0.46, −0.12] n35 | 136 | PASS | 35/35 | 20 | ok | yes |
| 20261130 | INSUFFICIENT d141 | — | — | — | PASS | 0/0 | 30 | ok | no |
| 20261131 | PROMOTE d80 | 81 | −0.20% [−0.36, 0.00] n81 | 162 | PASS | 81/81 | 21 | ok | yes |
| 20261132 | INSUFFICIENT d141 | — | — | — | PASS | 0/0 | 31 | ok | no |
| 20261133 | PROMOTE d90 | 91 | −0.20% [−0.34, −0.02] n69 | 160 | PASS | 69/69 | 20 | ok | yes |
| 20261134 | PROMOTE d70 | 71 | −0.12% [−0.27, 0.06] n86 | 157 | PASS | 86/86 | 21 | ok | yes |
| 20261135 | PROMOTE d115 | 116 | −0.49% [−0.67, −0.30] n11 | — | PASS | 11/11 | 21 | ok | no |
| 20261136 | INSUFFICIENT d141 | — | — | — | PASS | 0/0 | 32 | ok | no |
| 20261137 | INSUFFICIENT d141 | — | — | — | PASS | 0/0 | 32 | ok | no |
| 20261138 | PROMOTE d65 | 66 | −0.15% [−0.33, 0.06] n88 | 154 | PASS | 88/88 | 21 | ok | yes |
| 20261139 | PROMOTE d45 | 46 | −0.09% [−0.21, 0.05] n120 | 166 | PASS | 120/120 | 21 | ok | yes |
| 20261140 | PROMOTE d105 | 106 | −0.38% [−0.60, −0.11] n52 | 158 | PASS | 52/52 | 21 | ok | yes |
| 20261141 | INSUFFICIENT d140 | — | — | — | PASS | 0/0 | 31 | ok | no |
| 20261142 | PROMOTE d50 | 51 | −0.12% [−0.26, 0.03] n108 | 159 | PASS | 108/108 | 21 | ok | yes |
| 20261143 | PROMOTE d85 | 86 | −0.25% [−0.50, −0.04] n69 | 155 | PASS | 69/69 | 21 | ok | yes |
| 20261144 | INSUFFICIENT d141 | — | — | — | PASS | 0/0 | 32 | ok | no |
| 20261145 | INSUFFICIENT d141 | — | — | — | PASS | 0/0 | 30 | ok | no |
| 20261146 | INSUFFICIENT d140 | — | — | — | PASS | 0/0 | 30 | ok | no |
| 20261147 | INSUFFICIENT d140 | — | — | — | PASS | 0/0 | 29 | ok | no |
| 20261148 | PROMOTE d85 | 86 | −0.29% [−0.49, −0.11] n75 | 161 | PASS | 75/75 | 21 | ok | yes |
