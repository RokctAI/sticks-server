#!/usr/bin/env python3
"""Print the image lines for the upstream compose env file from the app's pin and upstream.source.

Upstream's compose files read RAKAZO_IMAGE, RAKAZO_IMAGE_TAG, RAKAZO_COMPUTER_IMAGE and
RAKAZO_COMPUTER_IMAGE_TAG. A tag followed by @sha256:<digest> pins the exact image. The hub
appends this output to the tenant's .env (the hub deploys and upgrades, nothing else touches Docker).

Usage: python scripts/render_env.py > pinned.env   (exit 2 if a digest is missing; --allow-unpinned overrides)
"""
from sync_upstream import current_pin, image_digest



def render(pin: dict[str, str], allow_unpinned: bool = False) -> str:
    """Image lines for the compose env. Refuses a pin without digests (a tag alone can move)."""
    tag = pin["TAG"]
    missing = [k for k in ("APP_IMAGE_DIGEST", "COMPUTER_IMAGE_DIGEST") if not pin.get(k)]
    if missing and not allow_unpinned:
        raise ValueError(f"no {', '.join(missing)} found for {tag} on the registry; the image would not be pinned")
    app_tag = tag + (f"@{pin['APP_IMAGE_DIGEST']}" if pin.get("APP_IMAGE_DIGEST") else "")
    comp_tag = tag + (f"@{pin['COMPUTER_IMAGE_DIGEST']}" if pin.get("COMPUTER_IMAGE_DIGEST") else "")
    return "\n".join(
        [
            f"RAKAZO_IMAGE={pin['APP_IMAGE']}",
            f"RAKAZO_IMAGE_TAG={app_tag}",
            f"RAKAZO_COMPUTER_IMAGE={pin['COMPUTER_IMAGE']}",
            f"RAKAZO_COMPUTER_IMAGE_TAG={comp_tag}",
            "",
        ]
    )


if __name__ == "__main__":
    import sys

    try:
        pin = current_pin()
        for img, key in (("APP_IMAGE", "APP_IMAGE_DIGEST"), ("COMPUTER_IMAGE", "COMPUTER_IMAGE_DIGEST")):
            pin[key] = image_digest(pin.get(img, ""), pin["TAG"])
        print(render(pin, "--allow-unpinned" in sys.argv[1:]), end="")
    except ValueError as exc:
        print(exc, file=sys.stderr)
        sys.exit(2)
