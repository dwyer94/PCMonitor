"""Shared-token authentication for a backend that now listens on the LAN.

Until step 6 this process bound loopback and nothing could reach it that was not
already running on this machine. It now binds ``0.0.0.0`` so a phone can reach
it, which turns every endpoint into something the rest of the network can ask —
including ``/api/history``, which is a minute-by-minute record of when this
machine is in use. The brief is explicit that "it's only the LAN" is not a
reason to skip this.

**One shared bearer token**, not accounts. There is exactly one operator, and
the thing being protected is a telemetry feed rather than an identity; a login
system here would be ceremony with a password to forget.

Four decisions are worth stating, because each of them is a place this could be
quietly wrong.

**The bundle is not protected; the data is.** ``/``, ``/assets/*`` and the
manifest answer without a token, because the page is what the operator uses to
*enter* the token — gate it and the phone can never get past a blank screen.
Nothing in the bundle is a secret: it is the same JavaScript the public Vite
build produces, and it holds no data at all until an authenticated request
answers. Everything under ``/api`` and the WebSocket require the token.

**Loopback is exempt by default, and that costs nothing that is not already
lost.** Anything running on this machine can already read
``http://127.0.0.1:8087/data.json`` directly — Libre Hardware Monitor's own
server has no authentication whatsoever — so demanding a token from loopback
would protect a copy of data that is sitting unprotected one port away. What it
would cost is real: the desktop dashboard, the Vite dev proxy (which arrives as
loopback), and every ``curl`` in the README would need a token, so the token
would be typed constantly and end up in a shell history. ``PCMON_AUTH_ALLOW_
LOOPBACK=false`` turns the exemption off for anyone who disagrees.

**The WebSocket takes its token in the query string, because browsers give it
no other option.** ``WebSocket`` in a browser cannot set request headers, so the
choice is a query parameter or the ``Sec-WebSocket-Protocol`` smuggling trick,
and the latter is worse in every way except the one this trades off: a query
string gets logged. This docstring previously claimed uvicorn's access log was
off here and therefore that this did not matter. **It was not off, and the
token was going to the console in clear** —

    INFO: 192.168.1.235:64726 - "WebSocket /ws?token=step6-…" [accepted]

— so ``__main__`` now installs a filter that redacts it. The alternative to a
query parameter is not a header; it is a cookie, which brings CSRF with it.

**An `Origin` that is not ours is refused before the token is even considered.**
Loopback is exempt from the token, which is right — but "exempt" must not extend
to any web page the operator happens to visit. ``fetch`` is stopped by the same-
origin policy and no CORS headers; ``WebSocket`` is not, so a page on the open
internet can open ``ws://127.0.0.1:8088/ws`` and read this machine's telemetry.
The usual answer, that anything local could read LHM directly anyway, does not
hold here: a web page cannot reach LHM's JSON either. A request with no
``Origin`` at all is allowed, because that is not a browser and so not the
threat this closes.

**An unauthorised socket is accepted and then closed with 1008.** Refusing the
handshake outright is tidier, but the browser then hands JavaScript an
``error`` event with no detail, indistinguishable from a backend that is down —
and those two demand opposite responses from the client: keep reconnecting, or
stop and ask for a token. Completing the handshake makes ``CloseEvent.code``
readable, which is the only way the phone can tell "your token is wrong" from
"the machine is off".
"""

from __future__ import annotations

import hmac
import ipaddress
import logging
import re
import secrets
from typing import Any
from urllib.parse import parse_qs, urlsplit

log = logging.getLogger("pcmonitor.auth")

#: Matches the token wherever it appears in a logged URL. Applied by the
#: filter in ``__main__``; kept here so it sits beside the decision that made
#: it necessary rather than in an entry point nobody reads.
TOKEN_IN_QUERY = re.compile(r"(token=)[^&\s\"'<>]+")


def redact(text: str) -> str:
    """Strip a token out of anything about to be logged."""
    return TOKEN_IN_QUERY.sub(r"\1<redacted>", text)


class RedactTokenFilter(logging.Filter):
    """Keeps the access log and loses the secret in it.

    Attached to the logger rather than to a handler, because uvicorn installs
    its own handlers over ours during startup — a handler-level filter would be
    thrown away at exactly the moment it started mattering. ``dictConfig``
    replaces a logger's handlers but leaves its filters alone.

    Both ``msg`` and ``args`` are scrubbed: uvicorn logs its access lines with
    ``%s`` placeholders, so the URL is in ``args`` and never reaches ``msg``
    until formatting — by which point a filter is too late.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = redact(record.msg)
        if isinstance(record.args, tuple):
            record.args = tuple(redact(a) if isinstance(a, str) else a for a in record.args)
        elif isinstance(record.args, dict):
            record.args = {
                k: redact(v) if isinstance(v, str) else v for k, v in record.args.items()
            }
        return True


def same_origin(origin: str | None, host: str | None) -> bool:
    """Whether a browser-supplied ``Origin`` names this same server.

    ``None`` is allowed: no ``Origin`` header means the caller is not a browser,
    and the attack this closes is a *web page* opening a socket to loopback.
    A curl, a script or the Electron shell reaching us directly is not that.
    """
    if origin is None:
        return True
    if not host:
        return False
    try:
        return urlsplit(origin).netloc == host
    except ValueError:
        return False

#: What the token guards, listed as what is *closed* rather than what is open.
#:
#: Stated the other way round this would be a list of every static file the
#: bundle happens to contain today, and the failure mode of forgetting one is
#: that the phone cannot load the page on which it would type its token. Stated
#: this way, the failure mode of forgetting one is that a new endpoint is
#: unprotected — which is why the list is two entries long and both of them are
#: prefixes that every data path in this application already lives under.
PROTECTED_PREFIXES = ("/api/", "/ws")

#: ``/api/auth`` is inside a protected prefix and is deliberately exempt: it is
#: how a client finds out whether the token it holds is any good, and it answers
#: by examining the credential presented rather than by demanding one.
OPEN_PATHS = frozenset({"/api/auth"})

#: WebSocket close code for a policy violation. The client keys on it to stop
#: reconnecting, which no other signal available to browser JavaScript can say.
WS_UNAUTHORIZED = 1008


def new_token() -> str:
    """A token worth having. 32 URL-safe characters, so it survives a query
    string, a QR code and being read aloud once."""
    return secrets.token_urlsafe(24)


def is_loopback(host: str | None) -> bool:
    if not host:
        return False
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        # A unix socket or a proxy protocol we do not recognise. Treated as
        # remote: the failure this must not have is calling something local
        # that is not.
        return False


def _bearer(header: str | None) -> str | None:
    if not header:
        return None
    scheme, _, value = header.partition(" ")
    if scheme.lower() != "bearer":
        return None
    return value.strip() or None


class TokenAuth:
    """Decides whether one request may proceed.

    Holds no request state, so the same instance serves HTTP and WebSocket
    scopes. Both arrive here as an ASGI scope, which is the only shape both have
    in common — Starlette's HTTP middleware never runs for a WebSocket, and
    duplicating this logic in the socket handler is exactly how the two drift.
    """

    def __init__(self, token: str | None, allow_loopback: bool = True) -> None:
        self.token = (token or "").strip() or None
        self.allow_loopback = allow_loopback

    @property
    def required(self) -> bool:
        return self.token is not None

    def presented(self, scope: dict[str, Any]) -> str | None:
        """The token this request carries, from a header or the query string."""
        headers = {
            key.decode("latin-1").lower(): value.decode("latin-1")
            for key, value in scope.get("headers", [])
        }
        from_header = _bearer(headers.get("authorization"))
        if from_header:
            return from_header
        query = scope.get("query_string") or b""
        if query:
            values = parse_qs(query.decode("latin-1")).get("token")
            if values and values[0]:
                return values[0]
        return None

    def matches(self, candidate: str | None) -> bool:
        """Constant-time comparison. A token is short enough that a timing
        oracle on it is not fantasy, and ``compare_digest`` costs nothing."""
        if self.token is None or not candidate:
            return False
        return hmac.compare_digest(candidate, self.token)

    def client_host(self, scope: dict[str, Any]) -> str | None:
        client = scope.get("client")
        return client[0] if client else None

    def exempt_path(self, path: str) -> bool:
        """True for the built bundle, false for the data behind it."""
        if path in OPEN_PATHS:
            return True
        return not path.startswith(PROTECTED_PREFIXES)

    def authenticated(self, scope: dict[str, Any]) -> bool:
        """Whether this request is entitled to data, for any reason.

        Deliberately not "did it present the right token" — a loopback request
        is authorised without one, and ``/api/auth`` reports this value so the
        client on the desktop is told it needs no token rather than being made
        to guess.
        """
        if not self.required:
            return True
        if self.allow_loopback and is_loopback(self.client_host(scope)):
            return True
        return self.matches(self.presented(scope))

    def allows(self, scope: dict[str, Any]) -> bool:
        """Whether this request may proceed at all, path exemptions included."""
        if not self.required:
            return True
        if self.exempt_path(scope.get("path", "")):
            return True
        return self.authenticated(scope)

    def status(self, scope: dict[str, Any] | None = None) -> dict[str, Any]:
        data: dict[str, Any] = {
            "required": self.required,
            "allow_loopback": self.allow_loopback,
        }
        if scope is not None:
            data["authenticated"] = self.authenticated(scope)
            data["loopback"] = is_loopback(self.client_host(scope))
        return data
