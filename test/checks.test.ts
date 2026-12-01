import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { CheckRunner, type CheckSpec } from '../src/checks.ts';

const enabled = process.env.PI_WORKFLOWS_DOCKER_TESTS === '1';
async function fixture(t: TestContext, specs: CheckSpec[]) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-check-test-'));
  const input = join(directory, 'input'); await fs.mkdir(input, { mode: 0o755 });
  await fs.writeFile(join(input, 'message.txt'), 'new\n', { mode: 0o444 });
  const runner = await CheckRunner.prepare(specs, new AbortController().signal);
  t.after(async () => { await runner.dispose(); await fs.rm(directory, { recursive: true, force: true }); });
  return { input, runner };
}

test('remote Docker endpoints are rejected without executing a check', async t => {
  const oldHost = process.env.DOCKER_HOST, oldContext = process.env.DOCKER_CONTEXT;
  process.env.DOCKER_HOST = 'ssh://example.invalid'; delete process.env.DOCKER_CONTEXT;
  t.after(() => {
    if (oldHost === undefined) delete process.env.DOCKER_HOST; else process.env.DOCKER_HOST = oldHost;
    if (oldContext === undefined) delete process.env.DOCKER_CONTEXT; else process.env.DOCKER_CONTEXT = oldContext;
  });
  await assert.rejects(() => CheckRunner.prepare([{ id: 'remote', image: 'alpine:latest', argv: ['true'] }], new AbortController().signal), /local Unix Docker endpoint/);
});

test('Docker checks are nonroot, read-only, offline, resource limited and receive no host environment', { skip: !enabled }, async t => {
  const old = process.env.PI_WF_PRIVATE_SENTINEL;
  process.env.PI_WF_PRIVATE_SENTINEL = 'not-for-container';
  t.after(() => { if (old === undefined) delete process.env.PI_WF_PRIVATE_SENTINEL; else process.env.PI_WF_PRIVATE_SENTINEL = old; });
  const script = 'test "$(id -u)" = 65534 && test "$(cat message.txt)" = new && ! touch message.txt && ! touch /outside && test ! -S /var/run/docker.sock && test -z "$PI_WF_PRIVATE_SENTINEL" && test "$(ls /sys/class/net)" = lo && test "$(cat /sys/fs/cgroup/memory.max)" = 536870912 && test "$(cat /sys/fs/cgroup/pids.max)" = 32 && printf "CHECK_OK\\n"';
  const f = await fixture(t, [{ id: 'safe', image: 'alpine:latest', argv: ['/bin/sh', '-c', script] }]);
  const result = (await f.runner.run(f.input, 'snapshot', new AbortController().signal))[0]!;
  assert.equal(result.status, 'passed');
  assert.match(result.output.toString(), /CHECK_OK/);
  assert.equal(result.cleanup, true);
  assert.match(result.imageId, /^sha256:[a-f0-9]{64}$/);
});

for (const cause of ['exit', 'timeout', 'output', 'cancel'] as const) {
  test(`Docker ${cause} cannot produce a passing check and leaves no container`, { skip: !enabled }, async t => {
    const controller = new AbortController();
    const script = cause === 'exit' ? 'echo failed; exit 7' : cause === 'output' ? 'yes output' : 'sleep 10';
    const f = await fixture(t, [{ id: 'test', image: 'alpine:latest', argv: ['/bin/sh', '-c', script], timeoutSeconds: cause === 'timeout' ? 1 : 10 }]);
    const timer = cause === 'cancel' ? setTimeout(() => controller.abort(), 400) : undefined;
    const result = (await f.runner.run(f.input, 'snapshot', controller.signal))[0]!;
    clearTimeout(timer);
    assert.notEqual(result.status, 'passed');
    assert.equal(result.cleanup, true);
    assert.ok(result.output.length <= 64 * 1024);
    const containers = execFileSync('docker', ['ps', '-aq', '--filter', `name=^/${result.container}$`], { encoding: 'utf8' }).trim();
    assert.equal(containers, '');
  });
}
