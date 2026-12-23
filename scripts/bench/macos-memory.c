#include <inttypes.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>

int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        const int pid = atoi(argv[i]);
        struct rusage_info_v4 usage = {0};
        if (pid > 0 && proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&usage) == 0) {
            printf("%d %" PRIu64 " %" PRIu64 " %" PRIu64 "\n", pid,
                   usage.ri_phys_footprint, usage.ri_resident_size,
                   usage.ri_lifetime_max_phys_footprint);
        }
    }
    return 0;
}
