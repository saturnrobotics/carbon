"""Kong stays this deployment's Supabase API gateway; upstream moved to Envoy.

Upstream replaced Kong with an Envoy ``gateway`` service
(``simple-docker-caddy/envoy/``) and deleted ``packages/dev/docker/kong.yml``.
This deployment keeps Kong 2.8.1, the gateway production already runs, because
both of its gateway safeguards are Kong plugin code tested against a real Kong
(``auth/test_kong_*.py``):

- ``auth/kong-authz-api.lua``: HQ's ``authz_api`` claim (authz_api_claim.py);
- ``auth/kong-storage-gate.lua``: Storage's S3 protocol and signed resumable
  uploads (storage_api.py).

Porting them to Envoy's Lua filter is its own reviewed change, not part of a
sync. ``kong.yml`` beside this file is upstream's last Kong route table,
unchanged. ``configure`` swaps upstream's Envoy service for the Kong service
upstream ran with that table, and points the services that called the gateway
at Kong. It fails closed when upstream's gateway is not the Envoy service it
expects, or when another service still names it.
"""

import copy
import json
import re

import yaml

SOURCE = "contrib/deploying/gcp-tailscale/kong.yml"
# Removed from the route table: the database admin API (absent from this
# deployment) and SAML, which is off.
DROPPED = ("meta", "auth-v1-sso")
UPSTREAM = re.compile(r"envoyproxy/envoy:v\d+(?:\.\d+)*")
TARGET = "/home/kong/kong.yml"
# Upstream's service at 85d9006e (docker-compose.prod.yml), before Envoy.
SERVICE = {
    "image": "kong:2.8.1",
    "networks": ["internal"],
    "environment": {
        "KONG_DATABASE": "off",
        "KONG_DECLARATIVE_CONFIG": TARGET,
        "KONG_DNS_ORDER": "LAST,A,CNAME",
        "KONG_PLUGINS": "request-transformer,cors,key-auth,acl,basic-auth",
    },
    "volumes": [{"type": "bind", "source": "", "target": TARGET, "read_only": True}],
    "healthcheck": {"test": ["CMD", "kong", "health"], "interval": "15s", "timeout": "5s", "retries": 10},
}


def routes(repo):
    """Upstream's Kong route table without the services this deployment never exposes."""
    gateway = yaml.safe_load((repo / SOURCE).read_text())
    gateway["services"] = [service for service in gateway["services"] if service["name"] not in DROPPED]
    return gateway


def configure(services, config_path):
    """Replace upstream's Envoy gateway with Kong reading ``config_path``."""
    gateway = services.pop("gateway", None)
    if not isinstance(gateway, dict) or not UPSTREAM.fullmatch(str(gateway.get("image", ""))):
        raise ValueError("Upstream's compose file has no Envoy gateway to replace; review kong_gateway.py")
    if "kong" in services:
        raise ValueError("Upstream's compose file already defines kong; review kong_gateway.py")
    kong = copy.deepcopy(SERVICE)
    kong["volumes"][0]["source"] = str(config_path)
    services["kong"] = kong
    for service in services.values():
        environment = service.get("environment", {})
        for key, value in environment.items():
            if isinstance(value, str):
                environment[key] = value.replace("http://gateway:8000", "http://kong:8000")
    named = sorted(name for name, service in services.items() if re.search(r"\bgateway:\d", json.dumps(service)))
    if named:
        raise ValueError("Services still call upstream's gateway: " + ", ".join(named) + "; review kong_gateway.py")
