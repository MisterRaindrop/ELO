# Moshi Hub shell integration: starts the user's shell with Moshi's prompt marks.
# The user's own startup files are read as usual and never changed.
moshi_dir=$(dirname -- "$0")
moshi_shell=${SHELL:-/bin/sh}
# Marks travel through tmux to the terminal outside only from panes that allow it.
if [ -n "${TMUX-}" ]; then tmux set-option -p allow-passthrough on >/dev/null 2>&1; fi
case ${moshi_shell##*/} in
  zsh)
    MOSHI_ZDOTDIR_SET=${ZDOTDIR+1}
    MOSHI_USER_ZDOTDIR=${ZDOTDIR-}
    ZDOTDIR=$moshi_dir/zsh
    export MOSHI_ZDOTDIR_SET MOSHI_USER_ZDOTDIR ZDOTDIR
    exec "$moshi_shell" -l
    ;;
  bash)
    exec "$moshi_shell" --rcfile "$moshi_dir/bashrc" -i
    ;;
  *)
    exec "$moshi_shell" -l
    ;;
esac
