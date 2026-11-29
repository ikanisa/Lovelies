#!/usr/bin/env python3
"""Test the empty primary marker handoff in a fresh loopback-only PostgreSQL cluster."""
import argparse
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", type=Path, help="directory containing initdb, pg_ctl and psql")
    parser.add_argument("--scratch", type=Path, help="parent directory for an isolated temporary cluster")
    args = parser.parse_args()
    pg_bin = args.pg_bin
    if pg_bin is None:
        config = shutil.which("pg_config")
        if not config:
            parser.error("supply --pg-bin or put pg_config on PATH")
        pg_bin = Path(subprocess.check_output([config, "--bindir"], text=True).strip())
    repository = Path(__file__).resolve().parents[3]
    admin_password = secrets.token_hex(32)
    with tempfile.TemporaryDirectory(prefix="lovelies-pg.", dir=args.scratch) as temporary:
        directory = Path(temporary)
        data = directory / "db"
        password_file = directory / "pw"
        password_file.write_text(admin_password)
        password_file.chmod(0o600)
        with socket.socket() as available:
            available.bind(("127.0.0.1", 0))
            port = available.getsockname()[1]
        subprocess.run([pg_bin / "initdb", "-D", data, "-U", "postgres", "--no-locale", "--encoding=UTF8",
                        "--auth-local=scram-sha-256", "--auth-host=scram-sha-256", "--pwfile=" + str(password_file)],
                       check=True, stdout=subprocess.DEVNULL)
        password_file.unlink()
        subprocess.run([pg_bin / "pg_ctl", "-D", data, "-l", directory / "server.log", "-o",
                        f"-p {port} -h 127.0.0.1 -c unix_socket_directories=''", "-w", "start"],
                       check=True, stdout=subprocess.DEVNULL)
        try:
            env = {**os.environ, "LOVELIES_DISPOSABLE_PG_TEST":"1", "TEST_DATABASE_URL": f"postgres://postgres:{admin_password}@127.0.0.1:{port}/postgres"}
            return subprocess.run(["node", "--experimental-transform-types", "--test", "--test-concurrency=1",
                                   "services/restore-journal/test/combined-schema-custody.test.mjs",
                                   "services/restore-journal/test/primary-genesis.test.mjs"],
                                  cwd=repository, env=env).returncode
        finally:
            subprocess.run([pg_bin / "pg_ctl", "-D", data, "-w", "-m", "fast", "stop"],
                           check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    raise SystemExit(main())
