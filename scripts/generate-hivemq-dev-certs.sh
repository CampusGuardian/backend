#!/usr/bin/env sh
set -eu

# Generates a local development CA and a broker certificate. For campus/production
# deployment, use a certificate issued by the organization's trusted PKI instead.
: "${MQTT_TLS_HOSTNAME:=localhost}"
: "${MQTT_TLS_IP:=127.0.0.1}"
: "${HIVEMQ_TLS_KEYSTORE_PASSWORD:?Set HIVEMQ_TLS_KEYSTORE_PASSWORD before generating certificates}"

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
CERT_DIR="$ROOT_DIR/hivemq/certs"
PRIVATE_DIR="$ROOT_DIR/hivemq/private"
mkdir -p "$CERT_DIR" "$PRIVATE_DIR"
chmod 700 "$PRIVATE_DIR"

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
subjectAltName=DNS:$MQTT_TLS_HOSTNAME,IP:$MQTT_TLS_IP
EXT
openssl x509 -req -in "$PRIVATE_DIR/server.csr" -CA "$CERT_DIR/ca.crt" \
  -CAkey "$PRIVATE_DIR/ca.key" -CAcreateserial -out "$CERT_DIR/server.crt" \
  -days 825 -sha256 -extfile "$PRIVATE_DIR/server.ext"
openssl pkcs12 -export -in "$CERT_DIR/server.crt" -inkey "$PRIVATE_DIR/server.key" \
  -certfile "$CERT_DIR/ca.crt" -name hivemq -out "$CERT_DIR/server.p12" \
  -passout env:HIVEMQ_TLS_KEYSTORE_PASSWORD
chmod 644 "$CERT_DIR/ca.crt" "$CERT_DIR/server.crt" "$CERT_DIR/server.p12"
echo "Created development CA and HiveMQ PKCS#12 keystore. Keep hivemq/private/ private and distribute only ca.crt to clients."
