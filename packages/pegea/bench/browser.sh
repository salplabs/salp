#!/bin/sh
# browser.sh <profile> <command...>: runs a browser and deletes its profile when it has ended.
# It is a process of its own, so that it still does so when the bench crashes or is ended: its input
# closes then, and it ends the browser as well.
trap '' HUP INT TERM
profile=$1
shift

# The browser must not ignore those signals too.
(trap - HUP INT TERM; exec "$@") &
# Only the browser has its pipes now, so the bench sees when it crashes.
exec 3<&- 4>&-
cat > /dev/null
kill $! 2> /dev/null
wait
rm -rf "$profile"
