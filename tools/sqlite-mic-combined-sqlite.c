/* SQLite side of the signed-only combined synthetic proof.
 * Build input sqlite-readonly-backup.c is pinned externally before /Zs/link.
 * Do not expose the old entry point as a role in the combined executable. */
#include "sqlite-mic-combined.h"
#define wmain cc_not_a_combined_mode_signed_backup_entry
#include "sqlite-readonly-backup.c"
#undef wmain

static BOOL cc_same(const FILE_ID_INFO *a, const FILE_ID_INFO *b) {
    return a->VolumeSerialNumber == b->VolumeSerialNumber &&
        memcmp(a->FileId.Identifier, b->FileId.Identifier, sizeof(a->FileId.Identifier)) == 0;
}
static BOOL cc_fileid(HANDLE h, const FILE_ID_INFO *expected) {
    FILE_ID_INFO got;
    return plain_handle(h, 0) && GetFileInformationByHandleEx(h, FileIdInfo, &got, sizeof(got)) &&
        cc_same(&got, expected);
}
BOOL cc_paths(const wchar_t *own, const wchar_t nonce[CC_NONCE + 1], CcPaths *p) {
    unsigned i;
    if (!own || !p || nonce[CC_NONCE]) return FALSE;
    for (i = 0; i < CC_NONCE; ++i) {
        const wchar_t c = nonce[i];
        if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f'))) return FALSE;
    }
    return swprintf_s(p->medium, CC_PATH, L"%ls\\source-medium-%ls", own, nonce) >= 0 &&
        swprintf_s(p->low, CC_PATH, L"%ls\\target-low-%ls", own, nonce) >= 0 &&
        derived(p->db, p->medium, L"\\source-fixture.db") &&
        derived(p->wal, p->db, L"-wal") && derived(p->shm, p->db, L"-shm") &&
        derived(p->part, p->low, L"\\backup-incomplete.part") &&
        derived(p->final_db, p->low, L"\\" DONE_NAME);
}
static BOOL configured(const CcPaths *p, BOOL fresh) {
    const wchar_t *source_main = fresh ? p->final_db : p->db;
    deadline = GetTickCount64() + HARD_MS;
    return !wcscpy_s(db, N, source_main) && derived(wal, db, L"-wal") && derived(shm, db, L"-shm") &&
        derived(journal, db, L"-journal") &&
        !wcscpy_s(pending, N, p->part) && !wcscpy_s(done, N, p->final_db) &&
        derived(pending_journal, pending, L"-journal") && derived(pending_wal, pending, L"-wal") &&
        derived(pending_shm, pending, L"-shm") && as_utf8(db_utf8, db) && as_utf8(pending_utf8, pending);
}
static void init_msg(CcFrame *f, DWORD phase, const CcFrame *initial) {
    memset(f, 0, sizeof(*f));
    f->magic = CC_MAGIC;
    f->phase = phase;
    f->pid = GetCurrentProcessId();
    memcpy(f->nonce, initial->nonce, sizeof(f->nonce));
}
static BOOL report_msg(HANDLE pipe, CcFrame *f) {
    return pipe_write(pipe, f, (DWORD)sizeof(*f));
}
static BOOL wait_for(HANDLE pipe, DWORD phase, const CcFrame *initial, CcFrame *f) {
    return pipe_read(pipe, f, (DWORD)sizeof(*f)) && f->magic == CC_MAGIC &&
        f->phase == phase && f->pid == initial->pid && !memcmp(f->nonce, initial->nonce, sizeof(f->nonce));
}
static int rejected(HANDLE out, const CcFrame *initial, DWORD phase, int sqlite_rc) {
    CcFrame fail;
    init_msg(&fail, CC_FAILED, initial);
    fail.flags = phase;
    fail.sqlite_rc = sqlite_rc;
    (void)report_msg(out, &fail);
    return 1;
}
static BOOL copy_id(const wchar_t *absolute, FILE_ID_INFO *id) {
    HANDLE h = CreateFileW(absolute, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    BOOL ok = plain_handle(h, 0) && GetFileInformationByHandleEx(h, FileIdInfo, id, sizeof(*id));
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
    return ok;
}
static BOOL init_writer(sqlite3 *writer, sqlite3 **pin, const CcFrame *seed) {
    sqlite3_stmt *insert = NULL;
    char marker[CC_NONCE + 1];
    int log = -1, ckpt = -1;
    unsigned i;
    BOOL ok;
    if (!sqlite_ok(writer, "PRAGMA temp_store=MEMORY; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0;"
        "CREATE TABLE fixture(id INTEGER PRIMARY KEY, step INTEGER NOT NULL, pad BLOB);"
        "CREATE TABLE wal_sentinel(token TEXT PRIMARY KEY);"
        "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<512)"
        "INSERT INTO fixture SELECT x,0,zeroblob(3000) FROM n;") ||
        sqlite3_wal_checkpoint_v2(writer, "main", SQLITE_CHECKPOINT_TRUNCATE, &log, &ckpt) != SQLITE_OK ||
        log != 0 || ckpt != 0 || !sqlite_ok(writer, "UPDATE fixture SET step=1 WHERE id=3;") ||
        sqlite3_open_v2(db_utf8, pin, SQLITE_OPEN_READWRITE | SQLITE_OPEN_PRIVATECACHE, "win32") != SQLITE_OK ||
        !sqlite_ok(*pin, "PRAGMA temp_store=MEMORY; BEGIN; SELECT step FROM fixture WHERE id=3;") ||
        !sqlite_ok(writer, "BEGIN IMMEDIATE;")) return FALSE;
    for (i = 0; i <= CC_NONCE; ++i) marker[i] = (char)seed->nonce[i];
    ok = sqlite3_prepare_v2(writer, "INSERT INTO wal_sentinel(token) VALUES(?1)", -1, &insert, NULL) ==
        SQLITE_OK && sqlite3_bind_text(insert, 1, marker, CC_NONCE, SQLITE_TRANSIENT) == SQLITE_OK &&
        sqlite3_step(insert) == SQLITE_DONE;
    return sqlite3_finalize(insert) == SQLITE_OK && ok &&
        sqlite_ok(writer, "UPDATE fixture SET step=1 WHERE id<=2; COMMIT;");
}
int cc_medium_writer(const wchar_t *own, const CcFrame *seed, HANDLE in, HANDLE out) {
    sqlite3 *writer = NULL, *pin = NULL;
    CcFrame tx, rx;
    CcPaths p;
    DWORD phase = CC_SEED;
    int latest = SQLITE_OK, i, rc = 1;
    if (!cc_paths(own, seed->nonce, &p) || !configured(&p, FALSE) || !new_file(db) ||
        sqlite3_open_v2(db_utf8, &writer, SQLITE_OPEN_READWRITE | SQLITE_OPEN_PRIVATECACHE, "win32") != SQLITE_OK ||
        !init_writer(writer, &pin, seed)) goto end;
    phase = CC_WRITER_READY;
    init_msg(&tx, phase, seed);
    if (!copy_id(p.db, &tx.object[CC_DB]) || !copy_id(p.wal, &tx.object[CC_WAL]) ||
        !copy_id(p.shm, &tx.object[CC_SHM]) || !report_msg(out, &tx) ||
        !wait_for(in, CC_GO, seed, &rx)) goto end;
    init_msg(&tx, CC_OVERLAP, seed);
    phase = CC_OVERLAP;
    for (i = 0; i < WRITES; ++i) {
        int log = -1, ckpt = -1;
        if (!sqlite_ok(writer, "BEGIN IMMEDIATE; UPDATE fixture SET step=step+1 WHERE id<=2; COMMIT;"))
            goto end;
        ++tx.writes;
        latest = sqlite3_wal_checkpoint_v2(writer, "main", SQLITE_CHECKPOINT_PASSIVE, &log, &ckpt);
        if (latest != SQLITE_OK || ckpt <= 0 || log <= ckpt) goto end;
        if (ckpt > tx.backfill) ++tx.progress;
        tx.wal = log;
        tx.backfill = ckpt;
        ++tx.checkpoints;
        if (i == 0 && (!tx.progress || !report_msg(out, &tx))) goto end;
        Sleep(9);
    }
    phase = CC_WRITER_RESULT;
    tx.phase = phase;
    if (!report_msg(out, &tx) || !wait_for(in, CC_QUIT, seed, &rx)) goto end;
    rc = 0;
end:
    if (rc) {
        if (writer && latest == SQLITE_OK) latest = sqlite3_extended_errcode(writer);
        (void)rejected(out, seed, phase, latest);
    }
    if (pin && sqlite3_close(pin) != SQLITE_OK) rc = 1;
    if (writer && sqlite3_close(writer) != SQLITE_OK) rc = 1;
    return rc;
}
static BOOL read_target_is_delete(sqlite3 *out) {
    sqlite3_stmt *s = NULL;
    const unsigned char *v;
    BOOL ok = sqlite3_prepare_v2(out, "PRAGMA main.journal_mode=DELETE", -1, &s, NULL) == SQLITE_OK &&
        sqlite3_step(s) == SQLITE_ROW && (v = sqlite3_column_text(s, 0)) != NULL &&
        strcmp((const char *)v, "delete") == 0 && sqlite3_step(s) == SQLITE_DONE;
    return sqlite3_finalize(s) == SQLITE_OK && ok;
}
static BOOL setup_ro(sqlite3 **db_conn) {
    char uri[N * 12];
    int no_ckpt = 0;
    return name_uri(uri, sizeof(uri)) &&
        sqlite3_open_v2(uri, db_conn, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_PRIVATECACHE,
            READONLY_NAME) == SQLITE_OK && sqlite3_db_readonly(*db_conn, "main") == 1 &&
        sqlite3_db_config(*db_conn, SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1, &no_ckpt) == SQLITE_OK &&
        no_ckpt == 1 && sqlite3_uri_boolean(sqlite3_db_filename(*db_conn, "main"), "readonly_shm", 0);
}
static BOOL absent_owned_sidecar(const wchar_t *p) {
    return GetFileAttributesW(p) == INVALID_FILE_ATTRIBUTES && GetLastError() == ERROR_FILE_NOT_FOUND;
}
int cc_low_backup(const wchar_t *own, const CcFrame *request, HANDLE in, HANDLE out) {
    CcPaths p;
    sqlite3 *src = NULL, *dst = NULL;
    sqlite3_backup *bk = NULL;
    CcFrame tx, rx;
    DWORD phase = CC_READ;
    int rc = SQLITE_OK, fin, steps = 0, i;
    BOOL first = FALSE, ok = FALSE;
    if (!cc_paths(own, request->nonce, &p) || !configured(&p, FALSE) || !remember_sources()) goto end;
    for (i = 0; i < 3; ++i)
        if (!cc_fileid(identity[i], &request->object[CC_DB + i])) goto end;
    phase = CC_PART;
    if (!create_target_anchor()) goto end;
    init_msg(&tx, phase, request);
    tx.output = target_id;
    if (!report_msg(out, &tx) || !wait_for(in, CC_START, request, &rx) ||
        !cc_same(&rx.output, &target_id) || !install_guard() || !setup_ro(&src) ||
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
            init_msg(&tx, CC_FIRST, request);
            tx.steps = steps;
            if (!report_msg(out, &tx) || !wait_for(in, CC_CONTINUE, request, &rx)) goto end;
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
    if (!ro_counts[0] || !ro_counts[1] || !ro_counts[2] || denied ||
        !absent_owned_sidecar(pending_journal) || !absent_owned_sidecar(pending_wal) ||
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
    /* Process-local Win32 shim is NOT moved or used in a production process. */
    return ok ? 0 : rejected(out, request, phase, rc);
}
static BOOL actual_delete_mode(sqlite3 *conn) {
    sqlite3_stmt *s = NULL;
    const unsigned char *v;
    BOOL ok = sqlite3_prepare_v2(conn, "PRAGMA main.journal_mode", -1, &s, NULL) == SQLITE_OK &&
        sqlite3_step(s) == SQLITE_ROW && (v = sqlite3_column_text(s, 0)) != NULL &&
        strcmp((const char *)v, "delete") == 0 && sqlite3_step(s) == SQLITE_DONE;
    return sqlite3_finalize(s) == SQLITE_OK && ok;
}
int cc_fresh_verify(const wchar_t *own, const CcFrame *request, HANDLE out) {
    CcPaths p;
    CcFrame tx;
    sqlite3 *conn = NULL;
    BOOL ok = FALSE;
    if (!cc_paths(own, request->nonce, &p) || !configured(&p, TRUE) ||
        !absent_owned_sidecar(journal) || !absent_owned_sidecar(wal) || !absent_owned_sidecar(shm))
        goto end;
    identity[0] = CreateFileW(db, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    identity[1] = identity[2] = INVALID_HANDLE_VALUE;
    /* Reuse the original guard for the destination as read-only input here.
     * If accidental WAL opens occur, there are no approved FileIDs. */
    if (!cc_fileid(identity[0], &request->output) || !install_guard() || !setup_ro(&conn) ||
        !sqlite_ok(conn, "PRAGMA temp_store=MEMORY") || !actual_delete_mode(conn) ||
        !verified_output(conn, request->nonce)) goto end;
    if (sqlite3_close(conn) != SQLITE_OK) goto end;
    conn = NULL;
    if (!ro_counts[0] || ro_counts[1] || ro_counts[2] || denied ||
        !absent_owned_sidecar(journal) || !absent_owned_sidecar(wal) || !absent_owned_sidecar(shm))
        goto end;
    init_msg(&tx, CC_VERIFIED, request);
    tx.flags = CC_SENTINEL_PAIR | CC_FILE_ID | CC_RO_HANDLES;
    tx.output = request->output;
    ok = report_msg(out, &tx);
end:
    if (conn) (void)sqlite3_close(conn);
    if (identity[0] && identity[0] != INVALID_HANDLE_VALUE) CloseHandle(identity[0]);
    return ok ? 0 : rejected(out, request, CC_VERIFY, SQLITE_ERROR);
}
