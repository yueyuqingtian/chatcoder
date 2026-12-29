"""Run the worktree transaction checks only in disposable, newly created Git repositories.

Windows, Git, a local Rust toolchain and pre-fetched locked crates are required.
No database, project worktree, credential helper, active hook or remote is used.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

SOURCE = Path(__file__).resolve().parent
SERVER = SOURCE.parent / "server-rs"


def segment(text: str, left: str, right: str) -> str:
    """Fail closed on changes to the shape of the shared adapter."""
    if text.count(left) != 1 or text.count(right) != 1:
        raise RuntimeError(f"Review changed Rust adapter boundaries ({left})")
    begin = text.index(left)
    finish = text.index(right, begin)
    return text[begin:finish]


def line(text: str, needle: str) -> str:
    result = [s for s in text.splitlines() if s.startswith(needle)]
    if len(result) != 1:
        raise RuntimeError(f"Review changed Rust constant ({needle})")
    return result[0]


def generate(profile: Path) -> None:
    tests = profile / "tests"
    modules = tests / "addon_merge"
    modules.mkdir(parents=True)
    for item in ("Cargo.toml", "Cargo.lock"):
        shutil.copyfile(SERVER / item, profile / item)
    for unit in ("publish", "fs", "git"):
        item = "addon_merge_" + unit + ".rs"
        shutil.copyfile(SERVER / "src" / item, modules / item)

    code = (SERVER / "src/git.rs").read_text(encoding="utf8")
    adapter = "\n".join((
        line(code, "const CAP:"),
        line(code, "static STARTS:"),
        segment(code, "fn git_program()", "pub(crate) async fn run("),
        segment(code, "pub(crate) async fn worktree_indexed(", "\nasync fn capture("),
        segment(code, "async fn capture_mode(", "\nfn num("),
    ))
    for contract in ("capture_mode(root, args, input, max, true, index)", "cmd.env_clear()",
                     "GIT_INDEX_FILE", "GIT_CONFIG_NOSYSTEM", "GIT_ALLOW_PROTOCOL",
                     "protocol.allow=never", "core.hooksPath=/dev/null", "kill_on_drop(true)"):
        if contract not in adapter:
            raise RuntimeError("Review isolated Git adapter before replay")
    # The test-only wrapper intercepts selected phases; every Git call, including
    # fixture creation, still goes through the actual production isolated driver.
    adapter = adapter.replace("pub(crate) async fn worktree_indexed(", "async fn raw(", 1)
    fault = segment((SERVER / "src/store.rs").read_text(encoding="utf8"),
                    "pub type Result<T = V>", "impl IntoResponse for Fault")
    harness = (SOURCE / "backend-qa/addon_merge_checks.rs").read_text(encoding="utf8")
    for marker, content in (("// INSERT_STORE_TYPES", fault), ("// INSERT_ISOLATED_ADAPTER", adapter)):
        if harness.count(marker) != 1:
            raise RuntimeError("Review temporary harness placeholders")
        harness = harness.replace(marker, content)
    (tests / "addon_merge_checks.rs").write_text(harness, encoding="utf8")


def main() -> None:
    if not __debug__ or os.name != "nt":
        raise SystemExit("Use Windows and leave assertions enabled")
    parser = argparse.ArgumentParser()
    parser.add_argument("--lint", action="store_true", help="strict clippy before the transaction checks")
    parser.add_argument("--reuse-test-target", action="store_true",
                        help="use an existing, dedicated temporary target-addon or target-merge-qa build cache")
    args = parser.parse_args()
    base = Path(tempfile.gettempdir()).resolve(strict=True)
    cargo = shutil.which("cargo")
    if not cargo or not shutil.which("git"):
        raise SystemExit("Git and local Cargo are required")
    with tempfile.TemporaryDirectory(prefix="chatcoder-synth-merge-", dir=base) as folder:
        scratch = Path(folder).resolve(strict=True)
        assert scratch.parent == base and scratch.name.startswith("chatcoder-synth-merge-")
        profile, home = scratch / "profile", scratch / "home"
        home.mkdir()
        generate(profile)
        target = scratch / "build"
        if args.reuse_test_target:
            candidate = Path(os.environ["CARGO_TARGET_DIR"])
            if not candidate.is_absolute() or not candidate.is_dir():
                raise SystemExit("CARGO_TARGET_DIR must be an existing absolute test cache under TEMP")
            target = candidate.resolve(strict=True)
            if not target.is_relative_to(base) or target.name not in ("target-addon", "target-merge-qa"):
                raise SystemExit("Refusing shared or non-temporary build path")

        keep = {"PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "NUMBER_OF_PROCESSORS",
                "PROGRAMFILES", "PROGRAMFILES(X86)", "PROCESSOR_ARCHITECTURE", "LANG", "RUSTUP_TOOLCHAIN",
                "LIB", "LIBPATH", "INCLUDE", "VSINSTALLDIR", "VCTOOLSINSTALLDIR", "WINDOWSSDKDIR"}
        env = {k: v for k, v in os.environ.items() if k.upper() in keep}
        env.update(CHATCODER_SYNTHETIC_MERGE=str(scratch), HOME=str(home), USERPROFILE=str(home),
                   APPDATA=str(home), LOCALAPPDATA=str(home), TEMP=str(scratch), TMP=str(scratch), TMPDIR=str(scratch),
                   RUSTUP_HOME=os.environ.get("RUSTUP_HOME", str(Path.home() / ".rustup")),
                   CARGO_HOME=os.environ.get("CARGO_HOME", str(Path.home() / ".cargo")),
                   CARGO_TARGET_DIR=str(target), CARGO_NET_OFFLINE="true", GIT_TERMINAL_PROMPT="0",
                   GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_ALLOW_PROTOCOL="")

        def run(task: str, flags: list[str]) -> None:
            cmd = [cargo, task, "--locked", "--offline", "-j1", "--test", "addon_merge_checks", "--", *flags]
            subprocess.run(cmd, cwd=profile, env=env, check=True, stdin=subprocess.DEVNULL,
                           timeout=1800, creationflags=subprocess.CREATE_NO_WINDOW)

        if args.lint:
            run("clippy", ["-D", "warnings"])
        run("test", ["--test-threads=1"])


if __name__ == "__main__":
    main()