// 检定用桩，E3 以真实版本库替换，生产代码不得导入。
// Stub of the versioned scope table: just enough to check "rollback restores the previous definition" structurally.

interface Entry { day: number; defHash: string }

export class ScopeTableStub {
  private readonly history = new Map<string, Entry[]>();
  private readonly previous = new Map<string, string[]>(); // per scope: definitions replaced by a promotion, most recent last

  constructor(initial: Record<string, string>) {
    for (const [scope, defHash] of Object.entries(initial)) {
      this.history.set(scope, [{ day: -Infinity, defHash }]);
      this.previous.set(scope, []);
    }
  }

  private entries(scope: string): Entry[] {
    const h = this.history.get(scope);
    if (h === undefined) throw new Error(`unknown scope ${scope}`);
    return h;
  }

  /** From `effectiveDay` on, `defHash` is the definition; the definition in force then is remembered for a rollback. */
  promote(scope: string, defHash: string, effectiveDay: number): void {
    const h = this.entries(scope);
    this.previous.get(scope)!.push(this.defAt(scope, effectiveDay));
    h.push({ day: effectiveDay, defHash });
  }

  /** From `effectiveDay` on, the definition replaced by the latest promotion is back in force. */
  rollback(scope: string, effectiveDay: number): void {
    const h = this.entries(scope);
    const back = this.previous.get(scope)!.pop();
    if (back === undefined) throw new Error(`nothing to roll back in ${scope}`);
    h.push({ day: effectiveDay, defHash: back });
  }

  defAt(scope: string, day: number): string {
    let found: string | undefined;
    for (const e of this.entries(scope)) if (e.day <= day) found = e.defHash; // entries are appended in effective-day order
    return found!;
  }
}

/** Per-day weighted sum of the scopes' scores under whichever definition is in force that day (scopes in key order). */
export function armSeries(
  table: ScopeTableStub, shares: Record<string, number>, scoreOf: (defHash: string, day: number) => number, days: number,
): number[] {
  const scopes = Object.keys(shares);
  const out: number[] = [];
  for (let day = 0; day < days; day++) {
    let sum = 0;
    for (const scope of scopes) sum += shares[scope]! * scoreOf(table.defAt(scope, day), day);
    out.push(sum);
  }
  return out;
}
