import uuid

from ninja import Field, Schema


class RegisterIn(Schema):
    email: str = Field(max_length=254)
    password: str = Field(max_length=256)
    display_name: str = Field(max_length=80)


class LoginIn(Schema):
    email: str = Field(max_length=254)
    password: str = Field(max_length=256)


class UserOut(Schema):
    id: uuid.UUID
    email: str
    display_name: str


class MeOut(Schema):
    user: UserOut | None
