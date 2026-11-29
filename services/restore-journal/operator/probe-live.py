#!/usr/bin/env python3
"""Read the production journal and verify nonmutating rejected requests. Print statuses only."""
import argparse
import datetime as dt
import http.client
import json
from pathlib import Path
import ssl
import stat
import uuid

ORIGIN = 'lovelies-primary-journal.ikanisa.workers.dev'
PROJECT = 'ltqfplqevxztlswlzexn'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('custody_directory', type=Path)
    args = parser.parse_args()
    directory = args.custody_directory
    keyfile = directory / 'worker-secrets.json'
    if directory.is_symlink() or keyfile.is_symlink() or stat.S_IMODE(directory.stat().st_mode) != 0o700 or stat.S_IMODE(keyfile.stat().st_mode) != 0o600:
        raise SystemExit('invalid_custody_permissions')
    keys = json.loads(keyfile.read_text())
    roles = {'runtime':keys['RESTORE_JOURNAL_TOKEN'], 'admin':keys['RESTORE_JOURNAL_BOOTSTRAP_TOKEN'],
             'observer':keys['RESTORE_JOURNAL_OBSERVER_TOKEN'], 'health':keys['CUSTODY_HEALTH_TOKEN'], 'anonymous':None}
    context = ssl.create_default_context()
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    checks = []

    def call(role, path, status, *, post=False, writer=False, error=None):
        client = http.client.HTTPSConnection(ORIGIN, context=context, timeout=12)
        headers = {'Accept':'application/json', 'Accept-Encoding':'identity'}
        if roles[role]:
            headers['Authorization'] = 'Bearer ' + roles[role]
        if post:
            headers['Content-Type'] = 'application/json'
        if writer:
            headers['X-Lovelies-Writer-Protocol'] = 'lovelies-api-v15'
        try:
            client.request('POST' if post else 'GET', path, body=b'{}' if post else None, headers=headers)
            result = client.getresponse()
            if result.status != status or result.getheader('Content-Encoding') or 'no-store' not in result.getheader('Cache-Control',''):
                raise SystemExit(f'unexpected_response {role} {path} HTTP {result.status}')
            raw = result.read(32769)
            if len(raw) > 32768:
                raise SystemExit('response_too_large')
            body = json.loads(raw)
            if error and body.get('error') != error:
                raise SystemExit(f'unexpected_response_code {role} {path}')
            if status == 200 and path != '/healthz' and body.get('project_id') != PROJECT:
                raise SystemExit('unexpected_tenant')
            if path == '/healthz' and status == 200 and body != {'status':'ok','schema_version':1}:
                raise SystemExit('unexpected_health_payload')
            checks.append({'role':role,'method':'POST' if post else 'GET','path':path,'v15':writer,
                           'status':status, **({'error':body['error']} if 'error' in body else {})})
        finally:
            client.close()

    for role in ('anonymous','admin','observer','health'):
        call(role,'/v1/head',401,error='journal_authentication_required')
    for role in ('anonymous','runtime','admin','observer'):
        call(role,'/healthz',401,error='health_authentication_required')
    for role in ('runtime','health','observer'):
        call(role,'/v1/control/bootstrap',401,post=True,error='journal_authentication_required')
    for role in ('runtime','admin','health'):
        call(role,'/v3/inventory/late-observations',401,post=True,error='journal_authentication_required')
    call('observer','/v3/inventory/late-observations',400,post=True)
    call('runtime','/v1/recovery/begin',401,post=True,error='journal_authentication_required')
    call('health','/healthz',200)
    call('runtime','/v1/head',200)
    call('runtime','/v1/control',200)
    operation_id = str(uuid.uuid4())
    call('runtime','/v1/operations/'+operation_id,404)
    for path in ('/v1/admission','/v1/operations/prepare','/v1/download-operations/prepare',
                 '/v1/operations/'+operation_id+'/acknowledge','/v1/download-operations/'+operation_id+'/settle'):
        call('runtime',path,409,post=True,error='writer_protocol_unsupported')
        call('runtime',path,400,post=True,writer=True)
    print(json.dumps({'checked_at':dt.datetime.now(dt.timezone.utc).isoformat(), 'https_origin':'https://'+ORIGIN,
                      'tenant':PROJECT,'successful_state_mutations':0, 'checks':checks},indent=2))


if __name__ == '__main__':
    main()
