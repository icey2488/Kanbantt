"""Owns ONE Windows Job Object for the parity test setup (design note:
docs/scratch-spine-process-group.md). Test setup only; standard library only.

Node (src/lib/parity-job-group.js) starts this script with the base interpreter:

    python -I -B parity-job-host.py [--port N] [--capture] --cwd DIR -- EXE ARG...
    python -I -B parity-job-host.py --port N --once

The first form starts EXE inside a new kill-on-close job. The second only reads the TCP
listener table once. The child inherits this process's environment, so a token travels only
there: it is never an argument and never printed.

stdout: one JSON object per line. stdin: one command per line, `<command> <number>`; the
answer carries the number back as `request` (null for --once, which gets no command).
    hello       {pid}                      always first: this process's own PID
    started     {pid}                      the child runs, inside the job
    failed      {step, code, pid}          setup failed; the group has been ended
    exited      {code[, stdout, stderr]}   the FIRST process exited (others may remain)
    stop        -> empty {} | not-empty {active, code}
    members     -> members {pids}
    port-owner  -> port-owner {listeners: [{pid, address, name, member}]} | {error}
Node treats any other message, or an answer to no waiting request, as a lost helper.
End of input means stop, then exit. The job handle exists only in this process, so if it
dies for any reason Windows closes the handle and ends the whole group.
"""
import argparse
import ctypes
import json
import msvcrt
import os
import subprocess
import sys
import threading
import time
from ctypes import wintypes

STOP_WAIT_S = 5.0
READER_JOIN_S = 2.0

KILL_ON_JOB_CLOSE = 0x2000
BREAKAWAY_FLAGS = 0x0800 | 0x1000  # BREAKAWAY_OK | SILENT_BREAKAWAY_OK: never set
JOB_BASIC_ACCOUNTING = 1
JOB_BASIC_PROCESS_ID_LIST = 3
JOB_EXTENDED_LIMITS = 9
CREATE_SUSPENDED = 0x00000004
EXTENDED_STARTUPINFO_PRESENT = 0x00080000
STARTF_USESTDHANDLES = 0x00000100
ATTRIBUTE_HANDLE_LIST = 0x00020002
ATTRIBUTE_JOB_LIST = 0x0002000D
SYNCHRONIZE = 0x00100000
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
INFINITE = 0xFFFFFFFF
ERROR_INSUFFICIENT_BUFFER = 122
AF_INET = 2
TCP_TABLE_OWNER_PID_LISTENER = 3
LOOPBACK = "127.0.0.1"
ANY_ADDRESS = "0.0.0.0"

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
iphlpapi = ctypes.WinDLL("iphlpapi")


class BasicLimits(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", wintypes.LARGE_INTEGER),
        ("PerJobUserTimeLimit", wintypes.LARGE_INTEGER),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class ExtendedLimits(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", BasicLimits),
        ("IoInfo", ctypes.c_ulonglong * 6),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class BasicAccounting(ctypes.Structure):
    _fields_ = [
        ("TotalUserTime", wintypes.LARGE_INTEGER),
        ("TotalKernelTime", wintypes.LARGE_INTEGER),
        ("ThisPeriodTotalUserTime", wintypes.LARGE_INTEGER),
        ("ThisPeriodTotalKernelTime", wintypes.LARGE_INTEGER),
        ("TotalPageFaultCount", wintypes.DWORD),
        ("TotalProcesses", wintypes.DWORD),
        ("ActiveProcesses", wintypes.DWORD),
        ("TotalTerminatedProcesses", wintypes.DWORD),
    ]


class ProcessIdList(ctypes.Structure):
    _fields_ = [
        ("NumberOfAssignedProcesses", wintypes.DWORD),
        ("NumberOfProcessIdsInList", wintypes.DWORD),
        ("ProcessIdList", ctypes.c_size_t * 1024),
    ]


class StartupInfo(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD),
        ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD),
        ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class StartupInfoEx(ctypes.Structure):
    _fields_ = [("StartupInfo", StartupInfo), ("lpAttributeList", ctypes.c_void_p)]


class ProcessInformation(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


class TcpRowOwnerPid(ctypes.Structure):
    _fields_ = [
        ("dwState", wintypes.DWORD),
        ("dwLocalAddr", wintypes.DWORD),
        ("dwLocalPort", wintypes.DWORD),
        ("dwRemoteAddr", wintypes.DWORD),
        ("dwRemotePort", wintypes.DWORD),
        ("dwOwningPid", wintypes.DWORD),
    ]


def _declare(library, name, restype, *argtypes):
    function = getattr(library, name)
    function.restype = restype
    function.argtypes = argtypes


_BOOL, _DWORD, _HANDLE = wintypes.BOOL, wintypes.DWORD, wintypes.HANDLE
_PTR, _SIZE = ctypes.c_void_p, ctypes.c_size_t
_declare(kernel32, "CreateJobObjectW", _HANDLE, _PTR, wintypes.LPCWSTR)
_declare(kernel32, "SetInformationJobObject", _BOOL, _HANDLE, ctypes.c_int, _PTR, _DWORD)
_declare(kernel32, "QueryInformationJobObject", _BOOL, _HANDLE, ctypes.c_int, _PTR, _DWORD, _PTR)
_declare(kernel32, "TerminateJobObject", _BOOL, _HANDLE, wintypes.UINT)
_declare(kernel32, "IsProcessInJob", _BOOL, _HANDLE, _HANDLE, ctypes.POINTER(_BOOL))
_declare(kernel32, "InitializeProcThreadAttributeList", _BOOL, _PTR, _DWORD, _DWORD, ctypes.POINTER(_SIZE))
_declare(kernel32, "UpdateProcThreadAttribute", _BOOL, _PTR, _DWORD, _SIZE, _PTR, _SIZE, _PTR, _PTR)
_declare(kernel32, "DeleteProcThreadAttributeList", None, _PTR)
_declare(kernel32, "CreateProcessW", _BOOL, wintypes.LPCWSTR, wintypes.LPWSTR, _PTR, _PTR, _BOOL,
         _DWORD, _PTR, wintypes.LPCWSTR, _PTR, _PTR)
_declare(kernel32, "ResumeThread", _DWORD, _HANDLE)
_declare(kernel32, "OpenProcess", _HANDLE, _DWORD, _BOOL, _DWORD)
_declare(kernel32, "WaitForSingleObject", _DWORD, _HANDLE, _DWORD)
_declare(kernel32, "GetExitCodeProcess", _BOOL, _HANDLE, ctypes.POINTER(_DWORD))
_declare(kernel32, "QueryFullProcessImageNameW", _BOOL, _HANDLE, _DWORD, wintypes.LPWSTR, ctypes.POINTER(_DWORD))
_declare(kernel32, "CloseHandle", _BOOL, _HANDLE)
_declare(iphlpapi, "GetExtendedTcpTable", _DWORD, _PTR, ctypes.POINTER(_DWORD), _BOOL, wintypes.ULONG,
         ctypes.c_int, wintypes.ULONG)


class StepError(Exception):
    """One setup step failed with a Windows error code."""

    def __init__(self, step, code):
        super().__init__(f"{step}: {code}")
        self.step = step
        self.code = code


def _check(step, ok):
    if not ok:
        raise StepError(step, ctypes.get_last_error())


# ---------------- the setup steps, in order ----------------

def create_job():
    """An unnamed job; no security attributes, so its handle is not inheritable."""
    job = kernel32.CreateJobObjectW(None, None)
    _check("create-job", job)
    return job


def set_limits(job):
    """Kill-on-close and no breakaway flag, read back to be sure."""
    limits = ExtendedLimits()
    limits.BasicLimitInformation.LimitFlags = KILL_ON_JOB_CLOSE
    size = ctypes.sizeof(limits)
    _check("set-limits", kernel32.SetInformationJobObject(job, JOB_EXTENDED_LIMITS, ctypes.byref(limits), size))
    back = ExtendedLimits()
    _check("read-limits", kernel32.QueryInformationJobObject(job, JOB_EXTENDED_LIMITS, ctypes.byref(back), size, None))
    flags = back.BasicLimitInformation.LimitFlags
    if not flags & KILL_ON_JOB_CLOSE or flags & BREAKAWAY_FLAGS:
        raise StepError("read-limits", 0)


def create_suspended(job, argv, cwd, std_handles):
    """Create argv suspended and already in `job`, inheriting exactly `std_handles`."""
    step = "create-process"
    size = _SIZE(0)
    kernel32.InitializeProcThreadAttributeList(None, 2, 0, ctypes.byref(size))
    attributes = ctypes.create_string_buffer(size.value)
    _check(step, kernel32.InitializeProcThreadAttributeList(attributes, 2, 0, ctypes.byref(size)))
    try:
        # Both arrays must outlive CreateProcessW: the list only points at them.
        handles = (_HANDLE * 3)(*std_handles)
        jobs = (_HANDLE * 1)(job)
        _check(step, kernel32.UpdateProcThreadAttribute(
            attributes, 0, ATTRIBUTE_HANDLE_LIST, handles, ctypes.sizeof(handles), None, None))
        _check(step, kernel32.UpdateProcThreadAttribute(
            attributes, 0, ATTRIBUTE_JOB_LIST, jobs, ctypes.sizeof(jobs), None, None))
        startup = StartupInfoEx()
        startup.StartupInfo.cb = ctypes.sizeof(startup)
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES
        startup.StartupInfo.hStdInput, startup.StartupInfo.hStdOutput, startup.StartupInfo.hStdError = std_handles
        startup.lpAttributeList = ctypes.cast(attributes, _PTR)
        info = ProcessInformation()
        command_line = ctypes.create_unicode_buffer(subprocess.list2cmdline(argv))
        _check(step, kernel32.CreateProcessW(
            None, command_line, None, None, True, CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT,
            None, cwd, ctypes.byref(startup), ctypes.byref(info)))
        return info.hProcess, info.hThread, info.dwProcessId
    finally:
        kernel32.DeleteProcThreadAttributeList(attributes)


def confirm_member(process, job):
    inside = _BOOL(False)
    _check("confirm-member", kernel32.IsProcessInJob(process, job, ctypes.byref(inside)))
    if not inside.value:
        raise StepError("confirm-member", 0)


def resume(thread):
    _check("resume", kernel32.ResumeThread(thread) != 0xFFFFFFFF)


def report_started(host):
    try:
        host.emit("started", pid=host.pid)
    except OSError as error:
        raise StepError("report-started", error.winerror or error.errno or 0) from error


# ---------------- the listener table ----------------

def process_name(pid):
    """The process's file name only, never its path; None when it cannot be read."""
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return None
    try:
        size = _DWORD(32768)
        path = ctypes.create_unicode_buffer(size.value)
        if not kernel32.QueryFullProcessImageNameW(handle, 0, path, ctypes.byref(size)):
            return None
        return os.path.basename(path.value) or None
    finally:
        kernel32.CloseHandle(handle)


def tcp_listeners(port):
    """[(pid, address)] of the listeners on `port` that 127.0.0.1 can reach."""
    size = _DWORD(0)
    code = iphlpapi.GetExtendedTcpTable(None, ctypes.byref(size), False, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0)
    while code == ERROR_INSUFFICIENT_BUFFER:
        table = ctypes.create_string_buffer(size.value)
        code = iphlpapi.GetExtendedTcpTable(
            table, ctypes.byref(size), False, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0)
    if code != 0:
        raise StepError("listener-table", code)
    count = _DWORD.from_buffer(table).value
    rows = (TcpRowOwnerPid * count).from_buffer(table, ctypes.sizeof(_DWORD))
    found = []
    for row in rows:
        row_port = int.from_bytes((row.dwLocalPort & 0xFFFF).to_bytes(2, "little"), "big")
        address = ".".join(str(b) for b in row.dwLocalAddr.to_bytes(4, "little"))
        if row_port == port and address in (LOOPBACK, ANY_ADDRESS):
            found.append((row.dwOwningPid, address))
    return found


# ---------------- the host ----------------

class JobHost:
    def __init__(self, port):
        self.port = port
        self.job = None
        self.process = None
        self.pid = None
        self.output = {}
        self.readers = []
        self._lock = threading.Lock()

    def emit(self, event, **fields):
        line = json.dumps({"event": event, **fields}) + "\n"
        with self._lock:
            sys.stdout.write(line)
            sys.stdout.flush()

    def _open_std(self, capture):
        """Three inheritable descriptors for the child: stdin, stdout, stderr."""
        fds = [os.open(os.devnull, os.O_RDONLY)]
        for name in ("stdout", "stderr"):
            if capture:
                read_fd, write_fd = os.pipe()
                reader = threading.Thread(target=self._read_all, args=(name, read_fd), daemon=True)
                reader.start()
                self.readers.append(reader)
                fds.append(write_fd)
            else:
                fds.append(os.open(os.devnull, os.O_WRONLY))
        for fd in fds:
            os.set_handle_inheritable(msvcrt.get_osfhandle(fd), True)
        return fds

    def _read_all(self, name, fd):
        with os.fdopen(fd, "rb") as stream:
            self.output[name] = stream.read().decode("utf-8", "replace")

    def start(self, argv, cwd, capture):
        """The five setup steps. Any failure ends the group and reports the step."""
        try:
            self.job = create_job()
            set_limits(self.job)
            fds = self._open_std(capture)
            try:
                handles = [msvcrt.get_osfhandle(fd) for fd in fds]
                self.process, thread, self.pid = create_suspended(self.job, argv, cwd, handles)
            finally:
                for fd in fds:
                    os.close(fd)
            confirm_member(self.process, self.job)
            resume(thread)
            kernel32.CloseHandle(thread)
            report_started(self)
        except StepError as error:
            self.stop_group()
            self.emit("failed", step=error.step, code=error.code, pid=self.pid)
            return
        threading.Thread(target=self._watch, args=(capture,), daemon=True).start()

    def _watch(self, capture):
        kernel32.WaitForSingleObject(self.process, INFINITE)
        code = _DWORD(0)
        kernel32.GetExitCodeProcess(self.process, ctypes.byref(code))
        fields = {"code": code.value}
        if capture:
            deadline = time.monotonic() + READER_JOIN_S
            for reader in self.readers:
                reader.join(max(0.0, deadline - time.monotonic()))
            fields.update({name: self.output.get(name, "") for name in ("stdout", "stderr")})
        self.emit("exited", **fields)

    def members(self):
        if self.job is None:
            return []
        ids = ProcessIdList()
        _check("members", kernel32.QueryInformationJobObject(
            self.job, JOB_BASIC_PROCESS_ID_LIST, ctypes.byref(ids), ctypes.sizeof(ids), None))
        return list(ids.ProcessIdList[:ids.NumberOfProcessIdsInList])

    def active(self):
        info = BasicAccounting()
        _check("active-count", kernel32.QueryInformationJobObject(
            self.job, JOB_BASIC_ACCOUNTING, ctypes.byref(info), ctypes.sizeof(info), None))
        return info.ActiveProcesses

    def stop_group(self):
        """End every member and wait until the job counts zero active processes."""
        if self.job is None:
            return {"event": "empty"}
        deadline = time.monotonic() + STOP_WAIT_S
        # The count can reach zero a moment before a process object is signalled, so the
        # members known now are also waited for; the count alone decides the answer.
        waits = [kernel32.OpenProcess(SYNCHRONIZE, False, pid) for pid in self.members()]
        code = 0 if kernel32.TerminateJobObject(self.job, 1) else ctypes.get_last_error()
        for handle in filter(None, waits):
            left = max(0.0, deadline - time.monotonic())
            kernel32.WaitForSingleObject(handle, int(left * 1000))
            kernel32.CloseHandle(handle)
        while True:
            active = self.active()
            if active == 0:
                return {"event": "empty"}
            if time.monotonic() >= deadline:
                return {"event": "not-empty", "active": active, "code": code}
            time.sleep(0.02)

    def port_owner(self):
        try:
            found = tcp_listeners(self.port)
            members = set(self.members())
        except StepError as error:
            return {"event": "port-owner", "error": error.code}
        return {"event": "port-owner", "listeners": [
            {"pid": pid, "address": address, "name": process_name(pid), "member": pid in members}
            for pid, address in found]}

    def command(self, line):
        """One command and its number, which the answer carries back (None without one)."""
        name, _, number = line.partition(" ")
        request = int(number) if number else None
        if name == "stop":
            self.emit(**self.stop_group(), request=request)
        elif name == "members":
            self.emit("members", pids=self.members(), request=request)
        elif name == "port-owner":
            self.emit(**self.port_owner(), request=request)

    def serve(self):
        for raw in iter(sys.stdin.buffer.readline, b""):
            self.command(raw.decode("ascii", "replace").strip())
        self.stop_group()


def main():
    split = sys.argv.index("--") if "--" in sys.argv else len(sys.argv)
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--cwd")
    parser.add_argument("--capture", action="store_true")
    parser.add_argument("--once", action="store_true")
    options = parser.parse_args(sys.argv[1:split])
    host = JobHost(options.port)
    host.emit("hello", pid=os.getpid())
    if options.once:
        host.command("port-owner")
        return
    host.start(sys.argv[split + 1:], options.cwd, options.capture)
    host.serve()


if __name__ == "__main__":
    main()
    sys.stdout.flush()
    # No interpreter teardown: a watcher thread may still sit in a Windows wait.
    os._exit(0)
