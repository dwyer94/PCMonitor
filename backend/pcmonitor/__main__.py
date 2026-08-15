"""Entry point: ``python -m pcmonitor``."""

from __future__ import annotations

import argparse
import logging
from pathlib import Path

import uvicorn

from .auth import RedactTokenFilter, new_token
from .config import settings
from .mdns import primary_address

log = logging.getLogger("pcmonitor")

LOOPBACK = ("127.0.0.1", "localhost", "::1")


def guard_bind(host: str, token: str | None) -> str:
    """Refuse to put an unauthenticated backend on the network.

    Returns the host actually bound. A wide bind with no token **falls back to
    loopback** rather than aborting, and that direction is deliberate: this
    process exists to be running and recording when something goes wrong, so a
    configuration mistake must not be able to stop it from starting. The
    resulting failure — a phone that cannot connect — is self-announcing and
    costs nothing; the failure the other way costs the history for however long
    nobody notices the service is down.

    It is not quiet about it. Silently binding somewhere other than what was
    asked for is its own trap, so this prints the reason and the fix.
    """
    if host in LOOPBACK or token:
        return host
    suggestion = new_token()
    log.error(
        "REFUSING to bind %s with no token - falling back to 127.0.0.1.\n"
        "    Everything under /api and the live feed would have been readable by\n"
        "    anything on this network, including a full record of when this machine\n"
        "    is in use. Set a token and restart:\n"
        "\n"
        "        setx PCMON_AUTH_TOKEN %s\n"
        "\n"
        "    or put PCMON_AUTH_TOKEN=... in backend/.env. To keep loopback-only on\n"
        "    purpose and silence this, set PCMON_HOST=127.0.0.1.",
        host,
        suggestion,
    )
    return "127.0.0.1"


def guard_tls(certfile: Path | None, keyfile: Path | None) -> tuple[Path | None, Path | None]:
    """Refuse a half-configured TLS setup, and keep serving without it.

    Returns the pair actually usable, or ``(None, None)`` for plain HTTP. Same
    direction as `guard_bind` and for the same reason: this process exists to be
    running and recording when something goes wrong, so a wrong path in an .env
    file must not be the thing that stops it starting. Falling back costs the
    phone's standalone install; it costs no data and no protection, because the
    token closed the data long before TLS was an option here.

    The failure being guarded against is the quiet one. Starting HTTP while the
    operator believes it is HTTPS leaves every `https://` bookmark timing out,
    which from a phone is indistinguishable from a backend that is down — and
    sends you to look at the machine rather than at the two paths that are wrong.
    So the fallback is loud, and it names which half it could not use.
    """
    if certfile is None and keyfile is None:
        return None, None

    if certfile is None or keyfile is None:
        missing = "PCMON_SSL_CERTFILE" if certfile is None else "PCMON_SSL_KEYFILE"
        log.error(
            "TLS is half-configured (%s is unset) - serving plain http:// instead.\n"
            "    Set both or neither.",
            missing,
        )
        return None, None

    absent = [str(p) for p in (certfile, keyfile) if not p.is_file()]
    if absent:
        log.error(
            "TLS certificate files are missing - serving plain http:// instead:\n"
            "        %s\n"
            "    Re-issue with mkcert, or unset PCMON_SSL_CERTFILE and\n"
            "    PCMON_SSL_KEYFILE to serve http:// on purpose.",
            "\n        ".join(absent),
        )
        return None, None

    return certfile, keyfile


def main() -> None:
    parser = argparse.ArgumentParser(prog="pcmonitor", description="Hardware telemetry backend")
    parser.add_argument("--host", default=settings.host)
    parser.add_argument("--port", type=int, default=settings.port)
    parser.add_argument(
        "--source",
        choices=("auto", "lhm", "replay", "synthetic"),
        default=settings.source,
        help="auto prefers LHM and falls back to synthetic",
    )
    parser.add_argument("--scenario", choices=("idle", "load", "runaway"), default=settings.synthetic_scenario)
    parser.add_argument("--interval", type=float, default=settings.poll_interval)
    parser.add_argument("--record", action="store_true", default=settings.record)
    parser.add_argument("--reload", action="store_true", help="uvicorn autoreload for development")
    parser.add_argument("--log-level", default="info")
    # There is deliberately no --token. A token on a command line is in the
    # process list and in the shell history; this prints one to be pasted into
    # backend/.env or set with setx, and never stores it anywhere itself.
    parser.add_argument(
        "--new-token",
        action="store_true",
        help="print a fresh auth token and the phone URL to use it with, then exit",
    )
    args = parser.parse_args()

    logging.basicConfig(
        level=args.log_level.upper(),
        format="%(asctime)s %(levelname)-7s %(name)s  %(message)s",
        datefmt="%H:%M:%S",
    )

    # The WebSocket carries its token in the query string because browsers give
    # it no other way — and uvicorn's access log writes the whole URL, so
    # without this the credential goes to the console and to whatever collects
    # it. Attached to the loggers rather than a handler: uvicorn installs its
    # own handlers during startup, and a handler-level filter would be
    # discarded at the moment it began to matter.
    redact = RedactTokenFilter()
    for name in ("uvicorn.access", "uvicorn.error", "uvicorn", "pcmonitor"):
        logging.getLogger(name).addFilter(redact)

    # Resolved before --new-token, not after: that path prints the URL to be
    # typed into the phone, and printing https:// for a pair this process has
    # just decided it cannot use hands the operator a URL that cannot connect.
    settings.ssl_certfile, settings.ssl_keyfile = guard_tls(settings.ssl_certfile, settings.ssl_keyfile)

    if args.new_token:
        token = new_token()
        address = primary_address() or "<this machine>"
        print(f"PCMON_AUTH_TOKEN={token}\n")
        print("Put that in backend/.env (or `setx PCMON_AUTH_TOKEN ...`) and restart.")
        print("Then open this once on the phone - the token is stored and stripped")
        print("from the address bar:\n")
        print(f"    {settings.scheme}://{settings.mdns_hostname}.local:{args.port}/m?token={token}")
        print(f"    {settings.scheme}://{address}:{args.port}/m?token={token}\n")
        return

    # CLI flags win over env/.env by writing back into the settings singleton
    # the app reads at startup.
    settings.host = guard_bind(args.host, settings.auth_token)
    settings.port = args.port
    settings.source = args.source
    settings.synthetic_scenario = args.scenario
    settings.poll_interval = args.interval
    settings.record = args.record

    if settings.host not in LOOPBACK:
        address = primary_address()
        log.info(
            "phone route: %s://%s.local:%d/m%s",
            settings.scheme,
            settings.mdns_hostname,
            settings.port,
            f"  (or {settings.scheme}://{address}:{settings.port}/m)" if address else "",
        )

    uvicorn.run(
        "pcmonitor.app:app",
        host=settings.host,
        port=settings.port,
        reload=args.reload,
        log_level=args.log_level,
        # Above the frontend's 10-second health poll on purpose; uvicorn's
        # default of 5 is below it, which made every poll build a fresh
        # connection and retire one. See the setting for the measurement.
        timeout_keep_alive=settings.keepalive_timeout,
        # str() because uvicorn passes these to ssl.SSLContext.load_cert_chain,
        # which predates PathLike on some builds. None for both is uvicorn's
        # own default and is what keeps this plain HTTP.
        ssl_certfile=str(settings.ssl_certfile) if settings.ssl_certfile else None,
        ssl_keyfile=str(settings.ssl_keyfile) if settings.ssl_keyfile else None,
    )


if __name__ == "__main__":
    main()
