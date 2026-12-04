# Sourced by start.sh / stop.sh: ports and public URL from .env, with defaults.
_env_get() { [[ -f .env ]] && sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\(.*[^[:space:]]\)[[:space:]]*$/\1/p" .env | tail -n1; }
WEB_PORT=${WEB_PORT:-$(_env_get WEB_PORT)};             WEB_PORT=${WEB_PORT:-8700}
AGENTS_API_PORT=${AGENTS_API_PORT:-$(_env_get AGENTS_API_PORT)}; AGENTS_API_PORT=${AGENTS_API_PORT:-8710}
AUTH_PORT=${AUTH_PORT:-$(_env_get AUTH_PORT)};          AUTH_PORT=${AUTH_PORT:-8711}
PUBLIC_HOST=${PUBLIC_HOST:-$(_env_get PUBLIC_HOST)};    PUBLIC_HOST=${PUBLIC_HOST:-localhost}
PUBLIC_URL=${PUBLIC_URL:-$(_env_get PUBLIC_URL)};       PUBLIC_URL=${PUBLIC_URL:-http://$PUBLIC_HOST:$WEB_PORT}
PORTS_LSOF="-iTCP:$WEB_PORT -iTCP:$AUTH_PORT -iTCP:$AGENTS_API_PORT"
