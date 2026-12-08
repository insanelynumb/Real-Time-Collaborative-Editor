import uuid
from datetime import datetime
from typing import Annotated, Self

from ninja import Field, Schema
from pydantic import ConfigDict, StrictInt, field_validator, model_validator

from .models import MAX_BODY_CHARS

# Yjs counts clocks and client ids in JavaScript numbers, so nothing it produces exceeds 2**53 - 1.
_MAX_SAFE_INT = 2**53 - 1
_UInt = Annotated[StrictInt, Field(ge=0, le=_MAX_SAFE_INT)]


class _Strict(Schema):
    """No unknown keys: what is stored is exactly what was validated, nothing smuggled along."""

    model_config = ConfigDict(extra="forbid")


class YId(_Strict):
    """A Yjs item id: which client wrote it, and that client's running counter."""

    client: _UInt
    clock: _UInt


class RelativePosition(_Strict):
    """A Yjs relative position in its JSON form (`Y.relativePositionToJSON`).

    It names a spot in the document by pointing at a character (`item`), at a nested element
    (`type`) or at the start of a top-level field (`tname`), so it keeps pointing at the same place
    however the text around it is edited. Yjs writes them in these combinations:

      - a spot inside text: the character (`item`) AND the element holding it, which is `type` for
        a nested element or `tname` for a top-level field (the browser's editor produces the first);
      - the very start or end of an element: just `type` or just `tname`.

    So at least one of the three is present, and `type` and `tname` are alternatives, never both.
    `assoc` says which side of that spot it hangs on: 0 = before the character it names, -1 = after.

    Django does not interpret any of this; it only makes sure the shape is what Yjs produces and
    that nothing else can ride along. The browser decides what it means (and also treats it as
    untrusted).
    """

    type: YId | None = None
    tname: (
        Annotated[str, Field(min_length=1, max_length=100, pattern=r"^[A-Za-z0-9_.:-]+$")] | None
    ) = None
    item: YId | None = None
    assoc: StrictInt = 0

    @field_validator("assoc")
    @classmethod
    def _assoc_is_a_side(cls, value: int) -> int:
        if value not in (-1, 0):
            raise ValueError("assoc must be -1 or 0")
        return value

    @model_validator(mode="after")
    def _names_something_yjs_can_name(self) -> Self:
        if self.type is None and self.tname is None and self.item is None:
            raise ValueError("a relative position names an item, a type or a top-level name")
        if self.type is not None and self.tname is not None:
            raise ValueError("a relative position is inside a type or a top-level name, not both")
        return self


class Anchor(_Strict):
    """The stretch of text a thread is about: from `start` up to `end`."""

    start: RelativePosition
    end: RelativePosition


class CreateThreadIn(Schema):
    anchor: Anchor
    # Raw input is only bounded here; the real rules and friendlier messages are in validation.py.
    quote: str = Field(max_length=5_000)
    body: str = Field(max_length=MAX_BODY_CHARS * 2)


class ReplyIn(Schema):
    body: str = Field(max_length=MAX_BODY_CHARS * 2)


class EditCommentIn(Schema):
    body: str = Field(max_length=MAX_BODY_CHARS * 2)


class ResolveIn(Schema):
    resolved: bool


class CommentOut(Schema):
    id: uuid.UUID
    # None when the account no longer exists. Account ids are never sent, only a display name.
    author_name: str | None
    # Written by the caller: the browser uses it to offer "edit" and "delete" (the server decides).
    mine: bool
    body: str
    created_at: datetime
    edited_at: datetime | None


class ThreadOut(Schema):
    id: uuid.UUID
    anchor: Anchor
    quote: str
    mine: bool
    created_at: datetime
    resolved: bool
    resolved_at: datetime | None
    resolved_by_name: str | None
    comments: list[CommentOut]
