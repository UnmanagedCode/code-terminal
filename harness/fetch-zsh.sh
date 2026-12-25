#!/bin/sh
# Unpacks this distribution's zsh into an empty directory, for the tests that
# need a real one (TEST_ZSH_ROOT). Installs nothing and needs no root.
# Usage: sh harness/fetch-zsh.sh <empty dir>
set -eu
[ $# -eq 1 ] && [ -d "$1" ] && [ -z "$(ls -A "$1")" ] || { echo "usage: $0 <empty dir>" >&2; exit 2; }
cd "$1"
apt-get download zsh zsh-common
for deb in ./*.deb; do dpkg-deb -x "$deb" .; done
rm -f ./*.deb
[ -x usr/bin/zsh ] || { echo "no usr/bin/zsh in the packages" >&2; exit 1; }
