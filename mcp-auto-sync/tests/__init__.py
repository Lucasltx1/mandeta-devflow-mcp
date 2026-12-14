"""Initial package smoke test."""

from pathlib import Path

import api
import cli


def test_packages_share_project_directory() -> None:
    project_directory = Path(__file__).resolve().parents[1]
    assert list(api.__path__) == [str(project_directory / "api")]
    assert list(cli.__path__) == [str(project_directory / "cli")]
