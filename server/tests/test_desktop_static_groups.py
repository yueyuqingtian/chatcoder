"""Import-only checks. Never instantiate a host, read windows or dispatch a tool."""

import json
from hashlib import sha256

from app.orchestration.tools import desktop


def catalog_fingerprint():
    records = []
    for cls in desktop.ALL_DESKTOP_TOOLS:
        # Read class dictionaries without calling properties, tools or the host.
        fields = {
            name: value
            for name, value in vars(cls).items()
            if not name.startswith("_")
            and type(value) in (str, int, bool, float, dict, list, tuple)
        }
        records.append((cls.__name__, fields))
    text = json.dumps(records, ensure_ascii=False, separators=(",", ":"))
    return sha256(text.encode("utf8")).hexdigest()


def test_desktop_catalog_contract():
    assert len(desktop.ALL_DESKTOP_TOOLS) == 11
    for item in desktop.ALL_DESKTOP_TOOLS:
        assert getattr(desktop, item.__name__) is item
    assert (
        catalog_fingerprint() == "47517c3a62cd02702e0891d998d23be02414230e476727b085ae7ea40983a651"
    )


def test_original_namespace_retains_imports():
    for key in (
        "_call",
        "_foreground_window",
        "_resolve_window",
        "_try_cdp",
        "_uia_sparse",
        "_resolve_ref",
        "_element_center",
        "_shot_notes",
        "_click_feedback",
        "_first_step_of",
        "desktop_overlay",
        "asyncio",
    ):
        assert key in dir(desktop)
        assert getattr(desktop, key) is not None


def test_split_modules_have_the_original_order_and_hooks():
    from app.orchestration.tools import (
        desktop_frames,
        desktop_input,
        desktop_sequences,
        desktop_views,
    )

    assert desktop.ALL_DESKTOP_TOOLS is desktop_sequences.ALL_DESKTOP_TOOLS
    for part in (desktop_frames, desktop_input, desktop_sequences, desktop_views):
        assert part._bridge is desktop
    assert desktop._uia_sparse is desktop_frames._uia_sparse
    assert desktop.DesktopWindowsTool is desktop_views.DesktopWindowsTool
    assert desktop.DesktopKeysTool is desktop_input.DesktopKeysTool
    assert desktop.DesktopAppsTool is desktop_sequences.DesktopAppsTool
