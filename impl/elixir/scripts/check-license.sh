#!/bin/sh
# Fails when the Elixir package's LICENSE differs from the repository's, since
# the Hex package holds only impl/elixir.
set -eu
root=$(cd "$(dirname "$0")/../../.." && pwd)
if ! cmp -s "$root/LICENSE" "$root/impl/elixir/LICENSE"; then
  echo "impl/elixir/LICENSE differs from LICENSE; run: cp LICENSE impl/elixir/LICENSE" >&2
  exit 1
fi
echo "Elixir package licence matches LICENSE"
