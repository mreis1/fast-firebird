#!/usr/bin/env node
/*
 * Minimal reproduction of a use-after-free in node-firebird-native-api 3.3.0
 * (no fast-firebird code involved).
 *
 * Every generated `xxxAsync` method captures the raw C++ ObjectWrap pointers
 * of `this` and of its interface arguments (Status, Transaction,
 * MessageMetadata...) in the lambda that later runs on the libuv thread pool,
 * but takes no JS reference on those objects. If the JS wrapper becomes
 * unreachable after the call is queued, the GC may finalize it (ObjectWrap
 * deletes the C++ object) before or while the worker runs, and the worker then
 * reads `obj->interface` from freed memory.
 *
 * Here: the pool has one thread (UV_THREADPOOL_SIZE=1) and a slow statement
 * on a second attachment keeps it busy. `rs.closeAsync(status)` is queued
 * behind it with the last reference to `rs` dropped, the GC runs, and the
 * wrapper is finalized while the close is still waiting for a thread.
 * Freed memory is poisoned (MALLOC_PERTURB_, tcache off) so the stale read
 * faults instead of silently reusing the old pointer.
 *
 *   docker run --rm --network fast-firebird-test-net \
 *     -e UV_THREADPOOL_SIZE=1 -e MALLOC_PERTURB_=165 \
 *     -e GLIBC_TUNABLES=glibc.malloc.tcache_count=0 \
 *     -e NODE_PATH=/opt/harness/node_modules \
 *     -v "$PWD/packages/native/scripts:/s:ro" fast-firebird-native-test:fb5 \
 *     node --expose-gc /s/repro-gc-uaf.cjs [--keep]
 *
 * Second bug, same family: `--mode=master` (see mainMaster below).
 *
 * Without --keep: the wrapper is collected before the close runs, then the
 * process dies with SIGSEGV (exit 139). With --keep (the JS reference is held
 * until the promise settles — fast-firebird's mitigation): clean exit 0.
 *
 * Env: FB_HOST (default fast-firebird-test-fb5), FB_PORT (3050),
 * FB_CLIENT_LIBRARY (default libfbclient.so).
 */
'use strict';
const fb = require('node-firebird-native-api');

const keep = process.argv.includes('--keep');
const host = process.env.FB_HOST || 'fast-firebird-test-fb5';
const port = process.env.FB_PORT || '3050';
const dbPath = `/var/lib/firebird/data/repro_gc_uaf_${process.pid}_${Date.now().toString(36)}.fdb`;
const url = `inet://${host}:${port}/${dbPath}`;

if (typeof global.gc !== 'function') {
  console.error('run with node --expose-gc');
  process.exit(2);
}

function dpb() {
  const user = Buffer.from('SYSDBA');
  const pass = Buffer.from('masterkey');
  return Buffer.concat([Buffer.from([1, 28, user.length]), user, Buffer.from([29, pass.length]), pass]);
}

const collected = new Set();
const registry = new FinalizationRegistry((tag) => {
  collected.add(tag);
  console.log(`GC: ${tag} wrapper finalized`);
});

const tick = () => new Promise((r) => setImmediate(r));

/**
 * --mode=master: formatStatus() (used for EVERY error raised by an Async
 * call, on the worker thread) formats through `masterHandles.begin()->first`,
 * a raw Master ObjectWrap pointer that stays in the addon's static map after
 * its JS object is collected (only disposeMaster() removes it). Load the
 * client several times, drop all Master objects but one, GC, then make any
 * call fail.
 */
async function mainMaster() {
  const lib = process.env.FB_CLIENT_LIBRARY || 'libfbclient.so';
  const masters = [];
  for (let i = 0; i < 8; i++) masters.push(fb.getMaster(lib));
  const live = masters.shift(); // the addon map iterates newest-first: keep the oldest
  masters.forEach((m, i) => registry.register(m, `Master#${i}`));
  masters.length = 0;
  for (let i = 0; i < 20 && collected.size < 7; i++) {
    global.gc();
    await tick();
  }
  console.log(`dropped Master wrappers collected: ${collected.size}/7`);
  const filler = [];
  for (let i = 0; i < 2000; i++) filler.push(live.getStatusSync());
  const st = live.getStatusSync();
  const d = dpb();
  try {
    await live.getDispatcherSync().attachDatabaseAsync(st, `inet://${host}:${port}//nonexistent/repro.fdb`, d.length, d);
  } catch (e) {
    console.log(`error formatted without crashing: ${e.message.split('\n')[0]}`);
  }
  for (const s of filler) s.disposeSync();
}

async function main() {
  if (process.argv.includes('--mode=master')) return mainMaster();
  const master = fb.getMaster(process.env.FB_CLIENT_LIBRARY || 'libfbclient.so');
  const disp = master.getDispatcherSync();
  const st = master.getStatusSync();
  const st2 = master.getStatusSync();
  const d = dpb();
  const att = await disp.createDatabaseAsync(st, url, d.length, d);
  const att2 = await disp.attachDatabaseAsync(st2, url, d.length, d);
  try {
    const tra = await att.startTransactionAsync(st, 0, undefined);
    const tra2 = await att2.startTransactionAsync(st2, 0, undefined);
    const stmt = await att.prepareAsync(st, tra, 0, 'select 1 from rdb$database', 3, 7);
    const outMeta = stmt.getOutputMetadataSync(st);
    const holder = [await stmt.openCursorAsync(st, tra, undefined, undefined, outMeta, 0)];
    registry.register(holder[0], 'ResultSet');

    // Occupy the only pool thread for ~1-2 s.
    const slow = att2.executeAsync(
      st2, tra2, 0,
      'execute block as declare i bigint = 0; begin while (i < 3000000) do i = i + 1; end',
      3, undefined, undefined, undefined, undefined,
    );
    await new Promise((r) => setTimeout(r, 50));

    // Queue the close; drop the last JS reference unless --keep.
    let kept = null;
    const close = (() => {
      const rs = holder.pop();
      if (keep) kept = rs;
      return rs.closeAsync(st);
    })();
    for (let i = 0; i < 20 && !collected.has('ResultSet'); i++) {
      global.gc();
      await tick();
    }
    console.log(`ResultSet wrapper collected before the queued close ran: ${collected.has('ResultSet')}`);
    // Reuse the freed chunk with other wrappers, like a busy process would.
    const filler = [];
    for (let i = 0; i < 2000; i++) filler.push(master.getStatusSync());
    await slow;
    await close; // worker thread dereferences the (possibly freed) ResultSet wrapper here
    void kept;
    for (const s of filler) s.disposeSync();
    console.log('close completed without crashing');
    await tra.commitAsync(st);
    await tra2.commitAsync(st2);
    await stmt.freeAsync(st);
  } finally {
    await att2.detachAsync(st2).catch(() => undefined);
    await att.dropDatabaseAsync(st).catch((e) => console.error('drop failed:', e.message));
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
