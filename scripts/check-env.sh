#!/bin/sh
# Prints SET/MISSING per key in .env. Never prints values.
f="${1:-.env}"
[ -f "$f" ] || { echo "$f not found"; exit 1; }
for k in $(sed -n 's/^\([A-Z_][A-Z0-9_]*\)=.*/\1/p' .env.example); do
  if grep -Eq "^${k}=.+" "$f"; then echo "$k: SET"; else echo "$k: MISSING"; fi
done
