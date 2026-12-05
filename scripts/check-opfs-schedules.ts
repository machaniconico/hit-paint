
import assert from 'node:assert/strict';
import { createDocument } from '../src/core/document';
import { createPaintBook } from '../src/io/book';
import { createMemoryAtomicStorage, loadHitbookAtomic, prepareHitbookSave, saveHitbookAtomic, type AtomicSaveResult } from '../src/io/opfs-storage';

const book = createPaintBook(createDocument(2, 2, 'Schedule fixture'));
const previousName = 'previous generation';
const previous = prepareHitbookSave({ ...book, name: previousName }, 0);
const PREVIOUS_FILE = 'previous.hitbook';
type Backing = ReturnType<typeof createMemoryAtomicStorage>;
type Pointer = NonNullable<Awaited<ReturnType<Backing['pointers']['getPointer']>>>;
type Request = { attempt: number; kind: string; execute(): Promise<void> };
type Boundary = 'get' | 'write' | 'close' | 'read' | 'publish' | 'delete';
type Fault = { attempt: number; boundary: Boundary };
class StorageFault extends Error {}

function ranks(): number[][] {
  const orderings: number[][] = [];
  for (let a = 1; a <= 3; a++) for (let b = 1; b <= 3; b++) for (let c = 1; c <= 3; c++) {
    const tuple = [a, b, c];
    if (new Set(tuple).size === Math.max(...tuple)) orderings.push(tuple);
  }
  return orderings;
}

async function replay(revisions: readonly number[], prefix: readonly number[], seeded: boolean, fault?: Fault) {
  const backing = createMemoryAtomicStorage();
  const pending: Request[] = [];
  const owners = new Map<string, number>();
  const replacedBy = new Map<string, number>();
  const verifiedReads = new Set<string>();
  const observed: unknown[][] = revisions.map(() => []);
  const outcomes: (AtomicSaveResult | undefined)[] = revisions.map(() => undefined);
  let committed: Pointer | null = null;
  let invariantFailure: unknown;
  const snapshots = revisions.map((revision, attempt) =>
    prepareHitbookSave({ ...book, name: 'attempt ' + attempt }, revision));
  if (seeded) {
    committed = { generation: 1, fileName: PREVIOUS_FILE, revision: 0, bookName: previousName };
    owners.set(PREVIOUS_FILE, -1);
    await backing.files.writeTemp(PREVIOUS_FILE, previous.archive);
    assert.ok(await backing.pointers.publishIf(book.id, null, committed));
  }
  const commits: number[] = [];
  let faulted = false;
  function hit(attempt: number, boundary: Boundary): boolean {
    if (faulted || fault?.attempt !== attempt || fault.boundary !== boundary) return false;
    faulted = true;
    return true;
  }

  function pointerKey(pointer: Pointer | null) {
    return pointer && [pointer.generation, pointer.revision, owners.get(pointer.fileName)];
  }

  function request<T>(attempt: number, kind: string, run: () => Promise<T>, encode: (result: T) => unknown = v => v): Promise<T> {
    if (pending.some((next) => next.attempt === attempt)) {
      invariantFailure = new Error('An attempt queued multiple storage requests');
      return Promise.reject(invariantFailure);
    }
    return new Promise((resolve, reject) => {
      pending.push({
        attempt, kind,
        async execute() {
          try {
            const result = await run();
            observed[attempt].push([kind, encode(result)]);
            resolve(result);
          } catch (error) {
            if (!(error instanceof StorageFault)) invariantFailure = error;
            reject(error);
          }
        },
      });
    });
  }

  const operations = revisions.map((revision, attempt) => saveHitbookAtomic(
    { ...book, name: 'attempt ' + attempt }, revision, {
      files: {
        writeTemp(name, data) {
          return request(attempt, 'write', async () => {
            assert.ok(!owners.has(name), 'File names must be unique');
            owners.set(name, attempt);
            assert.deepEqual(data, snapshots[attempt].archive);
            if (hit(attempt, 'write')) {
              await backing.files.writeTemp(name, data.subarray(0, 4));
              throw new StorageFault('QuotaExceededError');
            }
            await backing.files.writeTemp(name, data);
            if (hit(attempt, 'close')) throw new StorageFault('Close failed');
          });
        },
        readFile(name) {
          return request(attempt, 'read', async () => {
            assert.equal(owners.get(name), attempt);
            if (hit(attempt, 'read')) return null;
            const bytes = await backing.files.readFile(name);
            assert.ok(bytes);
            verifiedReads.add(name);
            return bytes;
          }, (bytes) => bytes !== null);
        },
        deleteFile(name) {
          return request(attempt, 'delete:' + owners.get(name), async () => {
            assert.notEqual(committed?.fileName, name, 'A live generation was deleted');
            assert.ok(owners.get(name) === attempt || replacedBy.get(name) === attempt, 'A foreign generation was deleted');
            if (hit(attempt, 'delete')) throw new StorageFault('Cleanup failed');
            await backing.files.deleteFile(name);
          });
        },
      },
      pointers: {
        getPointer(id) {
          return request(attempt, 'get', async () => {
            if (hit(attempt, 'get')) throw new StorageFault('Pointer read failed');
            return backing.pointers.getPointer(id);
          }, pointerKey);
        },
        publishIf(id, expected, next) {
          return request(attempt, 'publish:' + JSON.stringify(pointerKey(expected)), async () => {
            assert.equal(owners.get(next.fileName), attempt);
            assert.ok(verifiedReads.has(next.fileName) && backing.rawFiles.has(next.fileName));
            if (hit(attempt, 'publish')) throw new StorageFault('Transaction aborted');
            const accepted = await backing.pointers.publishIf(id, expected, next);
            if (accepted) {
              assert.ok(!committed || next.revision > committed.revision, 'Published revision did not increase');
              commits.push(attempt);
              if (committed) replacedBy.set(committed.fileName, attempt);
              committed = next;
            }
            return accepted;
          });
        },
      },
    },
  ).then((result) => { outcomes[attempt] = result; }));
  for (const attempt of prefix) {
    const index = pending.findIndex((next) => next.attempt === attempt);
    assert.ok(index >= 0);
    const [next] = pending.splice(index, 1);
    await next.execute();
    await new Promise<void>((done) => setImmediate(done));
    if (invariantFailure) throw invariantFailure;
    assert.ok(!committed || backing.rawFiles.has((committed as Pointer).fileName));
  }

  if (!pending.length) {
    await Promise.all(operations);
    const current = await backing.pointers.getPointer(book.id);
    if (fault) assert.ok(faulted, 'The seeded test must visit its chosen boundary');
    else {
      assert.equal(current?.revision, Math.max(...revisions));
      assert.equal(backing.rawFiles.size, 1);
    }
    assert.equal(commits.filter((attempt) => revisions[attempt] === current?.revision).length, 1);
    assert.equal(new Set(commits.map((attempt) => revisions[attempt])).size, commits.length);
    for (let i = 0; i < outcomes.length; i++) {
      assert.equal(outcomes[i]?.status === 'saved-opfs', commits.includes(i));
      if (!fault && !commits.includes(i)) assert.equal(outcomes[i]?.superseded, true);
    }
  }

  // The saves are deterministic at awaits once each attempt's ordered observations
  // and the complete shared state are fixed. UUIDs only participate in equality,
  // so each file name can be represented by the unique attempt that owns it.
  const normalize = (names: Iterable<string>) => [...names].map((name) => owners.get(name)).sort();
  const choices = pending.map(({ attempt, kind }) => [attempt, kind] as const).sort(([a], [b]) => a - b);
  const key = JSON.stringify([
    observed, pointerKey(committed), normalize(owners.keys()), normalize(backing.rawFiles.keys()),
    normalize(verifiedReads), [...replacedBy].map(([name, attempt]) => [owners.get(name), attempt]).sort(),
    outcomes.map((res) => res && [res.status, res.revision, res.generation, res.fallbackReason]),
    choices,
  ]);
  return {
    key, next: choices.map(([attempt]) => attempt),
    async verifyReload() {
      // Simulate a new process by reopening solely from the durable bytes and pointer.
      const durable = createMemoryAtomicStorage();
      const pointer = await backing.pointers.getPointer(book.id);
      for (const [name, data] of backing.rawFiles) await durable.files.writeTemp(name, data);
      if (pointer) assert.ok(await durable.pointers.publishIf(book.id, null, pointer));
      const recovered = await loadHitbookAtomic(book.id, durable);
      if (!pointer) {
        assert.equal(recovered, null);
        return;
      }
      const owner = owners.get(pointer.fileName);
      const snapshot = owner === -1 ? previous : snapshots[owner!];
      assert.ok(recovered && snapshot);
      assert.deepEqual(await durable.files.readFile(pointer.fileName), snapshot.archive);
      assert.equal(recovered.book.name, snapshot.bookName);
      assert.equal(recovered.manifest.revision, snapshot.revision);
      assert.deepEqual(recovered.damagedPages, []);
    },
  };
}

interface ScheduleState {
  depth: number;
  edges: string[];
  suffixes: bigint;
}

async function explore(revisions: readonly number[], seeded: boolean) {
  const states = new Map<string, ScheduleState>();
  let replays = 0;
  async function visit(prefix: readonly number[]): Promise<[string, ScheduleState]> {
    const { key, next, verifyReload } = await replay(revisions, prefix, seeded);
    replays++;
    const found = states.get(key);
    if (found) return [key, found];
    await verifyReload();
    const state: ScheduleState = { depth: prefix.length, edges: [], suffixes: next.length ? 0n : 1n };
    states.set(key, state);
    for (const attempt of next) {
      const [target, child] = await visit([...prefix, attempt]);
      assert.equal(child.depth, state.depth + 1);
      state.edges.push(target);
      state.suffixes += child.suffixes;
    }
    return [key, state];
  }
  const [rootKey, root] = await visit([]);
  // Recount independently from the edge records, accumulating prefixes in topological order.
  const incoming = new Map([[rootKey, 1n]]);
  let terminals = 0n;
  for (const [key, { edges }] of [...states].sort(([, a], [, b]) => a.depth - b.depth)) {
    const prefixes = incoming.get(key)!;
    if (edges.length === 0) terminals += prefixes;
    for (const target of edges) incoming.set(target, (incoming.get(target) ?? 0n) + prefixes);
  }
  assert.equal(terminals, root.suffixes);
  return { schedules: terminals, states: states.size, replays };
}

let total = 0n, states = 0, replays = 0;
const orderings = ranks();
assert.equal(orderings.length, 13);
for (const revisionOrder of orderings) {
  for (const seeded of [false, true]) {
    const result = await explore(revisionOrder, seeded);
    total += result.schedules;
    states += result.states;
    replays += result.replays;
    console.log(JSON.stringify({ revisionOrder, seeded, schedules: result.schedules.toString(),
      states: result.states, replays: result.replays }));
  }
}
console.log(JSON.stringify({ classes: orderings.length * 2, schedules: total.toString(), states, replays }));

const faultSeeds: { attempt: number; boundary: Boundary; seed: number }[] = [];
for (const boundary of ['get', 'write', 'close', 'read', 'publish', 'delete'] as const) {
  for (let attempt = 0; attempt < 3; attempt++) {
    // The faulted attempt holds the highest revision, so it reaches the chosen operation.
    const revisions = [1, 2, 1];
    revisions[attempt] = 3;
    for (let seed = 1; seed <= 2; seed++) {
      let random = seed;
      const prefix: number[] = [];
      for (;;) {
        const { next, verifyReload } = await replay(revisions, prefix, true, { attempt, boundary });
        await verifyReload();
        if (!next.length) break;
        random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
        prefix.push(next[random % next.length]);
      }
      faultSeeds.push({ attempt, boundary, seed });
    }
  }
}
console.log(JSON.stringify({ seededFaultRuns: faultSeeds.length, faultSeeds }));
