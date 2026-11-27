"""Retry-with-relogin policy for the baostock client (kept free of the baostock import so tests can run it)."""
import time

BACKOFF_SECONDS = (2, 5, 10)
REQUEST_TIMEOUT_SECONDS = 30


class RequestFailed(RuntimeError):
    """A request kept failing after every retry."""


def call_with_retry(fn, *, what: str, relogin, logout, sleep=time.sleep, delays=BACKOFF_SECONDS, log=None):
    """Runs fn(); on any failure logs out, waits, logs in again and retries the same request.

    Makes 1 + len(delays) attempts, then raises RequestFailed naming `what` (the code and range).
    """
    last = None
    for attempt in range(len(delays) + 1):
        try:
            return fn()
        except Exception as e:  # timeouts, resets and dropped sessions all look different; treat alike
            last = e
            if attempt == len(delays):
                break
            if log:
                log(f"retry {attempt + 1}/{len(delays)} for {what} after {type(e).__name__}: {e}")
            try:
                logout()
            except Exception:
                pass
            sleep(delays[attempt])
            try:
                relogin()
            except Exception as e2:  # a failed login counts as this attempt failing; next loop retries fn
                last = e2
    raise RequestFailed(f"{what} failed after {len(delays) + 1} attempts: {type(last).__name__}: {last}") from last
