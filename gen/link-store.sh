#!/usr/bin/env bash
# gen/link-store.sh: this studio reads Nexus's weights store, and its own copy goes (N5 phase 6).
#
# Nexus's `models` step copies the weights its registry names from this studio's generation folder into the Model
# Runtime's store (/home/models/weights), which this account may read and not change. Since the studio's model jobs
# now run in that runtime, two copies of the same weights are one too many. This finds every folder of the studio's
# (models/…, hf/hub/…) that the store holds the same (the same files, links and sizes), and puts a link to the
# store's in its place, so the studio's own workers (its fallback, when the runtime is down) read the store's. Only
# whole folders that match; anything that differs, or that the store hasn't got (the soundfont, the animation
# library, Stable Audio Open Small, the speaker encoder), stays as it is. setup.sh leaves the links alone.
#
#   bash gen/link-store.sh                 says what it would do, and how much it would free (the default)
#   bash gen/link-store.sh --go            does it
#   bash gen/link-store.sh --store DIR     another store (default /home/models/weights)
#
# Undo, for one folder: rm <studio's folder> && cp -a --reflink=auto <store's folder> <studio's folder>
# (on one btrfs filesystem a reflink copy takes no time and no space until a file changes). Or bash gen/setup.sh,
# which downloads again what isn't there. GAME_STUDIO_GEN names the studio's generation folder.
set -euo pipefail

GEN="${GAME_STUDIO_GEN:-$HOME/.local/share/game-studio/gen}"
STORE=/home/models/weights
GO=no
while [ $# -gt 0 ]; do
	case $1 in
	--go) GO=yes ;;
	--store) STORE=${2:?--store takes a folder}; shift ;;
	-h | --help) sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; exit 0 ;;
	*) echo "link-store.sh: unknown argument $1 (see --help)" >&2; exit 2 ;;
	esac
	shift
done
[ -d "$STORE" ] || { echo "There is no weights store at $STORE (Nexus's models step makes it): nothing to do." >&2; exit 1; }
[ -d "$GEN" ] || { echo "There is no generation folder at $GEN: nothing to do." >&2; exit 1; }

# A folder as a list: each file's and link's place, kind, size and (a link's) target. Two folders that list the same
# hold the same, as far as names and sizes go (the store's copy was made from this one by tar).
listing() { (cd "$1" && find . -mindepth 1 \( -type f -o -type l \) -printf '%y %P %s %l\n' | LC_ALL=C sort); }

freed=0
linked=0
# link PATH: the studio's PATH replaced by a link to the store's when the two hold the same; else each folder below it.
link() {
	local path=$1 mine=$GEN/$1 theirs=$STORE/$1 child
	[ -d "$theirs" ] && [ ! -L "$theirs" ] || return 0
	if [ -L "$mine" ]; then
		[ "$(readlink "$mine")" = "$theirs" ] && echo "  $path: already the store's"
		return 0
	fi
	[ -d "$mine" ] || return 0
	if [ "$(listing "$theirs")" = "$(listing "$mine")" ]; then
		local size
		size=$(du -sb "$mine" | cut -f1)
		freed=$((freed + size))
		linked=$((linked + 1))
		echo "  $path: the same in the store ($((size / 1024 / 1024)) MB): link to it"
		if [ "$GO" = yes ]; then
			# Out of the way first, so the folder is never missing: then the link, then the old copy goes.
			mv "$mine" "$mine.gs-old"
			ln -s "$theirs" "$mine"
			rm -rf "$mine.gs-old"
		fi
		return 0
	fi
	for child in "$theirs"/*/; do
		[ -d "$child" ] || continue
		link "$path/$(basename "$child")"
	done
}

echo "Weights in $GEN that Nexus's store ($STORE) holds the same:"
for top in models hf/hub; do
	[ -d "$STORE/$top" ] || continue
	for d in "$STORE/$top"/*/; do
		[ -d "$d" ] || continue
		link "$top/$(basename "$d")"
	done
done
if [ "$linked" = 0 ]; then
	echo "  none to link."
elif [ "$GO" = yes ]; then
	echo "Linked $linked folder(s): $((freed / 1024 / 1024 / 1024)) GB freed. The studio's own workers read the store's copy now."
else
	echo "That is $linked folder(s), $((freed / 1024 / 1024 / 1024)) GB. Nothing was changed: run it again with --go to do it."
fi
