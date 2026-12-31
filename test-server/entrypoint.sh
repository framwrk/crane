#!/bin/sh
set -eu

/usr/local/bin/test-server-network

password="${CRANE_TEST_PASSWORD:-crane}"
echo "crane:${password}" | chpasswd

case "${CRANE_TEST_PROTOCOL:-sftp}" in
  sftp | scp)
    if [ ! -f /etc/ssh/host-keys/ssh_host_ed25519_key ]; then
      ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/host-keys/ssh_host_ed25519_key
    fi

    if [ ! -f /etc/ssh/host-keys/ssh_host_rsa_key ]; then
      ssh-keygen -q -t rsa -b 3072 -N "" -f /etc/ssh/host-keys/ssh_host_rsa_key
    fi

    config=/etc/ssh/sshd_config
    if [ "${CRANE_TEST_PROTOCOL:-sftp}" = scp ]; then
      # SCP-only server: same sshd, no SFTP subsystem.
      sed '/^Subsystem/d' /etc/ssh/sshd_config > /etc/ssh/sshd_config_scp
      config=/etc/ssh/sshd_config_scp
    fi
    exec /usr/sbin/sshd -D -e -f "$config"
    ;;
  ftp)
    exec /usr/sbin/pure-ftpd \
      -A \
      -E \
      -H \
      -l unix \
      -c 64 \
      -C 64 \
      -p 30000:30031 \
      -P 127.0.0.1 \
      -S 0.0.0.0,21 \
      -Y 0
    ;;
  ftps)
    if [ ! -f /etc/pure-ftpd/certs/pure-ftpd.pem ]; then
      openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
        -subj "/CN=localhost/O=Crane Local Test Server" \
        -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
        -keyout /etc/pure-ftpd/certs/localhost-key.pem \
        -out /etc/pure-ftpd/certs/localhost-cert.pem
      cat /etc/pure-ftpd/certs/localhost-cert.pem /etc/pure-ftpd/certs/localhost-key.pem \
        > /etc/pure-ftpd/certs/pure-ftpd.pem
      chmod 0600 /etc/pure-ftpd/certs/localhost-key.pem /etc/pure-ftpd/certs/pure-ftpd.pem
    fi
    exec /usr/sbin/pure-ftpd \
      -A \
      -E \
      -H \
      -l unix \
      -c 64 \
      -C 64 \
      -p 30100:30131 \
      -P 127.0.0.1 \
      -S 0.0.0.0,21 \
      -Y 2 \
      -2 /etc/pure-ftpd/certs/pure-ftpd.pem
    ;;
  *)
    echo "Unsupported CRANE_TEST_PROTOCOL: ${CRANE_TEST_PROTOCOL}" >&2
    exit 64
    ;;
esac
