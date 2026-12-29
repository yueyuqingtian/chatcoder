"""Turn 级回滚统一入口。稳定导出原有调用点；重试、文本读取和编码探针保留在此。"""
from __future__ import annotations

import codecs
import time as _time
from pathlib import Path

from .rollback_files import (
    FILE_KIND_BINARY as FILE_KIND_BINARY,
    FILE_KIND_OVERSIZE as FILE_KIND_OVERSIZE,
    FILE_KIND_TEXT as FILE_KIND_TEXT,
    FILE_KIND_UNKNOWN as FILE_KIND_UNKNOWN,
    OP_CREATE as OP_CREATE,
    OP_DELETE as OP_DELETE,
    OP_MODIFY as OP_MODIFY,
    _BINARY_SNIFF_BYTES as _BINARY_SNIFF_BYTES,
    _CHECKPOINT_DIR as _CHECKPOINT_DIR,
    _CKPT_MAX_BYTES as _CKPT_MAX_BYTES,
    _DIFF_TEXT_MAX_BYTES as _DIFF_TEXT_MAX_BYTES,
    _DIGEST_MAX_BYTES as _DIGEST_MAX_BYTES,
    _MAX_DIFF_WINDOW_CHARS as _MAX_DIFF_WINDOW_CHARS,
    _MAX_GIT_TIMEOUT as _MAX_GIT_TIMEOUT,
    _WRITE_TOOLS as _WRITE_TOOLS,
    _delete_file as _delete_file,
    _fs_path as _fs_path,
    _is_safe_rel_path as _is_safe_rel_path,
    _merge3 as _merge3,
    _workspace_path_key as _workspace_path_key,
    _workspace_writes as _workspace_writes,
    _write_file_text as _write_file_text,
    discard_checkpoint as discard_checkpoint,
    file_digest as file_digest,
    logger as logger,
    normalize_workspace_path as normalize_workspace_path,
    path_exists as path_exists,
    rec_existed_before as rec_existed_before,
    rec_exists_after as rec_exists_after,
    round_turn_ids as round_turn_ids,
    write_op as write_op,
    write_path_key as write_path_key,
)
from .rollback_targets import (
    _ARTIFACT_DIR_NAMES as _ARTIFACT_DIR_NAMES,
    _ARTIFACT_DIR_SUFFIXES as _ARTIFACT_DIR_SUFFIXES,
    _ARTIFACT_FILE_NAMES as _ARTIFACT_FILE_NAMES,
    _ARTIFACT_FILE_SUFFIXES as _ARTIFACT_FILE_SUFFIXES,
    _CD_WORDS as _CD_WORDS,
    _CMDLET_PATH_PARAM_RE as _CMDLET_PATH_PARAM_RE,
    _CMDLET_RE as _CMDLET_RE,
    _CMDLET_VALUE_RE as _CMDLET_VALUE_RE,
    _DELETE_WORDS as _DELETE_WORDS,
    _DEPENDENCY_DIR_NAMES as _DEPENDENCY_DIR_NAMES,
    _DIR_EXPAND_MAX_FILES as _DIR_EXPAND_MAX_FILES,
    _DIR_EXPAND_SKIP as _DIR_EXPAND_SKIP,
    _INLINE_DELETE_RES as _INLINE_DELETE_RES,
    _MOVE_WORDS as _MOVE_WORDS,
    _NON_CHANGE_DIR_NAMES as _NON_CHANGE_DIR_NAMES,
    _NULL_TARGETS as _NULL_TARGETS,
    _PATH_TOKEN as _PATH_TOKEN,
    _PS_PATH_PARAMS as _PS_PATH_PARAMS,
    _PS_VALUE_PARAMS as _PS_VALUE_PARAMS,
    _REDIRECT_PATH_RE as _REDIRECT_PATH_RE,
    _REDIRECT_TOKEN_RE as _REDIRECT_TOKEN_RE,
    _SKIP_WALK_DIRS as _SKIP_WALK_DIRS,
    _TOKEN_RE as _TOKEN_RE,
    _WIN_FLAG_WORDS as _WIN_FLAG_WORDS,
    _cd_dirs as _cd_dirs,
    _cmdlet_targets as _cmdlet_targets,
    _command_head as _command_head,
    _delete_and_move_targets as _delete_and_move_targets,
    _inline_delete_targets as _inline_delete_targets,
    _inline_targets as _inline_targets,
    _mask_quoted as _mask_quoted,
    _positional_args as _positional_args,
    _posix_targets as _posix_targets,
    _redirect_targets as _redirect_targets,
    _split_commas as _split_commas,
    _split_statements as _split_statements,
    _static_path as _static_path,
    _tokenize as _tokenize,
    _unquote_token as _unquote_token,
    expand_directory_targets as expand_directory_targets,
    extract_shell_delete_paths as extract_shell_delete_paths,
    extract_shell_move_dests as extract_shell_move_dests,
    extract_shell_write_paths as extract_shell_write_paths,
    resolve_command_write_paths as resolve_command_write_paths,
    resolve_write_paths as resolve_write_paths,
)
from .rollback_checkpoints import (
    _checkpoint_dest_path as _checkpoint_dest_path,
    _checkpoint_for_path as _checkpoint_for_path,
    _get_git_head as _get_git_head,
    _restore_checkpoints_for_turn as _restore_checkpoints_for_turn,
    _run_git as _run_git,
    _snapshot_for_turn as _snapshot_for_turn,
    _snapshots_from as _snapshots_from,
    _workspace_for_session as _workspace_for_session,
    checkpoint_file as checkpoint_file,
    count_rollback_affected as count_rollback_affected,
    create_turn_snapshot as create_turn_snapshot,
    list_snapshots as list_snapshots,
    record_checkpoint as record_checkpoint,
    record_checkpoint_for_turn as record_checkpoint_for_turn,
    resolve_turn_workspace as resolve_turn_workspace,
    restore_checkpoint as restore_checkpoint,
    write_checkpoint_bytes as write_checkpoint_bytes,
)
from .rollback_scan import (
    _BUILD_COMMAND_RE as _BUILD_COMMAND_RE,
    _CHANGES_MAX_ITEMS as _CHANGES_MAX_ITEMS,
    _PRE_BYTES_MAX_FILES as _PRE_BYTES_MAX_FILES,
    _PRE_BYTES_MAX_SINGLE as _PRE_BYTES_MAX_SINGLE,
    _PRE_BYTES_MAX_TOTAL as _PRE_BYTES_MAX_TOTAL,
    _SCAN_MAX_FILES as _SCAN_MAX_FILES,
    _SCAN_SKIP_DIRS as _SCAN_SKIP_DIRS,
    _SCAN_SKIP_SUFFIXES as _SCAN_SKIP_SUFFIXES,
    _SCRIPT_LITERAL_RE as _SCRIPT_LITERAL_RE,
    _SCRIPT_READ_MAX_BYTES as _SCRIPT_READ_MAX_BYTES,
    _SCRIPT_SUFFIXES as _SCRIPT_SUFFIXES,
    _is_artifact_dir as _is_artifact_dir,
    _is_skipped_scan_file as _is_skipped_scan_file,
    bytes_digest as bytes_digest,
    capture_git_dirty_set as capture_git_dirty_set,
    capture_pre_bytes as capture_pre_bytes,
    diff_workspace_scans as diff_workspace_scans,
    extract_script_candidate_paths as extract_script_candidate_paths,
    is_artifact_path as is_artifact_path,
    is_build_command as is_build_command,
    recover_git_index_bytes as recover_git_index_bytes,
    scan_workspace_stat as scan_workspace_stat,
)
from .rollback_diff import (
    _BORN_SLACK_S as _BORN_SLACK_S,
    _JUNK_THRESHOLD_LINES as _JUNK_THRESHOLD_LINES,
    _MAX_DIFF_CHANGE_LINES as _MAX_DIFF_CHANGE_LINES,
    _MAX_DIFF_LINES_RENDER as _MAX_DIFF_LINES_RENDER,
    _cap_window_text as _cap_window_text,
    _diff_lines as _diff_lines,
    _diff_stats as _diff_stats,
    _head_tail_excerpt as _head_tail_excerpt,
    _matcher as _matcher,
    _truncate_lines as _truncate_lines,
    _truncate_window as _truncate_window,
    build_diff_window as build_diff_window,
    diff_stats as diff_stats,
    file_born_after as file_born_after,
    file_mtime_after as file_mtime_after,
    has_turn_write as has_turn_write,
    read_diff_text as read_diff_text,
    turn_started_epoch as turn_started_epoch,
    unrecorded_birth_paths as unrecorded_birth_paths,
)
from .rollback_review import (
    _NetState as _NetState,
    _action_of as _action_of,
    _binary_diff_payload as _binary_diff_payload,
    _build_diff_payload as _build_diff_payload,
    _net_state as _net_state,
    _single_write_diff as _single_write_diff,
    get_file_diff as get_file_diff,
    list_turn_changes as list_turn_changes,
    reviewed_paths as reviewed_paths,
    session_product_paths as session_product_paths,
    upsert_file_reviews as upsert_file_reviews,
    visible_change_turns as visible_change_turns,
)
from .rollback_writes import (
    _inspect_bytes_kind as _inspect_bytes_kind,
    latest_turn_write_states as latest_turn_write_states,
    list_turn_writes as list_turn_writes,
    reconcile_turn_writes as reconcile_turn_writes,
    record_detected_file_changes as record_detected_file_changes,
    record_turn_write as record_turn_write,
)
from .rollback_plan import (
    RollbackPlan as RollbackPlan,
    _BIN_STATE as _BIN_STATE,
    _FinalOp as _FinalOp,
    _REASON_CHAIN as _REASON_CHAIN,
    _REASON_DELETED as _REASON_DELETED,
    _REASON_MODIFIED as _REASON_MODIFIED,
    _REASON_NO_BACKUP as _REASON_NO_BACKUP,
    _REASON_RECREATED as _REASON_RECREATED,
    _REASON_UNVERIFIED as _REASON_UNVERIFIED,
    _Step as _Step,
    _apply_plan_sync as _apply_plan_sync,
    _chain_gap_reason as _chain_gap_reason,
    _conflict_list as _conflict_list,
    _plan_path_grouped as _plan_path_grouped,
    _plan_path_legacy as _plan_path_legacy,
    _read_disk_text as _read_disk_text,
    _rollback_turn_files_precise as _rollback_turn_files_precise,
    _state_mismatch_reason as _state_mismatch_reason,
    build_plan as build_plan,
    plan_preview_rows as plan_preview_rows,
)
from .rollback_actions import (
    _conflict_result as _conflict_result,
    _plan_for_turn as _plan_for_turn,
    build_turn_preview as build_turn_preview,
    revert_lock as revert_lock,
    revert_turn_files as revert_turn_files,
    rollback_turn as rollback_turn,
)


# plan-1085: 读取瞬时失败的重试参数（吸收 Windows 杀软/EDR 对刚写盘文件的瞬时锁）
_BINARY_SNIFF_RETRIES = 3
_BINARY_SNIFF_RETRY_SEC = 0.08


# 常见文本扩展名：中文项目里 GBK/GB18030 编码的 md、txt、源码文件很常见，
# UTF-8 解码失败不代表二进制——按扩展名兜底，保证这类文件仍能显示 diff。
_TEXT_SUFFIXES = {
    ".md", ".markdown", ".txt", ".log", ".csv", ".tsv", ".json", ".jsonc",
    ".py", ".pyi", ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte",
    ".css", ".scss", ".less", ".html", ".htm", ".xml", ".svg", ".yml", ".yaml",
    ".toml", ".ini", ".cfg", ".conf", ".env", ".sql", ".java", ".kt", ".go",
    ".rs", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rb", ".php", ".sh",
    ".ps1", ".bat", ".cmd", ".gradle", ".properties",
}


def _sample_is_text(sample: bytes, rel: str = "") -> bool:
    """采样字节是否为文本。

    不能用 sample.decode("utf-8") 直接判定：采样点可能刚好落在多字节字符中间
    （中文 UTF-8 每个字 3 字节，8192 字节处极易被截断），那会把正常中文文档误判为
    二进制，进而丢弃前后内容——表现为工具卡无 +N -M、展开提示「二进制/大文件」。
    增量解码器 final=False 会保留不完整尾字节，正好避开采样边界。

    UTF-8 解码失败时按文本扩展名兜底（GBK/GB18030 文档），否则才判二进制。
    """
    if b"\x00" in sample:
        return False
    try:
        codecs.getincrementaldecoder("utf-8")().decode(sample, final=False)
    except UnicodeDecodeError:
        return Path(rel).suffix.lower() in _TEXT_SUFFIXES
    return True


def inspect_write_target(workspace: str, rel: str, max_bytes: int = 0) -> tuple[str, int]:
    """判定写盘目标类型，返回 (kind, size)。

    - text：可解码文本且未超限 → 前后内容可完整落库并生成精确 diff
    - oversize：文本但超过 max_bytes → 回滚仍走 checkpoint，但可为展示生成窗口 diff
    - binary：含 NUL 或非 UTF-8 → 只做 checkpoint，不展示文本 diff
    - unknown：读取失败（杀软/EDR 瞬时锁）→ 交由调用方用内存/工具返回内容兜底

    plan-20261019-diff: 旧实现把「超限」直接归入 binary，导致大 md 文档连 +N -M
    都不显示、展开只剩「二进制/大文件」提示。
    """
    p = _fs_path(workspace, rel)
    try:
        if not p.exists() or not p.is_file():
            return FILE_KIND_TEXT, 0
        size = p.stat().st_size
    except OSError as e:
        logger.warning("[rollback] 文件 stat 失败(判未知) %s: %s", rel, e)
        return FILE_KIND_UNKNOWN, 0
    last_err: OSError | None = None
    for attempt in range(_BINARY_SNIFF_RETRIES):
        try:
            with open(p, "rb") as f:
                sample = f.read(_BINARY_SNIFF_BYTES)
            if not _sample_is_text(sample, rel):
                return FILE_KIND_BINARY, size
            if max_bytes > 0 and size > max_bytes:
                return FILE_KIND_OVERSIZE, size
            return FILE_KIND_TEXT, size
        except OSError as e:
            last_err = e
            if attempt + 1 < _BINARY_SNIFF_RETRIES:
                _time.sleep(_BINARY_SNIFF_RETRY_SEC)
    logger.warning(
        "[rollback] 文件读取失败(判未知而非二进制) %s: %s", rel, last_err,
    )
    return FILE_KIND_UNKNOWN, size


def _is_binary_path(workspace: str, rel: str, max_bytes: int = 0) -> bool | None:
    """写盘文件是否不可按文本记录：二进制或超限返回 True，文本 False，读失败 None。

    保留旧签名供回滚/兼容调用；需要区分「超限文本」时用 inspect_write_target。
    """
    kind, _size = inspect_write_target(workspace, rel, max_bytes)
    if kind == FILE_KIND_UNKNOWN:
        return None
    return kind != FILE_KIND_TEXT

def _read_file_text(workspace: str, rel: str, max_bytes: int = 0) -> str | None:
    """读取文本文件内容。

    max_bytes>0 且文件超过该大小时返回 None（调用方视为超限走 checkpoint 兜底）。
    plan-1085: 读取 OSError（杀软/EDR 瞬时锁）短重试退避后再放弃，
    减少瞬时读取失败导致的 diff/统计丢失。
    """
    try:
        p = _fs_path(workspace, rel)
        if p.exists() and p.is_file():
            if max_bytes > 0 and p.stat().st_size > max_bytes:
                return None
        else:
            return None
    except OSError:
        return None
    for attempt in range(_BINARY_SNIFF_RETRIES):
        try:
            return p.read_text(encoding="utf-8", errors="replace")
        except OSError:
            if attempt + 1 < _BINARY_SNIFF_RETRIES:
                _time.sleep(_BINARY_SNIFF_RETRY_SEC)
    return None

def _text_codec():
    """延迟导入编解码工具：tools 包的 __init__ 会引入执行器，顶层导入有循环依赖风险。"""
    from app.orchestration.tools import text_edit
    return text_edit
