import pytest


@pytest.mark.parametrize(
    "path",
    [
        "/favicon.ico",  # a browser asks for this by itself
        "/92238aaf-14af-4afd-b598-b6fba615ae83/",  # the old "room" URL shape
        "/some-room/",
        "/",
    ],
)
def test_unknown_paths_are_plain_404s(client, path):
    # The legacy app had a catch-all route that turned ANY path into a database-backed "room",
    # which is how a browser's request for /favicon.ico ended up as a room in the old database.
    assert client.get(path).status_code == 404
