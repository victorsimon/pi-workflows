"""POSIX native Pi TUI test. Temporary config, fake model/delegates, no provider calls."""
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time
import sys

ROOT = Path(__file__).resolve().parents[1]
BUDGET = "--budget" in sys.argv
PROFILES = "--profiles" in sys.argv
AUTO = "--auto" in sys.argv
REVISION = "--revise" in sys.argv
VERIFIED = "--verify" in sys.argv
RECOVERY = "--recover" in sys.argv
WRITER = "--writer" in sys.argv or VERIFIED or RECOVERY
NODE = shutil.which("node")
assert NODE, "Node is required"
CLI = subprocess.check_output([
    NODE, "--input-type=module", "-e",
    'import {fileURLToPath} from "node:url"; console.log(fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent"))));',
], cwd=ROOT, text=True).strip()

with tempfile.TemporaryDirectory(prefix="pi-workflows-tui-") as agent:
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 160, 0, 0))
    config = Path(agent) / "agent"
    project = Path(agent) / "project"
    config.mkdir()
    project.mkdir()
    env = dict(os.environ, PI_CODING_AGENT_DIR=str(config), TERM="xterm-256color", PI_OFFLINE="1")
    if RECOVERY:
        env["PI_WORKFLOWS_SMOKE_RECOVERY"] = "1"
    if VERIFIED:
        env["PI_WORKFLOWS_SMOKE_VERIFIED"] = "1"
    if WRITER or AUTO:
        git_env = {key: value for key, value in env.items() if not key.startswith("GIT_")}
        git_env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null")
        (project / "file.txt").write_text("old\n")
        for args in (["init", "-q"], ["add", "file.txt"], ["commit", "-qm", "base"]):
            subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", "-c", "user.name=Workflow Test", "-c", "user.email=workflow@example.invalid", *args], cwd=project, env=git_env, check=True, capture_output=True)
    process = subprocess.Popen([
        NODE, CLI, "--offline", "--no-session", "--no-extensions", "--no-mcp", "--no-skills",
        "--no-context-files", "--no-prompt-templates", "--no-approve", "--use-theme", "dark",
        "-e", str(ROOT / "test/fixtures/tui-workflow.ts"),
    ], stdin=slave, stdout=slave, stderr=slave, cwd=project, env=env)
    os.close(slave)
    output = bytearray()

    def collect(seconds):
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            if select.select([master], [], [], min(0.1, max(0, until - time.monotonic())))[0]:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                output.extend(chunk)
                if b"\x1b[6n" in chunk:
                    os.write(master, b"\x1b[1;1R")

    def wait_for(text, timeout=8):
        until = time.monotonic() + timeout
        while text not in output.decode("utf-8", errors="replace"):
            assert time.monotonic() < until, f"Missing {text!r}: {output[-5000:]!r}"
            assert process.poll() is None, f"Pi exited: {output[-5000:]!r}"
            collect(0.1)

    def approve(categories=1, choose_medium_alternative=False):
        for i in range(categories):
            wait_for('Modelo ·')
            if choose_medium_alternative and i == 1: os.write(master,b'\x1b[B'); collect(.1)
            output.clear(); os.write(master,b'\r')
            wait_for('Effort ·'); output.clear(); os.write(master,b'\r')
        wait_for('Activar límites de presupuesto')
        if BUDGET: os.write(master,b'\x1b[B'); collect(.1)
        output.clear(); os.write(master,b'\r')
        if BUDGET:
            wait_for('Límites sugeridos editables'); output.clear(); os.write(master,b'\r')
        wait_for('Ejecutar este plan'); output.clear(); os.write(master,b'\r')

    try:
        collect(2)
        if AUTO:
            os.write(master,b'/workflow auto on\r')
            wait_for('Activar routing'); os.write(master,b'\r'); wait_for('Workflow auto: ON'); os.write(master,b'\x1b'); collect(.3)
        os.write(master, b"/workflow-profiles-smoke\r" if PROFILES else b"/workflow-auto-smoke\r" if AUTO else b"/workflow-revision-smoke\r" if REVISION else b"/workflow-verified-smoke\r" if VERIFIED else b"/workflow-writer-smoke\r" if WRITER else b"/workflow-smoke\r")
        approve(3 if PROFILES else 1 if AUTO or REVISION or WRITER else 2, choose_medium_alternative=PROFILES)
        collect(0.3)
        os.write(master, b"\x1b\x17")  # Ctrl+Alt+W opens dashboard without stopping the run.
        wait_for("NODO")
        if PROFILES:
            os.write(master,b'\x1b'); wait_for('PROFILES_SMOKE_PASSED'); output.clear()
            os.write(master,b'/reload\r'); collect(2); os.write(master,b'/workflow-profiles-smoke\r')
            approve(3); wait_for('PROFILES_SMOKE_PASSED')
        elif AUTO:
            wait_for('w1/area-1'); wait_for('w1/area-2'); os.write(master,b'\x1b')
            wait_for('AUTO_FIRST_PASSED'); output.clear()
            os.write(master,b'/workflow-auto-baseline-smoke\r')
            approve(); wait_for('AUTO_SMOKE_PASSED')
            run=json.loads((config/'auto-smoke.json').read_text())['id']
            output.clear(); os.write(master,f'/workflow assess {run}\r'.encode()); wait_for('Valoraci'); os.write(master,b'\r')
            wait_for('Guardar esta valoraci'); os.write(master,b'\r'); wait_for('humana guardada'); os.write(master,b'\x1b')
            collect(.5); output.clear(); os.write(master,b'/workflow benchmark native-auto\r'); wait_for('Comparaci'); wait_for('comparable')
            os.write(master,b'\x1b'); collect(.3); output.clear(); os.write(master,b'/reload\r'); wait_for('Reloaded keybindings')
            os.write(master,b'/workflow auto status'); collect(.3); os.write(master,b'\r'); wait_for('Workflow auto: OFF')
            os.write(master,b'\x1b')
        elif REVISION:
            wait_for("Aprobar plan v2", timeout=15)
            os.write(master, b"\x1b[B\x1b[B\r")
            wait_for("REVISION_SMOKE_PASSED", timeout=15)
        elif WRITER:
            wait_for("w1/write")
            wait_for("Guardar este parche", timeout=20)
            output.clear()
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 10, 48, 0, 0))
            process.send_signal(signal.SIGWINCH)
            wait_for("No guardar"); wait_for("Sí · guardar")
            output.clear(); os.write(master, b"\x1b[B\r"); wait_for("diff --git")
            output.clear(); os.write(master, b"\x1b"); wait_for("No guardar")
            os.write(master, b"\x1b[B\x1b[B\r")
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 160, 0, 0))
            process.send_signal(signal.SIGWINCH)
            wait_for("VERIFICATION_SMOKE_PASSED" if VERIFIED else "WRITER_SMOKE_PASSED", timeout=15)
        else:
            wait_for("w1/a")
            wait_for("w1/b")
            collect(3.5)
            os.write(master, b"\x1b")
            wait_for("WORKFLOW_SMOKE_PASSED", timeout=10)
        if RECOVERY:
            output.clear()
            os.write(master, b"/reload\r")
            collect(2)
            os.write(master, b"/workflow\r")
            wait_for("NODO")
            wait_for("w1/write")
            os.write(master, b"\r")
            wait_for("Confirmed saved run")
            os.write(master, b"\x1b")
            collect(0.2)
            os.write(master, b"\x1b")
            collect(0.2)
            os.write(master, b"/workflow-recovery-assert\r")
            wait_for("RECOVERY_SMOKE_PASSED")
        collect(0.2)
        os.write(master, b"\x03")
        collect(0.2)
        os.write(master, b"\x03")
        collect(0.8)
    finally:
        os.close(master)
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=2)
    assert process.returncode == 0, process.returncode
    print("PASS: native model/effort first, optional budget opt-in/editor, final documented approval; no provider calls." if BUDGET else "PASS: native Markdown proposal without DAG editor, per-category model/effort, different models, remembered project proposals after reload and exact recovery; no provider calls." if PROFILES else "PASS: native auto opt-in, independent effort, multi/single exact approvals, matched benchmark, human assessment and OFF after reload; no provider calls." if AUTO else "PASS: native planner generates v2, TUI explicitly approves new stages, exact hashes/history/budget retained; no model calls." if REVISION else "PASS: native /reload restores durable writer history and artifacts without delegated calls, publication or source changes." if RECOVERY else "PASS: two explorers, typed design, writer, real Docker checks, independent review and hash-bound evidence; no model calls." if VERIFIED else "PASS: native scoped writer, worktree and separate patch review; source unchanged; no model calls." if WRITER else "PASS: native Markdown proposal, model/effort selection, approval, parallel DAG and live dashboard; no model calls.")
