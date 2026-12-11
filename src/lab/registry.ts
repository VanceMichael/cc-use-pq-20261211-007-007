import {FormatError} from '../wire/bytes.js';
import {type InstrumentRecord, TESTS} from '../wire/examination.js';
import {activeRound, applyExamination, type Lot, lotPhase, nextExpected, type Rejection} from './lots.js';
import {
  decideAdjudication,
  evidenceOfRequest,
  requestFingerprint,
  requestKey,
  type AdjudicationDecision,
  type AdjudicationEntry,
  type ReadjudicationRequest,
} from './adjudication.js';

export type RegisterResult =
  | {state: 'accepted'; lot: string}
  | {state: 'rejected'; lot: string; code: Rejection; message: string}
  | {state: 'duplicate'; lot: string; original: 'accepted' | 'rejected'}
  | {state: 'conflict'; lot: string; code: 'serial-conflict'; message: string};

export type RecordedResult = Extract<RegisterResult, {state: 'accepted' | 'rejected'}>;

export interface SerialEntry {
  digest: string;
  outcome: RecordedResult;
  /** Present once a supervisor has confirmed this serial for re-adjudication. */
  adjudication?: AdjudicationEntry;
}

function serialKey(meter: number, serial: number): string {
  return meter + ':' + serial;
}

export interface RegistrySummary {
  lots: number;
  collecting: number;
  failed: number;
  qualified: number;
  void: number;
  acceptedSerials: number;
  rejectedSerials: number;
}

export class Registry {
  private readonly lots = new Map<string, Lot>();
  private readonly serials = new Map<string, SerialEntry>();
  /** Idempotency index: requestId -> resolved entry, including requests for lots never admitted. */
  private readonly requests = new Map<string, AdjudicationEntry>();
  /** Adjudications for frames whose lot does not (yet) exist, keyed by frame lot. */
  private readonly orphanAdjudications = new Map<string, AdjudicationEntry[]>();

  admit(record: InstrumentRecord): RegisterResult {
    const key = serialKey(record.meter, record.serial);
    const previous = this.serials.get(key);
    if (previous) {
      if (previous.digest === record.digest) {
        return {state: 'duplicate', lot: previous.outcome.lot, original: previous.outcome.state};
      }
      return {state: 'conflict', lot: record.event.lot, code: 'serial-conflict',
              message: 'same meter and serial identify a different frame'};
    }

    const lotId = record.event.lot;
    const existed = this.lots.has(lotId);
    const decision = applyExamination(this.lots.get(lotId), record);
    let outcome: RecordedResult;
    if (decision.accepted) {
      const lot = decision.lot;
      if (!existed) {
        const pending = this.orphanAdjudications.get(lotId);
        if (pending) {
          lot.adjudications.push(...pending.map(entry => structuredClone(entry)));
          this.orphanAdjudications.delete(lotId);
        }
      }
      this.lots.set(lotId, lot);
      outcome = {state: 'accepted', lot: lotId};
    } else {
      outcome = {state: 'rejected', lot: lotId, code: decision.code, message: decision.message};
    }
    this.serials.set(key, {digest: record.digest, outcome});
    return outcome;
  }

  /**
   * Confirm an old rejected frame and re-adjudicate it. The original rejection
   * stays visible on the serial; only an adopted decision changes the lot.
   * A repeated requestId always returns the single decision it first produced.
   */
  adjudicate(request: ReadjudicationRequest, record: InstrumentRecord): AdjudicationDecision {
    const key = requestKey(request);
    const existing = this.requests.get(key);
    if (existing) {
      if (requestFingerprint(existing.request) === requestFingerprint(request)) {
        return existing.decision;
      }
      const conflict: AdjudicationEntry = {request: structuredClone(request), decision: {
        requestId: request.requestId, reason: request.reason,
        outcome: {effect: 'refused', code: 'evidence-mismatch',
                  message: 'requestId is already bound to a different re-adjudication request'},
      }};
      this.requests.set(key, conflict);
      this.attachAdjudication(conflict);
      return conflict.decision;
    }

    const serial = this.serials.get(serialKey(request.meter, request.serial));
    let decision: AdjudicationDecision;
    if (!serial) {
      decision = {requestId: request.requestId, reason: request.reason,
                  outcome: {effect: 'refused', code: 'not-seen',
                            message: 'the meter and serial were never observed in an intake export'}};
    } else if (serial.outcome.state !== 'rejected') {
      decision = {requestId: request.requestId, reason: request.reason,
                  outcome: {effect: 'refused', code: 'not-rejected',
                            message: 'only a rejected frame can be confirmed for re-adjudication'}};
    } else if (serial.digest !== request.digest || record.digest !== request.digest
               || record.meter !== request.meter || record.serial !== request.serial) {
      decision = {requestId: request.requestId, reason: request.reason,
                  outcome: {effect: 'refused', code: 'evidence-mismatch',
                            message: 'the confirmed evidence does not identify the original rejected frame'}};
    } else {
      const result = decideAdjudication(request, record, this.lots.get(record.event.lot), applyExamination);
      decision = result.decision;
      if (result.lot) this.lots.set(record.event.lot, result.lot);
    }

    const entry: AdjudicationEntry = {request: structuredClone(request), decision: structuredClone(decision)};
    this.requests.set(key, entry);
    if (serial) serial.adjudication = structuredClone(entry);
    this.attachAdjudication(entry);
    return decision;
  }

  private attachAdjudication(entry: AdjudicationEntry): void {
    const lotId = this.lotIdOf(entry);
    if (!lotId) return; // request for a serial that was never observed: kept only in the request index
    const lot = this.lots.get(lotId);
    if (lot) {
      lot.adjudications.push(structuredClone(entry));
      return;
    }
    const orphans = this.orphanAdjudications.get(lotId) ?? [];
    orphans.push(structuredClone(entry));
    this.orphanAdjudications.set(lotId, orphans);
  }

  private lotIdOf(entry: AdjudicationEntry): string {
    // The confirmed frame carries its lot in its event; for pre-validation refusals
    // the serial outcome already recorded the lot at first ingestion.
    const serial = this.serials.get(serialKey(entry.request.meter, entry.request.serial));
    return serial?.outcome.lot ?? '';
  }

  lot(id: string): Lot {
    const lot = this.lots.get(id);
    if (!lot) throw new FormatError('not-found', 'sample ID is not in the ledger');
    return structuredClone(lot);
  }

  serial(meter: number, sequence: number): SerialEntry | undefined {
    const value = this.serials.get(serialKey(meter, sequence));
    return value && structuredClone(value);
  }

  adjudication(requestId: string): AdjudicationEntry | undefined {
    const value = this.requests.get(requestId);
    return value && structuredClone(value);
  }

  summaries(): readonly ReturnType<typeof lotView>[] {
    return [...this.lots.values()].sort((a, b) => a.id.localeCompare(b.id, 'en')).map(lotView);
  }

  totals(): RegistrySummary {
    const stats: RegistrySummary = {lots: this.lots.size, collecting: 0, failed: 0, qualified: 0,
                                   void: 0, acceptedSerials: 0, rejectedSerials: 0};
    for (const lot of this.lots.values()) stats[lotPhase(lot)]++;
    for (const entry of this.serials.values()) {
      if (entry.outcome.state === 'accepted') stats.acceptedSerials++;
      else stats.rejectedSerials++;
    }
    return stats;
  }
}

export function lotView(lot: Lot) {
  const round = activeRound(lot);
  const phase = lotPhase(lot);
  return {
    id: lot.id,
    crop: lot.crop,
    grams: lot.grams,
    meter: lot.intake.meter,
    phase,
    round: round.number,
    readings: TESTS.filter(metric => round.readings[metric]).map(metric => ({
      metric,
      basisPoints: round.readings[metric]!.basisPoints,
      sourceSerial: round.readings[metric]!.serial,
    })),
    ...(round.close ? {verdict: structuredClone(round.close.verdict)} : {}),
    ...(lot.void ? {voidReason: lot.void.reason} : {}),
    adjudications: lot.adjudications.map(entry => ({
      requestId: entry.request.requestId,
      reason: entry.request.reason,
      evidence: evidenceOfRequest(entry.request),
      effect: entry.decision.outcome.effect,
      ...(entry.decision.outcome.effect === 'refused'
        ? {code: entry.decision.outcome.code, message: entry.decision.outcome.message}
        : {lot: entry.decision.outcome.lot}),
    })),
    next: nextExpected(lot),
  };
}
