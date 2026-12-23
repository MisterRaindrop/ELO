set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
printf 'MOSHI_AGENT_HOST_V1\n%s\n%s\nMOSHI_AGENT_HOST_END\n' "$(uname -s)" "$(uname -m)"
