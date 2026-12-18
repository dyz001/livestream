#!/bin/sh
# Generates a local CA + a LAN server certificate for the gateway's HTTPS port (8443).
#   usage: sh scripts/gen-certs.sh <LAN-IPv4> [more IPs...]
#   no openssl on Windows? run it in a throwaway container from the project root:
#   docker run --rm -v "${PWD}:/w" -w /w alpine:3.21 sh -c "apk add -q openssl && sh scripts/gen-certs.sh <LAN-IP>"
# Output: certs/cert.pem (leaf + CA chain), certs/key.pem, certs/ca.pem (install on phones), certs-ca/ca.key (keep private)
set -eu
[ $# -ge 1 ] || { echo "usage: $0 <LAN-IPv4> [more IPs]"; exit 1; }
mkdir -p certs certs-ca
SAN="DNS:localhost,IP:127.0.0.1"
for ip in "$@"; do SAN="$SAN,IP:$ip"; done
if [ ! -f certs-ca/ca.key ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 -keyout certs-ca/ca.key -out certs/ca.pem \
    -subj "/O=Live Stream Dev/CN=Live Stream Local CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -addext "subjectKeyIdentifier=hash"
fi
openssl req -newkey rsa:2048 -nodes -sha256 -keyout certs/key.pem -out certs-ca/leaf.csr -subj "/O=Live Stream Dev/CN=$1"
cat > certs-ca/leaf.ext <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=$SAN
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
EOF
# 397 days: the maximum Apple/Chrome accept for a server certificate
openssl x509 -req -in certs-ca/leaf.csr -CA certs/ca.pem -CAkey certs-ca/ca.key -CAserial certs-ca/ca.srl -CAcreateserial -days 397 -sha256 -extfile certs-ca/leaf.ext -out certs-ca/leaf.pem
cat certs-ca/leaf.pem certs/ca.pem > certs/cert.pem
rm -f certs-ca/leaf.csr certs-ca/leaf.ext
chmod 644 certs/key.pem   # the gateway container reads it through a read-only bind mount
openssl x509 -in certs-ca/leaf.pem -noout -subject -enddate -ext subjectAltName
