// Which errors of one proposal's evidence end that proposal instead of the day (final review C1/C2). Its own module so the
// gate state machine (gates.ts) and the day runner (step-day.ts) share it without an import cycle.
import { PlaybookDefinitionError } from "#playbooks/types.ts";
import { AgentConfigError } from "#evolution/agent-config.ts";
import { OperatorError } from "#evolution/operators.ts";
import { EVIDENCE_ERROR, G1EvidenceFailure } from "#evolution/replay-evidence.ts";

export { EVIDENCE_ERROR, G1EvidenceFailure };

/** The notice beside a verdict that an evidence failure decided; text: canonicalJson({ proposalId, gate, reason, error }). */
export const EVIDENCE_FAILURE_NOTICE = "EVIDENCE_FAILURE";

/**
 * An archived G1EvidenceFailure, a diff that no longer applies or compiles, and the data-shaped TypeError / RangeError a bad
 * definition raises while it is replayed or scored. Ledger, archive, grant, version and missing-port errors stay loud.
 */
export function isEvidenceError(e: unknown): e is Error {
  return e instanceof G1EvidenceFailure || e instanceof OperatorError || e instanceof PlaybookDefinitionError || e instanceof AgentConfigError
    || e instanceof TypeError || e instanceof RangeError;
}

/** The verdict reason of an evidence error: the archived failure's code, else EVIDENCE_ERROR. */
export const evidenceReason = (e: Error): string => (e instanceof G1EvidenceFailure ? e.code : EVIDENCE_ERROR);

/** The error's class name when it is a plain identifier (never its message, which may carry data). */
export const errorName = (e: Error): string => (/^[A-Za-z][A-Za-z0-9]*$/.test(e.name) ? e.name : "Error");
