"""Update one managed Markdown block and keep a byte-for-byte local backup."""

import codecs
import os
import re
import stat
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from .paths import _absolute_path


START_MARKER = "<!-- devflow-auto:start -->"
END_MARKER = "<!-- devflow-auto:end -->"
_MARKER = re.compile(
    rf"(?<![^\r\n])({re.escape(START_MARKER)}|{re.escape(END_MARKER)})[ \t]*(\r\n|\n|\r|\Z)"
)
_NEWLINE = re.compile(r"\r\n|\n|\r")
_MAX_FILE_BYTES = 4 * 1024 * 1024
_READ_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
_BINARY = getattr(os, "O_BINARY", 0)
_CREATE_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | _BINARY


def _markers(text: str) -> tuple[re.Match[str], re.Match[str]] | None:
    starts, ends = text.count(START_MARKER), text.count(END_MARKER)
    if starts == ends == 0:
        return None
    if starts == ends == 1:
        matches = list(_MARKER.finditer(text))
        if len(matches) == 2 and matches[0][1] == START_MARKER:
            return matches[0], matches[1]
    raise ValueError("Expected one ordered pair of standalone devflow-auto markers")


def _decode(data: bytes) -> str:
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ValueError("Agent file must be valid UTF-8") from None
    if "\0" in text:
        raise ValueError("Agent file contains a NUL character")
    return text


def _template_body(template: str) -> str:
    if not isinstance(template, str) or len(template) > _MAX_FILE_BYTES or "\0" in template:
        raise ValueError("Expected a bounded Markdown template without NUL characters")
    template = template.removeprefix("\ufeff")
    markers = _markers(template)
    if markers is None:
        return template
    start, end = markers
    if template[:start.start()].strip() or template[end.end():].strip():
        raise ValueError("Wrapped template contains text outside its managed block")
    return template[start.end():end.start()]


def _render(original: bytes, body: str) -> bytes:
    text = _decode(original)
    markers = _markers(text)
    if markers is None:
        newline_match = _NEWLINE.search(text)
        newline = newline_match[0] if newline_match else "\n"
        separator = newline if text and not text.endswith(("\r", "\n")) else ""
        prefix = f"{text}{separator}{START_MARKER}{newline}"
        suffix = END_MARKER + newline
    else:
        start, end = markers
        newline = start[2]
        prefix, suffix = text[:start.end()], text[end.start():]
    body = _NEWLINE.sub(newline, body)
    if body and not body.endswith(newline):
        body += newline
    try:
        encoding = "utf-8-sig" if original.startswith(codecs.BOM_UTF8) else "utf-8"
        result = (prefix + body + suffix).encode(encoding)
    except UnicodeEncodeError:
        raise ValueError("Template must be valid UTF-8") from None
    if len(result) > _MAX_FILE_BYTES:
        raise ValueError("Updated agent file exceeds the size limit")
    return result


def _is_link(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _directory_chain(parent: Path) -> tuple[tuple[int, int], ...]:
    identities = []
    for directory in (*reversed(parent.parents), parent):
        info = directory.lstat()
        if _is_link(info) or not stat.S_ISDIR(info.st_mode):
            raise ValueError("Agent path must use real directories")
        identities.append((info.st_dev, info.st_ino))
    return tuple(identities)


@contextmanager
def _open_parent(parent: Path):
    if os.name == "nt":
        import _winapi

        list_directory = 0x0001
        share_read_write = 0x0003
        backup_semantics = 0x02000000
        open_reparse_point = 0x00200000
        # Keep the destination directory open without delete sharing. Check
        # ancestors separately, since a user may only have traverse access.
        handle = _winapi.CreateFile(
            str(parent), list_directory, share_read_write, 0,
            _winapi.OPEN_EXISTING, backup_semantics | open_reparse_point, 0,
        )
        try:
            _directory_chain(parent)
            yield None
        finally:
            _winapi.CloseHandle(handle)
        return
    # POSIX supports opening and mutating entries relative to directory handles.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(parent.anchor, flags)
    try:
        for part in parent.parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def _regular_file(name: str, fd: int | None) -> os.stat_result | None:
    try:
        info = os.lstat(name, dir_fd=fd)
    except FileNotFoundError:
        return None
    if _is_link(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Agent file and backup must be regular files without links")
    return info


def _snapshot(info: os.stat_result | None) -> tuple[int, ...] | None:
    if info is None:
        return None
    return (
        info.st_dev, info.st_ino, info.st_mode, info.st_nlink,
        info.st_size, info.st_mtime_ns, info.st_ctime_ns,
    )


def _read(name: str, fd: int | None, expected: os.stat_result) -> bytes:
    if expected.st_size > _MAX_FILE_BYTES:
        raise ValueError("Agent file exceeds the size limit")
    with os.fdopen(os.open(name, _READ_FLAGS | _BINARY, dir_fd=fd), "rb") as stream:
        opened = os.fstat(stream.fileno())
        # Windows can report different ctime values for the directory entry
        # and its open handle after replacement. Compare ctime handle-to-handle.
        fields = slice(None, -1) if os.name == "nt" else slice(None)
        if _snapshot(opened)[fields] != _snapshot(expected)[fields]:
            raise RuntimeError("Agent file changed before reading")
        data = stream.read(_MAX_FILE_BYTES + 1)
        if len(data) > _MAX_FILE_BYTES or _snapshot(os.fstat(stream.fileno())) != _snapshot(opened):
            raise RuntimeError("Agent file changed while reading")
    return data


@contextmanager
def _staged(directory: Path, fd: int | None, data: bytes, mode: int):
    leaf = f".devflow-auto-{uuid4().hex}.tmp"
    name = leaf if fd is not None else str(directory / leaf)
    handle = os.open(name, _CREATE_FLAGS, 0o600, dir_fd=fd)
    try:
        with os.fdopen(handle, "wb") as stream:
            stream.write(data)
            stream.flush()
            if fd is not None:
                os.fchmod(stream.fileno(), mode)
            os.fsync(stream.fileno())
        yield name
    finally:
        try:
            os.unlink(name, dir_fd=fd)
        except FileNotFoundError:
            pass  # os.replace consumed the temporary name.


def read_block(path: str | Path) -> str | None:
    """Return the exact managed body, or None if the file or block is absent."""
    target = _absolute_path(path)
    try:
        _directory_chain(target.parent)
        with _open_parent(target.parent) as fd:
            name = target.name if fd is not None else str(target)
            info = _regular_file(name, fd)
            if info is None:
                return None
            text = _decode(_read(name, fd, info))
    except FileNotFoundError:
        return None
    markers = _markers(text)
    if markers is None:
        return None
    start, end = markers
    return text[start.end():end.start()]


def inject_block(path: str | Path, template: str) -> bool:
    """Apply a raw or wrapped template; return whether the file changed.

    The parent directory must exist. A new file has no prior version to back
    up. Existing files get a .bak snapshot before replacement. Concurrent
    calls for the same target fail while its exclusive lock is held.
    """
    body = _template_body(template)
    target = _absolute_path(path)
    directory = target.parent
    chain = _directory_chain(directory)
    with _open_parent(directory) as fd:
        name = target.name if fd is not None else str(target)
        lock = name + ".devflow-auto.lock"
        try:
            handle = os.open(lock, _CREATE_FLAGS, 0o600, dir_fd=fd)
        except FileExistsError:
            raise RuntimeError("Agent file is locked by another sync or a stale lock") from None
        os.close(handle)
        try:
            return _write_block(directory, chain, fd, name, body)
        finally:
            os.unlink(lock, dir_fd=fd)


def _write_block(
    directory: Path, chain: tuple[tuple[int, int], ...], fd: int | None, name: str, body: str,
) -> bool:
    info = _regular_file(name, fd)
    original = b"" if info is None else _read(name, fd, info)
    updated = _render(original, body)
    if updated == original:
        return False

    def check_target() -> None:
        if _directory_chain(directory) != chain or _snapshot(_regular_file(name, fd)) != _snapshot(info):
            raise RuntimeError("Agent path or file changed during sync")

    mode = 0o600 if info is None else stat.S_IMODE(info.st_mode) & 0o777
    with _staged(directory, fd, updated, mode) as staged:
        if info is None:
            check_target()
            # Atomic creation with no clobber if another writer creates it first.
            os.link(staged, name, src_dir_fd=fd, dst_dir_fd=fd)
        else:
            backup = name + ".bak"
            with _staged(directory, fd, original, 0o600) as staged_backup:
                check_target()
                _regular_file(backup, fd)
                os.replace(staged_backup, backup, src_dir_fd=fd, dst_dir_fd=fd)
                if fd is not None:
                    os.fsync(fd)
            check_target()
            os.replace(staged, name, src_dir_fd=fd, dst_dir_fd=fd)
        if fd is not None:
            os.fsync(fd)
    return True
