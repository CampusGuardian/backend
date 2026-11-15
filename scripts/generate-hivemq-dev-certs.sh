#!/usr/bin/env sh
set -eu

# Local development CA + server certificate. For production use the campus PKI.
: "${MQTT_TLS_HOSTNAME:=localhost}"
: "${MQTT_TLS_IPS:=127.0.0.1,192.168.137.1}"
: "${HIVEMQ_TLS_KEYSTORE_PASSWORD:?Set HIVEMQ_TLS_KEYSTORE_PASSWORD before generating certificates}"
ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
CERT_DIR="$ROOT_DIR/hivemq/certs"
PRIVATE_DIR="$ROOT_DIR/hivemq/private"
mkdir -p "$CERT_DIR" "$PRIVATE_DIR"
chmod 700 "$PRIVATE_DIR"

SAN="DNS:$MQTT_TLS_HOSTNAME"
OLD_IFS="$IFS"
IFS=,
for ip in $MQTT_TLS_IPS; do
  case "$ip" in
    *[!0-9a-fA-F:.]*|'') echo "Invalid IP in MQTT_TLS_IPS: $ip" >&2; exit 1 ;;
  esac
  SAN="$SAN,IP:$ip"
done
IFS="$OLD_IFS"

openssl genrsa -out "$PRIVATE_DIR/ca.key" 4096
openssl req -x509 -new -nodes -key "$PRIVATE_DIR/ca.key" -sha256 -days 3650 \
  -subj "/CN=Campus Guardian Development CA" -out "$CERT_DIR/ca.crt"
openssl genrsa -out "$PRIVATE_DIR/server.key" 2048
openssl req -new -key "$PRIVATE_DIR/server.key" \
  -subj "/CN=$MQTT_TLS_HOSTNAME" -out "$PRIVATE_DIR/server.csr"
cat > "$PRIVATE_DIR/server.ext" <<EXT
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=$SAN
EXT
openssl x509 -req -in "$PRIVATE_DIR/server.csr" -CA "$CERT_DIR/ca.crt" \
  -CAkey "$PRIVATE_DIR/ca.key" -CAcreateserial -out "$CERT_DIR/server.crt" \
  -days 825 -sha256 -extfile "$PRIVATE_DIR/server.ext"
openssl pkcs12 -export -in "$CERT_DIR/server.crt" -inkey "$PRIVATE_DIR/server.key" \
  -certfile "$CERT_DIR/ca.crt" -name hivemq -out "$CERT_DIR/server.p12" \
  -passout env:HIVEMQ_TLS_KEYSTORE_PASSWORD
chmod 644 "$CERT_DIR/ca.crt" "$CERT_DIR/server.crt" "$CERT_DIR/server.p12"
echo "Created development CA and HiveMQ PKCS#12 keystore. SAN: $SAN"
echo "Distribute only ca.crt to the Master; keep hivemq/private/ private."
