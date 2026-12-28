from __future__ import annotations

import codecs
import re
from collections.abc import Iterator
from dataclasses import dataclass


@dataclass
class ServerSentEvent:
    id: str | None
    event: str
    data: str


class EventParser:
    """Turns bytes into server-sent events. An event that is cut off before its
    blank line is left out, as the standard says."""

    # A \r at the end may be the first half of \r\n.
    _NEWLINE = re.compile(r"\r\n|\n|\r(?!\Z)")

    def __init__(self) -> None:
        self._decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._rest = ""
        self._id: str | None = None
        self._event = ""
        self._data: list[str] = []

    def feed(self, chunk: bytes) -> Iterator[ServerSentEvent]:
        *lines, self._rest = self._NEWLINE.split(self._rest + self._decoder.decode(chunk))
        for line in lines:
            if not line:
                if self._data:
                    yield ServerSentEvent(self._id, self._event or "message", "\n".join(self._data))
                self._event = ""
                self._data = []
                continue
            field, _, value = line.partition(":")
            value = value.removeprefix(" ")
            if field == "id":
                self._id = value
            elif field == "event":
                self._event = value
            elif field == "data":
                self._data.append(value)
