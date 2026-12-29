"""验证本机既有 NSIS 与新 QA 候选的安装身份，仅做解码、哈希和压缩包读取。"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import struct
import subprocess
import tempfile
import uuid
import zlib

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent
PAYLOAD = runpy.run_path(str(TOOLS / "bench-nsis-payload.py"))
DIGEST = PAYLOAD["DIGEST"]
NAMESPACE = uuid.UUID("50e065bc-3134-11e6-9bab-38c9862bdaf3")
APP_ID = "com.chatcoder.desktop"
GUID = str(uuid.uuid5(NAMESPACE, APP_ID))
EXE = "chatcoder.exe"


def identity(setup):
    # 当前本机 NSIS 3.0.4.1，非 solid，首块为长度受限的 raw deflate；其他格式直接拒绝。
    with setup.open("rb") as data:
        start = data.read(2**21)
    signature = b"\xef\xbe\xad\xdeNullsoftInst"
    assert start[:2] == b"MZ" and start.count(signature) == 1
    offset = start.index(signature) + len(signature)
    length, span, word = struct.unpack_from("<III", start, offset)
    assert 0 < length <= 2**20 and span <= setup.stat().st_size
    assert word & 0x80000000
    size = word & 0x7fffffff
    assert 0 < size <= 2**20
    dec = zlib.decompressobj(-15)
    header = dec.decompress(start[offset + 12:offset + 12 + size], length + 1)
    assert dec.eof and not dec.unused_data and len(header) == length
    lower = header.lower()
    for value in (APP_ID, GUID, EXE, "CurrentUser", "AllUsers",
                  "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\" + GUID):
        assert value.lower().encode("utf-16le") in lower, value
    return {"setupSha256": DIGEST(setup), "appId": APP_ID, "guid": GUID, "exe": EXE,
            "uninstallKeyMatches": True, "currentAndAllUserModes": True}


def compare_metadata(current, env):
    expected = current["build"]
    builder = ROOT / "node_modules/app-builder-lib/out/targets/nsis/NsisTarget.js"
    source = builder.read_text(encoding="utf8")
    assert str(NAMESPACE) in source and "UUID.v5(appInfo.id, ELECTRON_BUILDER_NS_UUID)" in source
    assert "defines.INSTALL_MODE_PER_ALL_USERS_DEFAULT" in source
    assert current["name"] == expected["productName"] == "chatcoder"
    assert expected["appId"] == APP_ID and expected["nsis"].get("guid", GUID) == GUID
    assert not any(expected["nsis"].get(name) for name in
                   ["perMachine", "oneClick", "selectPerMachineByDefault", "deleteAppDataOnUninstall"])
    for ref in ("d29333b", "e24114a6"):
        older = json.loads(subprocess.check_output(
            ["git", "--no-optional-locks", "show", ref + ":package.json"], env=env, cwd=ROOT, timeout=25))
        assert older["name"] == current["name"]
        for field in ("appId", "productName", "executableName"):
            assert older["build"].get(field) == expected.get(field), field
        for field in ("oneClick", "perMachine", "selectPerMachineByDefault", "allowElevation",
                      "allowToChangeInstallationDirectory", "deleteAppDataOnUninstall", "guid"):
            assert older["build"]["nsis"].get(field) == expected["nsis"].get(field), field
    return {"oneClick": False, "perMachine": False, "selectPerMachineByDefault": False,
            "deleteAppDataOnUninstall": False, "scope": "assisted; current user by default for clean setups"}


def compare_existing(folder, seven, opts):
    old = ROOT / "test2"
    setup = old / "chatcoder-Setup-0.10.7.exe"
    metadata = (old / "latest.yml").read_text(encoding="utf8")
    expected = re.findall(r"^\s*sha512:\s*([A-Za-z0-9+/=]+)\s*$", metadata, re.MULTILINE)
    assert expected and len(set(expected)) == 1
    with setup.open("rb") as incoming:
        assert base64.b64encode(hashlib.file_digest(incoming, "sha512").digest()).decode() == expected[0]
    archive = folder / "prior.7z"
    PAYLOAD["extract_payload"](setup, archive)
    result = identity(setup)
    result["updateSha512Matches"] = True
    for i, rel in enumerate((EXE, "resources/app.asar")):
        # 读取指定成员到自有临时数据文件，绝不启动、加载或恢复归档文件路径。
        data = folder / f"part-{i}.dat"
        with data.open("xb") as output:
            subprocess.run([seven, "e", "-so", "-bd", "-spd", archive, rel.replace("/", "\\")],
                           stdout=output, timeout=150, check=True, **opts)
        assert data.stat().st_size > 1024 and DIGEST(data) == DIGEST(old / "win-unpacked" / rel)
    result["exeAndAsarMatch"] = True
    return result


def run():
    if os.name != "nt" or not __debug__:
        raise RuntimeError("requires Windows with assertions enabled")
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--tag", help="omit to check the existing local baseline only")
    args = parser.parse_args()
    node = args.node.resolve(strict=True)
    assert node.name.lower() == "node.exe"
    project = json.loads((ROOT / "package.json").read_text(encoding="utf8"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-identity-") as tmp:
        folder = Path(tmp).resolve()
        env, seven, _ = PAYLOAD["isolated_env"](folder)
        opts = dict(cwd=folder, env=env, stdin=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
        result = {"settings": compare_metadata(project, env),
                  "priorLocal": compare_existing(folder, seven, opts)}
        directories = [ROOT / "release/message-send-0.10.6/win-unpacked", ROOT / "test2/win-unpacked"]
        if args.tag:
            assert re.fullmatch(r"[a-zA-Z0-9-]{1,36}", args.tag)
            work = folder.parent / "chatcoder_rust_1216" / ("nsis-qa-" + args.tag)
            assert work.resolve(strict=True) == work
            stamp = json.loads((work / "payload-report.json").read_text(encoding="utf8"))
            assert not stamp["signed"] and not stamp["launchedInstaller"] and not stamp["published"]
            setup = work / "output" / ("ChatCoder-QA-Setup-" + project["version"] + ".exe")
            result["qa"] = qa = identity(setup)
            actual = json.loads((work / "nsis-effective.json").read_text(encoding="utf8"))
            assert actual["appId"] == APP_ID and actual["guid"] == actual["uninstallKey"] == GUID
            assert actual["filename"] == actual["installDir"] == "chatcoder"
            assert actual["chooseDirectory"] and actual["allowElevation"]
            assert not actual["oneClick"] and not actual["perMachine"] and not actual["selectPerMachineByDefault"]
            result["effective"] = actual
            assert qa["setupSha256"] == stamp["installer"]
            assert DIGEST(work / "embedded.7z") == stamp["payload"]
            assert (work / "extracted/chatcoder.exe").is_file()
            directories.append(work / "extracted")
        report = subprocess.check_output(
            [node, TOOLS / "backend-qa/asar-identity.cjs", ROOT, *directories], timeout=40, **opts)
        result["asar"] = json.loads(report)
        assert result["asar"]["guid"] == GUID
        print("IDENTITY_JSON=" + json.dumps(result))


if __name__ == "__main__":
    run()
