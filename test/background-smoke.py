"""Real Pi close/reopen, detached supervisor, fake models; no provider calls."""
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import shutil
import struct
import subprocess
import tempfile
import termios
import time
import sys

ROOT = Path(__file__).resolve().parents[1]
MULTIPLE = '--multi-writer' in sys.argv
WRITER = '--writer' in sys.argv or MULTIPLE
REVISION = '--revise' in sys.argv
assert not (WRITER and REVISION), 'Use separate native regression variants'
NODE = shutil.which('node')
CLI = subprocess.check_output([NODE, '--input-type=module', '-e', 'import {fileURLToPath} from "node:url"; console.log(fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent"))));'], cwd=ROOT, text=True).strip()
with tempfile.TemporaryDirectory(prefix='pi-background-tui-') as directory:
    config = Path(directory) / 'agent'; config.mkdir()
    project = Path(directory) / 'project'; project.mkdir()
    env = dict(os.environ, PI_CODING_AGENT_DIR=str(config), TERM='xterm-256color', PI_OFFLINE='1')
    if REVISION:
        env['PI_WORKFLOWS_BG_REVISION'] = '1'
    if MULTIPLE:
        env['PI_WORKFLOWS_BG_MULTI'] = '1'
    if WRITER:
        env['PI_WORKFLOWS_BG_WRITER'] = '1'
        git_env = {key: value for key, value in env.items() if not key.startswith('GIT_')}
        git_env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
        (project/'file.txt').write_text('old\n')
        if MULTIPLE:
            (project/'other.txt').write_text('old\n')
        for args in (['init', '-q'], ['add', '.'], ['commit', '-qm', 'Base']):
            subprocess.run(['git', '-c', 'init.templateDir=', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', *args], cwd=project, env=git_env, check=True, capture_output=True)
    process = None; master = None; output = bytearray()

    def collect(seconds):
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            if select.select([master], [], [], min(0.1, max(0, until-time.monotonic())))[0]:
                try: chunk = os.read(master, 65536)
                except OSError: break
                if not chunk: break
                output.extend(chunk)
                if b'\x1b[6n' in chunk: os.write(master, b'\x1b[1;1R')

    def wait(text, timeout=12):
        until = time.monotonic()+timeout
        while text not in output.decode('utf-8', errors='replace'):
            assert time.monotonic() < until, f'Missing {text}: {output[-5000:]!r}'
            assert process.poll() is None, f'Pi exited: {output[-5000:]!r}'
            collect(0.1)

    def start():
        global process, master, output
        output = bytearray()
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 160, 0, 0))
        process = subprocess.Popen([NODE, CLI, '--offline', '--no-session', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-approve', '-e', str(ROOT/'test/fixtures/tui-workflow.ts')], stdin=slave, stdout=slave, stderr=slave, cwd=project, env=env)
        os.close(slave); collect(2)

    def close():
        global process, master
        if process is None: return
        os.write(master, b'\x03'); collect(0.2); os.write(master, b'\x03'); collect(0.8)
        try: process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.terminate(); process.wait(timeout=3)
        os.close(master); master = None
        assert process.returncode == 0, process.returncode
        process = None

    try:
        start()
        os.write(master, b'/workflow-background-smoke\r')
        wait('DAG guardado en')
        wait('Modelo ·'); output.clear(); os.write(master, b'\r')
        wait('Effort ·'); output.clear(); os.write(master, b'\r')
        wait('Activar límites de presupuesto'); output.clear(); os.write(master, b'\r')
        wait('Ejecutar este plan'); os.write(master, b'\r')
        wait('BACKGROUND_STARTED')
        job = json.loads((config/'background-smoke.json').read_text())['id']
        close()  # Must exit while the separately-owned worker is still executing.
        start()
        os.write(master, f'/workflow reconnect {job}\r'.encode())
        wait('Adoptar el control'); os.write(master, b'\r')
        if REVISION:
            wait('awaiting_revision', timeout=30)
            os.write(master, f'/workflow revise {job}\r'.encode())
            wait('Aprobar plan v2 en segundo plano'); os.write(master, b'\r')
        if WRITER:
            wait('awaiting_publication', timeout=75 if MULTIPLE else 45)
            os.write(master, f'/workflow review {job}\r'.encode())
            wait('Guardar este parche en segundo plano'); os.write(master, b'\r')
        wait('completed', timeout=45 if REVISION else 25)
        collect(0.3)
        os.write(master, b'/workflow-background-assert\r')
        wait('BACKGROUND_REOPEN_PASSED')
        close()
        print('PASS: detached planner survives Pi close/reopen, new owner explicitly approves hash-bound v2, cumulative budget and attempts preserved; no provider calls.' if REVISION else 'PASS: two isolated writers survive Pi close/reopen; individual plus COMBINED Docker checks, independent review and explicit combined publication pass; originals intact; no provider calls.' if MULTIPLE else 'PASS: detached writer survives Pi exit, Docker checks and independent review pass, new Pi adopts and explicitly approves hash-bound patch; source unchanged; no provider calls.' if WRITER else 'PASS: Pi exits during a detached run, a new Pi reconnects/adopts without restart, two model results survive; no provider calls.')
    finally:
        if process is not None:
            process.terminate()
            try: process.wait(timeout=3)
            except subprocess.TimeoutExpired: process.kill(); process.wait(timeout=3)
            if master is not None: os.close(master)
        # Cleanup only this temporary test project, via authenticated IPC, never cached PIDs.
        subprocess.run([NODE, '--input-type=module', '-e', 'import {listJobs,request} from "./src/supervisor.ts"; for(const j of await listJobs(process.argv[1],process.argv[2])){try{const s=await request(j,"test-cleanup","test-cleanup","status");await request(j,"test-cleanup","test-cleanup","adopt",{generation:s.generation});await request(j,"test-cleanup","test-cleanup","cancel");}catch{}}', str(config/'workflows/supervisors'), str(project)], cwd=ROOT, capture_output=True, timeout=10)
