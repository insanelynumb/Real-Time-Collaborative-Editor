from django.contrib import admin

from .models import Comment, CommentThread


class CommentInline(admin.TabularInline):  # type: ignore[type-arg]
    model = Comment
    extra = 0
    raw_id_fields = ("author",)


@admin.register(CommentThread)
class CommentThreadAdmin(admin.ModelAdmin):  # type: ignore[type-arg]
    list_display = ("id", "document", "quote", "created_by", "created_at", "resolved_at")
    list_filter = ("resolved_at",)
    raw_id_fields = ("document", "created_by", "resolved_by")
    inlines = [CommentInline]
