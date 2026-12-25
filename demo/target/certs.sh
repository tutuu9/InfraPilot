#!/bin/sh
# Creates a throwaway CA and the certificates of the demo. Runs once per volume.
set -eu
cd /certs
[ -f done ] && exit 0
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
  -subj "/CN=InfraPilot demo CA" -keyout ca.key -out ca.pem 2>/dev/null
issue() { # name, host, days
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=$2" \
    -keyout "$1.key" -out "$1.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s\nbasicConstraints=CA:FALSE\n' "$2" > "$1.ext"
  openssl x509 -req -in "$1.csr" -CA ca.pem -CAkey ca.key -days "$3" -extfile "$1.ext" -out "$1.pem" 2>/dev/null
  rm "$1.csr" "$1.ext"
}
issue control control.demo 365
issue mail mail.demo 80
issue mail-expiring mail.demo 5
rm ca.key
chmod 644 ./*.pem ./*.key
touch done
