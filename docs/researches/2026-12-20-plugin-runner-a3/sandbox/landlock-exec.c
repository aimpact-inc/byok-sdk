// A3 research prototype (#3413): confine a runner without user namespaces, then exec it.
//
//   landlock-exec --seccomp FILE [--abi N] [--ro PATH]... [--rx PATH]... -- PROGRAM
//
// Applies, in order: parent-death SIGKILL, closing every inherited fd above stderr, RLIMIT_CORE=0,
// RLIMIT_NOFILE=64, no_new_privs, a Landlock ruleset (read-only PATHs, read+execute
// --rx PATHs, nothing writable; all TCP bind/connect denied from ABI 4; abstract UNIX sockets and signals
// scoped from ABI 6), the seccomp program from FILE, and execve with an empty environment. It reports the
// boundary it applied as one JSON line on stderr before exec, so the Host can check it (D3 step 3).
// This backend needs no user namespace, so Ubuntu's AppArmor userns restriction does not apply to it.
// --abi caps the Landlock ABI used, to reproduce an older kernel (Ubuntu 24.04's 6.8 kernel has ABI 4).
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

// Declared here so the build does not depend on the installed kernel headers' Landlock version.
#define LL_CREATE_RULESET_VERSION (1U << 0)
#define LL_RULE_PATH_BENEATH 1
#define LL_FS_EXECUTE (1ULL << 0)
#define LL_FS_WRITE_FILE (1ULL << 1)
#define LL_FS_READ_FILE (1ULL << 2)
#define LL_FS_READ_DIR (1ULL << 3)
#define LL_FS_ABI1 ((1ULL << 13) - 1)
#define LL_FS_REFER (1ULL << 13)
#define LL_FS_TRUNCATE (1ULL << 14)
#define LL_FS_IOCTL_DEV (1ULL << 15)
#define LL_NET_BIND_TCP (1ULL << 0)
#define LL_NET_CONNECT_TCP (1ULL << 1)
#define LL_SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#define LL_SCOPE_SIGNAL (1ULL << 1)

struct ll_ruleset_attr {
  uint64_t handled_access_fs;
  uint64_t handled_access_net;
  uint64_t scoped;
};

struct ll_path_beneath_attr {
  uint64_t allowed_access;
  int32_t parent_fd;
} __attribute__((packed));

static void die(const char *what) {
  fprintf(stderr, "{\"launcher\":\"landlock\",\"error\":\"sandbox_unavailable\",\"step\":\"%s\",\"errno\":%d}\n", what, errno);
  exit(69);
}

static void add_path(int ruleset, const char *path, uint64_t handled, int executable, int *rules) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) die("open rule path");
  struct stat st;
  if (fstat(fd, &st) != 0) die("stat rule path");
  uint64_t access = LL_FS_READ_FILE | (executable ? LL_FS_EXECUTE : 0);
  if (S_ISDIR(st.st_mode)) access |= LL_FS_READ_DIR;
  struct ll_path_beneath_attr rule = { .allowed_access = access & handled, .parent_fd = fd };
  if (syscall(SYS_landlock_add_rule, ruleset, LL_RULE_PATH_BENEATH, &rule, 0) != 0) die("landlock_add_rule");
  close(fd);
  (*rules)++;
}

int main(int argc, char **argv) {
  const char *seccomp_file = NULL;
  int max_abi = 0;
  const char *ro[64], *rx[64];
  int nro = 0, nrx = 0;
  int i = 1;
  for (; i < argc; i++) {
    if (strcmp(argv[i], "--") == 0) { i++; break; }
    if (i + 1 >= argc) die("arguments");
    if (strcmp(argv[i], "--seccomp") == 0) seccomp_file = argv[++i];
    else if (strcmp(argv[i], "--abi") == 0) max_abi = atoi(argv[++i]);
    else if (strcmp(argv[i], "--ro") == 0 && nro < 64) ro[nro++] = argv[++i];
    else if (strcmp(argv[i], "--rx") == 0 && nrx < 64) rx[nrx++] = argv[++i];
    else die("arguments");
  }
  if (i >= argc || seccomp_file == NULL) die("arguments");

  // Read the seccomp program before Landlock hides the file.
  int sfd = open(seccomp_file, O_RDONLY | O_CLOEXEC);
  if (sfd < 0) die("open seccomp");
  static struct sock_filter filter[1024];
  ssize_t got = read(sfd, filter, sizeof filter);
  close(sfd);
  if (got <= 0 || got % sizeof(struct sock_filter) != 0) die("read seccomp");
  struct sock_fprog program = { .len = (unsigned short)(got / sizeof(struct sock_filter)), .filter = filter };

  if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) die("pdeathsig");
  if (getppid() == 1) die("parent gone");
  if (syscall(SYS_close_range, 3, ~0U, 0) != 0) die("close_range");
  struct rlimit zero = { 0, 0 }, files = { 64, 64 };
  if (setrlimit(RLIMIT_CORE, &zero) != 0 || setrlimit(RLIMIT_NOFILE, &files) != 0) die("rlimit");

  int abi = (int)syscall(SYS_landlock_create_ruleset, NULL, 0, LL_CREATE_RULESET_VERSION);
  if (abi < 1) die("landlock_abi");
  if (max_abi > 0 && abi > max_abi) abi = max_abi;
  struct ll_ruleset_attr attr = { 0 };
  attr.handled_access_fs = LL_FS_ABI1 | (abi >= 2 ? LL_FS_REFER : 0) | (abi >= 3 ? LL_FS_TRUNCATE : 0) | (abi >= 5 ? LL_FS_IOCTL_DEV : 0);
  size_t attr_size = sizeof(uint64_t);
  if (abi >= 4) {
    attr.handled_access_net = LL_NET_BIND_TCP | LL_NET_CONNECT_TCP;
    attr_size = 2 * sizeof(uint64_t);
  }
  if (abi >= 6) {
    attr.scoped = LL_SCOPE_ABSTRACT_UNIX_SOCKET | LL_SCOPE_SIGNAL;
    attr_size = sizeof attr;
  }
  int ruleset = (int)syscall(SYS_landlock_create_ruleset, &attr, attr_size, 0);
  if (ruleset < 0) die("landlock_create_ruleset");
  int rules = 0;
  for (int k = 0; k < nro; k++) add_path(ruleset, ro[k], attr.handled_access_fs, 0, &rules);
  for (int k = 0; k < nrx; k++) add_path(ruleset, rx[k], attr.handled_access_fs, 1, &rules);
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die("no_new_privs");
  if (syscall(SYS_landlock_restrict_self, ruleset, 0) != 0) die("landlock_restrict_self");
  close(ruleset);

  fprintf(stderr, "{\"launcher\":\"landlock\",\"abi\":%d,\"fsRules\":%d,\"tcp\":\"%s\",\"scoped\":\"%s\",\"seccompInstructions\":%u}\n",
          abi, rules, abi >= 4 ? "denied" : "unrestricted", abi >= 6 ? "abstract-unix,signal" : "none", program.len);
  if (syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &program) != 0) die("seccomp");
  char *const envp[] = { NULL };
  execve(argv[i], &argv[i], envp);
  die("execve");
}
