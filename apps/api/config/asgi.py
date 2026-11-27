"""
ASGI config for the collab-editor API.

Real-time traffic does NOT go through Django any more: it is served by the Node sync service.
Django is a plain request/response API, served by gunicorn through `config.wsgi`. This file is the
standard Django entry point, kept so an ASGI server can still be used if that is ever wanted.

https://docs.djangoproject.com/en/5.2/howto/deployment/asgi/
"""

import os

from django.core.asgi import get_asgi_application

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")

application = get_asgi_application()
