#!/bin/sh
set -e
cd "$(dirname "$0")/extension"
rm -f ../claude-pfp.xpi
zip -rq ../claude-pfp.xpi . -x '.*'
