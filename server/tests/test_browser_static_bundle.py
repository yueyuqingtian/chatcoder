"""Static packaging and formatter tests: never open a page, browser or host session."""
from hashlib import sha256

from app.orchestration.browser import driver, kit


def test_kit_assembly_matches_original_version_seven():
    # The two-part source is still the exact text consumed by the old host.
    # A deliberate source change must update KIT_VERSION and this fixture together.
    assert kit.KIT_VERSION == 7
    body = kit.KIT_SOURCE.encode("utf8")
    assert len(body) == 68220
    assert sha256(body).hexdigest() == "4ac82e93204427c6b55b875cb8bd849b83b36939ae4b1797341ce61ae97275b6"
    assert "%VERSION%" not in kit.KIT_SOURCE


def test_existing_driver_entry_points_and_public_records():
    assert all(callable(getattr(driver, key)) for key in (
        "current_url", "normalize_url", "is_local_url", "run_batch", "execute",
        "_page_line", "_clip", "_events_lines", "_download_line", "_size_text",
    ))
    record = driver.Outcome(True, "display only")
    assert record.ok is True
    assert driver._target_notes({}) == []
    assert driver._clip("two words", 50) == "two words"
