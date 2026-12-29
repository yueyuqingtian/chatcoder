/*
 * Synthetic-only Windows test harness for the official SQLite Online Backup API.
 * Not part of ChatCoder or any release; does not accept a source or destination.
 * Compile x64 desktop against the locked SQLite 3.55.0 amalgamation:
 *   cl /nologo /utf-8 /W4 /O2 /D_WIN32_WINNT=0x0A00 /DSQLITE_DQS=0
 *      /DSQLITE_OMIT_LOAD_EXTENSION /I<amalg-dir> sqlite-readonly-backup.c
 *      <amalg-dir>\sqlite3.c /link advapi32.lib bcrypt.lib
 * Prefer separate /W4 /WX /Zs on this file for a syntax-only check.
 * No result is valid without an isolated successful run and cross-process I/O audit.
 */
#if !defined(_WIN64) || !defined(_MSC_VER)
#error Supported only with x64 Windows MSVC
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#include <aclapi.h>
#include <sddl.h>
#include <sqlite3.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

#if SQLITE_VERSION_NUMBER != 3055000
#error This proof is locked to the reviewed SQLite 3.55.0 Windows source
#endif

#define N MAX_PATH
#define HARD_MS 25000
#define NONCE_HEX 32
#define WRITES 32
#define READONLY_NAME "chatcoder-fixture-source-ro"
#define DONE_NAME L"backup-proved.db"

static wchar_t dir[N], db[N], wal[N], shm[N], journal[N];
static wchar_t pending[N], pending_journal[N], pending_wal[N], pending_shm[N], done[N];
static char db_utf8[N * 4], pending_utf8[N * 4];
static HANDLE dirs[N], identity[3], deadline_done, target_anchor;
static FILE_ID_INFO target_id;
static DWORD ndirs;
static BOOL guards_live;
static ULONGLONG deadline;
static LONG ro_counts[3], target_opens, denied;
static sqlite3_vfs *win_vfs, read_vfs;
typedef HANDLE (WINAPI *CreateW)(LPCWSTR,DWORD,DWORD,LPSECURITY_ATTRIBUTES,DWORD,DWORD,HANDLE);
typedef BOOL (WINAPI *DeleteW)(LPCWSTR);
static CreateW original_create;
static DeleteW original_delete;

typedef struct Report {
    DWORD writes;
    DWORD checkpoints;
    DWORD errors;
    DWORD first_write_during_copy;
    int wal_frames;
    int checkpointed_frames;
    int checkpoint_progress;
} Report;

/* Keep concrete ancestors pinned without FILE_SHARE_DELETE. Reject all reparses,
 * extra link names on ordinary files, and non-local/non-NTFS volumes. */
static BOOL plain_handle(HANDLE h, int directory) {
    BY_HANDLE_FILE_INFORMATION b;
    return h != INVALID_HANDLE_VALUE && GetFileType(h) == FILE_TYPE_DISK &&
        GetFileInformationByHandle(h, &b) &&
        !(b.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_OFFLINE)) &&
        ((b.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) == directory &&
        (directory || b.nNumberOfLinks == 1);
}
static BOOL pin_dir(const wchar_t *path) {
    HANDLE h;
    if (ndirs >= N) return FALSE;
    h = CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (!plain_handle(h, 1)) {
        if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
        return FALSE;
    }
    dirs[ndirs++] = h;
    return TRUE;
}
/* Create the nonce directory with a protected DACL from the outset (no
 * inherited broad ACE, no temporary exposure). Both processes independently
 * verify owner + exact current-SID/SYSTEM ACEs on the same pinned directory.
 * The private DACL is not a sandbox for another process running as this SID. */
static BOOL private_fixture_dir(const wchar_t *path, BOOL create) {
    HANDLE token = NULL, h = INVALID_HANDLE_VALUE;
    DWORD needed = 0, i;
    PTOKEN_USER user = NULL;
    LPWSTR sid = NULL;
    PSECURITY_DESCRIPTOR supplied = NULL, observed = NULL;
    PSID owner = NULL;
    PACL acl = NULL;
    union { DWORD align; BYTE bytes[SECURITY_MAX_SID_SIZE]; } system;
    DWORD system_size = (DWORD)sizeof(system.bytes), me_count = 0, system_count = 0;
    ACL_SIZE_INFORMATION info;
    SECURITY_DESCRIPTOR_CONTROL control;
    DWORD revision = 0;
    wchar_t sddl[1024];
    SECURITY_ATTRIBUTES sa = { sizeof(SECURITY_ATTRIBUTES), NULL, FALSE };
    BOOL ok = FALSE;
    if (ndirs >= N || !OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) goto end;
    (void)GetTokenInformation(token, TokenUser, NULL, 0, &needed);
    if (!needed || needed > 4096) goto end;
    user = (PTOKEN_USER)HeapAlloc(GetProcessHeap(), 0, needed);
    if (!user || !GetTokenInformation(token, TokenUser, user, needed, &needed) ||
        !IsValidSid(user->User.Sid) || !CreateWellKnownSid(WinLocalSystemSid, NULL, system.bytes, &system_size) ||
        EqualSid(user->User.Sid, system.bytes)) goto end;
    if (create) {
        if (!ConvertSidToStringSidW(user->User.Sid, &sid) ||
            swprintf_s(sddl, 1024, L"O:%lsD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%ls)", sid, sid) < 0 ||
            !ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &supplied, NULL))
            goto end;
        sa.lpSecurityDescriptor = supplied;
        if (!CreateDirectoryW(path, &sa)) goto end;
    }
    h = CreateFileW(path, FILE_READ_ATTRIBUTES | READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (!plain_handle(h, 1) ||
        GetSecurityInfo(h, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &owner, NULL, &acl, NULL, &observed) != ERROR_SUCCESS ||
        !observed || !owner || !IsValidSid(owner) || !EqualSid(owner, user->User.Sid) ||
        !GetSecurityDescriptorControl(observed, &control, &revision) || !(control & SE_DACL_PROTECTED) ||
        !acl || !IsValidAcl(acl) || !GetAclInformation(acl, &info, sizeof(info), AclSizeInformation) ||
        info.AceCount != 2) goto end;
    for (i = 0; i < info.AceCount; ++i) {
        LPVOID item = NULL;
        ACCESS_ALLOWED_ACE *ace;
        PSID assigned;
        if (!GetAce(acl, i, &item) || !item) goto end;
        ace = (ACCESS_ALLOWED_ACE *)item;
        if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE ||
            ace->Header.AceFlags != (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) ||
            ace->Mask != FILE_ALL_ACCESS) goto end;
        assigned = &ace->SidStart;
        if (!IsValidSid(assigned)) goto end;
        if (EqualSid(assigned, user->User.Sid)) ++me_count;
        else if (EqualSid(assigned, system.bytes)) ++system_count;
        else goto end;
    }
    if (me_count != 1 || system_count != 1) goto end;
    dirs[ndirs++] = h;
    h = INVALID_HANDLE_VALUE;
    ok = TRUE;
end:
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
    if (observed) LocalFree(observed);
    if (supplied) LocalFree(supplied);
    if (sid) LocalFree(sid);
    if (user) HeapFree(GetProcessHeap(), 0, user);
    if (token) CloseHandle(token);
    return ok;
}
static BOOL same_file(HANDLE a, HANDLE b) {
    BY_HANDLE_FILE_INFORMATION x, y;
    return GetFileInformationByHandle(a, &x) && GetFileInformationByHandle(b, &y) &&
        x.dwVolumeSerialNumber == y.dwVolumeSerialNumber &&
        x.nFileIndexHigh == y.nFileIndexHigh && x.nFileIndexLow == y.nFileIndexLow;
}
static BOOL remember_sources(void) {
    const wchar_t *names[] = { db, wal, shm };
    int i;
    for (i = 0; i != 3; ++i) {
        identity[i] = CreateFileW(names[i], FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
            NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        if (!plain_handle(identity[i], 0)) return FALSE;
    }
    return TRUE;
}
static BOOL equal(const wchar_t *a, const wchar_t *b) {
    return a && b && a[0] && b[0] && CompareStringOrdinal(a, -1, b, -1, TRUE) == CSTR_EQUAL;
}
static BOOL derived(wchar_t *out, const wchar_t *base, const wchar_t *tail) {
    return swprintf_s(out, N, L"%ls%ls", base, tail) >= 0;
}
static BOOL as_utf8(char *dst, const wchar_t *s) {
    return WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, s, -1, dst, N * 4, NULL, NULL) > 0;
}
static BOOL fresh_names(const wchar_t nonce[NONCE_HEX + 1], BOOL create) {
    wchar_t temp[N], canon[N], root[4], fs[32], *p;
    DWORD len, i;
    if (nonce[NONCE_HEX] != 0) return FALSE;
    for (i = 0; i != NONCE_HEX; ++i) {
        wchar_t c = nonce[i];
        if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f'))) return FALSE;
    }
    len = GetTempPathW(N, temp);
    if (!len || len >= N) return FALSE;
    len = GetFullPathNameW(temp, N, canon, NULL);
    if (!len || len >= N || !((canon[0] >= L'A' && canon[0] <= L'Z') ||
        (canon[0] >= L'a' && canon[0] <= L'z')) || canon[1] != L':' || canon[2] != L'\\' ||
        wcspbrk(canon + 3, L":?#") != NULL) return FALSE;
    root[0] = canon[0]; root[1] = L':'; root[2] = L'\\'; root[3] = 0;
    if (GetDriveTypeW(root) != DRIVE_FIXED ||
        !GetVolumeInformationW(root, NULL, 0, NULL, NULL, NULL, fs, 32) ||
        !equal(fs, L"NTFS") || !pin_dir(root)) return FALSE;
    for (p = canon + 3; *p; ++p) {
        if (*p == L'\\') {
            if (p == canon + 3 || p[-1] == L'\\' || p[-1] == L'.' || p[-1] == L' ') return FALSE;
            *p = 0;
            if (!pin_dir(canon)) return FALSE;
            *p = L'\\';
        }
    }
    if (len < 4 || canon[len - 1] != L'\\') return FALSE;
    if (swprintf_s(dir, N, L"%lschatcoder-sqlite-proof-%ls", canon, nonce) < 0 ||
        !private_fixture_dir(dir, create) ||
        !derived(db, dir, L"\\source-fixture.db") ||
        !derived(wal, db, L"-wal") || !derived(shm, db, L"-shm") || !derived(journal, db, L"-journal") ||
        !derived(pending, dir, L"\\backup-incomplete.part") ||
        !derived(pending_journal, pending, L"-journal") ||
        !derived(pending_wal, pending, L"-wal") || !derived(pending_shm, pending, L"-shm") ||
        !derived(done, dir, L"\\" DONE_NAME)) return FALSE;
    return as_utf8(db_utf8, db) && as_utf8(pending_utf8, pending);
}
static BOOL new_file(const wchar_t *name) {
    HANDLE h = CreateFileW(name, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return FALSE;
    return CloseHandle(h);
}
/* Keep the CREATE_NEW kernel object alive across SQLite opens and publication.
 * Its FileIdInfo cannot be recycled during this run while this handle is live. */
static BOOL create_target_anchor(void) {
    target_anchor = CreateFileW(pending, GENERIC_WRITE | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    return plain_handle(target_anchor, 0) &&
        GetFileInformationByHandleEx(target_anchor, FileIdInfo, &target_id, sizeof(target_id));
}
static BOOL same_target(HANDLE h) {
    FILE_ID_INFO got;
    return target_anchor && target_anchor != INVALID_HANDLE_VALUE && plain_handle(h, 0) &&
        GetFileInformationByHandleEx(h, FileIdInfo, &got, sizeof(got)) &&
        got.VolumeSerialNumber == target_id.VolumeSerialNumber &&
        memcmp(got.FileId.Identifier, target_id.FileId.Identifier, sizeof(got.FileId.Identifier)) == 0;
}
static BOOL publish_target(void) {
    const DWORD share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    HANDLE h = INVALID_HANDLE_VALUE, final_handle = INVALID_HANDLE_VALUE;
    FILE_RENAME_INFO *rename = NULL;
    SIZE_T name_bytes = wcslen(done) * sizeof(wchar_t);
    BOOL ok = FALSE;
    if (!name_bytes || name_bytes >= sizeof(done) || !target_opens ||
        !same_target(target_anchor) || !FlushFileBuffers(target_anchor)) return FALSE;
    /* A second handle can read attributes and rename only the already verified
     * object. If the path is swapped, no rename of that replacement is issued. */
    h = CreateFileW(pending, DELETE | FILE_READ_ATTRIBUTES, share, NULL,
        OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (!same_target(h)) goto end;
    rename = (FILE_RENAME_INFO *)HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY,
        sizeof(*rename) + name_bytes);
    if (!rename) goto end;
    rename->ReplaceIfExists = FALSE;
    rename->RootDirectory = NULL;
    rename->FileNameLength = (DWORD)name_bytes;
    memcpy(rename->FileName, done, name_bytes);
    if (!SetFileInformationByHandle(h, FileRenameInfo, rename, (DWORD)(sizeof(*rename) + name_bytes)))
        goto end;
    final_handle = CreateFileW(done, FILE_READ_ATTRIBUTES, share, NULL,
        OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    ok = same_target(final_handle);
end:
    if (rename) HeapFree(GetProcessHeap(), 0, rename);
    if (final_handle != INVALID_HANDLE_VALUE) CloseHandle(final_handle);
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
    return ok;
}
static BOOL destination(const wchar_t *path) {
    return equal(path, pending) || equal(path, pending_journal) || equal(path, pending_wal) ||
        equal(path, pending_shm);
}
static BOOL matches_utf8(const char *path, const wchar_t *expected) {
    wchar_t w[N], *p;
    if (!path || !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, w, N)) return FALSE;
    for (p = w; *p; ++p) if (*p == L'/') *p = L'\\';
    return equal(w, expected);
}
static int source_index(const wchar_t *path) {
    if (equal(path, db)) return 0;
    if (equal(path, wal)) return 1;
    if (equal(path, shm)) return 2;
    return -1;
}
static HANDLE WINAPI guard_create(LPCWSTR path, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES sa,
        DWORD disposition, DWORD flags, HANDLE template_file) {
    HANDLE h;
    int i = source_index(path);
    if (i >= 0) {
        /* Standard VFS keeps every original lock, mapping and file identity.
         * The stock SHM code requests OPEN_ALWAYS even with readonly_shm=1. */
        if (access != GENERIC_READ || (flags & (FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_BACKUP_SEMANTICS)) ||
                (i != 2 && disposition != OPEN_EXISTING) ||
                (i == 2 && disposition != OPEN_EXISTING && disposition != OPEN_ALWAYS) || template_file) {
            goto block;
        }
        h = original_create(path, GENERIC_READ, share, sa, OPEN_EXISTING,
            flags | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        if (!plain_handle(h, 0) || !same_file(h, identity[i])) {
            if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
            goto block;
        }
        InterlockedIncrement(&ro_counts[i]);
        return h;
    }
    if (destination(path)) {
        BOOL main_target = equal(path, pending);
        DWORD attrs = GetFileAttributesW(path);
        if ((main_target && (disposition != OPEN_EXISTING || template_file)) ||
            (flags & FILE_FLAG_DELETE_ON_CLOSE) || (attrs != INVALID_FILE_ATTRIBUTES &&
                (attrs & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)))) goto block;
        h = original_create(path, access, share, sa, disposition, flags | FILE_FLAG_OPEN_REPARSE_POINT,
            template_file);
        if (h == INVALID_HANDLE_VALUE) return h;
        if (plain_handle(h, 0) && (!main_target || same_target(h))) {
            if (main_target) InterlockedIncrement(&target_opens);
            return h;
        }
        CloseHandle(h);
    }
block:
    InterlockedIncrement(&denied);
    SetLastError(ERROR_ACCESS_DENIED);
    return INVALID_HANDLE_VALUE;
}
static BOOL WINAPI guard_delete(LPCWSTR path) {
    if (equal(path, pending_journal) || equal(path, pending_wal) || equal(path, pending_shm)) {
        DWORD attr = GetFileAttributesW(path);
        if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_REPARSE_POINT))
            return original_delete(path);
    }
    InterlockedIncrement(&denied);
    SetLastError(ERROR_ACCESS_DENIED);
    return FALSE;
}
static int vfs_open(sqlite3_vfs *v, sqlite3_filename name, sqlite3_file *file, int flags, int *actual) {
    int rc, out = 0;
    (void)v;
    if (!name || !((matches_utf8(name, db) && (flags & SQLITE_OPEN_MAIN_DB)) ||
          (matches_utf8(name, wal) && (flags & SQLITE_OPEN_WAL)))) {
        InterlockedIncrement(&denied);
        return SQLITE_CANTOPEN;
    }
    flags &= ~(SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_DELETEONCLOSE | SQLITE_OPEN_EXCLUSIVE);
    flags |= SQLITE_OPEN_READONLY;
    rc = win_vfs->xOpen(win_vfs, name, file, flags, &out);
    if (rc == SQLITE_OK && !(out & SQLITE_OPEN_READONLY)) {
        file->pMethods->xClose(file);
        file->pMethods = NULL;
        InterlockedIncrement(&denied);
        return SQLITE_CANTOPEN;
    }
    if (actual) *actual = out;
    return rc;
}
static int vfs_delete(sqlite3_vfs *v, const char *name, int sync) {
    (void)v; (void)name; (void)sync;
    InterlockedIncrement(&denied);
    return SQLITE_IOERR_DELETE;
}
static int vfs_access(sqlite3_vfs *v, const char *name, int flags, int *out) {
    (void)v;
    if (matches_utf8(name, db) || matches_utf8(name, wal) || matches_utf8(name, shm) ||
        matches_utf8(name, journal))
        return win_vfs->xAccess(win_vfs, name, flags, out);
    *out = 0;
    InterlockedIncrement(&denied);
    return SQLITE_IOERR_ACCESS;
}
static int vfs_full(sqlite3_vfs *v, const char *name, int n, char *out) {
    int rc;
    (void)v;
    if (!matches_utf8(name, db)) return SQLITE_CANTOPEN;
    rc = win_vfs->xFullPathname(win_vfs, name, n, out);
    return rc == SQLITE_OK && matches_utf8(out, db) ? SQLITE_OK : SQLITE_CANTOPEN;
}
static BOOL install_guard(void) {
    win_vfs = sqlite3_vfs_find("win32");
    if (!win_vfs || win_vfs != sqlite3_vfs_find(NULL) || win_vfs->iVersion < 3 ||
        !win_vfs->xSetSystemCall || !win_vfs->xGetSystemCall ||
        win_vfs->xGetSystemCall(win_vfs, "CreateFileA") || win_vfs->xGetSystemCall(win_vfs, "CreateFile2") ||
        win_vfs->xGetSystemCall(win_vfs, "DeleteFileA") || win_vfs->xGetSystemCall(win_vfs, "CreateFileMappingFromApp"))
        return FALSE;
    original_create = (CreateW)win_vfs->xGetSystemCall(win_vfs, "CreateFileW");
    original_delete = (DeleteW)win_vfs->xGetSystemCall(win_vfs, "DeleteFileW");
    if (!original_create || !original_delete) return FALSE;
    if (win_vfs->xSetSystemCall(win_vfs, "CreateFileW", (sqlite3_syscall_ptr)guard_create) != SQLITE_OK)
        return FALSE;
    guards_live = TRUE;
    if (win_vfs->xSetSystemCall(win_vfs, "DeleteFileW", (sqlite3_syscall_ptr)guard_delete) != SQLITE_OK ||
        win_vfs->xGetSystemCall(win_vfs, "CreateFileW") != (sqlite3_syscall_ptr)guard_create ||
        win_vfs->xGetSystemCall(win_vfs, "DeleteFileW") != (sqlite3_syscall_ptr)guard_delete) return FALSE;
    read_vfs = *win_vfs;
    read_vfs.pNext = NULL;
    read_vfs.zName = READONLY_NAME;
    read_vfs.xOpen = vfs_open;
    read_vfs.xDelete = vfs_delete;
    read_vfs.xAccess = vfs_access;
    read_vfs.xFullPathname = vfs_full;
    read_vfs.xDlOpen = NULL;
    read_vfs.xDlError = NULL;
    read_vfs.xDlSym = NULL;
    read_vfs.xDlClose = NULL;
    return sqlite3_vfs_register(&read_vfs, 0) == SQLITE_OK;
}
static BOOL sqlite_ok(sqlite3 *x, const char *stmt) {
    return sqlite3_exec(x, stmt, NULL, NULL, NULL) == SQLITE_OK;
}
static BOOL name_uri(char *uri, size_t cap) {
    const unsigned char *p = (const unsigned char *)db_utf8;
    const char *prefix = "file:", *suffix = "?mode=ro&cache=private&readonly_shm=1";
    size_t n = strlen(prefix);
    if (cap < n + strlen(suffix) + 3) return FALSE;
    memcpy(uri, prefix, n);
    for (; *p; ++p) {
        unsigned char c = *p;
        if (n + strlen(suffix) + 4 >= cap) return FALSE;
        if (c == '\\') c = '/';
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
            (c >= '0' && c <= '9') || c == '/' || c == '-' || c == '_' || c == '.' || c == ':') {
            uri[n++] = (char)c;
        } else {
            static const char hex[] = "0123456789ABCDEF";
            uri[n++] = '%'; uri[n++] = hex[c >> 4]; uri[n++] = hex[c & 15];
        }
    }
    memcpy(uri + n, suffix, strlen(suffix) + 1);
    return TRUE;
}
static int check_deadline(void *ignored) {
    (void)ignored;
    return GetTickCount64() >= deadline;
}
static DWORD WINAPI watchdog(LPVOID ignored) {
    (void)ignored;
    if (WaitForSingleObject(deadline_done, HARD_MS) != WAIT_OBJECT_0)
        TerminateProcess(GetCurrentProcess(), 124);
    return 0;
}
static BOOL verified_output(sqlite3 *out, const wchar_t nonce[NONCE_HEX + 1]) {
    sqlite3_stmt *stmt = NULL;
    char marker[NONCE_HEX + 1];
    unsigned i;
    BOOL ok = FALSE;
    for (i = 0; i <= NONCE_HEX; ++i) marker[i] = (char)nonce[i];
    sqlite3_progress_handler(out, 64, check_deadline, NULL);
    if (sqlite3_prepare_v2(out, "PRAGMA main.quick_check", -1, &stmt, NULL) == SQLITE_OK &&
        sqlite3_step(stmt) == SQLITE_ROW && sqlite3_column_type(stmt, 0) == SQLITE_TEXT &&
        sqlite3_column_text(stmt, 0) != NULL &&
        strcmp((const char *)sqlite3_column_text(stmt, 0), "ok") == 0 &&
        sqlite3_step(stmt) == SQLITE_DONE) ok = TRUE;
    if (sqlite3_finalize(stmt) != SQLITE_OK || !ok) return FALSE;
    stmt = NULL;
    ok = sqlite3_prepare_v2(out,
        "SELECT (SELECT count(*) FROM wal_sentinel WHERE token=?1),count(*),min(step),max(step)"
        " FROM fixture WHERE id IN(1,2)", -1, &stmt, NULL) == SQLITE_OK &&
        sqlite3_bind_text(stmt, 1, marker, NONCE_HEX, SQLITE_TRANSIENT) == SQLITE_OK &&
        sqlite3_step(stmt) == SQLITE_ROW && sqlite3_column_int(stmt, 0) == 1 &&
        sqlite3_column_int(stmt, 1) == 2 && sqlite3_column_int(stmt, 2) >= 1 &&
        sqlite3_column_int(stmt, 2) == sqlite3_column_int(stmt, 3) && sqlite3_step(stmt) == SQLITE_DONE;
    return sqlite3_finalize(stmt) == SQLITE_OK && ok;
}
static BOOL pipe_read(HANDLE h, void *buf, DWORD len) {
    DWORD got;
    unsigned char *p = (unsigned char *)buf;
    while (len) {
        got = 0;
        if (!ReadFile(h, p, len, &got, NULL) || !got) return FALSE;
        len -= got; p += got;
    }
    return TRUE;
}
static BOOL pipe_write(HANDLE h, const void *buf, DWORD len) {
    DWORD sent = 0;
    return WriteFile(h, buf, len, &sent, NULL) && sent == len;
}
static int run_writer(void) {
    wchar_t nonce[NONCE_HEX + 1];
    static const wchar_t hex[] = L"0123456789abcdef";
    UCHAR bits[16];
    unsigned i;
    sqlite3 *src = NULL, *pin_read = NULL;
    sqlite3_stmt *insert = NULL;
    Report report = { 0 };
    int base_log = -1, base_ckpt = -1;
    char marker[NONCE_HEX + 1];
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE), output = GetStdHandle(STD_OUTPUT_HANDLE);
    char sign;
    int result = 1;
    if (GetFileType(input) != FILE_TYPE_PIPE || GetFileType(output) != FILE_TYPE_PIPE ||
        BCryptGenRandom(NULL, bits, (ULONG)sizeof(bits), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return 1;
    for (i = 0; i < sizeof(bits); ++i) {
        nonce[i*2] = hex[bits[i] >> 4]; nonce[i*2+1] = hex[bits[i] & 15];
    }
    nonce[NONCE_HEX] = 0;
    for (i = 0; i <= NONCE_HEX; ++i) marker[i] = (char)nonce[i];
    if (!fresh_names(nonce, TRUE) || !new_file(db) ||
        sqlite3_open_v2(db_utf8, &src, SQLITE_OPEN_READWRITE | SQLITE_OPEN_PRIVATECACHE, "win32") != SQLITE_OK ||
        !sqlite_ok(src, "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0;"
            "CREATE TABLE fixture(id INTEGER PRIMARY KEY, step INTEGER NOT NULL, pad BLOB);"
            "CREATE TABLE wal_sentinel(token TEXT PRIMARY KEY);"
            "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<512)"
            "INSERT INTO fixture SELECT x,0,zeroblob(3000) FROM n;")) goto end;
    /* Baseline: truncate-checkpoint must report a fully reset WAL. Then commit a bridge
     * frame and pin that BEFORE the sentinel is written. This is a synthetic writer-side
     * reader, not the backup connection. Passive checkpoint may backfill up to that
     * read mark, but cannot copy the later sentinel into the source main file. */
    if (sqlite3_wal_checkpoint_v2(src, "main", SQLITE_CHECKPOINT_TRUNCATE, &base_log, &base_ckpt)
            != SQLITE_OK || base_log != 0 || base_ckpt != 0 ||
        !sqlite_ok(src, "UPDATE fixture SET step=1 WHERE id=3;") ||
        sqlite3_open_v2(db_utf8, &pin_read, SQLITE_OPEN_READWRITE | SQLITE_OPEN_PRIVATECACHE, "win32")
            != SQLITE_OK || !sqlite_ok(pin_read, "BEGIN; SELECT step FROM fixture WHERE id=3;") ||
        !sqlite_ok(src, "BEGIN IMMEDIATE;") ||
        sqlite3_prepare_v2(src, "INSERT INTO wal_sentinel(token) VALUES(?1)", -1, &insert, NULL)
            != SQLITE_OK || sqlite3_bind_text(insert, 1, marker, NONCE_HEX, SQLITE_TRANSIENT)
            != SQLITE_OK || sqlite3_step(insert) != SQLITE_DONE) goto end;
    {
        int fin = sqlite3_finalize(insert);
        insert = NULL;
        if (fin != SQLITE_OK || !sqlite_ok(src, "UPDATE fixture SET step=1 WHERE id<=2; COMMIT;")) goto end;
    }
    if (!pipe_write(output, nonce, (DWORD)sizeof(nonce)) ||
        !pipe_read(input, &sign, 1) || sign != 'W') goto end;
    for (i = 0; i < WRITES; ++i) {
        /* The parent advances in tiny backup steps while these real committed
         * fixture transactions and PASSIVE checkpoints run in another process. */
        int rc, log = -1, ckpt = -1;
        if (sqlite_ok(src, "BEGIN IMMEDIATE; UPDATE fixture SET step=step+1 WHERE id<=2; COMMIT;")) {
            ++report.writes;
        } else {
            ++report.errors;
            if (!sqlite3_get_autocommit(src)) (void)sqlite_ok(src, "ROLLBACK");
        }
        rc = sqlite3_wal_checkpoint_v2(src, "main", SQLITE_CHECKPOINT_PASSIVE, &log, &ckpt);
        if (rc == SQLITE_OK && log > ckpt && ckpt > 0) {
            ++report.checkpoints;
            if (ckpt > report.checkpointed_frames) ++report.checkpoint_progress;
            report.wal_frames = log;
            report.checkpointed_frames = ckpt;
        } else if (rc != SQLITE_BUSY) ++report.errors;
        if (!i) {
            sign = 'R';
            if (!pipe_write(output, &sign, 1)) goto end;
            /* Parent must already have stepped once and may now assert overlap. */
            report.first_write_during_copy = report.writes > 0;
        }
        Sleep(9);
    }
    if (!pipe_write(output, &report, (DWORD)sizeof(report)) ||
        !pipe_read(input, &sign, 1) || sign != 'Q') goto end;
    result = 0;
end:
    if (insert) (void)sqlite3_finalize(insert);
    if (pin_read && sqlite3_close(pin_read) != SQLITE_OK) result = 1;
    if (src && sqlite3_close(src) != SQLITE_OK) result = 1;
    return result;
}
static BOOL start_writer(PROCESS_INFORMATION *result, HANDLE *input, HANDLE *output) {
    wchar_t exe[N], line[N * 2];
    DWORD n = GetModuleFileNameW(NULL, exe, N);
    HANDLE r = NULL, w = NULL, child_handles[2];
    SECURITY_ATTRIBUTES sa = { sizeof(SECURITY_ATTRIBUTES), NULL, TRUE };
    SIZE_T attr_size = 0;
    STARTUPINFOEXW si;
    BOOL ok = FALSE, initialized = FALSE;
    memset(&si, 0, sizeof(si));
    si.StartupInfo.cb = sizeof(si);
    if (!n || n >= N || swprintf_s(line, N * 2, L"\"%ls\" --fixture-writer", exe) < 0) return FALSE;
    if (!CreatePipe(&r, input, &sa, 0) || !CreatePipe(output, &w, &sa, 0) ||
        !SetHandleInformation(*input, HANDLE_FLAG_INHERIT, 0) ||
        !SetHandleInformation(*output, HANDLE_FLAG_INHERIT, 0)) goto end;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = child_handles[0] = r;
    si.StartupInfo.hStdOutput = si.StartupInfo.hStdError = child_handles[1] = w;
    (void)InitializeProcThreadAttributeList(NULL, 1, 0, &attr_size);
    if (!attr_size) goto end;
    si.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, attr_size);
    if (!si.lpAttributeList || !InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &attr_size))
        goto end;
    initialized = TRUE;
    if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            child_handles, sizeof(child_handles), NULL, NULL)) goto end;
    ok = CreateProcessW(exe, line, NULL, NULL, TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
        NULL, NULL, &si.StartupInfo, result);
end:
    if (initialized) DeleteProcThreadAttributeList(si.lpAttributeList);
    if (si.lpAttributeList) HeapFree(GetProcessHeap(), 0, si.lpAttributeList);
    if (r) CloseHandle(r);
    if (w) CloseHandle(w);
    return ok;
}
static int run_proof(void) {
    HANDLE pin = NULL, pout = NULL;
    PROCESS_INFORMATION pi = { 0 };
    wchar_t nonce[NONCE_HEX + 1];
    char uri[N * 12], sign;
    sqlite3 *src = NULL, *out = NULL;
    sqlite3_backup *backup = NULL;
    Report report;
    int rc, finish, step = 0, no_ckpt = 0;
    BOOL started = FALSE, copy_done = FALSE, ok = FALSE;
    const char *phase = "start fixture";
    if (!start_writer(&pi, &pin, &pout) || !pipe_read(pout, nonce, (DWORD)sizeof(nonce)) ||
        !fresh_names(nonce, FALSE) || !remember_sources()) goto end;
    phase = "destination and guard";
    if (!create_target_anchor() || !install_guard() || !name_uri(uri, sizeof(uri))) goto end;
    phase = "readonly source / destination open";
    if (sqlite3_open_v2(uri, &src, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_PRIVATECACHE,
            READONLY_NAME) != SQLITE_OK || sqlite3_db_readonly(src, "main") != 1 ||
        sqlite3_db_config(src, SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1, &no_ckpt) != SQLITE_OK || !no_ckpt ||
        !sqlite3_uri_boolean(sqlite3_db_filename(src, "main"), "readonly_shm", 0) ||
        sqlite3_open_v2(pending_utf8, &out, SQLITE_OPEN_READWRITE | SQLITE_OPEN_PRIVATECACHE, "win32")
            != SQLITE_OK || !sqlite_ok(out, "PRAGMA main.journal_mode=DELETE")) goto end;
    (void)sqlite3_busy_timeout(src, 0);
    (void)sqlite3_busy_timeout(out, 0);
    phase = "incremental Online Backup";
    backup = sqlite3_backup_init(out, "main", src, "main");
    if (!backup) goto end;
    do {
        rc = sqlite3_backup_step(backup, 8);
        ++step;
        if (rc == SQLITE_OK && !started) {
            sign = 'W';
            if (!pipe_write(pin, &sign, 1) || !pipe_read(pout, &sign, 1) || sign != 'R') goto end;
            started = TRUE;
        }
        if (rc == SQLITE_OK || rc == SQLITE_BUSY || rc == SQLITE_LOCKED) Sleep(2);
    } while ((rc == SQLITE_OK || rc == SQLITE_BUSY || rc == SQLITE_LOCKED) && !check_deadline(NULL));
    finish = sqlite3_backup_finish(backup);
    backup = NULL;
    if (rc != SQLITE_DONE || finish != SQLITE_OK || !started || check_deadline(NULL)) goto end;
    copy_done = TRUE;
    phase = "target-only quick_check / uncheckpointed sentinel and pair";
    if (!verified_output(out, nonce)) goto end;
    if (sqlite3_close(out) != SQLITE_OK) goto end;
    out = NULL;
    if (sqlite3_close(src) != SQLITE_OK) goto end;
    src = NULL;
    phase = "observed handles and concurrent activity";
    if (!pipe_read(pout, &report, (DWORD)sizeof(report)) || report.errors ||
        !report.first_write_during_copy || report.writes < 2 || !report.checkpoints ||
        report.checkpoint_progress < 1 || report.wal_frames <= report.checkpointed_frames ||
        denied || !ro_counts[0] || !ro_counts[1] || !ro_counts[2] || step < 2) goto end;
    for (rc = 0; rc < 3; ++rc) {
        CloseHandle(identity[rc]);
        identity[rc] = INVALID_HANDLE_VALUE;
    }
    sign = 'Q';
    {
        DWORD exit_code = 1;
        if (!pipe_write(pin, &sign, 1) || WaitForSingleObject(pi.hProcess, 3000) != WAIT_OBJECT_0 ||
            !GetExitCodeProcess(pi.hProcess, &exit_code) || exit_code != 0) goto end;
    }
    phase = "verified single-file promotion";
    if (check_deadline(NULL) || GetFileAttributesW(pending_journal) != INVALID_FILE_ATTRIBUTES ||
        GetFileAttributesW(pending_wal) != INVALID_FILE_ATTRIBUTES ||
        GetFileAttributesW(pending_shm) != INVALID_FILE_ATTRIBUTES ||
        !publish_target()) goto end;
    ok = TRUE;
    wprintf(L"SYNTHETIC_ONLY done=%ls source_ro_opens=%ld,%ld,%ld denied=%ld backup_steps=%d writes=%lu checkpoints=%lu wal_frames=%d backfilled=%d checkpoint_progress=%d baseline_truncate=ok sentinel_and_pair=ok private_dacl=ok target_fileid=ok target_opens=%ld\n",
        done, ro_counts[0], ro_counts[1], ro_counts[2], denied, step, report.writes, report.checkpoints,
        report.wal_frames, report.checkpointed_frames, report.checkpoint_progress, target_opens);
end:
    if (backup) (void)sqlite3_backup_finish(backup);
    if (out) (void)sqlite3_close(out);
    if (src) (void)sqlite3_close(src);
    if (guards_live) {
        (void)sqlite3_vfs_unregister(&read_vfs);
        (void)win_vfs->xSetSystemCall(win_vfs, "DeleteFileW", (sqlite3_syscall_ptr)original_delete);
        (void)win_vfs->xSetSystemCall(win_vfs, "CreateFileW", (sqlite3_syscall_ptr)original_create);
    }
    for (rc = 0; rc < 3; ++rc)
        if (identity[rc] && identity[rc] != INVALID_HANDLE_VALUE) CloseHandle(identity[rc]);
    if (pin) CloseHandle(pin);
    if (pout) CloseHandle(pout);
    if (target_anchor && target_anchor != INVALID_HANDLE_VALUE) CloseHandle(target_anchor);
    if (pi.hThread) CloseHandle(pi.hThread);
    if (pi.hProcess) CloseHandle(pi.hProcess);
    if (!ok) fprintf(stderr, "HOLD synthetic proof: %s (copy_done=%d, denied=%ld)\n",
        phase, (int)copy_done, denied);
    return ok ? 0 : 1;
}
int wmain(int argc, wchar_t **argv) {
    HANDLE thread;
    int rc;
    if ((argc != 1 && (argc != 2 || wcscmp(argv[1], L"--fixture-writer") != 0)) ||
        sqlite3_libversion_number() != 3055000 || strcmp(sqlite3_sourceid(), SQLITE_SOURCE_ID) != 0 ||
        sqlite3_initialize() != SQLITE_OK) return 2;
    deadline_done = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!deadline_done) return 2;
    deadline = GetTickCount64() + HARD_MS;
    thread = CreateThread(NULL, 0, watchdog, NULL, 0, NULL);
    if (!thread) return 2;
    rc = (argc == 2) ? run_writer() : run_proof();
    while (ndirs) CloseHandle(dirs[--ndirs]);
    SetEvent(deadline_done);
    (void)WaitForSingleObject(thread, INFINITE);
    CloseHandle(thread);
    CloseHandle(deadline_done);
    return rc;
}
