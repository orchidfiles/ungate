#!/usr/bin/env bash
# Removes Ungate from Cursor, builds the package and installs it.
# Ungate data in ~/.ungate is kept.

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
EXTENSION_ID="orchidfiles.ungate"
VSIX="$REPO_DIR/apps/extension/out/ungate.vsix"

if ! command -v cursor >/dev/null; then
  echo "Error: the cursor command is not in PATH" >&2
  exit 1
fi

installed="$(cursor --list-extensions)"

if grep -qix "$EXTENSION_ID" <<<"$installed"; then
  echo "Removing $EXTENSION_ID..."
  cursor --uninstall-extension "$EXTENSION_ID"
else
  echo "$EXTENSION_ID is not installed, nothing to remove"
fi

if ! bash "$REPO_DIR/scripts/build-package/run.sh"; then
  echo "Error: the build failed and $EXTENSION_ID is not installed. Fix the build and run this command again." >&2
  exit 1
fi

echo "Installing $VSIX..."
cursor --install-extension "$VSIX" --force

echo "Done. Quit Cursor, wait 30 seconds for the old proxy to stop, then open it again."
