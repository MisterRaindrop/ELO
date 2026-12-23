# Moshi Hub bash integration. The user's startup files run first, as for a login shell; prompt
# marks are added after them. Prompt marks adapted from Orca (https://github.com/stablyai/orca), MIT License.
if [ -r /etc/profile ]; then . /etc/profile; fi
if [ -r "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"
elif [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login"
elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"; fi

__moshi_osc() {
  if [ -n "${TMUX-}" ]; then builtin printf '\033Ptmux;\033\033]%s\007\033\\' "$1"
  else builtin printf '\033]%s\007' "$1"; fi
}
__moshi_cwd_report() {
  if [ "$PWD" != "${__moshi_cwd_reported-}" ]; then
    __moshi_cwd_reported=$PWD
    local LC_ALL=C e= c i
    for (( i = 0; i < ${#PWD}; i++ )); do
      c=${PWD:i:1}
      case $c in
        [A-Za-z0-9/._~-]) e+=$c ;;
        *) builtin printf -v c '%d' "'$c"; builtin printf -v c '%%%02X' $(( c & 255 )); e+=$c ;;
      esac
    done
    __moshi_cwd_encoded=$e
  fi
  __moshi_osc "7;file://${HOSTNAME-}${__moshi_cwd_encoded-}"
}
__moshi_prompt() {
  local code=$?
  __moshi_cwd_report
  # Bash has no hook before a command, so the end mark comes every prompt; one without a start
  # mark (PS0, bash 4.4 and later) is ignored.
  if [ -n "${__moshi_prompted-}" ]; then __moshi_osc "133;D;$code"; fi
  __moshi_prompted=1
  __moshi_osc "133;A"
  return $code
}
case ";${PROMPT_COMMAND-};" in
  *";__moshi_prompt;"*) ;;
  *) PROMPT_COMMAND="__moshi_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
esac
PS0="${PS0-}"'$(__moshi_osc "133;C")'
