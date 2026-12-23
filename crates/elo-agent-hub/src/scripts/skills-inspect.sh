hash=$(receipt_hash) || hash=unsafe
data=
if [ "$hash" != missing ] && [ "$hash" != unsafe ]; then
  data=$(encode < "$receipt") || hash=unsafe
fi
printf '%s\n' MOSHI_SKILLS_V1 "$(printf '%s' "$home" | encode)" "$hash" "$data"
for slug do
  snapshot "$slug"
  printf '\n'
done
printf '%s\n' MOSHI_SKILLS_END
