// The fixture passes two opens of the same synthetic file, read-only on 3 and read-write on 4.
// Invoke the shipped provider while a write mapping exists, before flushing or closing it.
#define main probe
#include "../../bin/amem-curated-revision-darwin.c"
#undef main
#include <sys/mman.h>

int main(int argc, char **argv) {
    struct statfs fs;
    struct revision before, during;
    if (!data_volume(3, &fs) || !observe(3, &fs.f_fsid, &before)) return 2;
    char *bytes = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, 4, 0);
    if (bytes == MAP_FAILED) return 3;
    bytes[0] = 'B';
    char check;
    if (pread(3, &check, 1, 0) != 1 || check != 'B') return 4;
    if (observe(3, &fs.f_fsid, &during) || !probe(argc, argv)) return 5;
    return munmap(bytes, 4096) != 0;
}
