from django.contrib import admin

from .models import Document, Membership


class MembershipInline(admin.TabularInline):  # type: ignore[type-arg]
    model = Membership
    extra = 0
    raw_id_fields = ("user",)


@admin.register(Document)
class DocumentAdmin(admin.ModelAdmin):  # type: ignore[type-arg]
    list_display = ("title", "id", "owner", "link_access", "updated_at", "deleted_at")
    list_filter = ("link_access",)
    search_fields = ("title", "id", "owner__email")
    raw_id_fields = ("owner",)
    inlines = [MembershipInline]
