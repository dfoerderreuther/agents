# Sourced by start.sh / stop.sh: ports and public URL from .env, with defaults.
_env_get() { if [[ -f .env ]]; then sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\(.*[^[:space:]]\)[[:space:]]*$/\1/p" .env | tail -n1; fi; }
WEB_PORT=${WEB_PORT:-$(_env_get WEB_PORT)};             WEB_PORT=${WEB_PORT:-8700}
AGENTS_API_PORT=${AGENTS_API_PORT:-$(_env_get AGENTS_API_PORT)}; AGENTS_API_PORT=${AGENTS_API_PORT:-8710}
AUTH_PORT=${AUTH_PORT:-$(_env_get AUTH_PORT)};          AUTH_PORT=${AUTH_PORT:-8711}
PUBLIC_HOST=${PUBLIC_HOST:-$(_env_get PUBLIC_HOST)};    PUBLIC_HOST=${PUBLIC_HOST:-localhost}
HTTPS_CERT=${HTTPS_CERT:-$(_env_get HTTPS_CERT)};       HTTPS_KEY=${HTTPS_KEY:-$(_env_get HTTPS_KEY)}
if [[ -n $HTTPS_CERT && -n $HTTPS_KEY ]]; then WEB_SCHEME=https; else WEB_SCHEME=http; fi
PUBLIC_URL=${PUBLIC_URL:-$(_env_get PUBLIC_URL)};       PUBLIC_URL=${PUBLIC_URL:-$WEB_SCHEME://$PUBLIC_HOST:$WEB_PORT}
PORTS_LSOF="-iTCP:$WEB_PORT -iTCP:$AUTH_PORT -iTCP:$AGENTS_API_PORT"
