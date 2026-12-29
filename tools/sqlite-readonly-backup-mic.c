/*
 * Isolated Windows MIC proof, phase 1. No SQLite, production paths, accounts,
 * system configuration, privileges, or user-configurable inputs. This program
 * is never a product entry point. Build it only in a fresh local NTFS directory
 * whose final name starts ".pack-chatcoder-dec22-sqlite-mic-".
 *
 *   cl /nologo /W4 /WX /O2 /utf-8 /D_WIN32_WINNT=0x0A00
 *      sqlite-readonly-backup-mic.c /link advapi32.lib bcrypt.lib
 * The only public opt-in is --synthetic-mic-proof. The internal worker needs
 * fresh launcher pipes and corresponding same-run FileIDs; no path arguments.
 *
 * Pass proves only that the tested Windows token and fixture labels blocked
 * these OS operations. A shared Win32 byte lock is NOT a SQLite WAL proof or
 * a continuous file I/O audit. The separate SQLite proof source is unchanged.
 */
#if !defined(_WIN64) || !defined(_MSC_VER)
#error This isolated proof needs Windows x64 MSVC
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <bcrypt.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>
#include <string.h>

#define N MAX_PATH
#define NONCE_CHARS 32
#define BUDGET_MS 25000
#define TAG 0x4d494331UL
#define FILE_SHARE_ALL (FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE)
enum { SRC_DIR, DST_DIR, SRC_READ, SRC_DELETE, OBJECT_COUNT };
enum { BOOT = 0, LOW_READY, COMMAND_CONSUMED, REPORTED };
static const char medium_data[] = "CC_MIC_MEDIUM_FIXTURE_V1";
static const char low_data[] = "CC_MIC_LOW_FIXTURE_V1";
static wchar_t exe[N], base[N], source[N], target[N], source_read[N], source_delete[N];
static wchar_t source_new[N], medium_control[N], low_out[N];
static HANDLE pins[N], finish_event;
static size_t pin_count;
static volatile LONG stage;

typedef struct {
    LUID id;
    DWORD rid;
    DWORD policy;
    DWORD virtualization;
    DWORD ui_access;
} TokenProof;
typedef struct {
    DWORD tag, pid;
    TokenProof token;
} Ready;
typedef struct {
    DWORD tag;
    wchar_t nonce[NONCE_CHARS + 1];
    FILE_ID_INFO files[OBJECT_COUNT];
} Request;
typedef struct {
    DWORD tag, pid, failure;
    DWORD write_error, create_error, delete_error, section_error, map_error;
    DWORD read_map, shared_lock, low_write;
    FILE_ID_INFO result;
} Report;

static BOOL advance(LONG from, LONG to) {
    return InterlockedCompareExchange(&stage, to, from) == from;
}
static BOOL same_luid(LUID a, LUID b) {
    return a.LowPart == b.LowPart && a.HighPart == b.HighPart;
}
static BOOL same_id(const FILE_ID_INFO *a, const FILE_ID_INFO *b) {
    return a->VolumeSerialNumber == b->VolumeSerialNumber &&
        memcmp(a->FileId.Identifier, b->FileId.Identifier, sizeof(a->FileId.Identifier)) == 0;
}
static BOOL pin_id(HANDLE h, BOOL dir, FILE_ID_INFO *id) {
    BY_HANDLE_FILE_INFORMATION info;
    return h != INVALID_HANDLE_VALUE && GetFileType(h) == FILE_TYPE_DISK &&
        GetFileInformationByHandle(h, &info) &&
        !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_OFFLINE)) &&
        ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) == dir &&
        (dir || info.nNumberOfLinks == 1) &&
        GetFileInformationByHandleEx(h, FileIdInfo, id, sizeof(*id));
}
static BOOL append(wchar_t *out, const wchar_t *root, const wchar_t *part) {
    return swprintf_s(out, N, L"%ls%ls", root, part) >= 0;
}
static BOOL tag_dirs(void) {
    wchar_t drive[4], fs[32], *last, *p;
    DWORD n = GetModuleFileNameW(NULL, exe, N);
    const wchar_t prefix[] = L".pack-chatcoder-dec22-sqlite-mic-";
    if (!n || n >= N || !((exe[0] >= L'A' && exe[0] <= L'Z') ||
        (exe[0] >= L'a' && exe[0] <= L'z')) || exe[1] != L':' || exe[2] != L'\\') return FALSE;
    if (wcscpy_s(base, N, exe)) return FALSE;
    last = wcsrchr(base, L'\\');
    if (!last || last <= base + 2) return FALSE;
    *last = 0;
    last = wcsrchr(base, L'\\');
    if (!last || wcsncmp(last + 1, prefix, _countof(prefix) - 1) != 0) return FALSE;
    p = last + _countof(prefix);
    if (!*p || wcslen(p) > 48 || wcslen(base) > N - 90) return FALSE;
    for (; *p; ++p)
        if (!((*p >= L'a' && *p <= L'z') || (*p >= L'0' && *p <= L'9') || *p == L'-')) return FALSE;
    drive[0] = base[0]; drive[1] = L':'; drive[2] = L'\\'; drive[3] = 0;
    if (GetDriveTypeW(drive) != DRIVE_FIXED ||
        !GetVolumeInformationW(drive, NULL, 0, NULL, NULL, NULL, fs, _countof(fs)) ||
        CompareStringOrdinal(fs, -1, L"NTFS", -1, TRUE) != CSTR_EQUAL) return FALSE;
    {
        HANDLE h = CreateFileW(drive, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
            NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
        FILE_ID_INFO id;
        if (!pin_id(h, TRUE, &id)) {
            if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
            return FALSE;
        }
        pins[pin_count++] = h;
    }
    for (p = base + 3; ; ++p) {
        if (*p == L'\\' || *p == 0) {
            wchar_t save = *p;
            HANDLE h;
            FILE_ID_INFO id;
            if (p == base + 3 || p[-1] == L'\\' || p[-1] == L'.' || p[-1] == L' ' ||
                pin_count >= _countof(pins)) return FALSE;
            *p = 0;
            h = CreateFileW(base, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
                NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
            *p = save;
            if (!pin_id(h, TRUE, &id)) {
                if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
                return FALSE;
            }
            pins[pin_count++] = h;
            if (!save) break;
        } else if (*p == L':' || *p == L'/' || *p == L'?') return FALSE;
    }
    return TRUE;
}
static BOOL paths(const wchar_t nonce[NONCE_CHARS + 1]) {
    unsigned i;
    if (nonce[NONCE_CHARS]) return FALSE;
    for (i = 0; i < NONCE_CHARS; ++i) {
        wchar_t c = nonce[i];
        if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f'))) return FALSE;
    }
    return swprintf_s(source, N, L"%ls\\source-medium-%ls", base, nonce) >= 0 &&
        swprintf_s(target, N, L"%ls\\target-low-%ls", base, nonce) >= 0 &&
        append(source_read, source, L"\\source-read.bin") &&
        append(source_delete, source, L"\\source-delete-must-deny.bin") &&
        append(source_new, source, L"\\source-create-must-deny.bin") &&
        append(medium_control, source, L"\\medium-positive-create.bin") &&
        append(low_out, target, L"\\low-positive.bin");
}
static BOOL token_proof(HANDLE h, TokenProof *proof) {
    union { void *align; BYTE bytes[1024]; } b;
    TOKEN_STATISTICS stats;
    TOKEN_MANDATORY_POLICY policy;
    PTOKEN_MANDATORY_LABEL label = (PTOKEN_MANDATORY_LABEL)b.bytes;
    DWORD n = 0;
    UCHAR parts;
    const SID_IDENTIFIER_AUTHORITY integrity_authority = SECURITY_MANDATORY_LABEL_AUTHORITY;
    if (!GetTokenInformation(h, TokenStatistics, &stats, sizeof(stats), &n) ||
        stats.TokenType != TokenPrimary ||
        !GetTokenInformation(h, TokenIntegrityLevel, b.bytes, sizeof(b.bytes), &n) ||
        !IsValidSid(label->Label.Sid) || !(label->Label.Attributes & SE_GROUP_INTEGRITY) ||
        !GetTokenInformation(h, TokenMandatoryPolicy, &policy, sizeof(policy), &n) ||
        !GetTokenInformation(h, TokenVirtualizationEnabled, &proof->virtualization, sizeof(DWORD), &n) ||
        !GetTokenInformation(h, TokenUIAccess, &proof->ui_access, sizeof(DWORD), &n)) return FALSE;
    parts = *GetSidSubAuthorityCount(label->Label.Sid);
    if (parts != 1 || memcmp(GetSidIdentifierAuthority(label->Label.Sid)->Value,
        integrity_authority.Value, sizeof(integrity_authority.Value)) != 0) return FALSE;
    proof->id = stats.TokenId;
    proof->rid = *GetSidSubAuthority(label->Label.Sid, 0);
    proof->policy = policy.Policy;
    return (proof->policy & TOKEN_MANDATORY_POLICY_NO_WRITE_UP) != 0 &&
        !proof->virtualization && !proof->ui_access;
}
static BOOL drop_this_worker(TokenProof *observed_low) {
    HANDLE token = NULL, thread_token = NULL;
    struct { TOKEN_MANDATORY_LABEL label; BYTE sid[SECURITY_MAX_SID_SIZE]; } low = { 0 };
    TokenProof start;
    DWORD sid_size = (DWORD)sizeof(low.sid);
    BOOL ok = FALSE;
    if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &thread_token)) {
        CloseHandle(thread_token);
        return FALSE;
    }
    if (GetLastError() != ERROR_NO_TOKEN ||
        !OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_DEFAULT, &token))
        return FALSE;
    if (!token_proof(token, &start) || start.rid != SECURITY_MANDATORY_MEDIUM_RID ||
        !CreateWellKnownSid(WinLowLabelSid, NULL, low.sid, &sid_size)) goto end;
    low.label.Label.Sid = low.sid;
    low.label.Label.Attributes = SE_GROUP_INTEGRITY | SE_GROUP_INTEGRITY_ENABLED;
    if (!SetTokenInformation(token, TokenIntegrityLevel, &low, (DWORD)sizeof(low.label) + sid_size))
        goto end;
    /* No high-access token handles from the parent or previous access survive. */
    CloseHandle(token);
    token = NULL;
    ok = OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) &&
        token_proof(token, observed_low) && observed_low->rid == SECURITY_MANDATORY_LOW_RID &&
        same_luid(start.id, observed_low->id);
end:
    if (token) CloseHandle(token);
    return ok;
}
static PTOKEN_USER current_user(void) {
    HANDLE token;
    DWORD n = 0;
    PTOKEN_USER u = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return NULL;
    (void)GetTokenInformation(token, TokenUser, NULL, 0, &n);
    if (n && n <= 4096) {
        u = HeapAlloc(GetProcessHeap(), 0, n);
        if (u && (!GetTokenInformation(token, TokenUser, u, n, &n) || !IsValidSid(u->User.Sid))) {
            HeapFree(GetProcessHeap(), 0, u);
            u = NULL;
        }
    }
    CloseHandle(token);
    return u;
}
static BOOL root_create(const wchar_t *path, PSID user, BOOL low) {
    LPWSTR sid = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    SECURITY_ATTRIBUTES sa = { sizeof(SECURITY_ATTRIBUTES), NULL, FALSE };
    wchar_t formula[1024];
    BOOL ok = FALSE;
    if (!ConvertSidToStringSidW(user, &sid) ||
        swprintf_s(formula, _countof(formula),
            L"O:%lsD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%ls)S:(ML;OICI;NW;;;%ls)",
            sid, sid, low ? L"LW" : L"ME") < 0 ||
        !ConvertStringSecurityDescriptorToSecurityDescriptorW(formula, SDDL_REVISION_1, &sd, NULL))
        goto end;
    sa.lpSecurityDescriptor = sd;
    ok = CreateDirectoryW(path, &sa);
end:
    if (sd) LocalFree(sd);
    if (sid) LocalFree(sid);
    return ok;
}
static BOOL verify_label(HANDLE h, PSID user, BOOL dir, BOOL low, FILE_ID_INFO *id) {
    PSECURITY_DESCRIPTOR sd = NULL;
    PSID owner = NULL;
    PACL dacl = NULL, label = NULL;
    ACL_SIZE_INFORMATION a;
    SECURITY_DESCRIPTOR_CONTROL flags;
    DWORD n = 0, i, own_ace = 0, sys_ace = 0, label_count = 0;
    union { DWORD align; BYTE bytes[SECURITY_MAX_SID_SIZE]; } sys, expected;
    DWORD size_sys = (DWORD)sizeof(sys.bytes), size_il = (DWORD)sizeof(expected.bytes);
    BOOL ok = FALSE;
    if (!pin_id(h, dir, id) ||
        !CreateWellKnownSid(WinLocalSystemSid, NULL, sys.bytes, &size_sys) ||
        !CreateWellKnownSid(low ? WinLowLabelSid : WinMediumLabelSid, NULL, expected.bytes, &size_il) ||
        GetSecurityInfo(h, SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
            &owner, NULL, &dacl, &label, &sd) != ERROR_SUCCESS ||
        !sd || !owner || !IsValidSid(owner) || !EqualSid(owner, user) ||
        !GetSecurityDescriptorControl(sd, &flags, &n) ||
        (dir && !(flags & SE_DACL_PROTECTED)) ||
        !dacl || !IsValidAcl(dacl) || !GetAclInformation(dacl, &a, sizeof(a), AclSizeInformation) ||
        a.AceCount != 2) goto end;
    for (i = 0; i != a.AceCount; ++i) {
        ACCESS_ALLOWED_ACE *ace;
        LPVOID entry = NULL;
        if (!GetAce(dacl, i, &entry) || !entry) goto end;
        ace = (ACCESS_ALLOWED_ACE *)entry;
        if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE ||
            (ace->Header.AceFlags & INHERIT_ONLY_ACE) || ace->Mask != FILE_ALL_ACCESS ||
            !IsValidSid(&ace->SidStart)) goto end;
        if (EqualSid(&ace->SidStart, user)) ++own_ace;
        else if (EqualSid(&ace->SidStart, sys.bytes)) ++sys_ace;
        else goto end;
    }
    if (own_ace != 1 || sys_ace != 1 || !label || !IsValidAcl(label) ||
        !GetAclInformation(label, &a, sizeof(a), AclSizeInformation)) goto end;
    for (i = 0; i != a.AceCount; ++i) {
        SYSTEM_MANDATORY_LABEL_ACE *ace;
        LPVOID entry = NULL;
        if (!GetAce(label, i, &entry) || !entry) goto end;
        ace = (SYSTEM_MANDATORY_LABEL_ACE *)entry;
        if (ace->Header.AceType != SYSTEM_MANDATORY_LABEL_ACE_TYPE) continue;
        if ((ace->Header.AceFlags & INHERIT_ONLY_ACE) ||
            ace->Mask != SYSTEM_MANDATORY_LABEL_NO_WRITE_UP ||
            !IsValidSid(&ace->SidStart) || !EqualSid(&ace->SidStart, expected.bytes)) goto end;
        ++label_count;
    }
    ok = label_count == 1;
end:
    if (sd) LocalFree(sd);
    return ok;
}
static HANDLE labeled_existing(const wchar_t *path, PSID user, BOOL dir, BOOL low, FILE_ID_INFO *id) {
    HANDLE h = CreateFileW(path, READ_CONTROL | FILE_READ_ATTRIBUTES,
        dir ? FILE_SHARE_READ | FILE_SHARE_WRITE : FILE_SHARE_ALL, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT | (dir ? FILE_FLAG_BACKUP_SEMANTICS : 0), NULL);
    if (verify_label(h, user, dir, low, id)) return h;
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
    return INVALID_HANDLE_VALUE;
}
static BOOL pipe_read(HANDLE h, void *buf, DWORD n) {
    BYTE *out = buf;
    while (n) {
        DWORD used = 0;
        if (!ReadFile(h, out, n, &used, NULL) || !used) return FALSE;
        n -= used; out += used;
    }
    return TRUE;
}
static BOOL pipe_write(HANDLE h, const void *buf, DWORD n) {
    DWORD used = 0;
    return WriteFile(h, buf, n, &used, NULL) && used == n;
}
static BOOL write_fixture(const wchar_t *path, const char *data, DWORD count) {
    HANDLE h = CreateFileW(path, GENERIC_WRITE, FILE_SHARE_ALL, NULL, CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    BOOL ok;
    if (h == INVALID_HANDLE_VALUE) return FALSE;
    ok = pipe_write(h, data, count) && FlushFileBuffers(h);
    CloseHandle(h);
    return ok;
}
static BOOL path_missing(const wchar_t *path) {
    if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return FALSE;
    return GetLastError() == ERROR_FILE_NOT_FOUND;
}
static DWORD write_open_error(const wchar_t *path, DWORD desired, DWORD how) {
    HANDLE h = CreateFileW(path, desired, FILE_SHARE_ALL, NULL, how,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (h == INVALID_HANDLE_VALUE) return GetLastError();
    CloseHandle(h);
    return ERROR_SUCCESS;
}
static BOOL source_marker(const wchar_t *path, const FILE_ID_INFO *expected) {
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_ALL, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    FILE_ID_INFO id;
    char bytes[sizeof(medium_data)];
    BOOL ok = pin_id(h, FALSE, &id) && same_id(&id, expected) &&
        pipe_read(h, bytes, sizeof(bytes)) && memcmp(bytes, medium_data, sizeof(bytes)) == 0;
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
    return ok;
}
static int run_worker(void) {
    Request cmd;
    Report out = { 0 };
    Ready ready = { 0 };
    PTOKEN_USER user = NULL;
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE), output = GetStdHandle(STD_OUTPUT_HANDLE);
    HANDLE files[OBJECT_COUNT] = { 0 }, ro = INVALID_HANDLE_VALUE, section = NULL, writable = NULL;
    LPVOID view = NULL;
    const wchar_t *items[] = { source, target, source_read, source_delete };
    FILE_ID_INFO id;
    OVERLAPPED lock = { 0 };
    unsigned i;
    BOOL ok = FALSE;
    /* Remain pure startup before this: an untrusted/manual launch has no
     * parent pipes and cannot expose a path, even before the IL lowering. */
    if (GetFileType(input) != FILE_TYPE_PIPE || GetFileType(output) != FILE_TYPE_PIPE ||
        !drop_this_worker(&ready.token) || !advance(BOOT, LOW_READY)) return 1;
    ready.tag = TAG;
    ready.pid = GetCurrentProcessId();
    if (!pipe_write(output, &ready, sizeof(ready)) ||
        !pipe_read(input, &cmd, sizeof(cmd)) || cmd.tag != TAG ||
        !advance(LOW_READY, COMMAND_CONSUMED)) return 2;
    out.tag = TAG;
    out.pid = ready.pid;
    out.failure = 10;
    if (!tag_dirs() || !paths(cmd.nonce) || !(user = current_user())) goto end;
    for (i = 0; i != OBJECT_COUNT; ++i) {
        files[i] = labeled_existing(items[i], user->User.Sid, i <= DST_DIR, i == DST_DIR, &id);
        if (files[i] == INVALID_HANDLE_VALUE || !same_id(&id, &cmd.files[i])) goto end;
    }
    out.failure = 11;
    if (!path_missing(source_new)) goto end;
    out.write_error = write_open_error(source_read, FILE_WRITE_DATA, OPEN_EXISTING);
    out.create_error = write_open_error(source_new, GENERIC_WRITE, CREATE_NEW);
    if (DeleteFileW(source_delete)) out.delete_error = ERROR_SUCCESS;
    else out.delete_error = GetLastError();
    if (out.write_error != ERROR_ACCESS_DENIED || out.create_error != ERROR_ACCESS_DENIED ||
        out.delete_error != ERROR_ACCESS_DENIED) goto end;
    out.failure = 12;
    ro = CreateFileW(source_read, GENERIC_READ, FILE_SHARE_ALL, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (!pin_id(ro, FALSE, &id) || !same_id(&id, &cmd.files[SRC_READ])) goto end;
    writable = CreateFileMappingW(ro, NULL, PAGE_READWRITE, 0, 0, NULL);
    if (writable) goto end;
    out.section_error = GetLastError();
    if (out.section_error != ERROR_ACCESS_DENIED) goto end;
    section = CreateFileMappingW(ro, NULL, PAGE_READONLY, 0, 0, NULL);
    if (!section) goto end;
    view = MapViewOfFile(section, FILE_MAP_WRITE, 0, 0, 0);
    if (view) goto end;
    out.map_error = GetLastError();
    if (out.map_error != ERROR_ACCESS_DENIED) goto end;
    view = MapViewOfFile(section, FILE_MAP_READ, 0, 0, sizeof(medium_data));
    if (!view || memcmp(view, medium_data, sizeof(medium_data)) != 0) goto end;
    out.read_map = 1;
    lock.Offset = 2048; /* Synthetic file only; never SQLite lock-byte layout. */
    if (!LockFileEx(ro, LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &lock) ||
        !UnlockFileEx(ro, 0, 1, 0, &lock)) goto end;
    out.shared_lock = 1;
    out.failure = 13;
    if (!write_fixture(low_out, low_data, sizeof(low_data))) goto end;
    {
        HANDLE h = labeled_existing(low_out, user->User.Sid, FALSE, TRUE, &out.result);
        if (h == INVALID_HANDLE_VALUE) goto end;
        CloseHandle(h);
    }
    out.low_write = 1;
    out.failure = 0;
    ok = TRUE;
end:
    if (view) UnmapViewOfFile(view);
    if (section) CloseHandle(section);
    if (writable) CloseHandle(writable);
    if (ro != INVALID_HANDLE_VALUE) CloseHandle(ro);
    for (i = 0; i != OBJECT_COUNT; ++i)
        if (files[i] && files[i] != INVALID_HANDLE_VALUE) CloseHandle(files[i]);
    if (user) HeapFree(GetProcessHeap(), 0, user);
    if (!advance(COMMAND_CONSUMED, REPORTED) || !pipe_write(output, &out, sizeof(out))) return 3;
    return ok ? 0 : 1;
}
static BOOL spawn_suspended(PROCESS_INFORMATION *proc, HANDLE *to_child, HANDLE *from_child) {
    STARTUPINFOEXW info;
    SECURITY_ATTRIBUTES sa = { sizeof(SECURITY_ATTRIBUTES), NULL, TRUE };
    HANDLE in_read = NULL, out_write = NULL, list[2];
    SIZE_T n = 0;
    BOOL initialized = FALSE, ok = FALSE;
    wchar_t line[N * 2];
    memset(&info, 0, sizeof(info));
    info.StartupInfo.cb = sizeof(info);
    if (swprintf_s(line, _countof(line), L"\"%ls\" --synthetic-worker", exe) < 0 ||
        !CreatePipe(&in_read, to_child, &sa, 0) || !CreatePipe(from_child, &out_write, &sa, 0) ||
        !SetHandleInformation(*to_child, HANDLE_FLAG_INHERIT, 0) ||
        !SetHandleInformation(*from_child, HANDLE_FLAG_INHERIT, 0)) goto end;
    list[0] = info.StartupInfo.hStdInput = in_read;
    list[1] = info.StartupInfo.hStdOutput = info.StartupInfo.hStdError = out_write;
    info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    (void)InitializeProcThreadAttributeList(NULL, 1, 0, &n);
    if (!n) goto end;
    info.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, n);
    if (!info.lpAttributeList || !InitializeProcThreadAttributeList(info.lpAttributeList, 1, 0, &n))
        goto end;
    initialized = TRUE;
    if (!UpdateProcThreadAttribute(info.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            list, sizeof(list), NULL, NULL)) goto end;
    ok = CreateProcessW(exe, line, NULL, NULL, TRUE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED,
        NULL, base, &info.StartupInfo, proc);
end:
    if (initialized) DeleteProcThreadAttributeList(info.lpAttributeList);
    if (info.lpAttributeList) HeapFree(GetProcessHeap(), 0, info.lpAttributeList);
    if (in_read) CloseHandle(in_read);
    if (out_write) CloseHandle(out_write);
    return ok;
}
static BOOL new_nonce(wchar_t out[NONCE_CHARS + 1]) {
    BYTE b[NONCE_CHARS / 2];
    static const wchar_t hex[] = L"0123456789abcdef";
    unsigned i;
    if (BCryptGenRandom(NULL, b, sizeof(b), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return FALSE;
    for (i = 0; i < _countof(b); ++i) {
        out[i * 2] = hex[b[i] >> 4]; out[i * 2 + 1] = hex[b[i] & 15];
    }
    out[NONCE_CHARS] = 0;
    return TRUE;
}
static BOOL medium_positive_controls(void) {
    HANDLE existing = CreateFileW(source_read, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_ALL,
        NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    HANDLE section = NULL;
    BOOL ok = FALSE;
    if (existing == INVALID_HANDLE_VALUE) return FALSE;
    section = CreateFileMappingW(existing, NULL, PAGE_READWRITE, 0, 0, NULL);
    ok = section && write_open_error(source_delete, DELETE, OPEN_EXISTING) == ERROR_SUCCESS &&
        write_fixture(medium_control, medium_data, sizeof(medium_data));
    if (section) CloseHandle(section);
    CloseHandle(existing);
    return ok;
}
static int run_parent(void) {
    HANDLE self = NULL, worker_token = NULL, job = NULL, tx = NULL, rx = NULL;
    HANDLE files[OBJECT_COUNT] = { 0 };
    BOOL assigned = FALSE, ok = FALSE;
    PROCESS_INFORMATION p = { 0 };
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION lim = { 0 };
    PTOKEN_USER user = NULL;
    Request cmd = { 0 };
    Ready ready = { 0 };
    Report report = { 0 };
    TokenProof me, before, actual, self_after;
    FILE_ID_INFO id;
    const wchar_t *items[] = { source, target, source_read, source_delete };
    unsigned i;
    DWORD code, win_error = 0;
    const char *where = "launcher medium / local private fixture";
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &self) || !token_proof(self, &me) ||
        me.rid != SECURITY_MANDATORY_MEDIUM_RID || !tag_dirs() ||
        !new_nonce(cmd.nonce) || !paths(cmd.nonce) || !(user = current_user())) goto end;
    if (!root_create(source, user->User.Sid, FALSE) || !root_create(target, user->User.Sid, TRUE) ||
        !write_fixture(source_read, medium_data, sizeof(medium_data)) ||
        !write_fixture(source_delete, medium_data, sizeof(medium_data)) || !medium_positive_controls())
        goto end;
    where = "medium/low exact label, owner, DACL and FileID attest";
    for (i = 0; i != OBJECT_COUNT; ++i) {
        files[i] = labeled_existing(items[i], user->User.Sid, i <= DST_DIR, i == DST_DIR, &cmd.files[i]);
        if (files[i] == INVALID_HANDLE_VALUE) goto end;
    }
    where = "single-worker job and suspended primary-token identity";
    job = CreateJobObjectW(NULL, NULL);
    lim.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    lim.BasicLimitInformation.ActiveProcessLimit = 1;
    if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &lim, sizeof(lim)) ||
        !spawn_suspended(&p, &tx, &rx) || !AssignProcessToJobObject(job, p.hProcess)) goto end;
    assigned = TRUE;
    if (!OpenProcessToken(p.hProcess, TOKEN_QUERY, &worker_token) || !token_proof(worker_token, &before) ||
        same_luid(me.id, before.id) || before.rid != SECURITY_MANDATORY_MEDIUM_RID ||
        ResumeThread(p.hThread) != 1) goto end;
    where = "out-of-process Low/NW token check";
    if (!pipe_read(rx, &ready, sizeof(ready)) || ready.tag != TAG ||
        ready.pid != GetProcessId(p.hProcess) || !token_proof(worker_token, &actual) ||
        actual.rid != SECURITY_MANDATORY_LOW_RID || ready.token.rid != actual.rid ||
        ready.token.policy != actual.policy || !same_luid(actual.id, before.id) ||
        !same_luid(actual.id, ready.token.id) || !token_proof(self, &self_after) ||
        self_after.rid != SECURITY_MANDATORY_MEDIUM_RID || !same_luid(self_after.id, me.id) ||
        !advance(BOOT, LOW_READY)) goto end;
    where = "native negative/positive operations";
    cmd.tag = TAG;
    if (!advance(LOW_READY, COMMAND_CONSUMED) || !pipe_write(tx, &cmd, sizeof(cmd)) ||
        !pipe_read(rx, &report, sizeof(report)) || report.tag != TAG || report.pid != ready.pid ||
        WaitForSingleObject(p.hProcess, 3000) != WAIT_OBJECT_0 || !GetExitCodeProcess(p.hProcess, &code) ||
        code || report.failure || report.write_error != ERROR_ACCESS_DENIED ||
        report.create_error != ERROR_ACCESS_DENIED || report.delete_error != ERROR_ACCESS_DENIED ||
        report.section_error != ERROR_ACCESS_DENIED || report.map_error != ERROR_ACCESS_DENIED ||
        !report.read_map || !report.shared_lock || !report.low_write) goto end;
    where = "medium source unchanged and Low output actual identity/marker";
    if (!path_missing(source_new) || !source_marker(source_read, &cmd.files[SRC_READ]) ||
        !source_marker(source_delete, &cmd.files[SRC_DELETE])) goto end;
    {
        char bytes[sizeof(low_data)];
        HANDLE h = CreateFileW(low_out, GENERIC_READ | READ_CONTROL, FILE_SHARE_ALL,
            NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        if (h == INVALID_HANDLE_VALUE) goto end;
        ok = verify_label(h, user->User.Sid, FALSE, TRUE, &id) && same_id(&id, &report.result) &&
            pipe_read(h, bytes, sizeof(bytes)) && memcmp(bytes, low_data, sizeof(bytes)) == 0;
        CloseHandle(h);
        if (!ok) goto end;
    }
    ok = advance(COMMAND_CONSUMED, REPORTED);
end:
    win_error = GetLastError();
    if (tx) CloseHandle(tx);
    if (rx) CloseHandle(rx);
    if (p.hProcess && !assigned) TerminateProcess(p.hProcess, 125); /* Only our still-suspended child. */
    if (job) CloseHandle(job);
    if (p.hThread) CloseHandle(p.hThread);
    if (p.hProcess) CloseHandle(p.hProcess);
    if (self) CloseHandle(self);
    if (worker_token) CloseHandle(worker_token);
    for (i = 0; i != OBJECT_COUNT; ++i)
        if (files[i] && files[i] != INVALID_HANDLE_VALUE) CloseHandle(files[i]);
    if (user) HeapFree(GetProcessHeap(), 0, user);
    if (ok) {
        printf("SYNTHETIC_MIC_PASS token_low_nw=1 parent_medium=1 exact_labels_and_fileid=1 "
            "write=%lu create=%lu delete=%lu write_section=%lu write_map=%lu ro_map=%lu shared_lock=%lu low_write=%lu source_unchanged=1\n",
            report.write_error, report.create_error, report.delete_error, report.section_error,
            report.map_error, report.read_map, report.shared_lock, report.low_write);
    } else {
        fprintf(stderr, "HOLD synthetic MIC: %s (last_os_error=%lu worker_phase=%lu write=%lu create=%lu delete=%lu section=%lu map=%lu)\n",
            where, win_error, report.failure, report.write_error, report.create_error,
            report.delete_error, report.section_error, report.map_error);
    }
    return ok ? 0 : 1;
}
static DWORD WINAPI deadline(LPVOID ignored) {
    (void)ignored;
    if (WaitForSingleObject(finish_event, BUDGET_MS) != WAIT_OBJECT_0)
        TerminateProcess(GetCurrentProcess(), 124);
    return 0;
}
int wmain(int argc, wchar_t **argv) {
    HANDLE watchdog;
    int rc;
    if (argc != 2 || (wcscmp(argv[1], L"--synthetic-worker") &&
        wcscmp(argv[1], L"--synthetic-mic-proof"))) return 2;
    finish_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!finish_event) return 2;
    watchdog = CreateThread(NULL, 0, deadline, NULL, 0, NULL);
    if (!watchdog) {
        CloseHandle(finish_event);
        return 2;
    }
    rc = wcscmp(argv[1], L"--synthetic-worker") == 0 ? run_worker() : run_parent();
    while (pin_count) CloseHandle(pins[--pin_count]);
    SetEvent(finish_event);
    (void)WaitForSingleObject(watchdog, INFINITE);
    CloseHandle(watchdog);
    CloseHandle(finish_event);
    return rc;
}
