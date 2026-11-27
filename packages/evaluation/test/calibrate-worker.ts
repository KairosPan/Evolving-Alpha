// Runs calibrate() in a worker thread, so calibrate.test.ts can check determinism with two independent runs at once.
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { calibrate } from "../sim/calibrate.ts";
import type { CalibrationResult } from "../sim/calibrate.ts";
import type { Profile } from "../sim/criteria.ts";

type Magnitudes = Parameters<typeof calibrate>[1];

export function runInWorker(profile: Profile, magnitudes: Magnitudes): Promise<CalibrationResult> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { calibrateWorker: true, profile, magnitudes } });
    w.once("message", (r: CalibrationResult) => resolve(r));
    w.once("error", reject);
    w.once("exit", (code) => { if (code !== 0) reject(new Error(`calibrate worker exited with code ${code}`)); });
  });
}

const data = workerData as { calibrateWorker?: boolean; profile: Profile; magnitudes: Magnitudes } | null;
if (!isMainThread && data?.calibrateWorker === true) parentPort!.postMessage(calibrate(data.profile, data.magnitudes));
