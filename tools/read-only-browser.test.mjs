import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// installReadOnlyBrowser runs inside a page, against that page's globals. This
// loads it into a context holding only the few globals it touches, so the
// guard's own decisions can be read without a browser.
function guarded(options) {
  const native = [];
  const reports = [];
  const context = vm.createContext({
    URL, Response, Promise, TypeError, WeakMap, String,
    module: { exports: {} },
    location: { href: 'https://app.example.test/start' },
    fetch: (input, init) => { native.push([input, init?.method ?? 'GET']); return Promise.resolve('native'); },
    document: { addEventListener() {} },
    HTMLElement: class { click() {} },
    HTMLAnchorElement: class {},
    HTMLAreaElement: class {},
    EventTarget: class { dispatchEvent() {} },
    report: record => reports.push(record),
  });
  vm.runInContext(fs.readFileSync(new URL('./read-only-browser.js', import.meta.url), 'utf8'), context);
  context.module.exports.installReadOnlyBrowser({ reportName: 'report', ...options });
  return { fetch: context.fetch, native, reports };
}

const telemetry = [{ path: '/collect', hostnameSuffix: 'telemetry.example.test' }];
const UNPARSEABLE = 'https://[not-a-host';

test('a write to a URL that does not parse is refused, never excused as telemetry', async () => {
  const { fetch, native, reports } = guarded({ telemetry });
  assert.throws(() => new URL(UNPARSEABLE, 'https://app.example.test/start'), TypeError);
  await assert.rejects(fetch(UNPARSEABLE, { method: 'POST' }), /Read-only verification refused POST/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(native, []);
  assert.deepEqual(reports.map(record => ({ ...record })), [{ api: 'POST', path: '', unavailable: false }]);
});

test('the same write to a telemetry URL is answered without reaching the network or being reported', async () => {
  const { fetch, native, reports } = guarded({ telemetry });
  const answer = await fetch('https://eu.telemetry.example.test/collect', { method: 'POST' });
  assert.equal(answer.status, 204);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(native, []);
  assert.deepEqual(reports, []);
});
