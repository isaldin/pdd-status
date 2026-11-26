#!/bin/sh
# Виртуальный экран для Chrome (браузер работает с окном, см. CLAUDE.md, принцип 2), затем сам сервис.
# exec — чтобы SIGTERM от docker stop дошёл до node и сервис корректно остановился.
set -e
rm -f /tmp/.X99-lock
Xvfb :99 -screen 0 1280x900x24 -nolisten tcp >/dev/null 2>&1 &
exec "$@"
