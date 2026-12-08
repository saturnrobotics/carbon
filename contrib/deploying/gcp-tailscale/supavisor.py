"""Upstream's Supavisor connection pooler is left out; the apps connect directly.

Upstream added ``supavisor`` and pointed the apps' pool at it
(``SUPABASE_DB_POOLER_URL``). It needs a ``_supabase`` database, a ``pgbouncer``
login role sharing the postgres password, and ``pgbouncer.get_auth`` (which
returns password hashes). ``postgres/03-pooler.sh`` creates them only when a
data volume is first initialized, so an existing volume would never get them.
It also needs two new secrets. Without the pooler URL,
``packages/database/src/client.ts`` connects through ``SUPABASE_DB_URL``, as
production does today: each app process holds one pool of 16 connections, well
under the 200 that wal_g.py configures.

``omit`` removes the service, the apps' pooler URL and the init script. It
fails closed if upstream's shape changed, so a new reference to the pooler
cannot ship unnoticed.
"""

import json

INIT_SCRIPT = "/contrib/deploying/simple-docker-caddy/postgres/03-pooler.sh"


def omit(services):
    """Drop Supavisor and everything that only it uses."""
    if "supavisor" not in services:
        raise ValueError("Upstream's compose file has no supavisor service; review supavisor.py")
    del services["supavisor"]
    for app in ("erp", "mes"):
        pooler = services[app]["environment"].pop("SUPABASE_DB_POOLER_URL", "")
        if "@supavisor:" not in pooler:
            raise ValueError(f"Upstream's {app} service has no Supavisor pooler URL; review supavisor.py")
    volumes = services["postgres"]["volumes"]
    scripts = [volume for volume in volumes if isinstance(volume, dict) and str(volume.get("source", "")).endswith(INIT_SCRIPT)]
    if len(scripts) != 1:
        raise ValueError("Upstream's postgres service has no pooler init script; review supavisor.py")
    volumes.remove(scripts[0])
    named = sorted(name for name, service in services.items() if "supavisor" in json.dumps(service))
    if named:
        raise ValueError("Services still use Supavisor: " + ", ".join(named) + "; review supavisor.py")
