/*
 * Standalone, synthetic-only Win32 source-share/turnover proof, no SQLite
 * connection or real source path. Opt in with --synthetic-fullshare-proof.
 * The executable must live on fixed D: NTFS in an independently created
 * ".pack-chatcoder-dec22-sqlite-mic-fullshare-*" directory. The only fixture
 * roots and names are derived locally from this location and a private nonce.
 * The signed MIC source is a pinned build input; its former CLI is not a mode.
 *
 * A successful Medium DELETE/FILE_WRITE_DATA open while every Low GENERIC_READ
 * handle is still live proves actual kernel sharing on these fixture handles.
 * This does not prove SQLite WAL locks, an audit of all writes, or a backup.
 */
#define wmain cc_not_a_fullshare_mode_signed_mic_entry
#include "sqlite-readonly-backup-mic.c"
#undef wmain

#define FSP_MAGIC 0x46535031UL
enum { FSP_SWAP, FSP_ABSENT, FSP_PENDING, FSP_REPARSE, FSP_COUNT };
enum { FSP_BEGIN = 1, FSP_PINNED, FSP_CHECK, FSP_RESULT, FSP_ERROR };
enum {
    FSP_BAD = 0, FSP_ALLOWED, FSP_WRONG_ID, FSP_MISSING,
    FSP_DELETE_PENDING, FSP_REPARSE_OBJECT, FSP_OS_ERROR
};
typedef struct {
    DWORD magic, phase, pid, link_error, reads, probe_stage;
    wchar_t nonce[NONCE_CHARS + 1];
    FILE_ID_INFO root, object[FSP_COUNT];
    DWORD result[FSP_COUNT], error[FSP_COUNT];
} FspFrame;
typedef struct {
    wchar_t member[FSP_COUNT][N], moved[FSP_COUNT][N], decoy[N];
} FspPaths;

static BOOL fs_location(void) {
    const wchar_t prefix[] = L".pack-chatcoder-dec22-sqlite-mic-fullshare-";
    const wchar_t *leaf;
    if (!tag_dirs() || (base[0] != L'D' && base[0] != L'd') ||
        !(leaf = wcsrchr(base, L'\\'))) return FALSE;
    ++leaf;
    return wcsncmp(leaf, prefix, _countof(prefix) - 1) == 0 && leaf[_countof(prefix) - 1] != 0;
}
static BOOL fs_paths(const wchar_t *nonce, FspPaths *f) {
    const wchar_t *const slots[] = { L"swap", L"absent", L"pending", L"reparse" };
    unsigned i;
    if (!paths(nonce)) return FALSE; /* Uses the signed fixed-name nonce parser. */
    for (i = 0; i < FSP_COUNT; ++i)
        if (swprintf_s(f->member[i], N, L"%ls\\probe-%ls.bin", source, slots[i]) < 0 ||
            swprintf_s(f->moved[i], N, L"%ls\\retired-%ls.bin", source, slots[i]) < 0)
            return FALSE;
    return append(f->decoy, source, L"\\reparse-decoy.bin");
}
static BOOL send_full(HANDLE h, const FspFrame *f) {
    return pipe_write(h, f, (DWORD)sizeof(*f));
}
static BOOL recv_full(HANDLE h, FspFrame *f, DWORD phase, DWORD sender, const wchar_t *nonce) {
    return pipe_read(h, f, (DWORD)sizeof(*f)) && f->magic == FSP_MAGIC && f->phase == phase &&
        f->pid && (!sender || f->pid == sender) &&
        (!nonce || !memcmp(f->nonce, nonce, sizeof(f->nonce)));
}
static BOOL actual_id(HANDLE h, const FILE_ID_INFO *expected) {
    FILE_ID_INFO got;
    return h != INVALID_HANDLE_VALUE &&
        GetFileInformationByHandleEx(h, FileIdInfo, &got, sizeof(got)) && same_id(&got, expected);
}
static BOOL known_identity(HANDLE h, PSID user, const FILE_ID_INFO *expected) {
    FILE_ID_INFO got;
    return verify_label(h, user, FALSE, FALSE, &got) && same_id(&got, expected);
}
static DWORD fs_checked_read(const wchar_t *name, PSID user, const FILE_ID_INFO *expected,
        HANDLE prior, HANDLE *ret, DWORD *err) {
    FILE_ATTRIBUTE_TAG_INFO attrs;
    FILE_STANDARD_INFO standard;
    FILE_ID_INFO id;
    HANDLE h;
    DWORD why = FSP_OS_ERROR;
    *ret = INVALID_HANDLE_VALUE;
    *err = ERROR_SUCCESS;
    /* A live but unlinked old object is not proof that the name is usable. */
    if (prior != INVALID_HANDLE_VALUE) {
        if (!actual_id(prior, expected) ||
            !GetFileInformationByHandleEx(prior, FileStandardInfo, &standard, sizeof(standard))) {
            *err = GetLastError();
            return FSP_OS_ERROR;
        }
        if (standard.DeletePending) return FSP_DELETE_PENDING;
    }
    h = CreateFileW(name, GENERIC_READ, FILE_SHARE_ALL, NULL,
        OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        *err = GetLastError();
        return *err == ERROR_FILE_NOT_FOUND ? FSP_MISSING : FSP_OS_ERROR;
    }
    if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &attrs, sizeof(attrs))) goto end;
    /* Test this before file type/labels: a symlink has no approved payload
     * even if it points to an identical, Medium-labeled, readable decoy. */
    if (attrs.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
        why = FSP_REPARSE_OBJECT;
        goto end;
    }
    if (!GetFileInformationByHandleEx(h, FileStandardInfo, &standard, sizeof(standard))) goto end;
    if (standard.DeletePending) {
        why = FSP_DELETE_PENDING;
        goto end;
    }
    if (standard.Directory || standard.NumberOfLinks != 1 || (attrs.FileAttributes & FILE_ATTRIBUTE_OFFLINE) ||
        !GetFileInformationByHandleEx(h, FileIdInfo, &id, sizeof(id))) goto end;
    if (!same_id(&id, expected)) {
        why = FSP_WRONG_ID;
        goto end;
    }
    if (!known_identity(h, user, expected)) goto end;
    *ret = h;
    return FSP_ALLOWED;
end:
    if (why == FSP_OS_ERROR) *err = GetLastError();
    CloseHandle(h);
    return why;
}
static BOOL rename_slot(HANDLE h, const wchar_t *fresh, const FILE_ID_INFO *id) {
    FILE_RENAME_INFO *info;
    SIZE_T name_len = wcslen(fresh) * sizeof(wchar_t);
    BOOL ok;
    if (!name_len || name_len >= N * sizeof(wchar_t) || !actual_id(h, id) || !path_missing(fresh))
        return FALSE;
    info = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(*info) + name_len);
    if (!info) return FALSE;
    info->ReplaceIfExists = FALSE;
    info->RootDirectory = NULL;
    info->FileNameLength = (DWORD)name_len;
    memcpy(info->FileName, fresh, name_len);
    ok = SetFileInformationByHandle(h, FileRenameInfo, info, (DWORD)(sizeof(*info) + name_len));
    HeapFree(GetProcessHeap(), 0, info);
    return ok;
}
static BOOL mark_pending(HANDLE h, const FILE_ID_INFO *id) {
    FILE_DISPOSITION_INFO remove = { TRUE }; /* Not POSIX; retain pending state while anchors live. */
    FILE_STANDARD_INFO info;
    return actual_id(h, id) &&
        SetFileInformationByHandle(h, FileDispositionInfo, &remove, sizeof(remove)) &&
        GetFileInformationByHandleEx(h, FileStandardInfo, &info, sizeof(info)) && info.DeletePending;
}
static BOOL limited_link_error(DWORD error) {
    return error == ERROR_PRIVILEGE_NOT_HELD || error == ERROR_ACCESS_DENIED ||
        error == ERROR_NOT_SUPPORTED || error == ERROR_INVALID_PARAMETER;
}
static BOOL is_owned_link(const wchar_t *p) {
    FILE_ATTRIBUTE_TAG_INFO attrs;
    HANDLE h = CreateFileW(p, FILE_READ_ATTRIBUTES, FILE_SHARE_ALL, NULL,
        OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    BOOL ok = h != INVALID_HANDLE_VALUE &&
        GetFileInformationByHandleEx(h, FileAttributeTagInfo, &attrs, sizeof(attrs)) &&
        (attrs.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) && attrs.ReparseTag == IO_REPARSE_TAG_SYMLINK;
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
    return ok;
}
static int fs_worker(void) {
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE), out = GetStdHandle(STD_OUTPUT_HANDLE);
    HANDLE accepted[FSP_COUNT] = { 0 }, root = INVALID_HANDLE_VALUE;
    Ready ready = { 0 };
    FspFrame begin = { 0 }, check = { 0 }, report = { 0 };
    FspPaths f;
    FILE_ID_INFO actual;
    PTOKEN_USER user = NULL;
    BOOL ok = FALSE, have_request = FALSE;
    unsigned i;
    char sample[sizeof(medium_data)];
    if (GetFileType(in) != FILE_TYPE_PIPE || GetFileType(out) != FILE_TYPE_PIPE ||
        !drop_this_worker(&ready.token) || !advance(BOOT, LOW_READY)) return 1;
    ready.tag = TAG;
    ready.pid = GetCurrentProcessId();
    if (!pipe_write(out, &ready, (DWORD)sizeof(ready)) ||
        !recv_full(in, &begin, FSP_BEGIN, 0, NULL) || !advance(LOW_READY, COMMAND_CONSUMED)) return 1;
    have_request = TRUE;
    report = begin;
    report.pid = ready.pid;
    report.phase = FSP_PINNED;
    report.probe_stage = 1;
    if (!fs_location() || !fs_paths(begin.nonce, &f) || !(user = current_user())) goto end;
    root = labeled_existing(source, user->User.Sid, TRUE, FALSE, &actual);
    if (root == INVALID_HANDLE_VALUE || !same_id(&actual, &begin.root)) goto end;
    for (i = 0; i < FSP_COUNT; ++i) {
        report.result[i] = fs_checked_read(f.member[i], user->User.Sid, &begin.object[i],
            INVALID_HANDLE_VALUE, &accepted[i], &report.error[i]);
        if (report.result[i] != FSP_ALLOWED ||
            !pipe_read(accepted[i], sample, (DWORD)sizeof(sample)) ||
            memcmp(sample, medium_data, sizeof(sample))) goto end;
        ++report.reads;
    }
    if (!send_full(out, &report) || !recv_full(in, &check, FSP_CHECK, begin.pid, begin.nonce) ||
        !same_id(&check.root, &begin.root) ||
        (check.link_error && !limited_link_error(check.link_error))) goto end;
    report.link_error = check.link_error;
    report.phase = FSP_RESULT;
    report.probe_stage = 2;
    /* Prior handles remain live, and every name is checked against the
     * original witnessed FileID. No ReadFile or mapping after turnover. */
    for (i = 0; i < FSP_COUNT; ++i) {
        HANDLE next = INVALID_HANDLE_VALUE;
        if (!same_id(&check.object[i], &begin.object[i]) || !actual_id(accepted[i], &begin.object[i]))
            goto end;
        report.result[i] = fs_checked_read(f.member[i], user->User.Sid, &begin.object[i],
            accepted[i], &next, &report.error[i]);
        if (next != INVALID_HANDLE_VALUE) CloseHandle(next);
    }
    ok = report.result[FSP_SWAP] == FSP_WRONG_ID && report.result[FSP_ABSENT] == FSP_MISSING &&
        report.result[FSP_PENDING] == FSP_DELETE_PENDING &&
        report.result[FSP_REPARSE] == (check.link_error ? (DWORD)FSP_MISSING : (DWORD)FSP_REPARSE_OBJECT) &&
        report.reads == FSP_COUNT && advance(COMMAND_CONSUMED, REPORTED);
end:
    if (have_request) {
        if (!ok) report.phase = FSP_ERROR;
        if (!send_full(out, &report)) ok = FALSE;
    }
    for (i = 0; i < FSP_COUNT; ++i)
        if (accepted[i] && accepted[i] != INVALID_HANDLE_VALUE) CloseHandle(accepted[i]);
    if (root != INVALID_HANDLE_VALUE) CloseHandle(root);
    if (user) HeapFree(GetProcessHeap(), 0, user);
    return ok ? 0 : 1;
}
static BOOL fs_confirm_low(const PROCESS_INFORMATION *p, HANDLE worker, HANDLE own,
        const TokenProof *original, const TokenProof *before, HANDLE from_child) {
    Ready ping = { 0 };
    TokenProof now, parent;
    return pipe_read(from_child, &ping, (DWORD)sizeof(ping)) && ping.tag == TAG &&
        ping.pid == p->dwProcessId && token_proof(worker, &now) &&
        now.rid == SECURITY_MANDATORY_LOW_RID && ping.token.rid == now.rid && ping.token.policy == now.policy &&
        same_luid(ping.token.id, now.id) && same_luid(now.id, before->id) &&
        token_proof(own, &parent) && parent.rid == SECURITY_MANDATORY_MEDIUM_RID &&
        same_luid(parent.id, original->id);
}
static int fs_parent(void) {
    HANDLE job = NULL, self = NULL, child_token = NULL, to_child = NULL, from_child = NULL;
    HANDLE root = INVALID_HANDLE_VALUE, replacement = INVALID_HANDLE_VALUE;
    HANDLE anchors[FSP_COUNT] = { 0 }, change[FSP_COUNT] = { 0 };
    PTOKEN_USER user = NULL;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION lim = { 0 };
    PROCESS_INFORMATION child = { 0 };
    FspFrame commands = { 0 }, ready = { 0 }, result = { 0 };
    FspPaths f;
    FILE_ID_INFO now_id;
    TokenProof own, before;
    DWORD code = 1;
    unsigned i, shares = 0;
    BOOL assigned = FALSE, pass = FALSE;
    const char *phase = "local D: NTFS, fresh Medium labels, fixed placeholders";
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &self) || !token_proof(self, &own) ||
        own.rid != SECURITY_MANDATORY_MEDIUM_RID || !fs_location() ||
        !new_nonce(commands.nonce) || !fs_paths(commands.nonce, &f) || !(user = current_user()) ||
        !root_create(source, user->User.Sid, FALSE)) goto end;
    root = labeled_existing(source, user->User.Sid, TRUE, FALSE, &commands.root);
    if (root == INVALID_HANDLE_VALUE ||
        !write_fixture(f.decoy, medium_data, sizeof(medium_data))) goto end;
    for (i = 0; i < FSP_COUNT; ++i) {
        if (!write_fixture(f.member[i], medium_data, sizeof(medium_data))) goto end;
        anchors[i] = labeled_existing(f.member[i], user->User.Sid, FALSE, FALSE, &commands.object[i]);
        if (anchors[i] == INVALID_HANDLE_VALUE) goto end;
    }
    phase = "one suspended Job worker / independently verified Low/NW";
    job = CreateJobObjectW(NULL, NULL);
    lim.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    lim.BasicLimitInformation.ActiveProcessLimit = 1;
    if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &lim, sizeof(lim)) ||
        !spawn_suspended(&child, &to_child, &from_child) || !AssignProcessToJobObject(job, child.hProcess))
        goto end;
    assigned = TRUE;
    if (!OpenProcessToken(child.hProcess, TOKEN_QUERY, &child_token) || !token_proof(child_token, &before) ||
        before.rid != SECURITY_MANDATORY_MEDIUM_RID || same_luid(before.id, own.id) ||
        ResumeThread(child.hThread) != 1 || !fs_confirm_low(&child, child_token, self, &own, &before, from_child) ||
        !advance(BOOT, LOW_READY)) goto end;
    phase = "kernel positive SHARE_DELETE/SHARE_WRITE with all four Low data handles held";
    commands.magic = FSP_MAGIC;
    commands.pid = GetCurrentProcessId();
    commands.phase = FSP_BEGIN;
    if (!send_full(to_child, &commands) ||
        !recv_full(from_child, &ready, FSP_PINNED, child.dwProcessId, commands.nonce) ||
        ready.reads != FSP_COUNT || !same_id(&ready.root, &commands.root)) goto end;
    for (i = 0; i < FSP_COUNT; ++i) {
        if (ready.result[i] != FSP_ALLOWED || !same_id(&ready.object[i], &commands.object[i])) goto end;
        /* FILE_WRITE_DATA checks WRITE sharing but never writes original data.
         * DELETE access tests actual kernel share coexistence on the held handles. */
        change[i] = CreateFileW(f.member[i], READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_WRITE_DATA | DELETE,
            FILE_SHARE_ALL, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        if (!known_identity(change[i], user->User.Sid, &commands.object[i])) goto end;
        ++shares;
    }
    phase = "disposable Medium turnover with the original anchors still open";
    if (!rename_slot(change[FSP_SWAP], f.moved[FSP_SWAP], &commands.object[FSP_SWAP]) ||
        !write_fixture(f.member[FSP_SWAP], medium_data, sizeof(medium_data)) ||
        !rename_slot(change[FSP_ABSENT], f.moved[FSP_ABSENT], &commands.object[FSP_ABSENT]) ||
        !path_missing(f.member[FSP_ABSENT]) ||
        !mark_pending(change[FSP_PENDING], &commands.object[FSP_PENDING]) ||
        !rename_slot(change[FSP_REPARSE], f.moved[FSP_REPARSE], &commands.object[FSP_REPARSE]))
        goto end;
    replacement = labeled_existing(f.member[FSP_SWAP], user->User.Sid, FALSE, FALSE, &now_id);
    if (replacement == INVALID_HANDLE_VALUE || same_id(&now_id, &commands.object[FSP_SWAP])) goto end;
    if (!path_missing(f.member[FSP_REPARSE])) goto end;
    if (!CreateSymbolicLinkW(f.member[FSP_REPARSE], f.decoy, SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE)) {
        commands.link_error = GetLastError();
        if (!limited_link_error(commands.link_error) || !path_missing(f.member[FSP_REPARSE])) goto end;
    } else if (!is_owned_link(f.member[FSP_REPARSE])) goto end;
    phase = "stale identities rejected before any further read/mapping";
    commands.phase = FSP_CHECK;
    if (!advance(LOW_READY, COMMAND_CONSUMED) || !send_full(to_child, &commands) ||
        !recv_full(from_child, &result, FSP_RESULT, child.dwProcessId, commands.nonce) ||
        !same_id(&result.root, &commands.root) || result.reads != FSP_COUNT ||
        result.link_error != commands.link_error ||
        result.result[FSP_SWAP] != FSP_WRONG_ID || result.result[FSP_ABSENT] != FSP_MISSING ||
        result.result[FSP_PENDING] != FSP_DELETE_PENDING ||
        result.result[FSP_REPARSE] != (commands.link_error ? (DWORD)FSP_MISSING : (DWORD)FSP_REPARSE_OBJECT) ||
        !path_missing(f.member[FSP_ABSENT]) || WaitForSingleObject(child.hProcess, 3000) != WAIT_OBJECT_0 ||
        !GetExitCodeProcess(child.hProcess, &code) || code != 0) goto end;
    for (i = 0; i < FSP_COUNT; ++i)
        if (!actual_id(anchors[i], &commands.object[i]) || !same_id(&result.object[i], &commands.object[i]))
            goto end;
    pass = advance(COMMAND_CONSUMED, REPORTED);
end:
    if (to_child) CloseHandle(to_child);
    if (from_child) CloseHandle(from_child);
    if (child.hProcess && !assigned) TerminateProcess(child.hProcess, 125);
    if (job) CloseHandle(job);
    if (child.hThread) CloseHandle(child.hThread);
    if (child.hProcess) CloseHandle(child.hProcess);
    if (child_token) CloseHandle(child_token);
    if (self) CloseHandle(self);
    if (replacement != INVALID_HANDLE_VALUE) CloseHandle(replacement);
    for (i = 0; i < FSP_COUNT; ++i) {
        if (change[i] && change[i] != INVALID_HANDLE_VALUE) CloseHandle(change[i]);
        if (anchors[i] && anchors[i] != INVALID_HANDLE_VALUE) CloseHandle(anchors[i]);
    }
    if (root != INVALID_HANDLE_VALUE) CloseHandle(root);
    if (user) HeapFree(GetProcessHeap(), 0, user);
    if (!pass) {
        fprintf(stderr, "HOLD synthetic fullshare: %s shares=%u worker_phase=%lu results=%lu,%lu,%lu,%lu "
            "os_errors=%lu,%lu,%lu,%lu\n", phase, shares, result.probe_stage, result.result[0], result.result[1],
            result.result[2], result.result[3], result.error[0], result.error[1], result.error[2], result.error[3]);
        return 1;
    }
    printf("SYNTHETIC_WIN32_ONLY low_nw=verified simultaneous_medium_delete_write_opens=%u "
        "same_name_replacement=denied missing=denied delete_pending=denied "
        "read_before_change=%lu read_after_change=0 real_reparse=%s windows_link_error=%lu sqlite_wal=NOT_RUN\n",
        shares, result.reads, commands.link_error ? "HOLD" : "denied", commands.link_error);
    return commands.link_error ? 3 : 0;
}
int wmain(int argc, wchar_t **argv) {
    HANDLE watch;
    int rc;
    if (argc != 2 || (wcscmp(argv[1], L"--synthetic-worker") &&
        wcscmp(argv[1], L"--synthetic-fullshare-proof"))) return 2;
    finish_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!finish_event) return 2;
    watch = CreateThread(NULL, 0, deadline, NULL, 0, NULL);
    if (!watch) {
        CloseHandle(finish_event);
        return 2;
    }
    rc = wcscmp(argv[1], L"--synthetic-worker") == 0 ? fs_worker() : fs_parent();
    while (pin_count) CloseHandle(pins[--pin_count]);
    SetEvent(finish_event);
    (void)WaitForSingleObject(watch, INFINITE);
    CloseHandle(watch);
    CloseHandle(finish_event);
    return rc;
}
