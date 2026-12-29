/*
 * Synthetic-only full-share extension of the signed SQLite/MIC proof.
 * Link sqlite-mic-combined.c + this file + locked SQLite 3.55.0, NOT the
 * standalone old sqlite-side TU. Reuse its exact writer and verifier.
 * There is no production mode or source path input in the controller.
 */
#include <stdlib.h> /* _countof with MSVC C. */
#define cc_low_backup cc_unselected_signed_low_backup
#include "sqlite-mic-combined-sqlite.c"
#undef cc_low_backup

#define CC_STOCK_SHARE (FILE_SHARE_READ | FILE_SHARE_WRITE)
#define CC_FULL_SHARE (CC_STOCK_SHARE | FILE_SHARE_DELETE)

typedef struct {
    HANDLE h;
    DWORD access, share, disposition, opens;
} CcActualOpen;

static CreateW cc_system_create;
static CcActualOpen cc_actual[3];
static FILE_ID_INFO cc_expected[3];

static BOOL cc_fullshare_fixture_root(const wchar_t *own) {
    static const wchar_t prefix[] = L".pack-chatcoder-dec22-sqlite-mic-combined-fullshare-";
    const wchar_t *leaf = own ? wcsrchr(own, L'\\') : NULL;
    if (!leaf) return FALSE;
    ++leaf;
    return wcsncmp(leaf, prefix, _countof(prefix) - 1) == 0 && leaf[_countof(prefix) - 1] != 0;
}

static BOOL cc_low_nw(void) {
    HANDLE token = NULL;
    union { TOKEN_MANDATORY_LABEL aligned; BYTE bytes[256]; } label;
    TOKEN_MANDATORY_POLICY policy = { 0 };
    DWORD n = 0;
    PSID sid;
    UCHAR count;
    BOOL ok = FALSE;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return FALSE;
    if (!GetTokenInformation(token, TokenIntegrityLevel, label.bytes, sizeof(label.bytes), &n) ||
        !GetTokenInformation(token, TokenMandatoryPolicy, &policy, sizeof(policy), &n) ||
        !(policy.Policy & TOKEN_MANDATORY_POLICY_NO_WRITE_UP)) goto end;
    sid = ((const TOKEN_MANDATORY_LABEL *)(const void *)label.bytes)->Label.Sid;
    if (IsValidSid(sid) && (count = *GetSidSubAuthorityCount(sid)) == 1 &&
        *GetSidSubAuthority(sid, 0) == SECURITY_MANDATORY_LOW_RID) ok = TRUE;
end:
    CloseHandle(token);
    return ok;
}

static BOOL cc_live_file(HANDLE h, const FILE_ID_INFO *wanted) {
    FILE_STANDARD_INFO state;
    return cc_fileid(h, wanted) &&
        GetFileInformationByHandleEx(h, FileStandardInfo, &state, sizeof(state)) &&
        !state.DeletePending && !state.Directory;
}

static BOOL cc_pin_sources_fullshare(const CcFrame *request) {
    const wchar_t *names[] = { db, wal, shm };
    unsigned i;
    for (i = 0; i < _countof(names); ++i) {
        cc_expected[i] = request->object[CC_DB + i];
        identity[i] = CreateFileW(names[i], FILE_READ_ATTRIBUTES, CC_FULL_SHARE, NULL,
            OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        if (!cc_live_file(identity[i], &cc_expected[i])) return FALSE;
    }
    return TRUE;
}

/* Called only downstream of the original process-local guard_create().
 * That guard retains the source/vfs/destination policy and its own checks.
 * Record an actual successful Win32 source open, not just a requested mode.
 * This function never wraps a lock, map, close, retry, or delete syscall. */
static HANDLE WINAPI cc_fullshare_create(LPCWSTR path, DWORD access, DWORD share,
        LPSECURITY_ATTRIBUTES sa, DWORD disposition, DWORD flags, HANDLE template_file) {
    HANDLE h;
    DWORD forwarded;
    int slot = source_index(path);
    CcActualOpen *seen;
    if (slot < 0) {
        /* The signed outer callback alone decides which private target paths are legal. */
        return cc_system_create(path, access, share, sa, disposition, flags, template_file);
    }
    if (access != GENERIC_READ || share != CC_STOCK_SHARE || disposition != OPEN_EXISTING ||
        sa || template_file || !(flags & FILE_FLAG_OPEN_REPARSE_POINT) ||
        (flags & ~(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OVERLAPPED | FILE_ATTRIBUTE_NORMAL)) ||
        !cc_live_file(identity[slot], &cc_expected[slot])) goto refuse;
    forwarded = share | FILE_SHARE_DELETE;
    h = cc_system_create(path, access, forwarded, NULL, disposition, flags, NULL);
    if (h == INVALID_HANDLE_VALUE) return h;
    if (!cc_live_file(h, &cc_expected[slot])) {
        CloseHandle(h);
        goto refuse;
    }
    seen = &cc_actual[slot];
    seen->h = h;
    seen->access = access;
    seen->share = forwarded;
    seen->disposition = disposition;
    ++seen->opens;
    return h;
refuse:
    SetLastError(ERROR_ACCESS_DENIED);
    return INVALID_HANDLE_VALUE;
}

static BOOL cc_install_fullshare(void) {
    if (!install_guard() || !original_create) return FALSE;
    cc_system_create = original_create;
    original_create = cc_fullshare_create;
    return TRUE;
}

/* While SQLite holds its real handles, check both the opened object and the
 * live name in the still-pinned synthetic parent; do not duplicate or retain
 * any SQLite-owned handle ourselves. Before and after the writer barrier, a
 * successful result is contingent on the same three SQLite HANDLE values. */
static BOOL cc_check_overlap_handles(HANDLE first[3], BOOL capture) {
    const wchar_t *names[] = { db, wal, shm };
    unsigned i;
    for (i = 0; i < _countof(names); ++i) {
        const CcActualOpen *seen = &cc_actual[i];
        HANDLE named;
        BOOL same;
        if (!seen->opens || (LONG)seen->opens != ro_counts[i] ||
            seen->access != GENERIC_READ || seen->share != CC_FULL_SHARE ||
            seen->disposition != OPEN_EXISTING ||
            !cc_live_file(identity[i], &cc_expected[i]) || !cc_live_file(seen->h, &cc_expected[i]) ||
            (!capture && first[i] != seen->h)) return FALSE;
        named = CreateFileW(names[i], FILE_READ_ATTRIBUTES, CC_FULL_SHARE, NULL,
            OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        same = cc_live_file(named, &cc_expected[i]);
        if (named != INVALID_HANDLE_VALUE) CloseHandle(named);
        if (!same) return FALSE;
        if (capture) first[i] = seen->h;
    }
    return TRUE;
}

int cc_low_backup(const wchar_t *own, const CcFrame *request, HANDLE in, HANDLE out) {
    CcPaths p;
    sqlite3 *src = NULL, *dst = NULL;
    sqlite3_backup *bk = NULL;
    CcFrame tx, rx;
    HANDLE first_handles[3] = { 0 };
    DWORD phase = CC_READ;
    int rc = SQLITE_OK, fin, steps = 0, i;
    BOOL first = FALSE, ok = FALSE;
    /* The unchanged controller validates the three source and both root
     * identities, file labels and OS negative controls before reaching here. */
    if (!cc_fullshare_fixture_root(own) || !cc_low_nw() ||
        !cc_paths(own, request->nonce, &p) || !configured(&p, FALSE) ||
        !cc_pin_sources_fullshare(request)) goto end;
    phase = CC_PART;
    if (!create_target_anchor()) goto end;
    init_msg(&tx, phase, request);
    tx.output = target_id;
    if (!report_msg(out, &tx) || !wait_for(in, CC_START, request, &rx) ||
        !cc_same(&rx.output, &target_id) || !cc_install_fullshare() || !setup_ro(&src) ||
        sqlite3_open_v2(pending_utf8, &dst, SQLITE_OPEN_READWRITE | SQLITE_OPEN_PRIVATECACHE, "win32") !=
            SQLITE_OK || !sqlite_ok(dst, "PRAGMA temp_store=MEMORY") || !read_target_is_delete(dst)) goto end;
    if (sqlite3_busy_timeout(src, 0) != SQLITE_OK || sqlite3_busy_timeout(dst, 0) != SQLITE_OK) goto end;
    phase = CC_FIRST;
    bk = sqlite3_backup_init(dst, "main", src, "main");
    if (!bk) goto end;
    do {
        rc = sqlite3_backup_step(bk, 8);
        ++steps;
        if (rc == SQLITE_OK && !first) {
            if (!cc_check_overlap_handles(first_handles, TRUE)) goto end;
            init_msg(&tx, CC_FIRST, request);
            tx.steps = steps;
            /* Signed controller sends CONTINUE only after the separate stock
             * writer reports a committed write and actual PASSIVE backfill. */
            if (!report_msg(out, &tx) || !wait_for(in, CC_CONTINUE, request, &rx) ||
                check_deadline(NULL) || !cc_check_overlap_handles(first_handles, FALSE)) goto end;
            first = TRUE;
        }
        if (rc == SQLITE_OK || rc == SQLITE_BUSY || rc == SQLITE_LOCKED) Sleep(2);
    } while ((rc == SQLITE_OK || rc == SQLITE_BUSY || rc == SQLITE_LOCKED) && !check_deadline(NULL));
    fin = sqlite3_backup_finish(bk);
    bk = NULL;
    phase = CC_READER_RESULT;
    if (rc != SQLITE_DONE || fin != SQLITE_OK || !first || steps < 2 || check_deadline(NULL) ||
        !read_target_is_delete(dst) || !verified_output(dst, request->nonce)) goto end;
    if (sqlite3_close(dst) != SQLITE_OK) goto end;
    dst = NULL;
    if (sqlite3_close(src) != SQLITE_OK) goto end;
    src = NULL;
    for (i = 0; i < 3; ++i)
        if (!cc_actual[i].opens || (LONG)cc_actual[i].opens != ro_counts[i]) goto end;
    if (denied || !absent_owned_sidecar(pending_journal) || !absent_owned_sidecar(pending_wal) ||
        !absent_owned_sidecar(pending_shm) || !publish_target()) goto end;
    init_msg(&tx, phase, request);
    tx.flags = CC_DONE_FINISH | CC_SENTINEL_PAIR | CC_FILE_ID | CC_RO_HANDLES;
    tx.output = target_id;
    tx.steps = steps;
    tx.sqlite_rc = SQLITE_DONE;
    ok = report_msg(out, &tx);
end:
    if (bk) (void)sqlite3_backup_finish(bk);
    if (dst) (void)sqlite3_close(dst);
    if (src) (void)sqlite3_close(src);
    for (i = 0; i < 3; ++i)
        if (identity[i] && identity[i] != INVALID_HANDLE_VALUE) CloseHandle(identity[i]);
    if (target_anchor && target_anchor != INVALID_HANDLE_VALUE) CloseHandle(target_anchor);
    if (cc_system_create) original_create = cc_system_create;
    return ok ? 0 : rejected(out, request, phase, rc);
}
