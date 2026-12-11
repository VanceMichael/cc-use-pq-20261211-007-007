import {FormatError, sha256} from '../wire/bytes.js';
import {type InstrumentRecord} from '../wire/examination.js';
import {Registry, type RegisterResult} from '../lab/registry.js';
import {
  validateAdjudicationRequest,
  type AdjudicationDecision,
  type ReadjudicationRequest,
} from '../lab/adjudication.js';

const MAX_ENTRIES = 25_000;

interface FrameJournalEntry {
  kind: 'frame';
  record: InstrumentRecord;
  result: RegisterResult;
}

interface AdjudicationJournalEntry {
  kind: 'adjudication';
  request: ReadjudicationRequest;
  record: InstrumentRecord;
  decision: AdjudicationDecision;
}

type JournalEntry = FrameJournalEntry | AdjudicationJournalEntry;

export interface JournalBody {
  version: 1;
  entries: JournalEntry[];
}

function validRecord(value: InstrumentRecord): boolean {
  return value && Number.isInteger(value.meter) && value.meter > 0
    && Number.isInteger(value.serial) && value.serial > 0
    && typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest)
    && typeof value.event === 'object' && value.event !== null;
}

export class Checkpoint {
  private readonly registry = new Registry();
  private readonly entries: JournalEntry[] = [];
  private readonly sourceRows = new Map<string, JournalEntry[]>();

  append(record: InstrumentRecord): RegisterResult {
    if (!validRecord(record)) throw new FormatError('checkpoint-record', 'invalid evidence record');
    if (this.entries.length >= MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'intake ledger reached its evidence capacity');
    }
    const result = this.registry.admit(record);
    const entry: FrameJournalEntry = {kind: 'frame', record: structuredClone(record),
                                      result: structuredClone(result)};
    this.entries.push(entry);
    const rows = this.sourceRows.get(record.event.lot) ?? [];
    rows.push(entry);
    this.sourceRows.set(record.event.lot, rows);
    return result;
  }

  /**
   * Record a supervisor re-adjudication. Replaying the same request returns the
   * same decision, so a request re-submitted after a service restart can never
   * produce a second effective decision.
   */
  adjudicate(rawRequest: unknown, record: InstrumentRecord): AdjudicationDecision {
    if (!validRecord(record)) throw new FormatError('checkpoint-record', 'invalid evidence record');
    if (this.entries.length >= MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'intake ledger reached its evidence capacity');
    }
    const request = validateAdjudicationRequest(rawRequest);
    const decision = this.registry.adjudicate(request, record);
    const entry: AdjudicationJournalEntry = {kind: 'adjudication',
                                             request: structuredClone(request),
                                             record: structuredClone(record),
                                             decision: structuredClone(decision)};
    this.entries.push(entry);
    const rows = this.sourceRows.get(record.event.lot) ?? [];
    rows.push(entry);
    this.sourceRows.set(record.event.lot, rows);
    return decision;
  }

  lot(id: string) {
    return this.registry.lot(id);
  }

  serial(meter: number, serial: number) {
    return this.registry.serial(meter, serial);
  }

  adjudication(requestId: string) {
    return this.registry.adjudication(requestId);
  }

  lots() {
    return this.registry.summaries();
  }

  totals() {
    return this.registry.totals();
  }

  evidenceFor(lot: string) {
    return structuredClone(this.sourceRows.get(lot) || []);
  }

  /** Recover a retained frame by its serial identity, including frames whose lot was never admitted. */
  frame(meter: number, serial: number): InstrumentRecord | undefined {
    for (const entry of this.entries) {
      if (entry.kind === 'frame' && entry.record.meter === meter && entry.record.serial === serial) {
        return structuredClone(entry.record);
      }
    }
    return undefined;
  }

  get size(): number {
    return this.entries.length;
  }

  serialize(): string {
    const body: JournalBody = {version: 1, entries: this.entries};
    return JSON.stringify({body, digest: sha256(JSON.stringify(body))});
  }

  static parse(raw: string): Checkpoint {
    let journal;
    try {
      journal = JSON.parse(raw) as {body: JournalBody; digest: string};
    } catch {
      throw new FormatError('journal-json', 'the intake ledger is not valid JSON');
    }
    if (journal?.body?.version !== 1 || !Array.isArray(journal.body.entries)) {
      throw new FormatError('journal-version', 'the intake ledger has an unsupported format');
    }
    if (journal.body.entries.length > MAX_ENTRIES) {
      throw new FormatError('journal-limit', 'the stored intake ledger is over capacity');
    }
    if (sha256(JSON.stringify(journal.body)) !== journal.digest) {
      throw new FormatError('journal-digest', 'the intake ledger does not match its stored digest');
    }
    const checkpoint = new Checkpoint();
    for (const entry of journal.body.entries) {
      if (entry?.kind === 'adjudication') {
        if (!validRecord(entry.record)
            || JSON.stringify(checkpoint.adjudicate(entry.request, entry.record))
               !== JSON.stringify(entry.decision)) {
          throw new FormatError('journal-replay', 'stored adjudication differs from replay');
        }
      } else if (entry?.kind === 'frame') {
        if (JSON.stringify(checkpoint.append(entry.record)) !== JSON.stringify(entry.result)) {
          throw new FormatError('journal-replay', 'stored outcome differs from replay');
        }
      } else {
        throw new FormatError('journal-replay', 'unknown journal entry kind');
      }
    }
    return checkpoint;
  }
}
