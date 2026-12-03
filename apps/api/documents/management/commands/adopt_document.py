import uuid
from typing import Any

from django.core.management.base import BaseCommand, CommandError, CommandParser

from accounts.models import User, normalize_email
from documents.models import Document


class Command(BaseCommand):
    help = (
        "Give an owner to a document whose content already exists in the sync service "
        "(for example one brought over by `make import-legacy`). The content is not touched."
    )

    def add_arguments(self, parser: CommandParser) -> None:
        parser.add_argument("document_id", help="The document's UUID (the old room name).")
        parser.add_argument("owner_email", help="Email of an existing account.")
        parser.add_argument("--title", default="Imported document")

    def handle(self, *args: Any, **options: Any) -> None:
        try:
            document_id = uuid.UUID(options["document_id"])
        except ValueError as exc:
            raise CommandError("document_id must be a UUID") from exc
        if str(document_id) != options["document_id"]:
            raise CommandError("document_id must be written as a canonical lowercase UUID")

        owner = User.objects.filter(email=normalize_email(options["owner_email"])).first()
        if owner is None:
            raise CommandError("No account has that email. Register it first.")

        if Document.objects.filter(pk=document_id).exists():
            raise CommandError("That document already has an owner.")

        Document.objects.create(id=document_id, owner=owner, title=options["title"])
        self.stdout.write(self.style.SUCCESS(f"{document_id} is now owned by {owner.email}"))
