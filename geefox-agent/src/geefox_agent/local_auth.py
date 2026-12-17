"""Authentication headers for loops back to the Desktop-owned Actuator.

The packaged Desktop protects its local sidecars with a per-instance API token.
The Agent runs in a separate process and receives the token through its
environment, so every HTTP call it makes back to the Actuator must present it.
"""

from __future__ import annotations

import os

TOKEN_ENV_NAMES = (
    "DSCRAWLER_DESKTOP_API_TOKEN",
    "DSCRAWLER_ACTUATOR_API_TOKEN",
)
TOKEN_HEADER = "x-dscrawler-desktop-token"


def actuator_auth_headers() -> dict[str, str]:
    for name in TOKEN_ENV_NAMES:
        value = os.getenv(name, "").strip()
        if value:
            return {TOKEN_HEADER: value}
    return {}
