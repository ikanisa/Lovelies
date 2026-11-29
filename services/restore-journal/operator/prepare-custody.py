#!/usr/bin/env python3
"""Generate a new single-tenant journal custody package without emitting secrets."""
import argparse
import json
import os
from pathlib import Path
import secrets
import uuid

ORIGIN = 'https://lovelies-primary-journal.ikanisa.workers.dev'


def private_file(path, contents):
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as output:
        output.write(contents)
        output.flush()
        os.fsync(output.fileno())


def environment(values):
    return ''.join(f'{key}={value}\n' for key, value in values.items())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('new_private_directory', type=Path)
    args = parser.parse_args()
    directory = args.new_private_directory.absolute()
    os.umask(0o077)
    directory.mkdir(mode=0o700, parents=False, exist_ok=False)
    names = ('RESTORE_JOURNAL_TOKEN', 'RESTORE_JOURNAL_BOOTSTRAP_TOKEN',
             'RESTORE_JOURNAL_OBSERVER_TOKEN', 'CUSTODY_HEALTH_TOKEN')
    keys = {name: secrets.token_urlsafe(48) for name in names}
    assert len(set(keys.values())) == len(names)
    private_file(directory / 'worker-secrets.json', json.dumps(keys) + '\n')
    private_file(directory / 'runtime.env', environment({'RESTORE_JOURNAL_URL': ORIGIN, names[0]: keys[names[0]]}))
    private_file(directory / 'operator.env', environment({
        'CUSTODY_SERVICE_ORIGIN': ORIGIN, 'RESTORE_DATABASE_ID': str(uuid.uuid4()), 'RESTORE_BOOTSTRAP_ID': str(uuid.uuid4()),
        names[0]: keys[names[0]], names[1]: keys[names[1]], names[3]: keys[names[3]],
    }))
    private_file(directory / 'observer.env', environment({'CUSTODY_SERVICE_ORIGIN': ORIGIN, names[2]: keys[names[2]]}))
    print('Sealed four credentials and two stable genesis identifiers in:', directory)


if __name__ == '__main__':
    main()
