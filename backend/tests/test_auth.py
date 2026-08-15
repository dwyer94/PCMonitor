"""Token auth, the bind guard, and the mDNS advertiser.

Run directly, no pytest:  .venv/Scripts/python.exe tests/test_auth.py

Step 6 is the first time this process listens to anything but itself, so the
failure that matters here is not "a number is wrong" — it is "the network can
read this machine's telemetry" or "the phone can never get in". Both are silent.
The tests below are almost entirely about the boundaries: which paths are open,
which are not, what a wrong token gets, and what happens when someone points the
host at the world with no token set.
"""

from __future__ import annotations

import logging
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi.testclient import TestClient  # noqa: E402

from pcmonitor.__main__ import guard_bind, guard_tls  # noqa: E402
from pcmonitor.config import Settings  # noqa: E402
from pcmonitor.auth import (  # noqa: E402
    RedactTokenFilter,
    TokenAuth,
    is_loopback,
    new_token,
    redact,
    same_origin,
)
from pcmonitor.mdns import MDNSAdvertiser, primary_address  # noqa: E402

TOKEN = "s3cret-token-value"


def scope(
    path: str = "/api/health",
    client: str | None = "192.168.1.50",
    header: str | None = None,
    query: str = "",
) -> dict:
    headers = []
    if header is not None:
        headers.append((b"authorization", header.encode("latin-1")))
    return {
        "type": "http",
        "path": path,
        "headers": headers,
        "query_string": query.encode("latin-1"),
        "client": (client, 51234) if client else None,
    }


# --------------------------------------------------------------------------
# what the token guards
# --------------------------------------------------------------------------

def test_no_token_configured_allows_everything():
    # Not a hole: with no token the bind guard keeps this on loopback, so
    # "everything" is everything already running on this machine.
    auth = TokenAuth(None)
    assert auth.required is False
    assert auth.allows(scope()) is True
    assert auth.allows(scope("/ws")) is True


def test_api_is_closed_and_the_bundle_is_open():
    """The page has to load, or there is nowhere to type the token.

    This is the asymmetry the whole design rests on. Nothing in the bundle is a
    secret — it is the same JavaScript the build produces for anyone — and it
    shows no data at all until an authenticated request answers.
    """
    auth = TokenAuth(TOKEN)
    for open_path in ("/", "/m", "/mini", "/assets/index-abc123.js", "/manifest.webmanifest"):
        assert auth.allows(scope(open_path)) is True, f"{open_path} was gated"
    for closed in ("/api/health", "/api/sensors", "/api/history", "/api/layout/m", "/ws"):
        assert auth.allows(scope(closed)) is False, f"{closed} answered without a token"


def test_auth_endpoint_is_exempt_from_the_check_it_reports():
    # A client with a wrong token has to be told *that*, in those words, rather
    # than by a 401 indistinguishable from every other 401.
    auth = TokenAuth(TOKEN)
    assert auth.allows(scope("/api/auth")) is True
    assert auth.status(scope("/api/auth"))["authenticated"] is False
    assert auth.status(scope("/api/auth", header=f"Bearer {TOKEN}"))["authenticated"] is True


def test_the_right_token_gets_in_by_header_or_query():
    auth = TokenAuth(TOKEN)
    assert auth.allows(scope(header=f"Bearer {TOKEN}")) is True
    # The query string exists for the WebSocket, which browsers give no way to
    # set a header on.
    assert auth.allows(scope("/ws", query=f"token={TOKEN}")) is True
    assert auth.allows(scope("/ws", query="token=wrong")) is False


def test_a_near_miss_is_still_a_miss():
    auth = TokenAuth(TOKEN)
    for wrong in (TOKEN[:-1], TOKEN + "x", TOKEN.upper(), "", " "):
        assert auth.allows(scope(header=f"Bearer {wrong}")) is False, repr(wrong)
    # A bare token with no scheme, and the wrong scheme, are both rejected —
    # accepting either would mean two formats to keep in step forever.
    assert auth.allows(scope(header=TOKEN)) is False
    assert auth.allows(scope(header=f"Basic {TOKEN}")) is False


def test_the_configured_token_is_stripped_and_blank_means_off():
    # `PCMON_AUTH_TOKEN=` in a .env file is how a token gets accidentally
    # cleared. It must read as "no token" — which the bind guard then keeps on
    # loopback — rather than as a token that the empty string satisfies.
    assert TokenAuth("").required is False
    assert TokenAuth("   ").required is False
    auth = TokenAuth(f"  {TOKEN}  ")
    assert auth.allows(scope(header=f"Bearer {TOKEN}")) is True


# --------------------------------------------------------------------------
# the loopback exemption
# --------------------------------------------------------------------------

def test_loopback_is_exempt_by_default():
    """Because it protects nothing that is not already open.

    Anything on this machine can read LHM's own server on 8087, which has no
    authentication at all. Requiring a token here would guard a copy of that
    data while making the desktop dashboard, the Vite proxy and every curl in
    the README carry a secret.
    """
    auth = TokenAuth(TOKEN)
    assert auth.allows(scope(client="127.0.0.1")) is True
    assert auth.allows(scope(client="::1")) is True
    assert auth.allows(scope(client="192.168.1.50")) is False


def test_loopback_exemption_can_be_turned_off():
    auth = TokenAuth(TOKEN, allow_loopback=False)
    assert auth.allows(scope(client="127.0.0.1")) is False
    assert auth.allows(scope(client="127.0.0.1", header=f"Bearer {TOKEN}")) is True


def test_only_real_loopback_addresses_are_loopback():
    assert is_loopback("127.0.0.1") and is_loopback("127.5.5.5") and is_loopback("::1")
    assert not is_loopback("192.168.1.1")
    assert not is_loopback("10.0.0.1")
    assert not is_loopback(None)
    # A hostname, a unix socket path, anything unparseable: treated as remote.
    # The failure this must not have is calling something local that is not.
    assert not is_loopback("localhost")
    assert not is_loopback("")


# --------------------------------------------------------------------------
# the bind guard
# --------------------------------------------------------------------------

def test_a_wide_bind_with_no_token_falls_back_to_loopback():
    """The one that would quietly publish this machine to the network."""
    assert guard_bind("0.0.0.0", None) == "127.0.0.1"
    assert guard_bind("0.0.0.0", "") == "127.0.0.1"
    assert guard_bind("192.168.1.50", None) == "127.0.0.1"


def test_a_wide_bind_with_a_token_is_left_alone():
    assert guard_bind("0.0.0.0", TOKEN) == "0.0.0.0"


def test_loopback_never_needs_a_token():
    assert guard_bind("127.0.0.1", None) == "127.0.0.1"
    assert guard_bind("localhost", None) == "localhost"


def test_it_falls_back_rather_than_refusing_to_start():
    # Stated as a test because it is a decision, not an accident. This process
    # exists to be recording when something goes wrong; a configuration mistake
    # must not be able to stop it starting. The cost of the fallback is a phone
    # that cannot connect, which announces itself immediately.
    assert guard_bind("0.0.0.0", None) is not None


# --------------------------------------------------------------------------
# generated tokens
# --------------------------------------------------------------------------

def test_generated_tokens_are_unguessable_and_url_safe():
    tokens = {new_token() for _ in range(100)}
    assert len(tokens) == 100, "generated tokens collided"
    for token in tokens:
        assert len(token) >= 30, token
        # It travels in a query string on first use, so it must survive one
        # without escaping.
        assert all(c.isalnum() or c in "-_" for c in token), token


# --------------------------------------------------------------------------
# through the real application
# --------------------------------------------------------------------------

def _client(monkey_token: str | None) -> TestClient:
    """A TestClient over the real app, without starting the poller.

    No lifespan: these tests are about the middleware, and spinning up NVML, a
    SQLite writer thread and an alert engine to ask whether a request gets a
    401 would make them slow and machine-dependent for nothing.
    """
    from pcmonitor import app as app_module
    from pcmonitor.config import settings

    settings.auth_token = monkey_token
    return TestClient(app_module.create_app())


def test_the_middleware_401s_a_remote_request():
    client = _client(TOKEN)
    # TestClient presents itself as 'testclient', which is not a loopback
    # address — which is exactly what makes it a usable stand-in for the phone.
    response = client.get("/api/health")
    assert response.status_code == 401, response.status_code
    assert "www-authenticate" in response.headers, response.headers
    body = response.json()
    assert "token" in body["detail"].lower(), body


def test_the_middleware_lets_a_good_token_through():
    client = _client(TOKEN)
    response = client.get("/api/health", headers={"Authorization": f"Bearer {TOKEN}"})
    # 200 with the poller absent, or a 503 from a dependency: either way the
    # middleware is not what stopped it.
    assert response.status_code != 401, response.status_code


def test_the_page_loads_without_a_token():
    client = _client(TOKEN)
    for path in ("/", "/m"):
        assert client.get(path).status_code == 200, path


def test_auth_endpoint_answers_both_ways_over_http():
    client = _client(TOKEN)
    assert client.get("/api/auth").json() == {
        "required": True,
        "allow_loopback": True,
        "authenticated": False,
        "loopback": False,
    }
    good = client.get("/api/auth", headers={"Authorization": f"Bearer {TOKEN}"}).json()
    assert good["authenticated"] is True


def test_an_unauthorised_socket_is_closed_with_1008():
    """1008 rather than a refused handshake, so the client can tell why.

    A refused upgrade reaches browser JavaScript as an `error` event with no
    detail — identical to a backend that is switched off. Those want opposite
    responses: keep reconnecting, or stop and ask for a token.
    """
    from starlette.websockets import WebSocketDisconnect

    client = _client(TOKEN)
    try:
        with client.websocket_connect("/ws") as socket:
            message = socket.receive_json()
            assert message["error"] == "unauthorized", message
            socket.receive_json()  # provokes the close
    except WebSocketDisconnect as exc:
        assert exc.code == 1008, exc.code
    else:
        raise AssertionError("an unauthenticated socket was not closed")


def test_a_socket_with_the_token_in_the_query_gets_a_feed():
    client = _client(TOKEN)
    from starlette.websockets import WebSocketDisconnect

    try:
        with client.websocket_connect(f"/ws?token={TOKEN}") as socket:
            # No poller in this app, so no snapshot arrives — but neither does
            # the unauthorized message, which is the whole assertion.
            socket.close()
    except WebSocketDisconnect as exc:  # pragma: no cover - would be the bug
        raise AssertionError(f"a good token was closed with {exc.code}")


def test_health_reports_the_network_posture():
    client = _client(TOKEN)
    body = client.get("/api/health", headers={"Authorization": f"Bearer {TOKEN}"}).json()
    network = body["network"]
    assert network["auth"]["required"] is True
    assert "mdns" in network and "port" in network


# --------------------------------------------------------------------------
# the token in the log
# --------------------------------------------------------------------------

def test_the_token_is_redacted_from_a_logged_url():
    """It was not, and this test exists because the docstring lied about it.

    `auth.py` justified putting the token in the query string partly on the
    grounds that the access log was off. It was not: real lines like
    `"WebSocket /ws?token=step6-verify-token-abc123" [accepted]` went to the
    console in clear.
    """
    assert redact('"WebSocket /ws?token=abc123" [accepted]') == (
        '"WebSocket /ws?token=<redacted>" [accepted]'
    )
    # The surrounding query survives; only the value goes.
    assert redact("/ws?interval=5&token=abc123&x=1") == "/ws?interval=5&token=<redacted>&x=1"
    assert redact("nothing sensitive here") == "nothing sensitive here"


def test_the_filter_scrubs_args_not_just_the_message():
    """uvicorn logs its access lines with %s placeholders.

    The URL is in `record.args` and is not part of `record.msg` until the
    record is formatted — by which point a filter has already run. Scrubbing
    only `msg` would leave the token in every access line, which is precisely
    the failure being fixed.
    """
    record = logging.LogRecord(
        name="uvicorn.access",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg='%s - "%s %s HTTP/%s" %d',
        args=("127.0.0.1:1", "WebSocket", "/ws?token=abc123", "1.1", 200),
        exc_info=None,
    )
    RedactTokenFilter().filter(record)
    assert "abc123" not in record.getMessage(), record.getMessage()
    assert "<redacted>" in record.getMessage()


# --------------------------------------------------------------------------
# cross-origin sockets
# --------------------------------------------------------------------------

def test_a_socket_from_another_origin_is_refused():
    """The hole the loopback exemption would otherwise leave open.

    `fetch` from a foreign page is stopped by the same-origin policy and no
    CORS headers. `WebSocket` is not, and loopback needs no token — so any page
    the operator visits could read this machine's telemetry. "Anything local
    could read LHM anyway" is not a defence here: a web page cannot reach LHM's
    JSON either.
    """
    assert same_origin("http://evil.example", "127.0.0.1:8088") is False
    assert same_origin("https://192.168.1.50:8088", "127.0.0.1:8088") is False
    # Same host, different port is a different origin.
    assert same_origin("http://127.0.0.1:5173", "127.0.0.1:8088") is False


def test_our_own_pages_are_allowed():
    for host in ("127.0.0.1:8088", "192.168.1.50:8088", "pcmonitor.local:8088"):
        assert same_origin(f"http://{host}", host) is True, host
    # The Vite dev server proxies the upgrade, so the origin it forwards is
    # its own — and its Host header matches it. Development must keep working.
    assert same_origin("http://localhost:5173", "localhost:5173") is True


def test_no_origin_header_is_allowed():
    # Not a browser: curl, a script, the Electron shell reaching us directly.
    # Those are not the threat this closes, and refusing them would break every
    # non-browser client for nothing.
    assert same_origin(None, "127.0.0.1:8088") is True


def test_a_malformed_origin_is_refused():
    assert same_origin("://", "127.0.0.1:8088") is False
    assert same_origin("null", "127.0.0.1:8088") is False


def test_the_socket_endpoint_refuses_a_foreign_origin():
    from starlette.websockets import WebSocketDisconnect

    client = _client(None)  # no token at all: origin is the only thing refusing
    try:
        with client.websocket_connect("/ws", headers={"origin": "http://evil.example"}):
            raise AssertionError("a cross-origin socket was accepted")
    except WebSocketDisconnect as exc:
        assert exc.code == 1008, exc.code


# --------------------------------------------------------------------------
# mDNS
# --------------------------------------------------------------------------

def test_the_advertiser_never_raises_when_it_cannot_register():
    # A failure here costs a hostname. It must never cost the telemetry.
    advertiser = MDNSAdvertiser("pcmonitor", 8088, enabled=True, address="not-an-address")
    advertiser.start()
    assert advertiser.registered is False
    assert advertiser.error is not None
    advertiser.stop()  # must also be safe having never started


def test_a_disabled_advertiser_does_nothing_at_all():
    advertiser = MDNSAdvertiser("pcmonitor", 8088, enabled=False)
    advertiser.start()
    assert advertiser.registered is False and advertiser.error is None
    assert advertiser.to_dict()["hostname"] is None


def test_a_loopback_bind_advertises_nothing():
    """A name that resolves and then hangs is worse than no name.

    The record maps `pcmonitor.local` to this machine's LAN address. Published
    while the server listens only on loopback — which is exactly what a backend
    that fell back for want of a token is doing — it announces a machine as
    reachable that will not answer.
    """
    from pcmonitor import app as app_module
    from pcmonitor.config import settings

    host, token = settings.host, settings.auth_token
    try:
        # Explicitly tokenless: this asserts on a body the middleware would
        # otherwise replace with a 401, and the token is whatever the last test
        # or a real backend/.env left behind.
        settings.host, settings.auth_token = "127.0.0.1", None
        client = TestClient(app_module.create_app())
        network = client.get("/api/health").json()["network"]
        assert network["lan"] is False
        assert network["mdns"]["enabled"] is False, "loopback still advertised a hostname"
    finally:
        settings.host, settings.auth_token = host, token


def test_the_hostname_is_normalised():
    for given in ("pcmonitor", "pcmonitor.local", "pcmonitor.local."):
        assert MDNSAdvertiser(given, 8088).fqdn == "pcmonitor.local", given


def test_primary_address_picks_a_routable_interface():
    # Nine interfaces on this machine, including Tailscale and a Hyper-V
    # switch. gethostbyname would return whichever the resolver felt like.
    address = primary_address()
    assert address is None or not address.startswith("127."), address


# --- TLS ------------------------------------------------------------------
#
# The property under test is not "TLS works" — uvicorn and OpenSSL own that.
# It is that this process never *believes* it is serving TLS when it is not.
# Every failure below ends with the operator holding an https:// URL that will
# never connect, which from a phone is indistinguishable from a dead backend.


def test_tls_unset_serves_plain_http():
    assert guard_tls(None, None) == (None, None)


def test_tls_half_configured_falls_back():
    with tempfile.TemporaryDirectory() as d:
        real = Path(d) / "cert.pem"
        real.write_text("x", encoding="utf-8")
        # Either half alone is a mistake, not a partial success.
        assert guard_tls(real, None) == (None, None)
        assert guard_tls(None, real) == (None, None)


def test_tls_missing_files_fall_back():
    with tempfile.TemporaryDirectory() as d:
        cert = Path(d) / "absent.pem"
        key = Path(d) / "absent-key.pem"
        assert guard_tls(cert, key) == (None, None)


def test_tls_directory_is_not_a_certificate():
    # is_file(), not exists(): a path pointing at the certs *folder* is the
    # likeliest typo of all and exists() would wave it through to OpenSSL.
    with tempfile.TemporaryDirectory() as d:
        assert guard_tls(Path(d), Path(d)) == (None, None)


def test_tls_complete_pair_is_used():
    with tempfile.TemporaryDirectory() as d:
        cert = Path(d) / "cert.pem"
        key = Path(d) / "key.pem"
        cert.write_text("x", encoding="utf-8")
        key.write_text("y", encoding="utf-8")
        assert guard_tls(cert, key) == (cert, key)


def test_settings_scheme_follows_the_pair():
    plain = Settings(_env_file=None, ssl_certfile=None, ssl_keyfile=None)
    assert plain.tls is False
    assert plain.scheme == "http"

    secure = Settings(_env_file=None, ssl_certfile=Path("c.pem"), ssl_keyfile=Path("k.pem"))
    assert secure.tls is True
    assert secure.scheme == "https"


def test_mdns_service_type_follows_tls():
    plain = MDNSAdvertiser("pcmonitor", 8088)
    assert plain.service_type == "_http._tcp.local."
    assert plain.to_dict()["service"] == "_http._tcp.local."

    secure = MDNSAdvertiser("pcmonitor", 8088, tls=True)
    assert secure.service_type == "_https._tcp.local."
    assert secure.to_dict()["service"] == "_https._tcp.local."


# --------------------------------------------------------------------------

def run():
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    failures = 0
    for t in tests:
        try:
            t()
        except AssertionError as exc:
            failures += 1
            print(f"FAIL {t.__name__}: {exc}")
        except Exception as exc:  # noqa: BLE001
            failures += 1
            print(f"ERROR {t.__name__}: {type(exc).__name__}: {exc}")
        else:
            print(f"ok   {t.__name__}")
    print(f"\n{len(tests) - failures}/{len(tests)} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(run())
