// #921 stage 1 only. No installation. Exercise temporary files inside a private test directory.
#include <err.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <time.h>
#include <unistd.h>

enum { SIZE = 256 * 1024, EDIT = 4096, RAPID = 1024 };
static char data[SIZE];
static const char *name = "segment";
static int reader, writer;

struct observation {
    struct stat st;
    uint32_t count;
    char byte;
};

static struct statfs check_volume(int fd) {
    struct statfs fs;
    if (fstatfs(fd, &fs)) err(1, "fstatfs");
    if (!(fs.f_flags & MNT_LOCAL) || strcmp(fs.f_fstypename, "apfs")) errx(1, "requires local APFS");
    return fs;
}

// Darwin packs attribute values on 4-byte boundaries. Reject missing values and wrong identities.
static uint32_t count_on(int fd, ino_t expected) {
    struct attrlist attrs = {
        .bitmapcount = ATTR_BIT_MAP_COUNT,
        .commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_GEN_COUNT | ATTR_CMN_FILEID,
    };
    struct __attribute__((packed, aligned(4))) {
        uint32_t size;
        attribute_set_t returned;
        uint32_t generation;
        uint64_t file_id;
    } answer = {0};
    if (fgetattrlist(fd, &attrs, &answer, sizeof(answer), FSOPT_ATTR_CMN_EXTENDED))
        err(1, "fgetattrlist");
    if (answer.size != sizeof(answer) || (answer.returned.commonattr & attrs.commonattr) != attrs.commonattr ||
        answer.file_id != expected)
        errx(1, "invalid reply size %u, mask %x, file ID match %d",
            answer.size, answer.returned.commonattr, answer.file_id == expected);
    return answer.generation; // Zero is an observation, never a usable revision.
}

static struct observation observe(int fd) {
    struct observation o = {0};
    if (fstat(fd, &o.st)) err(1, "fstat");
    if (!S_ISREG(o.st.st_mode) || o.st.st_uid != geteuid()) errx(1, "expected owned regular file");
    o.count = count_on(fd, o.st.st_ino);
    if (pread(fd, &o.byte, 1, EDIT) != 1) err(1, "pread");
    return o;
}

static bool same_time(struct timespec a, struct timespec b) {
    return a.tv_sec == b.tv_sec && a.tv_nsec == b.tv_nsec;
}

static bool same_stamp(struct observation a, struct observation b) {
    return a.st.st_ino == b.st.st_ino && a.st.st_dev == b.st.st_dev && a.st.st_size == b.st.st_size &&
        same_time(a.st.st_birthtimespec, b.st.st_birthtimespec) &&
        same_time(a.st.st_mtimespec, b.st.st_mtimespec) &&
        same_time(a.st.st_ctimespec, b.st.st_ctimespec);
}

static int existing(void) {
    int fd = open(name, O_RDONLY | O_NOFOLLOW);
    if (fd < 0) err(1, "open reader");
    return fd;
}

static int create(const char *file, char byte) {
    int fd = open(file, O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW, 0600);
    if (fd < 0) err(1, "new synthetic file");
    check_volume(fd);
    data[EDIT] = byte;
    if (write(fd, data, SIZE) != SIZE) err(1, "seed");
    if (close(fd)) err(1, "seed close");
    fd = open(file, O_RDWR | O_NOFOLLOW);
    if (fd < 0) err(1, "open writer");
    return fd;
}

static void finish(int fd) { if (close(fd)) err(1, "close"); }
static void edit(char byte) { if (pwrite(writer, &byte, 1, EDIT) != 1) err(1, "pwrite"); }
static struct observation before;

static void report(const char *step, int fd, char byte) {
    struct observation o = observe(fd);
    if (o.byte != byte) errx(1, "changed byte not visible at %s", step);
    printf("%s count=%u byte=%c size=%lld same_inode=%d same_mtime=%d same_ctime=%d same_stamp=%d\n",
        step, o.count, byte, (long long)o.st.st_size, o.st.st_ino == before.st.st_ino,
        same_time(o.st.st_mtimespec, before.st.st_mtimespec),
        same_time(o.st.st_ctimespec, before.st.st_ctimespec), same_stamp(before, o));
}

static void begin_case(const char *label) {
    writer = create(name, 'A');
    reader = existing();
    before = observe(reader);
    report(label, reader, 'A');
}

static void end_case(char byte) {
    finish(writer);
    report("after-close", reader, byte);
    finish(reader);
    reader = existing();
    report("reopen", reader, byte);
    finish(reader);
    if (unlink(name)) err(1, "cleanup");
}

static void rapid(void) {
    struct observation prev = before;
    int zeros = 0, equal = 0, repeated = 0, same = 0, same_second = 0;
    uint64_t start = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW);
    for (int i = 0; i < RAPID; ++i) {
        char byte = i % 2 ? 'A' : 'B';
        edit(byte);
        struct observation cur = observe(reader);
        if (cur.byte != byte) errx(1, "rapid byte mismatch");
        if (cur.st.st_mtimespec.tv_sec == prev.st.st_mtimespec.tv_sec) ++same_second;
        if (!cur.count) ++zeros;
        if (same_stamp(cur, prev)) ++same;
        if (cur.count && cur.count == prev.count) {
            ++equal;
            if (same_stamp(cur, prev)) ++repeated;
        }
        prev = cur;
    }
    uint64_t elapsed = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) - start;
    printf("rapid n=%d first=%u last=%u same_second=%d zeros=%d equal_nonzero=%d same_stamp=%d repeated_valid_tuple=%d us=%.2f\n",
           RAPID, before.count, prev.count, same_second, zeros, equal, same, repeated, elapsed / 1000.);
}

static void mapping(bool writable, bool sync_first) {
    begin_case(!writable ? "shared-ro" : sync_first ? "shared-rw" : "shared-rw-no-msync");
    char *ptr = mmap(NULL, SIZE, PROT_READ | (writable ? PROT_WRITE : 0),
                     MAP_SHARED, writable ? writer : reader, 0);
    if (ptr == MAP_FAILED) err(1, "mmap");
    if (ptr[EDIT] != 'A') errx(1, "initial mapped byte");
    report("mapped", reader, 'A');
    if (writable) {
        ptr[EDIT] = 'B';
        report("mapped-write", reader, 'B');
        ptr[EDIT] = 'C';
        report("mapped-write-again", reader, 'C');
        int fresh = existing();
        report("mapped-fresh-reader", fresh, 'C');
        finish(fresh);
        if (sync_first) {
            if (msync(ptr, SIZE, MS_SYNC)) err(1, "msync");
            report("mapped-synced", reader, 'C');
        }
    }
    if (munmap(ptr, SIZE)) err(1, "munmap");
    report("unmapped", reader, writable ? 'C' : 'A');
    end_case(writable ? 'C' : 'A');
}

int main(int argc, char **argv) {
    if (geteuid() == 0 || geteuid() != getuid()) errx(1, "unprivileged use only");
    char boot[128];
    size_t length = sizeof(boot);
    if (sysctlbyname("kern.bootsessionuuid", boot, &length, NULL, 0) || length < 2 || boot[length-1])
        errx(1, "boot identity unavailable");
    if (argc == 2 && !strcmp(argv[1], "--fd")) {
        int fd = 3;
        if ((fcntl(fd, F_GETFL) & O_ACCMODE) != O_RDONLY) errx(1, "expected read-only fd 3");
        struct statfs fs = check_volume(fd);
        struct observation o = observe(fd);
        // The driver compares the identity locally. No host or file IDs go in its report.
        printf("%u %c %llu %s %d %d %d %lld %ld.%09ld %ld.%09ld %ld.%09ld\n",
            o.count, o.byte, (unsigned long long)o.st.st_ino, boot, fs.f_fsid.val[0], fs.f_fsid.val[1],
            o.st.st_dev, (long long)o.st.st_size, o.st.st_birthtimespec.tv_sec, o.st.st_birthtimespec.tv_nsec,
            o.st.st_mtimespec.tv_sec, o.st.st_mtimespec.tv_nsec, o.st.st_ctimespec.tv_sec, o.st.st_ctimespec.tv_nsec);
        return 0;
    }
    if (argc != 2 || strcmp(argv[1], "--synthetic")) errx(1, "expected --synthetic or --fd");
    memset(data, 'a', SIZE);
    data[SIZE - 1] = '\n';
    begin_case("pwrite");
    edit('B');
    report("before-close-reader", reader, 'B');
    report("before-close-writer", writer, 'B');
    int another = existing();
    report("before-close-reopened", another, 'B');
    finish(another);
    end_case('B');

    begin_case("rapid-start");
    rapid();
    end_case('A');

    begin_case("restore");
    edit('B');
    struct timespec times[] = { before.st.st_atimespec, before.st.st_mtimespec };
    if (futimens(writer, times)) err(1, "restore times");
    report("restored", reader, 'B');
    end_case('B');

    begin_case("truncate");
    if (ftruncate(writer, EDIT + 1)) err(1, "truncate");
    report("short", reader, 'A');
    data[EDIT] = 'B';
    if (pwrite(writer, data + EDIT, SIZE - EDIT, EDIT) != SIZE - EDIT) err(1, "restore length");
    report("re-extended", reader, 'B');
    end_case('B');

    begin_case("append");
    if (pwrite(writer, "row\n", 4, SIZE) != 4) err(1, "append");
    report("appended", reader, 'A');
    end_case('A');

    mapping(false, false);
    mapping(true, true);
    mapping(true, false);

    begin_case("replace");
    finish(create("replacement", 'B'));
    if (rename("replacement", name)) err(1, "rename");
    report("old-fd", reader, 'A');
    another = existing();
    report("replacement", another, 'B');
    finish(another);
    finish(writer);
    finish(reader);
    if (unlink(name)) err(1, "cleanup");
    return 0;
}
