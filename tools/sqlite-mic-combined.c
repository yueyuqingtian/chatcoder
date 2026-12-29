/* Combined Win32 MIC + real SQLite WAL proof, never part of the product.
 * The separately frozen MIC implementation is used only as an internal source
 * in this translation unit. Its former wmain is not a combined mode.
 * Only .pack-chatcoder-dec22-sqlite-mic-* local NTFS directories may run.
 * No path arguments and no fallbacks to a shared DB, elevated process, or host. */
#include "sqlite-mic-combined.h"
#define wmain cc_not_a_combined_mode_signed_mic_entry
#include "sqlite-readonly-backup-mic.c"
#undef wmain

typedef struct {
    PROCESS_INFORMATION p;
    HANDLE tx, rx, token;
    BOOL assigned;
} Peer;
enum { ROLE_WRITER, ROLE_LOW, ROLE_VERIFY };
static const wchar_t *const roles[] = {
    L"--combined-fixture-writer", L"--combined-low-reader", L"--combined-fresh-verifier"
};
static BOOL combined_location(void) {
    const wchar_t prefix[] = L".pack-chatcoder-dec22-sqlite-mic-combined-";
    const wchar_t *leaf;
    if (!tag_dirs() || !(leaf = wcsrchr(base, L'\\'))) return FALSE;
    ++leaf;
    return wcsncmp(leaf, prefix, _countof(prefix) - 1) == 0 && leaf[_countof(prefix) - 1] != 0;
}
static BOOL fresh_identity(HANDLE h, const FILE_ID_INFO *id) {
    FILE_ID_INFO check;
    return pin_id(h, FALSE, &check) && same_id(&check, id);
}
static BOOL local_frame(HANDLE pipe, CcFrame *f) {
    return pipe_read(pipe, f, (DWORD)sizeof(*f)) && f->magic == CC_MAGIC && f->pid > 0;
}
static BOOL follow(const Peer *peer, const CcFrame *run, DWORD phase, CcFrame *f) {
    if (!local_frame(peer->rx, f) || f->pid != peer->p.dwProcessId ||
        memcmp(f->nonce, run->nonce, sizeof(f->nonce))) return FALSE;
    if (f->phase == CC_FAILED)
        fprintf(stderr, "synthetic worker failure: role_pid=%lu phase=%lu sqlite_rc=%d\n",
            peer->p.dwProcessId, f->flags, f->sqlite_rc);
    return f->phase == phase;
}
static BOOL send_phase(const Peer *peer, const CcFrame *run, DWORD phase) {
    CcFrame msg = *run;
    msg.phase = phase;
    return pipe_write(peer->tx, &msg, (DWORD)sizeof(msg));
}
static BOOL stop_ok(Peer *peer) {
    DWORD code = 0;
    return WaitForSingleObject(peer->p.hProcess, 3000) == WAIT_OBJECT_0 &&
        GetExitCodeProcess(peer->p.hProcess, &code) && !code;
}
static void close_peer(Peer *peer) {
    if (peer->tx) CloseHandle(peer->tx);
    if (peer->rx) CloseHandle(peer->rx);
    if (peer->token) CloseHandle(peer->token);
    if (peer->p.hProcess && !peer->assigned)
        TerminateProcess(peer->p.hProcess, 125); /* Our suspended child only. */
    if (peer->p.hThread) CloseHandle(peer->p.hThread);
    if (peer->p.hProcess) CloseHandle(peer->p.hProcess);
}
static BOOL spawn_role(int role, HANDLE job, Peer *peer, const TokenProof *own, TokenProof *prior) {
    STARTUPINFOEXW info;
    SECURITY_ATTRIBUTES sa = { sizeof(SECURITY_ATTRIBUTES), NULL, TRUE };
    HANDLE to_child = NULL, from_child = NULL, allow[2];
    SIZE_T n = 0;
    wchar_t cmd[N * 2];
    BOOL initialized = FALSE, ok = FALSE;
    memset(&info, 0, sizeof(info));
    info.StartupInfo.cb = sizeof(info);
    if (role < 0 || role >= (int)_countof(roles) ||
        swprintf_s(cmd, _countof(cmd), L"\"%ls\" %ls", exe, roles[role]) < 0 ||
        !CreatePipe(&to_child, &peer->tx, &sa, 0) || !CreatePipe(&peer->rx, &from_child, &sa, 0) ||
        !SetHandleInformation(peer->tx, HANDLE_FLAG_INHERIT, 0) ||
        !SetHandleInformation(peer->rx, HANDLE_FLAG_INHERIT, 0)) goto end;
    allow[0] = info.StartupInfo.hStdInput = to_child;
    allow[1] = info.StartupInfo.hStdOutput = info.StartupInfo.hStdError = from_child;
    info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    (void)InitializeProcThreadAttributeList(NULL, 1, 0, &n);
    if (!n) goto end;
    info.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, n);
    if (!info.lpAttributeList ||
        !InitializeProcThreadAttributeList(info.lpAttributeList, 1, 0, &n)) goto end;
    initialized = TRUE;
    if (!UpdateProcThreadAttribute(info.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            allow, sizeof(allow), NULL, NULL)) goto end;
    if (!CreateProcessW(exe, cmd, NULL, NULL, TRUE,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, base,
            &info.StartupInfo, &peer->p) || !AssignProcessToJobObject(job, peer->p.hProcess)) goto end;
    peer->assigned = TRUE;
    if (!OpenProcessToken(peer->p.hProcess, TOKEN_QUERY, &peer->token) ||
        !token_proof(peer->token, prior) || prior->rid != SECURITY_MANDATORY_MEDIUM_RID ||
        same_luid(prior->id, own->id) || ResumeThread(peer->p.hThread) != 1) goto end;
    ok = TRUE;
end:
    if (initialized) DeleteProcThreadAttributeList(info.lpAttributeList);
    if (info.lpAttributeList) HeapFree(GetProcessHeap(), 0, info.lpAttributeList);
    if (to_child) CloseHandle(to_child);
    if (from_child) CloseHandle(from_child);
    return ok;
}
static BOOL confirm_low(const Peer *peer, const TokenProof *prior, HANDLE self, const TokenProof *own) {
    Ready ready = { 0 };
    TokenProof observed, parent_after;
    return pipe_read(peer->rx, &ready, (DWORD)sizeof(ready)) && ready.tag == TAG &&
        ready.pid == peer->p.dwProcessId && token_proof(peer->token, &observed) &&
        observed.rid == SECURITY_MANDATORY_LOW_RID && ready.token.rid == observed.rid &&
        ready.token.policy == observed.policy && same_luid(observed.id, prior->id) &&
        same_luid(observed.id, ready.token.id) && token_proof(self, &parent_after) &&
        parent_after.rid == SECURITY_MANDATORY_MEDIUM_RID && same_luid(parent_after.id, own->id);
}
static BOOL track(const CcPaths *p, PSID user, HANDLE h[CC_OBJECTS], FILE_ID_INFO ids[CC_OBJECTS],
        BOOL source_files) {
    const wchar_t *names[] = { p->medium, p->low, p->db, p->wal, p->shm };
    unsigned i = source_files ? CC_DB : CC_SRC, n = source_files ? CC_OBJECTS : CC_DB;
    for (; i < n; ++i) {
        h[i] = labeled_existing(names[i], user, i < CC_DB, i == CC_DST, &ids[i]);
        if (h[i] == INVALID_HANDLE_VALUE) return FALSE;
    }
    return TRUE;
}
static void free_tracks(HANDLE h[CC_OBJECTS]) {
    unsigned i;
    for (i = 0; i < CC_OBJECTS; ++i)
        if (h[i] && h[i] != INVALID_HANDLE_VALUE) CloseHandle(h[i]);
}
static BOOL ids_equal(const FILE_ID_INFO a[CC_OBJECTS], const FILE_ID_INFO b[CC_OBJECTS],
        unsigned from, unsigned until) {
    for (; from < until; ++from)
        if (!same_id(&a[from], &b[from])) return FALSE;
    return TRUE;
}
static BOOL negative_os(const CcPaths *p, PSID user) {
    FILE_ID_INFO id;
    HANDLE probe1 = labeled_existing(source_read, user, FALSE, FALSE, &id);
    HANDLE probe2 = labeled_existing(source_delete, user, FALSE, FALSE, &id);
    BOOL ok = FALSE;
    if (probe1 == INVALID_HANDLE_VALUE || probe2 == INVALID_HANDLE_VALUE || !path_missing(source_new))
        goto end;
    /* Actual fixture DB/WAL/SHM: request write access, don't write even if
     * unexpectedly granted. Create/delete negative controls use separate
     * pre-attested synthetic files under the identical tagged medium root,
     * not busy SQLite handles. Do not count a read-only map denial as MIC. */
    if (write_open_error(p->db, FILE_WRITE_DATA, OPEN_EXISTING) != ERROR_ACCESS_DENIED ||
        write_open_error(p->wal, FILE_WRITE_DATA, OPEN_EXISTING) != ERROR_ACCESS_DENIED ||
        write_open_error(p->shm, FILE_WRITE_DATA, OPEN_EXISTING) != ERROR_ACCESS_DENIED ||
        write_open_error(source_read, FILE_WRITE_DATA, OPEN_EXISTING) != ERROR_ACCESS_DENIED ||
        write_open_error(source_new, GENERIC_WRITE, CREATE_NEW) != ERROR_ACCESS_DENIED ||
        DeleteFileW(source_delete) || GetLastError() != ERROR_ACCESS_DENIED)
        goto end;
    ok = path_missing(source_new);
end:
    if (probe1 != INVALID_HANDLE_VALUE) CloseHandle(probe1);
    if (probe2 != INVALID_HANDLE_VALUE) CloseHandle(probe2);
    return ok;
}
static int child_main(int role) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE), output = GetStdHandle(STD_OUTPUT_HANDLE), tok = NULL;
    HANDLE tracks[CC_OBJECTS] = { 0 }, final_track = INVALID_HANDLE_VALUE;
    FILE_ID_INFO ids[CC_OBJECTS], final_id;
    TokenProof actual;
    CcFrame init = { 0 };
    CcPaths p;
    PTOKEN_USER user = NULL;
    DWORD fail_phase = 100 + (DWORD)role;
    BOOL have_init = FALSE;
    int rc = 1;
    if (GetFileType(input) != FILE_TYPE_PIPE || GetFileType(output) != FILE_TYPE_PIPE) return 1;
    if (role == ROLE_LOW) {
        Ready ready = { 0 };
        if (!drop_this_worker(&ready.token) || !advance(BOOT, LOW_READY)) return 1;
        ready.tag = TAG;
        ready.pid = GetCurrentProcessId();
        if (!pipe_write(output, &ready, (DWORD)sizeof(ready))) return 1;
    } else {
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok) || !token_proof(tok, &actual) ||
            actual.rid != SECURITY_MANDATORY_MEDIUM_RID || !advance(BOOT, LOW_READY)) goto end;
    }
    if (!local_frame(input, &init) || !advance(LOW_READY, COMMAND_CONSUMED)) goto end;
    have_init = TRUE;
    if (init.phase != (DWORD)(role == ROLE_WRITER ? CC_SEED : role == ROLE_LOW ? CC_READ : CC_VERIFY) ||
        !combined_location() || !paths(init.nonce) || !cc_paths(base, init.nonce, &p) ||
        !(user = current_user()) || !track(&p, user->User.Sid, tracks, ids, FALSE) ||
        !ids_equal(ids, init.object, CC_SRC, CC_DB)) goto end;
    if (role == ROLE_WRITER) {
        rc = cc_medium_writer(base, &init, input, output);
    } else if (role == ROLE_LOW) {
        if (!track(&p, user->User.Sid, tracks, ids, TRUE) ||
            !ids_equal(ids, init.object, CC_DB, CC_OBJECTS) ||
            !negative_os(&p, user->User.Sid)) goto end;
        rc = cc_low_backup(base, &init, input, output);
    } else {
        final_track = labeled_existing(p.final_db, user->User.Sid, FALSE, TRUE, &final_id);
        if (final_track == INVALID_HANDLE_VALUE || !same_id(&final_id, &init.output)) goto end;
        rc = cc_fresh_verify(base, &init, output);
        if (!rc && (!verify_label(final_track, user->User.Sid, FALSE, TRUE, &final_id) ||
            !same_id(&final_id, &init.output))) rc = 1;
    }
    (void)advance(COMMAND_CONSUMED, REPORTED);
    have_init = FALSE; /* Bridge already emitted its bounded result/failure. */
end:
    if (have_init) {
        CcFrame fail = { 0 };
        fail.magic = CC_MAGIC;
        fail.phase = CC_FAILED;
        fail.pid = GetCurrentProcessId();
        fail.flags = fail_phase;
        fail.sqlite_rc = (int)GetLastError();
        memcpy(fail.nonce, init.nonce, sizeof(fail.nonce));
        (void)pipe_write(output, &fail, (DWORD)sizeof(fail));
    }
    if (tok) CloseHandle(tok);
    if (final_track != INVALID_HANDLE_VALUE) CloseHandle(final_track);
    free_tracks(tracks);
    if (user) HeapFree(GetProcessHeap(), 0, user);
    return rc;
}
static int combined(void) {
    HANDLE own_token = NULL, job = NULL, h[CC_OBJECTS] = { 0 };
    HANDLE target_anchor = INVALID_HANDLE_VALUE, proof = INVALID_HANDLE_VALUE, probe = INVALID_HANDLE_VALUE;
    FILE_ID_INFO reported_id, verified_id, probe_before[2];
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit = { 0 };
    PTOKEN_USER user = NULL;
    TokenProof own, prior;
    CcPaths p;
    CcFrame cmd = { 0 }, wr = { 0 }, rd = { 0 }, end_writer = { 0 }, fresh = { 0 };
    Peer writer = { 0 }, reader = { 0 }, verifier = { 0 };
    const char *phase = "setup private MEDIUM/LOW synthetic siblings";
    BOOL ok = FALSE;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &own_token) ||
        !token_proof(own_token, &own) || own.rid != SECURITY_MANDATORY_MEDIUM_RID ||
        !tag_dirs() || !new_nonce(cmd.nonce) || !paths(cmd.nonce) ||
        !cc_paths(base, cmd.nonce, &p) || !(user = current_user()) ||
        !root_create(p.medium, user->User.Sid, FALSE) || !root_create(p.low, user->User.Sid, TRUE) ||
        !track(&p, user->User.Sid, h, cmd.object, FALSE) ||
        !write_fixture(source_read, medium_data, sizeof(medium_data)) ||
        !write_fixture(source_delete, medium_data, sizeof(medium_data)) || !medium_positive_controls())
        goto end;
    probe = labeled_existing(source_read, user->User.Sid, FALSE, FALSE, &probe_before[0]);
    if (probe == INVALID_HANDLE_VALUE) goto end;
    CloseHandle(probe);
    probe = labeled_existing(source_delete, user->User.Sid, FALSE, FALSE, &probe_before[1]);
    if (probe == INVALID_HANDLE_VALUE) goto end;
    CloseHandle(probe);
    probe = INVALID_HANDLE_VALUE;
    phase = "medium source exact SQLite WAL identities";
    cmd.magic = CC_MAGIC;
    cmd.pid = GetCurrentProcessId();
    job = CreateJobObjectW(NULL, NULL);
    limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    limit.BasicLimitInformation.ActiveProcessLimit = 2;
    if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limit, sizeof(limit)) ||
        !spawn_role(ROLE_WRITER, job, &writer, &own, &prior) ||
        !send_phase(&writer, &cmd, CC_SEED) || !follow(&writer, &cmd, CC_WRITER_READY, &wr) ||
        !track(&p, user->User.Sid, h, cmd.object, TRUE) ||
        !ids_equal(cmd.object, wr.object, CC_DB, CC_OBJECTS)) goto end;
    phase = "low child token, kernel negatives, and identity-pinned .part";
    if (!spawn_role(ROLE_LOW, job, &reader, &own, &prior) ||
        !confirm_low(&reader, &prior, own_token, &own) || !advance(BOOT, LOW_READY) ||
        !send_phase(&reader, &cmd, CC_READ) || !follow(&reader, &cmd, CC_PART, &rd)) goto end;
    target_anchor = labeled_existing(p.part, user->User.Sid, FALSE, TRUE, &reported_id);
    if (target_anchor == INVALID_HANDLE_VALUE || !same_id(&reported_id, &rd.output)) goto end;
    cmd.output = reported_id;
    phase = "actual overlap after SQLite first step";
    if (!advance(LOW_READY, COMMAND_CONSUMED) || !send_phase(&reader, &cmd, CC_START) ||
        !follow(&reader, &cmd, CC_FIRST, &rd) || rd.steps < 1 ||
        !send_phase(&writer, &cmd, CC_GO) || !follow(&writer, &cmd, CC_OVERLAP, &wr) ||
        wr.writes < 1 || wr.checkpoints < 1 || wr.progress < 1 || wr.backfill < 1 || wr.wal <= wr.backfill ||
        !send_phase(&reader, &cmd, CC_CONTINUE)) goto end;
    phase = "SQLite DONE/finish + uncheckpointed sentinel/pair + same publication";
    if (!follow(&reader, &cmd, CC_READER_RESULT, &rd) || rd.steps < 2 ||
        rd.flags != (CC_DONE_FINISH | CC_SENTINEL_PAIR | CC_FILE_ID | CC_RO_HANDLES) ||
        !same_id(&cmd.output, &rd.output) || !stop_ok(&reader) ||
        !follow(&writer, &cmd, CC_WRITER_RESULT, &end_writer) || end_writer.writes < 2 ||
        end_writer.checkpoints < 1 || end_writer.progress < 1 ||
        end_writer.backfill < 1 || end_writer.wal <= end_writer.backfill) goto end;
    /* The writer still pins the pre-sentinel snapshot in a separate process.
     * After the Low worker exits, verify by a new process, then release writer. */
    phase = "fresh-process readonly verification of the same Low target";
    proof = labeled_existing(p.final_db, user->User.Sid, FALSE, TRUE, &verified_id);
    if (proof == INVALID_HANDLE_VALUE || !same_id(&verified_id, &cmd.output) ||
        !fresh_identity(target_anchor, &cmd.output) ||
        !spawn_role(ROLE_VERIFY, job, &verifier, &own, &prior) ||
        !send_phase(&verifier, &cmd, CC_VERIFY) || !follow(&verifier, &cmd, CC_VERIFIED, &fresh) ||
        fresh.flags != (CC_SENTINEL_PAIR | CC_FILE_ID | CC_RO_HANDLES) ||
        !same_id(&fresh.output, &cmd.output) || !stop_ok(&verifier) ||
        !verify_label(proof, user->User.Sid, FALSE, TRUE, &verified_id) ||
        !same_id(&verified_id, &cmd.output) || !path_missing(source_new) ||
        !source_marker(source_read, &probe_before[0]) || !source_marker(source_delete, &probe_before[1]) ||
        !send_phase(&writer, &cmd, CC_QUIT) || !stop_ok(&writer) ||
        !advance(COMMAND_CONSUMED, REPORTED)) goto end;
    ok = TRUE;
end:
    if (job) CloseHandle(job);
    close_peer(&writer); close_peer(&reader); close_peer(&verifier);
    free_tracks(h);
    if (probe != INVALID_HANDLE_VALUE) CloseHandle(probe);
    if (proof != INVALID_HANDLE_VALUE) CloseHandle(proof);
    if (target_anchor != INVALID_HANDLE_VALUE) CloseHandle(target_anchor);
    if (user) HeapFree(GetProcessHeap(), 0, user);
    if (own_token) CloseHandle(own_token);
    if (ok) {
        wprintf(L"SYNTHETIC_COMBINED_PASS output=%ls sqlite_steps=%d "
            L"source_write_open_denied=3 source_create_delete_probe_denied=2 "
            L"overlap_writes=%lu checkpoint_calls=%lu wal=%d backfilled=%d progress=%d "
            L"fresh_pid=%lu quick_check=ok sentinel_pair=ok low_target_identity=ok\n",
            p.final_db, rd.steps, end_writer.writes, end_writer.checkpoints, end_writer.wal,
            end_writer.backfill, end_writer.progress, fresh.pid);
    } else {
        fprintf(stderr, "HOLD combined synthetic: %s\n", phase);
    }
    return ok ? 0 : 1;
}
int wmain(int argc, wchar_t **argv) {
    HANDLE watchdog;
    int role = -1, rc;
    unsigned i;
    if (argc != 2) return 2;
    if (wcscmp(argv[1], L"--synthetic-combined-proof") != 0) {
        for (i = 0; i < _countof(roles); ++i)
            if (wcscmp(argv[1], roles[i]) == 0) role = (int)i;
        if (role < 0) return 2;
    }
    finish_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!finish_event) return 2;
    watchdog = CreateThread(NULL, 0, deadline, NULL, 0, NULL);
    if (!watchdog) {
        CloseHandle(finish_event);
        return 2;
    }
    rc = role < 0 ? combined() : child_main(role);
    while (pin_count) CloseHandle(pins[--pin_count]);
    SetEvent(finish_event);
    (void)WaitForSingleObject(watchdog, INFINITE);
    CloseHandle(watchdog);
    CloseHandle(finish_event);
    return rc;
}
