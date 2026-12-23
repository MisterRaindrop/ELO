# Moshi Hub zsh integration. ZDOTDIR goes back to the user's before any of their files run, so
# zsh reads their .zprofile/.zshrc/.zlogin as always; prompt hooks are added at the first prompt.
# Prompt marks adapted from Orca (https://github.com/stablyai/orca), MIT License.
if [[ -n ${MOSHI_ZDOTDIR_SET-} ]]; then ZDOTDIR=$MOSHI_USER_ZDOTDIR; else builtin unset ZDOTDIR; fi
builtin unset MOSHI_ZDOTDIR_SET MOSHI_USER_ZDOTDIR

__moshi_osc() {
  if [[ -n ${TMUX-} ]]; then builtin printf '\033Ptmux;\033\033]%s\007\033\\' "$1"
  else builtin printf '\033]%s\007' "$1"; fi
}
__moshi_cwd_report() {
  builtin emulate -L zsh
  builtin setopt no_multibyte
  if [[ $PWD != ${__moshi_cwd_reported-} ]]; then
    builtin typeset -g __moshi_cwd_reported=$PWD
    local e= c i
    for (( i = 1; i <= $#PWD; i++ )); do
      c=$PWD[i]
      case $c in
        ([A-Za-z0-9/._~-]) e+=$c ;;
        (*) builtin printf -v c '%d' "'$c"; builtin printf -v c '%%%02X' $(( c & 255 )); e+=$c ;;
      esac
    done
    builtin typeset -g __moshi_cwd_encoded=$e
  fi
  __moshi_osc "7;file://${HOST-}${__moshi_cwd_encoded-}"
}
__moshi_precmd() {
  local code=$?
  __moshi_cwd_report
  if [[ -n ${__moshi_in_command-} ]]; then
    __moshi_osc "133;D;$code"
    builtin unset __moshi_in_command
  fi
  __moshi_osc "133;A"
}
__moshi_preexec() {
  __moshi_osc "133;C"
  builtin typeset -g __moshi_in_command=1
}
__moshi_init() {
  # Ours first: precmd must see the command's exit status before anything else runs.
  precmd_functions=(__moshi_precmd ${precmd_functions:#(__moshi_init|__moshi_precmd)})
  preexec_functions=(__moshi_preexec ${preexec_functions:#__moshi_preexec})
  builtin unfunction __moshi_init
  __moshi_precmd
}
if [[ -o interactive ]]; then
  builtin typeset -ga precmd_functions preexec_functions
  precmd_functions+=(__moshi_init)
fi

[[ -r ${ZDOTDIR:-$HOME}/.zshenv ]] && builtin source "${ZDOTDIR:-$HOME}/.zshenv"
