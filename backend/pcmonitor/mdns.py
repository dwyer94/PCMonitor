"""mDNS advertisement, so the phone can use a name instead of an IP.

``http://pcmonitor.local:8088/m`` rather than ``http://<lan-ip>:8088/m``.
That is not only convenience: this machine's address comes from DHCP, and a
bookmark on a phone that silently starts pointing at whatever took the lease is
worse than no bookmark. A name that the machine itself answers for cannot go
stale that way.

Two records are published, and they do different jobs:

* an **address record for ``pcmonitor.local``**, which is what makes the URL
  work at all; and
* an **``_http._tcp`` service** — ``_https._tcp`` when the port is serving TLS,
  because the record is a routing instruction and one naming the wrong scheme
  is worse than none — which is what makes it show up in a network browser and
  in step 7's Electron shell if it ever wants to find the backend rather than
  assume it.

**Nothing here is allowed to be fatal.** Port 5353 is shared infrastructure —
Windows runs its own responder, and so does anything Bonjour-derived that is
installed. If registration fails, this machine loses a hostname and keeps its
telemetry; the reverse trade would be absurd for a service whose entire purpose
is to be running when something goes wrong.

**Resolution is not universal, and the README says so rather than implying it
is.** Windows 10+ and iOS resolve ``.local`` natively. Android's support is
patchy outside apps that do their own discovery, so the IP address is printed at
startup as well and remains the answer that always works.
"""

from __future__ import annotations

import logging
import socket
from typing import Any

log = logging.getLogger("pcmonitor.mdns")


def primary_address(probe: str = "192.0.2.1") -> str | None:
    """This machine's address on the network it would use to reach a router.

    Not ``gethostbyname(gethostname())``, which on a machine with Tailscale, a
    Hyper-V switch and nine interfaces — this one — returns whichever the
    resolver felt like. Connecting a UDP socket assigns a source address
    without sending a packet, so the answer is the one the routing table would
    actually pick. ``192.0.2.1`` is TEST-NET-1 and is guaranteed not to be a
    real host.
    """
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect((probe, 9))
        return sock.getsockname()[0]
    except OSError:
        return None
    finally:
        sock.close()


class MDNSAdvertiser:
    """Publishes the hostname and service, and gives them back on shutdown.

    Kept as an object rather than two functions because unregistering matters:
    a responder that dies without withdrawing its records leaves other hosts
    caching a name for this machine that no longer answers, and the TTL on that
    is minutes.
    """

    def __init__(
        self,
        hostname: str,
        port: int,
        enabled: bool = True,
        address: str | None = None,
        service_name: str = "PCMonitor",
        tls: bool = False,
    ) -> None:
        # `pcmonitor`, `pcmonitor.local` and `pcmonitor.local.` are all things
        # a person reasonably writes in a config file, and zeroconf wants the
        # bare label. Trailing dot first: `.local.` does not end in `.local`.
        self.hostname = hostname.strip().rstrip(".").removesuffix(".local").rstrip(".")
        self.port = port
        self.enabled = enabled
        self.address = address
        self.service_name = service_name
        # A browser that follows this record has to arrive on the scheme the
        # port actually speaks. Advertising _http._tcp for a TLS-only port sends
        # it to a URL that cannot connect, and the record outlives the mistake
        # by its TTL.
        self.tls = tls
        self.error: str | None = None
        self.registered = False
        self._zeroconf: Any = None
        self._info: Any = None

    @property
    def fqdn(self) -> str:
        return f"{self.hostname}.local"

    @property
    def service_type(self) -> str:
        return "_https._tcp.local." if self.tls else "_http._tcp.local."

    def start(self) -> None:
        if not self.enabled:
            return
        try:
            from zeroconf import ServiceInfo, Zeroconf
        except ImportError as exc:  # pragma: no cover - depends on the install
            self.error = f"zeroconf is not installed: {exc}"
            log.warning("mDNS disabled: %s", self.error)
            return

        address = self.address or primary_address()
        if address is None:
            self.error = "could not determine this machine's LAN address"
            log.warning("mDNS disabled: %s", self.error)
            return

        try:
            self._zeroconf = Zeroconf()
            self._info = ServiceInfo(
                self.service_type,
                f"{self.service_name}.{self.service_type}",
                addresses=[socket.inet_aton(address)],
                port=self.port,
                # The path is advertised so a browser that follows the service
                # lands on the phone route rather than the fullscreen one.
                properties={"path": "/m"},
                # This is the part that makes `pcmonitor.local` resolve.
                # Without it the service is discoverable and the hostname is
                # not, which is the half that matters least.
                server=f"{self.hostname}.local.",
            )
            self._zeroconf.register_service(self._info)
        except Exception as exc:  # noqa: BLE001 - never fatal, see the docstring
            self.error = f"{type(exc).__name__}: {exc}"
            log.warning("mDNS registration failed: %s", self.error)
            self.stop()
            return

        self.registered = True
        self.address = address
        log.info("mDNS: %s -> %s:%d", self.fqdn, address, self.port)

    def stop(self) -> None:
        info, zc = self._info, self._zeroconf
        self._info = self._zeroconf = None
        self.registered = False
        try:
            if zc is not None and info is not None:
                zc.unregister_service(info)
        except Exception as exc:  # noqa: BLE001
            log.debug("mDNS unregister failed: %s", exc)
        finally:
            if zc is not None:
                try:
                    zc.close()
                except Exception as exc:  # noqa: BLE001
                    log.debug("mDNS close failed: %s", exc)

    def to_dict(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "registered": self.registered,
            "hostname": self.fqdn if self.enabled else None,
            "address": self.address,
            "service": self.service_type if self.enabled else None,
            "error": self.error,
        }
