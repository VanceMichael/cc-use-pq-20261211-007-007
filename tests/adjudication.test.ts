import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encode, type Examination} from '../src/wire/examination.js';
import {IntakeService} from '../src/desk/service.js';
import {Checkpoint} from '../src/desk/checkpoint.js';
import {requestAdjudication, readDesk} from '../src/desk/files.js';
import {run} from '../src/desk/cli.js';

const meter = 20;
const lot = 'ORDER-1';

function reading(metric: 'moisture' | 'foreignMatter' | 'damaged', basisPoints: number, serial: number,
                 round = 1, sample = lot): Buffer {
  return encode({action: 'reading', lot: sample, round, metric, basisPoints}, meter, serial);
}

function frame(event: Examination, serial: number, source = meter): Buffer {
  return encode(event, source, serial);
}

// Service inspection returns an untyped document; narrow at the assertion site.
function view(service: IntakeService, words: string[]): any {
  return service.inspect(words) as any;
}

test('an early reading stays rejected until a confirmed adjudication adopts it, other rejections remain', async () => {
  const service = new IntakeService();
  const early = reading('moisture', 1200, 1);
  const otherEarly = reading('damaged', 100, 2);
  const opening = frame({action: 'open', lot, crop: 'wheat', grams: 900}, 3);

  assert.deepEqual((await service.ingest([Buffer.concat([early, otherEarly])])).counts,
    {accepted: 0, rejected: 2, duplicate: 0, conflict: 0, 'wire-fault': 0, 'entry-fault': 0, 'undeclared-meter': 0});
  await service.ingest([opening]);

  // An unconfirmed duplicate still reports the first decision.
  const resend = await service.ingest([early]);
  assert.equal(resend.counts.duplicate, 1);
  assert.deepEqual(view(service,['serial', String(meter), '1']).outcome, {state: 'rejected', lot, code: 'not-found', message: 'the sample ID has no intake record'});

  // The supervisor confirms only serial 1 with its original evidence.
  const digest = view(service,['serial', String(meter), '1']).digest;
  const decision = service.adjudicate({requestId: 'ADJ-1', meter, serial: 1, digest, reason: '开样交接延迟'});
  assert.equal(decision.outcome.effect, 'adopted');
  if (decision.outcome.effect === 'adopted') assert.equal(decision.outcome.lot, lot);

  // The original rejection is retained; the actual effect is recorded alongside it.
  const serialAfter = view(service,['serial', String(meter), '1']);
  assert.equal(serialAfter.outcome.state, 'rejected');
  assert.equal(serialAfter.adjudication.decision.outcome.effect, 'adopted');
  assert.equal(serialAfter.adjudication.request.digest, digest);

  // The other rejection was never touched and stays rejected.
  assert.equal(view(service,['serial', String(meter), '2']).outcome.state, 'rejected');
  assert.equal(view(service,['serial', String(meter), '2']).adjudication, undefined);

  // The confirmed reading now supplies the lot value, sourced from the original serial.
  assert.deepEqual(service.status(lot).readings, [{metric: 'moisture', basisPoints: 1200, sourceSerial: 1}]);

  // Re-sending the same file still distinguishes the original rejection (duplicate of first decision).
  const resendAfter = await service.ingest([early]);
  assert.equal(resendAfter.counts.duplicate, 1);
  assert.equal(view(service,['serial', String(meter), '1']).outcome.state, 'rejected');
});

test('a replacement reading already entered makes the adjudication refuse with a reason and keeps the value', async () => {
  const service = new IntakeService();
  const early = reading('moisture', 1200, 1);
  await service.ingest([early]);
  await service.ingest([Buffer.concat([
    frame({action: 'open', lot, crop: 'wheat', grams: 900}, 2),
    reading('moisture', 1100, 3),
  ])]);
  const digest = view(service,['serial', String(meter), '1']).digest;

  const decision = service.adjudicate({requestId: 'ADJ-2', meter, serial: 1, digest, reason: '顺序问题'});
  assert.equal(decision.outcome.effect, 'refused');
  if (decision.outcome.effect === 'refused') {
    assert.equal(decision.outcome.code, 'already-measured');
    assert.match(decision.outcome.message, /one measurement/);
  }
  // The independently entered replacement survives; the early frame never overrides it.
  assert.deepEqual(service.status(lot).readings, [{metric: 'moisture', basisPoints: 1100, sourceSerial: 3}]);
});

test('a later independent reading cannot be overridden by an adopted adjudication', async () => {
  const service = new IntakeService();
  await service.ingest([reading('moisture', 1200, 1)]);
  await service.ingest([frame({action: 'open', lot, crop: 'wheat', grams: 900}, 2)]);
  const digest = view(service,['serial', String(meter), '1']).digest;
  const adopted = service.adjudicate({requestId: 'ADJ-3', meter, serial: 1, digest, reason: '顺序问题'});
  assert.equal(adopted.outcome.effect, 'adopted');

  const later = await service.ingest([reading('moisture', 900, 9)]);
  assert.equal(later.counts.rejected, 1);
  assert.deepEqual(service.status(lot).readings, [{metric: 'moisture', basisPoints: 1200, sourceSerial: 1}]);
});

test('the same request id produces exactly one effective decision, including after a service restart', async () => {
  const service = new IntakeService();
  await service.ingest([reading('moisture', 1200, 1)]);
  await service.ingest([frame({action: 'open', lot, crop: 'wheat', grams: 900}, 2)]);
  const digest = view(service,['serial', String(meter), '1']).digest;
  const payload = {requestId: 'IDEMPOTENT-1', meter, serial: 1, digest, reason: '顺序问题'};

  const first = service.adjudicate(payload);
  const second = service.adjudicate({...payload});
  assert.deepEqual(second, first);

  // Restart from the journal and resubmit: the stored decision is returned, no second effect.
  const reloaded = new IntakeService(Checkpoint.parse(service.serialize()));
  const afterRestart = reloaded.adjudicate({...payload});
  assert.deepEqual(afterRestart, first);
  assert.equal((reloaded.status(lot) as any).adjudications.length, 1);
  assert.equal((reloaded.status(lot) as any).adjudications[0]!.requestId, 'IDEMPOTENT-1');

  // Reusing the request id with different evidence is itself refused and never adopts anything.
  const conflicted = reloaded.adjudicate({...payload, digest: 'b'.repeat(64)});
  assert.equal(conflicted.outcome.effect, 'refused');
  if (conflicted.outcome.effect === 'refused') assert.equal(conflicted.outcome.code, 'evidence-mismatch');
  assert.deepEqual(reloaded.status(lot).readings, [{metric: 'moisture', basisPoints: 1200, sourceSerial: 1}]);
});

test('evidence and audit reports retain both decisions and the evidence finally used', async () => {
  const service = new IntakeService();
  const early = reading('moisture', 1200, 1);
  await service.ingest([early]);
  await service.ingest([frame({action: 'open', lot, crop: 'wheat', grams: 900}, 2)]);
  const digest = view(service,['serial', String(meter), '1']).digest;
  service.adjudicate({requestId: 'AUDIT-1', meter, serial: 1, digest, reason: '顺序问题'});

  // The evidence journal keeps the original frame rejection and the adjudication entry separately.
  const evidence = service.evidence(lot);
  const frameEntry = evidence.find(entry => entry.kind === 'frame' && entry.record.serial === 1)!;
  assert.equal(frameEntry.kind, 'frame');
  if (frameEntry.kind === 'frame') {
    assert.equal(frameEntry.result.state, 'rejected');
    assert.equal(frameEntry.result.code, 'not-found');
  }
  const adjudicationEntry = evidence.find(entry => entry.kind === 'adjudication')!;
  assert.equal(adjudicationEntry.kind, 'adjudication');
  if (adjudicationEntry.kind === 'adjudication') {
    assert.equal(adjudicationEntry.request.digest, digest);
    assert.equal(adjudicationEntry.decision.outcome.effect, 'adopted');
  }

  // The history audit view exposes the trail with the original evidence.
  const history: any = view(service,['history', lot]);
  assert.equal(history.adjudications[0]!.requestId, 'AUDIT-1');
  assert.deepEqual(history.adjudications[0]!.request, {requestId: 'AUDIT-1', meter, serial: 1, digest, reason: '顺序问题'});
  assert.equal(history.adjudications[0]!.decision.outcome.effect, 'adopted');

  // The receipt carries the trail and the evidence finally used.
  await service.ingest([Buffer.concat([
    reading('foreignMatter', 50, 4),
    reading('damaged', 300, 5),
    frame({action: 'close', lot, round: 1}, 6),
  ])]);
  const receipt = service.receipt(lot);
  assert.equal(service.verify(receipt), 'current');
  assert.deepEqual(receipt.readjudicationTrail, [{
    requestId: 'AUDIT-1', reason: '顺序问题',
    original: {meter, serial: 1, digest}, effect: 'adopted', code: 'accepted',
    message: 'the confirmed frame now has business effect',
  }]);
  assert.equal(receipt.readings.find(r => r.metric === 'moisture')!.evidence.serial, 1);

  // The adjudication lookup by request id returns the stored entry.
  assert.equal(service.adjudication('AUDIT-1').decision.outcome.effect, 'adopted');
  assert.throws(() => service.adjudication('MISSING'), {code: 'not-found'});
});

test('refusals for unseen, non-rejected or mismatched evidence are journaled decisions', async () => {
  const service = new IntakeService();
  await service.ingest([reading('moisture', 1200, 1)]);
  const digest = view(service,['serial', String(meter), '1']).digest;

  assert.equal(service.adjudicate({requestId: 'N-1', meter, serial: 99, digest: 'a'.repeat(64), reason: 'x'})
    .outcome.code, 'not-seen');
  assert.equal(service.adjudicate({requestId: 'N-2', meter, serial: 1, digest: 'c'.repeat(64), reason: 'x'})
    .outcome.code, 'evidence-mismatch');

  await service.ingest([frame({action: 'open', lot, crop: 'wheat', grams: 900}, 2)]);
  // Once the lot exists, the order-only rejection is adoptable on confirmation.
  assert.equal(service.adjudicate({requestId: 'N-3', meter, serial: 1, digest, reason: 'x'})
    .outcome.effect, 'adopted');

  for (const bad of [{}, {requestId: 'BAD', meter: 1}, {requestId: 'lowercase', meter, serial: 1, digest, reason: 'x'},
                     {requestId: 'BAD', meter, serial: 1, digest: 'short', reason: 'x'}]) {
    assert.throws(() => service.adjudicate(bad), {code: /./});
  }
});

test('an adjudication made before the lot exists is attached once the open frame arrives', async () => {
  const service = new IntakeService();
  await service.ingest([reading('moisture', 1200, 1)]);
  const digest = view(service, ['serial', String(meter), '1']).digest;
  // Before any open frame: the request is refused for an unknown lot, but retained by request id.
  const before = service.adjudicate({requestId: 'EARLY-1', meter, serial: 1, digest, reason: '顺序问题'});
  assert.equal(before.outcome.effect, 'refused');
  if (before.outcome.effect === 'refused') assert.equal(before.outcome.code, 'unknown-lot');

  await service.ingest([frame({action: 'open', lot, crop: 'wheat', grams: 900}, 2)]);
  // The retained refusal now appears on the lot's audit trail without being re-entered.
  const view1 = service.status(lot) as any;
  assert.equal(view1.adjudications.length, 1);
  assert.equal(view1.adjudications[0].requestId, 'EARLY-1');
  assert.equal(view1.adjudications[0].effect, 'refused');

  // A fresh confirmed request against the now-open lot adopts the frame.
  const adopted = service.adjudicate({requestId: 'EARLY-2', meter, serial: 1, digest, reason: '顺序问题'});
  assert.equal(adopted.outcome.effect, 'adopted');
  assert.equal((service.status(lot) as any).adjudications.length, 2);
});

test('a persisted adjudication request is idempotent through the locked desk command', async () => {
  const path = await mkdtemp(join(tmpdir(), 'grain-adj-'));
  try {
    const ledger = join(path, 'state.json');
    const requestPath = join(path, 'request.json');
    const setup = new IntakeService();
    await setup.ingest([reading('moisture', 1200, 1)]);
    await setup.ingest([frame({action: 'open', lot, crop: 'wheat', grams: 900}, 2)]);
    await writeFile(ledger, setup.serialize());
    const digest = view(setup,['serial', String(meter), '1']).digest;
    const payload = {requestId: 'CLI-1', meter, serial: 1, digest, reason: '交接延迟'};
    await writeFile(requestPath, JSON.stringify(payload));

    const first = await requestAdjudication(ledger, requestPath);
    assert.equal(first.decision.outcome.effect, 'adopted');
    // Re-submitting the identical request after reopening the service yields the same decision.
    const second = await requestAdjudication(ledger, requestPath);
    assert.deepEqual(second.decision, first.decision);

    const reloaded = await readDesk(ledger);
    assert.equal((reloaded.status(lot) as any).adjudications.length, 1);
    const viaCli: any = await run(['inspect', ledger, 'adjudication', 'CLI-1']);
    assert.equal(viaCli.request.requestId, 'CLI-1');
    assert.equal(viaCli.decision.outcome.effect, 'adopted');
    // The journal still replays deterministically byte-for-byte.
    assert.equal(Checkpoint.parse(await readFile(ledger, 'utf8')).serialize(),
                 new IntakeService(Checkpoint.parse(await readFile(ledger, 'utf8'))).serialize());
  } finally {
    await rm(path, {recursive: true, force: true});
  }
});
