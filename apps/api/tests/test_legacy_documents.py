"""Characterization tests for the legacy Quill/Channels app.

They pin down what the app did BEFORE the Phase 0 restructure so we know the move
preserved behaviour. Phase 1 replaces this app with the Yjs pipeline and deletes
these tests on purpose.
"""

import json
import uuid

import pytest
from channels.db import database_sync_to_async
from channels.testing import WebsocketCommunicator

from config.asgi import application
from documents.models import Document, Group


@pytest.mark.django_db
def test_root_redirects_to_a_fresh_uuid_room(client):
    response = client.get("/")

    assert response.status_code == 302
    uuid.UUID(response["Location"].strip("/"))


@pytest.mark.django_db
def test_opening_a_room_creates_it_and_renders_the_editor(client):
    response = client.get("/room-a/")

    assert response.status_code == 200
    assert Group.objects.filter(name="room-a").exists()
    assert b"Real-Time Text Editor" in response.content


@pytest.mark.django_db
def test_returning_visitor_receives_latest_saved_content(client):
    group = Group.objects.create(name="room-b")
    Document.objects.create(group=group, content="<p>old</p>")
    Document.objects.create(group=group, content="<p>latest</p>")

    response = client.get("/room-b/")

    assert json.loads(response.context["docs_json"])["content"] == "<p>latest</p>"


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_message_is_broadcast_to_the_whole_room_and_persisted():
    await database_sync_to_async(Group.objects.create)(name="ws-room")
    alice = WebsocketCommunicator(application, "/ws/sc/ws-room/")
    bob = WebsocketCommunicator(application, "/ws/sc/ws-room/")
    assert (await alice.connect())[0]
    assert (await bob.connect())[0]

    payload = json.dumps({"msg": "<p>hi</p>"})
    await alice.send_to(text_data=payload)

    assert await bob.receive_from() == payload
    # Legacy behaviour: the sender is echoed its own message too.
    assert await alice.receive_from() == payload
    saved = await database_sync_to_async(
        Document.objects.filter(group__name="ws-room", content="<p>hi</p>").count
    )()
    assert saved == 1

    await alice.disconnect()
    await bob.disconnect()
