"""Contain Desktop-owned Python workers and their children in Windows job objects."""

from __future__ import annotations

import ctypes
from ctypes import wintypes
from hashlib import sha256
import logging
import os
import re
import sys
import threading
import time


ROLES = ("actuator", "agent")
BREAKAWAY_OK = 0x0800
KILL_ON_JOB_CLOSE = 0x2000
JOB_QUERY_AND_TERMINATE = 0x000C
JOB_BASIC_ACCOUNTING = 1
JOB_EXTENDED_LIMITS = 9


class BasicLimits(ctypes.Structure):
    _fields_ = [
        ("per_process_time", ctypes.c_int64), ("per_job_time", ctypes.c_int64),
        ("flags", wintypes.DWORD), ("minimum_working_set", ctypes.c_size_t),
        ("maximum_working_set", ctypes.c_size_t), ("active_process_limit", wintypes.DWORD),
        ("affinity", ctypes.c_size_t), ("priority_class", wintypes.DWORD), ("scheduling_class", wintypes.DWORD),
    ]


class JobLimits(ctypes.Structure):
    _fields_ = [("basic", BasicLimits), ("io_counters", ctypes.c_uint64 * 6), ("memory_limits", ctypes.c_size_t * 4)]


class JobAccounting(ctypes.Structure):
    _fields_ = [("times", ctypes.c_int64 * 4), ("page_faults", wintypes.DWORD), ("total", wintypes.DWORD),
                ("active", wintypes.DWORD), ("terminated", wintypes.DWORD)]


def _kernel():
    api = ctypes.WinDLL("kernel32", use_last_error=True)
    handle, dword, boolean = wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL
    void = ctypes.c_void_p
    signatures = {
        "CreateJobObjectW": (handle, (void, wintypes.LPCWSTR)),
        "OpenJobObjectW": (handle, (dword, boolean, wintypes.LPCWSTR)),
        "SetInformationJobObject": (boolean, (handle, ctypes.c_int, void, dword)),
        "QueryInformationJobObject": (boolean, (handle, ctypes.c_int, void, dword, void)),
        "AssignProcessToJobObject": (boolean, (handle, handle)),
        "TerminateJobObject": (boolean, (handle, wintypes.UINT)),
        "GetCurrentProcess": (handle, ()),
        "OpenProcess": (handle, (dword, boolean, dword)),
        "WaitForSingleObject": (dword, (handle, dword)),
        "CloseHandle": (boolean, (handle,)),
    }
    for name, (result, arguments) in signatures.items():
        function = getattr(api, name)
        function.restype, function.argtypes = result, arguments
    return api


def _job_name(token: str, role: str) -> str:
    if not re.fullmatch(r"[0-9a-f]{32}", token) or role not in ROLES:
        raise ValueError("Invalid Desktop sidecar identity")
    job_id = sha256(f"dscrawler-desktop-job:{token}".encode("ascii")).hexdigest()[:32]
    return f"Local\\DsCrawlerDesktop-{job_id}-{role}"


def contain_sidecar(token: str | None, role: str) -> None:
    if sys.platform != "win32" or not token:
        return
    api = _kernel()
    job = None
    try:
        job = api.CreateJobObjectW(None, _job_name(token, role))
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = JobLimits()
        limits.basic.flags = KILL_ON_JOB_CLOSE | BREAKAWAY_OK
        if not api.SetInformationJobObject(job, JOB_EXTENDED_LIMITS, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise ctypes.WinError(ctypes.get_last_error())
        if not api.AssignProcessToJobObject(job, api.GetCurrentProcess()):
            raise ctypes.WinError(ctypes.get_last_error())
        # Keep this non-inheritable handle until Windows exits this Python process.
    except (OSError, ValueError) as exc:
        if job:
            api.CloseHandle(job)
        logging.getLogger(__name__).warning("Could not contain the Desktop %s process: %s", role, exc)
    if os.environ.get("DSCRAWLER_DESKTOP_OWNER_PID"):
        threading.Thread(target=_watch_desktop_owner, args=(api,), daemon=True).start()


def _watch_desktop_owner(api) -> None:
    try:
        owner_pid = int(os.environ.get("DSCRAWLER_DESKTOP_OWNER_PID", "0"))
        if not owner_pid:
            return
        owner = api.OpenProcess(0x100000, False, owner_pid)  # SYNCHRONIZE
        if not owner:
            if ctypes.get_last_error() == 87:  # The owner exited before the watch could be attached.
                os._exit(1)
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if api.WaitForSingleObject(owner, 0xFFFFFFFF) == 0:
                # The OS closes this worker's job handle and takes down its remaining descendants.
                os._exit(1)
        finally:
            api.CloseHandle(owner)
    except (OSError, ValueError) as exc:
        logging.getLogger(__name__).warning("Could not watch the Desktop owner process: %s", exc)


def terminate_sidecars(token: str) -> None:
    api = _kernel()
    jobs = []
    try:
        for role in ROLES:
            job = api.OpenJobObjectW(JOB_QUERY_AND_TERMINATE, False, _job_name(token, role))
            if job:
                jobs.append(job)
                if not api.TerminateJobObject(job, 0):
                    raise ctypes.WinError(ctypes.get_last_error())
            elif ctypes.get_last_error() != 2:
                raise ctypes.WinError(ctypes.get_last_error())

        deadline = time.monotonic() + 3
        for job in jobs:
            while True:
                info = JobAccounting()
                if not api.QueryInformationJobObject(job, JOB_BASIC_ACCOUNTING, ctypes.byref(info), ctypes.sizeof(info), None):
                    raise ctypes.WinError(ctypes.get_last_error())
                if not info.active:
                    break
                if time.monotonic() >= deadline:
                    raise RuntimeError("Desktop job still has active processes")
                time.sleep(0.05)
    finally:
        for job in jobs:
            api.CloseHandle(job)


if __name__ == "__main__":
    terminate_sidecars(os.environ["DSCRAWLER_DESKTOP_SHUTDOWN_TOKEN"])
