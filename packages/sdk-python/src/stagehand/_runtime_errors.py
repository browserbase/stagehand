from __future__ import annotations

from .rpc_client import RPCError

_METHOD_NOT_FOUND = -32601
_INVALID_PARAMS = -32602


def _issues_reject(issues: object, param: str) -> bool:
    if not isinstance(issues, list):
        return False
    for issue in issues:
        if not isinstance(issue, dict):
            continue
        path = issue.get("path")
        if isinstance(path, list) and path[-2:] == ["params", param]:
            return True
        errors = issue.get("errors")
        if isinstance(errors, list) and any(_issues_reject(branch, param) for branch in errors):
            return True
    return False


def is_older_runtime_rejection(error: BaseException, rejected_param: str | None = None) -> bool:
    """Reports whether the runtime rejected a request because it predates this SDK.

    The runtime either does not know the method, or its schema rejected
    ``rejected_param``. The SDK validates params against its own protocol schema
    before sending, so a runtime schema rejection of that param means the
    runtime's protocol is older.
    """
    if not isinstance(error, RPCError):
        return False
    if error.code == _METHOD_NOT_FOUND:
        return True
    if error.code != _INVALID_PARAMS or rejected_param is None:
        return False
    data = error.data
    return isinstance(data, dict) and _issues_reject(data.get("issues"), rejected_param)


def older_runtime_error(operation: str) -> RuntimeError:
    return RuntimeError(
        f"{operation} is unavailable because the connected Stagehand extension "
        "is older than this SDK"
    )
