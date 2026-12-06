// Normal distribution functions. erfc: W. J. Cody (1969) rational Chebyshev approximations.

const A = [3.1611237438705656, 113.86415415105016, 377.48523768530202, 3209.3775891384695, 0.18577770618460315];
const B = [23.601290952344122, 244.02463793444417, 1282.6165260773723, 2844.2368334391706];
const C = [0.56418849698867009, 8.8831497943883759, 66.119190637141627, 298.63513819740013, 881.95222124176909, 1712.0476126340706, 2051.0783778260715, 1230.3393547979972, 2.1531153547440383e-8];
const D = [15.744926110709835, 117.69395089131250, 537.18110186200986, 1621.3895745666902, 3290.7992357334597, 4362.6190901432416, 3439.3676741437216, 1230.3393548037494];
const P = [0.30532663496123236, 0.36034489994980445, 0.12578172611122926, 0.016083785148742275, 0.00065874916152983, 0.016315387137302097];
const Q = [2.5685201922898224, 1.8729528499234604, 0.52790510295142841, 0.060518341312441319, 0.0023352049762686918];
const SQRT_PI_INV = 0.5641895835477563;

function erfc(x: number): number {
  const y = Math.abs(x);
  if (y < 0.5) {
    const ysq = y * y;
    let num = A[4]! * ysq;
    let den = ysq;
    for (let i = 0; i < 3; i++) {
      num = (num + A[i]!) * ysq;
      den = (den + B[i]!) * ysq;
    }
    return 1 - (x * (num + A[3]!)) / (den + B[3]!);
  }
  let r: number;
  if (y < 4) {
    let num = C[8]! * y;
    let den = y;
    for (let i = 0; i < 7; i++) {
      num = (num + C[i]!) * y;
      den = (den + D[i]!) * y;
    }
    r = (num + C[7]!) / (den + D[7]!);
  } else {
    if (y > 27) return x > 0 ? 0 : 2;
    const ysq = 1 / (y * y);
    let num = P[5]! * ysq;
    let den = ysq;
    for (let i = 0; i < 4; i++) {
      num = (num + P[i]!) * ysq;
      den = (den + Q[i]!) * ysq;
    }
    r = (SQRT_PI_INV - (ysq * (num + P[4]!)) / (den + Q[4]!)) / y;
  }
  const ysq = Math.trunc(y * 16) / 16;
  const del = (y - ysq) * (y + ysq);
  r *= Math.exp(-ysq * ysq) * Math.exp(-del);
  return x < 0 ? 2 - r : r;
}

/** 1 − Φ(x), right tail with relative precision. */
export function normSf(x: number): number {
  return 0.5 * erfc(x / Math.SQRT2);
}

export function normCdf(x: number): number {
  return normSf(-x);
}

// Acklam's rational approximation coefficients.
const IA = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
const IB = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
const IC = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
const ID = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
const P_LOW = 0.02425;

function acklam(p: number): number {
  if (p < P_LOW) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((IC[0]! * q + IC[1]!) * q + IC[2]!) * q + IC[3]!) * q + IC[4]!) * q + IC[5]!) /
      ((((ID[0]! * q + ID[1]!) * q + ID[2]!) * q + ID[3]!) * q + 1);
  }
  if (p > 1 - P_LOW) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((IC[0]! * q + IC[1]!) * q + IC[2]!) * q + IC[3]!) * q + IC[4]!) * q + IC[5]!) /
      ((((ID[0]! * q + ID[1]!) * q + ID[2]!) * q + ID[3]!) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return ((((((IA[0]! * r + IA[1]!) * r + IA[2]!) * r + IA[3]!) * r + IA[4]!) * r + IA[5]!) * q) /
    (((((IB[0]! * r + IB[1]!) * r + IB[2]!) * r + IB[3]!) * r + IB[4]!) * r + 1);
}

/** Inverse CDF for p in (0, 1): Acklam initial value plus one Halley step. */
export function normInv(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError(`normInv: p must be in (0, 1), got ${p}`);
  let x = acklam(p);
  // e = Φ(x) − p, computed on the more accurate tail.
  const e = p < 0.5 ? normCdf(x) - p : 1 - p - normSf(x);
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  x = x - u / (1 + (x * u) / 2);
  return x;
}
