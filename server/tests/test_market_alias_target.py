"""Market aliases must be resolved from live rows, never from cached mutation targets."""
import json

import pytest

from app.services import market_installed, market_service


def add(index, name, alias):
    row = {"name": name, "enabled": True, "localId": 4}
    index.bind(name, row)
    index.bind(alias, row)
    return row


def test_same_row_twice_is_not_ambiguous_and_disappears_when_removed(tmp_path, monkeypatch):
    monkeypatch.setattr(market_service, "_MARKET_CACHE_DIR", tmp_path)
    index = market_installed._InstalledIndex()
    add(index, "alias", "alias")
    item = market_service._normalize_remote_item(
        "skill", {"skill_name": "translation", "skill_id": "alias"}, index,
    )
    assert item["enabled"] and item["localName"] == "alias" and item["localId"] == 4
    assert "localConflict" not in item
    path = tmp_path / "static-market.json"
    market_service._write_market_cache(path, {"items": [item]})
    saved = json.loads(path.read_text(encoding="utf8"))["items"][0]
    assert not {"localName", "localId", "localConflict", "enabled", "installed"} & saved.keys()
    saved.update(localName="wrong", localId=999, localConflict=True)
    now = market_service._refresh_cached_install_state({"items": [saved]}, {})
    fresh = now["items"][0]
    assert not fresh["installed"] and not fresh["enabled"]
    assert fresh["localId"] is None and "localConflict" not in fresh and "localName" not in fresh


@pytest.mark.parametrize("collision", ["same-alias", "name-vs-id", "same-name"])
def test_market_matching_refuses_to_choose_between_two_local_installations(collision):
    index = market_installed._InstalledIndex()
    add(index, "first", "alpha")
    if collision == "same-alias":
        add(index, "second", "alpha")
        name, ident = "translation", "alpha"
    elif collision == "name-vs-id":
        add(index, "second", "beta")
        name, ident = "first", "beta"
    else:
        add(index, "first", "beta")
        name, ident = "first", "new"
    page = market_service._normalize_remote_item(
        "plugin", {"plugin_name": name, "plugin_id": ident}, index,
    )
    assert page["installed"] is True and page["localConflict"] is True
    assert page["localName"] is None and page["localId"] is None and not page["enabled"]
