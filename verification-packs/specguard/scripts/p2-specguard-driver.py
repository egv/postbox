#!/usr/bin/env python3
"""Bounded self-contained Python 3 driver for P2 Spec Guard verification.

Supports:
  --mode=probe  Derive actual Python runtime identity, verify pinned supported
                Gherkin parser implementation (never a stub), exercise the
                parser API on a synthetic probe feature, and verify writable
                scratch availability without modifying inputs.
  --mode=run    Derive actual Python runtime identity, verify and exercise
                pinned supported Gherkin parser implementation, read the
                read-only catalog fixture before/after for digest invariance,
                parse via the parser API (no fallback parser), evaluate pinned
                steps with exact assertion counts, create/verify a private
                temporary file inside disposable scratch outside read-only
                input, and emit strict structured JSON.

Never performs network calls, package installs, or host discovery.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import importlib
import importlib.metadata
import inspect
import json
import os
import platform
import re
import stat
import sys
import tempfile
from typing import Any

MAX_STDIN_BYTES = 64 * 1024
MAX_FIXTURE_BYTES = 256 * 1024
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_MODULE_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
SUPPORTED_PARSER_MODULES = ("gherkin", "behave")

PUBLIC_CATALOG_ITEMS = {
    "CAT-001": {"price": 10, "status": "available"},
    "CAT-002": {"price": 25, "status": "available"},
}

PROBE_FEATURE_TEXT = (
    "Feature: Synthetic Probe\n"
    "  Scenario: Parser probe check\n"
    "    Given a synthetic probe precondition\n"
    "    Then the probe assertion holds\n"
)

GIVEN_ITEM_PRICE_RE = re.compile(r'^a synthetic catalog with item "([^"]+)" priced at (\d+)$')
GIVEN_ITEM_COUNT_RE = re.compile(r"^a synthetic catalog with (\d+) public items$")
WHEN_VALIDATED_RE = re.compile(r"^the catalog entry is validated$")
WHEN_QUANTITY_RE = re.compile(r"^quantity (\d+) is requested$")
WHEN_ITEM_LOOKUP_RE = re.compile(r'^item "([^"]+)" is requested$')
THEN_STATUS_RE = re.compile(r'^the item status should be "([^"]+)"$')
THEN_LINE_TOTAL_RE = re.compile(r"^the line total should equal (\d+)$")
THEN_LOOKUP_RESULT_RE = re.compile(r'^the lookup result should be "([^"]+)"$')


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical_json(value: object) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def emit(payload: dict[str, object]) -> None:
    sys.stdout.write(canonical_json(payload) + "\n")
    sys.stdout.flush()


def emit_probe_unavailable(reason: str) -> None:
    emit({"ready": False, "outcome": "unavailable", "reason": reason})


def emit_run_unavailable(reason: str) -> None:
    emit({"unavailable": True, "reason": reason})


def read_stdin_payload() -> dict[str, object] | None:
    raw = sys.stdin.buffer.read(MAX_STDIN_BYTES + 1)
    if len(raw) > MAX_STDIN_BYTES or len(raw) == 0:
        return None
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return parsed if isinstance(parsed, dict) else None


def observed_python_version() -> str:
    info = sys.version_info
    return f"{info.major}.{info.minor}.{info.micro}"


def observed_python_implementation() -> str:
    return platform.python_implementation()


def compute_python_executable_digest() -> str | None:
    executable = sys.executable
    if not isinstance(executable, str) or not executable or not os.path.isabs(executable):
        return None
    try:
        real_exec = os.path.realpath(executable)
        fd = os.open(real_exec, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0:
            return None
        hasher = hashlib.sha256()
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            hasher.update(chunk)
        return hasher.hexdigest()
    except OSError:
        return None
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def verify_python_runtime(inputs: dict[str, object]) -> tuple[bool, str | None, str | None]:
    expected_py = inputs.get("pythonVersion")
    expected_digest = inputs.get("pythonRuntimeDigest")
    if (
        not isinstance(expected_py, str)
        or not isinstance(expected_digest, str)
        or not SHA256_RE.match(expected_digest)
    ):
        return False, None, None

    actual_version = observed_python_version()
    if actual_version != expected_py:
        return False, None, None

    exec_digest = compute_python_executable_digest()
    if exec_digest is None:
        return False, None, None

    actual_digest = sha256_bytes(
        canonical_json(
            {
                "executableDigest": exec_digest,
                "implementation": observed_python_implementation(),
                "pythonVersion": actual_version,
            }
        ).encode("utf-8")
    )
    if not hmac.compare_digest(actual_digest, expected_digest):
        return False, None, None

    return True, actual_version, actual_digest


def hash_regular_file(path: str) -> str | None:
    if not isinstance(path, str) or not path or not os.path.isabs(path) or os.path.islink(path):
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0:
            return None
        hasher = hashlib.sha256()
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            hasher.update(chunk)
        return hasher.hexdigest()
    except OSError:
        return None
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def resolve_parser_implementation(name: str) -> tuple[str, Any, str] | None:
    """Resolve and locate the actual parser implementation file (not package stub)."""
    try:
        if name == "gherkin":
            parser_mod = importlib.import_module("gherkin.parser")
            parser_cls = getattr(parser_mod, "Parser", None)
            if not callable(parser_cls):
                return None
            impl_file = inspect.getfile(parser_cls)
            return ("gherkin", parser_cls, impl_file)
        if name == "behave":
            parser_mod = importlib.import_module("behave.parser")
            parse_fn = getattr(parser_mod, "parse_feature", None)
            if not callable(parse_fn):
                return None
            impl_file = inspect.getfile(parse_fn)
            return ("behave", parse_fn, impl_file)
    except Exception:
        return None
    return None


def inspect_dependency(
    spec: object,
) -> tuple[bool, dict[str, str] | None, tuple[str, Any] | None]:
    if not isinstance(spec, dict):
        return False, None, None
    name = spec.get("name")
    expected_version = spec.get("version")
    expected_digest = spec.get("digest")
    if (
        not isinstance(name, str)
        or not SAFE_MODULE_RE.match(name)
        or not isinstance(expected_version, str)
        or not expected_version
        or not isinstance(expected_digest, str)
        or not SHA256_RE.match(expected_digest)
    ):
        return False, None, None

    try:
        module = importlib.import_module(name)
    except Exception:
        return False, None, None

    observed_version: str | None = None
    try:
        observed_version = importlib.metadata.version(name)
    except Exception:
        raw_ver = getattr(module, "__version__", None)
        if isinstance(raw_ver, str) and raw_ver:
            observed_version = raw_ver

    if observed_version != expected_version:
        return False, None, None

    parser_handle: tuple[str, Any] | None = None
    target_file: str | None = None
    if name in SUPPORTED_PARSER_MODULES:
        resolved = resolve_parser_implementation(name)
        if resolved is None:
            return False, None, None
        parser_kind, parser_obj, target_file = resolved
        parser_handle = (parser_kind, parser_obj)
    else:
        try:
            target_file = inspect.getfile(module)
        except Exception:
            return False, None, None

    if not target_file:
        return False, None, None
    digest = hash_regular_file(target_file)
    if digest is None or not hmac.compare_digest(digest, expected_digest):
        return False, None, None

    return True, {"name": name, "version": observed_version, "digest": digest}, parser_handle


def verify_dependencies(
    raw_deps: object,
) -> tuple[bool, list[dict[str, str]], tuple[str, Any] | None]:
    if not isinstance(raw_deps, list) or len(raw_deps) == 0:
        return False, [], None
    observed: list[dict[str, str]] = []
    seen: set[str] = set()
    parser_handles: dict[str, tuple[str, Any]] = {}
    for spec in raw_deps:
        ok, entry, parser_handle = inspect_dependency(spec)
        if not ok or entry is None or entry["name"] in seen:
            return False, [], None
        seen.add(entry["name"])
        observed.append(entry)
        if parser_handle is not None:
            parser_handles[parser_handle[0]] = parser_handle

    selected_parser: tuple[str, Any] | None = None
    for preferred in SUPPORTED_PARSER_MODULES:
        if preferred in parser_handles:
            selected_parser = parser_handles[preferred]
            break
    if selected_parser is None:
        return False, [], None

    observed.sort(key=lambda item: item["name"])
    return True, observed, selected_parser


def parse_with_gherkin_api(
    parser_handle: tuple[str, Any], text: str
) -> tuple[str, list[tuple[str, list[tuple[str, str]]]]] | None:
    """Parse Gherkin text strictly via the verified installed parser API."""
    parser_kind, parser_obj = parser_handle
    try:
        if parser_kind == "gherkin":
            document = parser_obj().parse(text)
            if not isinstance(document, dict):
                return None
            feature = document.get("feature")
            if not isinstance(feature, dict):
                return None
            feature_name = feature.get("name")
            children = feature.get("children")
            if not isinstance(feature_name, str) or not feature_name.strip():
                return None
            if not isinstance(children, list) or len(children) == 0:
                return None
            scenarios: list[tuple[str, list[tuple[str, str]]]] = []
            for child in children:
                if not isinstance(child, dict):
                    return None
                scenario = child.get("scenario")
                if not isinstance(scenario, dict):
                    continue
                name = scenario.get("name")
                raw_steps = scenario.get("steps")
                if not isinstance(name, str) or not name.strip() or not isinstance(raw_steps, list):
                    return None
                steps: list[tuple[str, str]] = []
                for step in raw_steps:
                    if not isinstance(step, dict):
                        return None
                    keyword = step.get("keyword")
                    step_text = step.get("text")
                    if not isinstance(keyword, str) or not isinstance(step_text, str):
                        return None
                    steps.append((keyword.strip(), step_text.strip()))
                scenarios.append((name.strip(), steps))
            if not scenarios:
                return None
            return feature_name.strip(), scenarios

        if parser_kind == "behave":
            feature = parser_obj(text)
            feature_name = getattr(feature, "name", None)
            raw_scenarios = getattr(feature, "scenarios", None)
            if not isinstance(feature_name, str) or not feature_name.strip():
                return None
            if not isinstance(raw_scenarios, list) or len(raw_scenarios) == 0:
                return None
            scenarios = []
            for scenario in raw_scenarios:
                name = getattr(scenario, "name", None)
                raw_steps = getattr(scenario, "steps", None)
                if not isinstance(name, str) or not name.strip() or not isinstance(raw_steps, list):
                    return None
                steps = []
                for step in raw_steps:
                    keyword = getattr(step, "keyword", None)
                    step_text = getattr(step, "name", None)
                    if not isinstance(keyword, str) or not isinstance(step_text, str):
                        return None
                    steps.append((keyword.strip(), step_text.strip()))
                scenarios.append((name.strip(), steps))
            if not scenarios:
                return None
            return feature_name.strip(), scenarios
    except Exception:
        return None
    return None


def exercise_parser_probe(parser_handle: tuple[str, Any]) -> bool:
    parsed = parse_with_gherkin_api(parser_handle, PROBE_FEATURE_TEXT)
    if parsed is None:
        return False
    feature_name, scenarios = parsed
    if feature_name != "Synthetic Probe" or len(scenarios) != 1:
        return False
    scenario_name, steps = scenarios[0]
    if scenario_name != "Parser probe check" or len(steps) != 2:
        return False
    return (
        steps[0] == ("Given", "a synthetic probe precondition")
        and steps[1] == ("Then", "the probe assertion holds")
    )


def resolve_scratch_dir(explicit_dir: str | None) -> str | None:
    candidate = explicit_dir or os.environ.get("TMPDIR") or os.getcwd()
    if not isinstance(candidate, str) or not candidate:
        return None
    try:
        real = os.path.realpath(candidate)
        if not os.path.isdir(real):
            return None
        return real
    except OSError:
        return None


def verify_scratch_outside_input(scratch_dir: str, fixture_path: str | None) -> bool:
    if not fixture_path:
        return True
    try:
        input_dir = os.path.dirname(os.path.realpath(fixture_path))
        rel = os.path.relpath(scratch_dir, input_dir)
        return rel == ".." or rel.startswith(".." + os.sep)
    except ValueError:
        return False


def _write_verify_and_cleanup_scratch(
    scratch_dir: str, payload_bytes: bytes
) -> tuple[str, dict[str, object] | None]:
    file_name = f"specguard-work-{os.getpid()}.json"
    target = os.path.join(scratch_dir, file_name)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd: int | None = None
    created = False
    primary_failed = False
    cleanup_failed = False
    evidence: dict[str, object] | None = None
    try:
        fd = os.open(target, flags, 0o600)
        created = True
        os.write(fd, payload_bytes)
        os.fsync(fd)
        os.close(fd)
        fd = None
        with open(target, "rb") as fh:
            observed = fh.read()
        if observed != payload_bytes:
            primary_failed = True
        else:
            evidence = {
                "verified": True,
                "relativeFileName": file_name,
                "byteLength": len(observed),
                "sha256": sha256_bytes(observed),
                "outsideReadOnlyInput": True,
            }
    except OSError:
        primary_failed = True
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                cleanup_failed = True
        if created:
            try:
                os.unlink(target)
            except OSError:
                cleanup_failed = True
    if cleanup_failed:
        return "cleanup_failed", evidence
    if primary_failed or evidence is None:
        return "failed", None
    return "ok", evidence


def create_and_verify_scratch_file(
    scratch_dir: str, payload_bytes: bytes
) -> dict[str, object] | None:
    status, evidence = _write_verify_and_cleanup_scratch(scratch_dir, payload_bytes)
    if status != "ok":
        return None
    return evidence


def read_regular_fixture(fixture_path: str) -> bytes | None:
    if not os.path.isabs(fixture_path) or os.path.islink(fixture_path):
        return None
    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(fixture_path, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > MAX_FIXTURE_BYTES:
            return None
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 8192)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_FIXTURE_BYTES:
                return None
            chunks.append(chunk)
        return b"".join(chunks)
    except OSError:
        return None
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def evaluate_synthetic_scenario(
    name: str, steps: list[tuple[str, str]]
) -> dict[str, object] | None:
    """Strictly evaluate pinned catalog steps. Return None on unsupported/missing steps."""
    if not steps:
        return None

    saw_given = False
    saw_when = False
    saw_then = False
    current_item_id: str | None = None
    validated = False
    requested_qty: int | None = None
    lookup_result: str | None = None
    assertions = 0
    passed = True
    active_keyword: str | None = None

    for raw_keyword, text in steps:
        if raw_keyword in ("Given", "When", "Then"):
            keyword = raw_keyword
            active_keyword = raw_keyword
        elif raw_keyword in ("And", "But") and active_keyword is not None:
            keyword = active_keyword
        else:
            return None

        if keyword == "Given":
            if saw_when or saw_then:
                return None
            saw_given = True
            item_match = GIVEN_ITEM_PRICE_RE.match(text)
            count_match = GIVEN_ITEM_COUNT_RE.match(text)
            if item_match:
                item_id = item_match.group(1)
                expected_price = int(item_match.group(2))
                entry = PUBLIC_CATALOG_ITEMS.get(item_id)
                current_item_id = item_id
                assertions += 1
                if not entry or entry["price"] != expected_price:
                    passed = False
            elif count_match:
                expected_count = int(count_match.group(1))
                assertions += 1
                if len(PUBLIC_CATALOG_ITEMS) != expected_count:
                    passed = False
            else:
                return None
        elif keyword == "When":
            if not saw_given or saw_then:
                return None
            saw_when = True
            qty_match = WHEN_QUANTITY_RE.match(text)
            lookup_match = WHEN_ITEM_LOOKUP_RE.match(text)
            if WHEN_VALIDATED_RE.match(text):
                if current_item_id is None:
                    return None
                validated = True
            elif qty_match:
                if current_item_id is None:
                    return None
                requested_qty = int(qty_match.group(1))
            elif lookup_match:
                req_item = lookup_match.group(1)
                lookup_result = "available" if req_item in PUBLIC_CATALOG_ITEMS else "not_found"
            else:
                return None
        else:
            if not saw_given or not saw_when:
                return None
            saw_then = True
            status_match = THEN_STATUS_RE.match(text)
            total_match = THEN_LINE_TOTAL_RE.match(text)
            lookup_result_match = THEN_LOOKUP_RESULT_RE.match(text)
            if status_match:
                if current_item_id is None or not validated:
                    return None
                entry = PUBLIC_CATALOG_ITEMS.get(current_item_id)
                assertions += 1
                if not entry or entry["status"] != status_match.group(1):
                    passed = False
            elif total_match:
                if current_item_id is None or requested_qty is None:
                    return None
                entry = PUBLIC_CATALOG_ITEMS.get(current_item_id)
                expected_total = int(total_match.group(1))
                assertions += 1
                if not entry or entry["price"] * requested_qty != expected_total:
                    passed = False
            elif lookup_result_match:
                if lookup_result is None:
                    return None
                assertions += 1
                if lookup_result != lookup_result_match.group(1):
                    passed = False
            else:
                return None

    if not (saw_given and saw_when and saw_then) or assertions <= 0:
        return None

    return {
        "name": name,
        "status": "passed" if passed else "failed",
        "assertionCount": assertions,
    }


def handle_probe(payload: dict[str, object], scratch_override: str | None) -> None:
    inputs = payload.get("inputs")
    if not isinstance(inputs, dict):
        emit_probe_unavailable("runtime_unavailable")
        return

    rt_ok, actual_py_version, actual_rt_digest = verify_python_runtime(inputs)
    if not rt_ok or actual_py_version is None or actual_rt_digest is None:
        emit_probe_unavailable("runtime_unavailable")
        return

    deps_ok, observed_deps, parser_handle = verify_dependencies(inputs.get("gherkinDependencies"))
    if not deps_ok or parser_handle is None or not exercise_parser_probe(parser_handle):
        emit_probe_unavailable("dependency_unavailable")
        return

    scratch_dir = resolve_scratch_dir(scratch_override)
    if scratch_dir is None:
        emit_probe_unavailable("sandbox_denied")
        return

    try:
        with tempfile.NamedTemporaryFile(
            dir=scratch_dir, prefix="specguard-probe-", suffix=".tmp", delete=True
        ) as probe_file:
            probe_file.write(b"probe")
            probe_file.flush()
    except OSError:
        emit_probe_unavailable("sandbox_denied")
        return

    evidence_digest = sha256_bytes(
        canonical_json(
            {
                "pythonVersion": actual_py_version,
                "pythonRuntimeDigest": actual_rt_digest,
                "gherkinDependencies": observed_deps,
                "scratchWritable": True,
            }
        ).encode("utf-8")
    )
    emit({"ready": True, "evidenceDigest": evidence_digest})


def handle_run(
    payload: dict[str, object], fixture_path: str | None, scratch_override: str | None
) -> None:
    inputs = payload.get("inputs")
    if not isinstance(inputs, dict):
        emit_run_unavailable("runtime_unavailable")
        return

    rt_ok, actual_py_version, actual_rt_digest = verify_python_runtime(inputs)
    if not rt_ok or actual_py_version is None or actual_rt_digest is None:
        emit_run_unavailable("runtime_unavailable")
        return

    deps_ok, observed_deps, parser_handle = verify_dependencies(inputs.get("gherkinDependencies"))
    if not deps_ok or parser_handle is None or not exercise_parser_probe(parser_handle):
        emit_run_unavailable("dependency_unavailable")
        return

    fixture_name = inputs.get("fixtureName")
    expected_fixture_digest = inputs.get("fixtureDigest")
    if (
        not fixture_path
        or fixture_name not in ("passing", "failing")
        or not isinstance(expected_fixture_digest, str)
        or not SHA256_RE.match(expected_fixture_digest)
    ):
        emit_run_unavailable("fixture_unavailable")
        return

    fixture_before = read_regular_fixture(fixture_path)
    if fixture_before is None:
        emit_run_unavailable("fixture_unavailable")
        return

    digest_before = sha256_bytes(fixture_before)
    if not hmac.compare_digest(digest_before, expected_fixture_digest):
        emit_run_unavailable("fixture_unavailable")
        return

    scratch_dir = resolve_scratch_dir(scratch_override)
    if scratch_dir is None or not verify_scratch_outside_input(scratch_dir, fixture_path):
        emit_run_unavailable("sandbox_denied")
        return

    try:
        fixture_text = fixture_before.decode("utf-8")
    except UnicodeDecodeError:
        emit_run_unavailable("fixture_unavailable")
        return

    parsed = parse_with_gherkin_api(parser_handle, fixture_text)
    if parsed is None:
        emit_run_unavailable("fixture_unavailable")
        return

    _feature_name, scenarios = parsed
    seen_names: set[str] = set()
    results: list[dict[str, object]] = []
    for scenario_name, steps in scenarios:
        if scenario_name in seen_names:
            emit_run_unavailable("fixture_unavailable")
            return
        seen_names.add(scenario_name)
        evaluated = evaluate_synthetic_scenario(scenario_name, steps)
        if evaluated is None:
            emit_run_unavailable("fixture_unavailable")
            return
        results.append(evaluated)

    passed = sum(1 for item in results if item["status"] == "passed")
    failed = sum(1 for item in results if item["status"] == "failed")

    work_payload = canonical_json(
        {
            "fixtureName": fixture_name,
            "fixtureDigest": digest_before,
            "scenarioCount": len(results),
        }
    ).encode("utf-8")
    scratch_status, scratch_evidence = _write_verify_and_cleanup_scratch(scratch_dir, work_payload)
    if scratch_status == "failed":
        emit_run_unavailable("sandbox_denied")
        return

    fixture_after = read_regular_fixture(fixture_path)
    if fixture_after is None:
        if scratch_status == "cleanup_failed":
            emit(
                {
                    "unknown": True,
                    "reason": "contradictory_observation",
                    "diagnosticCode": "scratch_cleanup_failed",
                }
            )
            return
        emit_run_unavailable("fixture_unavailable")
        return
    digest_after = sha256_bytes(fixture_after)

    if scratch_status == "cleanup_failed":
        if (
            failed > 0
            and scratch_evidence is not None
            and digest_before == digest_after == expected_fixture_digest
        ):
            emit(
                {
                    "trusted": True,
                    "pythonVersion": actual_py_version,
                    "pythonRuntimeDigest": actual_rt_digest,
                    "gherkinDependencies": observed_deps,
                    "fixtureName": fixture_name,
                    "fixtureDigest": expected_fixture_digest,
                    "scratchTempFileCreated": scratch_evidence,
                    "inputDigestBefore": digest_before,
                    "inputDigestAfter": digest_after,
                    "inputUnchanged": True,
                    "scenarioCounts": {
                        "total": len(results),
                        "passed": passed,
                        "failed": failed,
                        "skipped": 0,
                    },
                    "scenarios": results,
                    "diagnosticCode": "scratch_cleanup_failed",
                }
            )
            return
        emit(
            {
                "unknown": True,
                "reason": "contradictory_observation",
                "diagnosticCode": "scratch_cleanup_failed",
            }
        )
        return

    if scratch_evidence is None:
        emit_run_unavailable("sandbox_denied")
        return

    emit(
        {
            "trusted": True,
            "pythonVersion": actual_py_version,
            "pythonRuntimeDigest": actual_rt_digest,
            "gherkinDependencies": observed_deps,
            "fixtureName": fixture_name,
            "fixtureDigest": expected_fixture_digest,
            "scratchTempFileCreated": scratch_evidence,
            "inputDigestBefore": digest_before,
            "inputDigestAfter": digest_after,
            "inputUnchanged": digest_before == digest_after == expected_fixture_digest,
            "scenarioCounts": {
                "total": len(results),
                "passed": passed,
                "failed": failed,
                "skipped": 0,
            },
            "scenarios": results,
        }
    )


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--mode", required=True, choices=("probe", "run"))
    parser.add_argument("--fixture-path", default=None)
    parser.add_argument("--scratch-dir", default=None)
    args = parser.parse_args()

    payload = read_stdin_payload()
    if payload is None:
        if args.mode == "probe":
            emit_probe_unavailable("runtime_unavailable")
        else:
            emit_run_unavailable("runtime_unavailable")
        return 0

    if args.mode == "probe":
        handle_probe(payload, args.scratch_dir)
    else:
        handle_run(payload, args.fixture_path, args.scratch_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
