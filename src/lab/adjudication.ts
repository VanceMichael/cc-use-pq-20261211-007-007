import {FormatError, identifier, note, sha256, uint} from '../wire/bytes.js';
import {type InstrumentRecord} from '../wire/examination.js';
import {type Evidence, type Lot, type LotDecision} from './lots.js';

/**
 * A re-adjudication is a desk-side decision (not an instrument frame) that
 * re-evaluates one previously rejected frame after the supervisor confirms it
 * was rejected only because of delivery order, not because of its content.
 */

export type AdjudicationRefusal =
  | 'not-seen'
  | 'not-rejected'
  | 'evidence-mismatch'
  | 'unknown-lot'
  | 'voided'
  | 'wrong-meter'
  | 'not-open'
  | 'already-measured'
  | 'outdated-round'
  | 'lot-exists'
  | 'insufficient-mass'
  | 'missing-values'
  | 'retest-not-allowed'
  | 'retest-limit';

export interface ReadjudicationRequest {
  /** Stable business identifier chosen by the desk; makes the request idempotent across restarts. */
  requestId: string;
  meter: number;
  serial: number;
  /** Digest of the original frame whose first rejection is being reconsidered. */
  digest: string;
  reason: string;
}

export interface AdjudicationDecision {
  requestId: string;
  reason: string;
  outcome:
    | {effect: 'adopted'; lot: string; code: string; message: string}
    | {effect: 'refused'; code: AdjudicationRefusal; message: string};
}

export interface AdjudicationEntry {
  request: ReadjudicationRequest;
  decision: AdjudicationDecision;
}

/** Decision returned while the referenced lot was never admitted. */
export function unknownLotDecision(request: ReadjudicationRequest): AdjudicationDecision {
  return {
    requestId: request.requestId,
    reason: request.reason,
    outcome: {
      effect: 'refused',
      code: 'unknown-lot',
      message: 'the sample ID named by the original frame has no intake record',
    },
  };
}

function refusal(request: ReadjudicationRequest, code: AdjudicationRefusal, message: string): AdjudicationDecision {
  return {requestId: request.requestId, reason: request.reason, outcome: {effect: 'refused', code, message}};
}

export interface AdjudicationResult {
  decision: AdjudicationDecision;
  /** The updated lot, present only when the confirmed frame was adopted. */
  lot?: Lot;
}

/**
 * Apply a confirmed re-adjudication. The supplied frame is replayed against the
 * current lot exactly as a freshly delivered frame would be, so an adopted
 * reading can never overwrite an independently admitted replacement value.
 */
export function decideAdjudication(
  request: ReadjudicationRequest,
  record: InstrumentRecord,
  lot: Lot | undefined,
  apply: (existing: Lot | undefined, candidate: InstrumentRecord) => LotDecision,
): AdjudicationResult {
  if (record.meter !== request.meter || record.serial !== request.serial || record.digest !== request.digest) {
    return {decision: refusal(request, 'evidence-mismatch',
      'the confirmed evidence does not identify the original rejected frame')};
  }
  if (!lot) return {decision: unknownLotDecision(request)};
  if (lot.void) {
    return {decision: refusal(request, 'voided',
      'the sample ID was permanently voided and cannot be re-adjudicated')};
  }
  if (lot.intake.meter !== record.meter) {
    return {decision: refusal(request, 'wrong-meter',
      'sample events must come from the meter that opened the lot')};
  }
  const decision = apply(lot, record);
  if (decision.accepted) {
    return {
      lot: decision.lot,
      decision: {
        requestId: request.requestId,
        reason: request.reason,
        outcome: {effect: 'adopted', lot: record.event.lot, code: 'accepted',
                  message: 'the confirmed frame now has business effect'},
      },
    };
  }
  return {decision: refusal(request, decision.code as AdjudicationRefusal, decision.message)};
}

export function evidenceOfRequest(request: ReadjudicationRequest): Evidence {
  return {meter: request.meter, serial: request.serial, digest: request.digest};
}

/** Validate an externally supplied re-adjudication request before it enters the journal. */
export function validateAdjudicationRequest(input: unknown): ReadjudicationRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new FormatError('adjudication', 're-adjudication request must be a JSON object');
  }
  const value = input as Record<string, unknown>;
  for (const key of ['requestId', 'meter', 'serial', 'digest', 'reason']) {
    if (!Object.hasOwn(value, key)) {
      throw new FormatError('adjudication', 're-adjudication request is missing ' + key);
    }
  }
  const requestId = identifier(value.requestId as string, 'requestId');
  const meter = uint(value.meter as number, 'meter');
  const serial = uint(value.serial as number, 'serial');
  if (!meter || !serial) throw new FormatError('origin', 'meter and serial must both be nonzero');
  const digest = value.digest;
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new FormatError('adjudication', 'digest must be a lowercase SHA-256 digest');
  }
  const reason = note(value.reason as string);
  return {requestId, meter, serial, digest, reason};
}

export function requestKey(request: ReadjudicationRequest): string {
  return request.requestId;
}

export function requestFingerprint(request: ReadjudicationRequest): string {
  return sha256(JSON.stringify({
    meter: request.meter, serial: request.serial, digest: request.digest, reason: request.reason,
  }));
}
