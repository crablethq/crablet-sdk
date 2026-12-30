# Made from src/crablet/_async/_previews.py by scripts/make_sync.py. Edit that instead.
from __future__ import annotations

from typing import Literal
from urllib.parse import quote

from .._types import Preview, parse
from ._http import Http


class Previews:
    """The preview URLs of one sandbox."""

    def __init__(self, http: Http, sandbox_id: str) -> None:
        """Use ``sandbox.previews``."""
        self._http = http
        self._path = f"/sandboxes/{quote(sandbox_id, safe='')}/previews"

    def open(
        self,
        port: int,
        *,
        access: Literal["workspace", "link"] | None = None,
        host: Literal["localhost", "public"] | None = None,
        background: bool | None = None,
    ) -> Preview:
        """Gives a port a URL for the browser. The server must listen on 0.0.0.0.
        A port that is already open keeps its URL.

        ``access`` is ``workspace`` for signed-in members of your workspace, or
        ``link`` for anyone who has the URL. Left out, a new preview is
        ``workspace`` and an open one stays as it is.

        ``host`` is what your server gets as the ``Host`` header: ``localhost``
        with its port, which dev servers accept, or ``public`` for the URL's own
        host, for a server that checks signatures over its URL. Left out, a new
        preview is ``localhost`` and an open one stays as it is.

        ``background`` is for an app that stays connected all day. An open
        WebSocket keeps the sandbox from pausing. With ``True`` it does so only
        while something happens in it, not by its heartbeats alone. Left out, a
        new preview has ``False`` and an open one stays as it is.
        """
        return parse(
            Preview,
            self._http.json(
                "POST",
                self._path,
                json={
                    "port": port,
                    "access": access,
                    "host": host,
                    "background": background,
                },
                repeatable=True,
            ),
        )

    def list(self) -> list[Preview]:
        """The open previews, lowest port first."""
        answer = self._http.json("GET", self._path)
        return [parse(Preview, preview) for preview in answer["previews"]]

    def close(self, port: int) -> None:
        """The URL stops working. Opening the port again makes a new one."""
        self._http.json("DELETE", f"{self._path}/{port}")
