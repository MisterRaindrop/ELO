source=$ELO_AP_SOURCE
target=$ELO_AP_TARGET
relative=$ELO_AP_RELATIVE

case "$ELO_AP_ACTION" in
    root) mkdir -p -- "$source"; cd -- "$source"; pwd -P ;;
    exists) if [ -e "$source" ] || [ -L "$source" ]; then printf '%s\n' yes; fi ;;
    reserve)
        if mkdir -- "$source"; then
            :
        elif [ -e "$source" ] || [ -L "$source" ]; then
            printf '%s\n' conflict
        else
            exit 1
        fi ;;
    workdir)
        if [ -L "$source" ] || [ ! -d "$source" ]; then exit 1; fi
        dst=$source
        rest=$relative
        while [ -n "$rest" ]; do
            dst=$dst/${rest%%/*}
            if [ -L "$dst" ] || [ ! -d "$dst" ]; then exit 1; fi
            if [ "${rest#*/}" = "$rest" ]; then break; fi
            rest=${rest#*/}
        done ;;
    remove-reserved)
        if [ -L "$source" ]; then exit 1; fi
        if [ -d "$source" ]; then rm -rf -- "$source"; fi ;;
    link|copy)
        if [ ! -e "$source/$relative" ] && [ ! -L "$source/$relative" ]; then exit 0; fi
        # Walk the destination without following existing symbolic links.
        dst=$target
        rest=$relative
        [ ! -L "$dst" ]
        while [ "${rest#*/}" != "$rest" ]; do
            dst=$dst/${rest%%/*}
            rest=${rest#*/}
            [ ! -L "$dst" ]
            if [ ! -d "$dst" ]; then mkdir -- "$dst"; fi
        done
        dst=$dst/$rest
        if [ -e "$dst" ] || [ -L "$dst" ]; then exit 0; fi
        if [ "$ELO_AP_ACTION" = link ]; then
            src=$(cd -- "$source" && pwd -P)/$relative
            ln -s -- "$src" "$dst"
        else
            cp -pPR -- "$source/$relative" "$dst"
        fi
        printf '%s\n' yes ;;
    *) exit 2 ;;
esac
