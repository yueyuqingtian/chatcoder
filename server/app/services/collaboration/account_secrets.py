"""Seal Antigravity OAuth material with a machine-local key separate from the DB."""
from __future__ import annotations

import os
import threading
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

_KEY_LOCK = threading.Lock()
_KEY_NAME = ".antigravity-aes256.key"


def _cipher(directory: Path, *, create: bool) -> AESGCM:
    key_file = directory / _KEY_NAME
    with _KEY_LOCK:
        if create and not key_file.exists():
            fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as handle:
                handle.write(AESGCM.generate_key(bit_length=256))
        return AESGCM(key_file.read_bytes())


def _scope(account_id: int, account_uid: str) -> bytes:
    return f"chatcoder:collaboration:antigravity:v1:{account_id}:{account_uid}".encode("utf-8")


def seal(directory: Path, account_id: int, account_uid: str, content: bytes, *, create_key: bool = True) -> bytes:
    nonce = os.urandom(12)
    return b"\x01" + nonce + _cipher(directory, create=create_key).encrypt(nonce, content, _scope(account_id, account_uid))


def unseal(directory: Path, account_id: int, account_uid: str, content: bytes) -> bytes:
    if len(content) < 30 or content[0] != 1:
        raise ValueError("Unsupported account secret format")
    return _cipher(directory, create=False).decrypt(content[1:13], content[13:], _scope(account_id, account_uid))
