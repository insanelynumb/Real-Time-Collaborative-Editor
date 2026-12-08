"""Cleaning what people type into comments.

A comment body is shown as TEXT (the web app never renders it as markup), so there is nothing to
"sanitise" against script injection here. What does need care is text that can lie about itself:

  - bidirectional override characters make a line read as something it is not (a famous trick for
    disguising file names and links), so they are removed;
  - zero-width characters make two different-looking strings equal, or hide text, so they are
    removed (the zero-width JOINER is kept: emoji and several scripts need it);
  - control characters are removed, and line endings are normalised so one comment is always
    stored one way.

Everything is bounded: a body of at most MAX_BODY_CHARS characters (counted as characters, not
bytes), a quote of at most MAX_QUOTE_CHARS.
"""

import re
import unicodedata

from core.errors import ApiError

from .models import MAX_BODY_CHARS, MAX_QUOTE_CHARS

# Everything below U+0020 except tab (U+0009) and newline (U+000A), plus DEL and the C1 range.
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
# Zero-width space, word joiner, byte-order mark, and the bidirectional overrides and isolates.
_INVISIBLE_OR_BIDI = re.compile("[\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069]")


def _strip_unsafe(text: str) -> str:
    return _INVISIBLE_OR_BIDI.sub("", _CONTROL.sub("", unicodedata.normalize("NFC", text)))


def clean_body(raw: str) -> str:
    """A comment as it will be stored and shown: tidy line endings, no hidden characters, 1 to
    MAX_BODY_CHARS characters. Blank lines are kept (at most one in a row), so paragraphs survive.
    """
    text = _strip_unsafe(raw.replace("\r\n", "\n").replace("\r", "\n"))
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if text == "":
        raise ApiError(
            422,
            "validation_error",
            "The request was not valid.",
            fields={"body": ["A comment cannot be empty."]},
        )
    if len(text) > MAX_BODY_CHARS:
        raise ApiError(
            422,
            "validation_error",
            "The request was not valid.",
            fields={"body": [f"A comment can be at most {MAX_BODY_CHARS} characters."]},
        )
    return text


def clean_quote(raw: str) -> str:
    """The words that were selected, on one line, and cut to MAX_QUOTE_CHARS if longer."""
    text = re.sub(r"\s+", " ", _strip_unsafe(raw)).strip()
    if text == "":
        raise ApiError(
            422,
            "validation_error",
            "The request was not valid.",
            fields={"quote": ["Select some text to comment on."]},
        )
    return text[:MAX_QUOTE_CHARS]
