#ifndef CHATCODER_SQLITE_MIC_COMBINED_H
#define CHATCODER_SQLITE_MIC_COMBINED_H
/* Private fixed-size, same-binary synthetic IPC. No external path or URI. */
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#define CC_PATH MAX_PATH
#define CC_NONCE 32
#define CC_MAGIC 0x43434231UL
enum CcPhase {
    CC_SEED = 1, CC_WRITER_READY, CC_READ, CC_PART, CC_START, CC_FIRST,
    CC_GO, CC_OVERLAP, CC_CONTINUE, CC_WRITER_RESULT, CC_READER_RESULT,
    CC_VERIFY, CC_VERIFIED, CC_QUIT, CC_FAILED
};
enum { CC_SRC, CC_DST, CC_DB, CC_WAL, CC_SHM, CC_OBJECTS };
enum { CC_DONE_FINISH = 1, CC_SENTINEL_PAIR = 2, CC_FILE_ID = 4, CC_RO_HANDLES = 8 };
typedef struct {
    DWORD magic, phase, pid, flags;
    wchar_t nonce[CC_NONCE + 1];
    FILE_ID_INFO object[CC_OBJECTS], output;
    DWORD writes, checkpoints;
    int wal, backfill, progress, steps, sqlite_rc;
} CcFrame;
typedef struct {
    wchar_t medium[CC_PATH], low[CC_PATH], db[CC_PATH], wal[CC_PATH], shm[CC_PATH];
    wchar_t part[CC_PATH], final_db[CC_PATH];
} CcPaths;
BOOL cc_paths(const wchar_t *own, const wchar_t nonce[CC_NONCE + 1], CcPaths *p);
int cc_medium_writer(const wchar_t *own, const CcFrame *seed, HANDLE in, HANDLE out);
int cc_low_backup(const wchar_t *own, const CcFrame *request, HANDLE in, HANDLE out);
int cc_fresh_verify(const wchar_t *own, const CcFrame *request, HANDLE out);
#endif
