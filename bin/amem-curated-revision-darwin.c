// Optional local APFS metadata helper for #921. No path arguments or segment reads.
// Build explicitly as the home owner, as described in docs/contracts.md.
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <unistd.h>
#include <uuid/uuid.h>

enum { MAX_FILES = 64 };
static const char data_mount[] = "/System/Volumes/Data";

// Restrict reuse to the live boot's root Data volume. A removable volume can
// regain its device number and fsid after a remount within the same boot.
static int data_volume(int fd, struct statfs *fs) {
#ifdef MNT_EXT_ROOT_DATA_VOL
    return !fstatfs(fd, fs) && (fs->f_flags & MNT_LOCAL) && (fs->f_flags_ext & MNT_EXT_ROOT_DATA_VOL)
        && !strcmp(fs->f_fstypename, "apfs") && !strcmp(fs->f_mntonname, data_mount);
#else
    (void)fd; (void)fs;
    return 0;
#endif
}

static int volume_uuid(int root, uuid_t uuid) {
    struct attrlist query = { .bitmapcount = ATTR_BIT_MAP_COUNT,
        .commonattr = ATTR_CMN_RETURNED_ATTRS, .volattr = ATTR_VOL_INFO | ATTR_VOL_UUID };
    struct { uint32_t length; attribute_set_t attrs; uuid_t uuid; } reply = {0};
    if (fgetattrlist(root, &query, &reply, sizeof(reply), 0) || reply.length != sizeof(reply) ||
        !(reply.attrs.volattr & ATTR_VOL_UUID) || uuid_is_null(reply.uuid)) return 0;
    uuid_copy(uuid, reply.uuid);
    return 1;
}

struct revision { uint64_t inode; uint32_t device, generation; };

static int observe(int fd, const fsid_t *mount, struct revision *out) {
    struct statfs fs;
    struct stat st;
    if ((fcntl(fd, F_GETFL) & O_ACCMODE) != O_RDONLY || !data_volume(fd, &fs)
        || memcmp(&fs.f_fsid, mount, sizeof(*mount)) || fstat(fd, &st)
        || !S_ISREG(st.st_mode) || st.st_nlink != 1 || st.st_uid != getuid()) return 0;
    struct attrlist query = { .bitmapcount = ATTR_BIT_MAP_COUNT,
        .commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_GEN_COUNT | ATTR_CMN_FILEID };
    // Attribute values are packed on 4-byte boundaries. A writable mmap can
    // change bytes with identical timestamps. Its zero count is never proof.
    struct __attribute__((packed, aligned(4))) {
        uint32_t length;
        attribute_set_t attrs;
        uint32_t generation;
        uint64_t inode;
    } reply = {0};
    if (fgetattrlist(fd, &query, &reply, sizeof(reply), FSOPT_ATTR_CMN_EXTENDED)
        || reply.length != sizeof(reply) || (reply.attrs.commonattr & query.commonattr) != query.commonattr
        || !reply.generation || reply.inode != st.st_ino) return 0;
    *out = (struct revision){reply.inode, (uint32_t)st.st_dev, reply.generation};
    return 1;
}

int main(int argc, char **argv) {
    if (argc != 2 || getuid() != geteuid() || getgid() != getegid()) return 1;
    char *end;
    long count = strtol(argv[1], &end, 10);
    if (*end || count < 1 || count > MAX_FILES) return 1;
    // Native little-endian. No response until all inherited descriptors qualify.
    struct {
        char magic[8];
        uuid_t boot, volume;
        fsid_t mount;
        struct revision files[MAX_FILES];
    } result = {0};
    memcpy(result.magic, "AMEM921A", sizeof(result.magic));
    _Static_assert(sizeof(result) == 48 + 16 * MAX_FILES, "invalid revision layout");
    char boot[64];
    size_t length = sizeof(boot);
    if (sysctlbyname("kern.bootsessionuuid", boot, &length, NULL, 0) || length != 37 || boot[36]
        || uuid_parse(boot, result.boot) || uuid_is_null(result.boot)) return 1;
    struct statfs fs;
    int root = open(data_mount, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    if (root < 0 || !data_volume(root, &fs) || !volume_uuid(root, result.volume)) return 1;
    close(root);
    result.mount = fs.f_fsid;
    for (int i = 0; i < count; ++i)
        if (!observe(i + 3, &result.mount, &result.files[i])) return 1;
    size_t bytes = 48 + 16 * count;
    return write(STDOUT_FILENO, &result, bytes) == (ssize_t)bytes ? 0 : 1;
}
