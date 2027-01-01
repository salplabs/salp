// Which code pages of the executable does a run really read? The file cache
// makes `vmmap` and `mincore` count its neighbours too. Loaded by
// `cli-order.mjs` with DYLD_INSERT_LIBRARIES, this forbids every page of
// __TEXT and opens each one on its first fault. At exit it writes the offset
// that faulted first in each page to SALP_ORDER_PROBE.
#include <mach-o/dyld.h>
#include <mach-o/getsect.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>

enum { PAGE_BITS = 14, MAX_PAGES = 1 << 15 };
static const char *output;
static uintptr_t base;
static size_t pages;
static uint32_t first[MAX_PAGES];

static void opened(int signal_number, siginfo_t *info, void *context) {
  (void)context;
  uintptr_t offset = (uintptr_t)info->si_addr - base;
  size_t page = offset >> PAGE_BITS;
  if (page >= pages) {
    // A real crash.
    signal(signal_number, SIG_DFL);
    return;
  }
  if (!first[page]) first[page] = (uint32_t)offset;
  mprotect((void *)(base + (page << PAGE_BITS)), 1 << PAGE_BITS, PROT_READ | PROT_EXEC);
}

static void report(void) {
  FILE *file = fopen(output, "w");
  if (!file) return;
  for (size_t page = 0; page < pages; page++)
    if (first[page]) fprintf(file, "%u\n", first[page]);
  fclose(file);
}

__attribute__((constructor)) static void start(void) {
  output = getenv("SALP_ORDER_PROBE");
  // Only this process: a child has its own pages and would replace the report.
  unsetenv("SALP_ORDER_PROBE");
  unsetenv("DYLD_INSERT_LIBRARIES");
  if (!output) return;
  const struct mach_header_64 *header = NULL;
  for (uint32_t i = 0; i < _dyld_image_count(); i++) {
    const struct mach_header_64 *image = (const void *)_dyld_get_image_header(i);
    if (image->filetype == MH_EXECUTE) header = image;
  }
  unsigned long size = 0;
  if (!header || !getsegmentdata(header, "__TEXT", &size)) return;
  base = (uintptr_t)header;
  pages = size >> PAGE_BITS;
  if (pages > MAX_PAGES) return;
  struct sigaction action = {.sa_sigaction = opened, .sa_flags = SA_SIGINFO | SA_NODEFER};
  sigaction(SIGBUS, &action, NULL);
  sigaction(SIGSEGV, &action, NULL);
  atexit(report);
  // The first page holds the load commands, which dyld still reads.
  mprotect((void *)(base + (1 << PAGE_BITS)), (pages - 1) << PAGE_BITS, PROT_NONE);
}
