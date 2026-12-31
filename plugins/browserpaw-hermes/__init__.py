"""BrowserPaw native plugin for Hermes Agent (v5 CLI-first).

Registers the read-only canonical BrowserPaw Agent Skill via ``ctx.register_skill``
and exposes a single ``browserpaw`` tool that invokes the local ``browserpaw`` CLI
without shell expansion, enforces Hermes file-safety rules and installer restrictions,
and includes ``MEDIA:<path>`` lines for local screenshot files.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
from threading import Lock, Thread
from pathlib import Path
from typing import Any

PLUGIN_ROOT = Path(__file__).resolve().parent
SKILL_FILE = PLUGIN_ROOT / "skills" / "browserpaw" / "SKILL.md"

DEFAULT_TIMEOUT_SECONDS = 120.0
MIN_TIMEOUT_SECONDS = 5.0
MAX_TIMEOUT_SECONDS = 600.0
TIMEOUT_GRACE_SECONDS = 15.0
MAX_DERIVED_TIMEOUT_SECONDS = 315.0
MAX_ARGS = 128
MAX_JSON_INPUT_BYTES = 8 * 1024 * 1024
IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})
RECIPE_ID_PATTERN = re.compile(r"^[a-z][a-z0-9-]{0,63}$")
TEMPLATE_PLACEHOLDER_PATTERN = re.compile(r"\{\{([a-zA-Z0-9_-]{1,64})\}\}")
CLI_VERSION_PATTERN = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9a-z.-]+)?", re.I)


def _plugin_cli_version() -> str | None:
    try:
        manifest = (PLUGIN_ROOT / "plugin.yaml").read_text(encoding="utf-8")
        version = re.search(
            r"""^version:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9a-z.-]+)?)['"]?\s*$""",
            manifest,
            re.M | re.I,
        )
        if version:
            return version.group(1)
    except (OSError, UnicodeError):
        pass
    return None


def _cli_package_spec() -> str:
    version = _plugin_cli_version()
    return f"browserpaw@{version}" if version else "browserpaw"

BROWSERPAW_TOOL_SCHEMA: dict[str, Any] = {
    "name": "browserpaw",
    "description": (
        "Run a BrowserPaw v5 CLI command against the user's connected Chrome/Chromium "
        "browser or ~/.browserpaw learned workflows. Pass arguments as an argv list, "
        "e.g. ['search', 'INTENT', '--brief'], ['route', 'URL', '--run'] for a site reader, "
        "['task', 'start', 'research', '--json'], ['observe', '--task', 'ID'], or "
        "['screenshot', '--task', 'ID']. Output paths (--out) are confined to "
        "~/.browserpaw/out (omit --out for default managed output), local file reads "
        "are checked against Hermes file-safety rules, and installer commands "
        "(setup, uninstall, doctor --fix) and --reveal are user-only. "
        "Hermes closes stdin (DEVNULL), so use a permitted file instead of '-' for piped input. "
        "Load skill_view('browserpaw:browserpaw') "
        "first when you need the full workflow contract. When screenshot output includes "
        "MEDIA:<path> lines, preserve those MEDIA: lines verbatim in your final reply so "
        "Hermes gateways deliver the images."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "args": {
                "type": "array",
                "items": {"type": "string"},
                "description": (
                    "Command arguments passed directly to the browserpaw executable without a shell "
                    "(for example ['status'] or ['open', 'https://example.com', '--task', 't1'])."
                ),
            },
            "timeout": {
                "type": "number",
                "description": "Optional per-command timeout in seconds (5 to 600).",
            },
        },
        "required": ["args"],
    },
}

REFUSED_INSTALLER_COMMANDS = frozenset({"setup", "uninstall"})
FILE_LOAD_COMMANDS = frozenset({"batch", "recipe save", "recipe install", "recipe lint", "workflow save"})


def _load_policy_manifest(file: Path) -> dict[str, dict[str, bool]] | None:
    try:
        policy = json.loads(file.read_text(encoding="utf-8"))
        commands = policy["COMMAND_OPTIONS"]
        if not isinstance(commands, dict) or not commands:
            return None
        value_options: set[str] = set()
        boolean_options: set[str] = set()
        for name, options in commands.items():
            if (
                not re.fullmatch(r"[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*){0,2}", name)
                or not isinstance(options, dict)
                or options.get("json") is not False
                or options.get("help") is not False
            ):
                return None
            for key, takes_value in options.items():
                if not re.fullmatch(r"[a-z][a-z0-9-]*", key) or not isinstance(takes_value, bool):
                    return None
                (value_options if takes_value else boolean_options).add(key)
        positional = FILE_LOAD_COMMANDS | {"upload", "recipe patch"}
        if (
            policy["TWO_WORD_COMMANDS"] != sorted(name for name in commands if name.count(" ") == 1)
            or policy["THREE_WORD_COMMANDS"] != sorted(name for name in commands if name.count(" ") == 2)
            or policy["VALUE_OPTIONS"] != sorted(value_options)
            or policy["BOOLEAN_OPTIONS"] != sorted(boolean_options)
            or policy["POSITIONAL_PATH_COMMAND_OPTIONS"] != {name: commands[name] for name in positional}
        ):
            return None
        return commands
    except (OSError, ValueError, KeyError, TypeError):
        return None


COMMAND_OPTIONS = _load_policy_manifest(PLUGIN_ROOT / "policy-manifest.json")

HOME_CREDENTIAL_FILES = (
    ".netrc",
    "_netrc",
    ".pgpass",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
)
HOME_CREDENTIAL_DIRS = (
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".docker",
    ".azure",
    ".config/gh",
    ".config/gcloud",
)
BLOCKED_PROJECT_ENV_BASENAMES = frozenset(
    {
        ".env",
        ".env.local",
        ".env.development",
        ".env.production",
        ".env.test",
        ".env.staging",
        ".envrc",
    }
)
HERMES_CREDENTIAL_FILES = (
    "auth.json",
    "auth.json.corrupt",
    "auth.lock",
    ".anthropic_oauth.json",
    ".env",
    ".op.env",
    "webhook_subscriptions.json",
    "auth/google_oauth.json",
    "google_token.json",
    "google_client_secret.json",
    "google_oauth_pending.json",
    "bws_cache.json",
    "bws_cache.enc.json",
    "op_cache.json",
    "photon-sidecar.json",
    "cache/bws_cache.json",
    "cache/bws_cache.enc.json",
    "cache/op_cache.json",
    "runtime/photon-sidecar.json",
)
HERMES_READ_DENIED_DIRS = (
    "skills/.hub",
    "mcp-tokens",
    "browser-profile",
    "vault",
    "webapp",
    "pairing",
    "platforms/pairing",
    "whatsapp/session",
    "platforms/whatsapp/session",
    "matrix/store",
    "platforms/matrix/store",
)
HERMES_WRITE_PROTECTED_SUBPATHS = (
    "state.db",
    "sessions",
    "plugins",
    "skills",
    *HERMES_READ_DENIED_DIRS,
)
BLOCKED_DEVICE_PATHS = frozenset(
    {
        "/dev/zero",
        "/dev/random",
        "/dev/urandom",
        "/dev/full",
        "/dev/stdin",
        "/dev/tty",
        "/dev/console",
        "/dev/stdout",
        "/dev/stderr",
        "/dev/fd/0",
        "/dev/fd/1",
        "/dev/fd/2",
    }
)
BLOCKED_PROC_SUFFIXES = (
    "/fd/0",
    "/fd/1",
    "/fd/2",
    "/environ",
    "/cmdline",
    "/maps",
    "/smaps",
    "/smaps_rollup",
    "/numa_maps",
    "/mem",
    "/auxv",
    "/pagemap",
)


def _clamp_timeout(value: Any, fallback: float = DEFAULT_TIMEOUT_SECONDS) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return fallback
    if parsed != parsed:  # NaN
        return fallback
    return max(MIN_TIMEOUT_SECONDS, min(MAX_TIMEOUT_SECONDS, parsed))


def _cli_requested_timeout_seconds(argv: list[str]) -> float | None:
    """Return the largest explicit CLI --timeout value in seconds.

    BrowserPaw wait/download/eval/ask-human/scroll accept millisecond budgets. The
    plugin must not kill the child process before the CLI's own operation budget
    can expire, otherwise a dispatched write loses its execution status.
    """
    end = argv.index("--") if "--" in argv else len(argv)
    requested: list[float] = []
    index = 0
    while index < end:
        token = argv[index]
        raw_value: str | None = None
        if token == "--timeout":
            if index + 1 < end:
                raw_value = argv[index + 1]
                index += 1
        elif token.startswith("--timeout="):
            _, _, raw_value = token.partition("=")
        if raw_value is not None:
            try:
                milliseconds = float(raw_value)
            except (TypeError, ValueError):
                milliseconds = float("nan")
            if math.isfinite(milliseconds) and milliseconds > 0:
                requested.append(milliseconds / 1000.0)
        index += 1
    return max(requested) if requested else None


def _effective_subprocess_timeout(base_timeout: float, argv: list[str]) -> float:
    requested = _cli_requested_timeout_seconds(argv)
    if requested is None:
        return base_timeout
    return min(
        MAX_DERIVED_TIMEOUT_SECONDS,
        max(base_timeout, requested + TIMEOUT_GRACE_SECONDS),
    )


def _read_config(ctx: Any) -> tuple[str, float]:
    cli_path = ""
    timeout = DEFAULT_TIMEOUT_SECONDS
    get_config = getattr(ctx, "get_config", None)
    if callable(get_config):
        try:
            raw_cli = get_config("cli_path", "")
            if isinstance(raw_cli, str):
                cli_path = raw_cli.strip()
            raw_timeout = get_config("timeout_seconds", DEFAULT_TIMEOUT_SECONDS)
            timeout = _clamp_timeout(raw_timeout, DEFAULT_TIMEOUT_SECONDS)
        except Exception:
            pass
    return cli_path, timeout


def _resolve_cli(configured_path: str = "") -> str | None:
    if configured_path:
        candidate = Path(configured_path).expanduser()
        if candidate.is_file():
            return str(candidate)
        return None
    return shutil.which("browserpaw")


def _npm_cli(package_dir: Path) -> tuple[Path, str | None] | None:
    try:
        with (package_dir / "package.json").open(encoding="utf-8") as manifest:
            data = json.loads(manifest.read(131073))
        if not isinstance(data, dict) or data.get("name") != "browserpaw":
            return None
        bin_map = data.get("bin")
        entry = bin_map.get("browserpaw") if isinstance(bin_map, dict) else bin_map
        if not isinstance(entry, str) or Path(entry).is_absolute() or ".." in Path(entry).parts:
            return None
        target = (package_dir / entry).resolve()
        target.relative_to(package_dir.resolve())
        if target.suffix.lower() not in {".cjs", ".mjs", ".js"} or not target.is_file():
            return None
        version = data.get("version")
        return target, version if isinstance(version, str) and CLI_VERSION_PATTERN.fullmatch(version) else None
    except (OSError, RuntimeError, ValueError):
        return None


def _cli_command(exe: str) -> tuple[tuple[str, ...], str | None] | None:
    selected = Path(exe)
    suffix = selected.suffix.lower()
    if suffix in {".cmd", ".bat", ".ps1"}:
        if selected.stem.lower() != "browserpaw":
            return None
        # Windows may route batch shims through a shell even with shell=False.
        for directory in (
            selected.parent / "node_modules" / "browserpaw",
            selected.parent.parent / "browserpaw",
        ):
            package = _npm_cli(directory)
            if package is not None:
                script, version = package
                break
        else:
            return None
    else:
        try:
            script = selected.resolve()
        except (OSError, RuntimeError):
            return None
        version = None
        for directory in script.parents[:3]:
            package = _npm_cli(directory)
            if package is not None and package[0] == script:
                version = package[1]
                break
        if suffix not in {".cjs", ".mjs", ".js"}:
            return (exe,), version

    node_name = "node.exe" if sys.platform == "win32" else "node"
    local_node = selected.parent / node_name
    node = str(local_node) if local_node.is_file() else shutil.which(node_name)
    if not node or (sys.platform == "win32" and Path(node).suffix.lower() != ".exe"):
        return None
    return (node, str(script)), version


def _cli_version_warning(installed: str | None) -> str | None:
    expected = _plugin_cli_version()
    if installed and expected and installed != expected and CLI_VERSION_PATTERN.fullmatch(installed):
        return (
            f"Installed BrowserPaw CLI {installed} differs from plugin version {expected}. "
            f"Use your usual install method to align the CLI with browserpaw@{expected}."
        )
    return None


def _probe_cli_version(command: tuple[str, ...], env: dict[str, str]) -> str | None:
    try:
        completed = subprocess.run(
            [*command, "--version"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=0.75,
            shell=False,
            check=False,
            env=env,
        )
        return completed.stdout.strip() if completed.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return None


def _browserpaw_home() -> Path:
    return Path(os.environ.get("BROWSERPAW_HOME") or Path.home() / ".browserpaw")


def _managed_out_root() -> Path:
    return (_browserpaw_home() / "out").resolve()


def _deny_key(path: str | Path) -> str:
    text = os.fspath(path)
    return text.casefold() if sys.platform in ("darwin", "win32") else text


def _deny_path_under(resolved: str | Path, base: str | Path) -> bool:
    target, root = _deny_key(resolved), _deny_key(base)
    return target == root or target.startswith(root.rstrip(os.sep) + os.sep)


def _is_nt_or_unc_path(raw: str) -> bool:
    if any(char in raw for char in "\r\n\x00"):
        return True
    return raw.startswith(("\\\\?\\", "\\\\.\\", "\\??\\", "//?/", "//./", "\\\\", "//"))


def _expand_and_resolve(raw: str, label: str) -> tuple[Path | None, Path | None, str | None]:
    if not isinstance(raw, str) or not raw.strip():
        return None, None, f"Path for {label} must be a non-empty string."
    if _is_nt_or_unc_path(raw):
        return None, None, f"Access denied for {label}: NT/device-namespace and UNC paths are not allowed."
    if raw.startswith("~"):
        if raw != "~" and not raw.startswith(("~/", "~\\")):
            return None, None, f"Access denied for {label}: user-specific tilde paths are not allowed."
        expanded = os.path.expanduser(raw)
    else:
        expanded = raw
    try:
        candidate = Path(os.path.abspath(expanded))
        resolved = candidate.resolve(strict=False)
    except (OSError, RuntimeError, ValueError) as exc:
        return None, None, f"Invalid path for {label}: {exc}"
    return candidate, resolved, None


def _hermes_home_dirs() -> list[Path]:
    candidates: list[Path] = []
    env_home = os.environ.get("HERMES_HOME", "").strip()
    if env_home:
        candidates.append(Path(env_home).expanduser())
    default_root = Path.home() / ".hermes"
    candidates.append(default_root)
    profiles_dir = default_root / "profiles"
    try:
        if profiles_dir.is_dir():
            for child in profiles_dir.iterdir():
                if child.is_dir():
                    candidates.append(child)
    except OSError:
        pass
    resolved: list[Path] = []
    for item in candidates:
        try:
            resolved.append(item.resolve())
        except OSError:
            pass
    return list(dict.fromkeys(resolved))


def _hermes_write_denied_error(paths: tuple[str, ...]) -> str | None:
    try:
        from agent.file_safety import is_write_denied
    except ImportError:
        return None
    try:
        from agent.file_safety import get_write_denied_error
    except ImportError:
        get_write_denied_error = None
    for candidate in dict.fromkeys(paths):
        if is_write_denied(candidate):
            if callable(get_write_denied_error):
                detail = get_write_denied_error(candidate)
                if detail:
                    return detail
            return f"Write denied by Hermes file safety: '{candidate}'."
    return None


def _hermes_read_blocked_error(paths: tuple[str, ...]) -> str | None:
    try:
        from agent.file_safety import raise_if_read_blocked
    except ImportError:
        return None
    for candidate in dict.fromkeys(paths):
        try:
            raise_if_read_blocked(candidate)
        except ValueError as exc:
            return str(exc) or f"Read denied by Hermes file safety: '{candidate}'."
    return None


def _is_blocked_device_or_proc(path_text: str) -> bool:
    normalized = os.path.normpath(path_text)
    if normalized in BLOCKED_DEVICE_PATHS:
        return True
    return normalized.startswith("/proc/") and normalized.endswith(BLOCKED_PROC_SUFFIXES)


def _fallback_read_blocked_error(raw: str, candidate: Path, resolved: Path) -> str | None:
    if _is_blocked_device_or_proc(os.path.expanduser(raw)) or _is_blocked_device_or_proc(str(resolved)):
        return f"Access denied: '{raw}' is a blocked device or process file."
    if (
        candidate.name.casefold() in BLOCKED_PROJECT_ENV_BASENAMES
        or resolved.name.casefold() in BLOCKED_PROJECT_ENV_BASENAMES
    ):
        return f"Access denied: '{raw}' is a secret-bearing environment file."
    for hermes_dir in _hermes_home_dirs():
        for rel_file in HERMES_CREDENTIAL_FILES:
            if _deny_key(resolved) == _deny_key((hermes_dir / rel_file).resolve(strict=False)):
                return f"Access denied: '{raw}' is a protected Hermes credential file."
        for rel_dir in HERMES_READ_DENIED_DIRS:
            if _deny_path_under(resolved, (hermes_dir / rel_dir).resolve(strict=False)):
                return f"Access denied: '{raw}' is inside a protected Hermes directory."
    home = Path.home().resolve()
    for rel_file in HOME_CREDENTIAL_FILES:
        if _deny_key(resolved) == _deny_key((home / rel_file).resolve(strict=False)):
            return f"Access denied: '{raw}' is a protected credential file."
    for rel_dir in HOME_CREDENTIAL_DIRS:
        if _deny_path_under(resolved, (home / rel_dir).resolve(strict=False)):
            return f"Access denied: '{raw}' is inside a protected credential directory."
    bp_home = _browserpaw_home().resolve()
    for secret_name in ("token", "host.json"):
        if _deny_key(resolved) == _deny_key((bp_home / secret_name).resolve(strict=False)):
            return f"Access denied: '{raw}' is a BrowserPaw internal bridge file."
    return None


def _fallback_write_denied_error(resolved: Path) -> str | None:
    safe_roots_env = os.environ.get("HERMES_WRITE_SAFE_ROOT", "")
    if safe_roots_env:
        safe_roots: list[Path] = []
        for item in filter(None, safe_roots_env.split(os.pathsep)):
            try:
                safe_roots.append(Path(item).expanduser().resolve())
            except OSError:
                pass
        if safe_roots and not any(resolved.is_relative_to(root) for root in safe_roots):
            return f"Write denied: '{resolved}' is outside HERMES_WRITE_SAFE_ROOT."
    for hermes_dir in _hermes_home_dirs():
        for rel_file in HERMES_CREDENTIAL_FILES:
            if _deny_key(resolved) == _deny_key((hermes_dir / rel_file).resolve(strict=False)):
                return f"Write denied: '{resolved}' is a protected Hermes file."
        for rel_sub in HERMES_WRITE_PROTECTED_SUBPATHS:
            if _deny_path_under(resolved, (hermes_dir / rel_sub).resolve(strict=False)):
                return f"Write denied: '{resolved}' is inside a protected Hermes directory."
    home = Path.home().resolve()
    for rel_file in HOME_CREDENTIAL_FILES:
        if _deny_key(resolved) == _deny_key((home / rel_file).resolve(strict=False)):
            return f"Write denied: '{resolved}' is a protected credential file."
    for rel_dir in HOME_CREDENTIAL_DIRS:
        if _deny_path_under(resolved, (home / rel_dir).resolve(strict=False)):
            return f"Write denied: '{resolved}' is inside a protected credential directory."
    return None


def _validate_write_path(
    raw: str, *, option_name: str, allow_out_root_dir: bool = False
) -> tuple[str | None, str | None]:
    if "{{" in raw or "}}" in raw:
        return None, f"Write path for '{option_name}' cannot contain unresolved template placeholders."
    candidate, resolved, err = _expand_and_resolve(raw, option_name)
    if err or candidate is None or resolved is None:
        return None, err
    try:
        if candidate.is_symlink():
            return None, f"Write denied for '{option_name}': symbolic links are not allowed."
    except OSError as exc:
        return None, f"Invalid path for '{option_name}': {exc}"

    hermes_err = _hermes_write_denied_error((raw, str(candidate), str(resolved)))
    if hermes_err:
        return None, hermes_err
    fallback_err = _fallback_write_denied_error(resolved)
    if fallback_err:
        return None, fallback_err

    out_root = _managed_out_root()
    out_root_err = _hermes_write_denied_error((str(out_root),))
    if out_root_err:
        return None, out_root_err

    inside_out = resolved.is_relative_to(out_root) and (allow_out_root_dir or resolved != out_root)
    if not inside_out:
        return (
            None,
            f"Write path for '{option_name}' must stay within '{out_root}' "
            "(omit '--out' to use BrowserPaw's managed output directory).",
        )
    return str(resolved), None


def _validate_read_path(
    raw: str, *, label: str
) -> tuple[str | None, str | None]:
    # Hermes always spawns BrowserPaw with stdin=DEVNULL. A literal "-" would
    # therefore resolve to an empty stream and could clear a fill target or break
    # batch JSON parsing, so stdin placeholders are rejected for every command.
    if raw.strip() == "-":
        return (
            None,
            f"Read path for {label} cannot be '-' (stdin): Hermes runs BrowserPaw "
            "with stdin closed (DEVNULL), so piped input would be empty. "
            "Pass a regular file path instead.",
        )
    if "{{" in raw or "}}" in raw:
        return None, f"Read path for {label} cannot contain unresolved template placeholders."
    candidate, resolved, err = _expand_and_resolve(raw, label)
    if err or candidate is None or resolved is None:
        return None, err

    hermes_err = _hermes_read_blocked_error((raw, str(candidate), str(resolved)))
    if hermes_err:
        return None, hermes_err
    fallback_err = _fallback_read_blocked_error(raw, candidate, resolved)
    if fallback_err:
        return None, fallback_err
    return str(resolved), None


def _load_json_input_file(file_path: str, label: str) -> tuple[Any, str | None]:
    target = Path(file_path)
    try:
        if not target.is_file():
            return None, f"{label} not found or is not a regular file: {file_path}"
        size = target.stat().st_size
        if size > MAX_JSON_INPUT_BYTES:
            return None, f"{label} exceeds maximum allowed size (8 MiB): {file_path}"
        raw_text = target.read_text(encoding="utf-8")
    except OSError as exc:
        return None, f"Failed to read {label}: {exc}"
    try:
        return json.loads(raw_text), None
    except json.JSONDecodeError:
        return None, f"{label} is not valid JSON: {file_path}"


def _validate_saved_recipe_steps(
    recipe_id: str, raw_kv_operands: list[str], *, candidate_only: bool
) -> str | None:
    if not RECIPE_ID_PATTERN.fullmatch(recipe_id):
        return None
    recipes_dir = _browserpaw_home() / "recipes"
    candidates = (
        (recipes_dir / f"{recipe_id}.candidate.json",)
        if candidate_only
        else (recipes_dir / f"{recipe_id}.json", recipes_dir / f"{recipe_id}.candidate.json")
    )
    recipe_file = next((path for path in candidates if path.exists() or path.is_symlink()), None)
    if recipe_file is None:
        return None
    try:
        if recipe_file.is_symlink() or not recipe_file.is_file():
            return f"Saved recipe '{recipe_id}' must be a regular non-symlink file."
        if recipe_file.stat().st_size > MAX_JSON_INPUT_BYTES:
            return f"Saved recipe '{recipe_id}' exceeds maximum allowed size."
        data = json.loads(recipe_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return f"Failed to validate saved recipe '{recipe_id}': {exc}"
    if not isinstance(data, dict) or not isinstance(data.get("steps"), list):
        return None

    values: dict[str, str] = {}
    raw_inputs = data.get("inputs")
    if isinstance(raw_inputs, dict):
        for key, spec in raw_inputs.items():
            if isinstance(key, str) and isinstance(spec, dict) and spec.get("default") is not None:
                values[key] = str(spec["default"])
    for token in raw_kv_operands:
        if "=" in token:
            key, _, val = token.partition("=")
            if key:
                values[key] = val

    for step in data["steps"]:
        if not isinstance(step, list) or not step or not all(isinstance(part, str) for part in step):
            return f"Saved recipe '{recipe_id}' contains an invalid step."
        expanded_step = [
            TEMPLATE_PLACEHOLDER_PATTERN.sub(
                lambda match: values.get(match.group(1), match.group(0)), part
            )
            for part in step
        ]
        _, _, err = _validate_and_sanitize_argv(expanded_step, allow_nested=False)
        if err:
            return f"Blocked step in recipe '{recipe_id}': {err}"
    return None


def _validate_and_sanitize_argv(
    argv: list[str], *, allow_nested: bool = True
) -> tuple[list[str] | None, str | None, str | None]:
    if COMMAND_OPTIONS is None:
        return None, None, "BrowserPaw Hermes policy is unavailable or invalid. Reinstall the plugin."
    sanitized = list(argv)
    cmd_start = 1 if sanitized and sanitized[0] == "--json" else 0
    if cmd_start >= len(sanitized):
        return None, None, "Missing BrowserPaw subcommand."

    first = sanitized[cmd_start]
    if first in ("--help", "-h", "--version", "-V"):
        return sanitized, first, None
    if first == "help":
        return sanitized, "help", None
    if first.startswith("-"):
        return None, None, f"Unknown command or misplaced flag '{first}'. Run browserpaw help."
    if not allow_nested and ("{{" in first or "}}" in first):
        return None, None, "Template placeholders are not allowed in subcommand names."
    if not re.fullmatch(r"[a-z][a-z0-9-]*", first):
        return None, None, "Pass each subcommand word as a separate argument."

    cmd = first
    rest_start = cmd_start + 1
    for width in (3, 2):
        end = cmd_start + width
        words = sanitized[cmd_start:end]
        qualified = " ".join(words)
        if len(words) == width and all(" " not in word for word in words) and qualified in COMMAND_OPTIONS:
            cmd, rest_start = qualified, end
            break
    command_options = COMMAND_OPTIONS.get(cmd)
    if command_options is None:
        return None, None, f"Unknown subcommand '{cmd}'. Run browserpaw help."

    if cmd in REFUSED_INSTALLER_COMMANDS:
        return (
            None,
            None,
            f"Subcommand '{cmd}' is an installation command reserved for the user and cannot be called by the agent.",
        )
    if not allow_nested and (
        cmd in (
            "batch", "route", "recipe save", "recipe patch", "recipe run", "recipe validate",
            "recipe install", "recipe lint", "recipe export", "recipe record", "recipe rollback",
            "workflow save", "workflow run", "workflow resume", "workflow cancel", "workflow rm", "workflow rollback",
        ) or cmd.startswith(("recipe record ", "context learn "))
    ):
        return None, None, f"Subcommand '{cmd}' is not allowed inside a batch or recipe step."

    operands: list[tuple[int, str]] = []
    batch_steps_option: tuple[int, bool, str] | None = None
    index = rest_start
    while index < len(sanitized):
        token = sanitized[index]
        if token == "--":
            for operand_idx in range(index + 1, len(sanitized)):
                operands.append((operand_idx, sanitized[operand_idx]))
            break
        if not token.startswith("--"):
            operands.append((index, token))
            index += 1
            continue

        key, sep, inline_val = token[2:].partition("=")
        has_inline = bool(sep)

        if cmd == "doctor" and key == "fix":
            return (
                None,
                None,
                "Subcommand 'doctor --fix' modifies host registration and cannot be called by the agent. "
                "Run read-only 'doctor' instead.",
            )
        if key == "skill-dir":
            return (
                None,
                None,
                "Option '--skill-dir' is restricted to user-run installation commands and cannot be called by the agent.",
            )
        if key == "reveal":
            return None, None, "Option '--reveal' is reserved for the user and cannot be called by the agent."

        if key not in command_options:
            return None, None, f"Unknown option '--{key}' for '{cmd}'."
        takes_value = command_options[key]
        if not takes_value and has_inline:
            return None, None, f"Option '--{key}' does not take a value."

        if key in ("out", "input") or (key == "file" and cmd != "downloads rm"):
            if has_inline:
                raw_val = inline_val
                val_index = index
            else:
                if index + 1 >= len(sanitized) or sanitized[index + 1].startswith("--"):
                    return None, None, f"Missing value for option '--{key}'."
                val_index = index + 1
                raw_val = sanitized[val_index]
                index += 1

            if key == "out":
                checked, err = _validate_write_path(
                    raw_val, option_name="--out", allow_out_root_dir=(cmd == "download")
                )
            elif key == "input":
                checked, err = _validate_read_path(raw_val, label="--input")
            else:
                checked, err = _validate_read_path(raw_val, label="--file")
            if err or checked is None:
                return None, None, err
            if has_inline:
                sanitized[val_index] = f"--{key}={checked}"
            else:
                sanitized[val_index] = checked
            index += 1
            continue

        if takes_value and not has_inline:
            if index + 1 >= len(sanitized) or sanitized[index + 1].startswith("--"):
                return None, None, f"Missing value for option '--{key}'."
            if cmd == "batch" and key == "steps":
                if batch_steps_option is not None:
                    return None, None, "Option '--steps' cannot be specified more than once."
                batch_steps_option = (index + 1, False, sanitized[index + 1])
            index += 1
        elif cmd == "batch" and key == "steps" and has_inline:
            if batch_steps_option is not None:
                return None, None, "Option '--steps' cannot be specified more than once."
            batch_steps_option = (index, True, inline_val)
        index += 1

    if cmd == "upload":
        for operand_idx, raw_file in operands[1:]:
            checked, err = _validate_read_path(raw_file, label="upload file")
            if err or checked is None:
                return None, None, err
            sanitized[operand_idx] = checked
    elif cmd in FILE_LOAD_COMMANDS:
        if cmd == "batch" and batch_steps_option is not None:
            if operands:
                return None, None, "Use either a batch FILE/- operand or --steps JSON, not both."
            val_index, has_inline, raw_steps = batch_steps_option
            if len(raw_steps.encode("utf-8")) > MAX_JSON_INPUT_BYTES:
                return None, None, "Batch --steps exceeds maximum allowed size (8 MiB)."
            try:
                parsed_steps = json.loads(raw_steps)
            except json.JSONDecodeError:
                return None, None, "Batch --steps is not valid JSON."
            if not isinstance(parsed_steps, list) or not parsed_steps:
                return None, None, "Batch --steps must be a non-empty JSON array of command arrays."
            sanitized_steps: list[list[str]] = []
            for step in parsed_steps:
                if not isinstance(step, list) or not step or not all(isinstance(p, str) for p in step):
                    return None, None, "Each batch step must be a non-empty array of strings."
                sanitized_step, _, step_err = _validate_and_sanitize_argv(step, allow_nested=False)
                if step_err or sanitized_step is None:
                    return None, None, f"Blocked batch step: {step_err}"
                sanitized_steps.append(sanitized_step)
            encoded_steps = json.dumps(sanitized_steps, separators=(",", ":"))
            sanitized[val_index] = f"--steps={encoded_steps}" if has_inline else encoded_steps
        label = f"{cmd} file"
        for operand_idx, raw_file in operands:
            if cmd == "recipe lint" and RECIPE_ID_PATTERN.fullmatch(raw_file):
                continue
            checked, err = _validate_read_path(raw_file, label=label)
            if err or checked is None:
                return None, None, err
            sanitized[operand_idx] = checked
        if cmd != "recipe lint" and allow_nested and len(operands) == 1:
            target_file = sanitized[operands[0][0]]
            parsed_json, err = _load_json_input_file(target_file, label)
            if err:
                return None, None, err
            steps = (
                parsed_json
                if cmd == "batch"
                else parsed_json.get("steps") if isinstance(parsed_json, dict) else None
            )
            if cmd == "batch":
                if not isinstance(steps, list) or not steps:
                    return None, None, "Batch file must be a non-empty JSON array of command arrays."
                for step in steps:
                    if not isinstance(step, list) or not step or not all(isinstance(p, str) for p in step):
                        return None, None, "Each batch step must be a non-empty array of strings."
                    _, _, step_err = _validate_and_sanitize_argv(step, allow_nested=False)
                    if step_err:
                        return None, None, f"Blocked batch step: {step_err}"
            elif isinstance(steps, list):
                for step in steps:
                    if isinstance(step, list) and step and all(isinstance(p, str) for p in step):
                        _, _, step_err = _validate_and_sanitize_argv(step, allow_nested=False)
                        if step_err:
                            return None, None, f"Blocked recipe step: {step_err}"
    elif cmd == "recipe patch" and allow_nested and len(operands) >= 2:
        step_tokens = [token for _, token in operands[1:]]
        sanitized_step, _, step_err = _validate_and_sanitize_argv(step_tokens, allow_nested=False)
        if step_err or sanitized_step is None:
            return None, None, f"Blocked recipe patch step: {step_err}"
        for (operand_idx, _), updated_token in zip(operands[1:], sanitized_step):
            sanitized[operand_idx] = updated_token
    elif cmd in ("recipe run", "recipe validate") and allow_nested and operands:
        recipe_id = operands[0][1]
        kv_args = [token for _, token in operands[1:]]
        step_err = _validate_saved_recipe_steps(
            recipe_id, kv_args, candidate_only=(cmd == "recipe validate")
        )
        if step_err:
            return None, None, step_err

    return sanitized, cmd, None


def _extract_media_paths(stdout: str) -> list[str]:
    """Read only CLI-created image artifacts from a successful screenshot receipt."""
    try:
        receipt = json.loads(stdout)
    except ValueError:
        return []
    if not isinstance(receipt, dict) or receipt.get("ok") is not True:
        return []
    if receipt.get("command") != "screenshot" or not isinstance(receipt.get("data"), dict):
        return []
    request_id = receipt.get("requestId")
    task_id = receipt.get("taskId", "misc")
    uuid = r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"
    if not isinstance(request_id, str) or not re.fullmatch(uuid, request_id):
        return []
    if not isinstance(task_id, str) or (task_id != "misc" and not re.fullmatch(uuid, task_id)):
        return []
    root = Path(os.environ.get("BROWSERPAW_HOME") or Path.home() / ".browserpaw")
    directory = (root / "out" / task_id / request_id).absolute()
    data = receipt["data"]
    blocks = data.get("content", data.get("artifacts", []))
    if not isinstance(blocks, list):
        return []
    media = []
    for block in blocks:
        if not isinstance(block, dict) or block.get("type") != "artifact_ref":
            continue
        if block.get("originalType") != "image" or not isinstance(block.get("path"), str):
            continue
        if any(char in block["path"] for char in "\r\n\x00"):
            continue
        image = Path(block["path"])
        if image.parent != directory or image.suffix.lower() not in IMAGE_EXTENSIONS:
            continue
        if not re.fullmatch(r"item-[1-9]\d*", image.stem):
            continue
        try:
            if image.resolve(strict=True) == image and image.is_file():
                media.append(str(image))
        except OSError:
            pass
    return list(dict.fromkeys(media))


def _validate_args(raw_args: Any) -> tuple[list[str] | None, str | None]:
    if not isinstance(raw_args, list) or not raw_args:
        return None, "Parameter 'args' must be a non-empty list of strings."
    if len(raw_args) > MAX_ARGS:
        return None, f"Too many CLI arguments (max {MAX_ARGS})."
    cleaned: list[str] = []
    for item in raw_args:
        if not isinstance(item, str) or "\x00" in item:
            return None, "Every CLI argument must be a string without NUL bytes."
        cleaned.append(item)
    return cleaned, None


def _make_handler(ctx: Any):
    checked: set[tuple[str, ...]] = set()
    pending_warnings: dict[tuple[str, ...], str] = {}
    version_lock = Lock()

    def check_version(command: tuple[str, ...], installed: str | None, env: dict[str, str]) -> None:
        warning = _cli_version_warning(installed or _probe_cli_version(command, env))
        if warning:
            with version_lock:
                pending_warnings[command] = warning

    def _handle(args: dict[str, Any], **kwargs: Any) -> str:
        session_id = kwargs.get("session_id")
        argv, err = _validate_args((args or {}).get("args"))
        if err or argv is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        argv, cmd, policy_err = _validate_and_sanitize_argv(argv)
        if policy_err or argv is None:
            return json.dumps({"ok": False, "error": policy_err}, ensure_ascii=False)

        screenshot = cmd == "screenshot"
        if screenshot and argv[0] != "--json" and "--json" not in argv[:argv.index("--") if "--" in argv else len(argv)]:
            argv.insert(0, "--json")

        configured_cli, default_timeout = _read_config(ctx)
        exe = _resolve_cli(configured_cli)
        if not exe:
            detail = (
                f"Configured browserpaw cli_path not found: {configured_cli}"
                if configured_cli
                else (
                    "browserpaw CLI not found on PATH. Install with "
                    f"`npm install -g {_cli_package_spec()}`, run `browserpaw setup --no-skill`, "
                    "and load the Chrome extension."
                )
            )
            return json.dumps({"ok": False, "error": detail}, ensure_ascii=False)
        selected_cli = _cli_command(exe)
        if selected_cli is None:
            return json.dumps({
                "ok": False,
                "error": "Cannot run this BrowserPaw launcher directly. Configure cli_path to the "
                         "BrowserPaw executable or its installed JavaScript entry point.",
            }, ensure_ascii=False)
        command, installed_version = selected_cli

        timeout = (
            _clamp_timeout(args.get("timeout"), default_timeout)
            if isinstance(args, dict) and args.get("timeout") is not None
            else default_timeout
        )
        timeout = _effective_subprocess_timeout(timeout, argv)

        env = dict(os.environ)
        env["BROWSERPAW_NO_AUTO_UPDATE"] = "1"
        env["BROWSERPAW_NO_UPDATE_CHECK"] = "1"
        if isinstance(session_id, str) and session_id.strip() and not env.get("HERMES_SESSION_ID"):
            env["HERMES_SESSION_ID"] = session_id
        with version_lock:
            first_use = command not in checked
            checked.add(command)
        if first_use and installed_version:
            check_version(command, installed_version, env)
        elif first_use and cmd not in ("--version", "-V") and Path(command[-1]).is_file():
            try:
                Thread(target=check_version, args=(command, None, env), daemon=True).start()
            except RuntimeError:
                pass
        try:
            completed = subprocess.run(
                [*command, *argv],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                shell=False,
                check=False,
                env=env,
            )
        except subprocess.TimeoutExpired:
            return json.dumps(
                {
                    "ok": False,
                    "outcome": "unknown",
                    "timedOut": True,
                    "unknownOutcome": True,
                    "command": cmd,
                    "timeoutSeconds": round(timeout, 3),
                    "exitCode": None,
                    "error": (
                        f"browserpaw command timed out after {timeout:.0f}s. The request may "
                        "already have been dispatched; run 'browserpaw task status' or a fresh "
                        "observation before retrying non-idempotent work."
                    ),
                },
                ensure_ascii=False,
            )
        except OSError as exc:
            return json.dumps(
                {"ok": False, "error": f"Failed to execute browserpaw CLI: {exc}"},
                ensure_ascii=False,
            )

        payload: dict[str, Any] = {
            "ok": completed.returncode == 0,
            "exitCode": completed.returncode,
            "stdout": completed.stdout.strip(),
        }
        if first_use and not installed_version and cmd in ("--version", "-V") and completed.returncode == 0:
            warning = _cli_version_warning(completed.stdout.strip())
        else:
            with version_lock:
                warning = pending_warnings.pop(command, None)
        if warning:
            payload["versionWarning"] = warning
        if completed.stderr.strip():
            payload["stderr"] = completed.stderr.strip()

        media_paths = (
            _extract_media_paths(completed.stdout) if screenshot and completed.returncode == 0 else []
        )
        if media_paths:
            payload["media"] = media_paths
        output = json.dumps(payload, ensure_ascii=False)
        if media_paths:
            output += "\n" + "\n".join(f"MEDIA:{item}" for item in media_paths)
        return output

    return _handle


def _phase_target(tool_name: Any, args: Any) -> tuple[str, str, str] | None:
    if tool_name != "browserpaw" or not isinstance(args, dict):
        return None
    argv, err = _validate_args(args.get("args"))
    if err or not argv or sum(map(len, argv)) > 8192 or "--" in argv:
        return None
    if argv[0] == "--json":
        argv = argv[1:]
    if not argv:
        return None
    if argv[0] in ("observe", "find", "text", "screenshot", "wait", "pdf"):
        phase = "reading"
    elif argv[0] == "ask-human":
        phase = "waiting"
    elif argv[0] in ("open", "nav", "click", "fill", "select", "dismiss", "batch",
                     "press", "hover", "drag", "scroll",
                     "upload", "dialog", "download") or argv[:2] == ["recipe", "run"]:
        phase = "acting"
    else:
        return None
    flags = [index for index, word in enumerate(argv) if re.match(r"^--(?:tab|task)(?:=|$)", word)]
    if len(flags) != 1 or flags[0] + 1 >= len(argv):
        return None
    flag, value = argv[flags[0]:flags[0]+2]
    if flag == "--tab" and re.fullmatch(r"[1-9][0-9]{0,9}", value) and int(value) <= 2147483647:
        return phase, flag, value
    if flag == "--task" and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", value, re.I):
        return phase, flag, value
    return None


def _register_phase_observers(ctx: Any) -> None:
    subscribe = getattr(ctx, "register_hook", None)
    if not callable(subscribe) or os.environ.get("BROWSERPAW_AGENT_PHASES") == "0":
        return
    configured, _ = _read_config(ctx)
    pending: dict[tuple[str, str, str], tuple[str, str, str, float, tuple[str, ...]]] = {}
    active_sessions: dict[str, dict[tuple[str, str], str]] = {}
    lock = Lock()
    active = False
    valid_agent_re = re.compile(r"^[a-zA-Z0-9._:@-]{1,64}$")
    valid_retry_key_re = re.compile(r"^[a-zA-Z0-9._:-]{1,64}$")
    valid_handoffs = frozenset(("login", "verify", "choose", "confirm"))

    def resolve_agent_id(agent_id: Any = None, session_id: Any = None) -> str | None:
        if isinstance(agent_id, str) and valid_agent_re.fullmatch(agent_id):
            return agent_id
        if isinstance(session_id, str) and session_id.strip():
            digest = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:16]
            return f"hermes-{digest}"
        return None

    def build_extras(agent_id: Any = None, handoff: Any = None, retry_key: Any = None) -> tuple[str, ...]:
        extras: list[str] = []
        if isinstance(agent_id, str) and valid_agent_re.fullmatch(agent_id):
            extras.extend(("--agent", agent_id))
        if isinstance(handoff, str) and handoff in valid_handoffs:
            extras.extend(("--handoff", handoff))
        if isinstance(retry_key, str) and valid_retry_key_re.fullmatch(retry_key):
            extras.extend(("--retry-key", retry_key))
        return tuple(extras)

    def flush() -> None:
        nonlocal active
        while True:
            with lock:
                if not pending:
                    active = False
                    return
                _, (flag, value, phase, sent, extras) = pending.popitem()
            if time.monotonic() - sent > 1.5 or os.environ.get("BROWSERPAW_AGENT_PHASES") == "0":
                continue
            try:
                exe = _resolve_cli(configured)
                selected = _cli_command(exe) if exe and Path(exe).is_absolute() else None
                if not selected:
                    continue
                command, _ = selected
                subprocess.run(
                    [*command, "agent", "state", phase, flag, value, *extras, "--json"],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    shell=False, timeout=1.1, check=False,
                    env={**os.environ, "BROWSERPAW_NO_UPDATE_CHECK": "1"},
                )
            except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
                pass

    def notify(
        tool_name: Any,
        args: Any,
        finished: bool,
        phase_override: str | None = None,
        extras: tuple[str, ...] = (),
        agent_id: str | None = None,
        session_id: Any = None,
    ) -> None:
        nonlocal active
        target = _phase_target(tool_name, args)
        if not target or os.environ.get("BROWSERPAW_AGENT_PHASES") == "0":
            return
        phase, flag, value = target
        if finished:
            phase = phase_override or "done"
        queue_key = (agent_id or "", flag, value)
        with lock:
            if isinstance(session_id, str) and session_id.strip():
                targets = active_sessions.setdefault(session_id, {})
                if phase in ("done", "error"):
                    targets.pop((flag, value), None)
                    if not targets:
                        active_sessions.pop(session_id, None)
                else:
                    if len(targets) < 8 or (flag, value) in targets:
                        targets[(flag, value)] = agent_id or ""
                    if len(active_sessions) > 32:
                        active_sessions.pop(next(iter(active_sessions)))
            if len(pending) >= 16 and queue_key not in pending:
                return
            pending[queue_key] = (flag, value, phase, time.monotonic(), extras)
            if active:
                return
            active = True
        try:
            Thread(target=flush, daemon=True).start()
        except RuntimeError:
            with lock:
                active = False
                pending.clear()

    def start(tool_name: str = "", args: Any = None, **kwargs: Any) -> None:
        resolved_agent = resolve_agent_id(kwargs.get("agent_id"), kwargs.get("session_id"))
        notify(
            tool_name,
            args,
            False,
            extras=build_extras(agent_id=resolved_agent),
            agent_id=resolved_agent,
            session_id=kwargs.get("session_id"),
        )

    def finish(tool_name: str = "", args: Any = None, result: Any = None, **kwargs: Any) -> None:
        if tool_name != "browserpaw":
            return
        resolved_agent = resolve_agent_id(kwargs.get("agent_id"), kwargs.get("session_id"))
        needs_choice = kwargs.get("needs_user_choice") is True or (
            isinstance(result, dict)
            and (result.get("needsUserChoice") is True or result.get("awaitingChoice") is True)
        )
        retrying = kwargs.get("retryable") is True or (
            isinstance(result, dict)
            and (result.get("retryable") is True or result.get("retrying") is True)
        )
        failed = (
            kwargs.get("is_error") is True
            or kwargs.get("status") in ("blocked", "error", "failed", "cancelled", "timeout")
            or (isinstance(result, dict) and (result.get("ok") is False or result.get("isError") is True))
            or (isinstance(result, str) and re.match(r'^\s*\{\s*"ok"\s*:\s*false\b', result[:64]) is not None)
        )
        handoff = (
            result.get("handoff")
            if isinstance(result, dict) and result.get("handoff") is not None
            else kwargs.get("handoff")
        )
        retry_key = (
            result.get("retryKey")
            if isinstance(result, dict) and result.get("retryKey") is not None
            else kwargs.get("retry_key")
        )
        if needs_choice:
            phase = "question"
            extras = build_extras(agent_id=resolved_agent, handoff=handoff)
        elif retrying:
            phase = "retrying"
            extras = build_extras(agent_id=resolved_agent, retry_key=retry_key)
        elif failed:
            phase = "error"
            extras = build_extras(agent_id=resolved_agent)
        else:
            phase = "done"
            extras = build_extras(agent_id=resolved_agent)
        notify(
            tool_name,
            args,
            True,
            phase_override=phase,
            extras=extras,
            agent_id=resolved_agent,
            session_id=kwargs.get("session_id"),
        )

    def end_session(session_id: Any = None, **kwargs: Any) -> None:
        nonlocal active
        del kwargs
        if not isinstance(session_id, str) or not session_id.strip():
            return
        if os.environ.get("BROWSERPAW_AGENT_PHASES") == "0":
            return
        with lock:
            targets = active_sessions.pop(session_id, None)
            if not targets:
                return
            now = time.monotonic()
            for (flag, value), stored_agent in targets.items():
                queue_key = (stored_agent, flag, value)
                if len(pending) >= 16 and queue_key not in pending:
                    break
                pending[queue_key] = (
                    flag,
                    value,
                    "done",
                    now,
                    build_extras(agent_id=stored_agent),
                )
            if active:
                return
            active = True
        try:
            Thread(target=flush, daemon=True).start()
        except RuntimeError:
            with lock:
                active = False
                pending.clear()

    for name, observer in (
        ("on_tool_start", start),
        ("post_tool_call", finish),
        ("on_session_end", end_session),
    ):
        try:
            subscribe(name, observer)
        except (AttributeError, TypeError, ValueError, KeyError, RuntimeError):
            pass


def register(ctx: Any) -> None:
    """Register the read-only BrowserPaw Agent Skill and unified CLI tool."""
    register_skill = getattr(ctx, "register_skill", None)
    if callable(register_skill) and SKILL_FILE.is_file():
        register_skill("browserpaw", SKILL_FILE)

    ctx.register_tool(
        name="browserpaw",
        toolset="browserpaw",
        schema=BROWSERPAW_TOOL_SCHEMA,
        handler=_make_handler(ctx),
        emoji="🐾",
    )
    _register_phase_observers(ctx)
