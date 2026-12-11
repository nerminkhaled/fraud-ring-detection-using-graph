"""Launch a separate MongoDB instance and Node.js server on Windows."""
from pathlib import Path
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

ROOT = Path(__file__).resolve().parent
PORT = 8766
MONGO_PORT = 27038
BROWSER_URL = f"http://127.0.0.1:{PORT}/"
CREATE_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def find_mongod():
    binary = shutil.which("mongod")
    if binary:
        return binary
    base = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "MongoDB" / "Server"
    candidates = sorted(base.glob("*/bin/mongod.exe"), reverse=True)
    if not candidates:
        raise RuntimeError("Install MongoDB Community Server, then run Start-FraudGuard.cmd again.")
    return str(candidates[0])


def port_open(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=.4):
            return True
    except OSError:
        return False


def launch():
    if port_open(PORT):
        raise RuntimeError(f"Port {PORT} is already in use. Close the other instance and try again.")
    env = os.environ.copy()
    env.update(PORT=str(PORT), FRAUDGUARD_PYTHON=sys.executable)
    mongo = None
    server = None
    if "MONGO_URI" not in env:
        if port_open(MONGO_PORT):
            raise RuntimeError(f"Port {MONGO_PORT} is already in use. Close the other instance or set MONGO_URI.")
        directory = ROOT / ".local" / "mongo"
        directory.mkdir(parents=True, exist_ok=True)
        binary = find_mongod()
        env["MONGO_URI"] = f"mongodb://127.0.0.1:{MONGO_PORT}/fraudguard_local"
        mongo = subprocess.Popen([binary,"--dbpath",str(directory),"--bind_ip","127.0.0.1",
            "--port",str(MONGO_PORT),"--logpath",str(directory.parent / "mongod.log"),"--logappend"],
            creationflags=CREATE_FLAGS)
    try:
        if mongo:
            for _ in range(80):
                if port_open(MONGO_PORT):
                    break
                if mongo.poll() is not None:
                    raise RuntimeError("MongoDB could not start. See .local/mongod.log.")
                time.sleep(.25)
            else:
                raise RuntimeError("MongoDB did not respond. See .local/mongod.log.")
        server = subprocess.Popen(["node", "server/index.js"], cwd=ROOT, env=env)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        for _ in range(90):
            if server.poll() is not None:
                raise RuntimeError("The Express server stopped during startup.")
            try:
                with opener.open(BROWSER_URL + "api/health", timeout=.6):
                    break
            except (OSError, urllib.error.URLError):
                time.sleep(.25)
        else:
            raise RuntimeError("The server did not respond on " + BROWSER_URL)
        print("Open " + BROWSER_URL, flush=True)
        webbrowser.open(BROWSER_URL)
        return server.wait()
    except KeyboardInterrupt:
        return 0
    finally:
        for process in (server,mongo):
            if process and process.poll() is None:
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.terminate()
                    process.wait(timeout=5)


if __name__ == "__main__":
    try:
        sys.exit(launch())
    except (OSError, RuntimeError) as exc:
        print(exc,file=sys.stderr)
        sys.exit(1)
