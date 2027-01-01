#!/bin/sh
# Give a release to the people whose UAS has the code of this computer. Their UAS gets it by itself.
#
#   sh scripts/share-update.sh v0.5.5      a draft works too
#
# It needs `gh`, signed in to this repository. The old installers go away when the new ones are complete.
set -eu
V=${1#v}
echo "$V" | grep -Eq '^[0-9]+[.][0-9]+[.][0-9]+$' || { echo "Give a version, such as v0.5.5." >&2; exit 1; }
DIR=${UAS_INSTALLERS:-$HOME/.uas/installers}
mkdir -p "$DIR"
rm -rf "$DIR/part"
gh release download "v$V" --dir "$DIR/part" --pattern 'UAS-*'
rm -rf "${DIR:?}/$V"
mv "$DIR/part" "$DIR/$V"
for old in "$DIR"/*.*.*; do [ "$old" = "$DIR/$V" ] || rm -rf "$old"; done
ls -lh "$DIR/$V"
