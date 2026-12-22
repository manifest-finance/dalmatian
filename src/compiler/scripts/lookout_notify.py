#!/usr/bin/env python3
"""Dalmatian notify script, attached by the rule compiler (src/compiler) to every Dalmatian monitor.

Tenants never supply scripts; this is the only one in a snapshot. OZ Monitor runs it as `python3 -c` with a
JSON object on stdin: {"monitor_match": {"EVM": {...}}, "args": [...]}.

args (set per monitor by the rule compiler):
  [0] team ID   [1] team slug   [2] monitor name as the team wrote it   [3] severity
  [4] state-key prefix: where the monitor's check keeps its state (team ID, chain, name)
  [5] the monitor's reason, or "" when it has none and a check follows; carried in the envelope for the alert
  [6] the monitor's check as JSON, only for a check that runs here (every one but eoa_approval); eoa_approval runs as the monitor's trigger condition instead

A monitor with a check alerts only when the check fires (see "Stateful checks" below). The check's result goes first in the envelope's fields.

It POSTs one lookout.alert.v1 envelope (schema/lookout.alert.v1.json, which the router validates
strictly: closed object, no extra keys) per matched event to LOOKOUT_ALERT_URL (deployment-level
env var, inherited from the engine process). That route is AWS_IAM-authorized, so every
request is SigV4-signed (service execute-api) with the engine task role's credentials, found
the way the AWS SDKs find them: AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, then the ECS
container credentials endpoint. Without usable credentials it sends nothing and exits
non-zero; redirects are refused and only a 2xx counts as delivered. A 429, a 5xx or a network failure is retried, signed
afresh, inside the run's time budget (deliver_all). Signing uses only the standard library, so the
script does not depend on what else the engine image carries. The engine reports one match per
transaction, with the matched events' decoded args but no log index, so the log
index is recovered here by pairing each matched event with a raw log.

Severity is a label: it is carried in the envelope as-is (the compiler only emits INFO, HIGH or
CRITICAL). team_id is the team slug, which is how the router keys channels and history; source
names the emitting engine, engine.<network with "-" for "_">, as the dead-man entries do. An event
whose log index cannot be recovered, or is malformed or outside the schema's 0 to 1,000,000, cannot
form a valid envelope (an event's alert is identified by its log index): it is left out, the rest
are still sent, and the script then exits non-zero naming it. A match with no matched event (a function call, or the
transaction alone) has no log: it sends one envelope for the transaction, without log_index. The network must suit both schema patterns (no "-", at most
56 characters so source stays within 63); infra refuses any other at plan time.
"""

import hashlib
import hmac
import http.client
import ipaddress
import json
import os
import random
import signal
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from fractions import Fraction

try:
    import fcntl
except ImportError:  # not Unix; the engine runs on Linux
    fcntl = None

_SCHEMA = "lookout.alert.v1"
# Bounds from schema/lookout.alert.v1.json, applied here so a long decoded value is cut, not rejected.
_MAX_FIELDS = 20
_MAX_FIELD_NAME = 128
_MAX_FIELD_VALUE = 1024
_MAX_SUMMARY = 2000
_MAX_REASON = 300
_MAX_LOG_INDEX = 1_000_000


def _word(kind, value):
    """32-byte hex word for a static ABI value as OZ renders it, or None if not comparable."""
    v = str(value).lower()
    try:
        if kind == "address":
            return v.removeprefix("0x").rjust(64, "0")
        if kind.startswith("uint"):
            return format(int(v, 0), "064x")
        if kind.startswith("int"):
            return format(int(v, 0) % (1 << 256), "064x")
        if kind == "bool":
            return format(1 if v == "true" else 0, "064x")
        if kind.startswith("bytes") and kind[5:].isdigit():
            return v.removeprefix("0x").ljust(64, "0")
    except ValueError:
        return None
    return None


def _log_matches(log, event):
    """True when a raw log carries this decoded event: topic0, indexed topics, and the
    static non-indexed words in data. Dynamic types are not compared."""
    topics = [t.lower() for t in log.get("topics") or []]
    if not topics or topics[0] != (event.get("hex_signature") or "").lower():
        return False
    data = (log.get("data") or "0x").lower().removeprefix("0x")
    words = [data[i:i + 64] for i in range(0, len(data), 64)]
    ti = wi = 0
    for arg in event.get("args") or []:
        w = _word(arg.get("kind", ""), arg.get("value", ""))
        if arg.get("indexed"):
            ti += 1
            if w is not None and (ti >= len(topics) or topics[ti].removeprefix("0x") != w):
                return False
        else:
            if w is not None and (wi >= len(words) or words[wi] != w):
                return False
            wi += 1
    return True


def pair_log_indexes(evm):
    """[(event, log)] for each matched event, in order, each log used once."""
    monitored = {(a.get("address") or "").lower() for a in (evm.get("monitor") or {}).get("addresses") or []}
    logs = [l for l in (evm.get("logs") or []) if (l.get("address") or "").lower() in monitored]
    used, out = set(), []
    for event in (evm.get("matched_on_args") or {}).get("events") or []:
        hit = next((l for l in logs if id(l) not in used and _log_matches(l, event)), None)
        if hit is not None:
            used.add(id(hit))
        out.append((event, hit))
    return out


def _source(network):
    """The emitter: engine.<network>, with "_" as "-" (schema pattern ^[a-z0-9][a-z0-9.-]{0,62}$)."""
    return "engine." + network.replace("_", "-")


def _fields(decoded):
    """The decoded event args as envelope fields: nonempty values only, cut to the schema's bounds."""
    out = []
    for name, value in decoded.items():
        name, value = str(name)[:_MAX_FIELD_NAME], str(value)[:_MAX_FIELD_VALUE]
        if name and value:
            out.append({"name": name, "value": value})
    return out[:_MAX_FIELDS]


def _uint(value, maximum=None):
    """A non-negative integer from an engine hex or decimal string (or an int), or None when the
    value is missing, malformed, negative or above `maximum`. Never raises, so one bad log cannot
    stop the other events in the match from being delivered."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        n = value
    elif isinstance(value, str):
        try:
            n = int(value.strip(), 0)
        except ValueError:
            return None
    else:
        return None
    if n < 0 or (maximum is not None and n > maximum):
        return None
    return n


def _index_problem(log):
    """Why this event has no usable log index, or None when it has one."""
    if not log or log.get("logIndex") is None:
        return "no log index"
    if _uint(log["logIndex"], _MAX_LOG_INDEX) is None:
        return f"invalid log index {str(log['logIndex'])[:32]!r} (needs 0 to {_MAX_LOG_INDEX})"
    return None


def _finish(envelope, block_number, decoded):
    """Adds the optional parts: an unreadable block number or an empty field list is left out."""
    block = _uint(block_number)
    if block is not None:
        envelope["block_number"] = block
    fields = _fields(decoded)
    if fields:
        envelope["fields"] = fields
    return envelope


def _transaction_envelope(evm, base):
    """The envelope for a match with no matched event: the first matched function call with its
    decoded arguments, or the transaction itself. It has no log, so no log_index; the router then
    counts one alert per monitor and transaction."""
    transaction = evm.get("transaction") or {}
    to = transaction.get("to") or "monitored contract"
    functions = (evm.get("matched_on_args") or {}).get("functions") or []
    if functions:
        summary = f"call {functions[0].get('signature')} on {to}"
        decoded = {a["name"]: a["value"] for a in functions[0].get("args") or []}
    else:
        sender = transaction.get("from") or ""
        # No recipient means a contract creation, so the summary names the sender instead.
        created = f"contract creation by {sender or 'monitored address'}"
        summary = f"transaction to {to}" if transaction.get("to") else created
        value = _uint(transaction.get("value"))
        decoded = {"from": sender, "value": "" if value is None else value}
    return _finish({**base, "summary": summary[:_MAX_SUMMARY]}, transaction.get("blockNumber"), decoded)


def envelopes(payload, now=None, skipped=None):
    """One lookout.alert.v1 envelope per matched event, or one for the transaction when the match
    has no event. Events with no usable log index (missing,
    malformed, or outside the schema's 0 to 1,000,000) are left out, one at a time, so the rest
    still deliver; when `skipped` is a list, a reason is appended to it for each."""
    evm = payload["monitor_match"]["EVM"]
    args = list(payload.get("args") or [])
    _team_id, team_slug, monitor, severity, _state_prefix, reason = (args + [""] * 6)[:6]
    network = evm.get("network_slug") or ""
    tx = (evm.get("transaction") or {}).get("hash") or ""
    occurred = datetime.fromtimestamp(now or datetime.now(timezone.utc).timestamp(), timezone.utc)
    out = []
    base = {
        "schema": _SCHEMA,
        "kind": "alert",
        "source": _source(network),
        "network": network,
        "occurred_at": occurred.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "team_id": team_slug,
        "monitor": monitor,
        "tx_hash": tx,
        "severity": severity,
    }
    if reason:
        base["reason"] = str(reason)[:_MAX_REASON]
    pairs = pair_log_indexes(evm)
    if not pairs:
        return [_transaction_envelope(evm, base)]
    for event, log in pairs:
        problem = _index_problem(log)
        if problem:
            if skipped is not None:
                skipped.append(f"{event.get('signature') or 'event'} in {tx or 'unknown tx'}: {problem}")
            continue
        address = log.get("address", "")
        decoded = {a["name"]: a["value"] for a in event.get("args") or []}
        envelope = {
            **base,
            "log_index": _uint(log["logIndex"], _MAX_LOG_INDEX),
            "summary": f"{event.get('signature')} on {address or 'monitored contract'}"[:_MAX_SUMMARY],
        }
        out.append(_finish(envelope, log.get("blockNumber"), decoded))
    return out


# --- SigV4 ---

_SERVICE = "execute-api"
_ECS_CREDENTIALS_ORIGIN = "http://169.254.170.2"
# Hosts a plain-http AWS_CONTAINER_CREDENTIALS_FULL_URI may name, as the AWS SDKs allow:
# loopback and the ECS / EKS Pod Identity link-local agents.
_CONTAINER_HTTP_HOSTS = {"169.254.170.2", "169.254.170.23", "fd00:ec2::23"}


class CredentialsError(Exception):
    """No usable AWS credentials; the alert must not be sent unsigned."""


def _header_safe(value):
    """True for a nonempty value that can go in an HTTP header as-is: visible ASCII, no spaces or
    control characters. Access keys, secrets, session tokens and agent tokens are all of this form."""
    return isinstance(value, str) and value != "" and all("!" <= c <= "~" for c in value)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuses every redirect. Following one would replay the Authorization header (SigV4 or the
    container agent token) to wherever the response points, and urllib turns a redirected POST into
    a GET without the body, so a 3xx must be a failure. urllib raises HTTPError for the 3xx instead."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


# Alert POSTs: no redirects. Credential fetches: no redirects and no proxy, so the agent token and
# the task role's keys travel only between this process and the container agent.
_ALERT_OPENER = urllib.request.build_opener(_NoRedirect)
_CREDENTIALS_OPENER = urllib.request.build_opener(_NoRedirect, urllib.request.ProxyHandler({}))


def credentials(environ=None, now=None):
    """(access_key, secret_key, session_token or None) from the standard chain: environment
    variables, then the container credentials endpoint (ECS task role). Raises CredentialsError."""
    environ = os.environ if environ is None else environ
    key, secret = environ.get("AWS_ACCESS_KEY_ID"), environ.get("AWS_SECRET_ACCESS_KEY")
    if key and secret:
        token = environ.get("AWS_SESSION_TOKEN") or None
        if not (_header_safe(key) and _header_safe(secret) and (token is None or _header_safe(token))):
            raise CredentialsError("AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY or AWS_SESSION_TOKEN has characters "
                                   "an AWS credential cannot contain")
        return key, secret, token
    relative = environ.get("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI")
    full = environ.get("AWS_CONTAINER_CREDENTIALS_FULL_URI")
    headers = {}
    if relative:
        if not _relative_uri_allowed(relative):
            raise CredentialsError("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI is not a path on the ECS agent")
        url = _ECS_CREDENTIALS_ORIGIN + relative
    elif full:
        if not _container_url_allowed(full):
            raise CredentialsError("AWS_CONTAINER_CREDENTIALS_FULL_URI is not https or a container host")
        url = full
        token_file = environ.get("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE")
        token = environ.get("AWS_CONTAINER_AUTHORIZATION_TOKEN")
        if token_file:
            try:
                with open(token_file, encoding="utf-8") as f:
                    token = f.read().strip()
            except OSError as e:
                raise CredentialsError(f"cannot read AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE ({type(e).__name__})") from e
        if token:
            if not _header_safe(token):
                raise CredentialsError("the container authorization token has characters a header cannot carry")
            headers["Authorization"] = token
    else:
        raise CredentialsError("no AWS credentials: set AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY or run with an "
                               "ECS task role (AWS_CONTAINER_CREDENTIALS_RELATIVE_URI)")
    try:
        with _CREDENTIALS_OPENER.open(urllib.request.Request(url, headers=headers), timeout=2) as res:
            raw = res.read()
    except urllib.error.HTTPError as e:
        raise CredentialsError(f"container credentials request failed: HTTP {e.code}") from e
    except Exception as e:  # noqa: BLE001 - any failure here means no credentials
        raise CredentialsError(f"container credentials request failed: {type(e).__name__}") from e
    return _task_role_credentials(raw, now)


def _task_role_credentials(raw, now=None):
    """Validates a container credentials response: a JSON object with AccessKeyId, SecretAccessKey,
    Token and an Expiration still in the future. Never echoes the values."""
    try:
        doc = json.loads(raw)
    except ValueError as e:
        raise CredentialsError("container credentials response is not JSON") from e
    if not isinstance(doc, dict):
        raise CredentialsError("container credentials response is not a JSON object")
    fields = {k: doc.get(k) for k in ("AccessKeyId", "SecretAccessKey", "Token", "Expiration")}
    missing = [k for k, v in fields.items() if not isinstance(v, str) or not v]
    if missing:
        raise CredentialsError(f"container credentials response lacks {', '.join(missing)}")
    malformed = [k for k in ("AccessKeyId", "SecretAccessKey", "Token") if not _header_safe(fields[k])]
    if malformed:
        raise CredentialsError(f"container credentials {', '.join(malformed)} has characters an AWS credential "
                               "cannot contain")
    try:
        expires = datetime.fromisoformat(fields["Expiration"].replace("Z", "+00:00"))
    except ValueError as e:
        raise CredentialsError("container credentials Expiration is not an ISO 8601 time") from e
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if expires.timestamp() <= (now if now is not None else datetime.now(timezone.utc).timestamp()):
        raise CredentialsError("container credentials have expired")
    return fields["AccessKeyId"], fields["SecretAccessKey"], fields["Token"]


def _relative_uri_allowed(relative):
    """A path, and only a path, on the ECS agent: the joined URL must stay on 169.254.170.2."""
    if not relative.startswith("/") or relative.startswith("//") or "\\" in relative:
        return False
    parts = urllib.parse.urlsplit(_ECS_CREDENTIALS_ORIGIN + relative)
    return parts.hostname == "169.254.170.2" and parts.port is None and not parts.username


def _loopback(host):
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _container_url_allowed(url):
    parts = urllib.parse.urlsplit(url)
    if not parts.hostname:
        return False
    if parts.scheme == "https":
        return True
    return parts.scheme == "http" and (parts.hostname in _CONTAINER_HTTP_HOSTS or _loopback(parts.hostname))


def alert_url_allowed(url):
    """LOOKOUT_ALERT_URL must be https; plain http is allowed only to loopback (local runs, tests).
    No user info: the authority is sent and signed as the Host header."""
    parts = urllib.parse.urlsplit(url)
    if not parts.hostname or "@" in parts.netloc:
        return False
    return parts.scheme == "https" or (parts.scheme == "http" and _loopback(parts.hostname))


def region(url, environ=None):
    """The signing region: AWS_REGION, AWS_DEFAULT_REGION, or the execute-api host's region."""
    environ = os.environ if environ is None else environ
    found = environ.get("AWS_REGION") or environ.get("AWS_DEFAULT_REGION")
    if not found:
        labels = (urllib.parse.urlsplit(url).hostname or "").split(".")
        if len(labels) >= 4 and labels[1] == _SERVICE:
            found = labels[2]
    if not found:
        raise CredentialsError("no AWS region: set AWS_REGION")
    return found


def _hmac(key, msg):
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _uri_encode(value):
    """RFC 3986 encoding of str or bytes: everything but A-Z a-z 0-9 - _ . ~ is %XX."""
    return urllib.parse.quote(value, safe="-_.~")


def canonical_path(path):
    """The canonical URI for execute-api (any service but S3), as the AWS SDKs build it: empty and
    "." segments dropped, ".." resolved, then the path as sent encoded once more ("/" kept)."""
    segments = []
    for segment in (path or "/").split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            if segments:
                segments.pop()
        else:
            segments.append(segment)
    normalized = "/" + "/".join(segments)
    if segments and path.endswith("/"):
        normalized += "/"
    return urllib.parse.quote(normalized, safe="/-_.~")


def canonical_query(query):
    """The canonical query string: each name and value percent-decoded to bytes (no form decoding,
    so "+" stays "+"), URI-encoded, and sorted by encoded name, then encoded value."""
    pairs = []
    for field in query.split("&") if query else []:
        if not field:
            continue
        name, _, value = field.partition("=")
        pairs.append((_uri_encode(urllib.parse.unquote_to_bytes(name)),
                      _uri_encode(urllib.parse.unquote_to_bytes(value))))
    return "&".join(f"{k}={v}" for k, v in sorted(pairs))


def sign(method, url, headers, body, creds, region_name, service=_SERVICE, now=None):
    """Headers for the request with SigV4 added (Host, X-Amz-Date, X-Amz-Security-Token when the
    credentials carry one, Authorization). Signs host, every given header and the body hash."""
    access_key, secret_key, token = creds
    when = datetime.fromtimestamp(now if now is not None else datetime.now(timezone.utc).timestamp(), timezone.utc)
    amz_date = when.strftime("%Y%m%dT%H%M%SZ")
    day = amz_date[:8]
    parts = urllib.parse.urlsplit(url)
    out = dict(headers)
    # The Host header is set here, to exactly the signed value, so urllib sends it as-is (it adds its
    # own only when none is present): brackets of an IPv6 literal and an explicit port both kept.
    out["Host"] = parts.netloc.rpartition("@")[2]
    out["X-Amz-Date"] = amz_date
    if token:
        out["X-Amz-Security-Token"] = token
    canonical = {k.lower(): " ".join(str(v).split()) for k, v in out.items()}
    signed_headers = ";".join(sorted(canonical))
    canonical_request = "\n".join([
        method.upper(),
        canonical_path(parts.path),
        canonical_query(parts.query),
        "".join(f"{k}:{canonical[k]}\n" for k in sorted(canonical)),
        signed_headers,
        hashlib.sha256(body or b"").hexdigest(),
    ])
    scope = f"{day}/{region_name}/{service}/aws4_request"
    string_to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope,
                                hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()])
    key = _hmac(_hmac(_hmac(_hmac(("AWS4" + secret_key).encode("utf-8"), day), region_name), service), "aws4_request")
    signature = hmac.new(key, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    out["Authorization"] = (f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
                            f"SignedHeaders={signed_headers}, Signature={signature}")
    return out


def signed_request(url, envelope, creds, region_name, now=None):
    """The urllib request that delivers one envelope, SigV4-signed."""
    body = json.dumps(envelope).encode()
    headers = sign("POST", url, {"Content-Type": "application/json"}, body, creds, region_name, now=now)
    return urllib.request.Request(url, data=body, method="POST", headers=headers)


# Gateway error types worth naming in the engine log, each mapped to a label defined here. Anything
# else is reported by HTTP status alone: the header is the endpoint's to fill, and echoing it could put
# arbitrary or credential-bearing text in the log.
_KNOWN_ERROR_TYPES = {
    "AccessDeniedException": "AccessDeniedException",
    "ForbiddenException": "ForbiddenException",
    "IncompleteSignatureException": "IncompleteSignatureException",
    "InvalidSignatureException": "InvalidSignatureException",
    "MissingAuthenticationTokenException": "MissingAuthenticationTokenException",
    "UnrecognizedClientException": "UnrecognizedClientException",
    "ExpiredTokenException": "ExpiredTokenException",
    "ThrottlingException": "ThrottlingException",
}


def _error_type(headers):
    """A local label for the gateway's x-amzn-ErrorType when it is one we recognize, else None."""
    value = (headers.get("x-amzn-ErrorType") or "").split(":", 1)[0].strip() if headers else ""
    return _KNOWN_ERROR_TYPES.get(value)


class TransientError(RuntimeError):
    """A failure that sending again may cure: throttling, a 5xx, or the network."""


def deliver(request):
    """Sends one signed alert, once. Only a 2xx is delivery: a redirect is refused, not followed.
    Raises TransientError for a 429, a 5xx or a network failure, RuntimeError for anything else."""
    try:
        with _ALERT_OPENER.open(request, timeout=5) as res:
            res.read()
            status = res.status
    except urllib.error.HTTPError as e:
        kind = _error_type(e.headers)
        failure = TransientError if e.code == 429 or e.code >= 500 else RuntimeError
        raise failure(f"alert ingest answered HTTP {e.code}" + (f" ({kind})" if kind else "")) from e
    except urllib.error.URLError as e:
        raise TransientError(f"alert ingest unreachable ({type(e.reason).__name__})") from e
    except (OSError, http.client.IncompleteRead, http.client.BadStatusLine) as e:
        # The connection failed or timed out after the request was sent: the alert may have been accepted.
        raise TransientError(f"alert request failed ({type(e).__name__})") from None
    except Exception as e:  # noqa: BLE001 - e.g. http.client's ValueError quotes the bad header value
        raise RuntimeError(f"alert request failed ({type(e).__name__})") from None
    if not 200 <= status < 300:
        raise RuntimeError(f"alert ingest answered HTTP {status}")


# --- Stateful checks ---
#
# Every key starts with the monitor's state-key prefix, so
# tenants never share a window.

# Relative to the engine's working directory, which keeps its block checkpoints in data/ on its EFS volume.
_CHECK_DIR = "data/lookout-checks"
# After a check alerts, its condition stays quiet this long.
_COOLDOWN_S = 900
# A window is kept as at most about this many buckets, however many events fall in it.
_BUCKETS = 600
# Event ids are kept in _ID_SHARDS files of _ID_BLOCKS blocks each, reused in turn: 1,600 blocks, over 5 hours on
# Ethereum. A block the engine runs again after a restart is newer than that.
_ID_BLOCKS = 25
_ID_SHARDS = 64
# Seconds per block, for the networks whose blocks come at a fixed rate.
_BLOCK_S = {"ethereum_mainnet": 12}
# All of a run's chain reads, retries included, end this long after it starts, which leaves time to deliver.
_READ_SECONDS = 8
_READ_WAITS = (0.3, 0.8)
_ZERO_ADDRESS = "0x" + "0" * 40
_TOTAL_SUPPLY = "0x18160ddd"  # totalSupply()
_LATEST_ANSWER = "0x50d25bcd"  # latestAnswer()
_SLOT0 = "0x3850c7bd"  # slot0()
_LATEST_ROUND_DATA = "0xfeaf968c"  # latestRoundData()
_DECIMALS = "0x313ce567"  # decimals()
_BALANCE_OF = "0x70a08231"  # balanceOf(address)
# depeg: the pool's price is its settled slot0 and its 30-minute TWAP; a feed older than 48 hours counts as
# unavailable; a monitor reads at most once a minute, since every swap wakes it on the shared engine.
_TWAP_S = 1800
_FEED_STALE_S = 48 * 3600
_DEPEG_READ_S = 60
_RPC_OPENER = urllib.request.build_opener(_NoRedirect)


class CheckError(Exception):
    """The check could not run (bad parameters, a failed chain read): no alert is sent."""


def _key_safe(text):
    """True for text that can name a state file: letters, digits, '.', '_' and '-', not starting with '.'."""
    return bool(text) and text[0] != "." and all(c.isascii() and (c.isalnum() or c in "._-") for c in text)


def _is_address(value):
    v = str(value).lower()
    return len(v) == 42 and v.startswith("0x") and all(c in "0123456789abcdef" for c in v[2:])


def _clock(network, block, now):
    """The time a window places a block at. From the block number where the network allows it: after an outage the
    engine runs many past blocks within seconds, and the wall clock would put them all in one short window."""
    return block * _BLOCK_S[network] if network in _BLOCK_S else int(now)


class WindowStore:
    """Time-windowed state, in a few small files per key, named by the key's hash (a key can be longer than a file
    name may be).

    A window is a series of buckets, so its file stays the same size however many events fall in it: a match on a
    busy event must not slow the engine, which every team shares. An event is recorded once per id, so a block the
    engine runs again counts once. flock guards each key; only one engine task writes, except briefly during a deploy."""

    def __init__(self, directory):
        self.directory = directory
        self.held = []
        os.makedirs(directory, exist_ok=True)

    def _path(self, key, suffix):
        return os.path.join(self.directory, f"{hashlib.sha256(key.encode()).hexdigest()}.{suffix}")

    def _lock(self, key, suffix):
        f = open(self._path(key, suffix), "a")  # noqa: SIM115 - the caller closes it, or the process exits
        if fcntl is not None:
            fcntl.flock(f, fcntl.LOCK_EX)
        return f

    @staticmethod
    def bucket_s(window_s):
        return max(1, window_s // _BUCKETS)

    def record(self, key, window_s, at, block, events, total):
        """Records the (id, value) events of one block at time `at`, each id once, and returns the key's buckets as
        {start: value}. With `total` a bucket is the sum of its values, otherwise the latest one. Buckets are kept for
        the window and for the blocks the engine may still run late, whose own windows end earlier."""
        size, shard = self.bucket_s(window_s), block // _ID_BLOCKS
        with self._lock(key, "write"), open(self._path(key, f"ids{shard % _ID_SHARDS}"), "a+") as ids:
            series = {int(ts): v for ts, v in self._load(key, "series").items()}
            ids.seek(0)
            lines = ids.read().split("\n")
            held = int(lines[0]) if lines[0].isdigit() else -1
            seen = set(lines[1:]) if held == shard else set()
            # A shard already reused by a newer block: this one is older than any the engine runs again.
            fresh = [] if held > shard else [e for e in events if e[0] not in seen]
            ts = at - at % size
            for _, value in fresh:
                if total:
                    series[ts] = series.get(ts, 0) + value
                elif ts not in series or series[ts][0] <= block:
                    series[ts] = [block, value]
            if fresh:
                start = max(series) - window_s - size - _ID_BLOCKS * _ID_SHARDS * 12
                # Also the newest bucket before those: the value in force when the oldest window opened.
                anchor = max((t for t in series if t <= start), default=None)
                series = {t: series[t] for t in sorted(series) if t == anchor or t > start}
                # The ids last: a run stopped between the two counts these events twice if its block is run again,
                # which can alert early, where the other order would lose them.
                self._save(key, "series", series)
                if held != shard:
                    ids.truncate(0)
                    ids.write(f"{shard}\n")
                ids.writelines(f"{e[0]}\n" for e in fresh)
        return series if total else {t: v[1] for t, v in series.items()}

    def most(self, key, window_s, at, block, events):
        """Records the events, and returns the largest total of any window that holds this block. Not only the window
        that ends at it: a newer block may have run first, and then this block completes that block's window. A
        window's start is rounded to a bucket: to the second up to 20 minutes, then to 1/600 of the window."""
        series, size = self.record(key, window_s, at, block, events, total=True), self.bucket_s(window_s)
        buckets = sorted(series.items())
        own, best, total, first = at - at % size, 0, 0, 0
        for ts, value in buckets:
            total += value
            while buckets[first][0] <= ts - window_s - size:
                total -= buckets[first][1]
                first += 1
            if own <= ts and buckets[first][0] <= own:
                best = max(best, total)
        return best

    def cooled(self, key, now, level=None, cooldown_s=_COOLDOWN_S):
        """True unless the key was marked within the cooldown; inside it, also True for a `level` higher than the
        one marked (an escalation alerts at once)."""
        try:
            with open(self._path(key, "cooldown")) as f:
                parts = f.read().split()
            last, last_level = float(parts[0]), int(parts[1]) if len(parts) > 1 else 0
        except (OSError, ValueError, IndexError):
            return True
        return now - last >= cooldown_s or (level is not None and level > last_level)

    def mark(self, key, now, level=None):
        with open(self._path(key, "cooldown"), "w") as f:
            f.write(str(now) if level is None else f"{now} {int(level)}")

    def hold(self, key):
        """Waits for any other run on this key to end, then holds the key until this run ends. Matches of several
        blocks, or of one, can run at the same time; without this each would alert before any had recorded it."""
        self.held.append(self._lock(key, "lock"))

    def _load(self, key, suffix):
        try:
            with open(self._path(key, suffix)) as f:
                value = json.load(f)
        except (OSError, ValueError):
            return {}
        return value if isinstance(value, dict) else {}

    def _save(self, key, suffix, value):
        """Replaces the file whole, so a run stopped part way leaves the old one. The caller holds the key."""
        path = self._path(key, suffix)
        with open(f"{path}.new", "w") as f:
            json.dump(value, f)
        os.replace(f.name, path)

    def state(self, key):
        """The state a check last recorded under the key, or {}."""
        return self._load(key, "state")

    def put(self, key, value):
        self._save(key, "state", value)


def _signed(word):
    """A 32-byte word as a two's-complement int256."""
    return word - (1 << 256) if word >= (1 << 255) else word


# How nodes word a call that the contract, not the node, failed.
_CALL_FAILED = ("revert", "invalid opcode", "invalid jump", "out of gas", "stack underflow", "stack overflow")


class _Unanswered(CheckError):
    """The node did not answer a chain read, so nothing is known about the contract."""


class _ReadAgain(Exception):
    """A chain read failed for a reason that may pass: the node was busy, unreachable or a block behind."""


_reads_end = None  # time.monotonic() after which no chain read starts; set by run()


def eth_call(address, data, block):
    """The result of a call at `block` through the engine's ETH_RPC_URL, as its 32-byte words (unsigned ints). A
    failure that may pass is tried again: a check may not be woken again for a long time.
    Errors name only their type: the URL carries the provider's key."""
    url = os.environ.get("ETH_RPC_URL")
    if not url:
        raise CheckError("ETH_RPC_URL is not set")
    end = _reads_end if _reads_end is not None else time.monotonic() + _READ_SECONDS
    reason = "out of time"
    for wait in (0, *_READ_WAITS):
        left = end - time.monotonic() - wait
        if left <= 0:
            break
        time.sleep(wait)
        try:
            return _eth_call(url, address, data, block, min(3, left))
        except _ReadAgain as e:
            reason = str(e)
    raise _Unanswered(f"eth_call failed ({reason})")


def _eth_call(url, address, data, block, timeout):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_call",
                       "params": [{"to": address, "data": data}, hex(block)]}).encode()
    request = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": "application/json"})
    try:
        with _RPC_OPENER.open(request, timeout=timeout) as res:
            answer = json.loads(res.read())
    except urllib.error.HTTPError as e:
        if e.code == 429 or e.code >= 500:
            raise _ReadAgain(f"HTTP {e.code}") from None
        raise _Unanswered(f"eth_call failed (HTTP {e.code})") from None
    except Exception as e:  # noqa: BLE001 - the message may quote the URL
        raise _ReadAgain(type(e).__name__) from None
    result = answer.get("result") if isinstance(answer, dict) else None
    if not isinstance(result, str):
        error = answer.get("error") if isinstance(answer, dict) else None
        error = error if isinstance(error, dict) else {}
        # The contract's own failure is final: code 3, or a message that names one.
        message = str(error.get("message")).lower()
        if error.get("code") == 3 or any(m in message for m in _CALL_FAILED):
            raise CheckError("eth_call failed (the call reverted)")
        raise _ReadAgain(f"RPC error {str(error.get('code'))[:16]}")
    if len(result) < 66 or (len(result) - 2) % 64:
        raise CheckError("eth_call failed (the result is not 32-byte words)")
    try:
        return [int(result[i:i + 64], 16) for i in range(2, len(result), 64)]
    except ValueError:
        raise CheckError("eth_call failed (the result is not hex)") from None


def _units(raw, decimals):
    """An exact decimal amount, thousands separated: 1234500 with 3 decimals is 1,234.5."""
    whole, frac = divmod(abs(raw), 10 ** decimals)
    digits = f"{frac:0{decimals}d}".rstrip("0") if decimals else ""
    return ("-" if raw < 0 else "") + f"{whole:,}" + (f".{digits}" if digits else "")


def _amount(value):
    """A Fraction of whole tokens to at most 6 decimals, rounded down, thousands separated."""
    return _units(int(value * 10 ** 6), 6)


def _span(seconds):
    for unit, size in (("d", 86400), ("h", 3600), ("min", 60)):
        if seconds % size == 0:
            return f"{seconds // size} {unit}"
    return f"{seconds} s"


def _percent(fraction):
    return f"{float(fraction) * 100:g}%"


def _field(name, value):
    return {"name": name, "value": str(value)[:_MAX_FIELD_VALUE]}


def _alert(index, summary, fields, key, severity=None, level=None, state=None, resolved=False):
    """One alert a check raises: the event's log index (None for a match with no event), its summary and fields,
    the cooldown key a delivery marks, and, when the check sets them, a severity in place of the monitor's, the
    level the cooldown compares, the state a delivery records in place of a cooldown, and whether it reports that
    the condition cleared."""
    return {"index": index, "summary": summary, "fields": fields, "key": key, "severity": severity, "level": level,
            "state": state, "resolved": resolved}


def _frequency(check, tx, pairs, prefix, store, now, read, block, at):
    window, threshold = int(check["window_seconds"]), int(check["threshold"])
    key = f"{prefix}.frequency"
    # One count per matched event; a match with no event (a call, the transaction alone) counts once.
    ids = [f"{tx}:{_uint(log['logIndex'])}" for _, log in pairs] or [tx]
    count = store.most(key, window, at, block, [(i, 1) for i in ids])
    if count <= threshold:
        return []
    span = _span(window)
    index = _uint(pairs[0][1]["logIndex"]) if pairs else None
    summary = f"{count} matches in {span}, more than {threshold}"
    return [_alert(index, summary, [_field("Count", f"{count} in {span}"),
                                    _field("Threshold", f"more than {threshold}")], key)]


def _rate_limit(check, tx, pairs, prefix, store, now, read, block, at):
    direction, decimals, window = check["direction"], int(check["decimals"]), int(check["window_seconds"])
    if direction not in ("mint", "burn"):
        raise ValueError(direction)
    limit = Fraction(str(check["limit"])) * 10 ** decimals
    span, out, fired = _span(window), [], set()
    for event, log in pairs:
        # Transfer(from, to, amount), read by position: tokens name the arguments differently.
        frm, to, raw = ([str(a.get("value", "")).lower() for a in event.get("args") or []] + [""] * 3)[:3]
        party = to if direction == "mint" and frm == _ZERO_ADDRESS else frm if direction == "burn" and to == _ZERO_ADDRESS else None
        amount = _uint(raw)
        token = (log.get("address") or "").lower()
        if party is None or not _is_address(party) or not _is_address(token) or amount is None:
            continue
        index = _uint(log["logIndex"])
        # Per token as well: a monitor over several tokens must not add one token's amounts to another's.
        key = f"{prefix}.rate_limit.{direction}.{token}.{party}"
        total = store.most(key, window, at, block, [(f"{tx}:{index}", amount)])
        if total <= limit or key in fired:
            continue
        fired.add(key)
        verb, role = ("minted to", "Recipient") if direction == "mint" else ("burned from", "Source")
        summary = f"{_units(total, decimals)} {verb} {party} in {span}, over the limit of {check['limit']}"
        out.append(_alert(index, summary, [_field(role, party), _field(f"This {direction}", _units(amount, decimals)),
                                           _field(f"Total in {span}", _units(total, decimals)),
                                           _field("Limit", check["limit"])], key))
    return out


def _moved(check, what, key, value, before, tx, index, store, block, at):
    """Records `value` and returns the alert when it moved more than `percent` from the value in force when the
    window opened. `before` reads the value at the block before this one; it is called only for a key's first
    sample, so the first change after a monitor starts is measured too."""
    percent, window, decimals = Fraction(str(check["percent"])), int(check["window_seconds"]), int(check["decimals"])
    if percent <= 0:
        raise ValueError(percent)
    size = store.bucket_s(window)
    # Only up to this block: a newer one may have run first.
    if not any(ts <= at - at % size for ts in store.record(key, window, at, block, [], total=False)):
        # One bucket earlier, so this block's value does not replace it.
        store.record(key, window, at - size, block - 1, [(f"{tx}:before", before())], total=False)
    series = store.record(key, window, at, block, [(f"{tx}:{index}", value)], total=False)
    until = sorted(ts for ts in series if ts <= at - at % size)
    if not until:
        return []  # a block older than any the engine runs again: its value was not recorded
    # The newest value from before the window, or else the first one in it.
    base = series[max((ts for ts in until if ts <= at - window - size), default=until[0])]
    if not base:
        return []
    change = Fraction(value - base, abs(base))
    if abs(change) <= percent:
        return []
    span = _span(window)
    sign = "+" if change > 0 else ""
    summary = f"{what} moved {sign}{_percent(change)} in {span}: {_units(base, decimals)} to {_units(value, decimals)}"
    return [_alert(index, summary, [_field("Change", f"{sign}{_percent(change)} in {span}"),
                                    _field("From", _units(base, decimals)), _field("To", _units(value, decimals)),
                                    _field("Threshold", f"more than {_percent(percent)}")], key)]


def _supply_change(check, tx, pairs, prefix, store, now, read, block, at):
    # Only a mint or a burn changes the supply, so only those are read.
    for event, log in pairs:
        frm, to = ([str(a.get("value", "")).lower() for a in event.get("args") or []] + [""] * 2)[:2]
        address = (log.get("address") or "").lower()
        if _ZERO_ADDRESS in (frm, to) and _is_address(address):
            key = f"{prefix}.supply_change.{address}"
            supply = read(address, _TOTAL_SUPPLY, block)[0]
            return _moved(check, "total supply", key, supply, lambda: read(address, _TOTAL_SUPPLY, block - 1)[0],
                          tx, _uint(log["logIndex"]), store, block, at)
    return []


def _oracle_change(check, tx, pairs, prefix, store, now, read, block, at):
    out = []
    for event, log in pairs:
        # AnswerUpdated(current, roundId, updatedAt): the new answer is the first argument.
        values = [a.get("value") for a in event.get("args") or []]
        address = (log.get("address") or "").lower()
        if not values or not _is_address(address):
            continue
        answer = int(str(values[0]).strip(), 0)
        key = f"{prefix}.oracle_change.{address}"
        before = lambda: _signed(read(address, _LATEST_ANSWER, block - 1)[0])  # noqa: E731
        out += _moved(check, "answer", key, answer, before, tx, _uint(log["logIndex"]), store, block, at)
    return out


def _observe(seconds_ago):
    """Calldata for Uniswap V3 observe([seconds_ago, 0])."""
    return "0x883bdbfd" + "".join(f"{w:064x}" for w in (32, 2, seconds_ago, 0))


def _band_level(price, warn, critical):
    """2 outside the critical band, 1 outside the warn band, 0 inside both."""
    if not critical[0] <= price <= critical[1]:
        return 2
    return 1 if not warn[0] <= price <= warn[1] else 0


def _feed_price(read, feed, block, now):
    """A Chainlink feed's answer as a float, or None when it cannot be read, is not positive, or is stale."""
    try:
        _round, answer, _started, updated_at = read(feed, _LATEST_ROUND_DATA, block)[:4]
        decimals = read(feed, _DECIMALS, block)[0]
    except _Unanswered:
        raise  # a slow node is not a broken feed: going on would page on the pool alone
    except (CheckError, ValueError):
        return None
    answer = _signed(answer)
    if answer <= 0 or now - updated_at > _FEED_STALE_S:
        return None
    return answer / 10 ** decimals


def _depeg(check, tx, pairs, prefix, store, now, read, block, at):
    """A swap wakes the check, and the pool's price (slot0 and the 30-minute
    TWAP, token0 in token1) and the feeds' ratio (feeds[0] / feeds[1]) are each placed in the bands.

      pool out (both prices)   oracle out          depeg at the lower of the two levels
      pool out                 oracle unavailable  depeg, from the pool alone
      pool out                 oracle in band      pool dislocation, INFO
      pool in                  oracle out          oracle depeg, INFO
    A depeg outside only the warn band goes at the monitor's severity, outside the critical band at CRITICAL."""
    pool, feeds = str(check["pool"]).lower(), [str(f).lower() for f in check["feeds"]]
    dec0, dec1 = int(check["token0_decimals"]), int(check["token1_decimals"])
    warn, critical = [float(x) for x in check["warn_band"]], [float(x) for x in check["critical_band"]]
    if not (_is_address(pool) and len(feeds) == 2 and all(_is_address(f) for f in feeds)):
        raise ValueError("pool and feeds must be addresses")
    if len(warn) != 2 or len(critical) != 2:
        raise ValueError("a band is [low, high]")
    throttle = f"{prefix}.depeg.read"
    if not store.cooled(throttle, now, cooldown_s=_DEPEG_READ_S):
        return []
    store.mark(throttle, now)
    scale = 10 ** (dec0 - dec1)
    slot0 = (read(pool, _SLOT0, block)[0] / 2 ** 96) ** 2 * scale
    cumulatives = [_signed(w) for w in read(pool, _observe(_TWAP_S), block)[3:5]]
    if len(cumulatives) != 2:
        raise CheckError("observe returned too few words")
    twap = 1.0001 ** ((cumulatives[1] - cumulatives[0]) // _TWAP_S) * scale
    prices = [_feed_price(read, feed, block, now) for feed in feeds]
    oracle = prices[0] / prices[1] if None not in prices else None

    pool_levels = [_band_level(p, warn, critical) for p in (slot0, twap)]
    pool_level = min(pool_levels)
    oracle_level = _band_level(oracle, warn, critical) if oracle is not None else None
    if pool_level:
        if oracle_level is None or oracle_level:
            level = pool_level if oracle_level is None else min(pool_level, oracle_level)
            kind, key, severity = "depeg", f"{prefix}.depeg", "CRITICAL" if level == 2 else None
        else:
            kind, key, severity, level = "pool dislocation", f"{prefix}.depeg_dislocation", "INFO", None
    elif oracle_level:
        kind, key, severity, level = "oracle depeg", f"{prefix}.depeg_oracle", "INFO", oracle_level
    else:
        return []
    band = "critical" if (level or pool_level) == 2 else "warn"
    low, high = critical if band == "critical" else warn
    oracle_text = f"{oracle:.6f}" if oracle is not None else "unavailable"
    pool_text = f"{slot0:.6f} (30-min TWAP {twap:.6f})"
    if kind == "depeg":
        why = ("the oracle agrees at " + oracle_text) if oracle is not None else "the oracle is unavailable, so this is the pool alone"
        summary = f"depeg: the pool price {pool_text} is outside the {band} band [{low}, {high}]; {why}"
    elif kind == "pool dislocation":
        summary = f"pool dislocation: the pool price {pool_text} is outside the {band} band [{low}, {high}], but the oracle holds the peg at {oracle_text}"
    else:
        summary = f"oracle depeg: the oracle price {oracle_text} is outside the {band} band [{low}, {high}], but the pool has not confirmed it: {pool_text}"
    fields = [_field("Pool price", f"{slot0:.6f}"), _field("30-min TWAP", f"{twap:.6f}"), _field("Oracle", oracle_text),
              _field("Bands", f"warn [{warn[0]}, {warn[1]}], critical [{critical[0]}, {critical[1]}]")]
    index = _uint(pairs[0][1]["logIndex"]) if pairs else None
    return [_alert(index, summary, fields, key, severity, level)]


def _balance(check, tx, pairs, prefix, store, now, read, block, at):
    """balance_below and reserve_below: the holder's balance of the watched token, read after a transfer that
    moved it, against a fixed minimum or against `ratio` of the number another contract returns.

    One alert when the balance falls below the line and one when it is back, not one per transfer while it stays
    there. The state changes only when the alert is delivered, so one that reached nobody is tried again on the next
    transfer. Every read is at the end of a block, so a block is read once, and a block the engine runs late is
    skipped: its answer is older than the one recorded."""
    holder, decimals = str(check["holder"]).lower(), int(check["decimals"])
    if not _is_address(holder):
        raise ValueError("holder must be an address")
    moved = []
    for event, log in pairs:
        # Transfer(from, to, amount), read by position: tokens name the arguments differently.
        frm, to, raw = ([str(a.get("value", "")).lower() for a in event.get("args") or []] + [""] * 3)[:3]
        # A transfer to itself moves nothing.
        if (frm == holder) != (to == holder) and _is_address(log.get("address") or ""):
            moved.append((log, (_uint(raw) or 0) * (1 if to == holder else -1)))
    if not moved:
        return []
    log, token = moved[-1][0], moved[-1][0]["address"].lower()
    # With the check's parameters: after an edit, the new line is compared afresh.
    key = f"{prefix}.{check['type']}.{token}.{json.dumps(check, sort_keys=True)}"
    store.hold(key)
    last = store.state(key)
    if block <= last.get("block", -1):
        return []

    limit = None
    if check["type"] == "reserve_below":
        reserve, reserve_decimals = str(check["reserve"]).lower(), int(check["reserve_decimals"])
        ratio, name = Fraction(str(check["ratio"])), str(check["reserve_function"])
        if not _is_address(reserve) or ratio <= 0:
            raise ValueError("reserve must be an address and ratio above 0")
    else:
        limit = Fraction(str(check["min"]))

    def measure(at_block):
        """(the raw balance, what it must reach, the raw number the reserve contract states) at a block's end."""
        balance = read(token, _BALANCE_OF + holder[2:].rjust(64, "0"), at_block)[0]
        if limit is not None:
            return balance, limit, None
        stated = read(reserve, str(check["reserve_selector"]), at_block)[0]
        return balance, Fraction(stated, 10 ** reserve_decimals) * ratio, stated

    balance, required, stated = measure(block)
    held = Fraction(balance, 10 ** decimals)
    below, was_below = held < required, bool(last.get("below"))
    if below and was_below and last["block"] < block - 1:
        # The balance may have been back above the line while this monitor was paused, edited or deleted.
        earlier, line_then, _ = measure(block - 1)
        was_below = Fraction(earlier, 10 ** decimals) < line_then
    state = {"block": block, "below": below}
    if below == was_below:
        store.put(key, state)
        return []
    fields = [_field("Holder", holder), _field("Balance", _units(balance, decimals)),
              _field("Moved in this transaction", _units(sum(m for _, m in moved), decimals))]
    if limit is not None:
        line = f"the minimum of {_amount(required)}"
        fields.append(_field("Minimum", _amount(required)))
    else:
        share = "" if ratio == 1 else f"{_percent(ratio)} of "
        line = f"the {_amount(required)} required ({share}{name} on {reserve})"
        fields += [_field("Required", _amount(required)), _field("Reserve", f"{_units(stated, reserve_decimals)} from {name} on {reserve}")]
    if below:
        fields.append(_field("Short by", _amount(required - held)))
    summary = f"balance {_units(balance, decimals)} is {'below' if below else 'back at or above'} {line}"
    return [_alert(_uint(log["logIndex"]), summary, fields, key, state=state, resolved=not below)]


_CHECKS = {"frequency": _frequency, "rate_limit": _rate_limit, "supply_change": _supply_change,
           "oracle_change": _oracle_change, "depeg": _depeg, "balance_below": _balance, "reserve_below": _balance}


def _claim(alerts, store, now):
    """The alerts not in their cooldown, each with its key held until the run ends, so of several runs that cross a
    line together one alerts and the others then find its cooldown. Called after the events are recorded, so a run
    that runs out of time waiting has still counted them. The keys are taken in one order, so no two runs wait for
    each other. An alert that records a state holds its key already."""
    claimed = []
    for alert in sorted(alerts, key=lambda a: a["key"]):
        if alert["state"] is None:
            if not store.cooled(alert["key"], now, alert["level"]):
                continue
            store.hold(alert["key"])
            if not store.cooled(alert["key"], now, alert["level"]):
                continue
        claimed.append(alert)
    return claimed


def run_check(check, evm, prefix, store, now, read=eth_call):
    """The alerts a check raises for one match (_alert)."""
    if not isinstance(check, dict) or not _key_safe(prefix):
        raise CheckError("the check or its state-key prefix is malformed")
    kind = check.get("type")
    if kind not in _CHECKS:
        raise CheckError(f"check {str(kind)[:32]!r} does not run in the notify script")
    tx = (evm.get("transaction") or {}).get("hash") or ""
    pairs = [(event, log) for event, log in pair_log_indexes(evm) if _index_problem(log) is None]
    block = _uint((evm.get("transaction") or {}).get("blockNumber"))
    if not block:
        raise CheckError("the match has no block number")
    at = _clock(evm.get("network_slug"), block, now)
    try:
        return _claim(_CHECKS[kind](check, tx, pairs, prefix, store, now, read, block, at), store, now)
    except (KeyError, TypeError, ValueError, ZeroDivisionError) as e:
        raise CheckError(f"{kind} parameters are invalid ({type(e).__name__})") from None


def check_of(payload):
    """The monitor's check (trigger argument [6]), or None when it has none that runs here."""
    args = payload.get("args") or []
    if len(args) < 7 or not args[6]:
        return None
    try:
        return json.loads(args[6])
    except ValueError:
        raise CheckError("the check argument is not JSON") from None


def checked_envelopes(payload, check, store, now, read=eth_call, skipped=None):
    """(envelope, alert) for each alert the check raises: the event's envelope, with the check's result as its
    summary and first fields, and the check's severity when it sets one."""
    evm = payload["monitor_match"]["EVM"]
    built = {e.get("log_index"): e for e in envelopes(payload, now=now, skipped=skipped)}
    out = []
    for alert in run_check(check, evm, (payload.get("args") or [""] * 5)[4], store, now, read):
        envelope = built.get(alert["index"])
        if envelope is not None:
            merged = (alert["fields"] + envelope.get("fields", []))[:_MAX_FIELDS]
            envelope = {**envelope, "summary": alert["summary"][:_MAX_SUMMARY], "fields": merged}
            if alert["severity"]:
                envelope["severity"] = alert["severity"]
            if alert["resolved"]:
                envelope["resolved"] = True
            out.append((envelope, alert))
    return out


# The engine kills the script timeout_ms after starting it (TRIGGER_TIMEOUT_MS, 15 s, in
# src/compiler/compile.ts). The script stops itself before that, so it can report what it did not
# deliver; the difference covers starting Python.
_RUN_SECONDS = 13
# The waits before the second, third and fourth attempts. Each is cut by up to half at random, so
# runs refused together do not all come back together.
_RETRY_WAITS = (0.5, 1, 2)


class _OutOfTime(BaseException):
    """Raised by the alarm at _RUN_SECONDS. Not an Exception, so no handler for a failed request takes it."""


def _out_of_time(_signum, _frame):
    raise _OutOfTime


def deliver_all(url, pending, creds, region_name, failures):
    """Sends every envelope, then sends again the ones that failed for a transient reason, up to
    len(_RETRY_WAITS) times. Every envelope gets its first attempt before any gets a second, so one
    failure does not hold back the rest. Removes each delivered envelope from `pending`, so what is left
    was not delivered; `failures` holds the last reason under the same key.

    A retry sends the same envelope with a new signature and date. If an attempt that looked failed had
    in fact been accepted, the bus carries the alert twice and the router drops the second: it claims
    each (team, monitor, transaction, log index) once (src/alerts/router.ts)."""
    retry = list(pending)
    for wait in (0, *_RETRY_WAITS):
        if wait:
            time.sleep(wait * random.uniform(0.5, 1))
        attempt, retry = retry, []
        for key in attempt:
            try:
                deliver(signed_request(url, pending[key], creds, region_name))
                del pending[key]
                failures.pop(key, None)
            except TransientError as e:
                failures[key] = str(e)
                retry.append(key)
            except RuntimeError as e:
                failures[key] = str(e)
            except Exception as e:  # noqa: BLE001 - fixed text: the exception may quote a credential
                failures[key] = f"request could not be built ({type(e).__name__})"
        if not retry:
            break


def main():
    pending, failures = {}, {}
    signal.signal(signal.SIGALRM, _out_of_time)
    try:
        signal.setitimer(signal.ITIMER_REAL, _RUN_SECONDS)
        run(pending, failures)
        signal.setitimer(signal.ITIMER_REAL, 0)
    except _OutOfTime:
        print(f"notify script stopped after {_RUN_SECONDS}s", file=sys.stderr)
        for key in pending:
            failures.setdefault(key, "out of time before an answer")
    for reason in failures.values():
        print(f"alert not delivered: {reason}", file=sys.stderr)
    if failures:
        sys.exit(1)
    print("true")


def run(pending, failures):
    """Reads the match and sends its alerts. Exits when nothing can be sent; otherwise leaves in
    `failures` the reason for each alert that was not delivered."""
    payload = json.loads(sys.stdin.read())
    url = os.environ.get("LOOKOUT_ALERT_URL")
    if not url:
        print("LOOKOUT_ALERT_URL is not set", file=sys.stderr)
        sys.exit(1)
    if not alert_url_allowed(url):
        print("LOOKOUT_ALERT_URL must be https (plain http only to loopback)", file=sys.stderr)
        sys.exit(1)
    try:
        creds = credentials()
        region_name = region(url)
    except CredentialsError as e:
        print(f"not sending unsigned alerts: {e}", file=sys.stderr)
        sys.exit(1)
    skipped = []
    now = time.time()
    store, alerts = None, {}
    global _reads_end
    _reads_end = time.monotonic() + _READ_SECONDS
    try:
        check = check_of(payload)
        if check is None:
            pending.update(enumerate(envelopes(payload, now=now, skipped=skipped)))
        else:
            # Stays only when the run is stopped first: a check that did not finish must not look like a quiet one.
            failures["check"] = "out of time before the check finished"
            store = WindowStore(os.environ.get("LOOKOUT_CHECK_DIR") or _CHECK_DIR)
            for i, (envelope, alert) in enumerate(checked_envelopes(payload, check, store, now, skipped=skipped)):
                pending[i], alerts[i] = envelope, alert
            del failures["check"]
    except (CheckError, OSError) as e:
        print(f"check not run: {e}", file=sys.stderr)
        sys.exit(1)
    if skipped:
        failures["skipped"] = "; ".join(skipped)
    try:
        deliver_all(url, pending, creds, region_name, failures)
    finally:
        # Also when the run is out of time. Only a delivered alert starts the cooldown: one that reached nobody
        # is tried again on the next match.
        for i, alert in alerts.items():
            if i in pending:
                continue
            try:
                if alert["state"] is None:
                    store.mark(alert["key"], now, alert["level"])
                else:
                    store.put(alert["key"], alert["state"])
            except OSError as e:
                print(f"check state not recorded ({type(e).__name__}); the next match may alert again", file=sys.stderr)


if __name__ == "__main__":
    main()
