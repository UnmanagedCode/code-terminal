# code-terminal: see .zshenv. The last startup file: after the user's .zlogin it
# pins history to the project's file and gives ZDOTDIR back to the user. zsh
# reads the history file after this.
ZDOTDIR=$CODE_TERMINAL_USER_ZDOTDIR
[[ -r $ZDOTDIR/.zlogin ]] && source $ZDOTDIR/.zlogin
HISTFILE=$CODE_TERMINAL_HISTFILE
export HISTFILE
(( ${SAVEHIST:-0} > 0 )) || SAVEHIST=10000
(( ${HISTSIZE:-0} > 0 )) || HISTSIZE=10000
setopt SHARE_HISTORY
if [[ $ZDOTDIR == $HOME ]]; then unset ZDOTDIR; fi
unset CODE_TERMINAL_ZDOTDIR CODE_TERMINAL_USER_ZDOTDIR
# Marks that tell the backend when a command starts and ends (docs/protocol.md,
# Shell marks). They use $TTY, and the first comes with the first prompt: until
# then a prompt theme may have pointed stdin and stdout elsewhere.
if zmodload zsh/zselect 2>/dev/null && [[ -n ${TTY-} ]]; then
  __code_terminal_precmd() {
    { local code=$?; emulate -L zsh; setopt no_xtrace; } 2>/dev/null
    [[ $$ == $__code_terminal_pid ]] || return
    # Printed before precmd runs, so the output's end needs a mark of its own,
    # ahead of the mark zsh puts after an unfinished line.
    local more=0 end=$'%{\e]7717;'$__code_terminal_id$';E\a%}'
    # Sees whole lines typed ahead.
    zselect -t 0 -r 0 <$TTY 2>/dev/null && more=1
    print -n $'\e]7717;'"$__code_terminal_id;P;$code;$more"$'\a' >$TTY
    [[ ${PROMPT_EOL_MARK-} == $end* ]] || typeset -g PROMPT_EOL_MARK=$end${PROMPT_EOL_MARK-%B%S%#%s%b}
  }
  __code_terminal_preexec() {
    { emulate -L zsh; setopt no_xtrace; } 2>/dev/null
    [[ $$ == $__code_terminal_pid ]] || return
    print -n $'\e]7717;'"$__code_terminal_id"$';C\a' >$TTY
  }
  __code_terminal_install() {
    emulate -L zsh
    typeset -g +x __code_terminal_id=$RANDOM$RANDOM$$ __code_terminal_pid=$$
    typeset -ga precmd_functions preexec_functions
    # First, so that it sees the command's status; preexec last, right before the command.
    precmd_functions=(__code_terminal_precmd $precmd_functions)
    preexec_functions=($preexec_functions __code_terminal_preexec)
  }
  __code_terminal_install
  unfunction __code_terminal_install
elif [[ -n ${TTY-} ]]; then
  print -n '\e]7717;0;U\a' >$TTY
fi
