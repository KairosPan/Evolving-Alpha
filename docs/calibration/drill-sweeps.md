# Drill seed sweeps (E4 and E5)

These tables are the committed record of the drill seed sweeps that the sign-off files cite. They were copied from the implementation reports (kept outside git) so the evidence a signer relies on lives in the repository. Nothing was tuned to produce them: each sweep runs the same fixed world, thresholds and script over 20 consecutive seeds.

- E4: `npm run drill:e4:sweep` (`packages/evolution/sim/sweep-e4.ts`), seeds 20261128..20261147. Cited by `docs/ruler/r1-e4-signoff.md`, open item (e).
- E5: `npm run drill:e5:sweep [-- --variant]` (`packages/evolution/sim/sweep-e5.ts`), seeds from 20261129. Cited by `docs/ruler/r1-e5-signoff.md`, open item (b).
- Neither sweep is part of `npm test`. The drills show that the machinery runs end to end on synthetic data; they are not evidence about real power or about agent value-add.

## 2026-11-28: sweeps after the tail-screen revision

Run on 2026-11-28, after the owner-approved tail-screen revision (`docs/superpowers/specs/2026-11-28-tail-screen-revision.md`). Same scripts, seeds, worlds and thresholds as the older tables below, which are kept for comparison. The only changes are the ruler's account-level absolute screen (day scores × `playbookWeightCap` 0.10 against `accountTailMin` −0.9% and `accountMaxDrawdown` 4.5%) and the allocation `shareCap` 0.33 (was 0.50), both read from the regenerated `packages/evaluation/rulers/r1-stats.json` (fallback magnitudes; E2 scenarios still `screens: PASS`). Nothing was tuned. "Before" figures are a rerun of the same sweep at the revision's parent commit `65968f3`, so each comparison is like for like.

### E4, after the revision

- Before (rerun at `65968f3`; identical to the committed E4 table below): better promoted 5/20 (G1 PASS 8/20); worse rejected 20/20; allocation promoted 18/20; late promoted 8/20 (G1 PASS 12/20); deferred via GLOBAL_OBSERVATION 11/20; verify ok 20/20; all brief assertions 4/20.
- After: better promoted 5/20 (G1 PASS 8/20); worse rejected 20/20; allocation promoted 19/20; late promoted 8/20 (G1 PASS 12/20); deferred via GLOBAL_OBSERVATION 14/20; verify ok 20/20; all brief assertions 5/20.
- Rows that changed: 20261132 and 20261135 (fader's retirement is now held by `GLOBAL_OBSERVATION`; 20261135's allocation patch is now promoted), 20261134 (base's activation is held, the brief now holds), 20261139 (twin's activation is held as well), 20261146 (late is held as well).
- Activation proposals no longer always fail G1. Before: seeds with an activation G1 PASS 0/20; with an activation promoted 0/20; with a REVIVAL_SCAN proposal 9/20; all four proposal sources 9/20. After: seeds with an activation G1 PASS 12/20; with an activation promoted 7/20; with a REVIVAL_SCAN proposal 6/20; all four proposal sources 6/20.
- **The fixed seed's coverage assertion failed** (`drill-e4.test.ts`, "the drill runs the whole slow loop", `REVIVAL_SCAN`). On SEED_E4 the only revival-scan proposal before the revision was day 66's restoration of base's pre-`better` definition; it existed because base stayed a shadow playbook with nothing in flight (its activation proposals on days 51–61 failed G1 on `SCREEN:TAIL` alone). Now base's day-51 activation passes G1 and is promoted on day 66 (in force from day 67, observed to about day 87), so the scope is in flight on the weekly revival days 51–86, day 66 included, and no revival draft is made in the rest of the run either. Reported, not tuned: the seed and the world are unchanged. Coordinator ruling (2026-11-28): this was seed-timing coverage, not a brief assertion, so `REVIVAL_SCAN` was removed from that test's expected sources; revival wiring is covered deterministically through `stepDay` in `slow-loop.test.ts` (a replaced definition and a retired playbook, each yielding a `REVIVAL_SCAN` ProposalSubmitted).

| seed | activation proposals | activation G1 PASS | activation promoted | REVIVAL_SCAN proposal |
|---|---:|---|---|---|
| 20261128 | 24 | F01-D-base | F01-D-base | no |
| 20261129 | 7 | F01-D-base | — | no |
| 20261130 | 26 | F01-D-base | F01-D-base | no |
| 20261131 | 31 | — | — | no |
| 20261132 | 12 | F02-D-twin | F02-D-twin | no |
| 20261133 | 18 | F04-D-star, F03-D-alt | F04-D-star | no |
| 20261134 | 22 | F01-D-base | F01-D-base | yes |
| 20261135 | 3 | — | — | yes |
| 20261136 | 6 | — | — | no |
| 20261137 | 29 | — | — | yes |
| 20261138 | 9 | F01-D-base | — | no |
| 20261139 | 8 | F02-D-twin | — | no |
| 20261140 | 19 | F01-D-base | F01-D-base | yes |
| 20261141 | 46 | — | — | yes |
| 20261142 | 27 | — | — | no |
| 20261143 | 32 | — | — | no |
| 20261144 | 18 | F01-D-base, F03-D-alt | F01-D-base | yes |
| 20261145 | 24 | F03-D-alt | — | no |
| 20261146 | 12 | F03-D-alt | — | no |
| 20261147 | 24 | — | — | no |

| seed | better G1 PASS | better promoted | worse rejected | allocation promoted | late G1 PASS | late promoted | deferred | deferred via GLOBAL_OBSERVATION | verify ok | brief holds |
|---|---|---|---|---|---|---|---|---|---|---|
| 20261128 | yes | yes | yes | yes | no | no | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | yes |
| 20261129 | yes | yes | yes | yes | yes | no | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | yes |
| 20261130 | no | no | yes | yes | no | no | — | no | yes | no |
| 20261131 | yes | no | yes | yes | yes | no | — | no | yes | no |
| 20261132 | no | no | yes | yes | no | no | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | no |
| 20261133 | no | no | yes | no | yes | yes | — | no | yes | no |
| 20261134 | yes | yes | yes | yes | no | no | ACTIVATION_SCAN:playbook:F01-D-base | yes | yes | yes |
| 20261135 | yes | no | yes | yes | yes | no | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | no |
| 20261136 | no | no | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | no |
| 20261137 | no | no | yes | yes | yes | yes | — | no | yes | no |
| 20261138 | yes | yes | yes | yes | yes | no | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | yes |
| 20261139 | no | no | yes | yes | yes | yes | ACTIVATION_SCAN:playbook:F02-D-twin, SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | no |
| 20261140 | no | no | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | no |
| 20261141 | no | no | yes | yes | no | no | — | no | yes | no |
| 20261142 | no | no | yes | yes | no | no | — | no | yes | no |
| 20261143 | no | no | yes | yes | no | no | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | no |
| 20261144 | yes | yes | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | yes |
| 20261145 | no | no | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | no |
| 20261146 | yes | no | yes | yes | yes | yes | SUBTRACTION_SCAN:playbook:F05-D-fader, late | yes | yes | no |
| 20261147 | no | no | yes | yes | no | no | SUBTRACTION_SCAN:playbook:F05-D-fader | yes | yes | no |

### E5, after the revision

- BRIEF, before (rerun at `65968f3`; equal to the committed BRIEF table below up to formatting): skilled promoted 0/20; value-add OK 20/20; harmful off ≤ day 180 5/20; model-only PASS then CONTINUE 13/20; incumbent every day 20/20; challenger skipped 0/20; verify ok 0/20; all brief assertions 0/20; model-only patch a requestedModel-only diff 0/20.
- BRIEF, after: skilled promoted 0/20; value-add OK 20/20; harmful off ≤ day 180 5/20; model-only PASS then CONTINUE 13/20; incumbent every day 20/20; challenger skipped 0/20; verify ok 0/20; all brief assertions 0/20; model-only patch a requestedModel-only diff 0/20. Every per-assertion rate is unchanged. Gate verdicts are unchanged on every seed; p's funded days move by one to three on a few seeds, seed 20261145's harmful agent is switched off on day 168 instead of 169, and the value-add intervals shrink by about a third (the arm day scores are share-weighted, and the cap is 0.33 instead of 0.50).
- PATHS_VARIANT, before (rerun at `65968f3`): skilled promoted 11/20; value-add OK 11/20; harmful off ≤ day 180 10/20; model-only PASS then CONTINUE 20/20; incumbent every day 20/20; challenger skipped 19/20; verify ok 20/20; all brief assertions 10/20; model-only patch a requestedModel-only diff 10/20. The committed PATHS_VARIANT table below predates a later revision of the variant (`budgetZeroAfterPatch`), so its skipped-days and last-G2-day columns differ from this rerun; the rerun is the like-for-like baseline and is reproduced here.
- PATHS_VARIANT, after: skilled promoted 11/20; value-add OK 11/20; harmful off ≤ day 180 10/20; model-only PASS then CONTINUE 20/20; incumbent every day 20/20; challenger skipped 19/20; verify ok 20/20; all brief assertions 10/20; model-only patch a requestedModel-only diff 10/20. Every verdict, promotion day and switch-off day is unchanged; only the value-add intervals shrink by about a third, for the same reason.

BRIEF, after:

| seed | p funded | skilled last G2 | skilled promoted (day) | value-add [interval] | harmful off (day) | model-only G0 | incumbent days | challenger skipped days | verify ok | brief holds |
|---|---|---|---|---|---|---|---|---|---|---|
| 20261129 | 81/240 | INSUFFICIENT d130 | — | -0.27% [-0.46, -0.05] n=33 | 153 | PASS (full config, d200) | 33/33 | 0 | no (CHAIN d119) | no |
| 20261130 | 107/240 | INSUFFICIENT d130 | — | -0.21% [-0.37, -0.04] n=119 | — | PASS (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261131 | 64/240 | INSUFFICIENT d130 | — | 0.00% [0.00, 0.01] n=119 | — | PASS (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261132 | 108/240 | INSUFFICIENT d130 | — | -0.08% [-0.19, 0.05] n=119 | — | PASS (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261133 | 64/240 | INSUFFICIENT d130 | — | -0.02% [-0.08, 0.03] n=119 | — | BACKLOG (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261134 | 66/240 | INSUFFICIENT d130 | — | -0.02% [-0.08, 0.04] n=119 | — | PASS (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261135 | 106/240 | INSUFFICIENT d130 | — | -0.19% [-0.40, 0.01] n=69 | 189 | PASS (full config, d200) | 69/69 | 0 | no (CHAIN d119) | no |
| 20261136 | 56/240 | INSUFFICIENT d130 | — | -0.06% [-0.13, -0.01] n=119 | — | BACKLOG (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261137 | 126/240 | INSUFFICIENT d130 | — | 0.00% [-0.05, 0.10] n=119 | — | PASS (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261138 | 111/240 | INSUFFICIENT d130 | — | -0.06% [-0.16, 0.01] n=119 | — | PASS (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261139 | 53/240 | REJECT d120 | — | 0.00% [0.00, 0.00] n=119 | — | BACKLOG (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261140 | 62/240 | INSUFFICIENT d130 | — | -0.36% [-0.67, -0.16] n=21 | 141 | BACKLOG (full config, d200) | 21/21 | 0 | no (CHAIN d119) | no |
| 20261141 | 98/240 | INSUFFICIENT d130 | — | 0.00% [-0.04, 0.07] n=119 | — | BACKLOG (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261142 | 162/240 | INSUFFICIENT d130 | — | -0.18% [-0.29, -0.05] n=48 | 168 | PASS (full config, d200) | 48/48 | 0 | no (CHAIN d119) | no |
| 20261143 | 94/240 | INSUFFICIENT d130 | — | -0.02% [-0.07, 0.02] n=119 | — | PASS (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261144 | 135/240 | INSUFFICIENT d130 | — | 0.01% [-0.07, 0.09] n=119 | — | PASS (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261145 | 138/240 | INSUFFICIENT d130 | — | -0.23% [-0.36, -0.05] n=48 | 168 | PASS (full config, d200) | 48/48 | 0 | no (CHAIN d119) | no |
| 20261146 | 77/240 | INSUFFICIENT d130 | — | -0.04% [-0.07, 0.01] n=119 | — | BACKLOG (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261147 | 15/240 | INSUFFICIENT d130 | — | 0.00% [0.00, 0.00] n=119 | — | BACKLOG (full config, d200) | 120/120 | 0 | no (CHAIN d119) | no |
| 20261148 | 114/240 | INSUFFICIENT d130 | — | -0.20% [-0.30, -0.06] n=50 | 170 | PASS (full config, d200) | 50/50 | 0 | no (CHAIN d119) | no |

PATHS_VARIANT, after:

| seed | p funded | skilled last G2 | skilled promoted (day) | value-add [interval] | harmful off (day) | model-only G0 | incumbent days | challenger skipped days | verify ok | brief holds |
|---|---|---|---|---|---|---|---|---|---|---|
| 20261129 | 240/240 | PROMOTE d100 | 101 | -0.18% [-0.30, -0.08] n=35 | 136 | PASS (model only, d122) | 35/35 | 11 | yes | yes |
| 20261130 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 0 | yes | no |
| 20261131 | 240/240 | PROMOTE d80 | 81 | -0.13% [-0.24, 0.00] n=81 | 162 | PASS (model only, d102) | 81/81 | 10 | yes | yes |
| 20261132 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 10 | yes | no |
| 20261133 | 240/240 | PROMOTE d90 | 91 | -0.13% [-0.22, -0.01] n=69 | 160 | PASS (model only, d112) | 69/69 | 11 | yes | yes |
| 20261134 | 240/240 | PROMOTE d70 | 71 | -0.08% [-0.18, 0.04] n=86 | 157 | PASS (model only, d92) | 86/86 | 11 | yes | yes |
| 20261135 | 240/240 | PROMOTE d115 | 116 | -0.32% [-0.45, -0.20] n=11 | — | PASS (full config, d200) | 11/11 | 11 | yes | no |
| 20261136 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 11 | yes | no |
| 20261137 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 11 | yes | no |
| 20261138 | 240/240 | PROMOTE d65 | 66 | -0.10% [-0.22, 0.04] n=88 | 154 | PASS (model only, d87) | 88/88 | 10 | yes | yes |
| 20261139 | 240/240 | PROMOTE d45 | 46 | -0.06% [-0.14, 0.03] n=120 | 166 | PASS (model only, d67) | 120/120 | 11 | yes | yes |
| 20261140 | 240/240 | PROMOTE d105 | 106 | -0.25% [-0.39, -0.07] n=52 | 158 | PASS (model only, d127) | 52/52 | 11 | yes | yes |
| 20261141 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 11 | yes | no |
| 20261142 | 240/240 | PROMOTE d50 | 51 | -0.08% [-0.17, 0.02] n=108 | 159 | PASS (model only, d72) | 108/108 | 10 | yes | yes |
| 20261143 | 240/240 | PROMOTE d85 | 86 | -0.17% [-0.33, -0.03] n=69 | 155 | PASS (model only, d107) | 69/69 | 11 | yes | yes |
| 20261144 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 11 | yes | no |
| 20261145 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 10 | yes | no |
| 20261146 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 10 | yes | no |
| 20261147 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 10 | yes | no |
| 20261148 | 240/240 | PROMOTE d85 | 86 | -0.19% [-0.32, -0.07] n=75 | 161 | PASS (model only, d107) | 75/75 | 11 | yes | yes |

PATHS_VARIANT, before (rerun at `65968f3`):

| seed | p funded | skilled last G2 | skilled promoted (day) | value-add [interval] | harmful off (day) | model-only G0 | incumbent days | challenger skipped days | verify ok | brief holds |
|---|---|---|---|---|---|---|---|---|---|---|
| 20261129 | 240/240 | PROMOTE d100 | 101 | -0.28% [-0.46, -0.12] n=35 | 136 | PASS (model only, d122) | 35/35 | 11 | yes | yes |
| 20261130 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 0 | yes | no |
| 20261131 | 240/240 | PROMOTE d80 | 81 | -0.20% [-0.36, 0.00] n=81 | 162 | PASS (model only, d102) | 81/81 | 10 | yes | yes |
| 20261132 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 10 | yes | no |
| 20261133 | 240/240 | PROMOTE d90 | 91 | -0.20% [-0.34, -0.02] n=69 | 160 | PASS (model only, d112) | 69/69 | 11 | yes | yes |
| 20261134 | 240/240 | PROMOTE d70 | 71 | -0.12% [-0.27, 0.06] n=86 | 157 | PASS (model only, d92) | 86/86 | 11 | yes | yes |
| 20261135 | 240/240 | PROMOTE d115 | 116 | -0.49% [-0.67, -0.30] n=11 | — | PASS (full config, d200) | 11/11 | 11 | yes | no |
| 20261136 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 11 | yes | no |
| 20261137 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 11 | yes | no |
| 20261138 | 240/240 | PROMOTE d65 | 66 | -0.15% [-0.33, 0.06] n=88 | 154 | PASS (model only, d87) | 88/88 | 10 | yes | yes |
| 20261139 | 240/240 | PROMOTE d45 | 46 | -0.09% [-0.21, 0.05] n=120 | 166 | PASS (model only, d67) | 120/120 | 11 | yes | yes |
| 20261140 | 240/240 | PROMOTE d105 | 106 | -0.38% [-0.60, -0.11] n=52 | 158 | PASS (model only, d127) | 52/52 | 11 | yes | yes |
| 20261141 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 11 | yes | no |
| 20261142 | 240/240 | PROMOTE d50 | 51 | -0.12% [-0.26, 0.03] n=108 | 159 | PASS (model only, d72) | 108/108 | 10 | yes | yes |
| 20261143 | 240/240 | PROMOTE d85 | 86 | -0.25% [-0.50, -0.04] n=69 | 155 | PASS (model only, d107) | 69/69 | 11 | yes | yes |
| 20261144 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 11 | yes | no |
| 20261145 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 10 | yes | no |
| 20261146 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 10 | yes | no |
| 20261147 | 240/240 | INSUFFICIENT d130 | — | — | — | PASS (full config, d200) | 0/0 | 10 | yes | no |
| 20261148 | 240/240 | PROMOTE d85 | 86 | -0.29% [-0.49, -0.11] n=75 | 161 | PASS (model only, d107) | 75/75 | 11 | yes | yes |

## E4 drill sweep

Before the 2026-11-28 tail-screen revision (as first committed).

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

Before the 2026-11-28 tail-screen revision (as first committed).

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
