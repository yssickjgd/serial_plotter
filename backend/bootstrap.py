"""Create an isolated runtime once and start a new local instance."""
import argparse
from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import time
import venv


ROOT = Path(__file__).resolve().parent.parent


@contextmanager
def setup_lock(engine):
    base = ROOT / ".venv-v3"
    base.mkdir(exist_ok=True)
    with (base / (engine + ".lock")).open("a+b") as lock:
        if os.name == "nt":
            import msvcrt
            while True:
                lock.seek(0)
                try:
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError as error:
                    if error.winerror not in (None, 33) and error.errno != 13:
                        raise
                    time.sleep(.25)
            try:
                yield base / engine
            finally:
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                yield base / engine
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)


def prepare_environment(engine, directory):
    executable = directory / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not executable.is_file():
        venv.EnvBuilder(with_pip=True).create(directory)
    requirements = ROOT / "backend" / "requirements.txt"
    cuda = ROOT / "backend" / "requirements-cuda.txt"
    digest = hashlib.sha256(requirements.read_bytes() + (cuda.read_bytes() if engine == "cuda" else b"")).hexdigest()
    marker = directory / "requirements.sha256"
    if not marker.is_file() or marker.read_text("ascii") != digest:
        subprocess.run([executable, "-m", "pip", "install", "--only-binary=:all:",
                        "-r", cuda if engine == "cuda" else requirements], check=True)
        marker.write_text(digest, encoding="ascii")
    return executable


def environment(engine):
    with setup_lock(engine) as directory:
        return prepare_environment(engine, directory)


def gpu_available():
    try:
        probe = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
                               capture_output=True, check=False, timeout=5)
        return probe.returncode == 0 and bool(probe.stdout.strip())
    except (OSError, subprocess.TimeoutExpired):
        return False


def main():
    parser = argparse.ArgumentParser(description="Start an independent SerialPlotter V3 instance")
    parser.add_argument("--engine", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--no-open", action="store_true")
    args = parser.parse_args()
    if sys.version_info < (3, 12):
        raise SystemExit("需要 Python 3.12 或以上版本")
    engine = args.engine
    if engine == "cuda" and not gpu_available():
        print("未检测到可用 NVIDIA GPU，将使用 CPU。", flush=True)
        engine = "cpu"
    try:
        executable = environment(engine)
    except subprocess.CalledProcessError:
        if engine == "cpu":
            raise
        print("CUDA 依赖安装失败，将使用 CPU。", flush=True)
        executable, engine = environment("cpu"), "cpu"
    command = [executable, "-m", "backend.service", "--engine", engine, "--port", str(args.port)]
    if not args.no_open:
        command.append("--open")
    try:
        return subprocess.call(command, cwd=ROOT)
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
