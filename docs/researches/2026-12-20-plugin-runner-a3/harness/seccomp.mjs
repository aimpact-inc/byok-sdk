// The prototype's seccomp policy as classic BPF for x86_64 (#3413). Both Linux backends load the same
// program: bwrap through --seccomp, the Landlock launcher from a file. Threads stay allowed (V8 and libuv
// need them); new processes, namespaces, ptrace, kernel-extension and socket syscalls are refused.
import { createHash } from 'node:crypto';

const AUDIT_ARCH_X86_64 = 0xc000003e;
const X32_SYSCALL_BIT = 0x40000000;
const CLONE_THREAD = 0x00010000;
const RET_KILL_PROCESS = 0x80000000;
const RET_ERRNO = 0x00050000;
const RET_ALLOW = 0x7fff0000;
const EPERM = 1;
const ENOSYS = 38;

// x86_64 syscall numbers (arch/x86/entry/syscalls/syscall_64.tbl).
export const DENIED = {
  // Processes: threads are allowed through clone() below, new processes are not.
  fork: 57, vfork: 58,
  // Network: no socket of any family; socketpair() stays for the runtime's own plumbing.
  socket: 41,
  // Landlock does not cover file metadata, so a same-uid script could chmod or chown the user's files.
  chmod: 90, fchmod: 91, chown: 92, fchown: 93, lchown: 94, utime: 132, utimes: 235, fchownat: 260, futimesat: 261,
  fchmodat: 268, utimensat: 280, fchmodat2: 452,
  // Debugging and other processes' memory.
  ptrace: 101, process_vm_readv: 310, process_vm_writev: 311,
  // Native code from anonymous memory, and kernel attack surface a script never needs.
  memfd_create: 319, memfd_secret: 447, personality: 135, pivot_root: 155, chroot: 161, acct: 163, mount: 165,
  umount2: 166, swapon: 167, swapoff: 168, reboot: 169, init_module: 175, delete_module: 176, quotactl: 179,
  kexec_load: 246, add_key: 248, request_key: 249, keyctl: 250, unshare: 272, perf_event_open: 298,
  fanotify_init: 300, name_to_handle_at: 303, open_by_handle_at: 304, setns: 308, finit_module: 313,
  kexec_file_load: 320, bpf: 321, userfaultfd: 323, io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427,
  open_tree: 428, move_mount: 429, fsopen: 430, fsconfig: 431, fsmount: 432, fspick: 433, mount_setattr: 442,
};
const CLONE = 56;
// clone3 passes its flags in memory that BPF cannot read; ENOSYS makes glibc fall back to clone().
const CLONE3 = 435;
const CLONE_NEWUSER = 0x10000000;
const LANDLOCK = { landlock_create_ruleset: 444, landlock_add_rule: 445, landlock_restrict_self: 446 };

const BPF = { LD_W_ABS: 0x20, JEQ_K: 0x15, JSET_K: 0x45, RET_K: 0x06 };

/** The runner policy; returns the raw sock_filter array bytes and their SHA-256 (the policy digest). */
export function seccompProgram() {
  return assemble({ errno: Object.values(DENIED).map(nr => [nr, EPERM]), clone: { allowIf: CLONE_THREAD } });
}

/**
 * Not a runner policy: the harness wraps its own case-7 run in it so this machine looks like a kernel
 * without Landlock whose user namespaces are refused, and the Host must find no usable backend.
 */
export function noSandboxKernelProgram() {
  return assemble({
    errno: [...Object.values(LANDLOCK).map(nr => [nr, ENOSYS]), [DENIED.unshare, EPERM]],
    clone: { denyIf: CLONE_NEWUSER },
  });
}

function assemble({ errno, clone }) {
  const code = [];
  const emit = (op, k = 0, jt = 0, jf = 0) => code.push({ op, k, jt, jf });
  // Jumps are resolved against labels after layout.
  const jump = (op, k, trueLabel, falseLabel) => code.push({ op, k, trueLabel, falseLabel });
  emit(BPF.LD_W_ABS, 4); // seccomp_data.arch
  jump(BPF.JEQ_K, AUDIT_ARCH_X86_64, 'nr', 'kill');
  code.push({ label: 'nr' });
  emit(BPF.LD_W_ABS, 0); // seccomp_data.nr
  jump(BPF.JSET_K, X32_SYSCALL_BIT, 'kill', 'next0');
  code.push({ label: 'next0' });
  for (const [nr, value] of errno) {
    const next = `after${nr}`;
    jump(BPF.JEQ_K, nr, `errno${value}`, next);
    code.push({ label: next });
  }
  jump(BPF.JEQ_K, CLONE3, `errno${ENOSYS}`, 'notClone3');
  code.push({ label: 'notClone3' });
  jump(BPF.JEQ_K, CLONE, 'clone', 'allow');
  code.push({ label: 'clone' });
  emit(BPF.LD_W_ABS, 16); // low word of seccomp_data.args[0], the clone flags
  if (clone.allowIf) jump(BPF.JSET_K, clone.allowIf, 'allow', `errno${EPERM}`);
  else jump(BPF.JSET_K, clone.denyIf, `errno${EPERM}`, 'allow');
  code.push({ label: 'allow' });
  emit(BPF.RET_K, RET_ALLOW);
  code.push({ label: `errno${EPERM}` });
  emit(BPF.RET_K, RET_ERRNO | EPERM);
  code.push({ label: `errno${ENOSYS}` });
  emit(BPF.RET_K, RET_ERRNO | ENOSYS);
  code.push({ label: 'kill' });
  emit(BPF.RET_K, RET_KILL_PROCESS);

  const positions = new Map();
  const instructions = [];
  for (const entry of code) {
    if (entry.label) positions.set(entry.label, instructions.length);
    else instructions.push(entry);
  }
  const bytes = Buffer.alloc(instructions.length * 8);
  instructions.forEach((instruction, index) => {
    let { jt, jf } = instruction;
    if (instruction.trueLabel) {
      jt = positions.get(instruction.trueLabel) - index - 1;
      jf = positions.get(instruction.falseLabel) - index - 1;
      if (jt < 0 || jf < 0 || jt > 255 || jf > 255) throw new Error('seccomp jump out of range');
    }
    bytes.writeUInt16LE(instruction.op, index * 8);
    bytes.writeUInt8(jt, index * 8 + 2);
    bytes.writeUInt8(jf, index * 8 + 3);
    bytes.writeUInt32LE(instruction.k >>> 0, index * 8 + 4);
  });
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), instructions: instructions.length };
}
